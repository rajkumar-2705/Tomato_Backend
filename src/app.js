import express from "express";
import helmet from "helmet";
import cors from "cors";
import pinoHttp from "pino-http";
import swaggerUi from "swagger-ui-express";

import authRoutes from "./modules/auth/auth.routes.js";
import orderRoutes from "./modules/orders/order.routes.js";
import paymentRoutes from "./modules/payments/payment.routes.js";
import riderRoutes from "./modules/riders/rider.routes.js";
import evalRoutes from "./modules/eval/eval.routes.js";
import supportRoutes from "./modules/support/support.routes.js";

import openApiSpec from "./docs/openapi.js";
import pool from "./config/db.js";
import redis from "./config/redis.js";
import { errorHandler } from "./utils/errors.js";

export function createApp() {
    const app = express();

    app.use(
        helmet({
            contentSecurityPolicy: false
        })
    );

    const corsOrigin = process.env.CORS_ORIGIN;
    app.use(
        cors({
            origin: !corsOrigin || corsOrigin === "*"
                ? true
                : corsOrigin.split(",").map((origin) => origin.trim())
        })
    );

    if (process.env.NODE_ENV !== "test") {
        app.use(
            pinoHttp({
                redact: {
                    paths: [
                        "req.headers.authorization",
                        'req.headers["x-signature"]',
                        "req.body.password"
                    ],
                    censor: "[REDACTED]"
                }
            })
        );
    }

    app.use(
        express.json({
            limit: "1mb",
            verify: (req, res, buffer) => {
                req.rawBody = Buffer.from(buffer);
            }
        })
    );

    app.get("/health", async (req, res, next) => {
        try {
            await pool.query("SELECT 1");
            await redis.ping();

            res.json({
                success: true,
                message: "Tomato Live API is healthy.",
                services: {
                    api: "connected",
                    postgres: "connected",
                    redis: "connected"
                },
                timestamp: new Date().toISOString()
            });
        } catch (error) {
            next(error);
        }
    });

    app.get("/api-docs.json", (req, res) => {
        res.json(openApiSpec);
    });

    app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(openApiSpec));

    app.use("/api/auth", authRoutes);
    app.use("/api/orders", orderRoutes);
    app.use("/api/payments", paymentRoutes);
    app.use("/api/riders", riderRoutes);
    app.use("/api/eval", evalRoutes);
    app.use("/api/support", supportRoutes);

    app.use((req, res) => {
        res.status(404).json({
            success: false,
            error: {
                code: "ROUTE_NOT_FOUND",
                message: "The requested API route does not exist."
            }
        });
    });

    app.use(errorHandler);

    return app;
}

const app = createApp();
export default app;
