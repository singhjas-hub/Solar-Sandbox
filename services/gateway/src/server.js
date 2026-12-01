process.env.SERVICE_NAME = process.env.SERVICE_NAME || "gateway"; // used by the logger
// API gateway: the only service exposed to the internet.
//  * serves the 3D frontend
//  * handles register / login and checks the JWT on every /api request (access control)
//  * enforces roles (admin-only endpoints) and a per-user rate limit
//  * forwards requests to the internal services with a shared internal token
//  * records every call (endpoint, status, latency, user) as a usage event -> Kafka -> stats
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");
const dns = require("dns").promises;

const auth = require("./auth");
const events = require("./events");
const metrics = require("./metrics")("gateway");
const log = require("./logger");

const PORT = Number(process.env.PORT || 8080);
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN || "";
const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_MIN || 6000); // 0 = off
const FRONTEND_DIR = process.env.FRONTEND_DIR || path.join(__dirname, "..", "..", "..", "frontend");
// extra folder for large assets downloaded at build time (planet textures)
const ASSETS_DIR = process.env.ASSETS_DIR || path.join(FRONTEND_DIR, "assets");
const UPSTREAMS = {
  simulation: process.env.SIMULATION_URL || "http://localhost:8101",
  scenarios: process.env.SCENARIOS_URL || "http://localhost:8102",
  stats: process.env.STATS_URL || "http://localhost:8103",
  realtime: process.env.REALTIME_URL || "http://localhost:8104",
  agent: process.env.AGENT_URL || "http://localhost:8105",
};

// ------------------------------------------------------------------ route table
// auth: false = public, "user" = any logged-in user, "admin" = admin role only
const ROUTES = [
  { method: "POST", path: "/api/auth/register", auth: false, handler: register },
  { method: "POST", path: "/api/auth/login", auth: false, handler: login },
  { method: "GET", path: "/api/auth/me", auth: "user", handler: me },
  { method: "GET", path: "/api/presets", auth: "user", upstream: "simulation", to: "/presets" },
  { method: "GET", path: "/api/presets/:name", auth: "user", upstream: "simulation", to: "/presets/:name" },
  { method: "POST", path: "/api/simulate/step", auth: "user", upstream: "simulation", to: "/step" },
  { method: "GET", path: "/api/scenarios", auth: "user", upstream: "scenarios", to: "/scenarios" },
  { method: "POST", path: "/api/scenarios", auth: "user", upstream: "scenarios", to: "/scenarios" },
  { method: "GET", path: "/api/scenarios/:id", auth: "user", upstream: "scenarios", to: "/scenarios/:id" },
  { method: "PUT", path: "/api/scenarios/:id", auth: "user", upstream: "scenarios", to: "/scenarios/:id" },
  { method: "DELETE", path: "/api/scenarios/:id", auth: "user", upstream: "scenarios", to: "/scenarios/:id" },
  { method: "POST", path: "/api/agent/chat", auth: "user", upstream: "agent", to: "/chat" },
  { method: "GET", path: "/api/agent/capabilities", auth: "user", upstream: "agent", to: "/capabilities" },
  { method: "GET", path: "/api/admin/stats", auth: "admin", upstream: "stats", to: "/stats" },
  { method: "GET", path: "/api/admin/usage", auth: "admin", upstream: "stats", to: "/usage/recent" },
  { method: "GET", path: "/api/admin/events", auth: "admin", upstream: "stats", to: "/events" },
  { method: "GET", path: "/api/admin/logs", auth: "admin", upstream: "stats", to: "/logs" },
  { method: "GET", path: "/api/admin/sessions", auth: "admin", upstream: "realtime", to: "/sessions" },
  { method: "GET", path: "/api/admin/health", auth: "admin", handler: servicesHealth },
  { method: "GET", path: "/api/admin/chaos", auth: "admin", handler: chaosStatus },
  { method: "POST", path: "/api/admin/chaos", auth: "admin", handler: chaosSet },
];
const STREAM_PATH = "/api/stream"; // WebSocket, proxied to the realtime service

function match(method, pathname) {
  const parts = pathname.split("/").filter(Boolean);
  let pathMatched = false;
  for (const r of ROUTES) {
    const rp = r.path.split("/").filter(Boolean);
    if (rp.length !== parts.length) continue;
    const params = {};
    if (rp.every((seg, i) => (seg.startsWith(":") ? ((params[seg.slice(1)] = decodeURIComponent(parts[i])), true) : seg === parts[i]))) {
      pathMatched = true;
      if (r.method === method) return { route: r, params };
    }
  }
  return { route: null, pathMatched };
}

// ------------------------------------------------------------------ helpers
function send(res, status, body, headers = {}) {
  const data = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": typeof body === "string" ? "text/plain" : "application/json", ...headers });
  res.end(data);
}

function readJson(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > limit) { reject(new Error("too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}); } catch { reject(new Error("bad json")); } });
    req.on("error", reject);
  });
}

function tokenFrom(req, url) {
  const h = req.headers.authorization || "";
  if (h.startsWith("Bearer ")) return h.slice(7);
  return url.searchParams.get("token");
}

const rateWindows = new Map();
function rateLimited(user) {
  if (!RATE_LIMIT) return false;
  const minute = Math.floor(Date.now() / 60000);
  const w = rateWindows.get(user);
  if (!w || w.minute !== minute) { rateWindows.set(user, { minute, count: 1 }); return false; }
  return ++w.count > RATE_LIMIT;
}

// ------------------------------------------------------------------ own handlers
async function register(req, res) {
  let body;
  try { body = await readJson(req); } catch { return send(res, 400, { error: "body must be JSON" }); }
  const { username, password } = body;
  if (!/^[a-zA-Z0-9_]{3,30}$/.test(username || "")) return send(res, 400, { error: "username: 3-30 letters, numbers or _" });
  if (typeof password !== "string" || password.length < 6) return send(res, 400, { error: "password must be at least 6 characters" });
  const user = await auth.users.create(username, auth.hashPassword(password), "user");
  if (!user) return send(res, 409, { error: "username already taken" });
  log.info(`new account: ${user.username}`, { request_id: req.rid, user: user.username, event: "register" });
  send(res, 201, { token: auth.signJwt({ sub: user.username, role: user.role }), username: user.username, role: user.role });
}

async function login(req, res) {
  let body;
  try { body = await readJson(req); } catch { return send(res, 400, { error: "body must be JSON" }); }
  const user = await auth.users.get(body.username || "");
  if (!user || !auth.checkPassword(String(body.password || ""), user.password_hash)) {
    // log who tried (never the password), so repeated failures stand out
    log.warn(`failed login for "${String(body.username || "").slice(0, 40)}"`, { request_id: req.rid, event: "login-failed",
      ip: req.socket.remoteAddress });
    return send(res, 401, { error: "wrong username or password" });
  }
  log.info(`login: ${user.username}`, { request_id: req.rid, user: user.username, event: "login" });
  send(res, 200, { token: auth.signJwt({ sub: user.username, role: user.role }), username: user.username, role: user.role });
}

async function me(req, res) { send(res, 200, { username: req.user.sub, role: req.user.role, expires: req.user.exp }); }

async function servicesHealth(req, res) {
  const results = {};
  await Promise.all(Object.entries(UPSTREAMS).map(([name, base]) => new Promise((resolve) => {
    const t = Date.now();
    const r = http.get(`${base}/health`, { timeout: 2000 }, (up) => {
      let d = ""; up.on("data", (c) => (d += c));
      up.on("end", () => { results[name] = { up: up.statusCode === 200, ms: Date.now() - t }; resolve(); });
    });
    r.on("error", () => { results[name] = { up: false }; resolve(); });
    r.on("timeout", () => r.destroy());
  })));
  results.gateway = { up: true, events: events.mode() };
  send(res, 200, results);
}

// ------------------------------------------------------------------ outage demo ("chaos")
// Each internal service has a /chaos switch. The gateway finds every replica of a service
// (Docker/Kubernetes DNS returns one address per replica; in Kubernetes via the headless
// "<name>-pods" service) so you can break one copy or all of them.
const CHAOS_SERVICES = ["simulation", "scenarios", "realtime", "stats", "agent"];

async function replicas(service) {
  const base = new URL(UPSTREAMS[service]);
  const host = process.env[`${service.toUpperCase()}_PODS_HOST`] || base.hostname;
  try {
    const addrs = await dns.lookup(host, { all: true, family: 4 });
    return [...new Set(addrs.map((a) => a.address))].map((ip) => `http://${ip}:${base.port || 80}`);
  } catch { return [base.origin]; }
}

function internalCall(method, url, body) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(url, { method, timeout: 2500, headers: { "content-type": "application/json",
      "x-internal-token": INTERNAL_TOKEN, ...(data ? { "content-length": Buffer.byteLength(data) } : {}) } }, (r) => {
      let d = ""; r.on("data", (c) => (d += c));
      r.on("end", () => { try { resolve({ status: r.statusCode, body: JSON.parse(d) }); } catch { resolve({ status: r.statusCode, body: null }); } });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve({ status: 0, body: null }));
    req.end(data);
  });
}

async function chaosStatus(req, res) {
  const out = {};
  await Promise.all(CHAOS_SERVICES.map(async (svc) => {
    const urls = await replicas(svc);
    out[svc] = await Promise.all(urls.map(async (u) => {
      const t = Date.now();
      const [c, h] = await Promise.all([internalCall("GET", `${u}/chaos`), internalCall("GET", `${u}/health`)]);
      return { address: u, pod: c.body && c.body.pod, mode: c.body ? c.body.mode : "unreachable",
        since: c.body && c.body.since, healthy: h.status === 200, ms: Date.now() - t };
    }));
  }));
  out.gateway = [{ address: "self", pod: process.env.HOSTNAME || "local", mode: "normal", healthy: true, events: events.mode() }];
  send(res, 200, out);
}

async function chaosSet(req, res) {
  let body;
  try { body = await readJson(req); } catch { return send(res, 400, { error: "body must be JSON" }); }
  const { service, mode = "normal", latency_ms, scope = "all" } = body;
  if (!CHAOS_SERVICES.includes(service)) return send(res, 400, { error: `service must be one of ${CHAOS_SERVICES.join(", ")}` });
  let urls = await replicas(service);
  if (scope === "one") urls = urls.slice(0, 1);
  const results = await Promise.all(urls.map((u) => internalCall("POST", `${u}/chaos`, { mode, latency_ms })));
  log.warn(`outage demo: ${req.user.sub} set ${service} to ${mode} (${scope})`, { request_id: req.rid, user: req.user.sub, event: "chaos", service, mode, scope });
  events.publish("sim-events", { type: "chaos", service, mode, scope, replicas: urls.length, user: req.user.sub, ts: Date.now() });
  send(res, 200, { service, mode, scope, affected: results.filter((r) => r.status === 200).length, replicas: urls.length });
}

// ------------------------------------------------------------------ proxy
function proxy(req, res, route, params, url) {
  let target = route.to.replace(/:(\w+)/g, (_, k) => encodeURIComponent(params[k]));
  const up = new URL(target + url.search, UPSTREAMS[route.upstream]);
  const headers = {
    "content-type": req.headers["content-type"] || "application/json",
    "x-internal-token": INTERNAL_TOKEN,
    "x-user-id": req.user.sub,
    "x-user-role": req.user.role,
    "x-request-id": req.rid,
  };
  if (req.headers["content-length"]) headers["content-length"] = req.headers["content-length"];
  const preq = http.request(up, { method: req.method, headers, timeout: 30000 }, (pres) => {
    res.writeHead(pres.statusCode, { "content-type": pres.headers["content-type"] || "application/json",
      "x-upstream": route.upstream });
    pres.pipe(res);
  });
  preq.on("timeout", () => preq.destroy(new Error("upstream timeout")));
  preq.on("error", (e) => { if (!res.headersSent) send(res, 502, { error: `${route.upstream} unavailable`, detail: e.message }); });
  req.pipe(preq);
}

// ------------------------------------------------------------------ static frontend
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".json": "application/json", ".ico": "image/x-icon" };
function serveStatic(res, pathname) {
  const rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname);
  const candidates = [FRONTEND_DIR, ASSETS_DIR].map((dir) => [dir, path.normalize(path.join(dir, rel))]);
  const tryNext = (i) => {
    if (i >= candidates.length) return send(res, 404, { error: "not found" });
    const [dir, file] = candidates[i];
    if (!file.startsWith(path.normalize(dir))) return send(res, 403, { error: "forbidden" });
    fs.readFile(file, (err, data) => {
      if (err) return tryNext(i + 1);
      res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream",
        "cache-control": rel.startsWith("textures/") ? "public, max-age=86400" : "no-cache" });
      res.end(data);
    });
  };
  tryNext(0);
}

// ------------------------------------------------------------------ server
function recordUsage(req, endpoint, status, startNs, service) {
  const seconds = Number(process.hrtime.bigint() - startNs) / 1e9;
  const ms = Math.round(seconds * 1e6) / 1000;
  metrics.observe(req.method, endpoint, status, seconds);
  events.publish("usage-events", {
    ts: Date.now(), method: req.method, endpoint, service, status, latency_ms: ms,
    user: req.user ? req.user.sub : null, gateway: process.env.HOSTNAME || "local", request_id: req.rid,
  });
  // access log: one line per API call, linked to the services it reached by its request id
  const quiet = endpoint === "GET /api/admin/logs"; // the Logs viewer polls every 2 s: don't let it flood its own view
  const level = status >= 500 ? "error" : status >= 400 ? "warn" : quiet ? "debug" : "info";
  log[level](`${endpoint} -> ${status} (${ms} ms)`, { request_id: req.rid, method: req.method, path: req.url.split("?")[0],
    status, ms, user: req.user ? req.user.sub : null, upstream: service });
}

// every request gets an id (or keeps the caller's), returned in the X-Request-Id header and passed to
// every service it reaches, so one request can be followed through all the logs
function requestId(req) {
  const given = req.headers["x-request-id"];
  return typeof given === "string" && /^[\w.-]{1,64}$/.test(given) ? given : crypto.randomUUID().slice(0, 13);
}

const server = http.createServer(async (req, res) => {
  const start = process.hrtime.bigint();
  const url = new URL(req.url, "http://x");
  const pathname = url.pathname;
  req.rid = requestId(req);
  res.setHeader("x-request-id", req.rid);

  if (pathname === "/health") return send(res, 200, { status: "ok", service: "gateway" });
  if (pathname === "/metrics") return send(res, 200, metrics.render());
  if (!pathname.startsWith("/api/")) return serveStatic(res, pathname);

  const { route, params, pathMatched } = match(req.method, pathname);
  const endpoint = route ? `${route.method} ${route.path}` : `${req.method} (unknown)`;
  res.on("finish", () => recordUsage(req, endpoint, res.statusCode, start, route ? route.upstream || "gateway" : "gateway"));

  if (!route) return send(res, pathMatched ? 405 : 404, { error: pathMatched ? "method not allowed" : "no such endpoint" });

  if (route.auth) {
    const user = auth.verifyJwt(tokenFrom(req, url));
    if (!user) return send(res, 401, { error: "login required (missing or expired token)" });
    if (route.auth === "admin" && user.role !== "admin") return send(res, 403, { error: "admin role required" });
    if (rateLimited(user.sub)) return send(res, 429, { error: "rate limit exceeded" }, { "retry-after": "60" });
    req.user = user;
  }
  try {
    if (route.handler) await route.handler(req, res, params);
    else proxy(req, res, route, params, url);
  } catch (e) {
    log.error(`unhandled error: ${e.message}`, { request_id: req.rid, path: pathname, stack: String(e.stack).slice(0, 2000) });
    if (!res.headersSent) send(res, 500, { error: "internal error", request_id: req.rid });
  }
});

// WebSocket upgrade: check the JWT, then splice the socket through to the realtime service.
server.on("upgrade", (req, socket, head) => {
  const start = process.hrtime.bigint();
  const url = new URL(req.url, "http://x");
  req.rid = requestId(req);
  const user = url.pathname === STREAM_PATH ? auth.verifyJwt(url.searchParams.get("token")) : null;
  const endpoint = `WS ${STREAM_PATH}`;
  if (!user) {
    socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    req.user = null; return recordUsage(req, endpoint, 401, start, "realtime");
  }
  req.user = user;
  const up = new URL("/stream", UPSTREAMS.realtime);
  const headers = { ...req.headers, host: up.host, "x-internal-token": INTERNAL_TOKEN, "x-user-id": user.sub, "x-user-role": user.role,
    "x-request-id": req.rid };
  const preq = http.request(up, { method: "GET", headers });
  preq.on("upgrade", (pres, psocket, phead) => {
    let raw = `HTTP/1.1 101 Switching Protocols\r\n`;
    for (let i = 0; i < pres.rawHeaders.length; i += 2) raw += `${pres.rawHeaders[i]}: ${pres.rawHeaders[i + 1]}\r\n`;
    socket.write(raw + "\r\n");
    if (phead && phead.length) socket.write(phead);
    if (head && head.length) psocket.write(head);
    psocket.pipe(socket).pipe(psocket);
    psocket.on("error", () => socket.destroy()); socket.on("error", () => psocket.destroy());
    recordUsage(req, endpoint, 101, start, "realtime");
  });
  preq.on("response", (pres) => { socket.end(`HTTP/1.1 ${pres.statusCode} Upstream Refused\r\n\r\n`); recordUsage(req, endpoint, pres.statusCode, start, "realtime"); });
  preq.on("error", () => { socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); recordUsage(req, endpoint, 502, start, "realtime"); });
  preq.end();
});

events.init("gateway");
auth.initUsers().then(() => {
  server.listen(PORT, () => log.info(`gateway listening on :${PORT}`, { events: events.mode() }));
}).catch((e) => { log.error(`gateway failed to start: ${e.message}`); setTimeout(() => process.exit(1), 200); });

module.exports = server;
