const { parseUpload, reserveHeavyJob } = require("./network-security");
const multer = require("multer");
const sharp = require("sharp");
const path = require("node:path");
const { rateLimit } = require("express-rate-limit");
const {
  validateFile,
  MAX_FILE_SIZE,
  cleanFilename,
} = require("./file-validation");
const fail = (status, message) => Object.assign(new Error(message), { status });
async function validateChatFile(file) {
  if (!file?.buffer?.length) throw fail(400, "Выберите непустой файл");
  if (file.buffer.length > MAX_FILE_SIZE)
    throw fail(413, "Максимальный размер файла — 10 МБ");
  const filename = cleanFilename(file.originalname),
    ext = path.extname(filename).toLowerCase();
  if (ext === ".docx") return { ...validateFile(file), content: file.buffer };
  if (ext === ".txt") {
    try {
      const value = new TextDecoder("utf-8", { fatal: true }).decode(
        file.buffer,
      );
      if (/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(value)) throw Error("binary");
    } catch {
      throw fail(400, "TXT должен содержать текст в кодировке UTF-8");
    }
    return {
      filename,
      contentType: "text/plain; charset=utf-8",
      size: file.buffer.length,
      content: file.buffer,
    };
  }
  const formats = {
    ".png": "png",
    ".jpg": "jpeg",
    ".jpeg": "jpeg",
    ".webp": "webp",
    ".gif": "gif",
  };
  if (!formats[ext])
    throw fail(
      400,
      "Разрешены изображения PNG, JPEG, WebP, GIF и документы DOCX, TXT",
    );
  const releaseImage = reserveHeavyJob();
  try {
    const image = sharp(file.buffer, {
      limitInputPixels: 25000000,
      failOn: "error",
    });
    if ((await image.metadata()).format !== formats[ext]) throw Error("format");
    const content = await image
      .rotate()
      .resize(2000, 2000, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: "white" })
      .jpeg({ quality: 88 })
      .toBuffer();
    if (content.length > MAX_FILE_SIZE) throw Error("size");
    return {
      filename: filename.slice(0, -ext.length) + ".jpg",
      contentType: "image/jpeg",
      size: content.length,
      content,
    };
  } catch {
    throw fail(400, "Некорректное изображение. Максимум 25 млн пикселей.");
  } finally {
    releaseImage();
  }
}
const messageSelect =
  "SELECT c.*,u.name AS author,COALESCE((SELECT json_agg(json_build_object('id',f.id,'filename',f.filename,'content_type',f.content_type,'size',f.size) ORDER BY f.id) FROM chat_attachments f WHERE f.message_id=c.id),'[]'::json) AS files FROM comments c LEFT JOIN users u ON u.id=c.author_id";
async function listMessages(db, taskId, { before = null, after = null } = {}) {
  const newest = after === null;
  const rows = (
    await db.query(
      messageSelect +
        " WHERE c.task_id=$1" +
        (before !== null
          ? " AND c.id<$2"
          : after !== null
            ? " AND c.id>$2"
            : "") +
        " ORDER BY c.id " +
        (newest ? "DESC" : "ASC") +
        " LIMIT 51",
      before !== null
        ? [taskId, before]
        : after !== null
          ? [taskId, after]
          : [taskId],
    )
  ).rows;
  const messages = rows.slice(0, 50);
  if (newest) messages.reverse();
  return { messages, has_more: rows.length > 50 };
}
function registerChatRoutes(app, { wrap, allow, id, date }) {
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: MAX_FILE_SIZE,
      files: 1,
      fields: 2,
      parts: 3,
      fieldSize: 21000,
    },
  }).single("file");
  const parse = parseUpload(upload, MAX_FILE_SIZE);
  const rate = rateLimit({
    windowMs: 60000,
    limit: 30,
    keyGenerator: (req) => String(req.user.id),
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Слишком много сообщений. Попробуйте через минуту." },
  });
  app.get(
    "/api/tasks/:id/chat",
    wrap(async (req, res) => {
      if (req.query.before !== undefined && req.query.after !== undefined)
        throw fail(400, "Выберите одно направление загрузки");
      res.json(
        await listMessages(req.taskDb, id(req.params.id), {
          before: req.query.before === undefined ? null : id(req.query.before),
          after:
            req.query.after === undefined
              ? null
              : req.query.after === "0"
                ? 0
                : id(req.query.after),
        }),
      );
    }),
  );
  app.post(
    "/api/tasks/:id/chat",
    allow("admin", "employee"),
    rate,
    parse,
    wrap(async (req, res) => {
      if (Object.keys(req.body).some((k) => !["body", "deadline"].includes(k)))
        throw fail(400, "Недопустимые поля сообщения");
      if (req.body.body !== undefined && typeof req.body.body !== "string")
        throw fail(400, "Некорректный текст сообщения");
      const body = (req.body.body || "").replace(/\r\n?/g, "\n").trim();
      if (body.length > 5000)
        throw fail(400, "Сообщение — не более 5000 символов");
      if (!body && !req.file)
        throw fail(400, "Напишите сообщение или прикрепите файл");
      const file = req.file ? await validateChatFile(req.file) : null;
      const deadline = date(req.body.deadline || null),
        db = req.taskDb;
      try {
        await db.query("BEGIN");
        const message = (
          await db.query(
            "INSERT INTO comments(task_id,author_id,body,deadline) VALUES($1,$2,$3,$4) RETURNING id",
            [id(req.params.id), req.user.id, body, deadline],
          )
        ).rows[0];
        if (file)
          await db.query(
            "INSERT INTO chat_attachments(message_id,filename,content_type,size,content) VALUES($1,$2,$3,$4,$5)",
            [
              message.id,
              file.filename,
              file.contentType,
              file.size,
              file.content,
            ],
          );
        await db.query("COMMIT");
        res.status(201).json(message);
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      }
    }),
  );
  app.get(
    "/api/tasks/:id/chat/files/:file/download",
    wrap(async (req, res) => {
      const file = (
        await req.taskDb.query(
          "SELECT f.filename,f.content_type,f.content FROM chat_attachments f JOIN comments c ON c.id=f.message_id WHERE f.id=$1 AND c.task_id=$2",
          [id(req.params.file), id(req.params.id)],
        )
      ).rows[0];
      if (!file) throw fail(404, "Файл не найден или недоступен");
      res.set("X-Content-Type-Options", "nosniff");
      if (req.query.preview === "1" && file.content_type === "image/jpeg")
        return res.type("jpeg").send(file.content);
      res
        .set("Content-Type", file.content_type)
        .attachment(file.filename)
        .send(file.content);
    }),
  );
}
module.exports = { registerChatRoutes, listMessages };
