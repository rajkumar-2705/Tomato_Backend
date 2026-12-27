import http from "node:http";
import dotenv from "dotenv";
import jwt from "jsonwebtoken";
import { Server as SocketIOServer } from "socket.io";

dotenv.config();

import app from "./app.js";
import pool, { testDatabase } from "./config/db.js";
import redis from "./config/redis.js";
import { dispatchQueue } from "./config/dispatch.queue.js";
import { subscribeRealtimeEvents } from "./services/realtime.js";
import { verifyOrderAccess } from "./modules/orders/order.controller.js";
import {
    buildTrackingSnapshot,
    broadcastSseEvent
} from "./modules/orders/tracking.controller.js";

const PORT = Number(process.env.PORT || 5000);
const allowedRoles = ["customer", "restaurant", "rider", "admin"];
const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function setupSocketIO(httpServer) {
    const corsOrigin = process.env.CORS_ORIGIN;
    const io = new SocketIOServer(httpServer, {
        cors: {
            origin: !corsOrigin || corsOrigin === "*"
                ? true
                : corsOrigin.split(",").map((origin) => origin.trim())
        }
    });

    // Authenticate Socket.IO handshake using JWT.
    io.use((socket, next) => {
        try {
            const authHeader = socket.handshake.headers?.authorization;
            const token =
                socket.handshake.auth?.token ||
                (authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null);

            if (!token) {
                return next(new Error("UNAUTHORIZED"));
            }

            const secret = process.env.JWT_SECRET;
            if (!secret) {
                return next(new Error("SERVER_CONFIG_ERROR"));
            }

            const decoded = jwt.verify(token, secret);
            if (
                typeof decoded === "string" ||
                !decoded.sub ||
                !allowedRoles.includes(decoded.role)
            ) {
                return next(new Error("INVALID_TOKEN"));
            }

            socket.data.user = {
                id: decoded.sub,
                role: decoded.role
            };

            return next();
        } catch {
            return next(new Error("INVALID_TOKEN"));
        }
    });

    io.on("connection", (socket) => {
        socket.on("order:join", async (orderId, ack) => {
            try {
                if (typeof orderId !== "string" || !uuidRegex.test(orderId)) {
                    const err = { ok: false, error: "INVALID_ORDER_ID" };
                    if (typeof ack === "function") ack(err);
                    return;
                }

                const snapshot = await buildTrackingSnapshot(orderId);
                if (!snapshot) {
                    const err = { ok: false, error: "ORDER_NOT_FOUND" };
                    if (typeof ack === "function") ack(err);
                    return;
                }

                const hasAccess = await verifyOrderAccess(orderId, socket.data.user, true);
                if (!hasAccess) {
                    const err = { ok: false, error: "FORBIDDEN" };
                    if (typeof ack === "function") ack(err);
                    return;
                }

                await socket.join(`order:${orderId}`);
                socket.emit("order:snapshot", snapshot);

                if (typeof ack === "function") {
                    ack({ ok: true, order_id: orderId });
                }
            } catch (error) {
                console.error("Socket order:join failed:", error.message);
                if (typeof ack === "function") {
                    ack({ ok: false, error: "INTERNAL_ERROR" });
                }
            }
        });

        socket.on("order:leave", async (orderId) => {
            if (typeof orderId === "string") {
                await socket.leave(`order:${orderId}`);
            }
        });
    });

    return io;
}

async function startServer() {
    let subscriber = null;

    try {
        await testDatabase();
        await redis.ping();

        const httpServer = http.createServer(app);
        const io = setupSocketIO(httpServer);

        subscriber = subscribeRealtimeEvents((event) => {
            if (!event?.order_id) return;
            io.to(`order:${event.order_id}`).emit(event.type, event);
            broadcastSseEvent(event);
        });

        httpServer.listen(PORT, () => {
            console.log(`Tomato Live API & Socket.IO running on port ${PORT}`);
            console.log(`Swagger UI available at http://localhost:${PORT}/api-docs`);
        });

        let shuttingDown = false;
        const shutdown = async () => {
            if (shuttingDown) return;
            shuttingDown = true;
            console.log("Shutting down Tomato Live API...");

            try {
                io.close();
                await new Promise((resolve) => httpServer.close(resolve));
                if (subscriber) await subscriber.quit();
                await dispatchQueue.close();
                await redis.quit();
                await pool.end();
                console.log("Server stopped cleanly.");
                process.exit(0);
            } catch (error) {
                console.error("Graceful shutdown error:", error.message);
                process.exit(1);
            }
        };

        process.on("SIGINT", shutdown);
        process.on("SIGTERM", shutdown);
    } catch (error) {
        console.error("Failed to start server:", error);
        process.exit(1);
    }
}

startServer();
