const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { app, start } = require("../components/js/server");
const { pool, initialize } = require("../components/js/db");
const { Client } = require("pg");
let server, base;
const fixtures = [];
const close = () =>
  new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
async function request(path, method = "GET", body) {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}
before(async () => {
  server = await start({ port: 0 });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  try {
    if (server?.listening) await close();
    await pool.query("DELETE FROM notes WHERE id=ANY($1::int[])", [fixtures]);
  } finally {
    await pool.end();
  }
});
test("PostgreSQL подключён; существующие страницы и ресурсы доступны", async () => {
  const health = await request("/api/health");
  assert.equal(health.status, 200);
  assert.equal(health.data.database, "PostgreSQL");
  for (const path of [
    "/",
    "/main.html",
    "/notes.html",
    "/notesList.html",
    "/manage.html",
    "/app.js",
    "/style/workspace.css",
  ])
    assert.equal((await fetch(base + path)).status, 200, path);
  assert.equal((await fetch(base + "/.env")).status, 404);
});
test("заметка сохраняется в PostgreSQL, SQL-текст остаётся обычным содержимым", async () => {
  const title = "Этап 1: x'); DROP TABLE notes; --";
  const note = await request("/api/notes", "POST", {
    title,
    date: "2026-12-10",
    time: "09:30",
    emailReminder: false,
  });
  if (note.data.note?.id) fixtures.push(note.data.note.id);
  assert.equal(note.status, 201);
  const connection = new Client({ connectionString: process.env.DATABASE_URL });
  await connection.connect();
  try {
    const stored = (
      await connection.query(
        "SELECT title,reminder_time FROM notes WHERE id=$1",
        [note.data.note.id],
      )
    ).rows[0];
    assert.equal(stored.title, title);
    assert.equal(stored.reminder_time, "09:30:00");
  } finally {
    await connection.end();
  }
});
test("после закрытия сервера, повторной миграции и запуска данные остаются", async () => {
  const before = (await request("/api/notes")).data.notes;
  await close();
  await initialize();
  server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  base = `http://127.0.0.1:${server.address().port}`;
  const after = (await request("/api/notes")).data.notes;
  assert.deepEqual(after, before);
  assert.ok(after.some((note) => fixtures.includes(note.id)));
});
test("некорректные поля отклоняются до записи в БД", async () => {
  const before = (await request("/api/notes")).data.count;
  for (const data of [
    null,
    [],
    { title: "" },
    { title: "x".repeat(201) },
    { title: "Дата", date: "2026-02-30" },
    { title: "Время", time: "25:01" },
    { title: "Email", emailReminder: true, email: "invalid" },
    { title: "Тип", emailReminder: "true" },
  ])
    assert.equal((await request("/api/notes", "POST", data)).status, 400);
  assert.equal((await request("/api/notes")).data.count, before);
  assert.equal((await request("/api/notes/not-an-id", "DELETE")).status, 400);
  assert.equal((await request("/api/notes/2147483648", "DELETE")).status, 400);
});
test("напоминание создаётся с заметкой и удаляется каскадно", async () => {
  const created = await request("/api/notes", "POST", {
    title: "Тест напоминания",
    date: "2026-12-11",
    time: "14:15",
    emailReminder: true,
    email: "fixture@example.test",
  });
  if (created.data.note?.id) fixtures.push(created.data.note.id);
  assert.equal(created.status, 201);
  const noteId = created.data.note.id;
  assert.ok(
    (await request("/api/notifications")).data.notifications.some(
      (item) => item.noteId === noteId,
    ),
  );
  assert.equal((await request(`/api/notes/${noteId}`, "DELETE")).status, 200);
  assert.equal(
    (
      await pool.query("SELECT 1 FROM note_notifications WHERE note_id=$1", [
        noteId,
      ])
    ).rowCount,
    0,
  );
  assert.equal((await request(`/api/notes/${noteId}`, "DELETE")).status, 404);
});
