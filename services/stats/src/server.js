process.env.SERVICE_NAME = process.env.SERVICE_NAME || "stats"; // used by the logger
// Stats service: consumes usage events (from the gateway) and simulation events
// (from the realtime service) off Kafka and serves the admin statistics.
const http = require("http");
const { URL } = require("url");
const metrics = require("./metrics")("stats");
const chaos = require("./chaos");
const log = require("./logger");

// ------------------------------------------------------------------ central log store
// Every service ships its structured logs here (POST /logs/ingest). The newest MAX_LOGS are kept in
// memory and searchable by admins through GET /api/admin/logs.
const MAX_LOGS = Number(process.env.MAX_LOGS || 5000);
const LEVEL_RANK = { debug: 10, info: 20, warn: 30, error: 40 };
const logs = [];
const logCounts = {}; // service -> level -> count (since start)
function storeLog(e) {
  if (!e || typeof e !== "object") return;
  const entry = { ts: String(e.ts || new Date().toISOString()), level: LEVEL_RANK[e.level] ? e.level : "info",
    service: String(e.service || "unknown").slice(0, 40), msg: String(e.msg || "").slice(0, 1000), ...e };
  logs.push(entry);
  if (logs.length > MAX_LOGS) logs.splice(0, logs.length - MAX_LOGS);
  const c = (logCounts[entry.service] ||= { debug: 0, info: 0, warn: 0, error: 0 });
  c[entry.level]++;
}
log.setLocalSink(storeLog); // the collector's own logs go straight into the store

function queryLogs(params) {
  const service = params.get("service"), q = (params.get("q") || "").toLowerCase(), rid = params.get("request_id");
  const minLevel = LEVEL_RANK[params.get("level")] || 0, since = params.get("since");
  const limit = Math.min(Number(params.get("limit") || 200), 1000);
  const out = [];
  for (let i = logs.length - 1; i >= 0 && out.length < limit; i--) { // newest first
    const e = logs[i];
    if (service && e.service !== service) continue;
    if (LEVEL_RANK[e.level] < minLevel) continue;
    if (rid && !(e.request_id && String(e.request_id).startsWith(rid))) continue;
    if (since && e.ts <= since) continue;
    if (q && !JSON.stringify(e).toLowerCase().includes(q)) continue;
    out.push(e);
  }
  return { count: out.length, stored: logs.length, max: MAX_LOGS, counts: logCounts, logs: out };
}

const PORT = Number(process.env.PORT || 8103);
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN || "";
const BROKERS = (process.env.KAFKA_BROKERS || "").split(",").filter(Boolean);
const SAMPLE_SIZE = 2000; // latency samples kept per endpoint for percentiles

const startedAt = Date.now();
const endpoints = new Map(); // "GET /api/presets" -> aggregate
const users = new Map();
const perMinute = new Map(); // minute timestamp -> request count
const recentUsage = [];
const simEvents = [];
let totalRequests = 0;

function ingest(topic, e) {
  if (topic === "usage-events") {
    totalRequests++;
    let a = endpoints.get(e.endpoint);
    if (!a) {
      a = { endpoint: e.endpoint, service: e.service, count: 0, errors: 0, total_ms: 0, max_ms: 0,
        min_ms: Infinity, status: {}, samples: [], last_called: null };
      endpoints.set(e.endpoint, a);
    }
    a.count++;
    if (e.status >= 400) a.errors++;
    a.status[e.status] = (a.status[e.status] || 0) + 1;
    a.total_ms += e.latency_ms; a.max_ms = Math.max(a.max_ms, e.latency_ms); a.min_ms = Math.min(a.min_ms, e.latency_ms);
    if (a.samples.length >= SAMPLE_SIZE) a.samples[Math.floor(Math.random() * SAMPLE_SIZE)] = e.latency_ms; // reservoir
    else a.samples.push(e.latency_ms);
    a.last_called = e.ts;
    if (e.user) users.set(e.user, (users.get(e.user) || 0) + 1);
    const minute = Math.floor(e.ts / 60000) * 60000;
    perMinute.set(minute, (perMinute.get(minute) || 0) + 1);
    if (perMinute.size > 120) perMinute.delete(perMinute.keys().next().value);
    recentUsage.push(e); if (recentUsage.length > 200) recentUsage.shift();
  } else if (topic === "sim-events") {
    simEvents.push(e); if (simEvents.length > 500) simEvents.shift();
  }
}

function pct(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function summary() {
  const list = [...endpoints.values()].map((a) => {
    const s = [...a.samples].sort((x, y) => x - y);
    const r = (v) => (v == null ? null : Math.round(v * 100) / 100);
    return { endpoint: a.endpoint, service: a.service, count: a.count, errors: a.errors,
      error_rate: r(a.errors / a.count), avg_ms: r(a.total_ms / a.count), min_ms: r(a.min_ms),
      p50_ms: r(pct(s, 50)), p95_ms: r(pct(s, 95)), p99_ms: r(pct(s, 99)), max_ms: r(a.max_ms),
      status_codes: a.status, last_called: a.last_called ? new Date(a.last_called).toISOString() : null };
  }).sort((a, b) => b.count - a.count);
  return {
    since: new Date(startedAt).toISOString(), source: BROKERS.length ? "kafka" : "http",
    total_requests: totalRequests, endpoint_count: list.length, endpoints: list,
    requests_per_minute: [...perMinute].map(([t, c]) => ({ minute: new Date(t).toISOString(), count: c })),
    top_users: [...users].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([user, count]) => ({ user, count })),
  };
}

function send(res, status, body) {
  res.writeHead(status, { "content-type": typeof body === "string" ? "text/plain" : "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  const t = process.hrtime.bigint();
  const url = new URL(req.url, "http://x");
  res.on("finish", () => metrics.observe(req.method, url.pathname, res.statusCode, Number(process.hrtime.bigint() - t) / 1e9));
  if (url.pathname === "/chaos") return chaos.handle(req, res, INTERNAL_TOKEN, "stats");
  if (chaos.isDown() && url.pathname !== "/metrics") return send(res, 503, { error: "stats is down (simulated outage)" });
  if (url.pathname === "/health") return send(res, 200, { status: "ok", service: "stats", lag_note: "catches up from Kafka after an outage" });
  if (url.pathname === "/metrics") return send(res, 200, metrics.render());
  if (INTERNAL_TOKEN && req.headers["x-internal-token"] !== INTERNAL_TOKEN) return send(res, 403, { error: "forbidden: internal token required" });

  if (req.method === "POST" && url.pathname === "/logs/ingest") { // structured logs from every service
    let d = ""; req.on("data", (c) => { d += c; if (d.length > 2e6) req.destroy(); });
    req.on("end", () => {
      try { const m = JSON.parse(d); (m.logs || []).slice(0, 2000).forEach(storeLog); send(res, 202, { ok: true }); }
      catch { send(res, 400, { error: "bad json" }); }
    });
    return;
  }
  if (req.method === "POST" && url.pathname === "/ingest") { // HTTP fallback when Kafka isn't running
    let d = ""; req.on("data", (c) => (d += c));
    req.on("end", () => { try { const m = JSON.parse(d); ingest(m.topic, m.event); send(res, 202, { ok: true }); } catch { send(res, 400, { error: "bad json" }); } });
    return;
  }
  // everything else is admin data: the gateway already checked the role, check it again here
  if (req.headers["x-user-role"] !== "admin") return send(res, 403, { error: "admin role required" });
  const limit = Math.min(Number(url.searchParams.get("limit") || 50), 500);
  if (req.method === "GET" && url.pathname === "/stats") return chaos.delay().then(() => send(res, 200, summary()));
  if (req.method === "GET" && url.pathname === "/usage/recent") return send(res, 200, { usage: recentUsage.slice(-limit).reverse() });
  if (req.method === "GET" && url.pathname === "/events") return send(res, 200, { events: simEvents.slice(-limit).reverse() });
  if (req.method === "GET" && url.pathname === "/logs") return send(res, 200, queryLogs(url.searchParams));
  send(res, 404, { error: "no such endpoint" });
});

let consumer = null;
const TOPICS = ["usage-events", "sim-events"];
// While "down" the consumer stops reading. Kafka keeps the events, so after recovery the stats
// service reads everything it missed and the numbers catch up: nothing is lost.
chaos.onChange((mode) => {
  if (!consumer) return;
  if (mode === "down") consumer.pause(TOPICS.map((topic) => ({ topic })));
  else consumer.resume(TOPICS.map((topic) => ({ topic })));
});

async function startKafka() {
  const { Kafka, logLevel } = require("kafkajs");
  const kafka = new Kafka({ clientId: "stats", brokers: BROKERS, logLevel: logLevel.WARN, retry: { retries: 15 } });
  consumer = kafka.consumer({ groupId: `stats-${process.env.HOSTNAME || "local"}-${startedAt}` });
  await consumer.connect();
  for (const topic of TOPICS) await consumer.subscribe({ topic, fromBeginning: true });
  await consumer.run({ eachMessage: async ({ topic, message }) => {
    try { ingest(topic, JSON.parse(message.value.toString())); } catch { /* skip bad message */ }
  } });
  log.info("stats consuming from Kafka", { brokers: BROKERS });
}

server.listen(PORT, () => log.info(`stats listening on :${PORT}`));
if (BROKERS.length) {
  const retry = () => startKafka().catch((e) => { log.warn(`Kafka not ready: ${e.message}`); setTimeout(retry, 5000); });
  retry();
}
