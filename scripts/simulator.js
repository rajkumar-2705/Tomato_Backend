import crypto from "node:crypto";
import dotenv from "dotenv";
dotenv.config();

import pool from "../src/config/db.js";
import redis from "../src/config/redis.js";

const API_BASE = process.env.SIM_API_URL || `http://127.0.0.1:${process.env.PORT || 5000}`;
const TOTAL_ORDERS = Number(process.env.SIM_ORDERS || 200);
const TOTAL_RIDERS = Number(process.env.SIM_RIDERS || 100);
const TOTAL_RESTAURANTS = Number(process.env.SIM_RESTAURANTS || 5);
const TOTAL_CUSTOMERS = Number(process.env.SIM_CUSTOMERS || 20);
const RIDER_CAPACITY = Number(process.env.SIM_RIDER_CAPACITY || 2);
const OFFER_TIMEOUT_TEST_MS = Number(process.env.SIM_WAIT_MS || 45000);
const CONCURRENCY = Number(process.env.SIM_CONCURRENCY || 20);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function signWebhook(bodyObj) {
    const rawBody = JSON.stringify(bodyObj);
    const ts = Math.floor(Date.now() / 1000);
    const sig = crypto
        .createHmac("sha256", process.env.PAYMENT_WEBHOOK_SECRET)
        .update(`${ts}.${rawBody}`)
        .digest("hex");
    return { rawBody, header: `t=${ts},v1=${sig}` };
}

async function apiJson(path, options = {}) {
    const res = await fetch(`${API_BASE}${path}`, {
        ...options,
        headers: {
            "Content-Type": "application/json",
            ...(options.headers || {})
        }
    });
    const text = await res.text();
    let json = null;
    try {
        json = JSON.parse(text);
    } catch {
        json = { raw: text };
    }
    return { status: res.status, body: json };
}

async function runPool(items, concurrency, workerFn) {
    let index = 0;
    async function runner() {
        while (index < items.length) {
            const current = index++;
            await workerFn(items[current], current);
        }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, runner));
}

async function main() {
    console.log("==================================================");
    console.log("TOMATO LIVE LOAD SIMULATOR");
    console.log(`Target: ${API_BASE}`);
    console.log(`Orders: ${TOTAL_ORDERS} | Riders: ${TOTAL_RIDERS} (capacity=${RIDER_CAPACITY})`);
    console.log("==================================================");

    const health = await apiJson("/health");
    if (health.status !== 200) {
        throw new Error(`API health check failed: HTTP ${health.status}`);
    }

    const actorsRes = await apiJson("/api/eval/actors", {
        method: "POST",
        body: JSON.stringify({
            riders: TOTAL_RIDERS,
            restaurants: TOTAL_RESTAURANTS,
            customers: TOTAL_CUSTOMERS,
            near: { lat: 13.085, lng: 80.2101 },
            rider_capacity: RIDER_CAPACITY,
            seed_rider_locations: true,
            spread_km: 1.5
        })
    });

    if (actorsRes.status !== 201) {
        throw new Error(`Actor creation failed (ensure EVAL_ENABLED=true): ${JSON.stringify(actorsRes.body)}`);
    }

    const { customers, restaurants, riders } = actorsRes.body.data;
    const riderById = new Map(riders.map((r) => [r.id, r]));
    const riderIds = riders.map((r) => r.id);
    const customerIds = customers.map((c) => c.id);
    const restaurantIds = restaurants.map((r) => r.id);
    const userIds = [
        ...customers.map((c) => c.user_id),
        ...restaurants.map((r) => r.user_id),
        ...riders.map((r) => r.user_id)
    ];

    const createdOrderIds = [];
    const createdWebhookIds = [];
    const readyTimestampByOrder = new Map();

    let apiErrors = 0;
    let duplicateAcceptAttempts = 0;
    let capacityViolations = 0;
    let acceptedAssignments = 0;
    let failedAssignments = 0;
    let expiredOffersObserved = 0;
    const dispatchTimesMs = [];

    const startTime = Date.now();

    try {
        // 1. Place, pay, accept, and mark READY for all orders concurrently.
        console.log(`\n[1/4] Creating, paying, and marking READY ${TOTAL_ORDERS} orders...`);
        await runPool(Array.from({ length: TOTAL_ORDERS }, (_, i) => i), CONCURRENCY, async (i) => {
            const customer = customers[i % customers.length];
            const restaurant = restaurants[i % restaurants.length];
            const amount = 250;

            const createRes = await apiJson("/api/orders", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${customer.token}`,
                    "Idempotency-Key": `sim-${actorsRes.body.data.batch_id}-${i}`
                },
                body: JSON.stringify({
                    restaurant_id: restaurant.id,
                    items: [{ item_name: "Sim Dish", quantity: 1, unit_price: amount }],
                    delivery_latitude: 13.085 + (Math.random() - 0.5) * 0.02,
                    delivery_longitude: 80.2101 + (Math.random() - 0.5) * 0.02
                })
            });

            if (createRes.status !== 201) {
                apiErrors++;
                return;
            }

            const orderId = createRes.body.data.order.id;
            createdOrderIds.push(orderId);

            const evtId = `sim_evt_${actorsRes.body.data.batch_id}_${i}`;
            createdWebhookIds.push(evtId);
            const signed = signWebhook({
                id: evtId,
                type: "payment.succeeded",
                data: { order_id: orderId, amount }
            });

            const payRes = await apiJson("/api/payments/webhook", {
                method: "POST",
                headers: { "X-Signature": signed.header },
                body: signed.rawBody
            });

            if (payRes.status !== 200) {
                apiErrors++;
                return;
            }

            const accRes = await apiJson(`/api/orders/${orderId}/status`, {
                method: "POST",
                headers: { Authorization: `Bearer ${restaurant.token}` },
                body: JSON.stringify({ status: "ACCEPTED" })
            });

            if (accRes.status !== 200) {
                apiErrors++;
                return;
            }

            const readyAt = Date.now();
            const readyRes = await apiJson(`/api/orders/${orderId}/status`, {
                method: "POST",
                headers: { Authorization: `Bearer ${restaurant.token}` },
                body: JSON.stringify({ status: "READY" })
            });

            if (readyRes.status !== 200) {
                apiErrors++;
                return;
            }

            readyTimestampByOrder.set(orderId, readyAt);
        });

        console.log(`Orders marked READY: ${createdOrderIds.length} (API errors so far: ${apiErrors})`);

        // 2. Keep rider GPS fresh & accept incoming offers asynchronously until
        //    most orders are assigned or timeout reached.
        console.log(`\n[2/4] Polling offers, accepting assignments, and measuring dispatch latency...`);
        const handledOfferIds = new Set();
        const assignedOrderIds = new Set();
        const deadline = Date.now() + OFFER_TIMEOUT_TEST_MS;
        let lastGpsRefresh = 0;

        while (Date.now() < deadline && assignedOrderIds.size < createdOrderIds.length) {
            if (Date.now() - lastGpsRefresh > 15000) {
                const now = Date.now();
                const pipeline = redis.pipeline();
                for (const rider of riders) {
                    pipeline.geoadd("riders:geo", rider.longitude, rider.latitude, rider.id);
                    pipeline.set(`rider:location:${rider.id}:updatedAt`, String(now), "EX", 60);
                }
                await pipeline.exec();
                lastGpsRefresh = now;
            }

            const pendingOffers = await pool.query(
                `SELECT id, order_id, rider_id, created_at
                 FROM rider_offers
                 WHERE order_id = ANY($1::uuid[])
                   AND status = 'PENDING'`,
                [createdOrderIds]
            );

            const toAccept = pendingOffers.rows.filter((o) => !handledOfferIds.has(o.id));
            if (toAccept.length > 0) {
                await runPool(toAccept, 25, async (offer) => {
                    handledOfferIds.add(offer.id);
                    const rider = riderById.get(offer.rider_id);
                    if (!rider) return;

                    // Intentionally test a few duplicate accepts to confirm protection
                    const testDuplicate = acceptedAssignments < 5;
                    const res = await apiJson(`/api/riders/${rider.id}/offers/${offer.id}/accept`, {
                        method: "POST",
                        headers: { Authorization: `Bearer ${rider.token}` }
                    });

                    if (res.status === 200) {
                        acceptedAssignments++;
                        assignedOrderIds.add(offer.order_id);
                        const readyAt = readyTimestampByOrder.get(offer.order_id);
                        if (readyAt) {
                            dispatchTimesMs.push(Date.now() - readyAt);
                        }

                        if (testDuplicate) {
                            const dupRes = await apiJson(`/api/riders/${rider.id}/offers/${offer.id}/accept`, {
                                method: "POST",
                                headers: { Authorization: `Bearer ${rider.token}` }
                            });
                            if (dupRes.status === 409) {
                                duplicateAcceptAttempts++;
                            } else {
                                apiErrors++;
                            }
                        }
                    } else if (res.status === 409 || res.status === 410) {
                        failedAssignments++;
                    } else {
                        apiErrors++;
                    }
                });
            }

            await sleep(500);
        }

        // 3. Audit database invariants directly!
        console.log(`\n[3/4] Auditing PostgreSQL concurrency and capacity invariants...`);
        const dupAssignRes = await pool.query(
            `SELECT order_id, COUNT(*)::INTEGER AS cnt
             FROM rider_assignments
             WHERE order_id = ANY($1::uuid[])
               AND released_at IS NULL
             GROUP BY order_id
             HAVING COUNT(*) > 1`,
            [createdOrderIds]
        );

        const capViolationRes = await pool.query(
            `SELECT id, current_load, capacity
             FROM riders
             WHERE id = ANY($1::uuid[])
               AND (current_load > capacity OR current_load < 0)`,
            [riderIds]
        );
        capacityViolations = capViolationRes.rowCount;

        const offerStatsRes = await pool.query(
            `SELECT status, COUNT(*)::INTEGER AS cnt
             FROM rider_offers
             WHERE order_id = ANY($1::uuid[])
             GROUP BY status`,
            [createdOrderIds]
        );
        const offerStats = Object.fromEntries(offerStatsRes.rows.map((r) => [r.status, r.cnt]));
        expiredOffersObserved = offerStats.EXPIRED || 0;

        const avgDispatchMs = dispatchTimesMs.length
            ? dispatchTimesMs.reduce((a, b) => a + b, 0) / dispatchTimesMs.length
            : 0;
        const maxDispatchMs = dispatchTimesMs.length
            ? Math.max(...dispatchTimesMs)
            : 0;
        const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(2);
        const totalOps = createdOrderIds.length * 4 + acceptedAssignments + failedAssignments + apiErrors;
        const errorRatePct = totalOps > 0 ? ((apiErrors / totalOps) * 100).toFixed(2) : "0.00";

        console.log("\n==================================================");
        console.log("SIMULATION RESULTS");
        console.log("==================================================");
        console.log(`Elapsed time:                ${elapsedSec}s`);
        console.log(`Orders created & READY:      ${createdOrderIds.length} / ${TOTAL_ORDERS}`);
        console.log(`Successful assignments:      ${acceptedAssignments}`);
        console.log(`Failed/rejected acceptances: ${failedAssignments}`);
        console.log(`Duplicate order assignments: ${dupAssignRes.rowCount}`);
        console.log(`Duplicate accept blocked:    ${duplicateAcceptAttempts}`);
        console.log(`Capacity violations:         ${capacityViolations}`);
        console.log(`Offer breakdown:             ${JSON.stringify(offerStats)}`);
        console.log(`Expired offers observed:     ${expiredOffersObserved}`);
        console.log(`Average dispatch time:       ${avgDispatchMs.toFixed(0)} ms`);
        console.log(`Maximum dispatch time:       ${maxDispatchMs.toFixed(0)} ms`);
        console.log(`API error count / rate:      ${apiErrors} (${errorRatePct}%)`);
        console.log("==================================================");
        console.log("NOTE: 50,000 orders/day averages ~0.58 orders/sec (~2-5 orders/sec peak).");
        console.log("This simulator validates burst concurrency of " + TOTAL_ORDERS + " orders / " + TOTAL_RIDERS + " riders");
        console.log("on a single local instance — it does NOT by itself prove sustained production SLA.");
    } finally {
        if (process.env.SIM_KEEP_DATA !== "true") {
            console.log("\n[4/4] Cleaning up simulator records...");
            const extraOrdersRes = await pool.query(
                `SELECT id FROM orders WHERE customer_id = ANY($1::uuid[])`,
                [customerIds]
            );
            const allOrderIds = Array.from(new Set([
                ...createdOrderIds,
                ...extraOrdersRes.rows.map((r) => r.id)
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
            if (createdWebhookIds.length > 0) {
                await pool.query(`DELETE FROM webhook_events WHERE id = ANY($1::text[])`, [createdWebhookIds]);
            }
            if (riderIds.length > 0) {
                await pool.query(`DELETE FROM riders WHERE id = ANY($1::uuid[])`, [riderIds]);
                const pipeline = redis.pipeline();
                for (const rid of riderIds) {
                    pipeline.zrem("riders:geo", rid);
                    pipeline.del(`rider:location:${rid}:updatedAt`);
                    pipeline.del(`rider:heartbeat:${rid}`);
                    pipeline.del(`rider:activeOrders:${rid}`);
                }
                await pipeline.exec();
            }
            await pool.query(`DELETE FROM restaurants WHERE id = ANY($1::uuid[])`, [restaurantIds]);
            await pool.query(`DELETE FROM customers WHERE id = ANY($1::uuid[])`, [customerIds]);
            await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [userIds]);
            console.log("Cleanup complete.");
        }

        await redis.quit();
        await pool.end();
    }
}

main().catch((error) => {
    console.error("Simulator failed:", error);
    process.exit(1);
});
