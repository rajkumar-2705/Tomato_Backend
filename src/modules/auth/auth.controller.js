
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

import pool from "../../config/db.js";
import { AppError } from "../../utils/errors.js";

function generateToken(user) {
    const secret = process.env.JWT_SECRET;

    if (!secret || secret.length < 32) {
        throw new Error("JWT_SECRET must contain at least 32 characters");
    }

    return jwt.sign(
        { role: user.role },
        secret,
        {
            subject: user.id,
            expiresIn: process.env.JWT_EXPIRES_IN || "7d"
        }
    );
}

// REGISTER CUSTOMER
export async function register(req, res) {
    const { name, email, phone, password } = req.body;

    const passwordHash = await bcrypt.hash(password, 12);

    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const userResult = await client.query(
            `INSERT INTO users
                (name, email, phone, password_hash, role)
             VALUES ($1, $2, $3, $4, 'customer')
             RETURNING id, name, email, phone, role, created_at`,
            [name, email, phone, passwordHash]
        );

        const user = userResult.rows[0];

        await client.query(
            `INSERT INTO customers (user_id)
             VALUES ($1)`,
            [user.id]
        );

        await client.query("COMMIT");

        const token = generateToken(user);

        return res.status(201).json({
            success: true,
            message: "Customer registered successfully",
            data: {
                user,
                token
            }
        });

    } catch (error) {
        await client.query("ROLLBACK");

        if (error.code === "23505") {
            throw new AppError(
                409,
                "USER_ALREADY_EXISTS",
                "Email or phone number is already registered"
            );
        }

        throw error;

    } finally {
        client.release();
    }
}

// LOGIN
export async function login(req, res) {
    const { email, password } = req.body;

    const result = await pool.query(
        `SELECT id, name, email, phone,
                password_hash, role, is_active
         FROM users
         WHERE email = $1`,
        [email]
    );

    const user = result.rows[0];

    if (!user || !user.is_active) {
        throw new AppError(
            401,
            "INVALID_CREDENTIALS",
            "Invalid email or password"
        );
    }

    const passwordMatches = await bcrypt.compare(
        password,
        user.password_hash
    );

    if (!passwordMatches) {
        throw new AppError(
            401,
            "INVALID_CREDENTIALS",
            "Invalid email or password"
        );
    }

    const token = generateToken(user);

    delete user.password_hash;
    delete user.is_active;

    return res.status(200).json({
        success: true,
        message: "Login successful",
        data: {
            user,
            token
        }
    });
}

// GET CURRENT USER
export async function getMe(req, res) {
    const result = await pool.query(
        `SELECT id, name, email, phone, role, created_at
         FROM users
         WHERE id = $1 AND is_active = TRUE`,
        [req.user.id]
    );

    if (result.rowCount === 0) {
        throw new AppError(
            401,
            "USER_NOT_FOUND",
            "User account is no longer active"
        );
    }

    return res.status(200).json({
        success: true,
        data: {
            user: result.rows[0]
        }
    });
}
