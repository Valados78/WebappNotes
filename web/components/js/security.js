const {
  randomBytes,
  scrypt,
  timingSafeEqual,
  createHash,
} = require("node:crypto");
const { promisify } = require("node:util");
const derive = promisify(scrypt);
let activeDerivations = 0;
const derivationQueue = [];
async function boundedDerive(password, salt, options) {
  if (activeDerivations >= 2) {
    if (derivationQueue.length >= 8)
      throw Object.assign(new Error("Сервер занят. Повторите позже."), {
        status: 503,
      });
    await new Promise((resolve) => derivationQueue.push(resolve));
  } else activeDerivations++;
  try {
    return await derive(password, salt, 64, options);
  } finally {
    if (derivationQueue.length) derivationQueue.shift()();
    else activeDerivations--;
  }
}
const scryptOptions = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
async function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const key = await boundedDerive(password, salt, scryptOptions);
  return ["scrypt", 32768, 8, 3, salt, key.toString("hex")].join("$");
}
async function verifyPassword(password, hash) {
  let salt, value, options;
  if (typeof hash !== "string") return false;
  if (/^scrypt\$32768\$8\$3\$[a-f0-9]{32}\$[a-f0-9]{128}$/.test(hash)) {
    const parts = hash.split("$");
    salt = parts[4];
    value = parts[5];
    options = scryptOptions;
  } else if (/^[a-f0-9]{32}:[a-f0-9]{128}$/.test(hash)) {
    [salt, value] = hash.split(":");
    options = { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 };
  } else return false;
  const key = await boundedDerive(password, salt, options),
    expected = Buffer.from(value, "hex");
  return expected.length === key.length && timingSafeEqual(key, expected);
}
const needsRehash = (hash) => !hash?.startsWith("scrypt$32768$8$3$");
const digest = (value) => createHash("sha256").update(value).digest("hex");
module.exports = {
  hashPassword,
  verifyPassword,
  digest,
  randomBytes,
  needsRehash,
};
const { ZxcvbnFactory } = require("@zxcvbn-ts/core");
const common = require("@zxcvbn-ts/language-common");
const english = require("@zxcvbn-ts/language-en");
const passwordStrength = new ZxcvbnFactory({
  dictionary: { ...common.dictionary, ...english.dictionary },
  graphs: common.adjacencyGraphs,
  translations: english.translations,
});
function validatePermanentPassword(password, inputs = []) {
  if (
    typeof password !== "string" ||
    [...password].length < 15 ||
    password.length > 30 ||
    password !== password.trim()
  )
    throw Object.assign(
      new Error(
        "Пароль должен содержать 15–30 символов, без пробелов по краям.",
      ),
      { status: 400 },
    );
  if (
    passwordStrength.check(
      password,
      inputs
        .filter(Boolean)
        .flatMap((value) => [value, ...String(value).split(/[^\p{L}\p{N}]+/u)])
        .filter((value) => value.length >= 3),
    ).score < 3 ||
    /пароль|йцукен/i.test(password)
  )
    throw Object.assign(
      new Error(
        "Пароль слишком простой. Используйте длинную непредсказуемую фразу или случайный пароль; не включайте имя и email.",
      ),
      { status: 400 },
    );
  return password;
}
function temporaryPassword() {
  const { randomInt } = require("node:crypto");
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
  const length = randomInt(6, 10);
  let password = "";
  for (let i = 0; i < length; i++)
    password += alphabet[randomInt(alphabet.length)];
  return password;
}
module.exports.validatePermanentPassword = validatePermanentPassword;
module.exports.temporaryPassword = temporaryPassword;
