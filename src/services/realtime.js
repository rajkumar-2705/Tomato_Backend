import redis from "../config/redis.js";

export const REALTIME_CHANNEL = "tomato:events";

/**
 * Publish a real-time domain event over Redis Pub/Sub so both the API process
 * and independent worker processes can broadcast updates to live tracking clients.
 * Failures are logged and never crash the caller's committed transaction.
 */
export async function publishRealtimeEvent(event) {
    try {
        await redis.publish(
            REALTIME_CHANNEL,
            JSON.stringify({
                ...event,
                emitted_at: new Date().toISOString()
            })
        );
    } catch (error) {
        console.error("Failed to publish realtime event:", error.message);
    }
}

/**
 * Create a dedicated Redis subscriber client and invoke `onEvent` for each event.
 */
export function subscribeRealtimeEvents(onEvent) {
    const subscriber = redis.duplicate();

    subscriber.on("error", (error) => {
        console.error("Realtime Redis subscriber error:", error.message);
    });

    subscriber.subscribe(REALTIME_CHANNEL, (error) => {
        if (error) {
            console.error("Failed to subscribe to realtime channel:", error.message);
        }
    });

    subscriber.on("message", (channel, message) => {
        if (channel !== REALTIME_CHANNEL) {
            return;
        }

        try {
            const event = JSON.parse(message);
            onEvent(event);
        } catch (error) {
            console.error("Invalid realtime event payload:", error.message);
        }
    });

    return subscriber;
}

/**
 * Approximate Haversine distance in kilometers.
 */
export function haversineDistanceKm(lat1, lng1, lat2, lng2) {
    const toRadians = (degrees) => (degrees * Math.PI) / 180;
    const earthRadiusKm = 6371;

    const dLat = toRadians(lat2 - lat1);
    const dLng = toRadians(lng2 - lng1);

    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(toRadians(lat1)) *
            Math.cos(toRadians(lat2)) *
            Math.sin(dLng / 2) *
            Math.sin(dLng / 2);

    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return earthRadiusKm * c;
}

/**
 * Calculate an explicitly approximate ETA estimate assuming 25 km/h urban speed.
 */
export function estimateEta(riderLat, riderLng, destLat, destLng, stage) {
    if (
        !Number.isFinite(riderLat) ||
        !Number.isFinite(riderLng) ||
        !Number.isFinite(destLat) ||
        !Number.isFinite(destLng)
    ) {
        return null;
    }

    const averageSpeedKmPerHour = 25;
    const distanceKm = haversineDistanceKm(riderLat, riderLng, destLat, destLng);
    const travelMinutes = (distanceKm / averageSpeedKmPerHour) * 60;

    return {
        stage,
        distance_km_estimate: Number(distanceKm.toFixed(2)),
        eta_minutes_estimate: Math.max(1, Math.round(travelMinutes)),
        is_estimate: true,
        note: "Approximate straight-line estimate assuming 25 km/h average city speed."
    };
}
