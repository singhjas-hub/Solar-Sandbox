// Fault injection for the "what happens when a service goes down?" demo (see the admin panel).
// POST /chaos {"mode": "down" | "slow" | "normal", "latency_ms": 800}  (internal token required)
const state = { mode: "normal", latency_ms: 0, since: Date.now() };
const listeners = [];

function handle(req, res, internalToken, service) {
  const reply = (s, b) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
  if (internalToken && req.headers["x-internal-token"] !== internalToken) return reply(403, { error: "forbidden" });
  if (req.method !== "POST") return reply(200, { ...state, service, pod: process.env.HOSTNAME || "local" });
  let d = "";
  req.on("data", (c) => (d += c));
  req.on("end", () => {
    let body = {};
    try { body = d ? JSON.parse(d) : {}; } catch { return reply(400, { error: "bad json" }); }
    const mode = body.mode || "normal";
    if (!["normal", "down", "slow"].includes(mode)) return reply(400, { error: "mode must be normal, down or slow" });
    const before = state.mode;
    Object.assign(state, { mode, latency_ms: Number(body.latency_ms ?? (mode === "slow" ? 800 : 0)), since: Date.now() });
    if (before !== mode) {
      require("./logger")[mode === "normal" ? "info" : "warn"](`outage demo: ${service} set to ${mode}`, { event: "chaos", mode });
      listeners.forEach((fn) => fn(mode, before));
    }
    reply(200, { ...state, service, pod: process.env.HOSTNAME || "local" });
  });
}

module.exports = {
  state,
  handle,
  onChange(fn) { listeners.push(fn); },
  isDown: () => state.mode === "down",
  delay: () => (state.mode === "slow" ? new Promise((r) => setTimeout(r, state.latency_ms)) : Promise.resolve()),
};
