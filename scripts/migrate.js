import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

dotenv.config();

import pool from "../src/config/db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const databaseDir = path.resolve(__dirname, "../database");

async function runMigrations() {
    const baseCheck = await pool.query(
        "SELECT to_regclass('public.users') AS users_table"
    );

    if (!baseCheck.rows[0].users_table) {
        console.log("Base schema not found. Applying schema.sql...");
        const schemaSql = await fs.readFile(
            path.join(databaseDir, "schema.sql"),
            "utf8"
        );
        await pool.query(schemaSql);
        console.log("schema.sql applied.");
    } else {
        console.log("Base schema already exists. Skipping schema.sql.");
    }

    const incrementalMigrations = [
        "phase5-dispatch.sql",
        "phase6-complete.sql"
    ];

    for (const file of incrementalMigrations) {
        const sql = await fs.readFile(
            path.join(databaseDir, file),
            "utf8"
        );
        await pool.query(sql);
        console.log(`${file} applied.`);
    }

    console.log("All migrations completed successfully.");
}

runMigrations()
    .catch((error) => {
        console.error("Migration failed:", error.message);
        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end();
    });
