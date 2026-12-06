"use strict";
const $ = (s, root = document) => root.querySelector(s);
const state = {
  user: null,
  people: [],
  departments: [],
  tasks: [],
  notes: [],
  noteGroups: [],
  noteGroupFilter: "all",
  noteSort: "updated",
  users: [],
  view: "tasks",
  tab: "users",
  query: "",
  status: "all",
  department: "all",
  mine: true,
  overdue: false,
  selected: null,
  detailVersion: 0,
};
const roleNames = {
  sysadmin: "Системный администратор",
  admin: "Администратор",
  employee: "Сотрудник",
  viewer: "Наблюдатель",
};
const statusNames = {
  planned: "Запланирована",
  in_progress: "В работе",
  completed: "Завершена",
};
const priorityNames = { high: "Высокий", medium: "Обычный", low: "Низкий" };
const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const day = (value) => (value ? String(value).slice(0, 10) : "");
const localDay = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const date = (value) =>
  value
    ? new Intl.DateTimeFormat("ru", {
        day: "numeric",
        month: "short",
        year: "numeric",
      }).format(new Date(day(value) + "T12:00:00"))
    : "Без срока";
const moment = (value) =>
  new Intl.DateTimeFormat("ru", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
const isLate = (t) =>
  t.deadline && day(t.deadline) < localDay() && t.status !== "completed";
const canWrite = () => state.user.role !== "viewer";
const isAdmin = () => ["admin", "sysadmin"].includes(state.user.role);
const isSystem = () => state.user.role === "sysadmin";
let toastTimer;
function toast(message, error = false) {
  const box = $("#toast");
  box.textContent = message;
  box.classList.toggle("error", error);
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (box.hidden = true), 4500);
}
async function api(url, options = {}) {
  const response = await fetch("/api" + url, {
    credentials: "same-origin",
    ...options,
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "NoteLib",
      ...options.headers,
    },
  });
  const data = await response
    .json()
    .catch(() => ({ error: "Не удалось прочитать ответ сервера" }));
  if (!response.ok) {
    if (response.status === 401 && state.user) {
      showLogin();
      toast("Сессия завершилась. Войдите снова.", true);
    }
    if (data.code === "PASSWORD_CHANGE_REQUIRED" && state.user) {
      state.user.must_change_password = true;
      state.view = "account";
      state.selected = null;
      history.replaceState(null, "", "/?view=account");
      render();
    }
    throw Object.assign(
      new Error(data.error || "Не удалось выполнить действие"),
      { status: response.status },
    );
  }
  return data;
}
const send = (url, method, body) =>
  api(url, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
function showLogin() {
  document.body.style.overflow = "";
  $(".workspace-body").inert = false;
  state.chat = null;
  document.title = "NoteLib — рабочее пространство";
  Object.assign(state, {
    query: "",
    status: "all",
    department: "all",
    mine: true,
    overdue: false,
    noteGroupFilter: "all",
    noteSort: "updated",
  });
  $("#note-group-picker").close();
  state.notes = [];
  state.noteGroups = [];
  state.tasks = [];
  state.people = [];
  state.users = [];
  state.departments = [];
  state.user = null;
  state.selected = null;
  state.detailVersion++;
  $("#workspace").hidden = true;
  $("#detail-panel").hidden = true;
  $("#editor").close();
  $("#login-view").hidden = true;
  $("#welcome-view").hidden = false;
  $("#login-form").reset();
  $("#initial-loading").hidden = true;
}
function openLogin(demo = false) {
  $("#welcome-view").hidden = true;
  $("#login-view").hidden = false;
  $("#demo-accounts").hidden = !demo;
  $("#login-error").textContent = $("#welcome-error").textContent;
  $("#login-form [name=email]").focus();
}
$("#open-login").addEventListener("click", () => openLogin());
$("#demo-entry").addEventListener("click", () => openLogin(true));
$("#back-to-welcome").addEventListener("click", () => {
  showLogin();
  $("#login-error").textContent = "";
  $("#open-login").focus();
});
async function loadData() {
  const [base, tasks, notes] = await Promise.all([
    api("/bootstrap"),
    api("/tasks"),
    api("/notes"),
  ]);
  Object.assign(state, base, {
    tasks: tasks.tasks,
    notes: notes.notes,
    noteGroups: notes.groups || [],
  });
  if (isSystem()) {
    const [people, catalog] = await Promise.all([
      api("/users"),
      api("/plugins"),
    ]);
    state.users = people.users;
    state.catalog = catalog.plugins;
  } else {
    state.users = [];
    state.catalog = [];
  }
}
async function enter() {
  setSidebar(true);
  if (!state.user.must_change_password) await loadData();
  else {
    state.view = "account";
    state.selected = null;
    history.replaceState(null, "", "/?view=account");
  }
  $("#welcome-view").hidden = true;
  $("#login-view").hidden = true;
  $("#workspace").hidden = false;
  $("#initial-loading").hidden = true;
  setSidebar(sidebarOpen);
  updateAccountIdentity();
  $("#today").textContent = new Intl.DateTimeFormat("ru", {
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date());
  readTaskLocation();
  await render();
}
function readTaskLocation() {
  const params = new URLSearchParams(location.search);
  const task = Number(params.get("task"));
  state.selected = Number.isSafeInteger(task) && task > 0 ? task : null;
  if (state.selected) state.view = "tasks";
}
function returnToTasks() {
  state.selected = null;
  state.detailVersion++;
  state.view = "tasks";
  state.mine = true;
  history.pushState(null, "", "/?view=tasks");
  render();
  $("#main").focus();
}
window.addEventListener("popstate", () => {
  if (!state.user) return;
  const view = new URLSearchParams(location.search).get("view");
  state.view = ["tasks", "notes", "admin", "account"].includes(view)
    ? view
    : "tasks";
  readTaskLocation();
  if (state.view === "tasks") state.mine = true;
  render();
});
function render() {
  if (!state.user) return;
  if (state.user.must_change_password) {
    state.view = "account";
    state.selected = null;
  }
  if (state.view === "admin" && !isSystem()) state.view = "tasks";
  document
    .querySelectorAll("[data-view]")
    .forEach((button) => (button.disabled = state.user.must_change_password));
  document
    .querySelectorAll("[data-view]")
    .forEach((b) =>
      b.classList.toggle("active", b.dataset.view === state.view),
    );
  $("#task-count").textContent = state.tasks.filter(
    (t) => t.status !== "completed",
  ).length;
  $("#breadcrumb").textContent =
    "Команда / " +
    {
      tasks: "Задачи",
      notes: "Рабочие заметки",
      admin: "Управление",
      account: "Мой аккаунт",
    }[state.view];
  $("#page-content").hidden = !!state.selected;
  $("#detail-panel").hidden = !state.selected;
  document.title = "NoteLib — рабочее пространство";
  if (state.selected) return openTask(state.selected);
  if (state.view === "tasks") renderTasks();
  else if (state.view === "notes") renderNotes();
  else if (state.view === "account") return renderAccount();
  else renderAdmin();
}
const deptOptions = (selected, all = false) =>
  `<option value="${all ? "all" : ""}">${all ? "Все отделы" : "Без отдела"}</option>` +
  state.departments
    .map(
      (d) =>
        `<option value="${d.id}" ${String(selected) === String(d.id) ? "selected" : ""}>${esc(d.name)}</option>`,
    )
    .join("");
const personOptions = (selected) =>
  '<option value="">Не назначен</option>' +
  state.people
    .filter((p) => p.role !== "viewer")
    .map(
      (p) =>
        `<option value="${p.id}" ${String(selected) === String(p.id) ? "selected" : ""}>${esc(p.name)}</option>`,
    )
    .join("");
const options = (map, selected) =>
  Object.entries(map)
    .map(
      ([v, label]) =>
        `<option value="${v}" ${v === selected ? "selected" : ""}>${label}</option>`,
    )
    .join("");
const statusBadge = (t) =>
  `<span class="status ${t.status}">${statusNames[t.status]}</span>`;
function renderTasks() {
  $("#page-content").innerHTML =
    `<div class="page-heading"><div><h1>Задачи и проекты</h1><p>Доступный вам план работы отделов. Ответственные, сроки и обсуждения — рядом с задачей.</p></div>${isAdmin() ? '<button class="primary" data-action="new-task">Создать задачу / проект</button>' : ""}</div><div class="stats-line"><div class="stat"><strong>${state.tasks.filter((t) => t.status !== "completed").length}</strong><span>открытых</span></div><div class="stat"><strong>${state.tasks.filter((t) => t.status === "in_progress").length}</strong><span>в работе</span></div><div class="stat overdue"><strong>${state.tasks.filter(isLate).length}</strong><span>просроченных</span></div><div class="stat"><strong>${state.tasks.filter((t) => t.status === "completed").length}</strong><span>завершённых</span></div></div><div class="toolbar"><input type="search" id="task-search" aria-label="Поиск задач" placeholder="Найти по названию или исполнителю" value="${esc(state.query)}"><select id="status-filter" aria-label="Статус"><option value="all">Все статусы</option>${options(statusNames, state.status)}</select><select id="department-filter" aria-label="Отдел">${deptOptions(state.department, true)}</select><label class="check-filter"><input type="checkbox" id="mine-filter" ${state.mine ? "checked" : ""}>Мои задачи</label><label class="check-filter"><input type="checkbox" id="overdue-filter" ${state.overdue ? "checked" : ""}>Просроченные</label></div><div id="task-results"></div>`;
  $("#status-filter").value = state.status;
  $("#department-filter").value = state.department;
  renderTaskRows();
}
function renderTaskRows() {
  const q = state.query.toLocaleLowerCase("ru");
  const rows = state.tasks.filter(
    (t) =>
      (!q ||
        [t.title, t.assignee, t.department, t.description].some((v) =>
          String(v || "")
            .toLocaleLowerCase("ru")
            .includes(q),
        )) &&
      (state.status === "all" || t.status === state.status) &&
      (state.department === "all" ||
        String(t.department_id) === state.department) &&
      (!state.mine ||
        t.assignee_id === state.user.id ||
        (t.member_ids || []).includes(state.user.id)) &&
      (!state.overdue || isLate(t)),
  );
  $("#task-results").innerHTML = rows.length
    ? `<div class="table-wrap"><table class="task-table"><thead><tr><th>Задача</th><th>Статус</th><th>Исполнитель</th><th>Срок</th><th>Приоритет</th></tr></thead><tbody>${rows.map((t) => `<tr><td class="task-title-cell"><a class="task-name" href="/?task=${t.id}" target="_blank" rel="noopener" aria-label="${esc(t.title)} (в новой вкладке)">${esc(t.title)}</a><div class="task-meta">${t.kind === "project" ? "Проект" : t.project_title ? esc(t.project_title) : "Задача"} · ${esc(t.department || "Без отдела")} · ${t.comment_count} коммент.${t.is_private || t.project_is_private ? ' · <span class="privacy-label">Закрытый доступ</span>' : ""}</div></td><td>${statusBadge(t)}</td><td>${esc(t.assignee || "Не назначен")}</td><td class="deadline ${isLate(t) ? "late" : ""}">${date(t.deadline)}${isLate(t) ? '<div class="small">Срок прошёл</div>' : ""}</td><td><span class="priority ${t.priority}">${priorityNames[t.priority]}</span></td></tr>`).join("")}</tbody></table></div><p class="table-summary">Показано ${rows.length} из ${state.tasks.length} задач</p>`
    : `<div class="empty"><h3>${state.tasks.length ? "Нет подходящих задач" : "Пока нет задач"}</h3><p>${state.tasks.length ? "Измените запрос или сбросьте фильтры." : "Администратор может добавить первую задачу команды."}</p>${state.tasks.length ? '<button class="secondary" data-action="reset-filters">Сбросить фильтры</button>' : ""}</div>`;
}
async function openTask(id) {
  state.selected = Number(id);
  const version = ++state.detailVersion;
  const panel = $("#detail-panel");
  panel.hidden = false;
  $("#page-content").hidden = true;
  panel.innerHTML =
    '<div class="detail-head"><span>Задача</span><a class="secondary" href="/?view=tasks" data-action="back-to-list">К списку всех задач</a></div><div class="detail-content muted">Загружаем задачу…</div>';
  try {
    const [data, files] = await Promise.all([
      api("/tasks/" + id),
      api("/tasks/" + id + "/attachments"),
    ]);
    data.attachments = files.attachments;
    if (state.detailVersion !== version || state.selected !== Number(id))
      return;
    renderDetail(data);
    $("#detail-panel [data-action=back-to-list]").focus({
      preventScroll: true,
    });
  } catch (e) {
    if (state.detailVersion === version)
      panel.innerHTML = `<div class="detail-head"><span>Задача</span><a class="secondary" href="/?view=tasks" data-action="back-to-list">К списку всех задач</a></div><div class="detail-content form-error">${esc(e.message)}</div>`;
  }
}
function renderDetail({
  task: t,
  comments,
  participants = [],
  attachments = [],
  chat_has_more = false,
}) {
  document.title = t.title + " — NoteLib";
  $("#breadcrumb").textContent =
    "Команда / " + (t.kind === "project" ? "Проект" : "Задача") + " #" + t.id;
  $("#detail-panel").innerHTML =
    `<div class="detail-head"><span>${t.kind === "project" ? "Проект" : "Задача"} #${t.id}</span><a class="secondary" href="/?view=tasks" data-action="back-to-list">К списку всех задач</a></div><div class="detail-content">${statusBadge(t)}${t.is_private || t.project_is_private ? '<span class="privacy-label">Закрытый доступ</span>' : ""}<h1 class="detail-title">${esc(t.title)}</h1><div class="detail-actions">${canWrite() ? `<button class="secondary" data-action="open-plugins" data-id="${t.id}">Плагины</button>` : ""}</div><p class="prose">${esc(t.description || "Описание не добавлено.")}</p>${t.project_id ? `<p class="project-reference">Проект: <a class="text-button" href="/?task=${t.project_id}" target="_blank" rel="noopener">${esc(t.project_title)}</a></p>` : ""}<div class="detail-fields"><div><span class="field-title">Исполнитель</span><span class="field-value">${esc(t.assignee || "Не назначен")}</span></div><div><span class="field-title">Отдел</span><span class="field-value">${esc(t.department || "Без отдела")}</span></div><div><span class="field-title">Срок выполнения</span><span class="field-value deadline ${isLate(t) ? "late" : ""}">${date(t.deadline)}</span></div><div><span class="field-title">Приоритет</span><span class="field-value">${priorityNames[t.priority]}</span></div></div>${isAdmin() ? `<div class="detail-actions"><button class="secondary" data-action="edit-task" data-id="${t.id}">Редактировать</button><button class="danger" data-action="delete-task" data-id="${t.id}">Удалить задачу</button></div>` : ""}${canWrite() ? `<form id="task-progress-form" class="detail-update" data-id="${t.id}"><label>Статус<select name="status">${options(statusNames, t.status)}</select></label><label>Срок<input type="date" name="deadline" value="${day(t.deadline)}"></label><p class="form-error" role="alert"></p><button class="secondary" type="submit">Сохранить статус и срок</button></form>` : ""}${renderTaskChat(t, comments, chat_has_more)}</div>`;
  const participantSection = document.createElement("section");
  participantSection.className = "participant-section";
  participantSection.innerHTML =
    "<h3>Участники</h3>" +
    (participants.length
      ? '<ul class="participant-list">' +
        participants
          .map(
            (p) =>
              "<li><span>" +
              esc(p.name) +
              '</span><span class="muted">' +
              esc(p.job_title || "Должность не указана") +
              "</span></li>",
          )
          .join("") +
        "</ul>"
      : '<p class="muted small">Участники не назначены.</p>');
  const fields = $("#detail-panel .detail-fields");
  fields.after(participantSection);
  if (t.kind === "project") {
    const children = state.tasks.filter((item) => item.project_id === t.id);
    const section = document.createElement("section");
    section.className = "participant-section";
    section.innerHTML =
      "<h3>Задачи проекта</h3>" +
      (children.length
        ? '<ul class="project-tasks">' +
          children
            .map(
              (item) =>
                '<li><a class="task-name" target="_blank" rel="noopener" href="/?task=' +
                item.id +
                '">' +
                esc(item.title) +
                "</a>" +
                statusBadge(item) +
                "</li>",
            )
            .join("") +
          "</ul>"
        : '<p class="muted small">Вложенных задач пока нет.</p>');
    participantSection.after(section);
  }
  const attachmentArea = document.createElement("section");
  attachmentArea.className = "attachments-area";
  attachmentArea.innerHTML = renderAttachments(t, attachments);
  $("#task-chat").before(attachmentArea);
  state.detail = { task: t, comments, participants, attachments };
  state.chat = { taskId: t.id, messages: comments, hasMore: chat_has_more };
  paintChat(true);
}

const noteCanEdit = (note) => note.author_id === state.user.id;
function noteGroupLabel(group) {
  return group
    ? '<span class="note-group-name group-' +
        esc(group.color) +
        '">' +
        esc(group.name) +
        "</span>"
    : '<span class="muted">Без группы</span>';
}
function renderNotes() {
  const q = state.query.toLocaleLowerCase("ru");
  const notes = state.notes.filter(
    (n) =>
      (!q ||
        [n.title, n.body, n.author, n.group_name].some((v) =>
          String(v || "")
            .toLocaleLowerCase("ru")
            .includes(q),
        )) &&
      (state.department === "all" ||
        String(n.department_id) === state.department) &&
      (state.noteGroupFilter === "all" ||
        (state.noteGroupFilter === "none"
          ? n.group_id === null
          : String(n.group_id) === state.noteGroupFilter)),
  );
  if (state.noteSort === "group")
    notes.sort((a, b) =>
      a.group_id === null && b.group_id !== null
        ? 1
        : b.group_id === null && a.group_id !== null
          ? -1
          : (a.group_name || "").localeCompare(b.group_name || "", "ru", {
              sensitivity: "base",
            }) ||
            new Date(b.updated_at) - new Date(a.updated_at) ||
            b.id - a.id,
    );
  $("#page-content").innerHTML =
    `<div class="page-heading"><div><h1>Рабочие заметки</h1><p>Личные записи и группы. Эти заметки видны только вам.</p></div>${!!state.user ? '<button class="primary" data-action="new-note">Написать заметку</button>' : ""}</div><div class="toolbar"><input type="search" id="note-search" aria-label="Поиск заметок" placeholder="Поиск по тексту заметок и группе" value="${esc(state.query)}"><select id="note-department" aria-label="Отдел">${deptOptions(state.department, true)}</select><select id="note-group-filter" aria-label="Фильтр по группе"><option value="all">Все группы</option><option value="none">Без группы</option>${state.noteGroups.map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join("")}</select><select id="note-sort" aria-label="Сортировка заметок"><option value="updated">Сначала обновлённые</option><option value="group">По названию группы: А–Я</option></select></div><div id="note-results">${notes.length ? `<div class="note-list">${notes.map((n) => `<article class="note-entry"><div class="note-top"><div><h2>${esc(n.title)}</h2><p class="note-info">${esc(n.author || "Пользователь удалён")} · ${esc(n.department || "Все отделы")} · ${date(n.updated_at)}</p><div class="note-group-line">${noteCanEdit(n) ? `<button class="note-group-button" data-action="pick-note-group" data-id="${n.id}" aria-label="Выбрать группу для заметки: ${esc(n.title)}">${noteGroupLabel(n.group_id ? { name: n.group_name, color: n.group_color } : null)}<span class="small muted">Изменить группу</span></button>` : noteGroupLabel(n.group_id ? { name: n.group_name, color: n.group_color } : null)}</div></div>${noteCanEdit(n) ? `<div class="inline-actions"><button class="quiet" data-action="edit-note" data-id="${n.id}">Изменить</button><button class="danger" data-action="delete-note" data-id="${n.id}">Удалить</button></div>` : ""}</div><p class="prose">${esc(n.body || "Без текста")}</p></article>`).join("")}</div>` : '<div class="empty"><h3>Заметок не найдено</h3><p>Измените фильтры или добавьте первую заметку.</p></div>'}</div>`;
  $("#note-department").value = state.department;
  $("#note-group-filter").value = state.noteGroupFilter;
  $("#note-sort").value = state.noteSort;
}

function renderAdmin() {
  if (!isSystem()) return;
  const tabs = { users: "Аккаунты", plugins: "Плагины", departments: "Отделы" };
  const header = `<div class="page-heading"><div><h1>Управление</h1><p>Учётные записи, роли и каталог расширений приложения.</p></div>${state.tab === "users" ? '<button class="primary" data-action="new-user">Создать пользователя</button>' : state.tab === "departments" ? '<button class="primary" data-action="new-department">Добавить отдел</button>' : ""}</div><div class="admin-tabs">${Object.entries(
    tabs,
  )
    .map(
      ([id, label]) =>
        `<button data-tab="${id}" class="${state.tab === id ? "active" : ""}">${label}</button>`,
    )
    .join("")}</div>`;
  let content = "";
  if (state.tab === "plugins")
    content = `<p class="muted">Все доступные плагины. Добавление новых расширений через интерфейс появится позже.</p><button class="secondary plugin-placeholder" disabled>Добавить плагин — скоро</button>${(state.catalog || []).map((p) => `<section class="plugin-entry"><h2>${esc(p.name)}</h2><p>${esc(p.description)}</p><p class="small muted">Версия ${esc(p.version)}</p></section>`).join("")}`;
  else if (state.tab === "departments")
    content = `<div class="table-wrap">${state.departments.map((d) => `<div class="department-row"><strong>${esc(d.name)}</strong><div class="inline-actions"><button class="quiet" data-action="edit-department" data-id="${d.id}">Изменить</button><button class="quiet" data-action="delete-department" data-id="${d.id}">Удалить</button></div></div>`).join("") || '<div class="empty">Отделы пока не добавлены.</div>'}</div>`;
  else
    content = `<div class="table-wrap"><table class="accounts-table"><thead><tr><th>Пользователь</th><th>Отдел</th><th>Роль</th><th>Доступ</th><th>Действия</th></tr></thead><tbody>${state.users.map((u) => `<tr><td data-label="Пользователь"><strong>${esc(u.name)}</strong><div class="task-meta">${esc(u.email)}</div></td><td data-label="Отдел">${esc(u.department || "Без отдела")}</td><td data-label="Роль">${roleNames[u.role]}</td><td data-label="Доступ">${u.active ? "Активен" : "Отключён"}${u.must_change_password ? '<div class="small muted">Нужна смена пароля</div>' : ""}</td><td data-label="Действия"><div class="inline-actions"><button class="quiet" data-action="edit-user" data-id="${u.id}">Изменить</button>${u.id !== state.user.id ? `<button class="quiet" data-action="reset-user-password" data-id="${u.id}">Сбросить пароль</button>` : ""}</div></td></tr>`).join("")}</tbody></table></div>`;
  $("#page-content").innerHTML = header + content;
}
function editor(title, body, save, label = "Сохранить") {
  const dialog = $("#editor");
  $("#editor-body").innerHTML =
    `<div class="dialog-header"><h2>${esc(title)}</h2><button class="icon-button" type="button" data-action="close-editor" aria-label="Закрыть">×</button></div><form class="editor-form" id="editor-form">${body}<p class="form-error" role="alert"></p><div class="form-actions"><button class="secondary" type="button" data-action="close-editor">Отмена</button><button class="primary" type="submit">${esc(label)}</button></div></form>`;
  $("#editor-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    await submitForm(form, async () => {
      const values = new FormData(form);
      const data = Object.fromEntries(values);
      if (form.querySelector("[name=is_private]"))
        data.is_private = form.querySelector("[name=is_private]").checked;
      if (form.querySelector("[data-members]"))
        data.member_ids = values.getAll("member_ids").map(Number);
      const result = await save(data);
      dialog.close();
      await refresh();
      if (result?.temporary_password) showTemporaryPassword(result);
    });
  });
  dialog.showModal();
}
async function submitForm(form, action) {
  const buttons = [...form.querySelectorAll("button")];
  buttons.forEach((b) => (b.disabled = true));
  const error = $(".form-error", form);
  if (error) error.textContent = "";
  try {
    await action();
  } catch (e) {
    if (error && error.isConnected) error.textContent = e.message;
    else toast(e.message, true);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}
async function refresh() {
  await loadData();
  await render();
}
function editTask(t) {
  editor(
    t ? "Редактировать задачу / проект" : "Новая задача / проект",
    `<div class="form-row"><label>Тип<select name="kind">${options({ task: "Задача", project: "Проект" }, t?.kind || "task")}</select></label><label>Проект<select name="project_id"><option value="">Без проекта</option>${state.tasks
      .filter((p) => p.kind === "project" && p.id !== t?.id)
      .map(
        (p) =>
          `<option value="${p.id}" ${p.id === t?.project_id ? "selected" : ""}>${esc(p.title)}</option>`,
      )
      .join(
        "",
      )}</select></label></div><label class="check-filter"><input type="checkbox" name="is_private" ${t?.is_private ? "checked" : ""}>Закрытая задача / проект</label><p class="small muted">Доступ только выбранным участникам проекта; без проекта — участникам самой задачи. Администраторы без участия тоже не имеют доступа. Закрытый проект ограничивает все его задачи независимо от этого флажка. При создании включите себя в соответствующий список участников.</p><label>Название<input name="title" required maxlength="200" value="${esc(t?.title)}" autofocus></label><label>Ожидаемый результат и детали<textarea name="description" maxlength="10000">${esc(t?.description)}</textarea></label><div class="form-row"><label>Отдел<select name="department_id">${deptOptions(t?.department_id)}</select></label><label>Исполнитель<select name="assignee_id">${personOptions(t?.assignee_id)}</select></label></div><div class="form-row"><label>Статус<select name="status">${options(statusNames, t?.status || "planned")}</select></label><label>Приоритет<select name="priority">${options(priorityNames, t?.priority || "medium")}</select></label></div><label>Срок выполнения<input type="date" name="deadline" value="${day(t?.deadline)}"></label><fieldset class="member-picker" data-members><legend>Участники</legend>${[
      ...new Map(
        [...state.people, ...state.users].map((p) => [p.id, p]),
      ).values(),
    ]
      .filter((p) => p.active || t?.member_ids?.includes(p.id))
      .map(
        (p) =>
          `<label class="check-filter"><input type="checkbox" name="member_ids" value="${p.id}" ${(t ? t.member_ids?.includes(p.id) : p.id === state.user.id) ? "checked" : ""}>${esc(p.name)}${p.job_title ? " — " + esc(p.job_title) : ""}</label>`,
      )
      .join(
        "",
      )}</fieldset><p class="small muted">Автор и ответственный также включаются в отчёт. Для типа «Проект» оставьте поле проекта пустым.</p>`,
    async (data) => {
      if (data.kind === "project") data.project_id = "";
      await send("/tasks" + (t ? "/" + t.id : ""), t ? "PATCH" : "POST", data);
      toast(
        data.kind === "project"
          ? t
            ? "Проект обновлён"
            : "Проект создан"
          : t
            ? "Задача обновлена"
            : "Задача создана",
      );
    },
    t ? "Сохранить" : "Создать",
  );
}
function editNote(n) {
  editor(
    n ? "Редактировать заметку" : "Новая заметка",
    `<label>Название<input name="title" required maxlength="200" value="${esc(n?.title)}" autofocus></label><label>Текст заметки<textarea name="body" rows="8" maxlength="20000">${esc(n?.body)}</textarea></label><label>Отдел<select name="department_id">${deptOptions(n?.department_id)}</select></label><div class="note-group-field"><span class="field-label">Группа (необязательно)</span><input type="hidden" name="group_id" value="${n?.group_id || ""}"><button type="button" class="secondary note-group-button" data-action="pick-note-group">${noteGroupLabel(n?.group_id ? { name: n.group_name, color: n.group_color } : null)}<span class="small muted">Выбрать группу</span></button></div>`,
    async (data) => {
      await send("/notes" + (n ? "/" + n.id : ""), n ? "PATCH" : "POST", data);
      toast(n ? "Заметка обновлена" : "Заметка опубликована");
    },
  );
}

function editUser(u) {
  editor(
    u ? "Учётная запись" : "Новый пользователь",
    `<label>Имя и фамилия<input name="name" required maxlength="100" value="${esc(u?.name)}" autofocus></label><label>Email<input name="email" type="email" required maxlength="200" value="${esc(u?.email)}"></label><label>Должность<input name="job_title" maxlength="150" value="${esc(u?.job_title)}"></label><div class="form-row"><label>Роль<select name="role">${options(roleNames, u?.role || "employee")}</select></label><label>Отдел<select name="department_id">${deptOptions(u?.department_id)}</select></label></div>${u ? `<label class="check-filter"><input name="active" type="checkbox" ${u.active ? "checked" : ""}>Доступ к системе включён</label>` : '<p class="small muted">После создания появится случайный временный пароль. Передайте его пользователю для первого входа.</p>'}`,
    async (data) => {
      if (u) data.active = data.active === "on";
      const result = await send(
        "/users" + (u ? "/" + u.id : ""),
        u ? "PATCH" : "POST",
        data,
      );
      toast("Учётная запись сохранена");
      return { ...result, email: data.email };
    },
  );
}
function showTemporaryPassword(result) {
  pluginWindow(
    "Временный пароль",
    `<p>Передайте пароль пользователю. Он должен заменить его при входе.</p><label class="temporary-field">Email<input readonly value="${esc(result.email)}"></label><label class="temporary-field">Временный пароль<input readonly value="${esc(result.temporary_password)}" autocomplete="off"></label><p class="small muted">Действует до ${moment(result.expires_at || result.temporary_password_expires_at)}. После закрытия окна пароль нельзя посмотреть повторно.</p>`,
  );
}
function editDepartment(d) {
  editor(
    d ? "Название отдела" : "Новый отдел",
    `<label>Название<input name="name" required maxlength="100" value="${esc(d?.name)}" autofocus></label>`,
    async (data) => {
      await send(
        "/departments" + (d ? "/" + d.id : ""),
        d ? "PATCH" : "POST",
        data,
      );
      toast("Отдел сохранён");
    },
  );
}
function confirmDelete(title, message, action) {
  editor(
    title,
    `<p>${esc(message)}</p>`,
    async () => {
      await action();
      toast("Удалено");
    },
    "Удалить",
  );
}
async function handleAction(button) {
  const action = button.dataset.action,
    id = Number(button.dataset.id);
  switch (action) {
    case "close-detail":
    case "back-to-list":
      returnToTasks();
      break;
    case "close-editor":
      $("#editor").close();
      break;
    case "open-task":
      history.pushState(null, "", "/?task=" + id);
      await openTask(id);
      break;
    case "open-plugins":
      await openPlugins(id);
      break;
    case "plugin-catalog":
      await openPluginCatalog();
      break;
    case "new-task":
      editTask();
      break;
    case "edit-task":
      editTask(state.tasks.find((t) => t.id === id));
      break;
    case "delete-attachment": {
      const taskId = state.detail.task.id;
      confirmDelete(
        "Открепить файл?",
        "Файл и его описание будут удалены из задачи.",
        () => send(`/tasks/${taskId}/attachments/${id}`, "DELETE"),
      );
      break;
    }
    case "delete-task":
      confirmDelete(
        "Удалить задачу?",
        "Задача и все комментарии к ней будут удалены без возможности восстановления.",
        async () => {
          await send("/tasks/" + id, "DELETE");
          state.selected = null;
          state.detailVersion++;
          $("#detail-panel").hidden = true;
          history.replaceState(null, "", "/?view=tasks");
        },
      );
      break;
    case "reset-filters":
      Object.assign(state, {
        query: "",
        status: "all",
        department: "all",
        mine: true,
        overdue: false,
      });
      renderTasks();
      break;
    case "pick-note-group":
      await openNoteGroupPicker(
        id ? state.notes.find((n) => n.id === id) : null,
        button,
      );
      break;
    case "new-note":
      editNote();
      break;
    case "edit-note":
      editNote(state.notes.find((n) => n.id === id));
      break;
    case "delete-note":
      confirmDelete(
        "Удалить заметку?",
        "Текст заметки будет удалён без возможности восстановления.",
        () => send("/notes/" + id, "DELETE"),
      );
      break;
    case "reset-user-password": {
      const user = state.users.find((u) => u.id === id);
      editor(
        "Сбросить пароль?",
        `<p>Пароль для ${esc(user.email)} будет заменён случайным временным паролем. Все сессии пользователя завершатся.</p>`,
        async () => ({
          ...(await send("/users/" + id + "/reset-password", "POST", {})),
          email: user.email,
        }),
        "Сбросить пароль",
      );
      break;
    }
    case "new-user":
      editUser();
      break;
    case "edit-user":
      editUser(state.users.find((u) => u.id === id));
      break;
    case "new-department":
      editDepartment();
      break;
    case "edit-department":
      editDepartment(state.departments.find((d) => d.id === id));
      break;
    case "delete-department":
      confirmDelete(
        "Удалить отдел?",
        "Задачи, заметки и сотрудники сохранятся с пометкой «Без отдела».",
        () => send("/departments/" + id, "DELETE"),
      );
      break;
  }
}
document.addEventListener("click", (e) => {
  if (e.target.closest("[data-sidebar-toggle]")) {
    setSidebar(!sidebarOpen);
    return;
  }
  const action = e.target.closest("[data-action]");
  if (action) {
    e.preventDefault();
    handleAction(action).catch((e) => toast(e.message, true));
    return;
  }
  const nav = e.target.closest("[data-view]");
  if (nav) {
    if (matchMedia("(max-width: 760px)").matches) setSidebar(false);
    state.view = nav.dataset.view;
    if (state.view === "tasks") state.mine = true;
    state.query = "";
    state.selected = null;
    state.detailVersion++;
    $("#detail-panel").hidden = true;
    history.pushState(null, "", "/?view=" + state.view);
    render();
  }
  const tab = e.target.closest("[data-tab]");
  if (tab) {
    state.tab = tab.dataset.tab;
    renderAdmin();
  }
  const demo = e.target.closest("[data-demo]");
  if (demo) {
    const role = demo.dataset.demo;
    $("#login-form [name=email]").value = role + "@notelib.local";
    $("#login-form [name=password]").value = {
      admin: "Admin2026!",
      employee: "Employee2026!",
      viewer: "Viewer2026!",
    }[role];
    $("#login-form button[type=submit]").focus();
  }
});
document.addEventListener("input", (e) => {
  if (e.target.id === "task-search") {
    state.query = e.target.value;
    renderTaskRows();
  }
  if (e.target.id === "note-search") {
    const start = e.target.selectionStart;
    state.query = e.target.value;
    renderNotes();
    const input = $("#note-search");
    input.focus();
    input.setSelectionRange(start, start);
  }
});
document.addEventListener("change", (e) => {
  const map = {
    "status-filter": "status",
    "department-filter": "department",
    "mine-filter": "mine",
    "overdue-filter": "overdue",
  };
  if (map[e.target.id]) {
    state[map[e.target.id]] =
      e.target.type === "checkbox" ? e.target.checked : e.target.value;
    renderTaskRows();
  }
  if (["note-group-filter", "note-sort"].includes(e.target.id)) {
    state[e.target.id === "note-sort" ? "noteSort" : "noteGroupFilter"] =
      e.target.value;
    renderNotes();
  }
  if (e.target.id === "note-department") {
    state.department = e.target.value;
    renderNotes();
  }
});
document.addEventListener("submit", async (e) => {
  if (!["comment-form", "task-progress-form"].includes(e.target.id)) return;
  e.preventDefault();
  const form = e.target;
  const data = Object.fromEntries(new FormData(form));
  await submitForm(form, async () => {
    if (form.id === "comment-form") {
      await send("/tasks/" + form.dataset.id + "/comments", "POST", data);
      toast("Комментарий добавлен");
    } else {
      if (isAdmin()) {
        const t = state.detail.task;
        await send("/tasks/" + t.id, "PATCH", {
          title: t.title,
          description: t.description,
          priority: t.priority,
          department_id: t.department_id,
          assignee_id: t.assignee_id,
          ...data,
        });
      } else await send("/tasks/" + form.dataset.id, "PATCH", data);
      toast("Статус и срок сохранены");
    }
    await refresh();
  });
});
$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  await submitForm(form, async () => {
    const data = Object.fromEntries(new FormData(form));
    state.user = (await send("/auth/login", "POST", data)).user;
    state.view = new URLSearchParams(location.search).get("view") || "tasks";
    if (!["tasks", "notes", "admin", "account"].includes(state.view))
      state.view = "tasks";
    form.reset();
    await enter();
  });
});
$("#logout").addEventListener("click", async () => {
  try {
    await send("/auth/logout", "POST");
    showLogin();
    toast("Вы вышли из системы");
  } catch (e) {
    toast(e.message, true);
  }
});
(async () => {
  try {
    const config = await api("/auth/config");
    $("#demo-entry").hidden = !config.demo;
    try {
      state.user = (await api("/auth/me")).user;
      const view = new URLSearchParams(location.search).get("view");
      if (["tasks", "notes", "admin", "account"].includes(view))
        state.view = view;
      await enter();
    } catch (e) {
      showLogin();
      if (!e.message.includes("Войдите")) toast(e.message, true);
    }
  } catch (e) {
    showLogin();
    $("#welcome-error").textContent =
      "Сервер недоступен. Проверьте подключение к PostgreSQL и перезапустите приложение.";
  }
})();
let pluginWindowSerial = 0;
function pluginWindow(title, content) {
  const dialog = $("#editor");
  $("#editor-body").innerHTML =
    `<div class="dialog-header"><h2>${esc(title)}</h2><button class="icon-button" type="button" data-action="close-editor" aria-label="Закрыть">×</button></div><div class="plugin-window">${content}</div>`;
  if (!dialog.open) dialog.showModal();
}
async function openPluginCatalog() {
  const version = ++pluginWindowSerial;
  pluginWindow("Каталог плагинов", '<p class="muted">Загрузка…</p>');
  try {
    const { plugins } = await api("/plugins");
    if (!$("#editor").open || version !== pluginWindowSerial) return;
    pluginWindow(
      "Каталог плагинов",
      `<p class="muted">Доступные расширения приложения. Подключайте их кнопкой «Плагины» в задаче или проекте.</p>${plugins.map((p) => `<section class="plugin-entry"><h3>${esc(p.name)}</h3><p>${esc(p.description)}</p><p class="small muted">Версия ${esc(p.version)}</p></section>`).join("")}`,
    );
  } catch (error) {
    if (version === pluginWindowSerial && $("#editor").open)
      pluginWindow(
        "Каталог плагинов",
        `<p class="form-error">${esc(error.message)}</p>`,
      );
  }
}
async function openPlugins(taskId) {
  const version = ++pluginWindowSerial;
  const target = state.tasks.find((t) => t.id === taskId);
  pluginWindow("Плагины", '<p class="muted">Загрузка…</p>');
  try {
    const { plugins } = await api("/tasks/" + taskId + "/plugins");
    if (!$("#editor").open || version !== pluginWindowSerial) return;
    pluginWindow(
      "Плагины",
      `<p class="plugin-target">${esc(target?.title)}</p>${isAdmin() ? '<p class="small muted">Подключение действует только для этой записи. Плагины проекта наследуются его задачами.</p>' : ""}${plugins.length ? plugins.map((p) => `<section class="plugin-entry"><div class="plugin-entry-heading"><h3>${esc(p.name)}</h3><span class="status ${p.enabled ? "completed" : "planned"}">${p.enabled ? "Подключён" : "Не подключён"}</span></div><p>${esc(p.description)}</p>${p.inherited ? '<p class="small muted">Подключён в проекте</p>' : p.override !== null ? '<p class="small muted">Индивидуальная настройка</p>' : ""}<div class="plugin-actions">${p.enabled ? p.actions.map((a) => `<button class="primary" data-run-plugin="${esc(p.id)}" data-plugin-action="${esc(a.id)}" data-task-id="${taskId}">${esc(a.label)}</button>`).join("") : ""}${isAdmin() ? `<button class="secondary" data-toggle-plugin="${esc(p.id)}" data-enabled="${!p.enabled}" data-task-id="${taskId}">${p.enabled ? "Отключить" : "Подключить"}</button>${p.project_id && p.override !== null ? `<button class="quiet" data-reset-plugin="${esc(p.id)}" data-task-id="${taskId}">По настройкам проекта</button>` : ""}` : ""}</div></section>`).join("") : '<p class="plugin-empty">Для этой записи пока нет подключённых плагинов. Подключить их может администратор.</p>'}`,
    );
  } catch (error) {
    if (version === pluginWindowSerial && $("#editor").open)
      pluginWindow(
        "Плагины",
        `<p class="form-error">${esc(error.message)}</p>`,
      );
  }
}
async function runPlugin(button) {
  button.disabled = true;
  try {
    const response = await fetch(
      `/api/tasks/${button.dataset.taskId}/plugins/${encodeURIComponent(button.dataset.runPlugin)}/actions/${encodeURIComponent(button.dataset.pluginAction)}`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "X-Requested-With": "NoteLib" },
      },
    );
    if (!response.ok) {
      const data = await response.json();
      throw new Error(data.error || "Не удалось сформировать отчёт");
    }
    const file = await response.blob();
    const url = URL.createObjectURL(file);
    const name =
      response.headers
        .get("Content-Disposition")
        ?.match(/filename="?([^";]+)"?/)?.[1] || "report.docx";
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.hidden = true;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    toast("Отчёт сформирован");
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
  }
}
document.addEventListener("click", async (event) => {
  const run = event.target.closest("[data-run-plugin]");
  if (run) {
    await runPlugin(run);
    return;
  }
  const button = event.target.closest(
    "[data-toggle-plugin],[data-reset-plugin]",
  );
  if (!button) return;
  button.disabled = true;
  try {
    await send(
      `/tasks/${button.dataset.taskId}/plugins/${encodeURIComponent(button.dataset.togglePlugin || button.dataset.resetPlugin)}`,
      "PUT",
      {
        enabled: button.dataset.resetPlugin
          ? null
          : button.dataset.enabled === "true",
      },
    );
    await openPlugins(Number(button.dataset.taskId));
  } catch (error) {
    toast(error.message, true);
    button.disabled = false;
  }
});
$("#editor").addEventListener("close", () => pluginWindowSerial++);
function renderAttachments(task, files) {
  const completed = task.status === "completed";
  const section = (key, title, explanation) => {
    const items = files.filter((f) => f.section === key);
    const mayUpload =
      !completed &&
      (key === "official" ? isAdmin() : state.user.role === "employee");
    return `<section class="attachment-section" aria-labelledby="attachments-${key}"><h3 id="attachments-${key}">${title}</h3><p class="muted small">${explanation}</p><div class="attachment-list">${
      items.length
        ? items
            .map((file) => {
              const mayDelete =
                !completed &&
                (isAdmin() ||
                  (key === "results" &&
                    file.uploaded_by === state.user.id &&
                    state.user.role === "employee"));
              const download = `/api/tasks/${task.id}/attachments/${file.id}/download`;
              return `<article class="attachment-item">${file.content_type === "image/png" ? `<a href="${download}" download><img class="attachment-preview" src="${download}?preview=1" alt="${esc(file.filename)}" loading="lazy"></a>` : ""}<div class="attachment-copy"><a class="attachment-name" href="${download}" download>${esc(file.filename)}</a><p class="small muted">${(file.size / 1024 / 1024).toLocaleString("ru", { maximumFractionDigits: 2 })} МБ · ${esc(file.author || "Пользователь удалён")} · ${moment(file.created_at)}</p>${file.description ? `<p class="attachment-description">${esc(file.description)}</p>` : ""}${mayDelete ? `<button class="text-button attachment-remove" data-action="delete-attachment" data-id="${file.id}">Открепить</button>` : ""}</div></article>`;
            })
            .join("")
        : '<p class="attachment-empty">Вложений пока нет.</p>'
    }</div>${mayUpload ? `<form class="attachment-form" data-attachment-upload data-task-id="${task.id}"><label>Документ или PNG<input type="file" name="file" accept=".doc,.docx,.pdf,.png" required></label><p class="small muted">DOC, DOCX, PDF или PNG. До 10 МБ на файл.</p><label>Краткое описание<input name="description" maxlength="300" placeholder="Необязательно, до 300 символов"></label><p class="form-error" role="alert"></p><button class="secondary" type="submit">${key === "official" ? "Прикрепить основной документ" : "Прикрепить результат"}</button></form>` : ""}</section>`;
  };
  return `<div class="section-title"><h2>Документы и результаты</h2></div>${completed ? '<p class="attachment-lock">Задача завершена. Вложения можно просматривать и скачивать; добавление и удаление недоступны.</p>' : ""}<div class="attachment-columns">${section("official", "Основные документы", "Положения, технические задания и другие документы администратора.")}${section("results", "Результаты работы", "Файлы и пояснения, прикреплённые сотрудниками.")}</div>`;
}
document.addEventListener("submit", async (event) => {
  const form = event.target.closest("[data-attachment-upload]");
  if (!form) return;
  event.preventDefault();
  await submitForm(form, async () => {
    const file = form.elements.file.files[0];
    if (!file || !file.size) throw new Error("Выберите непустой файл");
    if (file.size > 10 * 1024 * 1024)
      throw new Error("Максимальный размер файла — 10 МБ");
    if (!/\.(doc|docx|pdf|png)$/i.test(file.name))
      throw new Error("Разрешены только DOC, DOCX, PDF и PNG");
    const data = new FormData(form);
    const response = await fetch(
      "/api/tasks/" + form.dataset.taskId + "/attachments",
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "X-Requested-With": "NoteLib" },
        body: data,
      },
    );
    const result = await response.json();
    if (!response.ok) {
      if (response.status === 401) showLogin();
      throw new Error(result.error || "Не удалось прикрепить файл");
    }
    const scrollY = window.scrollY;
    await refresh();
    window.scrollTo({ top: scrollY });
    toast("Файл прикреплён");
  });
});
let noteGroupPickerVersion = 0;
async function openNoteGroupPicker(note, button) {
  if (!state.user) return;
  const version = ++noteGroupPickerVersion;
  const dialog = $("#note-group-picker");
  const editorInput = note ? null : $('#editor [name="group_id"]');
  const selected = note?.group_id || Number(editorInput?.value) || null;
  const originButton = button;
  $("#note-group-body").innerHTML =
    '<div class="dialog-header"><h2 id="group-picker-title">Группа заметки</h2><button class="icon-button" type="button" data-close-note-groups aria-label="Закрыть выбор группы">×</button></div><div class="group-picker-content"><p class="muted">Загрузка групп…</p></div>';
  dialog.showModal();
  try {
    const { groups } = await api("/note-groups");
    if (!dialog.open || version !== noteGroupPickerVersion) return;
    state.noteGroups = groups;
    const content = $(".group-picker-content", dialog);
    content.innerHTML = `<div class="group-options" role="group" aria-label="Доступные группы"><button type="button" class="group-option" data-select-note-group="none" aria-pressed="${selected === null}">Без группы${selected === null ? '<span class="small muted">Выбрано</span>' : ""}</button>${groups.map((g) => `<button type="button" class="group-option" data-select-note-group="${g.id}" aria-pressed="${g.id === selected}">${noteGroupLabel(g)}${g.id === selected ? '<span class="small muted">Выбрано</span>' : ""}</button>`).join("")}</div><form id="new-note-group-form" class="new-note-group-form"><h3>Создать новую группу</h3><label>Название группы<input name="name" required maxlength="100" autocomplete="off"></label><fieldset class="group-color-options"><legend>Цвет названия</legend>${[
      ["red", "Красный"],
      ["green", "Зелёный"],
      ["blue", "Синий"],
    ]
      .map(
        ([value, label], i) =>
          `<label class="check-filter group-${value}"><input type="radio" name="color" value="${value}" ${i === 0 ? "checked" : ""} required>${label}</label>`,
      )
      .join(
        "",
      )}</fieldset><p class="form-error" role="alert"></p><button class="primary" type="submit">Создать и выбрать</button></form><p id="group-picker-error" class="form-error" role="alert"></p>`;
    async function applyGroup(group) {
      if (!dialog.open || version !== noteGroupPickerVersion) return;
      const controls = [...dialog.querySelectorAll("button")];
      controls.forEach((b) => (b.disabled = true));
      try {
        if (note) {
          await send("/notes/" + note.id, "PATCH", {
            group_id: group?.id || null,
          });
          await refresh();
          toast("Группа заметки изменена");
        } else if (editorInput?.isConnected) {
          editorInput.value = group?.id || "";
          originButton.innerHTML =
            noteGroupLabel(group) +
            '<span class="small muted">Выбрать группу</span>';
        }
        dialog.close();
        if (originButton.isConnected) originButton.focus();
      } catch (error) {
        $("#group-picker-error").textContent = error.message;
      } finally {
        controls.forEach((b) => (b.disabled = false));
      }
    }
    content
      .querySelectorAll("[data-select-note-group]")
      .forEach((b) =>
        b.addEventListener("click", () =>
          applyGroup(
            groups.find((g) => String(g.id) === b.dataset.selectNoteGroup) ||
              null,
          ),
        ),
      );
    $("#new-note-group-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      await submitForm(form, async () => {
        const { group } = await send(
          "/note-groups",
          "POST",
          Object.fromEntries(new FormData(form)),
        );
        if (!dialog.open || version !== noteGroupPickerVersion) return;
        state.noteGroups.push(group);
        state.noteGroups.sort((a, b) => a.name.localeCompare(b.name, "ru"));
        await applyGroup(group);
      });
    });
  } catch (error) {
    if (dialog.open && version === noteGroupPickerVersion)
      $(".group-picker-content", dialog).textContent = error.message;
  }
}
document.addEventListener("click", (event) => {
  if (event.target.closest("[data-close-note-groups]"))
    $("#note-group-picker").close();
});
$("#note-group-picker").addEventListener(
  "close",
  () => noteGroupPickerVersion++,
);
function updateAccountIdentity() {
  if (!state.user) return;
  $("#admin-nav").hidden = !isSystem() || state.user.must_change_password;
  const avatar = state.user.has_avatar
    ? `<img class="account-avatar" src="/api/account/avatar?v=${encodeURIComponent(state.user.avatar_updated_at || "")}" alt="Фото профиля">`
    : '<span class="account-avatar avatar-empty" role="img" aria-label="Фото профиля не установлено"></span>';
  $("#current-user").innerHTML =
    avatar +
    `<span class="profile-label"><span class="user-name">${esc(state.user.name)}</span><span class="user-role">${roleNames[state.user.role]}</span></span>`;
  $("#role-caption").textContent = roleNames[state.user.role];
}
$("#current-user").addEventListener("click", () => {
  if (!state.user) return;
  if (matchMedia("(max-width: 760px)").matches) setSidebar(false);
  state.selected = null;
  state.detailVersion++;
  state.view = "account";
  history.pushState(null, "", "/?view=account");
  render();
});
async function renderAccount() {
  const host = $("#page-content");
  host.innerHTML = '<p class="muted">Загрузка аккаунта…</p>';
  try {
    const { user } = await api("/account");
    if (!state.user || state.view !== "account") return;
    state.user = user;
    updateAccountIdentity();
    const avatar = user.has_avatar
      ? `<img class="account-avatar account-avatar-large" src="/api/account/avatar?v=${encodeURIComponent(user.avatar_updated_at || "")}" alt="Фото профиля">`
      : '<span class="account-avatar account-avatar-large avatar-empty" role="img" aria-label="Фото профиля не установлено"></span>';
    host.innerHTML = `<div class="page-heading"><div><h1>Мой аккаунт</h1><p>${esc(user.name)} · ${esc(user.email)}</p></div></div>${user.must_change_password ? '<p class="account-warning">Вы вошли с временным паролем. Замените его, чтобы получить доступ к задачам и личным заметкам.</p>' : ""}<div class="account-columns">${!user.must_change_password ? `<section class="account-section"><h2>Фото профиля</h2><div class="profile-photo-preview">${avatar}</div><form id="avatar-form"><label>Картинка<input name="avatar" type="file" accept=".png,.jpg,.jpeg,.webp,.gif" required></label><p class="small muted">До 3 МБ. PNG, JPEG, WebP или GIF. Будет сохранён квадратный кадр; у GIF — первый кадр.</p><p class="form-error" role="alert"></p><button class="secondary" type="submit">Сохранить фото</button>${user.has_avatar ? '<button class="quiet" type="button" id="remove-avatar">Убрать фото</button>' : ""}</form><div class="account-details"><p><span class="muted">Роль:</span> ${roleNames[user.role]}</p><p><span class="muted">Должность:</span> ${esc(user.job_title || "Не указана")}</p><p><span class="muted">Отдел:</span> ${esc(user.department || "Не указан")}</p></div></section>` : ""}<section class="account-section"><h2>Изменить пароль</h2><form id="password-form"><label>${user.must_change_password ? "Временный пароль" : "Текущий пароль"}<input name="current_password" type="password" autocomplete="current-password" required maxlength="30"></label><label>Новый пароль<input name="new_password" type="password" autocomplete="new-password" required minlength="15" maxlength="30"></label><label>Повторите новый пароль<input name="confirm_password" type="password" autocomplete="new-password" required minlength="15" maxlength="30"></label><p class="small muted">15–30 символов. Используйте длинную непредсказуемую фразу или случайный пароль. Простые комбинации, повторы, имя и email не подходят.</p><p class="form-error" role="alert"></p><button class="primary" type="submit">Изменить пароль</button></form></section></div>`;
    $("#password-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      await submitForm(form, async () => {
        const result = await send(
          "/account/password",
          "POST",
          Object.fromEntries(new FormData(form)),
        );
        state.user = result.user;
        await enter();
        toast("Пароль изменён. Остальные сессии завершены.");
      });
    });
    $("#avatar-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      await submitForm(form, async () => {
        const image = form.elements.avatar.files[0];
        if (!image?.size) throw new Error("Выберите непустую картинку");
        if (image.size > 3 * 1024 * 1024)
          throw new Error("Фото должно быть не больше 3 МБ");
        const response = await fetch("/api/account/avatar", {
          method: "POST",
          credentials: "same-origin",
          headers: { "X-Requested-With": "NoteLib" },
          body: new FormData(form),
        });
        const result = await response.json();
        if (!response.ok)
          throw new Error(result.error || "Не удалось сохранить фото");
        state.user = result.user;
        updateAccountIdentity();
        await renderAccount();
        toast("Фото профиля сохранено");
      });
    });
    $("#remove-avatar")?.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        state.user = (await send("/account/avatar", "DELETE")).user;
        updateAccountIdentity();
        await renderAccount();
        toast("Фото профиля убрано");
      } catch (error) {
        toast(error.message, true);
        button.disabled = false;
      }
    });
  } catch (error) {
    if (state.user && state.view === "account")
      host.innerHTML = `<p class="form-error">${esc(error.message)}</p>`;
  }
}

let sidebarOpen = true;
matchMedia("(max-width: 760px)").addEventListener("change", () =>
  setSidebar(sidebarOpen),
);
function setSidebar(open) {
  sidebarOpen = open;
  $("#workspace").classList.toggle("sidebar-collapsed", !open);
  $("#sidebar").inert = !open;
  const mobile = matchMedia("(max-width: 760px)").matches;
  $(".workspace-body").inert = mobile && open;
  document.body.style.overflow =
    mobile && open && !$("#workspace").hidden ? "hidden" : "";
  document
    .querySelectorAll("[data-sidebar-toggle][aria-controls]")
    .forEach((button) => {
      button.setAttribute("aria-expanded", String(open));
      button.setAttribute(
        "aria-label",
        open ? "Свернуть меню" : "Развернуть меню",
      );
    });
  if (!open && $("#sidebar").contains(document.activeElement))
    $("#sidebar-toggle").focus();
}
document.addEventListener("keydown", (event) => {
  if (
    event.key === "Escape" &&
    sidebarOpen &&
    matchMedia("(max-width: 760px)").matches &&
    !document.querySelector("dialog[open]")
  )
    setSidebar(false);
});
function renderTaskChat(task, messages, hasMore) {
  return (
    '<section id="task-chat" class="task-chat" aria-labelledby="chat-title" data-task="' +
    task.id +
    '">' +
    '<div class="chat-heading"><div><h2 id="chat-title">Чат задачи</h2><p class="small muted">Сообщения, договорённости и файлы</p></div><span class="chat-sync" role="status">Обновляется автоматически</span></div>' +
    '<button class="quiet chat-history" type="button" id="chat-history" ' +
    (hasMore ? "" : "hidden") +
    ">Загрузить предыдущие сообщения</button>" +
    '<div id="chat-messages" class="chat-messages" role="log" aria-label="Сообщения задачи" aria-live="polite" aria-relevant="additions"></div>' +
    (canWrite()
      ? '<form id="chat-form" class="chat-composer" data-id="' +
        task.id +
        '"><label for="chat-text">Сообщение</label><textarea id="chat-text" name="body" maxlength="5000" rows="3" placeholder="Напишите сообщение…"></textarea><div id="chat-file-selection" class="chat-file-selection" hidden><span></span><button class="text-button" type="button" id="chat-remove-file">Убрать файл</button></div><div class="chat-compose-actions"><label class="secondary chat-file-button">Прикрепить файл<input type="file" name="file" id="chat-file" accept=".png,.jpg,.jpeg,.webp,.gif,.docx,.txt"></label><details class="chat-deadline"><summary>Указать срок</summary><label>Срок по сообщению<input type="date" name="deadline"></label></details><button class="primary" type="submit">Отправить</button></div><p class="small muted">Один файл до 10 МБ: PNG, JPEG, WebP, GIF, DOCX или TXT (UTF-8). GIF сохраняется первым кадром. Ctrl+Enter — отправить.</p><p class="form-error" role="alert"></p></form>'
      : '<p class="read-only">Режим просмотра: сообщения и файлы доступны для чтения.</p>') +
    "</section>"
  );
}
function chatMessage(message, taskId) {
  const own = message.author_id === state.user.id;
  const files = (message.files || [])
    .map((file) => {
      const url =
        "/api/tasks/" + taskId + "/chat/files/" + file.id + "/download";
      return (
        '<div class="chat-file">' +
        (file.content_type.startsWith("image/")
          ? '<a href="' +
            url +
            '?preview=1" target="_blank" rel="noopener" aria-label="Открыть изображение: ' +
            esc(file.filename) +
            '"><img src="' +
            url +
            '?preview=1" alt="' +
            esc(file.filename) +
            '" loading="lazy"></a>'
          : "") +
        '<a class="chat-file-link" href="' +
        url +
        '" download>' +
        esc(file.filename) +
        "<span>" +
        Math.max(1, Math.ceil(file.size / 1024)) +
        " КБ · Скачать</span></a></div>"
      );
    })
    .join("");
  return (
    '<article class="chat-message ' +
    (own ? "is-own" : "") +
    '" data-message="' +
    message.id +
    '"><header><strong>' +
    esc(message.author || "Пользователь удалён") +
    '</strong><time datetime="' +
    esc(message.created_at) +
    '">' +
    moment(message.created_at) +
    "</time></header>" +
    (message.body ? '<p class="prose">' + esc(message.body) + "</p>" : "") +
    files +
    (message.deadline
      ? '<p class="chat-message-deadline">Срок: ' +
        date(message.deadline) +
        "</p>"
      : "") +
    "</article>"
  );
}
function paintChat(bottom = false) {
  const log = $("#chat-messages");
  if (!log || !state.chat) return;
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 70;
  const oldHeight = log.scrollHeight,
    oldTop = log.scrollTop;
  const existing = new Map(
    [...log.querySelectorAll("[data-message]")].map((node) => [
      Number(node.dataset.message),
      node,
    ]),
  );
  const previousLast = Math.max(0, ...existing.keys());
  if (!state.chat.messages.length)
    log.innerHTML =
      '<p class="chat-empty">Здесь начнётся обсуждение задачи.</p>';
  else {
    log.querySelector(".chat-empty")?.remove();
    let position = log.firstElementChild;
    for (const message of state.chat.messages) {
      const markup = chatMessage(message, state.chat.taskId);
      let node = existing.get(message.id);
      if (!node || node.chatMarkup !== markup) {
        const template = document.createElement("template");
        template.innerHTML = markup;
        const replacement = template.content.firstElementChild;
        replacement.chatMarkup = markup;
        if (!node && previousLast && message.id > previousLast)
          replacement.classList.add("chat-arrival");
        if (node) {
          if (position === node) position = replacement;
          node.replaceWith(replacement);
        }
        node = replacement;
      }
      if (node !== position) log.insertBefore(node, position);
      position = node.nextElementSibling;
      existing.delete(message.id);
    }
    existing.forEach((node) => node.remove());
  }
  $("#chat-history").hidden =
    !state.chat.hasMore || !state.chat.messages.length;
  state.detail.comments = state.chat.messages;
  if (bottom || nearBottom) log.scrollTop = log.scrollHeight;
  else
    log.scrollTop =
      oldTop + (bottom === false ? 0 : log.scrollHeight - oldHeight);
}
let chatSyncBusy = false;
async function syncChat(forceBottom = false) {
  const chat = state.chat,
    version = state.detailVersion;
  if (
    chatSyncBusy ||
    !state.user ||
    !chat ||
    state.selected !== chat.taskId ||
    !$("#task-chat")
  )
    return;
  chatSyncBusy = true;
  try {
    let data,
      messages = [];
    let cursor = chat.messages.length ? chat.messages[0].id - 1 : null;
    do {
      data = await api(
        "/tasks/" +
          chat.taskId +
          "/chat" +
          (cursor === null ? "" : "?after=" + cursor),
      );
      if (version !== state.detailVersion || state.chat !== chat) return;
      messages.push(...data.messages);
      if (cursor === null || !data.has_more || !data.messages.length) break;
      cursor = data.messages[data.messages.length - 1].id;
    } while (true);
    if (!messages.length && chat.messages.length) {
      data = await api("/tasks/" + chat.taskId + "/chat");
      if (version !== state.detailVersion || state.chat !== chat) return;
      messages = data.messages;
      chat.hasMore = data.has_more;
    }
    if (JSON.stringify(messages) !== JSON.stringify(chat.messages)) {
      chat.messages = messages;
      paintChat(forceBottom);
    } else if (forceBottom)
      $("#chat-messages").scrollTop = $("#chat-messages").scrollHeight;
    if ($(".chat-sync").textContent !== "Обновляется автоматически")
      $(".chat-sync").textContent = "Обновляется автоматически";
  } catch (error) {
    if (version !== state.detailVersion) return;
    if (error.status === 404 || error.status === 403) {
      state.chat = null;
      document.title = "NoteLib — рабочее пространство";
      await openTask(chat.taskId);
    } else if ($(".chat-sync"))
      $(".chat-sync").textContent = "Нет связи · повторим подключение";
  } finally {
    chatSyncBusy = false;
  }
}
setInterval(() => {
  if (!document.hidden) syncChat().catch(() => {});
}, 5000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) syncChat().catch(() => {});
});
document.addEventListener("change", (event) => {
  if (event.target.id !== "chat-file") return;
  const file = event.target.files[0],
    selection = $("#chat-file-selection");
  selection.hidden = !file;
  if (file)
    $("span", selection).textContent =
      file.name + " · " + Math.max(1, Math.ceil(file.size / 1024)) + " КБ";
});
document.addEventListener("click", async (event) => {
  if (event.target.id === "chat-remove-file") {
    $("#chat-file").value = "";
    $("#chat-file-selection").hidden = true;
  }
  if (event.target.id === "chat-history") {
    const button = event.target,
      chat = state.chat,
      version = state.detailVersion;
    button.disabled = true;
    try {
      const log = $("#chat-messages"),
        height = log.scrollHeight,
        top = log.scrollTop;
      const data = await api(
        "/tasks/" + chat.taskId + "/chat?before=" + chat.messages[0].id,
      );
      if (version !== state.detailVersion || state.chat !== chat) return;
      chat.messages = [...data.messages, ...chat.messages];
      chat.hasMore = data.has_more;
      paintChat();
      log.scrollTop = top + log.scrollHeight - height;
    } catch (error) {
      toast(error.message, true);
    } finally {
      button.disabled = false;
    }
  }
});
document.addEventListener("keydown", (event) => {
  if (
    event.target.id === "chat-text" &&
    event.key === "Enter" &&
    (event.ctrlKey || event.metaKey)
  ) {
    event.preventDefault();
    $("#chat-form").requestSubmit();
  }
});
document.addEventListener("submit", async (event) => {
  if (event.target.id !== "chat-form") return;
  event.preventDefault();
  const form = event.target;
  if (form.dataset.sending === "true") return;
  form.dataset.sending = "true";
  await submitForm(form, async () => {
    const file = form.elements.file.files[0],
      body = form.elements.body.value.trim();
    if (!body && !file) throw Error("Напишите сообщение или прикрепите файл");
    if (file && (!file.size || file.size > 10 * 1024 * 1024))
      throw Error("Выберите непустой файл до 10 МБ");
    if (file && !/\.(png|jpe?g|webp|gif|docx|txt)$/i.test(file.name))
      throw Error("Допустимы PNG, JPEG, WebP, GIF, DOCX и TXT");
    const payload = new FormData();
    payload.set("body", body);
    payload.set("deadline", form.elements.deadline.value);
    if (file) payload.set("file", file);
    const response = await fetch("/api/tasks/" + form.dataset.id + "/chat", {
      method: "POST",
      credentials: "same-origin",
      headers: { "X-Requested-With": "NoteLib" },
      body: payload,
    });
    const result = await response.json();
    if (!response.ok) {
      if (response.status === 401) showLogin();
      throw Error(result.error || "Не удалось отправить сообщение");
    }
    if (!form.isConnected || state.selected !== Number(form.dataset.id)) return;
    form.reset();
    $("#chat-file-selection").hidden = true;
    await syncChat(true);
    $("#chat-text")?.focus({ preventScroll: true });
  });
  delete form.dataset.sending;
});
