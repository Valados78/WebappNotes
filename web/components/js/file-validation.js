const path = require("node:path");
const { crc32 } = require("node:zlib");
const { docxXML } = require("./docx-validation");
const CFB = require("cfb");
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const MIME = {
  ".doc": "application/msword",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pdf": "application/pdf",
  ".png": "image/png",
};
const fail = (message) => Object.assign(new Error(message), { status: 400 });
function cleanFilename(raw) {
  let name = raw;
  if ([...name].every((c) => c.charCodeAt(0) <= 255))
    try {
      name = new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.from(name, "latin1"),
      );
    } catch {}
  name = path.posix
    .basename(name.replace(/\\/g, "/"))
    .replace(/[\x00-\x1F\x7F\u202A-\u202E\u2066-\u2069]/g, "")
    .trim();
  if (!name || name.length > 200)
    throw fail("Имя файла должно содержать от 1 до 200 символов");
  return name;
}
function validPNG(b) {
  if (
    b.length < 57 ||
    !b.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
  )
    return false;
  let pos = 8,
    header = false,
    data = false,
    end = false;
  while (pos + 12 <= b.length) {
    const size = b.readUInt32BE(pos),
      stop = pos + 12 + size;
    if (stop > b.length) return false;
    const type = b.toString("ascii", pos + 4, pos + 8);
    if (
      !/^[A-Za-z]{4}$/.test(type) ||
      crc32(b.subarray(pos + 4, pos + 8 + size)) !==
        b.readUInt32BE(pos + 8 + size)
    )
      return false;
    if (!header) {
      if (
        type !== "IHDR" ||
        size !== 13 ||
        !b.readUInt32BE(pos + 8) ||
        !b.readUInt32BE(pos + 12) ||
        b.readUInt32BE(pos + 8) * b.readUInt32BE(pos + 12) > 25000000
      )
        return false;
      header = true;
    } else if (type === "IHDR") return false;
    if (type === "IDAT") data = true;
    if (type === "IEND") {
      if (size !== 0 || stop !== b.length) return false;
      end = true;
    }
    pos = stop;
  }
  return header && data && end && pos === b.length;
}
function validDOCX(b) {
  if (!b.subarray(0, 4).equals(Buffer.from("504b0304", "hex"))) return false;
  const files = docxXML(b);
  const types = files["[Content_Types].xml"],
    doc = files["word/document.xml"];
  return (
    types.includes(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
    ) &&
    /\b(?:\w+:)?document\b/.test(doc) &&
    doc.includes("http://schemas.openxmlformats.org/wordprocessingml/2006/main")
  );
}
function validDOC(b) {
  if (!b.subarray(0, 8).equals(Buffer.from("d0cf11e0a1b11ae1", "hex")))
    return false;
  const file = CFB.read(b, { type: "buffer" }),
    word = CFB.find(file, "WordDocument");
  return (
    !!word &&
    word.content?.length >= 32 &&
    word.content.readUInt16LE(0) === 0xa5ec
  );
}
function validateFile(file) {
  if (!file?.buffer?.length) throw fail("Выберите непустой файл");
  if (file.buffer.length > MAX_FILE_SIZE)
    throw Object.assign(new Error("Максимальный размер файла — 10 МБ"), {
      status: 413,
    });
  const filename = cleanFilename(file.originalname),
    extension = path.extname(filename).toLowerCase();
  if (!MIME[extension]) throw fail("Разрешены только DOC, DOCX, PDF и PNG");
  let valid = false;
  const b = file.buffer;
  try {
    if (extension === ".png") valid = validPNG(b);
    if (extension === ".docx") valid = validDOCX(b);
    if (extension === ".doc") valid = validDOC(b);
    if (extension === ".pdf")
      valid =
        /^%PDF-(1\.[0-9]|2\.0)/.test(b.subarray(0, 12).toString("ascii")) &&
        /%%EOF\s*$/.test(b.subarray(-1024).toString("ascii"));
  } catch {
    valid = false;
  }
  if (!valid)
    throw fail(
      "Содержимое файла не соответствует формату " +
        extension.toUpperCase() +
        ", либо файл повреждён",
    );
  return { filename, contentType: MIME[extension], size: b.length };
}
module.exports = { validateFile, MAX_FILE_SIZE, MIME, cleanFilename };
