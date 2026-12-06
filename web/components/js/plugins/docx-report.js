const { visibleTask } = require("../task-access");
const {
  Document,
  Packer,
  Paragraph,
  TextRun,
  HeadingLevel,
  Table,
  TableRow,
  TableCell,
  WidthType,
  TableLayoutType,
  BorderStyle,
} = require("docx");
const statusNames = {
  planned: "Запланирована",
  in_progress: "В работе",
  completed: "Завершена",
};
const value = (v) =>
  v === null || v === undefined || String(v).trim() === ""
    ? "N/A"
    : String(v).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "");
const date = (v) =>
  !v
    ? "N/A"
    : new Intl.DateTimeFormat("ru-RU", {
        timeZone: "Europe/Moscow",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
      }).format(
        typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)
          ? new Date(v + "T12:00:00Z")
          : new Date(v),
      );
const paragraph = (text, extra = {}) =>
  new Paragraph({
    children: [new TextRun({ text: value(text) })],
    spacing: { after: 120, line: 264 },
    ...extra,
  });
const heading = (text) =>
  paragraph(text, {
    heading: HeadingLevel.HEADING_1,
    keepNext: true,
    spacing: { before: 240, after: 120 },
  });
function table(headers, rows, widths) {
  const border = { style: BorderStyle.SINGLE, size: 4, color: "D9D9D9" };
  return new Table({
    width: { size: 9360, type: WidthType.DXA },
    columnWidths: widths,
    layout: TableLayoutType.FIXED,
    borders: {
      top: border,
      bottom: border,
      left: border,
      right: border,
      insideHorizontal: border,
      insideVertical: border,
    },
    rows: [headers, ...rows].map(
      (row, index) =>
        new TableRow({
          tableHeader: index === 0,
          children: row.map(
            (cell, i) =>
              new TableCell({
                width: { size: widths[i], type: WidthType.DXA },
                margins: { top: 90, bottom: 90, left: 110, right: 110 },
                shading: index === 0 ? { fill: "EEF0F4" } : undefined,
                children: [
                  paragraph(cell, {
                    children: [
                      new TextRun({ text: value(cell), bold: index === 0 }),
                    ],
                    spacing: { after: 0, line: 264 },
                  }),
                ],
              }),
          ),
        }),
    ),
  });
}
async function run({ db, target, userId }) {
  const children =
    target.kind === "project"
      ? (
          await db.query(
            "SELECT t.*,u.name AS assignee FROM tasks t LEFT JOIN users u ON u.id=t.assignee_id WHERE t.project_id=$1 AND " +
              visibleTask("t", "$2") +
              " ORDER BY t.id",
            [target.id, userId],
          )
        ).rows
      : [];
  const ids = [target.id, ...children.map((t) => t.id)];
  const participants = (
    await db.query(
      "SELECT DISTINCT u.id,u.name,u.job_title FROM users u WHERE u.id IN (SELECT user_id FROM task_members WHERE task_id=ANY($1::int[]) UNION SELECT assignee_id FROM tasks WHERE id=ANY($1::int[]) UNION SELECT created_by FROM tasks WHERE id=ANY($1::int[])) ORDER BY u.name",
      [ids],
    )
  ).rows;
  const body = [
    paragraph(
      "Отчёт по " + (target.kind === "project" ? "проекту" : "задаче"),
      { heading: HeadingLevel.TITLE, keepNext: true },
    ),
    paragraph(target.title, { keepNext: true }),
    paragraph("Дата формирования: " + date(new Date())),
    heading("Основные сведения"),
    table(
      ["Поле", "Значение"],
      [
        ["Тип", target.kind === "project" ? "Проект" : "Задача"],
        ["Название", target.title],
        [
          "Проект",
          target.kind === "project" ? target.title : target.project_title,
        ],
        ["Статус", statusNames[target.status]],
        ["Отдел", target.department],
        ["Ответственный", target.assignee],
        ["Дата создания", date(target.created_at)],
        ["Фактическое начало", date(target.started_at)],
        ["Плановый срок", date(target.deadline)],
        ["Фактическое завершение", date(target.completed_at)],
      ],
      [3120, 6240],
    ),
    heading("Участники"),
    table(
      ["ФИО", "Должность"],
      participants.length
        ? participants.map((p) => [p.name, p.job_title])
        : [["N/A", "N/A"]],
      [4680, 4680],
    ),
  ];
  if (target.kind === "project") {
    body.push(heading("Задачи проекта"));
    if (children.length)
      body.push(
        table(
          ["Название", "Ответственный", "Плановый срок", "Завершение"],
          children.map((t) => [
            t.title,
            t.assignee,
            date(t.deadline),
            date(t.completed_at),
          ]),
          [3360, 2400, 1800, 1800],
        ),
      );
    else body.push(paragraph("N/A"));
  }
  body.push(
    paragraph("N/A — сведения отсутствуют или ещё не определены.", {
      spacing: { before: 180, after: 0 },
    }),
  );
  const doc = new Document({
    creator: "NoteLib",
    title: "Отчёт: " + target.title,
    styles: {
      default: {
        document: {
          run: { font: "Times New Roman", size: 24, color: "000000" },
          paragraph: { spacing: { after: 120, line: 264 } },
        },
      },
      paragraphStyles: [
        {
          id: "Title",
          name: "Title",
          basedOn: "Normal",
          next: "Normal",
          run: {
            font: "Times New Roman",
            size: 36,
            bold: true,
            color: "000000",
          },
          paragraph: { spacing: { after: 180 }, keepNext: true },
        },
        {
          id: "Heading1",
          name: "Heading 1",
          basedOn: "Normal",
          next: "Normal",
          run: {
            font: "Times New Roman",
            size: 30,
            bold: true,
            color: "000000",
          },
          paragraph: { keepNext: true, spacing: { before: 240, after: 120 } },
        },
      ],
    },
    sections: [
      {
        properties: {
          page: {
            size: { width: 12240, height: 15840 },
            margin: { top: 1440, bottom: 1440, left: 1440, right: 1440 },
          },
        },
        children: body,
      },
    ],
  });
  return {
    buffer: await Packer.toBuffer(doc),
    filename:
      (target.kind === "project" ? "project-" : "task-") +
      target.id +
      "-report.docx",
    contentType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  };
}
module.exports = {
  id: "docx-report",
  name: "Отчёт в Word",
  description:
    "Название, участники и их должности, плановые и фактические сроки. Неизвестные сведения отмечаются как N/A.",
  version: "1.0.0",
  actions: [{ id: "export", label: "Скачать отчёт .docx" }],
  run,
};
