import dotenv from "dotenv";
dotenv.config();

const { default: pool } = await import("../src/config/db.js");

try {
  const result = await pool.query(`
    SELECT
      current_database() AS database_name,
      current_schema() AS current_schema,
      current_user AS database_user,
      inet_server_addr() AS server_ip,
      inet_server_port() AS server_port,
      pg_postmaster_start_time() AS server_started,
      to_regclass('public.users') AS users_table;
  `);

  console.table(result.rows);

  const tables = await pool.query(`
    SELECT table_schema, table_name
    FROM information_schema.tables
    WHERE table_schema = 'public'
    ORDER BY table_name;
  `);

  console.log("PUBLIC TABLES:");
  console.table(tables.rows);

} catch (error) {
  console.error(error);
} finally {
  await pool.end();
}