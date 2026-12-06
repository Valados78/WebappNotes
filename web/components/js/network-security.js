const { rateLimit } = require("express-rate-limit");
const { randomUUID, createHash } = require("node:crypto");
const fail = (status, message) => Object.assign(new Error(message), { status });
function configuration(env = process.env) {
  const production = env.NODE_ENV === "production",
    port = Number(env.PORT) || 3000;
  const origins = (
    env.APP_ORIGIN
      ? [env.APP_ORIGIN]
      : [
          "http://localhost:" + port,
          "http://127.0.0.1:" + port,
          "http://[::1]:" + port,
        ]
  ).map((raw) => {
    const u = new URL(raw);
    if (
      !["http:", "https:"].includes(u.protocol) ||
      u.username ||
      u.password ||
      u.pathname !== "/" ||
      u.search ||
      u.hash
    )
      throw Error("APP_ORIGIN должен содержать только протокол, адрес и порт");
    return u.origin;
  });
  if (
    production &&
    (!env.APP_ORIGIN ||
      !origins[0].startsWith("https://") ||
      env.COOKIE_SECURE !== "true" ||
      env.SEED_DEMO === "true")
  )
    throw Error(
      "Production требует APP_ORIGIN=https://..., COOKIE_SECURE=true и отключённого SEED_DEMO",
    );
  return {
    production,
    origins,
    hosts: new Set(origins.map((raw) => new URL(raw).host)),
    host: env.HOST || "127.0.0.1",
    port,
  };
}
function boundedConcurrency(max = 64, perUser = 16) {
  let active = 0;
  const actors = new Map();
  return (req, res, next) => {
    const key = req.user ? String(req.user.id) : req.ip,
      count = actors.get(key) || 0;
    if (active >= max || count >= perUser)
      return res
        .set("Retry-After", "2")
        .status(503)
        .json({ error: "Сервер занят. Повторите запрос позже." });
    active++;
    actors.set(key, count + 1);
    let done = false;
    const release = () => {
      if (done) return;
      done = true;
      active--;
      const n = (actors.get(key) || 1) - 1;
      if (n) actors.set(key, n);
      else actors.delete(key);
    };
    res.once("finish", release);
    res.once("close", release);
    next();
  };
}
let heavyJobs = 0;
function reserveHeavyJob() {
  if (heavyJobs >= 2)
    throw fail(503, "Сервер обрабатывает файлы. Повторите позже.");
  heavyJobs++;
  let released = false;
  return () => {
    if (!released) {
      released = true;
      heavyJobs--;
    }
  };
}
function requestProtection(config) {
  return (req, res, next) => {
    res.set("X-Request-ID", randomUUID());
    const host = req.get("host");
    if (!host || !config.hosts.has(host.toLowerCase()))
      return res.status(421).json({ error: "Недопустимый адрес приложения" });
    if (/^\/api(?:\/|$)/i.test(req.path)) res.set("Cache-Control", "no-store");
    if (
      !["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(
        req.method,
      )
    )
      return res.status(405).json({ error: "Метод не поддерживается" });
    if (config.production && !req.secure)
      return res.status(426).json({ error: "Требуется HTTPS" });
    const origin = req.get("origin");
    if (origin && !config.origins.includes(origin))
      return res.status(403).json({ error: "Недопустимый источник запроса" });
    if (
      req.get("sec-fetch-site") === "cross-site" &&
      (/^\/api(?:\/|$)/i.test(req.path) ||
        !["GET", "HEAD"].includes(req.method))
    )
      return res.status(403).json({ error: "Межсайтовый запрос отклонён" });
    if (
      req.get("content-encoding") &&
      !["identity"].includes(req.get("content-encoding").toLowerCase())
    )
      return res
        .status(415)
        .json({ error: "Сжатые тела запросов не поддерживаются" });
    const size = Number(req.get("content-length") || 0);
    if (size > 10 * 1024 * 1024 + 65536)
      return res
        .set("Connection", "close")
        .status(413)
        .json({ error: "Слишком большой запрос" });
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      /^\/api(?:\/|$)/i.test(req.path)
    ) {
      if (req.get("X-Requested-With") !== "NoteLib")
        return res.status(403).json({ error: "Недопустимый источник запроса" });
      if (size > 0 || req.get("transfer-encoding")) {
        const type = (req.get("content-type") || "")
          .split(";")[0]
          .trim()
          .toLowerCase();
        if (!["application/json", "multipart/form-data"].includes(type))
          return res
            .status(415)
            .json({ error: "Используйте JSON или multipart/form-data" });
        if (type === "application/json" && size > 65536)
          return res
            .status(413)
            .json({ error: "JSON не должен превышать 64 КБ" });
      }
    }
    next();
  };
}
function safeObject(req, res, next) {
  if (req.body === undefined) {
    req.body = {};
    return next();
  }
  const stack = [{ value: req.body, depth: 0 }];
  let count = 0;
  while (stack.length) {
    const { value, depth } = stack.pop();
    if (value && typeof value === "object") {
      if (depth > 8 || ++count > 1000)
        return next(fail(400, "Слишком сложная структура JSON"));
      for (const key of Object.keys(value)) {
        if (["__proto__", "prototype", "constructor"].includes(key))
          return next(fail(400, "Недопустимое поле запроса"));
        stack.push({ value: value[key], depth: depth + 1 });
      }
    }
  }
  if (!req.body || Array.isArray(req.body) || typeof req.body !== "object")
    return next(fail(400, "Ожидается объект JSON"));
  next();
}
function apiLimits() {
  return rateLimit({
    windowMs: 60000,
    limit: 600,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Слишком много запросов. Повторите позже." },
  });
}
function expensiveWork() {
  const guard = boundedConcurrency(4, 2);
  return (req, res, next) => {
    const expensive =
      req.method === "POST" &&
      (/^\/account\/avatar\/?$/i.test(req.path) ||
        /^\/tasks\/[^/]+\/(attachments|chat)\/?$/i.test(req.path) ||
        /^\/tasks\/[^/]+\/plugins\/[^/]+\/actions\/[^/]+\/?$/i.test(req.path));
    return expensive ? guard(req, res, next) : next();
  };
}
function parseUpload(upload, maxFileBytes) {
  return (req, res, next) => {
    let bytes = 0,
      done = false;
    const cleanup = () => req.removeListener("data", count);
    const count = (chunk) => {
      bytes += chunk.length;
      if (bytes > maxFileBytes + 65536 && !done) {
        done = true;
        cleanup();
        req.unpipe();
        res
          .set("Connection", "close")
          .status(413)
          .json({ error: "Слишком большой запрос загрузки" });
        req.resume();
        res.once("finish", () => req.destroy());
      }
    };
    req.on("data", count);
    res.once("close", cleanup);
    upload(req, res, (error) => {
      if (done) return;
      done = true;
      cleanup();
      if (error) {
        const status = error.code === "LIMIT_FILE_SIZE" ? 413 : 400;
        return next(
          fail(
            status,
            error.code === "LIMIT_FILE_SIZE"
              ? "Файл превышает допустимый размер"
              : "Некорректная загрузка: передайте один файл и допустимые поля",
          ),
        );
      }
      safeObject(req, res, next);
    });
  };
}
function loginGuard(pool) {
  const key = (email) => createHash("sha256").update(email).digest("hex");
  return {
    async check(email) {
      const row = (
        await pool.query(
          "SELECT blocked_until FROM login_failures WHERE email_hash=$1 AND blocked_until>now()",
          [key(email)],
        )
      ).rows[0];
      if (row)
        throw Object.assign(
          fail(429, "Слишком много неверных попыток. Повторите вход позже."),
          {
            retryAfter: Math.max(
              1,
              Math.ceil((new Date(row.blocked_until) - Date.now()) / 1000),
            ),
          },
        );
    },
    async failure(email, db = pool) {
      await db.query(
        "INSERT INTO login_failures(email_hash,attempts,window_start,blocked_until) VALUES($1,1,now(),NULL) ON CONFLICT(email_hash) DO UPDATE SET attempts=CASE WHEN login_failures.window_start<now()-interval '15 minutes' THEN 1 ELSE least(login_failures.attempts+1,20) END,window_start=CASE WHEN login_failures.window_start<now()-interval '15 minutes' THEN now() ELSE login_failures.window_start END,blocked_until=CASE WHEN login_failures.window_start<now()-interval '15 minutes' OR login_failures.attempts<4 THEN NULL ELSE now()+make_interval(secs=>least(900,power(2,least(login_failures.attempts-4,10))::int)) END",
        [key(email)],
      );
    },
    async success(email, db = pool) {
      await db.query("DELETE FROM login_failures WHERE email_hash=$1", [
        key(email),
      ]);
    },
  };
}
module.exports = {
  reserveHeavyJob,
  configuration,
  requestProtection,
  safeObject,
  apiLimits,
  boundedConcurrency,
  expensiveWork,
  parseUpload,
  loginGuard,
};
