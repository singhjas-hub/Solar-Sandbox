// Realtime service: one live simulation session per WebSocket connection.
// It keeps the session state (bodies, time, speed), asks the stateless simulation
// service to advance it ~20 times a second, and streams the frames to the browser.
// Commands from the browser (add a planet, change a mass...) are applied between frames.
const http = require("http");
const { URL } = require("url");
const { WebSocketServer } = require("ws");
const events = require("./events");
const metrics = require("./metrics")("realtime");

const PORT = Number(process.env.PORT || 8104);
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN || "";
const SIMULATION_URL = process.env.SIMULATION_URL || "http://localhost:8101";
const FPS = Number(process.env.FPS || 20);
const MAX_DT = 0.5; // days; smaller steps = more accurate inner planets
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS || 200);
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });

const sessions = new Map();
let nextId = 1;

function callSimulation(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const t = process.hrtime.bigint();
    const req = http.request(new URL(path, SIMULATION_URL), { method, agent, timeout: 10000, headers: {
      "content-type": "application/json", "x-internal-token": INTERNAL_TOKEN,
      ...(data ? { "content-length": Buffer.byteLength(data) } : {}) } }, (res) => {
      let d = ""; res.on("data", (c) => (d += c));
      res.on("end", () => {
        metrics.observe(method, `simulation${path.split("?")[0]}`, res.statusCode, Number(process.hrtime.bigint() - t) / 1e9);
        try {
          const json = JSON.parse(d);
          res.statusCode < 400 ? resolve(json) : reject(new Error(json.error || `simulation ${res.statusCode}`));
        } catch { reject(new Error("bad response from simulation")); }
      });
    });
    req.on("timeout", () => req.destroy(new Error("simulation timeout")));
    req.on("error", reject);
    req.end(data);
  });
}

function emit(session, event) {
  const e = { ...event, session: session.id, user: session.user, sim_day: Math.round(session.t * 10) / 10, ts: Date.now() };
  events.publish("sim-events", e);
  send(session.ws, { type: "event", event: e });
}

function send(ws, msg) { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); }

const NUM_FIELDS = ["mass", "radius", "x", "y", "z", "vx", "vy", "vz"];
function cleanBody(b) {
  const out = { name: String(b.name || "").slice(0, 40), type: b.type || "planet", color: b.color || "#cccccc" };
  for (const f of NUM_FIELDS) if (b[f] !== undefined) out[f] = Number(b[f]);
  if (out.radius === undefined) out.radius = 3000;
  return out;
}

// ------------------------------------------------------------------ commands
async function handleCommand(session, msg) {
  switch (msg.type) {
    case "load": {
      const bodies = msg.preset ? (await callSimulation("GET", `/presets/${encodeURIComponent(msg.preset)}`)).bodies : msg.bodies;
      if (!Array.isArray(bodies) || !bodies.length) throw new Error("nothing to load");
      session.bodies = bodies.map(cleanBody); session.t = 0; session.trailReset = true;
      emit(session, { type: "loaded", source: msg.preset || "custom", bodies: bodies.length });
      break;
    }
    case "add": {
      const b = cleanBody(msg.body || {});
      if (!b.name) throw new Error("body needs a name");
      if (session.bodies.some((x) => x.name === b.name)) b.name = `${b.name}-${Math.floor(Math.random() * 1000)}`;
      session.bodies = [...session.bodies, b];
      emit(session, { type: "body-added", name: b.name, mass: b.mass });
      break;
    }
    case "update": {
      const b = session.bodies.find((x) => x.name === msg.name);
      if (!b) throw new Error(`no body named ${msg.name}`);
      const input = msg.changes || {};
      const changes = {};
      for (const [k, v] of Object.entries(input)) if (NUM_FIELDS.includes(k) || k === "color") changes[k] = k === "color" ? v : Number(v);
      const updated = { ...b, ...changes };
      if (input.velocityScale) { // "speed up / slow down" this body
        const s = Number(input.velocityScale);
        updated.vx *= s; updated.vy *= s; updated.vz *= s; changes.velocityScale = s;
      }
      // replace the object (not mutate) so an in-flight frame can tell it was edited
      session.bodies = session.bodies.map((x) => (x === b ? updated : x));
      emit(session, { type: "body-updated", name: b.name, changes });
      break;
    }
    case "remove":
      session.bodies = session.bodies.filter((x) => x.name !== msg.name);
      emit(session, { type: "body-removed", name: msg.name });
      break;
    case "play": session.running = true; break;
    case "pause": session.running = false; break;
    case "speed": session.daysPerSecond = Math.max(0.1, Math.min(3650, Number(msg.daysPerSecond) || 30)); break;
    case "collisions": session.collisions = !!msg.enabled; break;
    default: throw new Error(`unknown command ${msg.type}`);
  }
  sendFrame(session, []); // show the change straight away, even when paused
}

function sendFrame(session, frameEvents, computeMs) {
  send(session.ws, { type: "frame", t: session.t, running: session.running, daysPerSecond: session.daysPerSecond,
    bodies: session.bodies, events: frameEvents, compute_ms: computeMs, resetTrails: !!session.trailReset });
  session.trailReset = false;
}

// ------------------------------------------------------------------ simulation loop
async function tick(session) {
  if (!session.running || session.inFlight || !session.bodies.length) return;
  const daysPerFrame = session.daysPerSecond / FPS;
  const steps = Math.max(1, Math.ceil(daysPerFrame / MAX_DT));
  session.inFlight = true;
  const sent = session.bodies;
  try {
    const r = await callSimulation("POST", "/step", { bodies: sent, dt: daysPerFrame / steps, steps, collisions: session.collisions });
    // bodies added/changed while this frame was computing are kept
    if (session.bodies === sent) session.bodies = r.bodies;
    else session.bodies = mergeEdits(r.bodies, sent, session.bodies);
    session.t += r.elapsed_days;
    for (const ev of r.events) emit(session, ev);
    sendFrame(session, r.events, r.compute_ms);
  } catch (e) {
    send(session.ws, { type: "error", error: e.message });
  } finally { session.inFlight = false; }
}

function mergeEdits(stepped, before, now) {
  const beforeNames = new Set(before.map((b) => b.name));
  const steppedByName = new Map(stepped.map((b) => [b.name, b]));
  return now.map((b) => {
    const s = steppedByName.get(b.name);
    if (!beforeNames.has(b.name) || !s) return b; // newly added
    const edited = before.find((x) => x.name === b.name) !== b;
    return edited ? { ...s, ...b, x: s.x, y: s.y, z: s.z } : s;
  }).filter((b) => steppedByName.has(b.name) || !beforeNames.has(b.name));
}

// ------------------------------------------------------------------ servers
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const json = (s, b) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
  if (url.pathname === "/health") return json(200, { status: "ok", service: "realtime", sessions: sessions.size });
  if (url.pathname === "/metrics") {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end(metrics.render(`# TYPE realtime_active_sessions gauge\nrealtime_active_sessions ${sessions.size}\n`));
  }
  if (INTERNAL_TOKEN && req.headers["x-internal-token"] !== INTERNAL_TOKEN) return json(403, { error: "forbidden" });
  if (url.pathname === "/sessions") {
    return json(200, { pod: process.env.HOSTNAME || "local", active: sessions.size,
      sessions: [...sessions.values()].map((s) => ({ id: s.id, user: s.user, bodies: s.bodies.length,
        sim_days: Math.round(s.t), running: s.running, started: new Date(s.started).toISOString() })) });
  }
  json(404, { error: "no such endpoint" });
});

const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname !== "/stream" || (INTERNAL_TOKEN && req.headers["x-internal-token"] !== INTERNAL_TOKEN) || !req.headers["x-user-id"]) {
    return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  }
  if (sessions.size >= MAX_SESSIONS) return socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
  wss.handleUpgrade(req, socket, head, (ws) => {
    const session = { id: `${process.env.HOSTNAME || "local"}-${nextId++}`, user: req.headers["x-user-id"], ws,
      bodies: [], t: 0, running: false, daysPerSecond: 30, collisions: true, inFlight: false, started: Date.now() };
    sessions.set(session.id, session);
    session.timer = setInterval(() => tick(session), 1000 / FPS);
    send(ws, { type: "hello", session: session.id, fps: FPS });
    // commands run strictly one after another (a "load" must finish before the next edit applies)
    let queue = Promise.resolve();
    ws.on("message", (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return send(ws, { type: "error", error: "messages must be JSON" }); }
      queue = queue.then(() => handleCommand(session, msg)).catch((e) => send(ws, { type: "error", error: e.message }));
    });
    ws.on("close", () => { clearInterval(session.timer); sessions.delete(session.id); });
  });
});

events.init("realtime");
server.listen(PORT, () => console.log(`realtime listening on :${PORT} (events: ${events.mode()})`));
