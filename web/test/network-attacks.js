const assert = require("node:assert/strict");
module.exports = async ({
  request,
  pool,
  sessions,
  fixtures,
  tag,
  taskData,
  server,
}) => {
  const httpStatus = (path, headers) =>
    new Promise((resolve, reject) => {
      const req = require("node:http").get(
        { hostname: "127.0.0.1", port: 3199, path, headers },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        },
      );
      req.on("error", reject);
    });
  const base = "http://127.0.0.1:3199";
  const raw = async (
    path,
    { body, headers = {}, method = "POST", cookie = sessions.employee } = {},
  ) => {
    const r = await fetch(base + path, {
      method,
      headers: {
        "X-Requested-With": "NoteLib",
        "Content-Type": "application/json",
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
      },
      body,
    });
    return { status: r.status, text: await r.text(), headers: r.headers };
  };
  const wireStatus = (payload) =>
    new Promise((resolve, reject) => {
      const socket = require("node:net").connect(3199, "127.0.0.1", () =>
        socket.end(payload),
      );
      let data = "";
      socket.setTimeout(3000, () =>
        socket.destroy(new Error("HTTP parser timeout")),
      );
      socket.on("data", (chunk) => {
        data += chunk;
      });
      socket.on("error", (error) => {
        if (!/^HTTP\/1\.1 \d+/.test(data))
          reject(
            Object.assign(error, {
              message: "HTTP parser probe: " + error.message,
            }),
          );
      });
      socket.on("close", () =>
        resolve(Number(data.match(/^HTTP\/1\.1 (\d+)/)?.[1])),
      );
    });
  assert.equal(
    await wireStatus(
      "POST /api/auth/login HTTP/1.1\r\nHost: localhost:3199\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
    ),
    400,
  );
  assert.equal(
    await wireStatus(
      "GET / HTTP/1.1\r\nHost: localhost:3199\r\nX-Large: " +
        "a".repeat(17000) +
        "\r\n\r\n",
    ),
    431,
  );
  const chunkedStatus = await new Promise((resolve, reject) => {
    const req = require("node:http").request(
      {
        hostname: "127.0.0.1",
        port: 3199,
        path: "/api/account/avatar",
        method: "POST",
        headers: {
          Host: "localhost:3199",
          Cookie: sessions.employee,
          "X-Requested-With": "NoteLib",
          "Content-Type": "multipart/form-data; boundary=bounded",
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", (error) =>
      error.code === "ECONNRESET"
        ? resolve("connection-closed")
        : reject(error),
    );
    req.write(Buffer.alloc(4 * 1024 * 1024, 97));
    req.end("\r\n--bounded--\r\n");
  });
  assert.ok([413, "connection-closed"].includes(chunkedStatus));
  const health = await fetch(base + "/api/health");
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("x-powered-by"), null);
  assert.equal(health.headers.get("x-content-type-options"), "nosniff");
  assert.equal(health.headers.get("x-frame-options"), "SAMEORIGIN");
  const csp = health.headers.get("content-security-policy");
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.ok(csp.includes("object-src 'none'"));
  assert.ok(!csp.includes("script-src 'self' 'unsafe-inline'"));
  assert.equal(server.requestTimeout, 30000);
  assert.equal(server.headersTimeout, 10000);
  assert.equal(server.maxConnections, 100);
  for (const path of ["/api/notes", "/api/account", "/api/tasks"]) {
    assert.equal(
      (
        await raw(path, {
          method: "GET",
          headers: { Origin: "https://attacker.test" },
        })
      ).status,
      403,
    );
    assert.equal(
      await httpStatus(path, {
        Host: "rebind.attacker.test:3199",
        Cookie: sessions.employee,
      }),
      421,
    );
  }
  assert.equal(
    (
      await raw("/api/notes", {
        body: "{}",
        headers: { Origin: "https://127.0.0.1:3199" },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await raw("/api/notes", {
        body: "{}",
        headers: { "Sec-Fetch-Site": "cross-site" },
      })
    ).status,
    403,
  );
  const malformed = await raw("/api/notes", {
    body: '{"secret":"DO_NOT_ECHO_THIS",broken',
  });
  assert.equal(malformed.status, 400);
  assert.ok(!malformed.text.includes("DO_NOT_ECHO_THIS"));
  assert.ok(!malformed.text.includes("SyntaxError"));
  assert.equal(
    (
      await raw("/api/notes", {
        body: "{}",
        headers: { "Content-Type": "text/plain" },
      })
    ).status,
    415,
  );
  assert.equal(
    (
      await raw("/api/notes", {
        body: "{}",
        headers: { "Content-Encoding": "gzip" },
      })
    ).status,
    415,
  );
  assert.equal(
    (
      await raw("/api/notes", {
        body: JSON.stringify({ body: "x".repeat(70000) }),
      })
    ).status,
    413,
  );
  for (const body of [
    '{"__proto__":{"role":"sysadmin"}}',
    '{"body":{"constructor":{"prototype":{"role":"sysadmin"}}}}',
    "[]",
  ])
    assert.equal((await raw("/api/notes", { body })).status, 400);
  assert.equal(
    (
      await raw("/api/users", {
        method: "GET",
        headers: { "X-User-Role": "sysadmin" },
      })
    ).status,
    403,
  );
  assert.equal((await request("/tasks/1%20OR%201=1")).status, 400);
  assert.equal((await request("/tasks/999999999999999999999999")).status, 400);
  const injection = "x'); DROP TABLE users; -- <img src=x onerror=alert(1)>";
  const note = await request(
    "/notes",
    "POST",
    { title: injection, body: injection, department_id: null },
    "employee",
  );
  assert.equal(note.status, 201);
  fixtures.notes.push(note.data.id);
  const stored = (
    await request("/notes", "GET", undefined, "employee")
  ).data.notes.find((n) => n.id === note.data.id);
  assert.equal(stored.title, injection);
  assert.equal(stored.body, injection);
  assert.equal(
    (
      await request(
        "/notes/" + note.data.id,
        "PATCH",
        { "body=now()--": "x" },
        "employee",
      )
    ).status,
    400,
  );
  assert.ok((await pool.query("SELECT id FROM users LIMIT 1")).rowCount > 0);
  const email = tag + "-network@example.test",
    password = require("crypto").randomBytes(20).toString("base64url");
  const user = await request("/users", "POST", {
    name: "Сетевой тест",
    email,
    password,
    role: "employee",
    department_id: null,
  });
  assert.equal(user.status, 201);
  fixtures.users.push(user.data.id);
  const hash = require("crypto")
    .createHash("sha256")
    .update(email)
    .digest("hex");
  try {
    for (let i = 0; i < 5; i++)
      assert.equal(
        (
          await request(
            "/auth/login",
            "POST",
            { email, password: "incorrect" },
            "none",
          )
        ).status,
        401,
      );
    const blocked = await request(
      "/auth/login",
      "POST",
      { email, password },
      "none",
    );
    assert.equal(blocked.status, 429);
    assert.ok(blocked.data.error.includes("позже"));
    await pool.query(
      "UPDATE login_failures SET window_start=now()-interval '16 minutes',blocked_until=NULL WHERE email_hash=$1",
      [hash],
    );
    const login = await request(
      "/auth/login",
      "POST",
      { email, password },
      "none",
    );
    assert.equal(login.status, 200);
    sessions.network = login.cookie.split(";")[0];
    assert.equal(
      (
        await pool.query("SELECT 1 FROM login_failures WHERE email_hash=$1", [
          hash,
        ])
      ).rowCount,
      0,
    );
    const token = sessions.network.split("=")[1],
      digest = require("../components/js/security").digest;
    await pool.query(
      "UPDATE sessions SET last_seen_at=now()-interval '31 minutes' WHERE token_hash=$1",
      [digest(token)],
    );
    assert.equal(
      (await request("/auth/me", "GET", undefined, "network")).status,
      401,
    );
    const forged = await raw("/api/auth/me", {
      method: "GET",
      cookie:
        "notelib_session=" + require("crypto").randomBytes(32).toString("hex"),
    });
    assert.equal(forged.status, 401);
  } finally {
    await pool.query("DELETE FROM login_failures WHERE email_hash=$1", [hash]);
  }
  const hidden = await fetch(base + "/.env");
  assert.equal(hidden.status, 404);
  assert.ok(!(await hidden.text()).includes("DATABASE_URL="));
};
