const { inflateRawSync, crc32 } = require("node:zlib");
const XML_LIMIT = 2 * 1024 * 1024;
function docxXML(buffer) {
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--)
    if (
      buffer.readUInt32LE(i) === 0x06054b50 &&
      i + 22 + buffer.readUInt16LE(i + 20) === buffer.length
    ) {
      end = i;
      break;
    }
  if (end < 0 || buffer.readUInt16LE(end + 4) || buffer.readUInt16LE(end + 6))
    throw Error("zip directory");
  const count = buffer.readUInt16LE(end + 10),
    countDisk = buffer.readUInt16LE(end + 8),
    size = buffer.readUInt32LE(end + 12),
    start = buffer.readUInt32LE(end + 16);
  if (count !== countDisk || !count || count > 512 || start + size !== end)
    throw Error("zip bounds");
  const names = new Set(),
    files = {},
    ranges = [];
  let pos = start,
    total = 0;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > end || buffer.readUInt32LE(pos) !== 0x02014b50)
      throw Error("zip entry");
    const flags = buffer.readUInt16LE(pos + 8),
      method = buffer.readUInt16LE(pos + 10),
      crc = buffer.readUInt32LE(pos + 16),
      compressed = buffer.readUInt32LE(pos + 20),
      uncompressed = buffer.readUInt32LE(pos + 24),
      nameSize = buffer.readUInt16LE(pos + 28),
      extra = buffer.readUInt16LE(pos + 30),
      comment = buffer.readUInt16LE(pos + 32),
      local = buffer.readUInt32LE(pos + 42);
    if (
      pos + 46 + nameSize + extra + comment > end ||
      flags & 1 ||
      ![0, 8].includes(method) ||
      compressed === 0xffffffff ||
      uncompressed === 0xffffffff
    )
      throw Error("zip unsupported");
    const name = buffer
      .subarray(pos + 46, pos + 46 + nameSize)
      .toString("utf8");
    if (
      !name ||
      name.includes("\0") ||
      name.includes("\\") ||
      name.startsWith("/") ||
      name.split("/").includes("..") ||
      names.has(name)
    )
      throw Error("zip name");
    if (
      /(^|\/)vbaProject\.bin$/i.test(name) ||
      /^word\/(activeX|embeddings)\//i.test(name)
    )
      throw Error("active content");
    names.add(name);
    total += uncompressed;
    if (total > 64 * 1024 * 1024) throw Error("zip size");
    if (local + 30 > start || buffer.readUInt32LE(local) !== 0x04034b50)
      throw Error("zip local header");
    const localNameSize = buffer.readUInt16LE(local + 26),
      localExtra = buffer.readUInt16LE(local + 28),
      dataStart = local + 30 + localNameSize + localExtra,
      dataEnd = dataStart + compressed;
    if (
      dataEnd > start ||
      dataStart > start ||
      buffer.readUInt16LE(local + 8) !== method ||
      buffer.readUInt16LE(local + 6) !== flags ||
      buffer
        .subarray(local + 30, local + 30 + localNameSize)
        .toString("utf8") !== name
    )
      throw Error("zip mismatch");
    ranges.push([local, dataEnd]);
    if (["[Content_Types].xml", "word/document.xml"].includes(name)) {
      if (uncompressed > XML_LIMIT) throw Error("xml size");
      const packed = buffer.subarray(dataStart, dataEnd),
        data =
          method === 0
            ? packed
            : inflateRawSync(packed, { maxOutputLength: XML_LIMIT });
      if (
        data.length !== uncompressed ||
        data.length > XML_LIMIT ||
        crc32(data) !== crc
      )
        throw Error("xml integrity");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
      if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw Error("xml entities");
      files[name] = text;
    }
    pos += 46 + nameSize + extra + comment;
  }
  ranges.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; i++)
    if (ranges[i][0] < ranges[i - 1][1]) throw Error("zip overlap");
  if (
    pos !== end ||
    !files["[Content_Types].xml"] ||
    !files["word/document.xml"]
  )
    throw Error("docx structure");
  return files;
}
module.exports = { docxXML };
