import crypto from "node:crypto";
import pool from "../../config/db.js";
import { AppError } from "../../utils/errors.js";
import { publishRealtimeEvent } from "../../services/realtime.js";

function verifyWebhookSignature(req) {
    const secret = process.env.PAYMENT_WEBHOOK_SECRET;
    const signatureHeader = req.get("X-Signature");

    if (!secret || !req.rawBody || !signatureHeader) {
        return false;
    }

    const parts = Object.fromEntries(
        signatureHeader.split(",").map(part => {
            const separator = part.indexOf("=");

            if (separator === -1) {
                return ["", ""];
            }

            return [
                part.slice(0, separator).trim(),
                part.slice(separator + 1).trim()
            ];
        })
    );

    const timestamp = parts.t;
    const receivedSignature = parts.v1;

    if (!timestamp || !receivedSignature || !/^\d+$/.test(timestamp)) {
        return false;
    }

    // Reject signatures older than five minutes or too far in the future.
    const timestampSeconds = Number(timestamp);
    const currentSeconds = Math.floor(Date.now() / 1000);

    if (Math.abs(currentSeconds - timestampSeconds) > 300) {
        return false;
    }

    const signedPayload = `${timestamp}.${req.rawBody.toString("utf8")}`;

    const expectedSignature = crypto
        .createHmac("sha256", secret)
        .update(signedPayload)
        .digest("hex");

    if (!/^[a-fA-F0-9]{64}$/.test(receivedSignature)) {
        return false;
    }

    const expectedBuffer = Buffer.from(expectedSignature, "hex");
    const receivedBuffer = Buffer.from(receivedSignature, "hex");

    return (
        expectedBuffer.length === receivedBuffer.length &&
        crypto.timingSafeEqual(expectedBuffer, receivedBuffer)
    );
}

export async function paymentWebhook(req, res, next) {
    const client = await pool.connect();

    try {
        if (!verifyWebhookSignature(req)) {
            throw new AppError(
                401,
                "INVALID_WEBHOOK_SIGNATURE",
                "Payment webhook signature is invalid or expired."
            );
        }

        const { id, type, data } = req.body || {};

        if (
            typeof id !== "string" ||
            !id.trim() ||
            id.length > 255 ||
            type !== "payment.succeeded" ||
            !data ||
            typeof data.order_id !== "string" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(data.order_id) ||
            typeof data.amount !== "number" ||
            !Number.isFinite(data.amount) ||
            data.amount < 0 || Math.abs(data.amount * 100 - Math.round(data.amount * 100)) >= 0.000001 
        ) {
            throw new AppError(
                400,
                "INVALID_WEBHOOK_BODY",
                "Webhook body is invalid."
            );
        }

        await client.query("BEGIN");

        // The webhook event ID is unique. This prevents processing it twice.
        const eventResult = await client.query(
            `INSERT INTO webhook_events (id, event_type)
             VALUES ($1, $2)
             ON CONFLICT (id) DO NOTHING
             RETURNING id`,
            [id, type]
        );

        if (!eventResult.rowCount) {
            await client.query("COMMIT");

            return res.status(200).json({
                success: true,
                message: "Webhook event was already processed."
            });
        }

        const paymentResult = await client.query(
            `SELECT
                p.id AS payment_id,
                p.status AS payment_status,
                p.amount,
                o.id AS order_id
             FROM payments p
             JOIN orders o ON o.id = p.order_id
             WHERE o.id = $1
             FOR UPDATE OF p, o`,
            [data.order_id]
        );

        if (!paymentResult.rowCount) {
            throw new AppError(404, "PAYMENT_NOT_FOUND", "Payment record not found.");
        }

        const payment = paymentResult.rows[0];

        // PostgreSQL compares NUMERIC values exactly.
        const amountResult = await client.query(
            `SELECT $1::numeric = $2::numeric AS matches`,
            [data.amount.toFixed(2), payment.amount]
        );

        if (!amountResult.rows[0].matches) {
            throw new AppError(
                409,
                "PAYMENT_AMOUNT_MISMATCH",
                "Webhook amount does not match the order payment amount."
            );
        }

        if (payment.payment_status === "REFUNDED") {
            throw new AppError(
                409,
                "PAYMENT_ALREADY_REFUNDED",
                "A refunded payment cannot be marked successful."
            );
        }

        await client.query(
            `UPDATE payments
             SET status = 'SUCCESS', updated_at = NOW()
             WHERE id = $1`,
            [payment.payment_id]
        );

        await client.query(
            `UPDATE orders
             SET payment_status = 'SUCCESS', updated_at = NOW()
             WHERE id = $1`,
            [payment.order_id]
        );

        await client.query("COMMIT");

        await publishRealtimeEvent({
            type: "payment:updated",
            order_id: payment.order_id,
            payment_status: "SUCCESS"
        });

        return res.status(200).json({
            success: true,
            message: "Payment confirmed successfully.",
            data: {
                order_id: payment.order_id,
                payment_status: "SUCCESS"
            }
        });

    } catch (error) {
        await client.query("ROLLBACK");
        return next(error);
    } finally {
        client.release();
    }
}
