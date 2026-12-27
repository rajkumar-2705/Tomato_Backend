
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import pool from "../src/config/db.js";

dotenv.config();

async function createAdmin() {
    const name = process.env.ADMIN_NAME;
    const email = process.env.ADMIN_EMAIL?.toLowerCase();
    const phone = process.env.ADMIN_PHONE;
    const password = process.env.ADMIN_PASSWORD;

    if (!name || !email || !phone || !password) {
        throw new Error("Admin environment variables are missing");
    }

    if (password.length < 12) {
        throw new Error("Admin password must be at least 12 characters");
    }

    const passwordHash = await bcrypt.hash(password, 12);

    const result = await pool.query(
        `INSERT INTO users
            (name, email, phone, password_hash, role)
         VALUES ($1, $2, $3, $4, 'admin')
         RETURNING id, name, email, role`,
        [name, email, phone, passwordHash]
    );

    console.log("Admin account created:");
    console.log(result.rows[0]);
}

createAdmin()
    .catch(error => {
        console.error("Admin creation failed:", error.message);
        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end();
    });
