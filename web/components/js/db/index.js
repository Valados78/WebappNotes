const fs = require("node:fs");
const path = require("node:path");
const { Pool, types } = require("pg");
types.setTypeParser(1082, (value) => value);
const { hashPassword } = require("../security");
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  statement_timeout: 10000,
  lock_timeout: 3000,
  idle_in_transaction_session_timeout: 15000,
  connectionTimeoutMillis: 5000,
});
pool.on("error", (error) =>
  console.error("Ошибка подключения PostgreSQL:", error.message),
);
async function initialize() {
  if (!process.env.DATABASE_URL)
    throw new Error("Укажите DATABASE_URL в web/.env");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(724198)");
    await client.query(
      fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8"),
    );
    if (
      process.env.SEED_DEMO === "true" &&
      !(await client.query("SELECT id FROM users LIMIT 1")).rowCount
    ) {
      const departments = await client.query(
        "INSERT INTO departments(name) VALUES ('Разработка'), ('Операционный отдел'), ('Аналитика') RETURNING id",
      );
      const people = [
        ["Виктор Злобин", "admin@notelib.local", "admin", "Admin2026!"],
        [
          "Анна Смирнова",
          "employee@notelib.local",
          "employee",
          "Employee2026!",
        ],
        ["Михаил Орлов", "viewer@notelib.local", "viewer", "Viewer2026!"],
      ];
      const ids = [];
      for (let i = 0; i < people.length; i++) {
        const [name, email, role, password] = people[i];
        const r = await client.query(
          "INSERT INTO users(name,email,role,password_hash,department_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
          [
            name,
            email,
            role,
            await hashPassword(password),
            departments.rows[i].id,
          ],
        );
        ids.push(r.rows[0].id);
      }
      const samples = [
        [
          "Подготовить требования к системе",
          "Описать сценарии работы отделов, согласовать роли и границы доступа. Результат — документ с согласованными требованиями.",
          "in_progress",
          "high",
          3,
          0,
          1,
        ],
        [
          "Проверить сценарий создания заметки",
          "Проверить сохранение текста, переносы строк и отображение заметки после повторного входа.",
          "planned",
          "medium",
          5,
          0,
          1,
        ],
        [
          "Согласовать регламент обработки задач",
          "Зафиксировать, кто назначает исполнителя и как определяется срок выполнения.",
          "in_progress",
          "high",
          -1,
          1,
          1,
        ],
        [
          "Собрать обратную связь отделов",
          "Подготовить список вопросов и провести короткие встречи с представителями отделов.",
          "planned",
          "medium",
          7,
          2,
          1,
        ],
        [
          "Составить перечень рабочих процессов",
          "Выделить повторяющиеся процессы, которые требуют информационного сопровождения.",
          "completed",
          "low",
          -2,
          2,
          0,
        ],
        [
          "Проверить права наблюдателя",
          "Убедиться, что наблюдатель видит задачи и комментарии, но не может менять данные.",
          "planned",
          "high",
          1,
          0,
          0,
        ],
      ];
      for (const [
        title,
        description,
        status,
        priority,
        days,
        dept,
        person,
      ] of samples) {
        await client.query(
          "INSERT INTO tasks(title,description,status,priority,deadline,department_id,assignee_id,created_by) VALUES ($1,$2,$3,$4,CURRENT_DATE + $5::integer,$6,$7,$8)",
          [
            title,
            description,
            status,
            priority,
            days,
            departments.rows[dept].id,
            ids[person],
            ids[0],
          ],
        );
      }
      const first = (
        await client.query("SELECT id FROM tasks ORDER BY id LIMIT 1")
      ).rows[0].id;
      await client.query(
        "INSERT INTO comments(task_id,author_id,body,deadline) VALUES ($1,$2,'Черновик требований подготовлен. Осталось согласовать сценарий завершения задачи.',CURRENT_DATE + 2)",
        [first, ids[1]],
      );
      await client.query(
        "INSERT INTO notes(title,body,author_id,department_id) VALUES ('Решения по рабочему процессу','Каждая задача содержит ожидаемый результат, исполнителя и срок. Обсуждение ведём в комментариях к задаче. В общих заметках фиксируем договорённости отделов.',$1,$2),('План следующего обсуждения','Обсудить структуру отчёта, порядок проверки завершённых задач и единые названия статусов.',$1,$3)",
        [ids[0], departments.rows[0].id, departments.rows[1].id],
      );
    }
    const ownership = await client.query(
      "SELECT 1 FROM app_migrations WHERE name='stage2-note-ownership'",
    );
    if (!ownership.rowCount) {
      const owner = (
        await client.query(
          "SELECT id FROM users WHERE role IN ('admin','sysadmin') ORDER BY (role='admin') DESC,id LIMIT 1",
        )
      ).rows[0];
      if (owner) {
        await client.query(
          "UPDATE notes SET author_id=$1,body=CASE WHEN reminder_date IS NULL THEN body ELSE concat_ws(chr(10)||chr(10),NULLIF(body,''),'Напоминание: '||to_char(reminder_date,'DD.MM.YYYY')||COALESCE(' '||to_char(reminder_time,'HH24:MI'),'')||CASE WHEN email_reminder THEN ' · '||COALESCE(reminder_email,'') ELSE '' END) END WHERE author_id IS NULL",
          [owner.id],
        );
        await client.query(
          "INSERT INTO app_migrations(name) VALUES('stage2-note-ownership')",
        );
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
module.exports = { pool, initialize };
