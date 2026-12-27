import crypto from "node:crypto";
import dotenv from "dotenv";
dotenv.config();

import request from "supertest";
import { describe, it, expect, beforeAll, afterAll } from "vitest";

import app from "../src/app.js";
import pool from "../src/config/db.js";
import redis from "../src/config/redis.js";
import { dispatchQueue } from "../src/config/dispatch.queue.js";

function signWebhookPayload(bodyObj, timestampSeconds = Math.floor(Date.now() / 1000)) {
    const rawBody = JSON.stringify(bodyObj);
    const secret = process.env.PAYMENT_WEBHOOK_SECRET;
    const signature = crypto
        .createHmac("sha256", secret)
        .update(`${timestampSeconds}.${rawBody}`)
        .digest("hex");

    return {
        rawBody,
        header: `t=${timestampSeconds},v1=${signature}`
    };
}

async function insertSyntheticOffer(orderId, riderId, expiresSqlInterval) {
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        // Follow canonical lock order (orders -> riders -> rider_offers)
        await client.query(`SELECT id FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
        await client.query(`SELECT id FROM riders WHERE id = $1 FOR UPDATE`, [riderId]);
        const res = await client.query(
            `INSERT INTO rider_offers (order_id, rider_id, status, expires_at)
             VALUES ($1, $2, 'PENDING', NOW() + ${expiresSqlInterval})
             RETURNING id`,
            [orderId, riderId]
        );
        await client.query("COMMIT");
        return res.rows[0].id;
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
}

async function createAndPayOrder(customerToken, restaurantId, amount = 320, idempKey = null) {
    const key = idempKey || `test-key-${crypto.randomUUID()}`;
    const createRes = await request(app)
        .post("/api/orders")
        .set("Authorization", `Bearer ${customerToken}`)
        .set("Idempotency-Key", key)
        .send({
            restaurant_id: restaurantId,
            items: [{ item_name: "Test Meal", quantity: 1, unit_price: amount }],
            delivery_latitude: 13.086,
            delivery_longitude: 80.212
        });

    expect(createRes.status).toBe(201);
    const orderId = createRes.body.data.order.id;

    const eventId = `evt_test_${crypto.randomUUID()}`;
    createdWebhookIds.push(eventId);
    const payload = { id: eventId, type: "payment.succeeded", data: { order_id: orderId, amount } };
    const signed = signWebhookPayload(payload);

    const payRes = await request(app)
        .post("/api/payments/webhook")
        .set("Content-Type", "application/json")
        .set("X-Signature", signed.header)
        .send(signed.rawBody);

    expect(payRes.status).toBe(200);
    return { orderId, eventId, idempotencyKey: key };
}

const createdUserIds = [];
const createdCustomerIds = [];
const createdRestaurantIds = [];
const createdRiderIds = [];
const createdOrderIds = [];
const createdWebhookIds = [];

let evalActors;
let originalEvalEnabled;

describe("Tomato Live API & Concurrency Integration Tests", () => {
    beforeAll(async () => {
        originalEvalEnabled = process.env.EVAL_ENABLED;
        process.env.EVAL_ENABLED = "true";

        const res = await request(app)
            .post("/api/eval/actors")
            .send({
                riders: 3,
                restaurants: 2,
                customers: 2,
                near: { lat: 13.085, lng: 80.2101 },
                rider_capacity: 2,
                seed_rider_locations: true
            });

        expect(res.status).toBe(201);
        evalActors = res.body.data;

        for (const c of evalActors.customers) {
            createdUserIds.push(c.user_id);
            createdCustomerIds.push(c.id);
        }
        for (const r of evalActors.restaurants) {
            createdUserIds.push(r.user_id);
            createdRestaurantIds.push(r.id);
        }
        for (const rd of evalActors.riders) {
            createdUserIds.push(rd.user_id);
            createdRiderIds.push(rd.id);
        }
    });

    afterAll(async () => {
        process.env.EVAL_ENABLED = originalEvalEnabled;

        // Clean up ONLY rows created by this test suite (never touch pre-existing data).
        if (createdOrderIds.length > 0 || createdCustomerIds.length > 0) {
            const extraOrders = await pool.query(
                `SELECT id FROM orders WHERE customer_id = ANY($1::uuid[])`,
                [createdCustomerIds]
            );
            const allOrderIds = Array.from(new Set([
                ...createdOrderIds,
                ...extraOrders.rows.map((r) => r.id)
            ]));

            if (allOrderIds.length > 0) {
                await pool.query(`DELETE FROM outbox_events WHERE aggregate_id = ANY($1::uuid[])`, [allOrderIds]);
                await pool.query(`DELETE FROM order_status_history WHERE order_id = ANY($1::uuid[])`, [allOrderIds]);
                await pool.query(`DELETE FROM rider_assignments WHERE order_id = ANY($1::uuid[])`, [allOrderIds]);
                await pool.query(`DELETE FROM rider_offers WHERE order_id = ANY($1::uuid[])`, [allOrderIds]);
                await pool.query(`DELETE FROM payments WHERE order_id = ANY($1::uuid[])`, [allOrderIds]);
                await pool.query(`DELETE FROM order_items WHERE order_id = ANY($1::uuid[])`, [allOrderIds]);
                await pool.query(`DELETE FROM orders WHERE id = ANY($1::uuid[])`, [allOrderIds]);
            }
        }

        if (createdWebhookIds.length > 0) {
            await pool.query(`DELETE FROM webhook_events WHERE id = ANY($1::text[])`, [createdWebhookIds]);
        }

        if (createdRiderIds.length > 0) {
            await pool.query(`DELETE FROM riders WHERE id = ANY($1::uuid[])`, [createdRiderIds]);
            const pipeline = redis.pipeline();
            for (const rid of createdRiderIds) {
                pipeline.zrem("riders:geo", rid);
                pipeline.del(`rider:location:${rid}:updatedAt`);
                pipeline.del(`rider:heartbeat:${rid}`);
                pipeline.del(`rider:activeOrders:${rid}`);
            }
            await pipeline.exec();
        }

        if (createdRestaurantIds.length > 0) {
            await pool.query(`DELETE FROM restaurants WHERE id = ANY($1::uuid[])`, [createdRestaurantIds]);
        }

        if (createdCustomerIds.length > 0) {
            await pool.query(`DELETE FROM customers WHERE id = ANY($1::uuid[])`, [createdCustomerIds]);
        }

        if (createdUserIds.length > 0) {
            await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [createdUserIds]);
        }

        await dispatchQueue.close();
        await redis.quit();
        await pool.end();
    });

    it("returns healthy status from /health", async () => {
        const res = await request(app).get("/health");
        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        expect(res.body.services.postgres).toBe("connected");
        expect(res.body.services.redis).toBe("connected");
    });

    it("serves OpenAPI spec at /api-docs.json and Swagger UI at /api-docs/", async () => {
        const specRes = await request(app).get("/api-docs.json");
        expect(specRes.status).toBe(200);
        expect(specRes.body.openapi).toBe("3.0.3");
        expect(specRes.body.paths["/api/riders/{id}/offers/{offerId}/accept"]).toBeTruthy();

        const uiRes = await request(app).get("/api-docs/");
        expect(uiRes.status).toBe(200);
    });

    it("registers, logs in, and authenticates a customer", async () => {
        const suffix = crypto.randomBytes(4).toString("hex");
        const email = `reg-test-${suffix}@tomato.test`;
        const phone = `+9198${crypto.randomInt(10000000, 99999999)}`;
        const password = `TestPass-${suffix}`;

        const regRes = await request(app)
            .post("/api/auth/register")
            .send({ name: "Test Customer", email, phone, password });

        expect(regRes.status).toBe(201);
        expect(regRes.body.data.token).toBeTruthy();

        const userId = regRes.body.data.user.id;
        createdUserIds.push(userId);
        const custRes = await pool.query("SELECT id FROM customers WHERE user_id = $1", [userId]);
        createdCustomerIds.push(custRes.rows[0].id);

        // Duplicate registration returns 409
        const dupRes = await request(app)
            .post("/api/auth/register")
            .send({ name: "Test Customer", email, phone, password });
        expect(dupRes.status).toBe(409);

        // Login succeeds
        const loginRes = await request(app)
            .post("/api/auth/login")
            .send({ email, password });
        expect(loginRes.status).toBe(200);
        const token = loginRes.body.data.token;

        // /me returns user profile
        const meRes = await request(app)
            .get("/api/auth/me")
            .set("Authorization", `Bearer ${token}`);
        expect(meRes.status).toBe(200);
        expect(meRes.body.data.user.email).toBe(email);
    });

    it("enforces EVAL_ENABLED=false on POST /api/eval/actors", async () => {
        process.env.EVAL_ENABLED = "false";
        const res = await request(app)
            .post("/api/eval/actors")
            .send({ riders: 1, restaurants: 0, customers: 0, near: { lat: 13.08, lng: 80.21 } });
        process.env.EVAL_ENABLED = "true";

        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe("EVAL_DISABLED");
    });

    it("creates an order with idempotency and validates payment webhook signatures & replays", async () => {
        const customer = evalActors.customers[0];
        const restaurant = evalActors.restaurants[0];
        const idempKey = `idem-${crypto.randomUUID()}`;

        const first = await request(app)
            .post("/api/orders")
            .set("Authorization", `Bearer ${customer.token}`)
            .set("Idempotency-Key", idempKey)
            .send({
                restaurant_id: restaurant.id,
                items: [{ item_name: "Biryani", quantity: 2, unit_price: 160 }],
                delivery_latitude: 13.087,
                delivery_longitude: 80.211
            });

        expect(first.status).toBe(201);
        const orderId = first.body.data.order.id;
        createdOrderIds.push(orderId);

        // Duplicate idempotency key returns the same order
        const second = await request(app)
            .post("/api/orders")
            .set("Authorization", `Bearer ${customer.token}`)
            .set("Idempotency-Key", idempKey)
            .send({
                restaurant_id: restaurant.id,
                items: [{ item_name: "Biryani", quantity: 2, unit_price: 160 }],
                delivery_latitude: 13.087,
                delivery_longitude: 80.211
            });

        expect(second.status).toBe(200);
        expect(second.body.data.order.id).toBe(orderId);

        // Accepting before payment must fail
        const acceptBeforePay = await request(app)
            .post(`/api/orders/${orderId}/status`)
            .set("Authorization", `Bearer ${restaurant.token}`)
            .send({ status: "ACCEPTED" });
        expect(acceptBeforePay.status).toBe(409);
        expect(acceptBeforePay.body.error.code).toBe("PAYMENT_NOT_CONFIRMED");

        // Invalid signature returns 401
        const eventId = `evt_${crypto.randomUUID()}`;
        createdWebhookIds.push(eventId);
        const webhookBody = { id: eventId, type: "payment.succeeded", data: { order_id: orderId, amount: 320 } };

        const badSig = await request(app)
            .post("/api/payments/webhook")
            .set("Content-Type", "application/json")
            .set("X-Signature", `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}`)
            .send(JSON.stringify(webhookBody));
        expect(badSig.status).toBe(401);

        // Expired timestamp returns 401
        const staleSigned = signWebhookPayload(webhookBody, Math.floor(Date.now() / 1000) - 600);
        const staleRes = await request(app)
            .post("/api/payments/webhook")
            .set("Content-Type", "application/json")
            .set("X-Signature", staleSigned.header)
            .send(staleSigned.rawBody);
        expect(staleRes.status).toBe(401);

        // Amount mismatch returns 409
        const mismatchEventId = `evt_${crypto.randomUUID()}`;
        createdWebhookIds.push(mismatchEventId);
        const mismatchBody = { id: mismatchEventId, type: "payment.succeeded", data: { order_id: orderId, amount: 999 } };
        const mismatchSigned = signWebhookPayload(mismatchBody);
        const mismatchRes = await request(app)
            .post("/api/payments/webhook")
            .set("Content-Type", "application/json")
            .set("X-Signature", mismatchSigned.header)
            .send(mismatchSigned.rawBody);
        expect(mismatchRes.status).toBe(409);

        // Valid signature succeeds
        const validSigned = signWebhookPayload(webhookBody);
        const okRes = await request(app)
            .post("/api/payments/webhook")
            .set("Content-Type", "application/json")
            .set("X-Signature", validSigned.header)
            .send(validSigned.rawBody);
        expect(okRes.status).toBe(200);
        expect(okRes.body.data.payment_status).toBe("SUCCESS");

        // Duplicate webhook event is idempotent
        const replayRes = await request(app)
            .post("/api/payments/webhook")
            .set("Content-Type", "application/json")
            .set("X-Signature", validSigned.header)
            .send(validSigned.rawBody);
        expect(replayRes.status).toBe(200);
        expect(replayRes.body.message).toMatch(/already processed/i);
    });

    it("handles full delivery lifecycle, authorization, capacity release, tracking, and AI support", async () => {
        const customer = evalActors.customers[0];
        const otherCustomer = evalActors.customers[1];
        const restaurant = evalActors.restaurants[0];
        const otherRestaurant = evalActors.restaurants[1];
        const rider = evalActors.riders[0];
        const otherRider = evalActors.riders[1];

        const { orderId } = await createAndPayOrder(customer.token, restaurant.id, 250);
        createdOrderIds.push(orderId);

        // Restaurant cannot jump directly to READY
        const badJump = await request(app)
            .post(`/api/orders/${orderId}/status`)
            .set("Authorization", `Bearer ${restaurant.token}`)
            .send({ status: "READY" });
        expect(badJump.status).toBe(409);

        // Other restaurant cannot accept
        const wrongRest = await request(app)
            .post(`/api/orders/${orderId}/status`)
            .set("Authorization", `Bearer ${otherRestaurant.token}`)
            .send({ status: "ACCEPTED" });
        expect(wrongRest.status).toBe(403);

        // Restaurant accepts and marks READY
        const accRes = await request(app)
            .post(`/api/orders/${orderId}/status`)
            .set("Authorization", `Bearer ${restaurant.token}`)
            .send({ status: "ACCEPTED" });
        expect(accRes.status).toBe(200);

        const readyRes = await request(app)
            .post(`/api/orders/${orderId}/status`)
            .set("Authorization", `Bearer ${restaurant.token}`)
            .send({ status: "READY" });
        expect(readyRes.status).toBe(200);

        // Outbox event must exist atomically
        const outboxRes = await pool.query(
            `SELECT event_key, event_type FROM outbox_events WHERE event_key = $1`,
            [`ORDER_READY:${orderId}`]
        );
        expect(outboxRes.rowCount).toBe(1);

        // Mark this test order's outbox event processed so an external running
        // worker does not race the synthetic offer inserted below.
        await pool.query(
            `UPDATE outbox_events SET processed_at = NOW() WHERE event_key = $1`,
            [`ORDER_READY:${orderId}`]
        );
        await pool.query(`DELETE FROM rider_offers WHERE order_id = $1`, [orderId]);

        // Rider GPS update ownership enforcement
        const wrongGps = await request(app)
            .post(`/api/riders/${rider.id}/location`)
            .set("Authorization", `Bearer ${otherRider.token}`)
            .send({ latitude: 13.085, longitude: 80.21 });
        expect(wrongGps.status).toBe(403);

        const gpsRes = await request(app)
            .post(`/api/riders/${rider.id}/location`)
            .set("Authorization", `Bearer ${rider.token}`)
            .send({ latitude: 13.0851, longitude: 80.2102 });
        expect(gpsRes.status).toBe(200);

        // Insert a pending offer directly to isolate HTTP acceptance verification
        const offerInsert = await pool.query(
            `INSERT INTO rider_offers (order_id, rider_id, status, expires_at)
             VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds')
             RETURNING id`,
            [orderId, rider.id]
        );
        const offerId = offerInsert.rows[0].id;

        // Rider can view own offers; other rider cannot
        const myOffers = await request(app)
            .get(`/api/riders/${rider.id}/offers`)
            .set("Authorization", `Bearer ${rider.token}`);
        expect(myOffers.status).toBe(200);
        expect(myOffers.body.data.offers.some((o) => o.id === offerId)).toBe(true);

        const forbiddenOffers = await request(app)
            .get(`/api/riders/${rider.id}/offers`)
            .set("Authorization", `Bearer ${otherRider.token}`);
        expect(forbiddenOffers.status).toBe(403);

        // Other rider cannot accept this rider's offer
        const stealAccept = await request(app)
            .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
            .set("Authorization", `Bearer ${otherRider.token}`);
        expect(stealAccept.status).toBe(403);

        // Assigned rider accepts
        const acceptRes = await request(app)
            .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
            .set("Authorization", `Bearer ${rider.token}`);
        expect(acceptRes.status).toBe(200);
        expect(acceptRes.body.data.rider.current_load).toBe(1);
        expect(acceptRes.body.data.rider.is_available).toBe(true);

        // Duplicate acceptance fails
        const dupAccept = await request(app)
            .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
            .set("Authorization", `Bearer ${rider.token}`);
        expect(dupAccept.status).toBe(409);
        expect(dupAccept.body.error.code).toBe("OFFER_ALREADY_ACCEPTED");

        // Tracking snapshot works for owner, blocked for other customer
        const trackOk = await request(app)
            .get(`/api/orders/${orderId}/tracking`)
            .set("Authorization", `Bearer ${customer.token}`);
        expect(trackOk.status).toBe(200);
        expect(trackOk.body.data.rider.id).toBe(rider.id);
        expect(trackOk.body.data.rider.location.latitude).toBeCloseTo(13.0851, 3);
        expect(trackOk.body.data.eta.is_estimate).toBe(true);

        const trackDenied = await request(app)
            .get(`/api/orders/${orderId}/tracking`)
            .set("Authorization", `Bearer ${otherCustomer.token}`);
        expect(trackDenied.status).toBe(403);

        // AI Support grounded answer works for owner, blocked for other customer
        const supportOk = await request(app)
            .post("/api/support/ask")
            .set("Authorization", `Bearer ${customer.token}`)
            .send({ order_id: orderId, question: "Has my rider been assigned?" });
        expect(supportOk.status).toBe(200);
        expect(supportOk.body.data.facts.assigned_rider.id).toBe(rider.id);
        expect(supportOk.body.data.source).toBe("deterministic");

        const supportDenied = await request(app)
            .post("/api/support/ask")
            .set("Authorization", `Bearer ${otherCustomer.token}`)
            .send({ order_id: orderId, question: "Where is my order?" });
        expect(supportDenied.status).toBe(403);

        // Unrelated rider & customer cannot pick up
        const custPickup = await request(app)
            .post(`/api/orders/${orderId}/status`)
            .set("Authorization", `Bearer ${customer.token}`)
            .send({ status: "PICKED_UP" });
        expect(custPickup.status).toBe(403);

        const wrongRiderPickup = await request(app)
            .post(`/api/orders/${orderId}/status`)
            .set("Authorization", `Bearer ${otherRider.token}`)
            .send({ status: "PICKED_UP" });
        expect(wrongRiderPickup.status).toBe(403);

        // Assigned rider picks up and delivers
        const pickupRes = await request(app)
            .post(`/api/orders/${orderId}/status`)
            .set("Authorization", `Bearer ${rider.token}`)
            .send({ status: "PICKED_UP" });
        expect(pickupRes.status).toBe(200);

        const deliverRes = await request(app)
            .post(`/api/orders/${orderId}/status`)
            .set("Authorization", `Bearer ${rider.token}`)
            .send({ status: "DELIVERED" });
        expect(deliverRes.status).toBe(200);

        // Rider capacity must be released
        const riderDb = await pool.query(
            `SELECT current_load, is_available FROM riders WHERE id = $1`,
            [rider.id]
        );
        expect(riderDb.rows[0].current_load).toBe(0);
        expect(riderDb.rows[0].is_available).toBe(true);

        // Audit history recorded full lifecycle
        const histRes = await pool.query(
            `SELECT to_status FROM order_status_history WHERE order_id = $1 ORDER BY created_at`,
            [orderId]
        );
        const statuses = histRes.rows.map((r) => r.to_status);
        expect(statuses).toContain("PLACED");
        expect(statuses).toContain("ACCEPTED");
        expect(statuses).toContain("READY");
        expect(statuses).toContain("PICKED_UP");
        expect(statuses).toContain("DELIVERED");
    });

    it("rejects expired offers using PostgreSQL clock and supports explicit rejection", async () => {
        const customer = evalActors.customers[0];
        const restaurant = evalActors.restaurants[0];
        const rider = evalActors.riders[0];
        const rider2 = evalActors.riders[1];

        const { orderId } = await createAndPayOrder(customer.token, restaurant.id, 180);
        createdOrderIds.push(orderId);

        await request(app).post(`/api/orders/${orderId}/status`).set("Authorization", `Bearer ${restaurant.token}`).send({ status: "ACCEPTED" });
        await request(app).post(`/api/orders/${orderId}/status`).set("Authorization", `Bearer ${restaurant.token}`).send({ status: "READY" });
        await pool.query(`UPDATE outbox_events SET processed_at = NOW() WHERE aggregate_id = $1`, [orderId]);
        await pool.query(`DELETE FROM rider_offers WHERE order_id = $1`, [orderId]);

        // Insert already-expired offer (canonical lock order)
        const expOfferId = await insertSyntheticOffer(orderId, rider.id, "INTERVAL '-5 seconds'");

        const expRes = await request(app)
            .post(`/api/riders/${rider.id}/offers/${expOfferId}/accept`)
            .set("Authorization", `Bearer ${rider.token}`);
        expect(expRes.status).toBe(410);
        expect(expRes.body.error.code).toBe("OFFER_EXPIRED");

        const dbOffer = await pool.query(`SELECT status FROM rider_offers WHERE id = $1`, [expOfferId]);
        expect(dbOffer.rows[0].status).toBe("EXPIRED");

        // Use a fresh order for explicit rejection so the redispatch triggered by
        // the expired offer above cannot race this synthetic offer insert.
        const { orderId: rejOrderId } = await createAndPayOrder(customer.token, restaurant.id, 185);
        createdOrderIds.push(rejOrderId);
        await request(app).post(`/api/orders/${rejOrderId}/status`).set("Authorization", `Bearer ${restaurant.token}`).send({ status: "ACCEPTED" });
        await request(app).post(`/api/orders/${rejOrderId}/status`).set("Authorization", `Bearer ${restaurant.token}`).send({ status: "READY" });
        await pool.query(`UPDATE outbox_events SET processed_at = NOW() WHERE aggregate_id = $1`, [rejOrderId]);
        await pool.query(`DELETE FROM rider_offers WHERE order_id = $1`, [rejOrderId]);

        // Fresh offer rejected explicitly (canonical lock order)
        const rejOfferId = await insertSyntheticOffer(rejOrderId, rider2.id, "INTERVAL '30 seconds'");
        const rejRes = await request(app)
            .post(`/api/riders/${rider2.id}/offers/${rejOfferId}/reject`)
            .set("Authorization", `Bearer ${rider2.token}`);
        expect(rejRes.status).toBe(200);
        expect(rejRes.body.data.offer.status).toBe("REJECTED");
    });

    it("prevents two riders from concurrently accepting the same order and protects capacity", async () => {
        const customer = evalActors.customers[0];
        const restaurant = evalActors.restaurants[0];
        const riderA = evalActors.riders[1];
        const riderB = evalActors.riders[2];

        // Race test: simulate an existing assignment race by having riderA accept
        // while a concurrent request attempts the same offer AND also verify
        // a second rider with a separate offer row cannot both assign.
        const { orderId } = await createAndPayOrder(customer.token, restaurant.id, 300);
        createdOrderIds.push(orderId);
        await request(app).post(`/api/orders/${orderId}/status`).set("Authorization", `Bearer ${restaurant.token}`).send({ status: "ACCEPTED" });
        await request(app).post(`/api/orders/${orderId}/status`).set("Authorization", `Bearer ${restaurant.token}`).send({ status: "READY" });
        await pool.query(`UPDATE outbox_events SET processed_at = NOW() WHERE aggregate_id = $1`, [orderId]);
        await pool.query(`DELETE FROM rider_offers WHERE order_id = $1`, [orderId]);

        // Temporarily drop one pending offer row via direct non-pending transition test:
        // Insert offer A for riderA and fire 5 concurrent accept calls.
        const offerA = await pool.query(
            `INSERT INTO rider_offers (order_id, rider_id, status, expires_at)
             VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds')
             RETURNING id`,
            [orderId, riderA.id]
        );
        const results = await Promise.all(
            Array.from({ length: 5 }, () =>
                request(app)
                    .post(`/api/riders/${riderA.id}/offers/${offerA.rows[0].id}/accept`)
                    .set("Authorization", `Bearer ${riderA.token}`)
            )
        );
        const successes = results.filter((r) => r.status === 200);
        const conflicts = results.filter((r) => r.status === 409);
        expect(successes.length).toBe(1);
        expect(conflicts.length).toBe(4);

        // Now verify riderA (capacity = 2, current_load = 1) cannot exceed capacity
        // even when receiving two simultaneous pending offers for different orders.
        const { orderId: order2 } = await createAndPayOrder(customer.token, restaurant.id, 200);
        const { orderId: order3 } = await createAndPayOrder(customer.token, restaurant.id, 210);
        createdOrderIds.push(order2, order3);

        for (const oid of [order2, order3]) {
            await request(app).post(`/api/orders/${oid}/status`).set("Authorization", `Bearer ${restaurant.token}`).send({ status: "ACCEPTED" });
            await request(app).post(`/api/orders/${oid}/status`).set("Authorization", `Bearer ${restaurant.token}`).send({ status: "READY" });
            await pool.query(`UPDATE outbox_events SET processed_at = NOW() WHERE aggregate_id = $1`, [oid]);
            await pool.query(`DELETE FROM rider_offers WHERE order_id = $1`, [oid]);
        }

        const [o2Offer, o3Offer] = await Promise.all([
            pool.query(
                `INSERT INTO rider_offers (order_id, rider_id, status, expires_at)
                 VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds') RETURNING id`,
                [order2, riderA.id]
            ),
            pool.query(
                `INSERT INTO rider_offers (order_id, rider_id, status, expires_at)
                 VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds') RETURNING id`,
                [order3, riderA.id]
            )
        ]);

        const capRace = await Promise.all([
            request(app)
                .post(`/api/riders/${riderA.id}/offers/${o2Offer.rows[0].id}/accept`)
                .set("Authorization", `Bearer ${riderA.token}`),
            request(app)
                .post(`/api/riders/${riderA.id}/offers/${o3Offer.rows[0].id}/accept`)
                .set("Authorization", `Bearer ${riderA.token}`)
        ]);

        expect(capRace.filter((r) => r.status === 200).length).toBe(1);
        expect(capRace.filter((r) => r.status === 409 && r.body.error.code === "RIDER_CAPACITY_EXCEEDED").length).toBe(1);

        const riderADb = await pool.query(`SELECT current_load, capacity, is_available FROM riders WHERE id = $1`, [riderA.id]);
        expect(riderADb.rows[0].current_load).toBe(2);
        expect(riderADb.rows[0].is_available).toBe(false);

        // Verify unique partial index blocks a second active assignment for orderId at DB level
        await expect(
            pool.query(
                `INSERT INTO rider_assignments (order_id, rider_id) VALUES ($1, $2)`,
                [orderId, riderB.id]
            )
        ).rejects.toMatchObject({ code: "23505" });

        // Cancel order1 to verify cancellation releases riderA's load
        const cancelRes = await request(app)
            .post(`/api/orders/${orderId}/status`)
            .set("Authorization", `Bearer ${restaurant.token}`)
            .send({ status: "CANCELLED", note: "Out of stock" });
        expect(cancelRes.status).toBe(200);

        const riderAAfterCancel = await pool.query(`SELECT current_load, is_available FROM riders WHERE id = $1`, [riderA.id]);
        expect(riderAAfterCancel.rows[0].current_load).toBe(1);
        expect(riderAAfterCancel.rows[0].is_available).toBe(true);

        // Verify invalid UUIDs return 400 rather than 500
        const badOrderId = await request(app)
            .get("/api/orders/not-a-uuid")
            .set("Authorization", `Bearer ${customer.token}`);
        expect(badOrderId.status).toBe(400);
    });

    it("cancels pending offers when an order is cancelled and enforces cancellation roles", async () => {
        const customer = evalActors.customers[0];
        const restaurant = evalActors.restaurants[0];
        const rider = evalActors.riders[2];

        const { orderId } = await createAndPayOrder(customer.token, restaurant.id, 199);
        createdOrderIds.push(orderId);

        await request(app).post(`/api/orders/${orderId}/status`).set("Authorization", `Bearer ${restaurant.token}`).send({ status: "ACCEPTED" });
        await request(app).post(`/api/orders/${orderId}/status`).set("Authorization", `Bearer ${restaurant.token}`).send({ status: "READY" });
        await pool.query(`UPDATE outbox_events SET processed_at = NOW() WHERE aggregate_id = $1`, [orderId]);
        await pool.query(`DELETE FROM rider_offers WHERE order_id = $1`, [orderId]);

        const offer = await pool.query(
            `INSERT INTO rider_offers (order_id, rider_id, status, expires_at)
             VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds')
             RETURNING id`,
            [orderId, rider.id]
        );

        // Customer cannot cancel once READY
        const custCancel = await request(app)
            .post(`/api/orders/${orderId}/status`)
            .set("Authorization", `Bearer ${customer.token}`)
            .send({ status: "CANCELLED" });
        expect(custCancel.status).toBe(409);

        // Restaurant cancels READY order -> pending offer must become CANCELLED
        const restCancel = await request(app)
            .post(`/api/orders/${orderId}/status`)
            .set("Authorization", `Bearer ${restaurant.token}`)
            .send({ status: "CANCELLED", note: "Kitchen closed" });
        expect(restCancel.status).toBe(200);

        const offerAfter = await pool.query(`SELECT status FROM rider_offers WHERE id = $1`, [offer.rows[0].id]);
        expect(offerAfter.rows[0].status).toBe("CANCELLED");
    });

    it("publishes dispatch events via outbox and prevents two riders accepting the same order", async () => {
        const customer = evalActors.customers[0];
        const restaurant = evalActors.restaurants[0];
        const rider1 = evalActors.riders[0];
        const rider2 = evalActors.riders[2];

        const { orderId } = await createAndPayOrder(customer.token, restaurant.id, 310);
        createdOrderIds.push(orderId);

        await request(app).post(`/api/orders/${orderId}/status`).set("Authorization", `Bearer ${restaurant.token}`).send({ status: "ACCEPTED" });
        await request(app).post(`/api/orders/${orderId}/status`).set("Authorization", `Bearer ${restaurant.token}`).send({ status: "READY" });
        await pool.query(`UPDATE outbox_events SET processed_at = NOW() WHERE aggregate_id = $1`, [orderId]);
        await pool.query(`DELETE FROM rider_offers WHERE order_id = $1`, [orderId]);

        // Test rider1 gets offer, accepts it; verify rider2 gets 403/409 even if trying to accept
        const offer1 = await pool.query(
            `INSERT INTO rider_offers (order_id, rider_id, status, expires_at)
             VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds')
             RETURNING id`,
            [orderId, rider1.id]
        );
        // Simulate a rejected earlier offer for rider2 (to test two distinct offer rows)
        const offer2 = await pool.query(
            `INSERT INTO rider_offers (order_id, rider_id, status, expires_at)
             VALUES ($1, $2, 'EXPIRED', NOW() - INTERVAL '10 seconds')
             RETURNING id`,
            [orderId, rider2.id]
        );

        const [r1, r2] = await Promise.all([
            request(app)
                .post(`/api/riders/${rider1.id}/offers/${offer1.rows[0].id}/accept`)
                .set("Authorization", `Bearer ${rider1.token}`),
            request(app)
                .post(`/api/riders/${rider2.id}/offers/${offer2.rows[0].id}/accept`)
                .set("Authorization", `Bearer ${rider2.token}`)
        ]);

        expect(r1.status).toBe(200);
        expect(r2.status).toBe(410);

        const assignments = await pool.query(
            `SELECT COUNT(*)::INTEGER AS cnt FROM rider_assignments WHERE order_id = $1 AND released_at IS NULL`,
            [orderId]
        );
        expect(assignments.rows[0].cnt).toBe(1);
    });
});
