require("dotenv").config({
  path: require("node:path").join(__dirname, "../../../.env"),
  quiet: true,
});
const { initialize, pool } = require("./index");
const { hashPassword, temporaryPassword } = require("../security");
(async () => {
  const readline = require("node:readline/promises");
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  let email, name;
  try {
    email = (
      process.env.ADMIN_EMAIL ||
      (await rl.question("Email системного администратора: "))
    )
      .trim()
      .toLowerCase();
    name = (
      process.env.ADMIN_NAME ||
      (await rl.question("Имя: ")) ||
      "Системный администратор"
    ).trim();
  } finally {
    rl.close();
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !name || name.length > 100)
    throw Error("Укажите корректные email и имя (до 100 символов).");
  await initialize();
  const password = temporaryPassword();
  const r = await pool.query(
    "INSERT INTO users(name,email,password_hash,role,must_change_password,temporary_password_expires_at) VALUES($1,$2,$3,'sysadmin',true,now()+interval '24 hours') RETURNING temporary_password_expires_at",
    [name, email, await hashPassword(password)],
  );
  console.log("Системный администратор создан.");
  console.log("Email: " + email);
  console.log("Временный пароль: " + password);
  console.log(
    "Действует до: " + r.rows[0].temporary_password_expires_at.toISOString(),
  );
  console.log(
    "При входе замените временный пароль на постоянный. Сохраните эти данные: повторно пароль не отображается.",
  );
})()
  .catch((error) => {
    console.error(
      error.code === "23505" ? "Такой email уже существует." : error.message,
    );
    process.exitCode = 1;
  })
  .finally(() => pool.end());
