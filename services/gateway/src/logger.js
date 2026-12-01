// Structured logging, shared by the Node services.
// Every entry is one JSON line on stdout (so `docker compose logs` / `kubectl logs` show it) and is also
// shipped in batches to the log collector (the stats service) so admins can search all services in one place.
const http = require("http");

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const SERVICE = process.env.SERVICE_NAME || "service";
const COLLECTOR = process.env.LOG_COLLECTOR_URL || "";
const TOKEN = process.env.INTERNAL_TOKEN || "";
const MIN = LEVELS[process.env.LOG_LEVEL || "info"] || LEVELS.info;
const QUIET = process.env.LOG_STDOUT === "false";

let buffer = [];
let localSink = null; // the collector itself stores its own logs directly

function write(level, msg, fields = {}) {
  if (LEVELS[level] < MIN) return;
  const entry = { ts: new Date().toISOString(), level, service: SERVICE, pod: process.env.HOSTNAME || "local", msg, ...fields };
  if (!QUIET) process.stdout.write(JSON.stringify(entry) + "\n");
  if (localSink) localSink(entry);
  else if (COLLECTOR) { buffer.push(entry); if (buffer.length > 1000) buffer.shift(); } // drop oldest if the collector is down
}

function requeue(batch) { buffer = batch.concat(buffer).slice(-1000); }

function flush() {
  if (!COLLECTOR || !buffer.length) return;
  const batch = buffer; buffer = [];
  const body = JSON.stringify({ logs: batch });
  const req = http.request(`${COLLECTOR}/logs/ingest`, { method: "POST", timeout: 2000, headers: {
    "content-type": "application/json", "content-length": Buffer.byteLength(body), "x-internal-token": TOKEN } }, (res) => {
    res.resume();
    if (res.statusCode >= 300) requeue(batch); // collector busy or down: keep the logs and try again
  });
  req.on("timeout", () => req.destroy());
  req.on("error", () => requeue(batch)); // never let logging break the app
  req.end(body);
}
setInterval(flush, 1000).unref();

function child(base) {
  return Object.fromEntries(Object.keys(LEVELS).map((l) => [l, (msg, fields) => write(l, msg, { ...base, ...fields })]));
}

module.exports = {
  ...Object.fromEntries(Object.keys(LEVELS).map((l) => [l, (msg, fields) => write(l, msg, fields)])),
  child,
  setLocalSink(fn) { localSink = fn; },
  flush,
};
