const assert = require("node:assert/strict");
module.exports = async ({
  request,
  pool,
  fixtures,
  taskData,
  sessions,
  tag,
}) => {
  const member = (await request("/auth/me", "GET", undefined, "employee")).data
    .user.id;
  const owner = (await request("/auth/me", "GET", undefined, "admin")).data.user
    .id;
  const viewer = (await request("/auth/me", "GET", undefined, "viewer")).data
    .user.id;
  const project = await request("/tasks", "POST", {
    ...taskData,
    title: tag + " private project",
    kind: "project",
    is_private: true,
    member_ids: [owner, member, viewer],
  });
  assert.equal(project.status, 201);
  fixtures.tasks.push(project.data.id);
  const child = await request("/tasks", "POST", {
    ...taskData,
    title: tag + " child",
    project_id: project.data.id,
    is_private: false,
  });
  assert.equal(child.status, 201);
  fixtures.tasks.push(child.data.id);
  for (const role of ["employee", "viewer"]) {
    assert.equal(
      (await request("/tasks/" + child.data.id, "GET", undefined, role)).status,
      200,
    );
    assert.ok(
      (await request("/tasks", "GET", undefined, role)).data.tasks.some(
        (t) => t.id === project.data.id,
      ),
    );
  }
  assert.equal(
    (await request("/tasks/" + child.data.id, "GET", undefined, "sysadmin"))
      .status,
    404,
  );
  assert.equal(
    (await request("/tasks", "GET", undefined, "sysadmin")).data.tasks.some(
      (t) => t.id === child.data.id,
    ),
    false,
  );
  const outsider = await request("/users", "POST", {
    name: "Администратор без допуска",
    email: tag + "-outside@example.test",
    role: "admin",
    department_id: null,
  });
  assert.equal(outsider.status, 201);
  fixtures.users.push(outsider.data.id);
  const login = await request(
    "/auth/login",
    "POST",
    {
      email: tag + "-outside@example.test",
      password: outsider.data.temporary_password,
    },
    "none",
  );
  sessions.outsider = login.cookie.split(";")[0];
  await pool.query("UPDATE users SET must_change_password=false WHERE id=$1", [
    outsider.data.id,
  ]);
  assert.equal(
    (await request("/tasks/" + project.data.id, "GET", undefined, "outsider"))
      .status,
    404,
  );
  assert.equal(
    (await request("/tasks/" + child.data.id, "DELETE", undefined, "outsider"))
      .status,
    404,
  );
  assert.equal(
    (
      await request(
        "/tasks/" + child.data.id + "/comments",
        "POST",
        { body: "forged", deadline: null },
        "outsider",
      )
    ).status,
    404,
  );
  const comment = await request(
    "/tasks/" + child.data.id + "/comments",
    "POST",
    { body: "Допущенный участник", deadline: null },
    "employee",
  );
  assert.equal(comment.status, 201);
  const unchanged = (await request("/tasks/" + project.data.id)).data.task;
  assert.equal(
    (
      await request("/tasks/" + project.data.id, "PATCH", {
        ...unchanged,
        member_ids: [owner, viewer],
      })
    ).status,
    200,
  );
  assert.equal(
    (await request("/tasks/" + child.data.id, "GET", undefined, "employee"))
      .status,
    404,
  );
  assert.equal(
    (
      await request(
        "/comments/" + comment.data.id,
        "DELETE",
        undefined,
        "employee",
      )
    ).status,
    404,
  );
  const inherited = await request("/tasks", "POST", {
    ...taskData,
    title: tag + " privately marked child",
    project_id: project.data.id,
    is_private: true,
  });
  assert.equal(inherited.status, 201);
  fixtures.tasks.push(inherited.data.id);
  assert.equal(
    (await request("/tasks/" + project.data.id, "DELETE")).status,
    409,
  );
  assert.equal(
    (
      await request("/tasks/" + child.data.id, "PATCH", {
        ...taskData,
        project_id: null,
      })
    ).status,
    409,
  );
  const openProject = await request("/tasks", "POST", {
    ...taskData,
    title: tag + " open project",
    kind: "project",
    member_ids: [owner],
  });
  assert.equal(openProject.status, 201);
  fixtures.tasks.push(openProject.data.id);
  const secretChild = await request("/tasks", "POST", {
    ...taskData,
    title: tag + " secret child",
    project_id: openProject.data.id,
    is_private: true,
  });
  assert.equal(secretChild.status, 201);
  fixtures.tasks.push(secretChild.data.id);
  const openData = (await request("/tasks/" + openProject.data.id)).data.task;
  assert.equal(
    (
      await request(
        "/tasks/" + openProject.data.id,
        "PATCH",
        { ...openData, member_ids: [owner, outsider.data.id] },
        "outsider",
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await request(
        "/tasks/" + secretChild.data.id,
        "GET",
        undefined,
        "outsider",
      )
    ).status,
    404,
  );
};
