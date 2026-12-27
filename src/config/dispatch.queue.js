import { Queue } from "bullmq";
import redis from "./redis.js";

export const dispatchQueue = new Queue("dispatch", {
    connection: redis,

    defaultJobOptions: {
        attempts: 5,

        backoff: {
            type: "exponential",
            delay: 2000
        },

        // Bound retained completed/failed jobs while keeping recent ones
        // for idempotency and inspection. Outbox publisher jobs override
        // removeOnComplete: false to prevent duplicate dispatch from the same event.
        removeOnComplete: {
            age: 3600,
            count: 5000
        },

        removeOnFail: 1000
    }
});

dispatchQueue.on("error", (error) => {
    console.error("Dispatch queue error:", error.message);
});
