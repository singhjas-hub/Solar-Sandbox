// Accounts, password hashing and JSON Web Tokens, using only Node's crypto module.
const crypto = require("crypto");
const log = require("./logger");

const JWT_SECRET = process.env.JWT_SECRET || "dev-secret-change-me";
const TOKEN_TTL_SECONDS = Number(process.env.TOKEN_TTL_SECONDS || 8 * 3600);

const b64url = (buf) => Buffer.from(buf).toString("base64url");

function signJwt(payload) {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const now = Math.floor(Date.now() / 1000);
  const body = b64url(JSON.stringify({ ...payload, iat: now, exp: now + TOKEN_TTL_SECONDS }));
  const sig = crypto.createHmac("sha256", JWT_SECRET).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}

function verifyJwt(token) {
  if (!token || token.split(".").length !== 3) return null;
  const [header, body, sig] = token.split(".");
  const expected = crypto.createHmac("sha256", JWT_SECRET).update(`${header}.${body}`).digest("base64url");
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString());
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch { return null; }
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(password, salt, 32).toString("hex");
  return `${salt}:${hash}`;
}

function checkPassword(password, stored) {
  const [salt, hash] = stored.split(":");
  const test = crypto.scryptSync(password, salt, 32);
  return crypto.timingSafeEqual(test, Buffer.from(hash, "hex"));
}

// ---- user store: PostgreSQL when DATABASE_URL is set, otherwise in memory -------------
class MemoryUsers {
  constructor() { this.users = new Map(); }
  async init() {}
  async get(username) { return this.users.get(username) || null; }
  async create(username, passwordHash, role) {
    if (this.users.has(username)) return null;
    const u = { username, password_hash: passwordHash, role, created_at: new Date().toISOString() };
    this.users.set(username, u);
    return u;
  }
}

class PgUsers {
  constructor(url) { const { Pool } = require("pg"); this.pool = new Pool({ connectionString: url }); }
  async init() {
    for (let i = 0; i < 30; i++) {
      try {
        await this.pool.query(`CREATE TABLE IF NOT EXISTS users (
          username TEXT PRIMARY KEY, password_hash TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'user', created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
        return;
      } catch (e) { log.warn(`waiting for database: ${e.message}`); await new Promise((r) => setTimeout(r, 2000)); }
    }
    throw new Error("database not reachable");
  }
  async get(username) {
    const r = await this.pool.query("SELECT * FROM users WHERE username = $1", [username]);
    return r.rows[0] || null;
  }
  async create(username, passwordHash, role) {
    const r = await this.pool.query(
      "INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING *",
      [username, passwordHash, role]);
    return r.rows[0] || null;
  }
}

const users = process.env.DATABASE_URL ? new PgUsers(process.env.DATABASE_URL) : new MemoryUsers();

async function initUsers() {
  await users.init();
  const admin = process.env.ADMIN_USERNAME || "admin";
  if (!(await users.get(admin))) {
    await users.create(admin, hashPassword(process.env.ADMIN_PASSWORD || "admin123"), "admin");
    log.info(`created admin account "${admin}"`, { event: "admin-created" });
  }
}

module.exports = { signJwt, verifyJwt, hashPassword, checkPassword, users, initUsers };
