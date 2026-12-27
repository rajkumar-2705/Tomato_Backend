import pool from "../../config/db.js";
import redis from "../../config/redis.js";
import { AppError } from "../../utils/errors.js";
import { estimateEta } from "../../services/realtime.js";
import { verifyOrderAccess } from "../orders/order.controller.js";

const GEO_KEY = "riders:geo";

/**
 * In-memory registry of active SSE connections per orderId on this API node.
 * Backed by Redis Pub/Sub so horizontal scaling across nodes works seamlessly.
 */
const sseSubscribers = new Map();

export function addSseSubscriber(orderId, res) {
    if (!sseSubscribers.has(orderId)) {
        sseSubscribers.set(orderId, new Set());
    }
    sseSubscribers.get(orderId).add(res);
}

export function removeSseSubscriber(orderId, res) {
    const clients = sseSubscribers.get(orderId);
    if (!clients) return;
    clients.delete(res);
    if (clients.size === 0) {
        sseSubscribers.delete(orderId);
    }
}

export function broadcastSseEvent(event) {
    if (!event?.order_id) return;
    const clients = sseSubscribers.get(event.order_id);
    if (!clients || clients.size === 0) return;

    const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const res of clients) {
        try {
            res.write(payload);
        } catch {
            removeSseSubscriber(event.order_id, res);
        }
    }
}

export async function getRiderLiveLocation(riderId) {
    const [position, updatedAt] = await Promise.all([
        redis.geopos(GEO_KEY, riderId),
        redis.get(`rider:location:${riderId}:updatedAt`)
    ]);

    const coords = position && position[0] ? position[0] : null;
    if (!coords || updatedAt === null) {
        return null;
    }

    const longitude = Number(coords[0]);
    const latitude = Number(coords[1]);
    const updatedAtMs = Number(updatedAt);

    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
        return null;
    }

    return {
        latitude,
        longitude,
        updated_at: Number.isFinite(updatedAtMs)
            ? new Date(updatedAtMs).toISOString()
            : null,
        is_fresh: true
    };
}

export async function buildTrackingSnapshot(orderId) {
    const result = await pool.query(
        `SELECT
            o.id,
            o.status,
            o.payment_status,
            o.delivery_latitude,
            o.delivery_longitude,
            o.created_at,
            o.updated_at,
            r.id AS restaurant_id,
            r.name AS restaurant_name,
            r.latitude AS restaurant_latitude,
            r.longitude AS restaurant_longitude,
            ra.rider_id AS assigned_rider_id,
            ra.assigned_at,
            ru.name AS assigned_rider_name,
            ru.phone AS assigned_rider_phone
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         LEFT JOIN rider_assignments ra
           ON ra.order_id = o.id AND ra.released_at IS NULL
         LEFT JOIN riders rd ON rd.id = ra.rider_id
         LEFT JOIN users ru ON ru.id = rd.user_id
         WHERE o.id = $1`,
        [orderId]
    );

    if (!result.rowCount) {
        return null;
    }

    const row = result.rows[0];
    let rider = null;
    let location = null;
    let eta = null;

    if (row.assigned_rider_id) {
        location = await getRiderLiveLocation(row.assigned_rider_id);
        rider = {
            id: row.assigned_rider_id,
            name: row.assigned_rider_name,
            phone: row.assigned_rider_phone,
            assigned_at: row.assigned_at,
            location
        };

        if (location) {
            if (row.status === "PICKED_UP") {
                eta = estimateEta(
                    location.latitude,
                    location.longitude,
                    Number(row.delivery_latitude),
                    Number(row.delivery_longitude),
                    "DELIVERY"
                );
            } else if (row.status === "READY") {
                eta = estimateEta(
                    location.latitude,
                    location.longitude,
                    Number(row.restaurant_latitude),
                    Number(row.restaurant_longitude),
                    "PICKUP"
                );
            }
        }
    }

    return {
        order_id: row.id,
        status: row.status,
        payment_status: row.payment_status,
        restaurant: {
            id: row.restaurant_id,
            name: row.restaurant_name,
            latitude: row.restaurant_latitude,
            longitude: row.restaurant_longitude
        },
        delivery: {
            latitude: row.delivery_latitude,
            longitude: row.delivery_longitude
        },
        rider,
        eta,
        updated_at: row.updated_at
    };
}

export async function getOrderTracking(req, res, next) {
    try {
        const orderId = req.params.id;
        const snapshot = await buildTrackingSnapshot(orderId);

        if (!snapshot) {
            throw new AppError(404, "ORDER_NOT_FOUND", "Order not found.");
        }

        const hasAccess = await verifyOrderAccess(orderId, req.user, true);
        if (!hasAccess) {
            throw new AppError(
                403,
                "FORBIDDEN",
                "You do not have permission to track this order."
            );
        }

        return res.json({
            success: true,
            data: snapshot
        });
    } catch (error) {
        return next(error);
    }
}

export async function streamOrderTracking(req, res, next) {
    try {
        const orderId = req.params.id;
        const snapshot = await buildTrackingSnapshot(orderId);

        if (!snapshot) {
            throw new AppError(404, "ORDER_NOT_FOUND", "Order not found.");
        }

        const hasAccess = await verifyOrderAccess(orderId, req.user, true);
        if (!hasAccess) {
            throw new AppError(
                403,
                "FORBIDDEN",
                "You do not have permission to track this order."
            );
        }

        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders?.();

        res.write(`event: order:snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);

        addSseSubscriber(orderId, res);

        const keepAlive = setInterval(() => {
            try {
                res.write(": ping\n\n");
            } catch {
                clearInterval(keepAlive);
                removeSseSubscriber(orderId, res);
            }
        }, 25000);

        req.on("close", () => {
            clearInterval(keepAlive);
            removeSseSubscriber(orderId, res);
        });
    } catch (error) {
        return next(error);
    }
}
