import dotenv from "dotenv";
dotenv.config();

import pool from "../config/db.js";
import redis from "../config/redis.js";
import { dispatchQueue } from "../config/dispatch.queue.js";

const BATCH_SIZE = 20;
const POLL_INTERVAL_MS = Number(process.env.OUTBOX_POLL_INTERVAL_MS || 500);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function publishBatch() {
    const client = await pool.connect();
    let lockedEvents = [];

    try {
        await client.query("BEGIN");

        // Lock a batch so multiple publisher processes
        // do not publish the same events simultaneously.
        const result = await client.query(
            `SELECT
                id,
                event_type,
                aggregate_id,
                payload
             FROM outbox_events
             WHERE processed_at IS NULL
             ORDER BY created_at
             LIMIT $1
             FOR UPDATE SKIP LOCKED`,
            [BATCH_SIZE]
        );

        lockedEvents = result.rows;

        if (lockedEvents.length === 0) {
            await client.query("COMMIT");
            return 0;
        }

        for (const event of lockedEvents) {
            await dispatchQueue.add(
                "dispatch-order",
                {
                    eventId: event.id,
                    eventType: event.event_type,
                    orderId: event.aggregate_id,
                    payload: event.payload,
                    cycleId: event.id
                },
                {
                    // UUID-based stable job ID; retain completed job so a
                    // publisher retry cannot recreate a job for the same outbox event.
                    jobId: `dispatch-${event.id}`,
                    removeOnComplete: false
                }
            );

            await client.query(
                `UPDATE outbox_events
                 SET processed_at = NOW(),
                     attempts = attempts + 1,
                     last_error = NULL
                 WHERE id = $1`,
                [event.id]
            );
        }

        await client.query("COMMIT");

        console.log(`Published ${lockedEvents.length} dispatch event(s).`);

        return lockedEvents.length;
    } catch (error) {
        try {
            await client.query("ROLLBACK");
        } catch {
            // Preserve the original error.
        }

        if (lockedEvents.length > 0) {
            try {
                await pool.query(
                    `UPDATE outbox_events
                     SET attempts = attempts + 1,
                         last_error = $2
                     WHERE id = ANY($1::uuid[])
                       AND processed_at IS NULL`,
                    [
                        lockedEvents.map((event) => event.id),
                        error.message
                    ]
                );
            } catch (updateError) {
                console.error(
                    "Could not record outbox error:",
                    updateError.message
                );
            }
        }

        throw error;
    } finally {
        client.release();
    }
}

let shuttingDown = false;

async function startPublisher() {
    console.log("Outbox publisher started.");

    while (!shuttingDown) {
        try {
            const published = await publishBatch();

            if (published === 0) {
                await delay(POLL_INTERVAL_MS);
            }
        } catch (error) {
            console.error("Outbox publisher failed:", error.message);
            await delay(3000);
        }
    }
}

async function shutdown() {
    if (shuttingDown) return;

    shuttingDown = true;
    console.log("Stopping outbox publisher...");

    try {
        await dispatchQueue.close();
        await redis.quit();
        await pool.end();

        console.log("Outbox publisher stopped.");
        process.exit(0);
    } catch (error) {
        console.error("Shutdown error:", error.message);
        process.exit(1);
    }
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

startPublisher();
