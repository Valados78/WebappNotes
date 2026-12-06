const fail = (status, message) => Object.assign(new Error(message), { status });
let active = 0;
function reserveHeavyJob() {
  if (active >= 2)
    throw fail(503, "Сервер обрабатывает файлы. Повторите позже.");
  active++;
  let released = false;
  return () => {
    if (!released) {
      released = true;
      active--;
    }
  };
}
function parseUpload(upload) {
  return (req, res, next) =>
    upload(req, res, (error) => {
      if (!error) return next();
      next(
        fail(
          error.code === "LIMIT_FILE_SIZE" ? 413 : 400,
          error.code === "LIMIT_FILE_SIZE"
            ? "Файл превышает допустимый размер"
            : "Некорректная загрузка файла",
        ),
      );
    });
}
module.exports = { parseUpload, reserveHeavyJob };
