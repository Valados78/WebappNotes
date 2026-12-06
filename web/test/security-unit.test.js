const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const {
  configuration,
  requestProtection,
  safeObject,
  boundedConcurrency,
} = require("../components/js/network-security");
const { validateFile } = require("../components/js/file-validation");
function response() {
  const res = new EventEmitter();
  res.headers = {};
  res.statusCode = 200;
  res.set = (k, v) => ((res.headers[k] = v), res);
  res.status = (n) => ((res.statusCode = n), res);
  res.json = (data) => ((res.data = data), res);
  return res;
}
function request(headers = {}, extra = {}) {
  return {
    ip: "127.0.0.1",
    path: "/api/tasks",
    method: "POST",
    secure: false,
    get: (key) => headers[key.toLowerCase()],
    ...extra,
  };
}
test("граница доверия: фиксированный адрес, полный Origin, Fetch Metadata и HTTPS", () => {
  const config = configuration({ PORT: "3199" }),
    guard = requestProtection(config);
  const valid = {
    host: "localhost:3199",
    "x-requested-with": "NoteLib",
    "content-type": "application/json",
    "content-length": "2",
    origin: "http://localhost:3199",
  };
  let passed = false;
  guard(request(valid), response(), () => (passed = true));
  assert.equal(passed, true);
  for (const [headers, status] of [
    [{ host: "rebind.attacker.test:3199" }, 421],
    [{ origin: "https://localhost:3199" }, 403],
    [{ origin: "http://localhost:3199.attacker.test" }, 403],
    [{ origin: "null" }, 403],
    [{ "sec-fetch-site": "cross-site" }, 403],
    [{ "x-requested-with": "" }, 403],
    [{ "content-type": "text/plain" }, 415],
    [{ "content-encoding": "gzip" }, 415],
    [{ "content-length": String(11 * 1024 * 1024) }, 413],
  ]) {
    const res = response();
    guard(request({ ...valid, ...headers }), res, () =>
      assert.fail("attack accepted"),
    );
    assert.equal(res.statusCode, status, JSON.stringify(headers));
  }
  assert.throws(() =>
    configuration({ NODE_ENV: "production", COOKIE_SECURE: "false" }),
  );
  assert.throws(() => configuration({ APP_ORIGIN: "https://good.test/path" }));
  const production = configuration({
    NODE_ENV: "production",
    APP_ORIGIN: "https://good.test",
    COOKIE_SECURE: "true",
    SEED_DEMO: "false",
  });
  const res = response();
  requestProtection(production)(
    request(
      { host: "good.test", "x-requested-with": "NoteLib" },
      { secure: false },
    ),
    res,
    () => assert.fail("HTTP in production"),
  );
  assert.equal(res.statusCode, 426);
});
test("структура JSON: блокировка подмены прототипа, массивов вместо объектов и глубоких вложений", () => {
  for (const body of [
    JSON.parse('{"__proto__":{"role":"sysadmin"}}'),
    JSON.parse('{"nested":{"constructor":{"prototype":{"admin":true}}}}'),
    [],
    { a: { b: { c: { d: { e: { f: { g: { h: { i: { j: 1 } } } } } } } } } },
  ]) {
    let error;
    safeObject({ body }, response(), (value) => (error = value));
    assert.equal(error?.status, 400);
  }
  assert.equal({}.admin, undefined);
  let result;
  safeObject(
    { body: { title: "Нормальная заметка", member_ids: [1, 2] } },
    response(),
    (error) => (result = error),
  );
  assert.equal(result, undefined);
});
test("конкурентная нагрузка ограничена, освобождение слота идемпотентно", () => {
  const guard = boundedConcurrency(2, 1),
    a = response(),
    b = response();
  let allowed = 0;
  guard(request({}, { user: { id: 1 } }), a, () => allowed++);
  const duplicate = response();
  guard(request({}, { user: { id: 1 } }), duplicate, () => assert.fail());
  assert.equal(duplicate.statusCode, 503);
  guard(request({}, { user: { id: 2 } }), b, () => allowed++);
  assert.equal(allowed, 2);
  const full = response();
  guard(request({}, { user: { id: 3 } }), full, () => assert.fail());
  assert.equal(full.statusCode, 503);
  a.emit("finish");
  a.emit("close");
  guard(request({}, { user: { id: 3 } }), response(), () => allowed++);
  assert.equal(allowed, 3);
});
test("DOCX: ограничение распаковки действует даже при ложном размере в ZIP", () => {
  const { zipSync, strToU8 } = require("fflate");
  const types =
    '<?xml version="1.0"?><Types>application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml</Types>';
  const xml =
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    "x".repeat(3 * 1024 * 1024) +
    "</w:document>";
  const archive = Buffer.from(
    zipSync(
      {
        "[Content_Types].xml": strToU8(types),
        "word/document.xml": strToU8(xml),
      },
      { level: 9 },
    ),
  );
  for (let i = 0; i < archive.length - 46; i++)
    if (archive.readUInt32LE(i) === 0x02014b50) {
      const n = archive.readUInt16LE(i + 28);
      if (
        archive.subarray(i + 46, i + 46 + n).toString() === "word/document.xml"
      )
        archive.writeUInt32LE(64, i + 24);
    }
  assert.throws(
    () => validateFile({ originalname: "bomb.docx", buffer: archive }),
    { status: 400 },
  );
  const macro = Buffer.from(
    zipSync({
      "[Content_Types].xml": strToU8(types),
      "word/document.xml": strToU8(
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>',
      ),
      "word/vbaProject.bin": new Uint8Array([1, 2, 3]),
    }),
  );
  assert.throws(
    () => validateFile({ originalname: "macro.docx", buffer: macro }),
    { status: 400 },
  );
});

test("лимит обработки изображений удерживается до завершения работы", () => {
  const { reserveHeavyJob } = require("../components/js/network-security");
  const a = reserveHeavyJob(),
    b = reserveHeavyJob();
  assert.throws(() => reserveHeavyJob(), { status: 503 });
  a();
  a();
  const c = reserveHeavyJob();
  assert.throws(() => reserveHeavyJob(), { status: 503 });
  b();
  c();
  const available = reserveHeavyJob();
  available();
});
