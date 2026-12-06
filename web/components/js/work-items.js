const { requireTask } = require("./task-access");
const fail = (status, message) => Object.assign(new Error(message), { status });
async function saveTask(
  pool,
  base,
  body,
  actor,
  taskId = null,
  connection = null,
) {
  const db = connection || (await pool.connect());
  try {
    await db.query("BEGIN");
    if (!connection) await db.query("SELECT pg_advisory_xact_lock(724199)");
    const old = taskId
      ? (await db.query("SELECT * FROM tasks WHERE id=$1 FOR UPDATE", [taskId]))
          .rows[0]
      : null;
    if (old) await requireTask(db, taskId, actor);
    if (taskId && !old) throw fail(404, "Задача не найдена");
    const kind = body.kind === undefined ? old?.kind || "task" : body.kind;
    if (!["task", "project"].includes(kind))
      throw fail(400, "Неизвестный тип записи");
    const projectId =
      body.project_id === undefined
        ? old?.project_id || null
        : body.project_id === "" || body.project_id === null
          ? null
          : Number(body.project_id);
    if (
      projectId !== null &&
      (!Number.isSafeInteger(projectId) || projectId < 1)
    )
      throw fail(400, "Некорректный проект");
    if (kind === "project" && projectId !== null)
      throw fail(400, "Проект не может быть вложен в другой проект");
    if (projectId !== null) {
      const p = await requireTask(db, projectId, actor);
      if (p.kind !== "project" || projectId === taskId)
        throw fail(400, "Выберите существующий проект");
    }
    if (
      old?.kind === "project" &&
      kind !== "project" &&
      (
        await db.query("SELECT id FROM tasks WHERE project_id=$1 LIMIT 1", [
          taskId,
        ])
      ).rowCount
    )
      throw fail(400, "Сначала перенесите задачи этого проекта");
    const isPrivate =
      body.is_private === undefined
        ? old?.is_private || false
        : body.is_private;
    if (typeof isPrivate !== "boolean")
      throw fail(400, "Укажите состояние закрытой задачи");
    if (old?.project_id && old.project_id !== projectId) {
      const previous = (
        await db.query("SELECT is_private FROM tasks WHERE id=$1", [
          old.project_id,
        ])
      ).rows[0];
      if (
        (previous?.is_private || old.is_private) &&
        (body.is_private !== true || !Array.isArray(body.member_ids))
      )
        throw fail(
          409,
          "При переносе закрытой задачи явно сохраните закрытый доступ и выберите участников для нового размещения",
        );
    }
    const memberIds = body.member_ids;
    if (memberIds !== undefined) {
      if (
        !Array.isArray(memberIds) ||
        memberIds.length > 200 ||
        memberIds.some((n) => !Number.isSafeInteger(n) || n < 1) ||
        new Set(memberIds).size !== memberIds.length
      )
        throw fail(400, "Некорректный список участников");
      if (memberIds.length) {
        const r = await db.query(
          "SELECT id FROM users WHERE id=ANY($1::int[]) AND (active=true OR id IN (SELECT user_id FROM task_members WHERE task_id=$2))",
          [memberIds, taskId],
        );
        if (r.rowCount !== memberIds.length)
          throw fail(400, "Участник не найден или отключён");
      }
    }
    let result;
    if (taskId)
      result = await db.query(
        "UPDATE tasks SET title=$1,description=$2,status=$3,priority=$4,deadline=$5,department_id=$6,assignee_id=$7,kind=$8,project_id=$9,is_private=$10,updated_at=now() WHERE id=$11 RETURNING id",
        [...Object.values(base), kind, projectId, isPrivate, taskId],
      );
    else
      result = await db.query(
        "INSERT INTO tasks(title,description,status,priority,deadline,department_id,assignee_id,kind,project_id,created_by,is_private) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id",
        [...Object.values(base), kind, projectId, actor, isPrivate],
      );
    const saved = result.rows[0];
    if (memberIds !== undefined) {
      await db.query("DELETE FROM task_members WHERE task_id=$1", [saved.id]);
      await db.query(
        "INSERT INTO task_members(task_id,user_id) SELECT $1,unnest($2::int[])",
        [saved.id, memberIds],
      );
    }
    if (!taskId) await requireTask(db, saved.id, actor);
    await db.query("COMMIT");
    return saved;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    if (!connection) db.release();
  }
}
module.exports = { saveTask };
