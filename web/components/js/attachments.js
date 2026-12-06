const { parseUpload } = require("./network-security");
const multer = require("multer");
const { rateLimit } = require("express-rate-limit");
const { validateFile, MAX_FILE_SIZE } = require("./file-validation");
const fail = (status, message) => Object.assign(new Error(message), { status });
const metadata =
  "a.id,a.task_id,a.uploaded_by,a.section,a.filename,a.content_type,a.description,a.size,a.created_at,u.name AS author";
function registerAttachmentRoutes(app, { pool, wrap, allow, id }) {
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: MAX_FILE_SIZE,
      files: 1,
      fields: 1,
      fieldSize: 2000,
      parts: 2,
    },
    fileFilter: (req, file, cb) => cb(null, true),
  }).single("file");
  const parse = parseUpload(upload, MAX_FILE_SIZE);
  const rate = rateLimit({
    windowMs: 60000,
    limit: 20,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Слишком много загрузок. Попробуйте через минуту." },
  });
  app.get(
    "/api/tasks/:id/attachments",
    wrap(async (req, res) => {
      const taskId = id(req.params.id);
      if (
        !(await req.taskDb.query("SELECT id FROM tasks WHERE id=$1", [taskId]))
          .rowCount
      )
        throw fail(404, "Задача не найдена");
      res.json({
        attachments: (
          await req.taskDb.query(
            "SELECT " +
              metadata +
              " FROM task_attachments a LEFT JOIN users u ON u.id=a.uploaded_by WHERE a.task_id=$1 ORDER BY a.created_at,a.id",
            [taskId],
          )
        ).rows,
      });
    }),
  );
  app.post(
    "/api/tasks/:id/attachments",
    allow("admin", "employee"),
    wrap(async (req, res, next) => {
      req.taskId = id(req.params.id);
      const task = (
        await req.taskDb.query("SELECT status FROM tasks WHERE id=$1", [
          req.taskId,
        ])
      ).rows[0];
      if (!task) throw fail(404, "Задача не найдена");
      if (task.status === "completed")
        throw fail(
          409,
          "В завершённой задаче вложения доступны только для просмотра",
        );
      next();
    }),
    rate,
    parse,
    wrap(async (req, res) => {
      const info = validateFile(req.file);
      if (
        req.body.description !== undefined &&
        typeof req.body.description !== "string"
      )
        throw fail(400, "Некорректное описание");
      const description = (req.body.description || "").trim();
      if (description.length > 300)
        throw fail(400, "Описание не должно превышать 300 символов");
      const db = req.taskDb;
      let result;
      try {
        await db.query("BEGIN");
        const task = (
          await db.query("SELECT status FROM tasks WHERE id=$1 FOR UPDATE", [
            req.taskId,
          ])
        ).rows[0];
        if (!task) throw fail(404, "Задача не найдена");
        if (task.status === "completed")
          throw fail(
            409,
            "В завершённой задаче вложения доступны только для просмотра",
          );
        result = await db.query(
          "INSERT INTO task_attachments(task_id,uploaded_by,section,filename,content_type,description,size,content) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id",
          [
            req.taskId,
            req.user.id,
            ["admin", "sysadmin"].includes(req.user.role)
              ? "official"
              : "results",
            info.filename,
            info.contentType,
            description,
            info.size,
            req.file.buffer,
          ],
        );
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      }
      res.status(201).json(result.rows[0]);
    }),
  );
  app.get(
    "/api/tasks/:id/attachments/:attachment/download",
    wrap(async (req, res) => {
      const file = (
        await req.taskDb.query(
          "SELECT filename,content_type,content FROM task_attachments WHERE task_id=$1 AND id=$2",
          [id(req.params.id), id(req.params.attachment)],
        )
      ).rows[0];
      if (!file) throw fail(404, "Вложение не найдено");
      if (req.query.preview === "1" && file.content_type === "image/png")
        return res.type("png").send(file.content);
      res
        .set("Content-Type", file.content_type)
        .set("X-Content-Type-Options", "nosniff")
        .attachment(file.filename)
        .send(file.content);
    }),
  );
  app.delete(
    "/api/tasks/:id/attachments/:attachment",
    allow("admin", "employee"),
    wrap(async (req, res) => {
      const db = req.taskDb;
      try {
        await db.query("BEGIN");
        const task = (
          await db.query("SELECT status FROM tasks WHERE id=$1 FOR UPDATE", [
            id(req.params.id),
          ])
        ).rows[0];
        if (!task) throw fail(404, "Задача не найдена");
        if (task.status === "completed")
          throw fail(
            409,
            "В завершённой задаче вложения доступны только для просмотра",
          );
        const file = (
          await db.query(
            "SELECT id,section,uploaded_by FROM task_attachments WHERE task_id=$1 AND id=$2",
            [id(req.params.id), id(req.params.attachment)],
          )
        ).rows[0];
        if (!file) throw fail(404, "Вложение не найдено");
        if (
          !["admin", "sysadmin"].includes(req.user.role) &&
          (file.section !== "results" || file.uploaded_by !== req.user.id)
        )
          throw fail(403, "Можно удалить только собственные результаты работы");
        await db.query("DELETE FROM task_attachments WHERE id=$1", [file.id]);
        await db.query("COMMIT");
        res.json({ success: true });
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      }
    }),
  );
}
module.exports = { registerAttachmentRoutes };
