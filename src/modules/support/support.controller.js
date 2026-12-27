import { z } from "zod";
import pool from "../../config/db.js";
import { AppError } from "../../utils/errors.js";
import { verifyOrderAccess } from "../orders/order.controller.js";
import { getRiderLiveLocation } from "../orders/tracking.controller.js";
import { estimateEta } from "../../services/realtime.js";

const askSchema = z.object({
    order_id: z.string().uuid(),
    question: z.string().trim().min(2).max(500)
}).strict();

function minutesSince(dateValue) {
    if (!dateValue) return null;
    const ms = Date.now() - new Date(dateValue).getTime();
    return Math.max(0, Math.round(ms / 60000));
}

function classifyDelay(facts) {
    const reasons = [];

    if (facts.status === "CANCELLED") {
        return {
            classification: "CANCELLED",
            reasons: ["This order has been cancelled."]
        };
    }

    if (facts.status === "DELIVERED") {
        return {
            classification: "COMPLETED",
            reasons: ["This order has already been delivered."]
        };
    }

    if (facts.payment_status !== "SUCCESS") {
        return {
            classification: "PAYMENT_PENDING",
            reasons: [`Payment status is ${facts.payment_status}; the restaurant cannot accept the order until payment succeeds.`]
        };
    }

    if (facts.status === "PLACED" && facts.minutes_since_created >= 5) {
        reasons.push({
            code: "RESTAURANT_PREPARATION_DELAY",
            detail: `Order has been waiting for restaurant acceptance for ${facts.minutes_since_created} minute(s).`
        });
    }

    if (facts.status === "ACCEPTED" && facts.minutes_in_current_status >= 15) {
        reasons.push({
            code: "RESTAURANT_PREPARATION_DELAY",
            detail: `Restaurant has been preparing this order for ${facts.minutes_in_current_status} minute(s).`
        });
    }

    if (facts.status === "READY" && !facts.assigned_rider) {
        const { pending, expired, rejected, total } = facts.offer_summary;
        if (total === 0 || (pending === 0 && (expired > 0 || rejected > 0))) {
            reasons.push({
                code: "RIDER_UNAVAILABLE",
                detail:
                    total === 0
                        ? "No delivery rider has received an offer yet (no eligible online rider found nearby)."
                        : `Previous rider offers were not accepted (${expired} expired, ${rejected} rejected). The system will keep retrying eligible riders.`
            });
        } else if (pending > 0 || facts.minutes_in_current_status >= 2) {
            reasons.push({
                code: "RIDER_ASSIGNMENT_DELAY",
                detail: `Order has been READY for ${facts.minutes_in_current_status} minute(s) and is currently awaiting a rider response (${pending} pending offer).`
            });
        }
    }

    if (facts.assigned_rider && ["READY", "PICKED_UP"].includes(facts.status)) {
        if (!facts.rider_location) {
            reasons.push({
                code: "LOCATION_UPDATE_UNAVAILABLE",
                detail: "A rider is assigned, but no fresh GPS location update is currently available."
            });
        }

        if (facts.status === "READY" && facts.minutes_since_assigned >= 10) {
            reasons.push({
                code: "DELIVERY_DELAY",
                detail: `Rider was assigned ${facts.minutes_since_assigned} minute(s) ago and pickup has not been recorded yet.`
            });
        }

        if (facts.status === "PICKED_UP" && facts.minutes_in_current_status >= 30) {
            reasons.push({
                code: "DELIVERY_DELAY",
                detail: `Order was picked up ${facts.minutes_in_current_status} minute(s) ago and is still in transit.`
            });
        }
    }

    if (reasons.length === 0) {
        return {
            classification: "ON_TRACK",
            reasons: []
        };
    }

    return {
        classification: reasons[0].code,
        reasons: reasons.map((r) => r.detail),
        all_codes: reasons.map((r) => r.code)
    };
}

function buildDeterministicAnswer(question, facts, delayAnalysis) {
    const q = question.toLowerCase();
    const parts = [];

    parts.push(`Order ${facts.order_id} from ${facts.restaurant_name} is currently ${facts.status} (payment: ${facts.payment_status}).`);

    if (facts.assigned_rider) {
        parts.push(
            `Assigned rider: ${facts.assigned_rider.name} (assigned ${facts.minutes_since_assigned ?? 0} min ago).`
        );
        if (facts.rider_location) {
            parts.push(
                `Latest GPS position: (${facts.rider_location.latitude.toFixed(5)}, ${facts.rider_location.longitude.toFixed(5)}), updated at ${facts.rider_location.updated_at}.`
            );
            if (facts.eta) {
                parts.push(
                    `Approximate ETA to ${facts.eta.stage.toLowerCase()}: ~${facts.eta.eta_minutes_estimate} min (~${facts.eta.distance_km_estimate} km straight-line estimate).`
                );
            }
        } else {
            parts.push("Live rider GPS location is currently unavailable (no fresh update in the last 60 seconds).");
        }
    } else if (facts.status === "READY") {
        const { pending, expired, rejected } = facts.offer_summary;
        parts.push(
            `No rider is assigned yet. Offer status: ${pending} pending, ${expired} expired, ${rejected} rejected.`
        );
    } else if (!["DELIVERED", "CANCELLED"].includes(facts.status)) {
        parts.push("No rider has been assigned yet because the order is not READY for pickup.");
    }

    if (q.includes("delay") || q.includes("why") || q.includes("late") || delayAnalysis.reasons.length > 0) {
        if (delayAnalysis.reasons.length > 0) {
            parts.push(`Status/delay explanation (${delayAnalysis.classification}): ${delayAnalysis.reasons.join(" ")}`);
        } else {
            parts.push("No delay indicators were detected from the current order timestamps.");
        }
    }

    return parts.join(" ");
}

async function tryOptionalAiEnhancement(question, facts, delayAnalysis, fallbackAnswer) {
    const geminiKey = process.env.GEMINI_API_KEY;
    if (!geminiKey) {
        return { answer: fallbackAnswer, source: "deterministic" };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);

    try {
        const prompt = [
            "You are a concise food delivery support assistant.",
            "Answer ONLY using the exact JSON facts below. Do not invent locations, ETAs, or reasons.",
            "If data is missing, state clearly that it is unavailable.",
            `User question: ${question}`,
            `Delay classification: ${JSON.stringify(delayAnalysis)}`,
            `Order facts: ${JSON.stringify(facts)}`
        ].join("\n");

        const model = process.env.GEMINI_MODEL || "gemini-2.0-flash";
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiKey)}`;

        const response = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                contents: [{ parts: [{ text: prompt }] }],
                generationConfig: { temperature: 0.1, maxOutputTokens: 250 }
            }),
            signal: controller.signal
        });

        if (!response.ok) {
            return { answer: fallbackAnswer, source: "deterministic" };
        }

        const payload = await response.json();
        const text = payload?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (!text) {
            return { answer: fallbackAnswer, source: "deterministic" };
        }

        return { answer: text, source: "ai-assisted" };
    } catch {
        return { answer: fallbackAnswer, source: "deterministic" };
    } finally {
        clearTimeout(timeout);
    }
}

export async function askSupport(req, res, next) {
    try {
        const parsed = askSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({
                success: false,
                error: {
                    code: "VALIDATION_ERROR",
                    message: "Provide a valid order_id UUID and question.",
                    details: parsed.error.issues
                }
            });
        }

        const { order_id, question } = parsed.data;

        const orderResult = await pool.query(
            `SELECT
                o.id,
                o.status,
                o.payment_status,
                o.total,
                o.delivery_latitude,
                o.delivery_longitude,
                o.created_at,
                o.updated_at,
                r.name AS restaurant_name,
                r.latitude AS restaurant_latitude,
                r.longitude AS restaurant_longitude,
                ra.rider_id AS assigned_rider_id,
                ra.assigned_at,
                ru.name AS assigned_rider_name
             FROM orders o
             JOIN restaurants r ON r.id = o.restaurant_id
             LEFT JOIN rider_assignments ra
               ON ra.order_id = o.id AND ra.released_at IS NULL
             LEFT JOIN riders rd ON rd.id = ra.rider_id
             LEFT JOIN users ru ON ru.id = rd.user_id
             WHERE o.id = $1`,
            [order_id]
        );

        if (!orderResult.rowCount) {
            throw new AppError(404, "ORDER_NOT_FOUND", "Order not found.");
        }

        const hasAccess = await verifyOrderAccess(order_id, req.user, true);
        if (!hasAccess) {
            throw new AppError(
                403,
                "FORBIDDEN",
                "You do not have permission to ask about this order."
            );
        }

        const order = orderResult.rows[0];

        const [offerCountsRes, historyRes, riderLocation] = await Promise.all([
            pool.query(
                `SELECT
                    COUNT(*)::INTEGER AS total,
                    COUNT(*) FILTER (WHERE status = 'PENDING' AND expires_at > NOW())::INTEGER AS pending,
                    COUNT(*) FILTER (WHERE status = 'EXPIRED' OR (status = 'PENDING' AND expires_at <= NOW()))::INTEGER AS expired,
                    COUNT(*) FILTER (WHERE status = 'REJECTED')::INTEGER AS rejected,
                    COUNT(*) FILTER (WHERE status = 'ACCEPTED')::INTEGER AS accepted,
                    COUNT(*) FILTER (WHERE status = 'CANCELLED')::INTEGER AS cancelled
                 FROM rider_offers
                 WHERE order_id = $1`,
                [order_id]
            ),
            pool.query(
                `SELECT from_status, to_status, changed_by_role, note, created_at
                 FROM order_status_history
                 WHERE order_id = $1
                 ORDER BY created_at DESC
                 LIMIT 10`,
                [order_id]
            ),
            order.assigned_rider_id
                ? getRiderLiveLocation(order.assigned_rider_id)
                : Promise.resolve(null)
        ]);

        const latestTransition = historyRes.rows.find(
            (row) => row.to_status === order.status && row.from_status !== row.to_status
        );

        let eta = null;
        if (riderLocation) {
            if (order.status === "PICKED_UP") {
                eta = estimateEta(
                    riderLocation.latitude,
                    riderLocation.longitude,
                    Number(order.delivery_latitude),
                    Number(order.delivery_longitude),
                    "DELIVERY"
                );
            } else if (order.status === "READY") {
                eta = estimateEta(
                    riderLocation.latitude,
                    riderLocation.longitude,
                    Number(order.restaurant_latitude),
                    Number(order.restaurant_longitude),
                    "PICKUP"
                );
            }
        }

        const facts = {
            order_id: order.id,
            restaurant_name: order.restaurant_name,
            status: order.status,
            payment_status: order.payment_status,
            total: order.total,
            created_at: order.created_at,
            updated_at: order.updated_at,
            minutes_since_created: minutesSince(order.created_at),
            minutes_in_current_status: minutesSince(
                latestTransition?.created_at || order.updated_at
            ),
            assigned_rider: order.assigned_rider_id
                ? {
                    id: order.assigned_rider_id,
                    name: order.assigned_rider_name,
                    assigned_at: order.assigned_at
                }
                : null,
            minutes_since_assigned: order.assigned_at
                ? minutesSince(order.assigned_at)
                : null,
            rider_location: riderLocation,
            eta,
            offer_summary: offerCountsRes.rows[0],
            recent_history: historyRes.rows
        };

        const delayAnalysis = classifyDelay(facts);
        const fallbackAnswer = buildDeterministicAnswer(question, facts, delayAnalysis);
        const { answer, source } = await tryOptionalAiEnhancement(
            question,
            facts,
            delayAnalysis,
            fallbackAnswer
        );

        return res.status(200).json({
            success: true,
            data: {
                order_id: order.id,
                question,
                answer,
                source,
                delay_classification: delayAnalysis.classification,
                delay_reasons: delayAnalysis.reasons,
                facts: {
                    status: facts.status,
                    payment_status: facts.payment_status,
                    assigned_rider: facts.assigned_rider,
                    rider_location: facts.rider_location,
                    eta: facts.eta,
                    offer_summary: facts.offer_summary
                }
            }
        });
    } catch (error) {
        return next(error);
    }
}
