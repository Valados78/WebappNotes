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
        role === "admin" && path.startsWith("/users") ? "sysadmin" : role
      ]
        ? {
            Cookie:
              sessions[
                role === "admin" && path.startsWith("/users")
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
