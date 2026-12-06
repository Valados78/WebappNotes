const assert = require("node:assert/strict");
module.exports = async ({
  request,
  pool,
  sessions,
  fixtures,
  tag,
  taskData,
}) => {
  const admin = (await request("/auth/me")).data.user.id,
    employee = (await request("/auth/me", "GET", undefined, "employee")).data
      .user.id,
    viewer = (await request("/auth/me", "GET", undefined, "viewer")).data.user
      .id;
  async function create(extra = {}) {
    const r = await request("/tasks", "POST", { ...taskData, ...extra });
    assert.equal(r.status, 201);
    fixtures.tasks.push(r.data.id);
    return r.data.id;
  }
  const target = await create({
    is_private: true,
    member_ids: [admin, employee],
  });
  async function post({
    body = "Сообщение",
    bytes,
    name,
    deadline = "",
    role = "admin",
    task = target,
  } = {}) {
    const form = new FormData();
    form.append("body", body);
    form.append("deadline", deadline);
    if (bytes !== undefined) form.append("file", new Blob([bytes]), name);
    const r = await fetch("http://127.0.0.1:3199/api/tasks/" + task + "/chat", {
      method: "POST",
      headers: { Cookie: sessions[role], "X-Requested-With": "NoteLib" },
      body: form,
    });
    return { status: r.status, data: await r.json() };
  }
  const text = await post({
    body: "<script>alert(1)</script>\nРабочая договорённость",
    deadline: "2026-12-20",
  });
  assert.equal(text.status, 201);
  let messages = (await request("/tasks/" + target + "/chat")).data.messages;
  assert.equal(
    messages[0].body,
    "<script>alert(1)</script>\nРабочая договорённость",
  );
  assert.equal(messages[0].deadline, "2026-12-20");
  assert.deepEqual(messages[0].files, []);
  const txt = Buffer.from("Результат работы\r\nСогласовано.", "utf8");
  const sent = await post({
    body: "",
    bytes: txt,
    name: "Результат.txt",
    role: "employee",
  });
  assert.equal(sent.status, 201);
  messages = (
    await request("/tasks/" + target + "/chat", "GET", undefined, "employee")
  ).data.messages;
  const file = messages.find((m) => m.id === sent.data.id).files[0];
  assert.equal(file.filename, "Результат.txt");
  assert.equal(file.content, undefined);
  const url = "/tasks/" + target + "/chat/files/" + file.id + "/download";
  async function download(path, role = "employee") {
    return fetch("http://127.0.0.1:3199/api" + path, {
      headers: { Cookie: sessions[role] },
    });
  }
  const downloaded = await download(url);
  assert.equal(downloaded.status, 200);
  assert.match(downloaded.headers.get("content-disposition"), /attachment/);
  assert.match(downloaded.headers.get("content-type"), /text\/plain/);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), txt);
  for (const role of ["viewer", "sysadmin"]) {
    assert.equal(
      (await request("/tasks/" + target + "/chat", "GET", undefined, role))
        .status,
      404,
    );
    assert.equal((await post({ role })).status, 404);
    assert.equal((await download(url, role)).status, 404);
    assert.equal((await download(url + "?preview=1", role)).status, 404);
  }
  const png = await require("sharp")({
    create: { width: 4, height: 3, channels: 3, background: "red" },
  })
    .png()
    .toBuffer();
  const image = await post({ bytes: png, name: "картинка.PNG" });
  assert.equal(image.status, 201);
  const imageFile = (
    await request("/tasks/" + target + "/chat")
  ).data.messages.find((m) => m.id === image.data.id).files[0];
  assert.equal(imageFile.content_type, "image/jpeg");
  const preview = await download(
    "/tasks/" + target + "/chat/files/" + imageFile.id + "/download?preview=1",
  );
  assert.equal(preview.status, 200);
  assert.equal(
    (
      await require("sharp")(
        Buffer.from(await preview.arrayBuffer()),
      ).metadata()
    ).format,
    "jpeg",
  );
  for (const [format, extension] of [
    ["jpeg", "jpg"],
    ["webp", "webp"],
    ["gif", "gif"],
  ]) {
    const bytes = await require("sharp")(png).toFormat(format).toBuffer();
    assert.equal(
      (await post({ bytes, name: "image." + extension })).status,
      201,
    );
  }
  const { Document, Packer, Paragraph } = require("docx");
  const docx = await Packer.toBuffer(
    new Document({
      sections: [{ children: [new Paragraph("Отчёт по задаче")] }],
    }),
  );
  assert.equal((await post({ bytes: docx, name: "отчёт.docx" })).status, 201);
  for (const [name, bytes] of [
    ["bad.docx", Buffer.from("fake")],
    ["bad.png", txt],
    ["bad.txt", Buffer.from([0xff, 0xff])],
    ["binary.txt", Buffer.from([0, 1, 2])],
    ["empty.txt", Buffer.alloc(0)],
    ["code.svg", txt],
    ["script.exe", txt],
    ["large.txt", Buffer.alloc(10485761, 65)],
  ]) {
    assert.equal(
      (await post({ name, bytes })).status,
      name === "large.txt" ? 413 : 400,
      name,
    );
  }
  assert.equal(
    (await post({ name: "boundary.txt", bytes: Buffer.alloc(10485760, 65) }))
      .status,
    201,
  );
  assert.equal((await post({ body: "" })).status, 400);
  assert.equal((await post({ body: "x".repeat(5001) })).status, 400);
  assert.equal((await post({ deadline: "2026-02-31" })).status, 400);
  const publicTask = await create();
  assert.equal(
    (
      await download(
        "/tasks/" + publicTask + "/chat/files/" + file.id + "/download",
      )
    ).status,
    404,
    "file cannot be fetched through another task",
  );
  const pagination = await create();
  await pool.query(
    "INSERT INTO comments(task_id,author_id,body) SELECT $1,$2,'История '||n FROM generate_series(1,63) n",
    [pagination, admin],
  );
  const page = (await request("/tasks/" + pagination + "/chat")).data;
  assert.equal(page.messages.length, 50);
  assert.equal(page.has_more, true);
  assert.ok(
    page.messages.every((m, i) => !i || m.id > page.messages[i - 1].id),
  );
  const older = (
    await request(
      "/tasks/" + pagination + "/chat?before=" + page.messages[0].id,
    )
  ).data;
  assert.equal(older.messages.length, 13);
  assert.equal(older.has_more, false);
  const first = (await request("/tasks/" + pagination + "/chat?after=0")).data;
  assert.equal(first.messages.length, 50);
  assert.equal(first.has_more, true);
  const last = (
    await request(
      "/tasks/" + pagination + "/chat?after=" + first.messages.at(-1).id,
    )
  ).data;
  assert.equal(last.messages.length, 13);
  assert.equal(
    (await request("/tasks/" + pagination + "/chat?before=bad")).status,
    400,
  );
  assert.equal(
    (await request("/tasks/" + pagination + "/chat?before=1&after=2")).status,
    400,
  );
  assert.equal(
    (
      await request(
        "/comments/" + sent.data.id,
        "DELETE",
        undefined,
        "employee",
      )
    ).status,
    403,
  );
  assert.equal(
    (await pool.query("SELECT id FROM chat_attachments WHERE id=$1", [file.id]))
      .rowCount,
    1,
  );
  assert.equal((await download(url)).status, 200);
  assert.equal(
    (
      await request("/tasks/" + target, "PATCH", {
        ...taskData,
        is_private: true,
        member_ids: [admin, viewer],
      })
    ).status,
    200,
  );
  assert.equal(
    (await request("/tasks/" + target + "/chat", "GET", undefined, "employee"))
      .status,
    404,
    "membership revokes chat access",
  );
  assert.equal(
    (await request("/tasks/" + target + "/chat", "GET", undefined, "viewer"))
      .status,
    200,
  );
  assert.equal((await post({ role: "viewer" })).status, 403);
  assert.equal(
    (
      await download(
        "/tasks/" + target + "/chat/files/" + imageFile.id + "/download",
        "viewer",
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await request("/tasks/" + target, "PATCH", {
        ...taskData,
        status: "completed",
        is_private: true,
        member_ids: [admin],
      })
    ).status,
    200,
  );
  assert.equal((await post({ body: "Итоги завершённой задачи" })).status, 201);
  assert.equal((await request("/tasks/" + target, "DELETE")).status, 200);
  assert.equal(
    (
      await pool.query("SELECT id FROM chat_attachments WHERE id=$1", [
        imageFile.id,
      ])
    ).rowCount,
    0,
  );
};
