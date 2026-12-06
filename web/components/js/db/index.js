const fs = require("node:fs");
const path = require("node:path");
const { Pool, types } = require("pg");
types.setTypeParser(1082, (value) => value);
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 5000,
});
pool.on("error", () => console.error("Ошибка фонового подключения PostgreSQL"));
async function initialize() {
  if (!process.env.DATABASE_URL)
    throw new Error(
      "Создайте web/.env по примеру .env.example и укажите DATABASE_URL",
    );
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(724198)");
    await db.query(fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8"));
    const seeded = await db.query(
      "SELECT 1 FROM app_migrations WHERE name='stage1-demo-notes'",
    );
    if (process.env.SEED_DEMO === "true" && !seeded.rowCount) {
      if (!(await db.query("SELECT 1 FROM notes LIMIT 1")).rowCount) {
        for (const note of require("../data/database").notes) {
          await db.query(
            "INSERT INTO notes(title,body,created_at,updated_at,legacy_status) VALUES($1,$2,$3,$4,$5)",
            [
              note.title,
              note.content || "",
              note.createdAt,
              note.updatedAt,
              note.isCompleted ? "completed" : "active",
            ],
          );
        }
      }
      await db.query(
        "INSERT INTO app_migrations(name) VALUES('stage1-demo-notes')",
      );
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}
module.exports = { pool, initialize };
