require("dotenv").config({
  path: require("node:path").join(__dirname, "../../.env"),
  quiet: true,
});
const express = require("express");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");
const path = require("node:path");
const { pool, initialize } = require("./db");
const {
  hashPassword,
  verifyPassword,
  digest,
  randomBytes,
  needsRehash,
} = require("./security");
const { saveTask } = require("./work-items");
const { visibleTask, taskAccessMiddleware } = require("./task-access");
const { registerPluginRoutes } = require("./plugins");
const { registerAttachmentRoutes } = require("./attachments");
const { registerAccountRoutes } = require("./accounts");
const { registerChatRoutes, listMessages } = require("./task-chat");
const http = require("node:http");
const {
  configuration,
  requestProtection,
  safeObject,
  apiLimits,
  boundedConcurrency,
  expensiveWork,
  loginGuard,
} = require("./network-security");
const network = configuration();
const app = express();
app.set("query parser", "simple");
app.set(
  "trust proxy",
  process.env.TRUST_PROXY
    ? process.env.TRUST_PROXY.split(",")
        .map((v) => v.trim())
        .filter(Boolean)
    : false,
);
app.disable("x-powered-by");
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        "script-src": ["'self'"],
        "script-src-attr": ["'none'"],
        "style-src-attr": ["'none'"],
        "object-src": ["'none'"],
        "frame-ancestors": ["'none'"],
        "form-action": ["'self'"],
        "base-uri": ["'none'"],
        "connect-src": ["'self'"],
        "style-src": ["'self'"],
        "img-src": ["'self'", "data:"],
        "upgrade-insecure-requests": null,
      },
    },
    strictTransportSecurity: process.env.NODE_ENV === "production",
  }),
);
app.use(requestProtection(network));
app.use("/api", apiLimits(), boundedConcurrency());
app.use(express.json({ limit: "64kb", inflate: false, strict: true }));
app.use("/api", safeObject);
const wrap = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);
const fail = (status, message) => Object.assign(new Error(message), { status });
const id = (value) => {
  if (
    (typeof value !== "string" && typeof value !== "number") ||
    !/^[1-9]\d*$/.test(String(value))
  )
    throw fail(400, "Некорректный идентификатор");
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > 2147483647)
    throw fail(400, "Некорректный идентификатор");
  return n;
};
const text = (value, label, max = 200, required = true) => {
  if (typeof value !== "string") throw fail(400, "Некорректное поле: " + label);
  const s = value.trim();
  if ((required && !s) || s.length > max)
    throw fail(
      400,
      label + ": от " + (required ? 1 : 0) + " до " + max + " символов",
    );
  return s;
};
const date = (value) => {
  if (value === null || value === "") return null;
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString().slice(0, 10) !== value
  )
    throw fail(400, "Укажите корректную дату");
  return value;
};
const optionalId = (value) =>
  value === null || value === "" ? null : id(value);
const enumValue = (value, values) => {
  if (!values.includes(value)) throw fail(400, "Недопустимое значение");
  return value;
};
const roles = ["sysadmin", "admin", "employee", "viewer"];
const statuses = ["planned", "in_progress", "completed"];
const publicUser =
  "u.id,u.name,u.email,u.role,u.department_id,u.active,u.job_title,u.must_change_password,u.temporary_password_expires_at,u.avatar_updated_at,(u.avatar_data IS NOT NULL) AS has_avatar,d.name AS department";
const cookieName =
  process.env.COOKIE_SECURE === "true"
    ? "__Host-notelib_session"
    : "notelib_session";
const cookieOptions = {
  httpOnly: true,
  sameSite: "strict",
  secure: process.env.COOKIE_SECURE === "true",
  path: "/",
};
app.use(
  "/api",
  wrap(async (req, res, next) => {
    const raw = (req.headers.cookie || "")
      .split(";")
      .map((s) => s.trim())
      .find((s) => s.startsWith(cookieName + "="));
    if (raw) {
      const token = raw.slice(cookieName.length + 1);
      if (/^[a-f0-9]{64}$/.test(token)) {
        const result = await pool.query(
          "SELECT " +
            publicUser +
            " FROM sessions s JOIN users u ON u.id=s.user_id LEFT JOIN departments d ON d.id=u.department_id WHERE s.token_hash=$1 AND s.expires_at>now() AND s.last_seen_at>now()-interval '30 minutes' AND u.active=true",
          [digest(token)],
        );
        req.user = result.rows[0];
        req.sessionHash = digest(token);
        if (req.user)
          await pool.query(
            "UPDATE sessions SET last_seen_at=now() WHERE token_hash=$1 AND last_seen_at<now()-interval '5 minutes'",
            [req.sessionHash],
          );
      }
    }
    next();
  }),
);
const auth = (req, res, next) =>
  req.user ? next() : res.status(401).json({ error: "Войдите в систему" });
const allow =
  (...values) =>
  (req, res, next) =>
    values.includes(req.user.role) ||
    (req.user.role === "sysadmin" && values.includes("admin"))
      ? next()
      : res.status(403).json({ error: "Недостаточно прав для этого действия" });
app.get(
  "/api/health",
  wrap(async (req, res) => {
    await pool.query("SELECT 1");
    res.json({ status: "ok", database: "PostgreSQL" });
  }),
);
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  skipSuccessfulRequests: true,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Слишком много попыток. Попробуйте через 15 минут." },
});
const loginProtection = loginGuard(pool);
app.post(
  "/api/auth/login",
  loginLimiter,
  wrap(async (req, res) => {
    const email = text(req.body.email, "Email", 200).toLowerCase();
    const password = text(req.body.password, "Пароль", 30);
    await loginProtection.check(email);
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const result = await db.query(
        "SELECT " +
          publicUser +
          ",u.password_hash FROM users u LEFT JOIN departments d ON d.id=u.department_id WHERE u.email=$1 FOR UPDATE OF u",
        [email],
      );
      const user = result.rows[0];
      const valid = await verifyPassword(
        password,
        user?.password_hash || dummyHash,
      );
      if (
        !user ||
        !user.active ||
        !valid ||
        (user.must_change_password &&
          (!user.temporary_password_expires_at ||
            new Date(user.temporary_password_expires_at) <= new Date()))
      ) {
        await db.query("ROLLBACK");
        await loginProtection.failure(email, db);
        throw fail(401, "Неверный email или пароль");
      }
      if (needsRehash(user.password_hash))
        await db.query("UPDATE users SET password_hash=$1 WHERE id=$2", [
          await hashPassword(password),
          user.id,
        ]);
      const token = randomBytes(32).toString("hex");
      await db.query(
        "DELETE FROM sessions WHERE expires_at<now() OR last_seen_at<now()-interval '30 minutes'",
      );
      if (req.sessionHash)
        await db.query("DELETE FROM sessions WHERE token_hash=$1", [
          req.sessionHash,
        ]);
      await db.query(
        "INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '12 hours')",
        [digest(token), user.id],
      );
      await loginProtection.success(email, db);
      await db.query("COMMIT");
      delete user.password_hash;
      res
        .cookie(cookieName, token, {
          ...cookieOptions,
          maxAge: 12 * 60 * 60 * 1000,
        })
        .json({ user });
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
  }),
);
app.post(
  "/api/auth/logout",
  auth,
  wrap(async (req, res) => {
    await pool.query("DELETE FROM sessions WHERE token_hash=$1", [
      req.sessionHash,
    ]);
    res.clearCookie(cookieName, cookieOptions).json({ success: true });
  }),
);
app.get("/api/auth/config", (req, res) =>
  res.json({ demo: process.env.SEED_DEMO === "true" }),
);
app.get("/api/auth/me", auth, (req, res) => res.json({ user: req.user }));
app.use("/api", auth);
app.use("/api", (req, res, next) => {
  if (
    req.user.must_change_password &&
    !["/account", "/account/password", "/account/avatar"].includes(req.path)
  )
    return res.status(403).json({
      error: "Необходимо заменить временный пароль",
      code: "PASSWORD_CHANGE_REQUIRED",
    });
  next();
});
app.use("/api", expensiveWork());
app.use("/api", taskAccessMiddleware(pool, wrap, id));
registerAccountRoutes(app, {
  pool,
  wrap,
  allow,
  id,
  text,
  optionalId,
  publicUser,
  cookieOptions,
  cookieName,
});
app.get(
  "/api/bootstrap",
  wrap(async (req, res) => {
    const [departments, people] = await Promise.all([
      pool.query("SELECT * FROM departments ORDER BY name"),
      pool.query(
        "SELECT " +
          "u.id,u.name,u.role,u.department_id,u.job_title,u.active,d.name AS department" +
          " FROM users u LEFT JOIN departments d ON d.id=u.department_id WHERE u.active=true ORDER BY u.name",
      ),
    ]);
    res.json({
      user: req.user,
      departments: departments.rows,
      people: people.rows,
    });
  }),
);
const taskSelect =
  "SELECT t.*,p.title AS project_title,COALESCE(p.is_private,false) AS project_is_private,ARRAY(SELECT user_id FROM task_members WHERE task_id=t.id) AS member_ids,d.name AS department,u.name AS assignee,(SELECT count(*)::int FROM comments c WHERE c.task_id=t.id) AS comment_count FROM tasks t LEFT JOIN departments d ON d.id=t.department_id LEFT JOIN users u ON u.id=t.assignee_id LEFT JOIN tasks p ON p.id=t.project_id";
app.get(
  "/api/tasks",
  wrap(async (req, res) =>
    res.json({
      tasks: (
        await req.taskDb.query(
          taskSelect +
            " WHERE " +
            visibleTask("t", "$1") +
            " ORDER BY t.created_at DESC,t.id DESC",
          [req.user.id],
        )
      ).rows,
    }),
  ),
);
app.get(
  "/api/tasks/:id",
  wrap(async (req, res) => {
    const task = (
      await req.taskDb.query(taskSelect + " WHERE t.id=$1", [id(req.params.id)])
    ).rows[0];
    if (!task) throw fail(404, "Задача не найдена");
    const chat = await listMessages(req.taskDb, task.id);
    const participants = await req.taskDb.query(
      "SELECT u.id,u.name,u.job_title FROM users u WHERE u.id IN (SELECT user_id FROM task_members WHERE task_id=$1 UNION SELECT assignee_id FROM tasks WHERE id=$1 UNION SELECT created_by FROM tasks WHERE id=$1) ORDER BY u.name",
      [task.id],
    );
    res.json({
      task,
      comments: chat.messages,
      chat_has_more: chat.has_more,
      participants: participants.rows,
    });
  }),
);
async function taskFields(body, db) {
  const fields = {
    title: text(body.title, "Название"),
    description: text(body.description, "Описание", 10000, false),
    status: enumValue(body.status, statuses),
    priority: enumValue(body.priority, ["low", "medium", "high"]),
    deadline: date(body.deadline),
    department_id: optionalId(body.department_id),
    assignee_id: optionalId(body.assignee_id),
  };
  if (fields.assignee_id) {
    const u = (
      await db.query(
        "SELECT id FROM users WHERE id=$1 AND active=true AND role<>'viewer'",
        [fields.assignee_id],
      )
    ).rows[0];
    if (!u)
      throw fail(400, "Выберите активного исполнителя с правом редактирования");
  }
  return fields;
}
app.post(
  "/api/tasks",
  allow("admin"),
  wrap(async (req, res) => {
    const f = await taskFields(req.body, req.taskDb);
    const result = await saveTask(
      pool,
      f,
      req.body,
      req.user.id,
      null,
      req.taskDb,
    );
    res.status(201).json(result);
  }),
);
app.patch(
  "/api/tasks/:id",
  allow("admin", "employee"),
  wrap(async (req, res) => {
    const taskId = id(req.params.id);
    let result;
    if (["admin", "sysadmin"].includes(req.user.role)) {
      const f = await taskFields(req.body, req.taskDb);
      const saved = await saveTask(
        pool,
        f,
        req.body,
        req.user.id,
        taskId,
        req.taskDb,
      );
      result = { rowCount: 1, rows: [saved] };
    } else {
      if (
        Object.keys(req.body).some(
          (k) => !["status", "deadline"].includes(k),
        ) ||
        !Object.keys(req.body).length
      )
        throw fail(403, "Сотрудник может менять только статус и срок");
      const status =
        req.body.status === undefined
          ? null
          : enumValue(req.body.status, statuses);
      const hasDeadline = Object.hasOwn(req.body, "deadline");
      result = await req.taskDb.query(
        "UPDATE tasks SET status=COALESCE($1,status),deadline=CASE WHEN $2 THEN $3::date ELSE deadline END,updated_at=now() WHERE id=$4 RETURNING id",
        [
          status,
          hasDeadline,
          hasDeadline ? date(req.body.deadline) : null,
          taskId,
        ],
      );
    }
    if (!result.rowCount) throw fail(404, "Задача не найдена");
    res.json(result.rows[0]);
  }),
);
app.delete(
  "/api/tasks/:id",
  allow("admin"),
  wrap(async (req, res) => {
    if (
      req.accessTask.kind === "project" &&
      (
        await req.taskDb.query(
          "SELECT id FROM tasks WHERE project_id=$1 AND ($2 OR is_private) LIMIT 1",
          [req.accessTask.id, req.accessTask.is_private],
        )
      ).rowCount
    )
      throw fail(
        409,
        "Сначала перенесите задачи закрытого проекта с сохранением ограничений доступа",
      );
    const r = await req.taskDb.query(
      "DELETE FROM tasks WHERE id=$1 RETURNING id",
      [id(req.params.id)],
    );
    if (!r.rowCount) throw fail(404, "Задача не найдена");
    res.json({ success: true });
  }),
);
app.post(
  "/api/tasks/:id/comments",
  allow("admin", "employee"),
  wrap(async (req, res) => {
    const taskId = id(req.params.id);
    if (
      !(await req.taskDb.query("SELECT id FROM tasks WHERE id=$1", [taskId]))
        .rowCount
    )
      throw fail(404, "Задача не найдена");
    const r = await req.taskDb.query(
      "INSERT INTO comments(task_id,author_id,body,deadline) VALUES($1,$2,$3,$4) RETURNING id",
      [
        taskId,
        req.user.id,
        text(req.body.body, "Комментарий", 5000),
        date(req.body.deadline),
      ],
    );
    res.status(201).json(r.rows[0]);
  }),
);
for (const method of ["patch", "delete"])
  app[method]("/api/comments/:id", (req, res) =>
    res
      .status(403)
      .json({ error: "Изменение и удаление сообщений чата недоступны" }),
  );

async function ownGroup(value, ownerId) {
  if (value === undefined || value === null || value === "") return;
  const r = await pool.query(
    "SELECT id FROM note_groups WHERE id=$1 AND owner_id=$2",
    [id(value), ownerId],
  );
  if (!r.rowCount) throw fail(400, "Группа не найдена");
}
app.get(
  "/api/note-groups",
  wrap(async (req, res) =>
    res.json({
      groups: (
        await pool.query(
          "SELECT id,name,color FROM note_groups WHERE owner_id=$1 ORDER BY lower(name),id",
          [req.user.id],
        )
      ).rows,
    }),
  ),
);
app.post(
  "/api/note-groups",
  wrap(async (req, res) => {
    const name = text(req.body.name, "Название группы", 100);
    const color = enumValue(req.body.color, ["red", "green", "blue"]);
    const group = (
      await pool.query(
        "INSERT INTO note_groups(name,color,created_by,owner_id) VALUES($1,$2,$3,$3) RETURNING id,name,color",
        [name, color, req.user.id],
      )
    ).rows[0];
    res.status(201).json({ group });
  }),
);
app.get(
  "/api/notes",
  wrap(async (req, res) => {
    const [notes, groups] = await Promise.all([
      pool.query(
        "SELECT n.*,u.name AS author,d.name AS department,g.name AS group_name,g.color AS group_color FROM notes n LEFT JOIN users u ON u.id=n.author_id LEFT JOIN departments d ON d.id=n.department_id LEFT JOIN note_groups g ON g.id=n.group_id WHERE n.author_id=$1 ORDER BY n.updated_at DESC,n.id DESC",
        [req.user.id],
      ),
      pool.query(
        "SELECT id,name,color FROM note_groups WHERE owner_id=$1 ORDER BY lower(name),id",
        [req.user.id],
      ),
    ]);
    res.json({ notes: notes.rows, groups: groups.rows });
  }),
);
app.post(
  "/api/notes",
  wrap(async (req, res) => {
    await ownGroup(req.body.group_id, req.user.id);
    const r = await pool.query(
      "INSERT INTO notes(title,body,author_id,department_id,group_id) VALUES($1,$2,$3,$4,$5) RETURNING id",
      [
        text(req.body.title, "Название"),
        text(req.body.body, "Текст", 20000, false),
        req.user.id,
        optionalId(req.body.department_id),
        req.body.group_id === undefined ? null : optionalId(req.body.group_id),
      ],
    );
    res.status(201).json(r.rows[0]);
  }),
);
app.patch(
  "/api/notes/:id",
  wrap(async (req, res) => {
    const owned = await pool.query(
      "SELECT id FROM notes WHERE id=$1 AND author_id=$2",
      [id(req.params.id), req.user.id],
    );
    if (!owned.rowCount) throw fail(404, "Заметка не найдена или недоступна");
    await ownGroup(req.body.group_id, req.user.id);
    const keys = Object.keys(req.body);
    if (
      !keys.length ||
      keys.some(
        (k) => !["title", "body", "department_id", "group_id"].includes(k),
      )
    )
      throw fail(400, "Недопустимые поля заметки");
    const values = [id(req.params.id), req.user.id];
    const sets = [];
    for (const field of keys) {
      let value;
      if (field === "title") value = text(req.body.title, "Название");
      else if (field === "body")
        value = text(req.body.body, "Текст", 20000, false);
      else value = optionalId(req.body[field]);
      values.push(value);
      sets.push(field + "=$" + values.length);
    }
    const r = await pool.query(
      "UPDATE notes SET " +
        sets.join(",") +
        ",updated_at=now() WHERE id=$1 AND (author_id=$2) RETURNING id",
      values,
    );
    if (!r.rowCount) throw fail(404, "Заметка не найдена или недоступна");
    res.json({ success: true });
  }),
);
app.delete(
  "/api/notes/:id",
  wrap(async (req, res) => {
    const r = await pool.query(
      "DELETE FROM notes WHERE id=$1 AND (author_id=$2) RETURNING id",
      [id(req.params.id), req.user.id],
    );
    if (!r.rowCount) throw fail(404, "Заметка не найдена или недоступна");
    res.json({ success: true });
  }),
);
app.post(
  "/api/departments",
  allow("admin"),
  wrap(async (req, res) => {
    const r = await pool.query(
      "INSERT INTO departments(name) VALUES($1) RETURNING id",
      [text(req.body.name, "Название отдела", 100)],
    );
    res.status(201).json(r.rows[0]);
  }),
);
app.patch(
  "/api/departments/:id",
  allow("admin"),
  wrap(async (req, res) => {
    const r = await pool.query(
      "UPDATE departments SET name=$1 WHERE id=$2 RETURNING id",
      [text(req.body.name, "Название отдела", 100), id(req.params.id)],
    );
    if (!r.rowCount) throw fail(404, "Отдел не найден");
    res.json(r.rows[0]);
  }),
);
app.delete(
  "/api/departments/:id",
  allow("admin"),
  wrap(async (req, res) => {
    const r = await pool.query(
      "DELETE FROM departments WHERE id=$1 RETURNING id",
      [id(req.params.id)],
    );
    if (!r.rowCount) throw fail(404, "Отдел не найден");
    res.json({ success: true });
  }),
);
registerChatRoutes(app, { wrap, allow, id, date });
registerAttachmentRoutes(app, { pool, wrap, allow, id });
registerPluginRoutes(app, { pool, wrap, allow, id });
app.use("/api", (req, res) =>
  res.status(404).json({ error: "Маршрут не найден" }),
);
app.use(
  express.static(path.join(__dirname, "../../public"), {
    index: "index.html",
    dotfiles: "deny",
    fallthrough: true,
  }),
);
for (const page of [
  "/notes.html",
  "/notesList.html",
  "/manage.html",
  "/main.html",
])
  app.get(page, (req, res) =>
    res.redirect(
      page === "/notes.html" || page === "/notesList.html"
        ? "/?view=notes"
        : page === "/manage.html"
          ? "/?view=admin"
          : "/",
    ),
  );
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error.type === "entity.parse.failed" || error instanceof URIError)
    return res.status(400).json({ error: "Некорректный запрос" });
  if (error.type === "entity.too.large")
    return res.status(413).json({ error: "Слишком большой запрос" });
  if (error.type === "encoding.unsupported")
    return res
      .status(415)
      .json({ error: "Неподдерживаемая кодировка запроса" });
  if (["57014", "55P03", "53300", "57P01"].includes(error.code))
    return res
      .set("Retry-After", "2")
      .status(503)
      .json({ error: "Сервер занят. Повторите позже." });
  if (error.retryAfter) res.set("Retry-After", String(error.retryAfter));
  if (
    error.code === "23505" &&
    error.constraint === "note_groups_owner_name_unique"
  )
    return res
      .status(409)
      .json({ error: "Группа с таким названием уже существует" });
  if (error.code === "23503" && error.constraint?.includes("group_id"))
    return res.status(400).json({
      error: "Выбранная группа не существует. Обновите список групп.",
    });
  if (error.code === "23505")
    return res
      .status(409)
      .json({ error: "Такой email или название уже существует" });
  if (error.code === "23503")
    return res
      .status(400)
      .json({ error: "Выбранный пользователь или отдел не существует" });
  const status = error.status || 500;
  if (status >= 500)
    console.error("Ошибка сервера", {
      requestId: res.get("X-Request-ID"),
      code: error.code || "INTERNAL",
    });
  res.status(status).json({
    error: status >= 500 ? "Ошибка сервера. Повторите попытку." : error.message,
  });
});
let dummyHash;
async function start() {
  await initialize();
  dummyHash = await hashPassword(randomBytes(24).toString("hex"));
  const server = http.createServer(
    {
      maxHeaderSize: 16384,
      headersTimeout: 10000,
      requestTimeout: 30000,
      keepAliveTimeout: 5000,
      connectionsCheckingInterval: 1000,
    },
    app,
  );
  server.maxConnections = 100;
  server.maxRequestsPerSocket = 100;
  server.maxHeadersCount = 100;
  server.setTimeout(30000, (socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(network.port, network.host, resolve);
  });
  console.log(
    "NoteLib: http://localhost:" + network.port + " · PostgreSQL подключён",
  );
  const cleanup = setInterval(() => {
    pool
      .query(
        "DELETE FROM sessions WHERE expires_at<now() OR last_seen_at<now()-interval '30 minutes'",
      )
      .catch(() => console.error("Не удалось очистить сессии"));
    pool
      .query(
        "DELETE FROM login_failures WHERE window_start<now()-interval '24 hours'",
      )
      .catch(() => console.error("Не удалось очистить счётчики входа"));
  }, 3600000);
  cleanup.unref();
  for (const signal of ["SIGINT", "SIGTERM"])
    process.on(signal, () => {
      server.close(() => pool.end().then(() => process.exit(0)));
    });
  return server;
}
if (require.main === module)
  start().catch((error) => {
    console.error("Не удалось запустить NoteLib:", error.message);
    pool.end().finally(() => process.exit(1));
  });
module.exports = { app, start };
