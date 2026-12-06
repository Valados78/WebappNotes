const { parseUpload, reserveHeavyJob } = require("./network-security");
const {
  hashPassword,
  verifyPassword,
  validatePermanentPassword,
  temporaryPassword,
  randomBytes,
  digest,
} = require("./security");
const multer = require("multer");
const sharp = require("sharp");
const { rateLimit } = require("express-rate-limit");
const fail = (status, message) => Object.assign(new Error(message), { status });
function registerAccountRoutes(
  app,
  {
    pool,
    wrap,
    allow,
    id,
    text,
    optionalId,
    publicUser,
    cookieOptions,
    cookieName,
  },
) {
  const getUser = async (userId, db = pool) =>
    (
      await db.query(
        "SELECT " +
          publicUser +
          " FROM users u LEFT JOIN departments d ON d.id=u.department_id WHERE u.id=$1",
        [userId],
      )
    ).rows[0];
  const profileRate = rateLimit({
    windowMs: 15 * 60000,
    limit: 15,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Слишком много попыток. Попробуйте позже." },
  });
  app.get(
    "/api/account",
    wrap(async (req, res) => res.json({ user: await getUser(req.user.id) })),
  );
  app.post(
    "/api/account/password",
    profileRate,
    wrap(async (req, res) => {
      const { current_password, new_password, confirm_password } = req.body;
      if (typeof current_password !== "string" || current_password.length > 30)
        throw fail(400, "Укажите текущий пароль");
      if (new_password !== confirm_password)
        throw fail(400, "Подтверждение пароля не совпадает");
      validatePermanentPassword(new_password, [
        req.user.name,
        req.user.email,
        req.user.email.split("@")[0],
      ]);
      if (new_password === current_password)
        throw fail(400, "Новый пароль должен отличаться от текущего");
      const db = await pool.connect();
      const token = randomBytes(32).toString("hex");
      let user;
      try {
        await db.query("BEGIN");
        const row = (
          await db.query(
            "SELECT password_hash,must_change_password,temporary_password_expires_at FROM users WHERE id=$1 FOR UPDATE",
            [req.user.id],
          )
        ).rows[0];
        if (!(await verifyPassword(current_password, row.password_hash)))
          throw fail(400, "Текущий пароль неверен");
        if (
          row.must_change_password &&
          (!row.temporary_password_expires_at ||
            new Date(row.temporary_password_expires_at) <= new Date())
        )
          throw fail(
            403,
            "Временный пароль истёк. Обратитесь к системному администратору.",
          );
        await db.query(
          "UPDATE users SET password_hash=$1,must_change_password=false,temporary_password_expires_at=NULL WHERE id=$2",
          [await hashPassword(new_password), req.user.id],
        );
        await db.query("DELETE FROM sessions WHERE user_id=$1", [req.user.id]);
        await db.query(
          "INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '12 hours')",
          [digest(token), req.user.id],
        );
        user = await getUser(req.user.id, db);
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      } finally {
        db.release();
      }
      res
        .cookie(cookieName, token, {
          ...cookieOptions,
          maxAge: 12 * 60 * 60 * 1000,
        })
        .json({ user });
    }),
  );
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 3 * 1024 * 1024, files: 1, fields: 0, parts: 1 },
  }).single("avatar");
  const parse = parseUpload(upload, 3 * 1024 * 1024);
  app.post(
    "/api/account/avatar",
    parse,
    wrap(async (req, res) => {
      if (!req.file?.buffer?.length)
        throw fail(400, "Выберите непустую картинку");
      let avatar;
      const releaseImage = reserveHeavyJob();
      try {
        const image = sharp(req.file.buffer, {
          limitInputPixels: 25000000,
          failOn: "error",
        });
        const metadata = await image.metadata();
        if (!["png", "jpeg", "webp", "gif"].includes(metadata.format))
          throw Error("format");
        avatar = await image
          .rotate()
          .resize(512, 512, { fit: "cover", withoutEnlargement: true })
          .flatten({ background: "#ffffff" })
          .jpeg({ quality: 85 })
          .toBuffer();
      } catch {
        throw fail(
          400,
          "Некорректная картинка. Допустимы PNG, JPEG, WebP и GIF (до 25 млн пикселей).",
        );
      } finally {
        releaseImage();
      }
      await pool.query(
        "UPDATE users SET avatar_data=$1,avatar_updated_at=now() WHERE id=$2",
        [avatar, req.user.id],
      );
      res.json({ user: await getUser(req.user.id) });
    }),
  );
  app.get(
    "/api/account/avatar",
    wrap(async (req, res) => {
      const data = (
        await pool.query("SELECT avatar_data FROM users WHERE id=$1", [
          req.user.id,
        ])
      ).rows[0]?.avatar_data;
      if (!data) throw fail(404, "Фото профиля не установлено");
      res.type("jpeg").send(data);
    }),
  );
  app.delete(
    "/api/account/avatar",
    wrap(async (req, res) => {
      await pool.query(
        "UPDATE users SET avatar_data=NULL,avatar_updated_at=now() WHERE id=$1",
        [req.user.id],
      );
      res.json({ user: await getUser(req.user.id) });
    }),
  );
  app.get(
    "/api/users",
    allow("sysadmin"),
    wrap(async (req, res) =>
      res.json({
        users: (
          await pool.query(
            "SELECT " +
              publicUser +
              " FROM users u LEFT JOIN departments d ON d.id=u.department_id ORDER BY u.id",
          )
        ).rows,
      }),
    ),
  );
  function fields(body) {
    const email = text(body.email, "Email", 200).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      throw fail(400, "Укажите корректный email");
    if (!["sysadmin", "admin", "employee", "viewer"].includes(body.role))
      throw fail(400, "Некорректная роль");
    return [
      text(body.name, "Имя", 100),
      email,
      body.role,
      optionalId(body.department_id),
      body.job_title == null
        ? null
        : text(body.job_title, "Должность", 150, false) || null,
    ];
  }
  app.post(
    "/api/users",
    allow("sysadmin"),
    wrap(async (req, res) => {
      const values = fields(req.body),
        temporary = !req.body.password;
      const password = temporary
        ? temporaryPassword()
        : validatePermanentPassword(req.body.password, [
            values[0],
            values[1],
            values[1].split("@")[0],
          ]);
      const row = (
        await pool.query(
          "INSERT INTO users(name,email,role,department_id,job_title,password_hash,must_change_password,temporary_password_expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,CASE WHEN $7 THEN now()+interval '24 hours' ELSE NULL END) RETURNING id,temporary_password_expires_at",
          [...values, await hashPassword(password), temporary],
        )
      ).rows[0];
      res.status(201).json({
        ...row,
        ...(temporary ? { temporary_password: password } : {}),
      });
    }),
  );
  app.patch(
    "/api/users/:id",
    allow("sysadmin"),
    wrap(async (req, res) => {
      const userId = id(req.params.id),
        values = fields(req.body);
      if (typeof req.body.active !== "boolean")
        throw fail(400, "Укажите состояние учётной записи");
      if (req.body.password)
        throw fail(
          400,
          "Для сброса пароля используйте генерацию временного пароля",
        );
      if (
        userId === req.user.id &&
        (!req.body.active || req.body.role !== "sysadmin")
      )
        throw fail(
          400,
          "Нельзя отключить свою учётную запись или снять с себя роль системного администратора",
        );
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        await db.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [userId]);
        const r = await db.query(
          "UPDATE users SET name=$1,email=$2,role=$3,department_id=$4,job_title=CASE WHEN $8 THEN $5 ELSE job_title END,active=$6 WHERE id=$7 RETURNING id",
          [
            ...values,
            req.body.active,
            userId,
            Object.hasOwn(req.body, "job_title"),
          ],
        );
        if (!r.rowCount) throw fail(404, "Пользователь не найден");
        if (!req.body.active)
          await db.query("DELETE FROM sessions WHERE user_id=$1", [userId]);
        await db.query("COMMIT");
        res.json(r.rows[0]);
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      } finally {
        db.release();
      }
    }),
  );
  app.post(
    "/api/users/:id/reset-password",
    allow("sysadmin"),
    wrap(async (req, res) => {
      const userId = id(req.params.id);
      if (userId === req.user.id)
        throw fail(400, "Свой пароль измените в настройках аккаунта");
      const password = temporaryPassword(),
        db = await pool.connect();
      let result;
      try {
        await db.query("BEGIN");
        await db.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [userId]);
        result = await db.query(
          "UPDATE users SET password_hash=$1,must_change_password=true,temporary_password_expires_at=now()+interval '24 hours' WHERE id=$2 RETURNING temporary_password_expires_at",
          [await hashPassword(password), userId],
        );
        if (!result.rowCount) throw fail(404, "Пользователь не найден");
        await db.query("DELETE FROM sessions WHERE user_id=$1", [userId]);
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      } finally {
        db.release();
      }
      res.json({
        temporary_password: password,
        expires_at: result.rows[0].temporary_password_expires_at,
      });
    }),
  );
}
module.exports = { registerAccountRoutes };
