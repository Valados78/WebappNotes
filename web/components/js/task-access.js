const visibleTask = (alias = "t", user = "$1") =>
  "(" +
  "(NOT " +
  alias +
  ".is_private OR EXISTS (SELECT 1 FROM task_members acl WHERE acl.task_id=COALESCE(" +
  alias +
  ".project_id," +
  alias +
  ".id) AND acl.user_id=" +
  user +
  "))" +
  " AND NOT EXISTS (SELECT 1 FROM tasks parent_acl WHERE parent_acl.id=" +
  alias +
  ".project_id AND parent_acl.is_private AND NOT EXISTS (SELECT 1 FROM task_members pm WHERE pm.task_id=parent_acl.id AND pm.user_id=" +
  user +
  ")))";
async function requireTask(db, taskId, userId) {
  const row = (
    await db.query(
      "SELECT t.* FROM tasks t WHERE t.id=$1 AND " + visibleTask("t", "$2"),
      [taskId, userId],
    )
  ).rows[0];
  if (!row)
    throw Object.assign(new Error("Задача не найдена или недоступна"), {
      status: 404,
    });
  return row;
}
function taskAccessMiddleware(pool, wrap, id) {
  return wrap(async (req, res, next) => {
    const taskRoute = /^\/tasks(?:\/([^/]+))?(?:\/|$)/i.exec(req.path);
    const commentRoute = /^\/comments\/([^/]+)(?:\/|$)/i.exec(req.path);
    if (!taskRoute && !commentRoute) return next();
    const db = await pool.connect();
    const exclusive =
      !!taskRoute &&
      ((!taskRoute[1] && req.method === "POST") ||
        (taskRoute[1] &&
          /^\/tasks\/[^/]+\/?$/i.test(req.path) &&
          ["PATCH", "DELETE"].includes(req.method)));
    const lock = exclusive ? "pg_advisory_lock" : "pg_advisory_lock_shared";
    const unlock = exclusive
      ? "pg_advisory_unlock"
      : "pg_advisory_unlock_shared";
    let released = false;
    async function release() {
      if (released) return;
      released = true;
      try {
        await db.query("ROLLBACK");
        await db.query("SELECT " + unlock + "(724199)");
        db.release();
      } catch (error) {
        db.release(error);
      }
    }
    try {
      await db.query("SELECT " + lock + "(724199)");
      if (res.destroyed) return await release();
      req.taskDb = {
        query(...args) {
          if (released)
            return Promise.reject(new Error("Task request has ended"));
          return db.query(...args);
        },
      };
      res.once("finish", release);
      res.once("close", release);
      let taskId = taskRoute?.[1] ? id(taskRoute[1]) : null;
      if (commentRoute) {
        const comment = (
          await db.query("SELECT task_id FROM comments WHERE id=$1", [
            id(commentRoute[1]),
          ])
        ).rows[0];
        if (!comment)
          throw Object.assign(
            new Error("Комментарий не найден или недоступен"),
            { status: 404 },
          );
        taskId = comment.task_id;
      }
      if (taskId) req.accessTask = await requireTask(db, taskId, req.user.id);
      if (exclusive && req.accessTask?.kind === "project") {
        const protectedProject = await db.query(
          "SELECT 1 FROM tasks child WHERE child.project_id=$1 AND child.is_private AND NOT EXISTS (SELECT 1 FROM task_members pm WHERE pm.task_id=$1 AND pm.user_id=$2) LIMIT 1",
          [taskId, req.user.id],
        );
        if (protectedProject.rowCount)
          throw Object.assign(new Error("Задача не найдена или недоступна"), {
            status: 404,
          });
      }
      next();
    } catch (error) {
      await release();
      throw error;
    }
  });
}
module.exports = { visibleTask, requireTask, taskAccessMiddleware };
