const assert = require("node:assert/strict");
module.exports = async function ({
  request,
  pool,
  sessions,
  fixtures,
  tag,
  taskData,
  fixturePassword,
}) {
  const users = {};
  for (const role of ["admin", "employee", "viewer", "sysadmin"])
    users[role] = (
      await request("/auth/me", "GET", undefined, role)
    ).data.user.id;
  const outsider = await request("/users", "POST", {
    name: tag + " SECRET PERSON",
    email: tag + "-outsider@example.test",
    role: "admin",
    department_id: null,
    password: fixturePassword,
  });
  assert.equal(outsider.status, 201);
  fixtures.users.push(outsider.data.id);
  const login = await request(
    "/auth/login",
    "POST",
    { email: tag + "-outsider@example.test", password: fixturePassword },
    "none",
  );
  assert.equal(login.status, 200);
  sessions.outsider = login.cookie.split(";")[0];
  async function create(extra) {
    const r = await request("/tasks", "POST", { ...taskData, ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    fixtures.tasks.push(r.data.id);
    return r.data.id;
  }
  const members = [users.admin, users.employee];
  const project = await create({
    title: tag + " SECRET PROJECT",
    kind: "project",
    is_private: true,
    member_ids: members,
  });
  const child = await create({
    title: tag + " SECRET CHILD",
    project_id: project,
    member_ids: [users.sysadmin, outsider.data.id],
    assignee_id: outsider.data.id,
  });

  const comment = await request(
    "/tasks/" + child + "/comments",
    "POST",
    { body: tag + " SECRET COMMENT", deadline: null },
    "employee",
  );
  assert.equal(comment.status, 201);
  const png = await require("sharp")({
    create: { width: 2, height: 2, channels: 3, background: "white" },
  })
    .png()
    .toBuffer();
  const form = new FormData();
  form.append("file", new Blob([png], { type: "image/png" }), "secret.png");
  form.append("description", tag + " SECRET FILE");
  const upload = await fetch(
    "http://127.0.0.1:3199/api/tasks/" + child + "/attachments",
    {
      method: "POST",
      headers: { Cookie: sessions.employee, "X-Requested-With": "NoteLib" },
      body: form,
    },
  );
  assert.equal(upload.status, 201);
  const file = (await upload.json()).id;
  assert.equal(
    (
      await request("/tasks/" + project + "/plugins/docx-report", "PUT", {
        enabled: true,
      })
    ).status,
    200,
  );
  const root = "/tasks/" + child;
  for (const role of ["viewer", "sysadmin", "outsider"]) {
    const list = await request("/tasks", "GET", undefined, role);
    assert.equal(list.status, 200);
    assert.ok(!JSON.stringify(list.data).includes("SECRET"));
    for (const [url, method, body] of [
      [root, "GET"],
      [root, "PATCH", taskData],
      [root, "DELETE"],
      [root + "/comments", "POST", { body: "intrusion", deadline: null }],
      [
        "/comments/" + comment.data.id,
        "PATCH",
        { body: "intrusion", deadline: null },
      ],
      ["/comments/" + comment.data.id, "DELETE"],
      [root + "/attachments", "GET"],
      [root + "/attachments", "POST"],
      [root + "/attachments/" + file + "/download", "GET"],
      [root + "/attachments/" + file + "/download?preview=1", "GET"],
      [root + "/attachments/" + file, "DELETE"],
      [root + "/plugins", "GET"],
      [root + "/plugins/docx-report", "PUT", { enabled: true }],
      [root + "/plugins/docx-report/actions/export", "POST", {}],
      ["/TASKS/" + child, "GET"],
    ]) {
      const denied = await request(url, method, body, role);
      assert.equal(denied.status, 404, role + " " + method + " " + url);
      assert.ok(!JSON.stringify(denied.data).includes("SECRET"));
    }
    const forbidden = await request(
      "/tasks",
      "POST",
      { ...taskData, project_id: project },
      role,
    );
    assert.equal(forbidden.status, role === "viewer" ? 403 : 404);
  }
  assert.equal((await request(root, "GET", undefined, "employee")).status, 200);
  assert.equal(
    (await request(root, "DELETE", undefined, "employee")).status,
    403,
  );
  assert.equal(
    (await request(root, "PATCH", { is_private: false }, "employee")).status,
    403,
  );
  assert.equal(
    (await request("/tasks", "POST", { ...taskData, is_private: "true" }))
      .status,
    400,
  );
  const lone = await create({
    title: tag + " SECRET LONE",
    is_private: true,
    member_ids: [users.admin],
    assignee_id: users.employee,
  });
  assert.equal(
    (await request("/tasks/" + lone, "GET", undefined, "employee")).status,
    404,
    "assignee is not an implicit access grant",
  );
  const orphan = await request("/tasks", "POST", {
    ...taskData,
    is_private: true,
    member_ids: [],
  });
  assert.equal(
    orphan.status,
    404,
    "closed records must have an authorised creator at creation",
  );
  assert.equal((await request("/tasks/" + project, "DELETE")).status, 409);
  assert.equal(
    (
      await request(root, "PATCH", {
        ...taskData,
        project_id: null,
        is_private: false,
      })
    ).status,
    409,
    "moving out must not publish the child",
  );
  const open = await create({
    title: tag + " public project",
    kind: "project",
    member_ids: [users.admin],
  });
  const secret = await create({
    title: tag + " SECRET REPORT TITLE",
    project_id: open,
    is_private: true,
    member_ids: [outsider.data.id],
    assignee_id: outsider.data.id,
  });
  assert.equal(
    (
      await request("/tasks/" + open + "/plugins/docx-report", "PUT", {
        enabled: true,
      })
    ).status,
    200,
  );
  const response = await fetch(
    "http://127.0.0.1:3199/api/tasks/" +
      open +
      "/plugins/docx-report/actions/export",
    {
      method: "POST",
      headers: { Cookie: sessions.employee, "X-Requested-With": "NoteLib" },
    },
  );
  assert.equal(response.status, 200);
  const { unzipSync, strFromU8 } = require("fflate");
  const xml = strFromU8(
    unzipSync(new Uint8Array(await response.arrayBuffer()))[
      "word/document.xml"
    ],
  );
  assert.ok(!xml.includes("SECRET REPORT TITLE"));
  assert.ok(!xml.includes("SECRET PERSON"));
  assert.equal(
    (await request("/tasks/" + secret, "GET", undefined, "outsider")).status,
    404,
    "task members do not override the project membership",
  );
  assert.equal(
    (await request("/tasks/" + open, "DELETE")).status,
    409,
    "deleting a parent cannot silently change access",
  );
  for (const role of ["sysadmin", "outsider"]) {
    const promote = await request(
      "/tasks/" + open,
      "PATCH",
      {
        ...taskData,
        kind: "project",
        member_ids: [users.admin, users.sysadmin, outsider.data.id],
      },
      role,
    );
    assert.equal(
      promote.status,
      404,
      "an outsider cannot self-enrol through the open parent",
    );
    assert.equal(
      (await request("/tasks/" + secret, "GET", undefined, role)).status,
      404,
    );
  }
  const list = (await request("/tasks", "GET", undefined, "employee")).data
    .tasks;
  assert.ok(!list.some((t) => t.id === secret || t.id === lone));
  let edited = await request("/tasks/" + project, "PATCH", {
    ...taskData,
    kind: "project",
    is_private: true,
    member_ids: [users.admin, users.viewer],
  });
  assert.equal(edited.status, 200);
  assert.equal((await request(root, "GET", undefined, "employee")).status, 404);
  assert.equal(
    (
      await request(
        "/comments/" + comment.data.id,
        "PATCH",
        { body: "old author", deadline: null },
        "employee",
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await request(
        root + "/attachments/" + file + "/download",
        "GET",
        undefined,
        "employee",
      )
    ).status,
    404,
  );
  assert.equal((await request(root, "GET", undefined, "viewer")).status, 200);
  assert.equal(
    (
      await request(
        root + "/comments",
        "POST",
        { body: "no", deadline: null },
        "viewer",
      )
    ).status,
    403,
  );
  const allowedDownload = await fetch(
    "http://127.0.0.1:3199/api" + root + "/attachments/" + file + "/download",
    { headers: { Cookie: sessions.viewer } },
  );
  assert.equal(allowedDownload.status, 200);
  assert.deepEqual(Buffer.from(await allowedDownload.arrayBuffer()), png);
  await request("/tasks/" + project, "PATCH", {
    ...taskData,
    kind: "project",
    is_private: true,
    member_ids: members,
  });
  const plugin = require("../components/js/plugins").registry.get(
    "docx-report",
  );
  const original = plugin.run;
  let signalStart, continueRun;
  const started = new Promise((resolve) => (signalStart = resolve)),
    paused = new Promise((resolve) => (continueRun = resolve));
  plugin.run = async (args) => {
    signalStart();
    await paused;
    return original(args);
  };
  let exportRequest, revoke;
  try {
    exportRequest = fetch(
      "http://127.0.0.1:3199/api" +
        root +
        "/plugins/docx-report/actions/export",
      {
        method: "POST",
        headers: { Cookie: sessions.employee, "X-Requested-With": "NoteLib" },
      },
    );
    await started;
    revoke = request("/tasks/" + project, "PATCH", {
      ...taskData,
      kind: "project",
      is_private: true,
      member_ids: [users.admin],
    });
    let waiting = false;
    for (let i = 0; i < 100 && !waiting; i++) {
      waiting =
        (
          await pool.query(
            "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=724199 AND NOT granted",
          )
        ).rowCount > 0;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(
      waiting,
      true,
      "membership changes wait for the authorised export",
    );
  } finally {
    continueRun();
    plugin.run = original;
  }
  assert.equal((await exportRequest).status, 200);
  assert.equal((await revoke).status, 200);
  assert.equal((await request(root, "GET", undefined, "employee")).status, 404);
  assert.equal(
    (
      await request(
        root + "/plugins/docx-report/actions/export",
        "POST",
        {},
        "employee",
      )
    ).status,
    404,
  );
  edited = await request("/tasks/" + lone, "PATCH", {
    ...taskData,
    is_private: true,
    member_ids: [],
  });
  assert.equal(edited.status, 200);
  assert.equal((await request("/tasks/" + lone)).status, 404);
  assert.equal(
    (await request("/tasks/" + lone, "GET", undefined, "sysadmin")).status,
    404,
  );
  await Promise.all(
    Array.from({ length: 15 }, () =>
      request("/tasks", "GET", undefined, "employee"),
    ),
  ).then((results) => results.forEach((r) => assert.equal(r.status, 200)));
};
