const report = require("./docx-report");
const registry = new Map([[report.id, report]]);
const fail = (status, message) => Object.assign(new Error(message), { status });
async function targetFor(db, id) {
  const t = (
    await db.query(
      "SELECT t.*,p.title AS project_title,d.name AS department,u.name AS assignee FROM tasks t LEFT JOIN tasks p ON p.id=t.project_id LEFT JOIN departments d ON d.id=t.department_id LEFT JOIN users u ON u.id=t.assignee_id WHERE t.id=$1",
      [id],
    )
  ).rows[0];
  if (!t) throw fail(404, "Задача или проект не найдены");
  return t;
}
async function pluginStates(db, target) {
  const assignments = (
    await db.query(
      "SELECT * FROM task_plugins WHERE task_id=$1 OR task_id=$2",
      [target.id, target.project_id],
    )
  ).rows;
  return [...registry.values()].map((plugin) => {
    const own = assignments.find(
      (a) => a.task_id === target.id && a.plugin_id === plugin.id,
    );
    const parent = assignments.find(
      (a) => a.task_id === target.project_id && a.plugin_id === plugin.id,
    );
    return {
      id: plugin.id,
      name: plugin.name,
      description: plugin.description,
      version: plugin.version,
      actions: plugin.actions.map(({ id, label }) => ({ id, label })),
      enabled: own ? own.enabled : !!parent?.enabled,
      override: own ? own.enabled : null,
      inherited: !own && !!parent?.enabled,
      project_id: target.project_id,
    };
  });
}
function registerPluginRoutes(app, { pool, wrap, allow, id }) {
  app.get("/api/plugins", allow("sysadmin"), (req, res) =>
    res.json({
      plugins: [...registry.values()].map(
        ({ id, name, description, version, actions }) => ({
          id,
          name,
          description,
          version,
          actions: actions.map(({ id, label }) => ({ id, label })),
        }),
      ),
    }),
  );
  app.get(
    "/api/tasks/:id/plugins",
    allow("admin", "employee"),
    wrap(async (req, res) => {
      const target = await targetFor(req.taskDb, id(req.params.id));
      const plugins = await pluginStates(req.taskDb, target);
      res.json({
        plugins: ["admin", "sysadmin"].includes(req.user.role)
          ? plugins
          : plugins.filter((p) => p.enabled),
      });
    }),
  );
  app.put(
    "/api/tasks/:id/plugins/:plugin",
    allow("admin"),
    wrap(async (req, res) => {
      if (!registry.has(req.params.plugin))
        throw fail(404, "Плагин отсутствует в каталоге");
      const target = await targetFor(req.taskDb, id(req.params.id));
      const { enabled } = req.body;
      if (enabled === null)
        await req.taskDb.query(
          "DELETE FROM task_plugins WHERE task_id=$1 AND plugin_id=$2",
          [target.id, req.params.plugin],
        );
      else {
        if (typeof enabled !== "boolean")
          throw fail(400, "Укажите состояние подключения плагина");
        await req.taskDb.query(
          "INSERT INTO task_plugins(task_id,plugin_id,enabled,installed_by) VALUES($1,$2,$3,$4) ON CONFLICT(task_id,plugin_id) DO UPDATE SET enabled=EXCLUDED.enabled,installed_by=EXCLUDED.installed_by,updated_at=now()",
          [target.id, req.params.plugin, enabled, req.user.id],
        );
      }
      res.json({ success: true });
    }),
  );
  app.post(
    "/api/tasks/:id/plugins/:plugin/actions/:action",
    allow("admin", "employee"),
    wrap(async (req, res) => {
      const plugin = registry.get(req.params.plugin);
      const action = plugin?.actions.find((a) => a.id === req.params.action);
      if (!plugin || !action) throw fail(404, "Возможность плагина не найдена");
      const db = req.taskDb;
      let result;
      try {
        await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const target = await targetFor(db, id(req.params.id));
        const current = (await pluginStates(db, target)).find(
          (p) => p.id === plugin.id,
        );
        if (!current?.enabled)
          throw fail(403, "Плагин не подключён к этой задаче или проекту");
        result = await plugin.run({
          db,
          target,
          action: action.id,
          userId: req.user.id,
        });
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      }
      res
        .set("Content-Type", result.contentType)
        .attachment(result.filename)
        .send(result.buffer);
    }),
  );
}
module.exports = { registerPluginRoutes, registry, pluginStates };
