require("dotenv").config({
  path: require("node:path").join(__dirname, "../../.env"),
  quiet: true,
});
const express = require("express");
const path = require("node:path");
const { pool, initialize } = require("./db");
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "64kb" }));
const wrap = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);
const fail = (status, message) => Object.assign(new Error(message), { status });
const noteFields = `id,title,body,reminder_date AS date,to_char(reminder_time,'HH24:MI') AS time,
 email_reminder AS "emailReminder",reminder_email AS email,created_at AS "createdAt",legacy_status AS status`;
function parseNote(body) {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw fail(400, "Ожидается объект заметки");
  if (
    typeof body.title !== "string" ||
    !body.title.trim() ||
    body.title.trim().length > 200
  )
    throw fail(400, "Название заметки должно содержать от 1 до 200 символов");
  const date = body.date ?? null,
    time = body.time ?? null;
  if (
    date !== null &&
    (typeof date !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date)
  )
    throw fail(400, "Укажите корректную дату");
  if (
    time !== null &&
    (typeof time !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time))
  )
    throw fail(400, "Укажите корректное время");
  if (
    body.emailReminder !== undefined &&
    typeof body.emailReminder !== "boolean"
  )
    throw fail(400, "Некорректный признак напоминания");
  const emailReminder = body.emailReminder === true;
  if (
    emailReminder &&
    (!date ||
      !time ||
      typeof body.email !== "string" ||
      body.email.length > 200 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email))
  )
    throw fail(400, "Для напоминания укажите дату, время и корректный email");
  return {
    title: body.title.trim(),
    date,
    time,
    emailReminder,
    email: emailReminder ? body.email.trim() : null,
  };
}
app.get(
  "/api/health",
  wrap(async (req, res) => {
    await pool.query("SELECT 1");
    res.json({ status: "ok", database: "PostgreSQL" });
  }),
);
app.get(
  "/api/notes",
  wrap(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT ${noteFields} FROM notes ORDER BY created_at DESC,id DESC`,
    );
    res.json({ success: true, count: rows.length, notes: rows });
  }),
);
app.post(
  "/api/notes",
  wrap(async (req, res) => {
    const note = parseNote(req.body);
    const db = await pool.connect();
    let created;
    try {
      await db.query("BEGIN");
      created = (
        await db.query(
          `INSERT INTO notes(title,reminder_date,reminder_time,email_reminder,reminder_email) VALUES($1,$2,$3,$4,$5) RETURNING ${noteFields}`,
          [note.title, note.date, note.time, note.emailReminder, note.email],
        )
      ).rows[0];
      if (note.emailReminder)
        await db.query(
          "INSERT INTO note_notifications(note_id,email,title,message,reminder_date,reminder_time) VALUES($1,$2,$3,$4,$5,$6)",
          [
            created.id,
            note.email,
            `Напоминание: ${note.title}`,
            `Не забудьте о: ${note.title}`,
            note.date,
            note.time,
          ],
        );
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
    res
      .status(201)
      .json({ success: true, message: "Заметка сохранена", note: created });
  }),
);
app.delete(
  "/api/notes/:id",
  wrap(async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id) || Number(req.params.id) > 2147483647)
      throw fail(400, "Некорректный идентификатор");
    const result = await pool.query(
      `DELETE FROM notes WHERE id=$1 RETURNING ${noteFields}`,
      [req.params.id],
    );
    if (!result.rowCount) throw fail(404, "Заметка не найдена");
    res.json({
      success: true,
      message: "Заметка удалена",
      note: result.rows[0],
    });
  }),
);
app.get(
  "/api/notifications",
  wrap(async (req, res) => {
    const { rows } =
      await pool.query(`SELECT id,note_id AS "noteId",email,title,message,reminder_date AS date,
    to_char(reminder_time,'HH24:MI') AS time,created_at AS "createdAt",sent FROM note_notifications ORDER BY id DESC`);
    res.json({ success: true, count: rows.length, notifications: rows });
  }),
);
app.use("/api", (req, res) => res.status(404).json({ error: "API не найден" }));
app.get("/", (req, res) =>
  res.sendFile(path.join(__dirname, "pages/main.html")),
);
app.get("/app.js", (req, res) => res.sendFile(path.join(__dirname, "app.js")));
app.use(
  express.static(path.join(__dirname, "pages"), {
    dotfiles: "deny",
    index: false,
  }),
);
app.use((req, res) => res.status(404).send("Страница не найдена"));
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status =
    error.type === "entity.too.large"
      ? 413
      : error.type === "entity.parse.failed"
        ? 400
        : error.status || 500;
  if (status >= 500)
    console.error("Ошибка запроса:", error.code || "INTERNAL_ERROR");
  res
    .status(status)
    .json({
      error:
        status >= 500
          ? "Ошибка сервера"
          : status === 413
            ? "Слишком большой запрос"
            : error.type === "entity.parse.failed"
              ? "Некорректный JSON"
              : error.message,
    });
});
async function start({
  port = Number(process.env.PORT) || 3000,
  host = process.env.HOST || "127.0.0.1",
} = {}) {
  await initialize();
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => resolve(server));
    server.once("error", reject);
  });
}
if (require.main === module) {
  start()
    .then((server) => {
      console.log(
        `NoteLib: http://localhost:${server.address().port} · PostgreSQL подключён`,
      );
      const shutdown = () => {
        server.close(() => pool.end().then(() => process.exit(0)));
        setTimeout(() => process.exit(1), 5000).unref();
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    })
    .catch((error) => {
      console.error("Запуск не удался:", error.code || error.message);
      pool.end().finally(() => process.exit(1));
    });
}
module.exports = { app, start };
