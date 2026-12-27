import pool from "../../config/db.js";
import redis from "../../config/redis.js";
import { dispatchQueue } from "../../config/dispatch.queue.js";
import { AppError } from "../../utils/errors.js";
import { publishRealtimeEvent, estimateEta } from "../../services/realtime.js";

const GEO_KEY = "riders:geo";
const DATABASE_HEARTBEAT_SECONDS = 60;
const ACTIVE_ORDERS_CACHE_TTL_SECONDS = 15;
const EMPTY_ORDERS_SENTINEL = "__none__";

function getLocationTtlSeconds() {
    const value = Number(process.env.RIDER_OFFLINE_SECONDS || 60);
    return Number.isFinite(value) && value > 0 ? value : 60;
}

async function assertRiderOwnership(riderId, user, allowAdmin = false) {
    const result = await pool.query(
        `SELECT id, user_id, capacity, current_load, is_available
         FROM riders
         WHERE id = $1`,
        [riderId]
    );

    if (!result.rowCount) {
        throw new AppError(404, "RIDER_NOT_FOUND", "Rider profile not found.");
    }

    const rider = result.rows[0];

    if (rider.user_id !== user.id && !(allowAdmin && user.role === "admin")) {
        throw new AppError(
            403,
            "FORBIDDEN",
            "You do not have permission to access this rider profile."
        );
    }

    return rider;
}

async function getActiveOrderIdsForRider(riderId) {
    const cacheKey = `rider:activeOrders:${riderId}`;
    const cached = await redis.smembers(cacheKey);

    if (cached && cached.length > 0) {
        return cached.filter((id) => id !== EMPTY_ORDERS_SENTINEL);
    }

    const result = await pool.query(
        `SELECT order_id
         FROM rider_assignments
         WHERE rider_id = $1
           AND released_at IS NULL`,
        [riderId]
    );

    const orderIds = result.rows.map((row) => row.order_id);

    const pipeline = redis.pipeline();
    pipeline.del(cacheKey);
    if (orderIds.length > 0) {
        pipeline.sadd(cacheKey, ...orderIds);
    } else {
        pipeline.sadd(cacheKey, EMPTY_ORDERS_SENTINEL);
    }
    pipeline.expire(cacheKey, ACTIVE_ORDERS_CACHE_TTL_SECONDS);
    await pipeline.exec();

    return orderIds;
}

async function enqueueRedispatch(offerId, orderId) {
    try {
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
    } catch (error) {
        console.error(
            `Failed to enqueue redispatch for offer ${offerId}:`,
            error.message
        );
    }
}

export async function updateRiderLocation(req, res, next) {
    try {
        const riderId = req.params.id;
        const { latitude, longitude } = req.validatedBody;
        const locationTtl = getLocationTtlSeconds();

        await assertRiderOwnership(riderId, req.user, false);

        const timestamp = Date.now();
        const pipeline = redis.pipeline();

        pipeline.geoadd(GEO_KEY, longitude, latitude, riderId);
        pipeline.set(
            `rider:location:${riderId}:updatedAt`,
            String(timestamp),
            "EX",
            locationTtl
        );
        // Limit PostgreSQL heartbeat writes to once per minute per rider
        // instead of writing on every 5-second GPS ping.
        pipeline.set(
            `rider:heartbeat:${riderId}`,
            "1",
            "EX",
            DATABASE_HEARTBEAT_SECONDS,
            "NX"
        );

        const results = await pipeline.exec();

        if (!results || results.some(([error]) => error)) {
            throw new AppError(
                503,
                "LOCATION_STORAGE_FAILED",
                "Could not store rider location."
            );
        }

        const heartbeatAcquired = results[2][1] === "OK";

        if (heartbeatAcquired) {
            try {
                await pool.query(
                    `UPDATE riders
                     SET last_seen_at = NOW()
                     WHERE id = $1`,
                    [riderId]
                );
            } catch (error) {
                await redis.del(`rider:heartbeat:${riderId}`);
                throw error;
            }
        }

        const updatedAtIso = new Date(timestamp).toISOString();

        // Publish live location updates for any active orders assigned to this rider.
        const activeOrderIds = await getActiveOrderIdsForRider(riderId);
        if (activeOrderIds.length > 0) {
            const orderCoordsResult = await pool.query(
                `SELECT
                    o.id,
                    o.status,
                    o.delivery_latitude,
                    o.delivery_longitude,
                    r.latitude AS restaurant_latitude,
                    r.longitude AS restaurant_longitude
                 FROM orders o
                 JOIN restaurants r ON r.id = o.restaurant_id
                 WHERE o.id = ANY($1::uuid[])`,
                [activeOrderIds]
            );

            for (const row of orderCoordsResult.rows) {
                const eta =
                    row.status === "PICKED_UP"
                        ? estimateEta(
                            latitude,
                            longitude,
                            Number(row.delivery_latitude),
                            Number(row.delivery_longitude),
                            "DELIVERY"
                        )
                        : row.status === "READY"
                            ? estimateEta(
                                latitude,
                                longitude,
                                Number(row.restaurant_latitude),
                                Number(row.restaurant_longitude),
                                "PICKUP"
                            )
                            : null;

                await publishRealtimeEvent({
                    type: "rider:location",
                    order_id: row.id,
                    rider_id: riderId,
                    latitude,
                    longitude,
                    updated_at: updatedAtIso,
                    eta
                });
            }
        }

        return res.json({
            success: true,
            message: "Rider location updated.",
            data: {
                rider_id: riderId,
                latitude,
                longitude,
                updated_at: updatedAtIso
            }
        });
    } catch (error) {
        return next(error);
    }
}

export async function getRiderOffers(req, res, next) {
    try {
        const riderId = req.params.id;
        await assertRiderOwnership(riderId, req.user, true);

        const allowedStatuses = ["PENDING", "ACCEPTED", "REJECTED", "EXPIRED", "CANCELLED"];
        const statusFilter = req.query.status
            ? String(req.query.status).toUpperCase()
            : null;

        if (statusFilter && !allowedStatuses.includes(statusFilter)) {
            throw new AppError(
                400,
                "INVALID_OFFER_STATUS",
                `Status filter must be one of: ${allowedStatuses.join(", ")}.`
            );
        }

        const params = [riderId];
        let statusClause = "";

        if (statusFilter) {
            params.push(statusFilter);
            statusClause = `AND ro.status = $2::offer_status`;
        }

        const result = await pool.query(
            `SELECT
                ro.id,
                ro.order_id,
                ro.rider_id,
                ro.status,
                ro.expires_at,
                ro.created_at,
                (ro.status = 'PENDING' AND ro.expires_at <= NOW()) AS is_expired,
                GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (ro.expires_at - NOW()))))::INTEGER AS seconds_remaining,
                o.status AS order_status,
                o.total AS order_total,
                o.delivery_latitude,
                o.delivery_longitude,
                r.id AS restaurant_id,
                r.name AS restaurant_name,
                r.address AS restaurant_address,
                r.latitude AS restaurant_latitude,
                r.longitude AS restaurant_longitude
             FROM rider_offers ro
             JOIN orders o ON o.id = ro.order_id
             JOIN restaurants r ON r.id = o.restaurant_id
             WHERE ro.rider_id = $1
             ${statusClause}
             ORDER BY ro.created_at DESC`,
            params
        );

        return res.json({
            success: true,
            data: {
                rider_id: riderId,
                offers: result.rows
            }
        });
    } catch (error) {
        return next(error);
    }
}

export async function acceptRiderOffer(req, res, next) {
    const riderId = req.params.id;
    const offerId = req.params.offerId;

    let client = null;
    let expiredOfferOrderId = null;
    let assignmentData = null;

    try {
        // Ownership check runs BEFORE checking out a transaction client so
        // concurrent requests never hold two pool connections simultaneously.
        await assertRiderOwnership(riderId, req.user, false);

        client = await pool.connect();

        // Non-locking lookup to obtain order_id so we can lock rows in canonical
        // deadlock-free order: orders -> riders -> rider_offers.
        const offerLookup = await client.query(
            `SELECT id, order_id, rider_id
             FROM rider_offers
             WHERE id = $1`,
            [offerId]
        );

        if (!offerLookup.rowCount) {
            throw new AppError(404, "OFFER_NOT_FOUND", "Offer not found.");
        }

        const lookup = offerLookup.rows[0];

        if (lookup.rider_id !== riderId) {
            throw new AppError(
                403,
                "FORBIDDEN",
                "This offer does not belong to the specified rider."
            );
        }

        await client.query("BEGIN");

        // 1. Lock order row.
        const orderResult = await client.query(
            `SELECT id, status, restaurant_id, customer_id
             FROM orders
             WHERE id = $1
             FOR UPDATE`,
            [lookup.order_id]
        );

        if (!orderResult.rowCount) {
            throw new AppError(404, "ORDER_NOT_FOUND", "Order not found.");
        }

        const order = orderResult.rows[0];

        // 2. Lock rider row.
        const riderResult = await client.query(
            `SELECT id, user_id, capacity, current_load, is_available
             FROM riders
             WHERE id = $1
             FOR UPDATE`,
            [riderId]
        );

        if (!riderResult.rowCount) {
            throw new AppError(404, "RIDER_NOT_FOUND", "Rider profile not found.");
        }

        const rider = riderResult.rows[0];

        // 3. Lock offer row and evaluate expiry strictly using PostgreSQL NOW().
        const offerResult = await client.query(
            `SELECT
                id,
                order_id,
                rider_id,
                status,
                expires_at,
                (expires_at <= NOW()) AS is_expired
             FROM rider_offers
             WHERE id = $1
             FOR UPDATE`,
            [offerId]
        );

        if (!offerResult.rowCount) {
            throw new AppError(404, "OFFER_NOT_FOUND", "Offer not found.");
        }

        const offer = offerResult.rows[0];

        if (offer.rider_id !== riderId) {
            throw new AppError(
                403,
                "FORBIDDEN",
                "This offer does not belong to the specified rider."
            );
        }

        if (offer.status === "ACCEPTED") {
            throw new AppError(
                409,
                "OFFER_ALREADY_ACCEPTED",
                "This offer has already been accepted."
            );
        }

        if (offer.status === "EXPIRED") {
            throw new AppError(410, "OFFER_EXPIRED", "This offer has expired.");
        }

        if (offer.status === "REJECTED") {
            throw new AppError(
                409,
                "OFFER_ALREADY_REJECTED",
                "This offer has already been rejected."
            );
        }

        if (offer.status === "CANCELLED") {
            throw new AppError(
                409,
                "OFFER_CANCELLED",
                "This offer is no longer available."
            );
        }

        // Handle accept-vs-expiry race: persist EXPIRED state before returning 410.
        if (offer.is_expired) {
            await client.query(
                `UPDATE rider_offers
                 SET status = 'EXPIRED'
                 WHERE id = $1 AND status = 'PENDING'`,
                [offerId]
            );

            await client.query("COMMIT");
            expiredOfferOrderId = order.id;
        } else {
            if (order.status !== "READY") {
                throw new AppError(
                    409,
                    "ORDER_NOT_READY",
                    `Order cannot be accepted in status ${order.status}.`
                );
            }

            // Ensure no other active assignment exists for this order.
            const activeAssignment = await client.query(
                `SELECT id, rider_id
                 FROM rider_assignments
                 WHERE order_id = $1
                   AND released_at IS NULL
                 FOR UPDATE`,
                [order.id]
            );

            if (activeAssignment.rowCount) {
                throw new AppError(
                    409,
                    "ORDER_ALREADY_ASSIGNED",
                    "This order has already been assigned to another rider."
                );
            }

            // Protect rider capacity under lock (DB CHECK constraint is final guard).
            if (rider.current_load >= rider.capacity) {
                throw new AppError(
                    409,
                    "RIDER_CAPACITY_EXCEEDED",
                    "Rider has reached maximum concurrent delivery capacity."
                );
            }

            await client.query(
                `UPDATE rider_offers
                 SET status = 'ACCEPTED'
                 WHERE id = $1`,
                [offerId]
            );

            // Defensively cancel any other pending offers for the same order.
            await client.query(
                `UPDATE rider_offers
                 SET status = 'CANCELLED'
                 WHERE order_id = $1
                   AND id <> $2
                   AND status = 'PENDING'`,
                [order.id, offerId]
            );

            const insertedAssignment = await client.query(
                `INSERT INTO rider_assignments (order_id, rider_id)
                 VALUES ($1, $2)
                 RETURNING id, order_id, rider_id, assigned_at`,
                [order.id, riderId]
            );

            const newLoad = rider.current_load + 1;
            const isAvailable = newLoad < rider.capacity;

            const updatedRider = await client.query(
                `UPDATE riders
                 SET current_load = $1,
                     is_available = $2
                 WHERE id = $3
                 RETURNING id, capacity, current_load, is_available`,
                [newLoad, isAvailable, riderId]
            );

            await client.query(
                `INSERT INTO order_status_history (
                    order_id, from_status, to_status,
                    changed_by_user_id, changed_by_role, note
                 )
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [
                    order.id,
                    order.status,
                    order.status,
                    req.user.id,
                    req.user.role,
                    `Rider ${riderId} accepted offer ${offerId} and was assigned.`
                ]
            );

            await client.query("COMMIT");

            assignmentData = {
                offer: {
                    id: offerId,
                    status: "ACCEPTED"
                },
                assignment: insertedAssignment.rows[0],
                rider: updatedRider.rows[0],
                order_status: order.status
            };
        }
    } catch (error) {
        if (client) {
            try {
                await client.query("ROLLBACK");
            } catch {
                // Preserve original error.
            }
        }

        if (error.code === "23505") {
            return next(
                new AppError(
                    409,
                    "ORDER_ALREADY_ASSIGNED",
                    "This order has already been assigned to another rider."
                )
            );
        }

        if (error.code === "23514") {
            return next(
                new AppError(
                    409,
                    "RIDER_CAPACITY_EXCEEDED",
                    "Rider has reached maximum concurrent delivery capacity."
                )
            );
        }

        return next(error);
    } finally {
        if (client) {
            client.release();
        }
    }

    if (expiredOfferOrderId) {
        await enqueueRedispatch(offerId, expiredOfferOrderId);
        return next(
            new AppError(410, "OFFER_EXPIRED", "This offer has expired.")
        );
    }

    await redis.del(`rider:activeOrders:${riderId}`).catch(() => {});

    await publishRealtimeEvent({
        type: "order:assigned",
        order_id: assignmentData.assignment.order_id,
        rider_id: riderId,
        offer_id: offerId,
        status: assignmentData.order_status,
        assigned_at: assignmentData.assignment.assigned_at
    });

    return res.status(200).json({
        success: true,
        message: "Offer accepted and order assigned successfully.",
        data: assignmentData
    });
}

export async function rejectRiderOffer(req, res, next) {
    const riderId = req.params.id;
    const offerId = req.params.offerId;

    let client = null;
    let orderId = null;
    let wasExpired = false;

    try {
        await assertRiderOwnership(riderId, req.user, false);

        client = await pool.connect();

        await client.query("BEGIN");

        const offerResult = await client.query(
            `SELECT
                id,
                order_id,
                rider_id,
                status,
                (expires_at <= NOW()) AS is_expired
             FROM rider_offers
             WHERE id = $1
             FOR UPDATE`,
            [offerId]
        );

        if (!offerResult.rowCount) {
            throw new AppError(404, "OFFER_NOT_FOUND", "Offer not found.");
        }

        const offer = offerResult.rows[0];

        if (offer.rider_id !== riderId) {
            throw new AppError(
                403,
                "FORBIDDEN",
                "This offer does not belong to the specified rider."
            );
        }

        if (offer.status === "ACCEPTED") {
            throw new AppError(
                409,
                "OFFER_ALREADY_ACCEPTED",
                "An accepted offer cannot be rejected."
            );
        }

        if (offer.status === "REJECTED") {
            throw new AppError(
                409,
                "OFFER_ALREADY_REJECTED",
                "This offer has already been rejected."
            );
        }

        if (offer.status === "EXPIRED") {
            throw new AppError(410, "OFFER_EXPIRED", "This offer has expired.");
        }

        if (offer.status === "CANCELLED") {
            throw new AppError(
                409,
                "OFFER_CANCELLED",
                "This offer is no longer available."
            );
        }

        orderId = offer.order_id;

        if (offer.is_expired) {
            await client.query(
                `UPDATE rider_offers
                 SET status = 'EXPIRED'
                 WHERE id = $1 AND status = 'PENDING'`,
                [offerId]
            );
            wasExpired = true;
        } else {
            await client.query(
                `UPDATE rider_offers
                 SET status = 'REJECTED'
                 WHERE id = $1 AND status = 'PENDING'`,
                [offerId]
            );
        }

        await client.query("COMMIT");
    } catch (error) {
        if (client) {
            try {
                await client.query("ROLLBACK");
            } catch {
                // Preserve original error.
            }
        }
        return next(error);
    } finally {
        if (client) {
            client.release();
        }
    }

    await enqueueRedispatch(offerId, orderId);

    if (wasExpired) {
        return next(
            new AppError(410, "OFFER_EXPIRED", "This offer has expired.")
        );
    }

    await publishRealtimeEvent({
        type: "offer:rejected",
        order_id: orderId,
        rider_id: riderId,
        offer_id: offerId
    });

    return res.status(200).json({
        success: true,
        message: "Offer rejected. Dispatch will try another eligible rider.",
        data: {
            offer: {
                id: offerId,
                order_id: orderId,
                rider_id: riderId,
                status: "REJECTED"
            }
        }
    });
}
