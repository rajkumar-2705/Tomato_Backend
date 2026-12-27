import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { z } from "zod";
import pool from "../../config/db.js";
import redis from "../../config/redis.js";
import { AppError } from "../../utils/errors.js";

const GEO_KEY = "riders:geo";

const createActorsSchema = z.object({
    riders: z.number().int().min(0).max(500).default(0),
    restaurants: z.number().int().min(0).max(100).default(0),
    customers: z.number().int().min(0).max(500).default(0),
    near: z.object({
        lat: z.number().finite().min(-90).max(90),
        lng: z.number().finite().min(-180).max(180)
    }).strict(),
    rider_capacity: z.number().int().min(1).max(20).default(2),
    seed_rider_locations: z.boolean().default(true),
    spread_km: z.number().finite().min(0).max(10).default(1.0)
}).strict();

function generateToken(userId, role) {
    const secret = process.env.JWT_SECRET;
    if (!secret || secret.length < 32) {
        throw new Error("JWT_SECRET must contain at least 32 characters");
    }

    return jwt.sign(
        { role },
        secret,
        {
            subject: userId,
            expiresIn: process.env.JWT_EXPIRES_IN || "7d"
        }
    );
}

function randomOffsetCoord(baseLat, baseLng, maxKm) {
    if (maxKm <= 0) {
        return { lat: baseLat, lng: baseLng };
    }
    // ~111 km per degree latitude
    const radiusDeg = maxKm / 111;
    const u = Math.random();
    const v = Math.random();
    const w = radiusDeg * Math.sqrt(u);
    const t = 2 * Math.PI * v;
    const latOffset = w * Math.sin(t);
    const cosLat = Math.max(0.2, Math.cos((baseLat * Math.PI) / 180));
    const lngOffset = (w * Math.cos(t)) / cosLat;

    return {
        lat: Number((baseLat + latOffset).toFixed(6)),
        lng: Number((baseLng + lngOffset).toFixed(6))
    };
}

function uniquePhone() {
    // 10-digit pseudo-unique numeric phone with +91 prefix matching auth regex
    const rand = crypto.randomInt(100000000, 999999999);
    const last = crypto.randomInt(0, 9);
    return `+919${rand}${last}`;
}

export async function createEvalActors(req, res, next) {
    // Strictly disabled unless EVAL_ENABLED is explicitly "true".
    if (process.env.EVAL_ENABLED !== "true") {
        return next(
            new AppError(
                403,
                "EVAL_DISABLED",
                "Evaluation endpoints are disabled in this environment."
            )
        );
    }

    const parsed = createActorsSchema.safeParse(req.body);
    if (!parsed.success) {
        return res.status(400).json({
            success: false,
            error: {
                code: "VALIDATION_ERROR",
                message: "Invalid actor generation payload.",
                details: parsed.error.issues
            }
        });
    }

    const {
        riders: riderCount,
        restaurants: restaurantCount,
        customers: customerCount,
        near,
        rider_capacity,
        seed_rider_locations,
        spread_km
    } = parsed.data;

    const batchTag = crypto.randomBytes(4).toString("hex");
    // Generate a random per-batch password and hash once so creating 100+ eval
    // actors stays fast while avoiding any hardcoded password.
    const batchPassword = `Eval-${crypto.randomBytes(12).toString("base64url")}`;
    const passwordHash = await bcrypt.hash(batchPassword, 10);

    const locationTtl = Math.max(
        1,
        Number(process.env.RIDER_OFFLINE_SECONDS || 60)
    );

    const client = await pool.connect();
    const customers = [];
    const restaurants = [];
    const riders = [];

    try {
        await client.query("BEGIN");

        for (let i = 0; i < customerCount; i++) {
            const email = `eval-customer-${batchTag}-${i}@tomato.test`;
            const phone = uniquePhone();
            const coords = randomOffsetCoord(near.lat, near.lng, spread_km);

            const userRes = await client.query(
                `INSERT INTO users (name, email, phone, password_hash, role)
                 VALUES ($1, $2, $3, $4, 'customer')
                 RETURNING id, name, email, role`,
                [`Eval Customer ${batchTag}-${i}`, email, phone, passwordHash]
            );
            const user = userRes.rows[0];

            const profileRes = await client.query(
                `INSERT INTO customers (user_id, address, latitude, longitude)
                 VALUES ($1, $2, $3, $4)
                 RETURNING id`,
                [user.id, `Eval Area ${i}`, coords.lat, coords.lng]
            );

            customers.push({
                id: profileRes.rows[0].id,
                customer_id: profileRes.rows[0].id,
                user_id: user.id,
                name: user.name,
                email: user.email,
                latitude: coords.lat,
                longitude: coords.lng,
                token: generateToken(user.id, "customer")
            });
        }

        for (let i = 0; i < restaurantCount; i++) {
            const email = `eval-restaurant-${batchTag}-${i}@tomato.test`;
            const phone = uniquePhone();
            const coords = randomOffsetCoord(near.lat, near.lng, Math.min(spread_km, 0.5));

            const userRes = await client.query(
                `INSERT INTO users (name, email, phone, password_hash, role)
                 VALUES ($1, $2, $3, $4, 'restaurant')
                 RETURNING id, name, email, role`,
                [`Eval Restaurant ${batchTag}-${i}`, email, phone, passwordHash]
            );
            const user = userRes.rows[0];

            const profileRes = await client.query(
                `INSERT INTO restaurants (user_id, name, address, latitude, longitude, is_open)
                 VALUES ($1, $2, $3, $4, $5, TRUE)
                 RETURNING id`,
                [user.id, `Eval Kitchen ${batchTag}-${i}`, `Kitchen Street ${i}`, coords.lat, coords.lng]
            );

            restaurants.push({
                id: profileRes.rows[0].id,
                restaurant_id: profileRes.rows[0].id,
                user_id: user.id,
                name: `Eval Kitchen ${batchTag}-${i}`,
                email: user.email,
                latitude: coords.lat,
                longitude: coords.lng,
                token: generateToken(user.id, "restaurant")
            });
        }

        for (let i = 0; i < riderCount; i++) {
            const email = `eval-rider-${batchTag}-${i}@tomato.test`;
            const phone = uniquePhone();
            const coords = randomOffsetCoord(near.lat, near.lng, spread_km);

            const userRes = await client.query(
                `INSERT INTO users (name, email, phone, password_hash, role)
                 VALUES ($1, $2, $3, $4, 'rider')
                 RETURNING id, name, email, role`,
                [`Eval Rider ${batchTag}-${i}`, email, phone, passwordHash]
            );
            const user = userRes.rows[0];

            const profileRes = await client.query(
                `INSERT INTO riders (user_id, capacity, current_load, is_available, last_seen_at)
                 VALUES ($1, $2, 0, TRUE, NOW())
                 RETURNING id, capacity, current_load, is_available`,
                [user.id, rider_capacity]
            );

            riders.push({
                id: profileRes.rows[0].id,
                rider_id: profileRes.rows[0].id,
                user_id: user.id,
                name: user.name,
                email: user.email,
                capacity: profileRes.rows[0].capacity,
                current_load: profileRes.rows[0].current_load,
                is_available: profileRes.rows[0].is_available,
                latitude: coords.lat,
                longitude: coords.lng,
                token: generateToken(user.id, "rider")
            });
        }

        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");
        return next(error);
    } finally {
        client.release();
    }

    if (seed_rider_locations && riders.length > 0) {
        const now = Date.now();
        const pipeline = redis.pipeline();
        for (const rider of riders) {
            pipeline.geoadd(GEO_KEY, rider.longitude, rider.latitude, rider.id);
            pipeline.set(
                `rider:location:${rider.id}:updatedAt`,
                String(now),
                "EX",
                locationTtl
            );
        }
        await pipeline.exec();
    }

    return res.status(201).json({
        success: true,
        message: "Evaluation actors created successfully.",
        data: {
            batch_id: batchTag,
            near,
            rider_capacity,
            locations_seeded: seed_rider_locations,
            customers,
            restaurants,
            riders
        }
    });
}
