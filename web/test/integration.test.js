const { test, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.PORT = "3199";
const { start } = require("../components/js/server");
const { pool } = require("../components/js/db");
let server;
const fixturePassword = require("node:crypto")
  .randomBytes(20)
  .toString("base64url");
let rootEmail;
const sessions = {};
const tag = "integration-" + Date.now();
const fixtures = {
  tasks: [],
  users: [],
  notes: [],
  departments: [],
  note_groups: [],
};
async function request(
  path,
  method = "GET",
  body,
  role = "admin",
  headers = {},
) {
  const r = await fetch("http://127.0.0.1:3199/api" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "NoteLib",
      ...(sessions[
        role === "admin" && (path.startsWith("/users") || path === "/plugins")
          ? "sysadmin"
          : role
      ]
        ? {
            Cookie:
              sessions[
                role === "admin" &&
                (path.startsWith("/users") || path === "/plugins")
                  ? "sysadmin"
                  : role
              ],
          }
        : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: r.status,
    data: await r.json(),
    cookie: r.headers.get("set-cookie"),
  };
}
const taskData = {
  title: tag,
  description: "Проверка сохранения <script>alert(1)</script>",
  status: "planned",
  priority: "high",
  deadline: "2026-12-20",
  department_id: null,
  assignee_id: null,
};
test("PostgreSQL: авторизация, права и сохранение данных", async (t) => {
  server = await start();
  await t.test(
    "миграция сохраняет заметки и не повторяет перенос владельца",
    async () => {
      const { initialize } = require("../components/js/db");
      const before = (
        await pool.query(
          "SELECT id,title,body,author_id,reminder_date,reminder_time FROM notes ORDER BY id",
        )
      ).rows;
      await initialize();
      assert.deepEqual(
        (
          await pool.query(
            "SELECT id,title,body,author_id,reminder_date,reminder_time FROM notes ORDER BY id",
          )
        ).rows,
        before,
      );
      assert.equal(
        (
          await pool.query(
            "SELECT 1 FROM app_migrations WHERE name='stage2-note-ownership'",
          )
        ).rowCount,
        1,
      );
    },
  );
  rootEmail = tag + "-system@example.test";
  const root = await pool.query(
    "INSERT INTO users(name,email,role,password_hash) VALUES($1,$2,'sysadmin',$3) RETURNING id",
    [
      "Тестовый системный администратор",
      rootEmail,
      await require("../components/js/security").hashPassword(fixturePassword),
    ],
  );
  fixtures.users.push(root.rows[0].id);
  const rootLogin = await request(
    "/auth/login",
    "POST",
    { email: rootEmail, password: fixturePassword },
    "none",
  );
  assert.equal(rootLogin.status, 200);
  sessions.sysadmin = rootLogin.cookie.split(";")[0];
  await t.test(
    "без авторизации доступ к данным закрыт; CSRF и неверный пароль отклоняются",
    async () => {
      assert.equal(
        (await request("/tasks", "GET", undefined, "none")).status,
        401,
      );
      assert.equal(
        (
          await request(
            "/auth/login",
            "POST",
            { email: "admin@notelib.local", password: "incorrect" },
            "none",
          )
        ).status,
        401,
      );
      assert.equal(
        (
          await request(
            "/auth/login",
            "POST",
            { email: "admin@notelib.local", password: "Admin2026!" },
            "none",
            { "X-Requested-With": "" },
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await request(
            "/auth/login",
            "POST",
            { email: "admin@notelib.local", password: "Admin2026!" },
            "none",
            { Origin: "https://foreign.example" },
          )
        ).status,
        403,
      );
    },
  );
  await t.test(
    "три роли входят по паролю и получают HttpOnly сессии",
    async () => {
      for (const [role, password] of [
        ["admin", "Admin2026!"],
        ["employee", "Employee2026!"],
        ["viewer", "Viewer2026!"],
      ]) {
        const r = await request(
          "/auth/login",
          "POST",
          { email: role + "@notelib.local", password },
          "none",
        );
        assert.equal(r.status, 200);
        assert.equal(r.data.user.role, role);
        assert.equal(r.data.user.password_hash, undefined);
        assert.match(r.cookie, /HttpOnly/);
        assert.match(r.cookie, /SameSite=Strict/);
        sessions[role] = r.cookie.split(";")[0];
      }
    },
  );
  sessions.regular_admin = sessions.admin;
  let taskId, commentId, noteId, otherNoteId;
  await t.test(
    "администратор создаёт задачу; SQL-параметры и дата сохраняются без искажений",
    async () => {
      const r = await request("/tasks", "POST", taskData);
      assert.equal(r.status, 201);
      taskId = r.data.id;
      fixtures.tasks.push(taskId);
      const task = (await request("/tasks/" + taskId)).data.task;
      assert.equal(task.title, tag);
      assert.equal(task.description, taskData.description);
      assert.equal(task.deadline, "2026-12-20");
      assert.equal(
        (
          await request("/tasks", "POST", {
            ...taskData,
            deadline: "2026-02-31",
          })
        ).status,
        400,
      );
      assert.equal(
        (await request("/tasks", "POST", { ...taskData, priority: "invalid" }))
          .status,
        400,
      );
      assert.equal(
        (
          await request(
            "/tasks",
            "POST",
            { ...taskData, title: "'; DROP TABLE tasks; --" },
            "viewer",
          )
        ).status,
        403,
      );
    },
  );
  await t.test(
    "сотрудник меняет статус и срок, но не название и не удаляет задачи",
    async () => {
      assert.equal(
        (await request("/tasks", "POST", taskData, "employee")).status,
        403,
      );
      assert.equal(
        (
          await request(
            "/tasks/" + taskId,
            "PATCH",
            { status: "completed", deadline: "2026-12-21" },
            "employee",
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await request(
            "/tasks/" + taskId,
            "PATCH",
            { title: "forged", role: "admin" },
            "employee",
          )
        ).status,
        403,
      );
      assert.equal(
        (await request("/tasks/" + taskId, "DELETE", undefined, "employee"))
          .status,
        403,
      );
      const task = (await request("/tasks/" + taskId)).data.task;
      assert.equal(task.status, "completed");
      assert.equal(task.deadline, "2026-12-21");
      assert.equal(task.title, tag);
    },
  );
  await t.test(
    "сообщения со сроком создаются; изменение и удаление запрещены всем ролям",
    async () => {
      const r = await request(
        "/tasks/" + taskId + "/comments",
        "POST",
        { body: "Готово", deadline: "2026-12-22" },
        "employee",
      );
      assert.equal(r.status, 201);
      commentId = r.data.id;
      for (const role of ["employee", "admin", "sysadmin", "viewer"]) {
        for (const method of ["PATCH", "DELETE"])
          assert.equal(
            (
              await request(
                "/comments/" + commentId,
                method,
                { body: "Изменено", deadline: "" },
                role,
              )
            ).status,
            403,
            role + " " + method,
          );
      }
      const unchanged = (
        await pool.query("SELECT body,deadline FROM comments WHERE id=$1", [
          commentId,
        ])
      ).rows[0];
      assert.equal(unchanged.body, "Готово");
      assert.equal(unchanged.deadline, "2026-12-22");
      assert.equal(
        (
          await request(
            "/tasks/" + taskId,
            "PATCH",
            { status: "planned" },
            "viewer",
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await request(
            "/tasks/" + taskId + "/comments",
            "POST",
            { body: "forbidden", deadline: "" },
            "viewer",
          )
        ).status,
        403,
      );
      assert.equal(
        (await request("/comments/" + commentId, "DELETE", undefined, "viewer"))
          .status,
        403,
      );
      assert.equal(
        (await request("/tasks/" + taskId, "GET", undefined, "viewer")).status,
        200,
      );
    },
  );

  await t.test(
    "личные заметки: все роли управляют только своими записями",
    async () => {
      const r = await request(
        "/notes",
        "POST",
        { title: tag, body: "Текст заметки", department_id: null },
        "employee",
      );
      assert.equal(r.status, 201);
      noteId = r.data.id;
      fixtures.notes.push(noteId);
      const other = await request("/notes", "POST", {
        title: tag + " admin",
        body: "Личные решения",
        department_id: null,
      });
      otherNoteId = other.data.id;
      fixtures.notes.push(otherNoteId);
      assert.equal(
        (
          await request(
            "/notes/" + noteId,
            "PATCH",
            { title: tag, body: "Обновлено", department_id: null },
            "employee",
          )
        ).status,
        200,
      );
      for (const role of ["admin", "sysadmin", "viewer"]) {
        assert.equal(
          (await request("/notes", "GET", undefined, role)).data.notes.some(
            (n) => n.id === noteId,
          ),
          false,
        );
        assert.equal(
          (await request("/notes/" + noteId, "PATCH", { body: "чужое" }, role))
            .status,
          404,
        );
        assert.equal(
          (await request("/notes/" + noteId, "DELETE", undefined, role)).status,
          404,
        );
      }
      assert.equal(
        (await request("/notes", "GET", undefined, "employee")).data.notes.find(
          (n) => n.id === noteId,
        ).body,
        "Обновлено",
      );
      const personal = await request(
        "/notes",
        "POST",
        {
          title: tag + " viewer",
          body: "Личная заметка наблюдателя",
          department_id: null,
        },
        "viewer",
      );
      assert.equal(personal.status, 201);
      fixtures.notes.push(personal.data.id);
      assert.equal(
        (
          await request(
            "/notes/" + personal.data.id,
            "PATCH",
            { body: "Исправлено" },
            "viewer",
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await request(
            "/notes/" + personal.data.id,
            "DELETE",
            undefined,
            "viewer",
          )
        ).status,
        200,
      );
    },
  );
  await t.test(
    "отделы и пользователи: создание, роли, отключение и отзыв сессии",
    async () => {
      const d = await request("/departments", "POST", { name: tag });
      assert.equal(d.status, 201);
      fixtures.departments.push(d.data.id);
      assert.equal(
        (
          await request("/departments/" + d.data.id, "PATCH", {
            name: tag + " updated",
          })
        ).status,
        200,
      );
      const user = {
        name: "Тестовый сотрудник",
        email: tag + "@example.test",
        password: fixturePassword,
        role: "employee",
        department_id: d.data.id,
      };
      const created = await request("/users", "POST", user);
      assert.equal(created.status, 201);
      fixtures.users.push(created.data.id);
      assert.equal(
        (await request("/users", "GET", undefined, "employee")).status,
        403,
      );
      assert.equal(
        (await request("/users", "POST", user, "viewer")).status,
        403,
      );
      const logged = await request(
        "/auth/login",
        "POST",
        { email: user.email, password: user.password },
        "none",
      );
      sessions.test = logged.cookie.split(";")[0];
      assert.equal(
        (
          await request("/users/" + created.data.id, "PATCH", {
            ...user,
            password: "",
            role: "viewer",
            active: true,
          })
        ).status,
        200,
      );
      assert.equal(
        (await request("/tasks", "POST", taskData, "test")).status,
        403,
      );
      assert.equal(
        (
          await request("/users/" + created.data.id, "PATCH", {
            ...user,
            password: "",
            active: false,
          })
        ).status,
        200,
      );
      assert.equal(
        (await request("/auth/me", "GET", undefined, "test")).status,
        401,
      );
      assert.equal(
        (
          await request(
            "/auth/login",
            "POST",
            { email: user.email, password: user.password },
            "none",
          )
        ).status,
        401,
      );
      const me = (await request("/auth/me", "GET", undefined, "sysadmin")).data
        .user;
      assert.equal(
        (
          await request("/users/" + me.id, "PATCH", {
            ...me,
            active: false,
            password: "",
          })
        ).status,
        400,
      );
    },
  );
  await t.test(
    "данные доступны через отдельное соединение PostgreSQL; пароли и токены не хранятся открыто",
    async () => {
      const { Client } = require("pg");
      const client = new Client({ connectionString: process.env.DATABASE_URL });
      await client.connect();
      try {
        assert.equal(
          (await client.query("SELECT status FROM tasks WHERE id=$1", [taskId]))
            .rows[0].status,
          "completed",
        );
        assert.equal(
          (await client.query("SELECT body FROM notes WHERE id=$1", [noteId]))
            .rows[0].body,
          "Обновлено",
        );
        const row = (
          await client.query(
            "SELECT password_hash FROM users WHERE email='admin@notelib.local'",
          )
        ).rows[0];
        assert.notEqual(row.password_hash, "Admin2026!");
        assert.match(
          row.password_hash,
          /^scrypt\$32768\$8\$3\$[a-f0-9]+\$[a-f0-9]+$/,
        );
        const token = sessions.admin.split("=")[1];
        assert.equal(
          (
            await client.query("SELECT 1 FROM sessions WHERE token_hash=$1", [
              token,
            ])
          ).rowCount,
          0,
        );
      } finally {
        await client.end();
      }
    },
  );

  await t.test("закрытый доступ к проектам и задачам", async () => {
    await require("./private-tasks")({
      request,
      pool,
      fixtures,
      taskData,
      sessions,
      tag,
    });
  });
  await t.test(
    "закрытые задачи: роли без обхода, вложения, отчёты, отзыв и гонки доступа",
    async () => {
      await require("./closed-tasks")({
        request,
        pool,
        sessions,
        fixtures,
        tag,
        taskData,
        fixturePassword,
      });
    },
  );
  await t.test(
    "чат задачи: текст, файлы, история, роли и закрытый доступ",
    async () => {
      await require("./task-chat")({
        request,
        pool,
        sessions,
        fixtures,
        tag,
        taskData,
      });
    },
  );
  await t.test(
    "плагины: каталог, права, подключение, наследование, DOCX и N/A",
    async () => {
      const fs = require("fs");
      const { unzipSync, strFromU8 } = require("fflate");
      const catalog = await request("/plugins");
      assert.equal(catalog.status, 200);
      assert.equal(catalog.data.plugins.length, 1);
      assert.equal(catalog.data.plugins[0].id, "docx-report");
      assert.equal(
        (await request("/plugins", "GET", undefined, "employee")).status,
        403,
      );
      assert.equal(
        (
          await request(
            "/tasks/" + taskId + "/plugins",
            "GET",
            undefined,
            "viewer",
          )
        ).status,
        403,
      );
      const member = await request("/users", "POST", {
        name: "Участник отчёта",
        email: tag + "-report@example.test",
        password: fixturePassword,
        role: "employee",
        department_id: null,
        job_title: "Инженер-программист",
      });
      assert.equal(member.status, 201);
      fixtures.users.push(member.data.id);
      assert.equal(
        (await request("/users")).data.users.find(
          (u) => u.id === member.data.id,
        ).job_title,
        "Инженер-программист",
      );
      const userRecord = (await request("/users")).data.users.find(
        (u) => u.id === member.data.id,
      );
      assert.equal(
        (
          await request("/users/" + member.data.id, "PATCH", {
            ...userRecord,
            job_title: null,
            active: true,
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await request("/users/" + member.data.id, "PATCH", {
            ...userRecord,
            active: true,
          })
        ).status,
        200,
      );
      const projectData = {
        ...taskData,
        title: tag + " проект",
        kind: "project",
        member_ids: [member.data.id],
        deadline: null,
      };
      const project = await request("/tasks", "POST", projectData);
      assert.equal(project.status, 201);
      fixtures.tasks.push(project.data.id);
      const childData = {
        ...taskData,
        title: tag + " дочерняя задача",
        project_id: project.data.id,
        member_ids: [member.data.id],
        deadline: null,
      };
      const child = await request("/tasks", "POST", childData);
      assert.equal(child.status, 201);
      fixtures.tasks.push(child.data.id);
      const path = "/tasks/" + child.data.id + "/plugins/docx-report";
      assert.equal(
        (await request(path + "/actions/export", "POST", {})).status,
        403,
      );
      assert.equal(
        (await request(path, "PUT", { enabled: true }, "employee")).status,
        403,
      );
      assert.equal(
        (await request(path, "PUT", { enabled: "yes" })).status,
        400,
      );
      assert.equal(
        (
          await request("/tasks/" + child.data.id + "/plugins/unknown", "PUT", {
            enabled: true,
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await request(
            "/tasks/" + project.data.id + "/plugins/docx-report",
            "PUT",
            { enabled: true },
          )
        ).status,
        200,
      );
      const inherited = (
        await request(
          "/tasks/" + child.data.id + "/plugins",
          "GET",
          undefined,
          "employee",
        )
      ).data.plugins[0];
      assert.equal(inherited.inherited, true);
      assert.equal(
        (await request(path + "/actions/export", "POST", {}, "viewer")).status,
        403,
      );
      async function report(target, role = "employee") {
        const r = await fetch(
          "http://127.0.0.1:3199/api/tasks/" +
            target +
            "/plugins/docx-report/actions/export",
          {
            method: "POST",
            headers: { Cookie: sessions[role], "X-Requested-With": "NoteLib" },
          },
        );
        assert.equal(r.status, 200);
        assert.match(r.headers.get("content-type"), /wordprocessingml/);
        assert.match(r.headers.get("content-disposition"), /\.docx/);
        const bytes = Buffer.from(await r.arrayBuffer());
        const files = unzipSync(bytes);
        assert.ok(files["[Content_Types].xml"]);
        return { xml: strFromU8(files["word/document.xml"]), bytes };
      }
      const initial = await report(child.data.id);
      assert.match(initial.xml, /Инженер-программист/);
      assert.ok(initial.xml.includes("N/A"));
      assert.ok(initial.xml.includes(tag + " дочерняя задача"));
      assert.ok(initial.xml.includes(tag + " проект"));
      if (process.env.DOCX_QA_DIR) {
        fs.mkdirSync(process.env.DOCX_QA_DIR, { recursive: true });
        fs.writeFileSync(
          require("path").join(process.env.DOCX_QA_DIR, "task-report.docx"),
          initial.bytes,
        );
      }
      assert.equal(
        (await request(path, "PUT", { enabled: false })).status,
        200,
      );
      assert.equal(
        (
          await request(
            "/tasks/" + child.data.id + "/plugins",
            "GET",
            undefined,
            "employee",
          )
        ).data.plugins.length,
        0,
      );
      assert.equal(
        (await request(path + "/actions/export", "POST", {})).status,
        403,
      );
      assert.equal((await request(path, "PUT", { enabled: null })).status, 200);
      assert.equal(
        (
          await request(
            "/tasks/" + child.data.id + "/plugins",
            "GET",
            undefined,
            "employee",
          )
        ).data.plugins[0].inherited,
        true,
      );
      assert.equal(
        (
          await request(
            "/tasks/" + child.data.id,
            "PATCH",
            { status: "in_progress" },
            "employee",
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await request(
            "/tasks/" + child.data.id,
            "PATCH",
            { status: "completed" },
            "employee",
          )
        ).status,
        200,
      );
      const finished = (await request("/tasks/" + child.data.id)).data.task;
      assert.ok(finished.started_at);
      assert.ok(finished.completed_at);
      const projectReport = await report(project.data.id);
      assert.match(projectReport.xml, /Задачи проекта/);
      assert.ok(projectReport.xml.includes(childData.title));
      if (process.env.DOCX_QA_DIR)
        fs.writeFileSync(
          require("path").join(process.env.DOCX_QA_DIR, "project-report.docx"),
          projectReport.bytes,
        );
      assert.equal(
        (
          await request(
            "/tasks/" + child.data.id,
            "PATCH",
            { status: "planned" },
            "employee",
          )
        ).status,
        200,
      );
      assert.equal(
        (await request("/tasks/" + child.data.id)).data.task.completed_at,
        null,
      );
      assert.equal(
        (
          await request("/tasks/" + project.data.id, "PATCH", {
            ...projectData,
            kind: "task",
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await request("/tasks", "POST", {
            ...taskData,
            project_id: child.data.id,
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await request("/tasks", "POST", {
            ...taskData,
            member_ids: [2147483647],
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await request("/tasks", "POST", {
            ...taskData,
            member_ids: [member.data.id, member.data.id],
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await request(
            "/tasks/" + project.data.id + "/plugins/docx-report",
            "PUT",
            { enabled: false },
          )
        ).status,
        200,
      );
      assert.equal(
        (await request(path + "/actions/export", "POST", {})).status,
        403,
      );
      assert.equal((await request(path, "PUT", { enabled: true })).status, 200);
      await report(child.data.id);
    },
  );

  await t.test(
    "вложения: форматы, 10 МБ, права, разделы, завершение и каскадное удаление",
    async () => {
      const { Document, Packer, Paragraph } = require("docx");
      const CFB = require("cfb");
      const { zipSync, strToU8 } = require("fflate");
      const { validateFile } = require("../components/js/file-validation");
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
        "base64",
      );
      let position = 8;
      while (position + 12 <= png.length) {
        const size = png.readUInt32BE(position);
        png.writeUInt32BE(
          require("zlib").crc32(
            png.subarray(position + 4, position + 8 + size),
          ),
          position + 8 + size,
        );
        position += size + 12;
      }
      const docx = await Packer.toBuffer(
        new Document({
          sections: [{ children: [new Paragraph("Техническое задание")] }],
        }),
      );
      const cfb = CFB.utils.cfb_new();
      const word = Buffer.alloc(64);
      word.writeUInt16LE(0xa5ec);
      CFB.utils.cfb_add(cfb, "WordDocument", word);
      const doc = Buffer.from(CFB.write(cfb, { type: "buffer" }));
      function pdf(target = 0) {
        let padding = 0,
          result;
        for (let i = 0; i < 5; i++) {
          let out =
            "%PDF-1.4\n" + (padding ? "%" + "x".repeat(padding) + "\n" : "");
          const offsets = [0];
          for (const [index, content] of [
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>",
          ].entries()) {
            offsets.push(out.length);
            out += index + 1 + " 0 obj\n" + content + "\nendobj\n";
          }
          const xref = out.length;
          out +=
            "xref\n0 4\n0000000000 65535 f \n" +
            offsets
              .slice(1)
              .map((n) => String(n).padStart(10, "0") + " 00000 n \n")
              .join("") +
            "trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n" +
            xref +
            "\n%%EOF\n";
          result = Buffer.from(out);
          if (!target || result.length === target) break;
          padding += target - result.length;
          if (padding < 0) throw Error("Invalid PDF fixture size");
        }
        return result;
      }
      assert.equal(
        validateFile({ originalname: "test.png", buffer: png }).contentType,
        "image/png",
      );
      const created = await request("/tasks", "POST", {
        ...taskData,
        title: tag + " вложения",
        status: "planned",
      });
      assert.equal(created.status, 201);
      const target = created.data.id;
      fixtures.tasks.push(target);
      async function upload(
        name,
        bytes,
        role = "admin",
        description = "",
        extra = null,
      ) {
        const form = new FormData();
        if (bytes !== null) form.append("file", new Blob([bytes]), name);
        form.append("description", description);
        if (extra) form.append("section", extra);
        const r = await fetch(
          "http://127.0.0.1:3199/api/tasks/" + target + "/attachments",
          {
            method: "POST",
            headers: {
              Cookie: sessions[role] || "",
              "X-Requested-With": "NoteLib",
            },
            body: form,
          },
        );
        return { status: r.status, data: await r.json() };
      }
      const official = await upload(
        "Положение.PNG",
        png,
        "admin",
        "Основной документ",
      );
      assert.equal(official.status, 201);
      const result = await upload(
        "result.png",
        png,
        "employee",
        "Результат работы",
      );
      assert.equal(result.status, 201);
      for (const [name, bytes] of [
        ["terms.docx", docx],
        ["legacy.doc", doc],
        ["document.pdf", pdf()],
      ])
        assert.equal((await upload(name, bytes)).status, 201, name);
      const limit = 10 * 1024 * 1024;
      const large = pdf(limit);
      assert.equal(large.length, limit);
      assert.equal(
        (await upload("boundary.pdf", large, "admin", "x".repeat(300))).status,
        201,
      );
      const files = (
        await request(
          "/tasks/" + target + "/attachments",
          "GET",
          undefined,
          "viewer",
        )
      ).data.attachments;
      assert.equal(
        files.find((f) => f.id === official.data.id).section,
        "official",
      );
      assert.equal(
        files.find((f) => f.id === result.data.id).section,
        "results",
      );
      assert.equal(
        files.find((f) => f.id === official.data.id).filename,
        "Положение.PNG",
      );
      assert.equal(files[0].content, undefined);
      const fileUrl =
        "http://127.0.0.1:3199/api/tasks/" +
        target +
        "/attachments/" +
        official.data.id +
        "/download";
      const downloaded = await fetch(fileUrl, {
        headers: { Cookie: sessions.viewer },
      });
      assert.equal(downloaded.status, 200);
      assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), png);
      assert.match(downloaded.headers.get("content-disposition"), /attachment/);
      const preview = await fetch(fileUrl + "?preview=1", {
        headers: { Cookie: sessions.viewer },
      });
      assert.equal(preview.status, 200);
      assert.equal(preview.headers.get("content-type"), "image/png");
      assert.equal((await upload("forbidden.png", png, "viewer")).status, 403);
      assert.equal((await upload("noauth.png", png, "none")).status, 401);
      assert.equal((await upload("code.exe", png)).status, 400);
      assert.equal(
        (await upload("fake.pdf", Buffer.from("not a pdf"))).status,
        400,
      );
      assert.equal(
        (await upload("fake.png", Buffer.from("not an image"))).status,
        400,
      );
      assert.equal((await upload("fake.docx", png)).status, 400);
      assert.equal((await upload("fake.doc", png)).status, 400);
      assert.equal((await upload("empty.pdf", Buffer.alloc(0))).status, 400);
      assert.equal(
        (await upload("large.pdf", Buffer.alloc(limit + 1))).status,
        413,
      );
      assert.equal(
        (await upload("long.pdf", pdf(), "admin", "x".repeat(301))).status,
        400,
      );
      assert.equal(
        (await upload("spoof.pdf", pdf(), "employee", "", "official")).status,
        400,
      );
      const bomb = zipSync({
        "[Content_Types].xml": strToU8("types"),
        "word/document.xml": new Uint8Array(2 * 1024 * 1024 + 1),
      });
      assert.equal((await upload("bomb.docx", bomb)).status, 400);
      assert.equal(
        (
          await request(
            "/tasks/" + target + "/attachments/" + official.data.id,
            "DELETE",
            undefined,
            "employee",
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await request(
            "/tasks/" + target + "/attachments/" + result.data.id,
            "DELETE",
            undefined,
            "viewer",
          )
        ).status,
        403,
      );
      const other = await request("/users", "POST", {
        name: "Другой сотрудник",
        email: tag + "-other@example.test",
        password: fixturePassword,
        role: "employee",
        department_id: null,
      });
      assert.equal(other.status, 201);
      fixtures.users.push(other.data.id);
      const login = await request(
        "/auth/login",
        "POST",
        { email: tag + "-other@example.test", password: fixturePassword },
        "none",
      );
      sessions.other = login.cookie.split(";")[0];
      assert.equal(
        (
          await request(
            "/tasks/" + target + "/attachments/" + result.data.id,
            "DELETE",
            undefined,
            "other",
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await request(
            "/tasks/" + target + "/attachments/" + result.data.id,
            "DELETE",
            undefined,
            "employee",
          )
        ).status,
        200,
      );
      const nextResult = await upload("new-result.pdf", pdf(), "employee");
      assert.equal(nextResult.status, 201);
      assert.equal(
        (
          await request(
            "/tasks/" + target + "/attachments/" + nextResult.data.id,
            "DELETE",
          )
        ).status,
        200,
      );
      const locked = await upload("locked-result.png", png, "employee");
      assert.equal(locked.status, 201);
      assert.equal(
        (
          await request(
            "/tasks/" + target,
            "PATCH",
            { status: "completed" },
            "employee",
          )
        ).status,
        200,
      );
      assert.equal((await upload("locked.pdf", pdf())).status, 409);
      assert.equal((await upload("locked.pdf", pdf(), "employee")).status, 409);
      assert.equal(
        (
          await request(
            "/tasks/" + target + "/attachments/" + official.data.id,
            "DELETE",
          )
        ).status,
        409,
      );
      assert.equal(
        (
          await request(
            "/tasks/" + target + "/attachments/" + locked.data.id,
            "DELETE",
            undefined,
            "employee",
          )
        ).status,
        409,
      );
      assert.equal(
        (await fetch(fileUrl, { headers: { Cookie: sessions.viewer } })).status,
        200,
      );
      assert.equal(
        (
          await request(
            "/tasks/" +
              taskId +
              "/attachments/" +
              official.data.id +
              "/download",
          )
        ).status,
        404,
      );
      assert.equal(
        (
          await request(
            "/tasks/" + target,
            "PATCH",
            { status: "in_progress" },
            "employee",
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await request(
            "/tasks/" + target + "/attachments/" + official.data.id,
            "DELETE",
          )
        ).status,
        200,
      );
      assert.equal((await request("/tasks/" + target, "DELETE")).status, 200);
      assert.equal(
        (
          await pool.query("SELECT id FROM task_attachments WHERE task_id=$1", [
            target,
          ])
        ).rowCount,
        0,
      );
    },
  );

  await t.test(
    "личные группы: цвета, принадлежность, одинаковые названия у разных пользователей",
    async () => {
      const groupIds = [];
      for (const color of ["red", "green", "blue"]) {
        const r = await request(
          "/note-groups",
          "POST",
          { name: tag + " " + color, color },
          "employee",
        );
        assert.equal(r.status, 201);
        groupIds.push(r.data.group.id);
        fixtures.note_groups.push(r.data.group.id);
      }
      for (const role of ["admin", "sysadmin", "viewer"])
        assert.equal(
          (
            await request("/note-groups", "GET", undefined, role)
          ).data.groups.some((g) => groupIds.includes(g.id)),
          false,
        );
      const viewerGroup = await request(
        "/note-groups",
        "POST",
        { name: tag + " red", color: "blue" },
        "viewer",
      );
      assert.equal(viewerGroup.status, 201);
      fixtures.note_groups.push(viewerGroup.data.group.id);
      assert.equal(
        (
          await request(
            "/note-groups",
            "POST",
            { name: " ", color: "red" },
            "employee",
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await request(
            "/note-groups",
            "POST",
            { name: "x".repeat(101), color: "red" },
            "employee",
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await request(
            "/note-groups",
            "POST",
            { name: tag + " bad", color: "purple" },
            "employee",
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await request(
            "/note-groups",
            "POST",
            { name: (tag + " red").toUpperCase(), color: "green" },
            "employee",
          )
        ).status,
        409,
      );
      const r = await request(
        "/notes",
        "POST",
        {
          title: tag + " groups",
          body: "Исходный текст",
          department_id: null,
          group_id: groupIds[0],
        },
        "employee",
      );
      assert.equal(r.status, 201);
      fixtures.notes.push(r.data.id);
      assert.equal(
        (
          await request(
            "/notes/" + r.data.id,
            "PATCH",
            { group_id: groupIds[1] },
            "employee",
          )
        ).status,
        200,
      );
      let note = (
        await request("/notes", "GET", undefined, "employee")
      ).data.notes.find((n) => n.id === r.data.id);
      assert.equal(note.body, "Исходный текст");
      assert.equal(note.group_color, "green");
      assert.equal(
        (
          await request(
            "/notes/" + r.data.id,
            "PATCH",
            { group_id: viewerGroup.data.group.id },
            "employee",
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await request(
            "/notes/" + r.data.id,
            "PATCH",
            { group_id: groupIds[2] },
            "sysadmin",
          )
        ).status,
        404,
      );
      assert.equal(
        (
          await request(
            "/notes/" + r.data.id,
            "PATCH",
            { group_id: null },
            "employee",
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await request(
            "/notes",
            "POST",
            {
              title: tag,
              body: "x",
              department_id: null,
              group_id: groupIds[0],
            },
            "viewer",
          )
        ).status,
        400,
      );
      assert.equal(
        (await request("/notes/" + r.data.id, "DELETE", undefined, "employee"))
          .status,
        200,
      );
    },
  );

  await t.test(
    "системный администратор наследует задачи; аккаунтами управляет только он",
    async () => {
      assert.equal(
        (await request("/auth/me", "GET", undefined, "sysadmin")).data.user
          .role,
        "sysadmin",
      );
      assert.equal(
        (await request("/users", "GET", undefined, "regular_admin")).status,
        403,
      );
      assert.equal(
        (await request("/plugins", "GET", undefined, "regular_admin")).status,
        403,
      );
      assert.equal(
        (await request("/users", "POST", { name: "X" }, "employee")).status,
        403,
      );
      assert.equal(
        (await request("/users/1/reset-password", "POST", {}, "regular_admin"))
          .status,
        403,
      );
      const task = await request(
        "/tasks",
        "POST",
        { ...taskData, title: tag + " system task" },
        "sysadmin",
      );
      assert.equal(task.status, 201);
      fixtures.tasks.push(task.data.id);
      assert.equal(
        (
          await request(
            "/tasks/" + task.data.id + "/plugins/docx-report",
            "PUT",
            { enabled: true },
            "sysadmin",
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await request(
            "/tasks/" + task.data.id,
            "PATCH",
            { ...taskData, title: tag + " system edited" },
            "sysadmin",
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await request(
            "/tasks/" + task.data.id,
            "DELETE",
            undefined,
            "sysadmin",
          )
        ).status,
        200,
      );
      const created = await request("/users", "POST", {
        name: "Ещё один системный администратор",
        email: tag + "-second-system@example.test",
        role: "sysadmin",
        department_id: null,
      });
      assert.equal(created.status, 201);
      fixtures.users.push(created.data.id);
      assert.match(created.data.temporary_password, /^[A-Za-z2-9]{6,9}$/);
      const login = await request(
        "/auth/login",
        "POST",
        {
          email: tag + "-second-system@example.test",
          password: created.data.temporary_password,
        },
        "none",
      );
      assert.equal(login.status, 200);
      assert.equal(login.data.user.role, "sysadmin");
      assert.equal(login.data.user.must_change_password, true);
      sessions.secondSystem = login.cookie.split(";")[0];
      assert.equal(
        (await request("/users", "GET", undefined, "secondSystem")).status,
        403,
      );
    },
  );
  await t.test(
    "профиль: фото до 3 МБ, проверка изображения, смена пароля, отзыв сессий и временный пароль",
    async () => {
      const email = tag + "-profile@example.test";
      const user = await request("/users", "POST", {
        name: "Проверка профиля",
        email,
        role: "viewer",
        department_id: null,
        password: fixturePassword,
      });
      assert.equal(user.status, 201);
      fixtures.users.push(user.data.id);
      const login = await request(
        "/auth/login",
        "POST",
        { email, password: fixturePassword },
        "none",
      );
      sessions.profile = login.cookie.split(";")[0];
      const parallel = await request(
        "/auth/login",
        "POST",
        { email, password: fixturePassword },
        "none",
      );
      sessions.profileOther = parallel.cookie.split(";")[0];
      assert.equal(
        (await request("/account", "GET", undefined, "profile")).data.user
          .has_avatar,
        false,
      );
      const sharp = require("sharp");
      const picture = await sharp({
        create: {
          width: 24,
          height: 24,
          channels: 3,
          background: { r: 20, g: 100, b: 180 },
        },
      })
        .png()
        .toBuffer();
      async function upload(bytes) {
        const form = new FormData();
        form.append("avatar", new Blob([bytes]), "avatar.png");
        const r = await fetch("http://127.0.0.1:3199/api/account/avatar", {
          method: "POST",
          headers: { Cookie: sessions.profile, "X-Requested-With": "NoteLib" },
          body: form,
        });
        return { status: r.status, data: await r.json() };
      }
      assert.equal((await upload(picture)).status, 200);
      assert.equal(
        (await request("/account", "GET", undefined, "profile")).data.user
          .has_avatar,
        true,
      );
      const avatar = await fetch("http://127.0.0.1:3199/api/account/avatar", {
        headers: { Cookie: sessions.profile },
      });
      assert.equal(avatar.status, 200);
      assert.equal(avatar.headers.get("content-type"), "image/jpeg");
      assert.equal(
        (await sharp(Buffer.from(await avatar.arrayBuffer())).metadata())
          .format,
        "jpeg",
      );
      assert.equal(
        (await request("/account/avatar", "GET", undefined, "employee")).status,
        404,
      );
      assert.equal((await upload(Buffer.from("not an image"))).status, 400);
      assert.equal(
        (await upload(Buffer.alloc(3 * 1024 * 1024 + 1))).status,
        413,
      );
      assert.equal(
        (
          await upload(
            Buffer.concat([
              picture,
              Buffer.alloc(3 * 1024 * 1024 - picture.length),
            ]),
          )
        ).status,
        200,
      );
      assert.equal(
        (await request("/account/avatar", "DELETE", undefined, "profile"))
          .status,
        200,
      );
      assert.equal(
        (await request("/account", "GET", undefined, "profile")).data.user
          .has_avatar,
        false,
      );
      const strong = require("crypto")
        .randomBytes(24)
        .toString("base64url")
        .slice(0, 30);
      assert.equal(
        (
          await request(
            "/account/password",
            "POST",
            {
              current_password: fixturePassword,
              new_password: "passwordpasswordpassword",
              confirm_password: "passwordpasswordpassword",
            },
            "profile",
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await request(
            "/account/password",
            "POST",
            {
              current_password: "wrong",
              new_password: strong,
              confirm_password: strong,
            },
            "profile",
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await request(
            "/account/password",
            "POST",
            {
              current_password: fixturePassword,
              new_password: strong,
              confirm_password: "different",
            },
            "profile",
          )
        ).status,
        400,
      );
      const boundary = require("crypto")
        .randomBytes(24)
        .toString("base64url")
        .slice(0, 30);
      const checkPassword =
        require("../components/js/security").validatePermanentPassword;
      assert.equal(checkPassword(boundary), boundary);
      assert.throws(() => checkPassword(boundary + "x"), /15–30/);
      assert.equal(
        (
          await request(
            "/account/password",
            "POST",
            {
              current_password: fixturePassword,
              new_password: boundary + "x",
              confirm_password: boundary + "x",
            },
            "profile",
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await request("/users", "POST", {
            name: "Length check",
            email: tag + "-too-long@example.test",
            role: "employee",
            department_id: null,
            password: boundary + "x",
          })
        ).status,
        400,
      );
      const changed = await request(
        "/account/password",
        "POST",
        {
          current_password: fixturePassword,
          new_password: strong,
          confirm_password: strong,
        },
        "profile",
      );
      assert.equal(changed.status, 200);
      sessions.profile = changed.cookie.split(";")[0];
      assert.equal(
        (await request("/auth/me", "GET", undefined, "profileOther")).status,
        401,
      );
      assert.equal(
        (await request("/auth/me", "GET", undefined, "profile")).status,
        200,
      );
      assert.equal(
        (
          await request(
            "/auth/login",
            "POST",
            { email, password: fixturePassword },
            "none",
          )
        ).status,
        401,
      );
      const reset = await request(
        "/users/" + user.data.id + "/reset-password",
        "POST",
        {},
      );
      assert.equal(reset.status, 200);
      assert.match(reset.data.temporary_password, /^[A-Za-z2-9]{6,9}$/);
      assert.equal(
        (await request("/auth/me", "GET", undefined, "profile")).status,
        401,
      );
      assert.equal(
        (
          await request(
            "/auth/login",
            "POST",
            { email, password: strong },
            "none",
          )
        ).status,
        401,
      );
      const tempLogin = await request(
        "/auth/login",
        "POST",
        { email, password: reset.data.temporary_password },
        "none",
      );
      assert.equal(tempLogin.status, 200);
      assert.equal(tempLogin.data.user.must_change_password, true);
      sessions.profile = tempLogin.cookie.split(";")[0];
      const blocked = await request("/tasks", "GET", undefined, "profile");
      assert.equal(blocked.status, 403);
      assert.equal(blocked.data.code, "PASSWORD_CHANGE_REQUIRED");
      assert.equal(
        (await request("/notes", "GET", undefined, "profile")).status,
        403,
      );
      const next = require("crypto").randomBytes(20).toString("base64url");
      const replaced = await request(
        "/account/password",
        "POST",
        {
          current_password: reset.data.temporary_password,
          new_password: next,
          confirm_password: next,
        },
        "profile",
      );
      assert.equal(replaced.status, 200);
      sessions.profile = replaced.cookie.split(";")[0];
      assert.equal(replaced.data.user.must_change_password, false);
      assert.equal(
        (await request("/tasks", "GET", undefined, "profile")).status,
        200,
      );
      const expired = await request(
        "/users/" + user.data.id + "/reset-password",
        "POST",
        {},
      );
      await pool.query(
        "UPDATE users SET temporary_password_expires_at=now()-interval '1 minute' WHERE id=$1",
        [user.data.id],
      );
      assert.equal(
        (
          await request(
            "/auth/login",
            "POST",
            { email, password: expired.data.temporary_password },
            "none",
          )
        ).status,
        401,
      );
      assert.equal(
        (await request("/users")).data.users.find((u) => u.id === user.data.id)
          .password_hash,
        undefined,
      );
      const generated = new Set();
      for (let i = 0; i < 100; i++) {
        const value = require("../components/js/security").temporaryPassword();
        assert.match(value, /^[A-Za-z2-9]{6,9}$/);
        generated.add(value);
      }
      assert.equal(generated.size, 100);
    },
  );
  await t.test(
    "сетевые атаки: заголовки, CSRF, SQL-инъекции, сессии и перебор паролей",
    async () => {
      await require("./network-attacks")({
        request,
        pool,
        sessions,
        fixtures,
        tag,
        taskData,
        server,
      });
    },
  );
  await t.test(
    "удаление задачи каскадно удаляет комментарии; выход отзывает сессию",
    async () => {
      assert.equal((await request("/tasks/" + taskId, "DELETE")).status, 200);
      assert.equal((await request("/tasks/" + taskId)).status, 404);
      assert.equal(
        (await pool.query("SELECT id FROM comments WHERE id=$1", [commentId]))
          .rowCount,
        0,
      );
      assert.equal(
        (await request("/auth/logout", "POST", {}, "viewer")).status,
        200,
      );
      assert.equal(
        (await request("/auth/me", "GET", undefined, "viewer")).status,
        401,
      );
    },
  );
});
after(async () => {
  for (const table of ["tasks", "notes", "note_groups", "users", "departments"])
    for (const id of fixtures[table])
      await pool.query("DELETE FROM " + table + " WHERE id=$1", [id]);
  for (const cookie of Object.values(sessions)) {
    const token = cookie.split("=")[1];
    await pool.query("DELETE FROM sessions WHERE token_hash=$1", [
      require("../components/js/security").digest(token),
    ]);
  }
  if (server) await new Promise((resolve) => server.close(resolve));
  await pool.end();
});
