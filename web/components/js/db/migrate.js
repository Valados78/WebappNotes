require("dotenv").config({
  path: require("node:path").join(__dirname, "../../../.env"),
  quiet: true,
});
const { pool, initialize } = require("./index");
initialize()
  .then(() => console.log("Схема PostgreSQL готова"))
  .catch((error) => {
    console.error("Миграция не удалась:", error.code || error.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
