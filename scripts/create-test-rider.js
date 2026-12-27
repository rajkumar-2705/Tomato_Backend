
import dotenv from "dotenv";
dotenv.config();

import bcrypt from "bcryptjs";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import pool from "../src/config/db.js";

const rl = createInterface({ input: stdin, output: stdout });

async function main() {
    const name = await rl.question("Rider name: ");
    const email = (await rl.question("Rider email: ")).trim().toLowerCase();
    const phone = (await rl.question("Rider phone: ")).trim();
    const password = await rl.question("Rider password: ");

    if (!name.trim() || !email || !phone || password.length < 8) {
        throw new Error("All fields are required. Password must be at least 8 characters.");
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const existing = await client.query(
            `SELECT id FROM users
             WHERE email = $1 OR phone = $2`,
            [email, phone]
        );

        if (existing.rowCount) {
            throw new Error(
                "That email or phone number already belongs to an account. Use different details."
            );
        }

        const userResult = await client.query(
            `INSERT INTO users (
                name, email, phone, password_hash, role
             )
             VALUES ($1, $2, $3, $4, 'rider')
             RETURNING id, name, email, role`,
            [name.trim(), email, phone, passwordHash]
        );

        const user = userResult.rows[0];

        const riderResult = await client.query(
            `INSERT INTO riders (
                user_id, capacity, current_load, is_available
             )
             VALUES ($1, 2, 0, TRUE)
             RETURNING id, capacity, current_load, is_available`,
            [user.id]
        );

        await client.query("COMMIT");

        console.log("\nTest rider created successfully.");
        console.log({
            rider_id: riderResult.rows[0].id,
            user_id: user.id,
            name: user.name,
            email: user.email,
            capacity: riderResult.rows[0].capacity,
            current_load: riderResult.rows[0].current_load,
            is_available: riderResult.rows[0].is_available
        });

    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
}

try {
    await main();
} catch (error) {
    console.error("\nRider creation failed:", error.message);
    process.exitCode = 1;
} finally {
    rl.close();
    await pool.end();
}
