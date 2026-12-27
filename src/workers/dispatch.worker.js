import crypto from "node:crypto";
import dotenv from "dotenv";
dotenv.config();

import { Worker } from "bullmq";
import pool from "../config/db.js";
import redis from "../config/redis.js";
import { dispatchQueue } from "../config/dispatch.queue.js";
import { publishRealtimeEvent } from "../services/realtime.js";

const QUEUE_NAME = "dispatch";
const GEO_KEY = "riders:geo";

const DISPATCH_RADIUS_KM = Number(process.env.DISPATCH_RADIUS_KM || 5);
const OFFER_TIMEOUT_SECONDS = Number(process.env.OFFER_TIMEOUT_SECONDS || 30);

const MAX_GEO_CANDIDATES = 250;
const MAX_RETRY_DELAY_MS = 60000;
const INITIAL_RETRY_DELAY_MS = 5000;
const EXPIRED_OFFER_SWEEP_MS = 5000;

const workerRedis = redis.duplicate();

async function scheduleDispatchRetry(orderId, retryAttempt = 0, cycleId = null) {
    const nextAttempt = retryAttempt + 1;
    const effectiveCycleId = cycleId || crypto.randomUUID();

    const delayMs = Math.min(
        INITIAL_RETRY_DELAY_MS * (2 ** Math.min(retryAttempt, 4)),
        MAX_RETRY_DELAY_MS
    );

    // Cycle-scoped jobId prevents collisions with retained completed jobs
    // from earlier redispatch attempts after an offer expired or was rejected.
    await dispatchQueue.add(
        "dispatch-order",
        {
            eventType: "ORDER_READY",
            orderId,
            retryAttempt: nextAttempt,
            cycleId: effectiveCycleId
        },
        {
            delay: delayMs,
            jobId: `dispatch-retry-${orderId}-${effectiveCycleId}-${nextAttempt}`,
            removeOnComplete: {
                age: 3600,
                count: 2000
            }
        }
    );

    console.log(
        `Dispatch retry #${nextAttempt} scheduled for order ${orderId} in ${delayMs / 1000}s.`
    );
}

/**
 * Find online nearby riders using Redis GEO and verify freshness timestamps.
 * Stale riders whose TTL key expired are lazily pruned from riders:geo so
 * they cannot crowd out online riders in future searches.
 */
async function findFreshNearbyRiders(latitude, longitude, radiusKm = DISPATCH_RADIUS_KM) {
    const nearbyRiders = await redis.geosearch(
        GEO_KEY,
        "FROMLONLAT",
        longitude,
        latitude,
        "BYRADIUS",
        radiusKm,
        "km",
        "ASC",
        "WITHDIST",
        "COUNT",
        MAX_GEO_CANDIDATES
    );

    if (!nearbyRiders.length) {
        return [];
    }

    const riderIds = nearbyRiders.map((item) => item[0]);
    const freshnessKeys = riderIds.map((id) => `rider:location:${id}:updatedAt`);
    const freshnessValues = await redis.mget(...freshnessKeys);

    const freshRiderIds = [];
    const staleRiderIds = [];

    for (let i = 0; i < riderIds.length; i++) {
        if (freshnessValues[i] !== null) {
            freshRiderIds.push(riderIds[i]);
        } else {
            staleRiderIds.push(riderIds[i]);
        }
    }

    if (staleRiderIds.length > 0) {
        try {
            await redis.zrem(GEO_KEY, ...staleRiderIds);
        } catch (error) {
            console.error("Failed to prune stale rider geo entries:", error.message);
        }
    }

    return freshRiderIds;
}

export async function dispatchOrder(orderId, retryAttempt = 0, cycleId = null) {
    const effectiveCycleId = cycleId || crypto.randomUUID();

    // Fetch order and restaurant pickup coordinates.
    const orderResult = await pool.query(
        `SELECT
            o.id,
            o.status,
            o.restaurant_id,
            r.latitude AS restaurant_latitude,
            r.longitude AS restaurant_longitude
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.id = $1`,
        [orderId]
    );

    if (!orderResult.rowCount) {
        console.log(`Order ${orderId} not found.`);
        return;
    }

    const order = orderResult.rows[0];

    if (order.status !== "READY") {
        console.log(`Order ${orderId} is ${order.status}, not READY. Skipping.`);
        return;
    }

    const freshRiderIds = await findFreshNearbyRiders(
        order.restaurant_latitude,
        order.restaurant_longitude
    );

    if (!freshRiderIds.length) {
        console.log(`No fresh nearby riders for order ${orderId}.`);
        await scheduleDispatchRetry(orderId, retryAttempt, effectiveCycleId);
        return;
    }

    const client = await pool.connect();

    let selectedRider = null;
    let offer = null;

    try {
        await client.query("BEGIN");

        // Canonical lock order: orders -> riders -> rider_offers
        const lockedOrder = await client.query(
            `SELECT id, status
             FROM orders
             WHERE id = $1
             FOR UPDATE`,
            [orderId]
        );

        if (!lockedOrder.rowCount || lockedOrder.rows[0].status !== "READY") {
            await client.query("COMMIT");
            return;
        }

        // Never create a second active assignment.
        const existingAssignment = await client.query(
            `SELECT id
             FROM rider_assignments
             WHERE order_id = $1
               AND released_at IS NULL
             LIMIT 1`,
            [orderId]
        );

        if (existingAssignment.rowCount) {
            await client.query("COMMIT");
            return;
        }

        // Check for an existing pending offer. If it already expired in DB
        // (e.g. delayed job missed during worker outage), expire it now and proceed.
        const existingPending = await client.query(
            `SELECT id, (expires_at <= NOW()) AS is_expired
             FROM rider_offers
             WHERE order_id = $1
               AND status = 'PENDING'
             FOR UPDATE`,
            [orderId]
        );

        if (existingPending.rowCount) {
            if (!existingPending.rows[0].is_expired) {
                await client.query("COMMIT");
                return;
            }

            await client.query(
                `UPDATE rider_offers
                 SET status = 'EXPIRED'
                 WHERE id = $1 AND status = 'PENDING'`,
                [existingPending.rows[0].id]
            );
        }

        // Select nearest eligible rider.
        // Pending (unexpired) offers reserve capacity too so a rider cannot be
        // flooded with more simultaneous offers than their remaining capacity.
        for (const riderId of freshRiderIds) {
            const riderResult = await client.query(
                `SELECT
                    r.id,
                    r.capacity,
                    r.current_load,
                    (
                        SELECT COUNT(*)::INTEGER
                        FROM rider_offers ro
                        WHERE ro.rider_id = r.id
                          AND ro.status = 'PENDING'
                          AND ro.expires_at > NOW()
                    ) AS pending_offer_count
                 FROM riders r
                 WHERE r.id = $1
                   AND r.is_available = TRUE
                   AND (
                       r.current_load + (
                           SELECT COUNT(*)
                           FROM rider_offers ro
                           WHERE ro.rider_id = r.id
                             AND ro.status = 'PENDING'
                             AND ro.expires_at > NOW()
                       )
                   ) < r.capacity
                   AND NOT EXISTS (
                       SELECT 1
                       FROM rider_offers ro
                       WHERE ro.order_id = $2
                         AND ro.rider_id = r.id
                   )
                 FOR UPDATE OF r SKIP LOCKED`,
                [riderId, orderId]
            );

            if (riderResult.rowCount) {
                selectedRider = riderResult.rows[0];
                break;
            }
        }

        if (!selectedRider) {
            await client.query("COMMIT");
            console.log(`No eligible rider for order ${orderId}.`);
            await scheduleDispatchRetry(orderId, retryAttempt, effectiveCycleId);
            return;
        }

        // Create an offer expiring after OFFER_TIMEOUT_SECONDS using DB clock.
        const offerResult = await client.query(
            `INSERT INTO rider_offers (
                order_id,
                rider_id,
                status,
                expires_at
             )
             VALUES (
                $1,
                $2,
                'PENDING',
                NOW() + ($3 * INTERVAL '1 second')
             )
             RETURNING id, order_id, rider_id, status, expires_at`,
            [orderId, selectedRider.id, OFFER_TIMEOUT_SECONDS]
        );

        offer = offerResult.rows[0];

        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");

        // Another concurrent dispatch job may have created a pending offer
        // or assignment first — treat unique violations as benign idempotency.
        if (error.code === "23505") {
            console.log(`Concurrent dispatch already handled for order ${orderId}.`);
            return;
        }

        throw error;
    } finally {
        client.release();
    }

    // Schedule offer expiry AFTER commit so an aborted transaction never
    // enqueues an orphan expiry job. Periodic DB sweep covers crashes between
    // commit and enqueue.
    try {
        await dispatchQueue.add(
            "expire-offer",
            {
                offerId: offer.id,
                orderId
            },
            {
                delay: OFFER_TIMEOUT_SECONDS * 1000,
                jobId: `expire-${offer.id}`,
                removeOnComplete: {
                    age: 3600,
                    count: 5000
                }
            }
        );
    } catch (error) {
        console.error(
            `Failed to enqueue expiry job for offer ${offer.id} (DB sweep will recover):`,
            error.message
        );
    }

    await publishRealtimeEvent({
        type: "offer:created",
        order_id: orderId,
        rider_id: selectedRider.id,
        offer_id: offer.id,
        expires_at: offer.expires_at
    });

    console.log(
        `Offer ${offer.id} created for rider ${selectedRider.id}, order ${orderId}.`
    );
}

export async function expireOffer(offerId, orderId) {
    const client = await pool.connect();

    let shouldRedispatch = false;
    let remainingDelay = 0;

    try {
        await client.query("BEGIN");

        const result = await client.query(
            `SELECT id, order_id, status,
                    EXTRACT(EPOCH FROM (expires_at - NOW())) * 1000 AS remaining_ms
             FROM rider_offers
             WHERE id = $1
             FOR UPDATE`,
            [offerId]
        );

        if (!result.rowCount || result.rows[0].status !== "PENDING") {
            await client.query("COMMIT");
            return;
        }

        const offer = result.rows[0];
        orderId = orderId || offer.order_id;
        remainingDelay = Math.max(0, Math.ceil(Number(offer.remaining_ms)));

        if (remainingDelay === 0) {
            await client.query(
                `UPDATE rider_offers
                 SET status = 'EXPIRED'
                 WHERE id = $1
                   AND status = 'PENDING'`,
                [offerId]
            );

            shouldRedispatch = true;
        }

        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }

    if (remainingDelay > 0) {
        await dispatchQueue.add(
            "expire-offer",
            { offerId, orderId },
            {
                delay: remainingDelay,
                jobId: `expire-${offerId}-retry-${Date.now()}`,
                removeOnComplete: {
                    age: 3600,
                    count: 5000
                }
            }
        );

        return;
    }

    if (shouldRedispatch) {
        console.log(`Offer ${offerId} expired. Redispatching order ${orderId}.`);

        await dispatchQueue.add(
            "dispatch-order",
            {
                eventType: "ORDER_READY",
                orderId,
                retryAttempt: 0,
                retryOf: offerId,
                cycleId: offerId
            },
            {
                jobId: `redispatch-${offerId}`,
                removeOnComplete: {
                    age: 3600,
                    count: 5000
                }
            }
        );
    }
}

/**
 * Crash-recovery sweep: expires any PENDING offers whose DB expires_at has
 * passed (for example if Redis restarted or a worker died before scheduling
 * the delayed expiry job) and enqueues redispatch.
 */
async function sweepExpiredOffers() {
    const client = await pool.connect();
    let expiredOffers = [];

    try {
        await client.query("BEGIN");

        const result = await client.query(
            `UPDATE rider_offers
             SET status = 'EXPIRED'
             WHERE id IN (
                 SELECT id
                 FROM rider_offers
                 WHERE status = 'PENDING'
                   AND expires_at <= NOW()
                 ORDER BY expires_at
                 LIMIT 50
                 FOR UPDATE SKIP LOCKED
             )
             RETURNING id, order_id`
        );

        expiredOffers = result.rows;
        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }

    for (const offer of expiredOffers) {
        try {
            await dispatchQueue.add(
                "dispatch-order",
                {
                    eventType: "ORDER_READY",
                    orderId: offer.order_id,
                    retryAttempt: 0,
                    retryOf: offer.id,
                    cycleId: offer.id
                },
                {
                    jobId: `redispatch-${offer.id}`,
                    removeOnComplete: {
                        age: 3600,
                        count: 5000
                    }
                }
            );
        } catch (error) {
            console.error(
                `Failed to redispatch swept offer ${offer.id}:`,
                error.message
            );
        }
    }

    if (expiredOffers.length > 0) {
        console.log(`Swept ${expiredOffers.length} expired offer(s).`);
    }
}

const worker = new Worker(
    QUEUE_NAME,
    async (job) => {
        if (job.name === "dispatch-order") {
            await dispatchOrder(
                job.data.orderId,
                job.data.retryAttempt || 0,
                job.data.cycleId || job.id
            );
            return;
        }

        if (job.name === "expire-offer") {
            await expireOffer(job.data.offerId, job.data.orderId);
            return;
        }

        throw new Error(`Unknown dispatch job: ${job.name}`);
    },
    {
        connection: workerRedis,
        concurrency: Number(process.env.DISPATCH_WORKER_CONCURRENCY || 10)
    }
);

worker.on("completed", (job) => {
    console.log(`Job ${job.id} completed.`);
});

worker.on("failed", (job, error) => {
    console.error(`Job ${job?.id} failed:`, error.message);
});

worker.on("error", (error) => {
    console.error("Dispatch worker error:", error.message);
});

const sweepTimer = setInterval(() => {
    sweepExpiredOffers().catch((error) => {
        console.error("Expired offer sweep error:", error.message);
    });
}, EXPIRED_OFFER_SWEEP_MS);

sweepTimer.unref();

console.log(
    `Dispatch worker started (radius=${DISPATCH_RADIUS_KM}km, offerTimeout=${OFFER_TIMEOUT_SECONDS}s).`
);

let shuttingDown = false;

async function shutdown() {
    if (shuttingDown) return;

    shuttingDown = true;
    clearInterval(sweepTimer);
    console.log("Stopping dispatch worker...");

    try {
        await worker.close();
        await dispatchQueue.close();
        await workerRedis.quit();
        await redis.quit();
        await pool.end();

        console.log("Dispatch worker stopped.");
        process.exit(0);
    } catch (error) {
        console.error("Shutdown error:", error.message);
        process.exit(1);
    }
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
