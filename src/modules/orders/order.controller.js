import pool from "../../config/db.js";
import redis from "../../config/redis.js";
import { AppError } from "../../utils/errors.js";
import { publishRealtimeEvent } from "../../services/realtime.js";

function moneyToCents(value) {
    return Math.round(value * 100);
}

export async function getOrderById(orderId) {
    const result = await pool.query(
        `SELECT
            o.id,
            o.customer_id,
            o.restaurant_id,
            o.status,
            o.total,
            o.payment_status,
            o.delivery_latitude,
            o.delivery_longitude,
            o.created_at,
            o.updated_at,
            r.name AS restaurant_name,
            r.latitude AS restaurant_latitude,
            r.longitude AS restaurant_longitude,
            p.status AS payment_record_status,
            ra.rider_id AS assigned_rider_id,
            ra.assigned_at,
            ra.released_at,
            ru.name AS assigned_rider_name,
            ru.phone AS assigned_rider_phone
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         LEFT JOIN payments p ON p.order_id = o.id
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

    const [itemsResult, historyResult] = await Promise.all([
        pool.query(
            `SELECT id, item_name, quantity, unit_price, subtotal
             FROM order_items
             WHERE order_id = $1
             ORDER BY id`,
            [orderId]
        ),
        pool.query(
            `SELECT id, from_status, to_status, changed_by_role, note, created_at
             FROM order_status_history
             WHERE order_id = $1
             ORDER BY created_at ASC`,
            [orderId]
        )
    ]);

    const assignedRider = row.assigned_rider_id
        ? {
            id: row.assigned_rider_id,
            name: row.assigned_rider_name,
            phone: row.assigned_rider_phone,
            assigned_at: row.assigned_at
        }
        : null;

    return {
        id: row.id,
        customer_id: row.customer_id,
        restaurant_id: row.restaurant_id,
        restaurant_name: row.restaurant_name,
        restaurant_latitude: row.restaurant_latitude,
        restaurant_longitude: row.restaurant_longitude,
        status: row.status,
        total: row.total,
        payment_status: row.payment_status,
        payment_record_status: row.payment_record_status,
        delivery_latitude: row.delivery_latitude,
        delivery_longitude: row.delivery_longitude,
        created_at: row.created_at,
        updated_at: row.updated_at,
        assigned_rider: assignedRider,
        items: itemsResult.rows,
        status_history: historyResult.rows
    };
}

export async function verifyOrderAccess(orderId, user, allowReleasedRider = false) {
    if (user.role === "admin") {
        return true;
    }

    if (user.role === "customer") {
        const result = await pool.query(
            `SELECT 1
             FROM orders o
             JOIN customers c ON c.id = o.customer_id
             WHERE o.id = $1 AND c.user_id = $2`,
            [orderId, user.id]
        );
        return result.rowCount > 0;
    }

    if (user.role === "restaurant") {
        const result = await pool.query(
            `SELECT 1
             FROM orders o
             JOIN restaurants r ON r.id = o.restaurant_id
             WHERE o.id = $1 AND r.user_id = $2`,
            [orderId, user.id]
        );
        return result.rowCount > 0;
    }

    if (user.role === "rider") {
        const releaseClause = allowReleasedRider ? "" : "AND ra.released_at IS NULL";
        const result = await pool.query(
            `SELECT 1
             FROM rider_assignments ra
             JOIN riders r ON r.id = ra.rider_id
             WHERE ra.order_id = $1
               AND r.user_id = $2
               ${releaseClause}`,
            [orderId, user.id]
        );
        return result.rowCount > 0;
    }

    return false;
}

export async function createOrder(req, res, next) {
    let client = await pool.connect();
    let orderIdToReturn = null;
    let isExisting = false;

    try {
        const idempotencyKey = req.get("Idempotency-Key");

        if (
            !idempotencyKey ||
            idempotencyKey.length < 8 ||
            idempotencyKey.length > 128
        ) {
            throw new AppError(
                400,
                "INVALID_IDEMPOTENCY_KEY",
                "Provide an Idempotency-Key header between 8 and 128 characters."
            );
        }

        const {
            restaurant_id,
            items,
            delivery_latitude,
            delivery_longitude
        } = req.validatedBody;

        await client.query("BEGIN");

        const customerResult = await client.query(
            "SELECT id FROM customers WHERE user_id = $1",
            [req.user.id]
        );

        if (!customerResult.rowCount) {
            throw new AppError(
                404,
                "CUSTOMER_NOT_FOUND",
                "Customer profile not found."
            );
        }

        const customerId = customerResult.rows[0].id;

        const existingOrder = await client.query(
            `SELECT id
             FROM orders
             WHERE customer_id = $1 AND idempotency_key = $2`,
            [customerId, idempotencyKey]
        );

        if (existingOrder.rowCount) {
            await client.query("COMMIT");
            orderIdToReturn = existingOrder.rows[0].id;
            isExisting = true;
        } else {
            const restaurantResult = await client.query(
                `SELECT id
                 FROM restaurants
                 WHERE id = $1 AND is_open = TRUE`,
                [restaurant_id]
            );

            if (!restaurantResult.rowCount) {
                throw new AppError(
                    404,
                    "RESTAURANT_UNAVAILABLE",
                    "Restaurant does not exist or is currently closed."
                );
            }

            const totalCents = items.reduce(
                (sum, item) => sum + moneyToCents(item.unit_price) * item.quantity,
                0
            );

            const total = (totalCents / 100).toFixed(2);

            const orderResult = await client.query(
                `INSERT INTO orders (
                    customer_id,
                    restaurant_id,
                    status,
                    total,
                    payment_status,
                    idempotency_key,
                    delivery_latitude,
                    delivery_longitude
                )
                VALUES ($1, $2, 'PLACED', $3, 'PENDING', $4, $5, $6)
                RETURNING id`,
                [
                    customerId,
                    restaurant_id,
                    total,
                    idempotencyKey,
                    delivery_latitude,
                    delivery_longitude
                ]
            );

            const orderId = orderResult.rows[0].id;

            for (const item of items) {
                const subtotal = (
                    (moneyToCents(item.unit_price) * item.quantity) / 100
                ).toFixed(2);

                await client.query(
                    `INSERT INTO order_items (
                        order_id,
                        item_name,
                        quantity,
                        unit_price,
                        subtotal
                    )
                    VALUES ($1, $2, $3, $4, $5)`,
                    [
                        orderId,
                        item.item_name,
                        item.quantity,
                        item.unit_price.toFixed(2),
                        subtotal
                    ]
                );
            }

            await client.query(
                `INSERT INTO payments (order_id, amount, status)
                 VALUES ($1, $2, 'PENDING')`,
                [orderId, total]
            );

            await client.query(
                `INSERT INTO order_status_history (
                    order_id, from_status, to_status,
                    changed_by_user_id, changed_by_role, note
                 )
                 VALUES ($1, NULL, 'PLACED', $2, $3, 'Order placed by customer.')`,
                [orderId, req.user.id, req.user.role]
            );

            await client.query("COMMIT");
            orderIdToReturn = orderId;
        }
    } catch (error) {
        try {
            await client.query("ROLLBACK");
        } catch {
            // Preserve original error.
        }

        // Release the transaction client BEFORE any fallback pool queries
        // so high concurrency cannot starve the connection pool.
        client.release();
        client = null;

        if (error.code === "23505") {
            try {
                const customer = await pool.query(
                    "SELECT id FROM customers WHERE user_id = $1",
                    [req.user.id]
                );

                if (customer.rowCount) {
                    const existing = await pool.query(
                        `SELECT id FROM orders
                         WHERE customer_id = $1 AND idempotency_key = $2`,
                        [customer.rows[0].id, req.get("Idempotency-Key")]
                    );

                    if (existing.rowCount) {
                        const order = await getOrderById(existing.rows[0].id);

                        return res.status(200).json({
                            success: true,
                            message: "Existing order returned for this idempotency key.",
                            data: { order }
                        });
                    }
                }
            } catch (lookupError) {
                return next(lookupError);
            }
        }

        return next(error);
    } finally {
        if (client) {
            client.release();
            client = null;
        }
    }

    try {
        const order = await getOrderById(orderIdToReturn);

        return res.status(isExisting ? 200 : 201).json({
            success: true,
            message: isExisting
                ? "Existing order returned for this idempotency key."
                : "Order created. Awaiting payment confirmation.",
            data: { order }
        });
    } catch (error) {
        return next(error);
    }
}

export async function updateOrderStatus(req, res, next) {
    const client = await pool.connect();
    let releasedRiderId = null;
    let updatedOrder = null;
    let previousStatus = null;

    try {
        const { status: targetStatus, note } = req.validatedBody;
        const orderId = req.params.id;
        const user = req.user;

        // Enforce role-based authorization per target status.
        if ((targetStatus === "ACCEPTED" || targetStatus === "READY") && user.role !== "restaurant") {
            throw new AppError(
                403,
                "FORBIDDEN",
                `Only the restaurant can mark an order as ${targetStatus}.`
            );
        }

        if ((targetStatus === "PICKED_UP" || targetStatus === "DELIVERED") && user.role !== "rider") {
            throw new AppError(
                403,
                "FORBIDDEN",
                `Only the assigned rider can mark an order as ${targetStatus}.`
            );
        }

        await client.query("BEGIN");

        // Canonical lock order: orders -> riders -> rider_assignments -> rider_offers
        const orderResult = await client.query(
            `SELECT
                o.id,
                o.customer_id,
                o.restaurant_id,
                o.status,
                o.payment_status,
                c.user_id AS customer_user_id,
                r.user_id AS restaurant_user_id
             FROM orders o
             JOIN customers c ON c.id = o.customer_id
             JOIN restaurants r ON r.id = o.restaurant_id
             WHERE o.id = $1
             FOR UPDATE OF o`,
            [orderId]
        );

        if (!orderResult.rowCount) {
            throw new AppError(404, "ORDER_NOT_FOUND", "Order not found.");
        }

        const order = orderResult.rows[0];
        previousStatus = order.status;

        // Verify ownership according to role.
        if (user.role === "restaurant" && order.restaurant_user_id !== user.id) {
            throw new AppError(
                403,
                "FORBIDDEN",
                "You can only update orders belonging to your restaurant."
            );
        }

        if (user.role === "customer" && order.customer_user_id !== user.id) {
            throw new AppError(
                403,
                "FORBIDDEN",
                "You can only cancel your own orders."
            );
        }

        // Look up any active assignment without locking yet so we lock `riders`
        // before `rider_assignments`.
        const activeAssignmentLookup = await client.query(
            `SELECT ra.id, ra.rider_id, rd.user_id AS rider_user_id
             FROM rider_assignments ra
             JOIN riders rd ON rd.id = ra.rider_id
             WHERE ra.order_id = $1
               AND ra.released_at IS NULL`,
            [orderId]
        );

        const activeAssignment = activeAssignmentLookup.rows[0] || null;

        if (user.role === "rider") {
            if (!activeAssignment || activeAssignment.rider_user_id !== user.id) {
                throw new AppError(
                    403,
                    "FORBIDDEN",
                    "Only the rider actively assigned to this order can update delivery status."
                );
            }
        }

        // Idempotent repeat of the current status.
        if (order.status === targetStatus) {
            await client.query("COMMIT");

            return res.json({
                success: true,
                message: "Order already has this status.",
                data: {
                    order: {
                        id: order.id,
                        status: order.status,
                        payment_status: order.payment_status
                    }
                }
            });
        }

        // Validate state transitions and role cancellation rules.
        if (targetStatus === "ACCEPTED") {
            if (order.status !== "PLACED") {
                throw new AppError(
                    409,
                    "INVALID_STATUS_TRANSITION",
                    "Only a PLACED order can be accepted."
                );
            }

            if (order.payment_status !== "SUCCESS") {
                throw new AppError(
                    409,
                    "PAYMENT_NOT_CONFIRMED",
                    "An order cannot be accepted before successful payment confirmation."
                );
            }
        } else if (targetStatus === "READY") {
            if (order.status !== "ACCEPTED") {
                throw new AppError(
                    409,
                    "INVALID_STATUS_TRANSITION",
                    "Only an ACCEPTED order can be marked READY."
                );
            }
        } else if (targetStatus === "PICKED_UP") {
            if (order.status !== "READY") {
                throw new AppError(
                    409,
                    "INVALID_STATUS_TRANSITION",
                    "Only a READY order can be marked PICKED_UP."
                );
            }
        } else if (targetStatus === "DELIVERED") {
            if (order.status !== "PICKED_UP") {
                throw new AppError(
                    409,
                    "INVALID_STATUS_TRANSITION",
                    "Only a PICKED_UP order can be marked DELIVERED."
                );
            }
        } else if (targetStatus === "CANCELLED") {
            if (order.status === "DELIVERED" || order.status === "CANCELLED") {
                throw new AppError(
                    409,
                    "INVALID_STATUS_TRANSITION",
                    `Order in status ${order.status} cannot be cancelled.`
                );
            }

            if (user.role === "rider") {
                throw new AppError(
                    403,
                    "FORBIDDEN",
                    "Riders cannot cancel orders."
                );
            }

            if (user.role === "customer" && !["PLACED", "ACCEPTED"].includes(order.status)) {
                throw new AppError(
                    409,
                    "CANNOT_CANCEL_ORDER",
                    "Customers can only cancel orders before they are READY."
                );
            }

            if (user.role === "restaurant" && !["PLACED", "ACCEPTED", "READY"].includes(order.status)) {
                throw new AppError(
                    409,
                    "CANNOT_CANCEL_ORDER",
                    "Restaurants cannot cancel orders after pickup."
                );
            }
        }

        // Release rider capacity on DELIVERED or CANCELLED (if assigned).
        if ((targetStatus === "DELIVERED" || targetStatus === "CANCELLED") && activeAssignment) {
            const riderLock = await client.query(
                `SELECT id, capacity, current_load
                 FROM riders
                 WHERE id = $1
                 FOR UPDATE`,
                [activeAssignment.rider_id]
            );

            const released = await client.query(
                `UPDATE rider_assignments
                 SET released_at = NOW()
                 WHERE id = $1
                   AND released_at IS NULL
                 RETURNING id, rider_id`,
                [activeAssignment.id]
            );

            if (released.rowCount && riderLock.rowCount) {
                const rider = riderLock.rows[0];
                const newLoad = Math.max(0, rider.current_load - 1);
                const isAvailable = newLoad < rider.capacity;

                await client.query(
                    `UPDATE riders
                     SET current_load = $1,
                         is_available = $2
                     WHERE id = $3`,
                    [newLoad, isAvailable, rider.id]
                );

                releasedRiderId = rider.id;
            }
        }

        // On cancellation, cancel any pending offers for this order.
        if (targetStatus === "CANCELLED") {
            await client.query(
                `UPDATE rider_offers
                 SET status = 'CANCELLED'
                 WHERE order_id = $1
                   AND status = 'PENDING'`,
                [orderId]
            );
        }

        const updated = await client.query(
            `UPDATE orders
             SET status = $1, updated_at = NOW()
             WHERE id = $2
             RETURNING id, status, payment_status, updated_at`,
            [targetStatus, orderId]
        );

        updatedOrder = updated.rows[0];

        // Record audit entry for every status change.
        await client.query(
            `INSERT INTO order_status_history (
                order_id, from_status, to_status,
                changed_by_user_id, changed_by_role, note
             )
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [
                orderId,
                previousStatus,
                targetStatus,
                user.id,
                user.role,
                note || `Status changed from ${previousStatus} to ${targetStatus}.`
            ]
        );

        // Transactional outbox: save dispatch event atomically with READY status.
        if (targetStatus === "READY") {
            await client.query(
                `INSERT INTO outbox_events (
                    event_key,
                    event_type,
                    aggregate_id,
                    payload
                )
                VALUES ($1, $2, $3, $4::jsonb)
                ON CONFLICT (event_key) DO NOTHING`,
                [
                    `ORDER_READY:${orderId}`,
                    "ORDER_READY",
                    orderId,
                    JSON.stringify({
                        order_id: orderId,
                        restaurant_id: order.restaurant_id
                    })
                ]
            );
        }

        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");
        return next(error);
    } finally {
        client.release();
    }

    if (releasedRiderId) {
        await redis.del(`rider:activeOrders:${releasedRiderId}`).catch(() => {});
    }

    await publishRealtimeEvent({
        type: "order:status",
        order_id: updatedOrder.id,
        previous_status: previousStatus,
        status: updatedOrder.status,
        payment_status: updatedOrder.payment_status,
        updated_at: updatedOrder.updated_at,
        released_rider_id: releasedRiderId
    });

    return res.json({
        success: true,
        message: `Order status updated to ${updatedOrder.status}.`,
        data: {
            order: updatedOrder
        }
    });
}

export async function getOrder(req, res, next) {
    try {
        const order = await getOrderById(req.params.id);

        if (!order) {
            throw new AppError(404, "ORDER_NOT_FOUND", "Order not found.");
        }

        const hasAccess = await verifyOrderAccess(req.params.id, req.user, true);

        if (!hasAccess) {
            throw new AppError(403, "FORBIDDEN", "You cannot access this order.");
        }

        return res.json({
            success: true,
            data: { order }
        });
    } catch (error) {
        return next(error);
    }
}
