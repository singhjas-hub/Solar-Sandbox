process.env.SERVICE_NAME = process.env.SERVICE_NAME || "realtime"; // used by the logger
// Realtime service: one live simulation session per WebSocket connection.
// It keeps the session state (bodies, time, speed), asks the stateless simulation
// service to advance it ~20 times a second, and streams the frames to the browser.
// Commands from the browser (add a planet, change a mass...) are applied between frames.
const http = require("http");
const { URL } = require("url");
const { WebSocketServer } = require("ws");
const events = require("./events");
const chaos = require("./chaos");
const { backupStep } = require("./backup-physics");
const log = require("./logger");
const metrics = require("./metrics")("realtime");

const PORT = Number(process.env.PORT || 8104);
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN || "";
const SIMULATION_URL = process.env.SIMULATION_URL || "http://localhost:8101";
const FPS = Number(process.env.FPS || 20);
const MAX_DT = 0.5; // days; smaller steps = more accurate inner planets
// Physics time allowed per frame. A heavy scene at a very high speed would need more than one frame's
// worth of time and the stream would stutter, so we simulate fewer days per frame instead: the motion
// stays smooth and the browser shows the speed actually reached.
const FRAME_BUDGET_MS = Number(process.env.FRAME_BUDGET_MS || 40);
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS || 200);
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });

const sessions = new Map();
let nextId = 1;

function callSimulation(method, path, body, rid) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const t = process.hrtime.bigint();
    const req = http.request(new URL(path, SIMULATION_URL), { method, agent, timeout: 10000, headers: {
      "content-type": "application/json", "x-internal-token": INTERNAL_TOKEN, ...(rid ? { "x-request-id": rid } : {}),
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

// Try twice: with several simulation replicas, a retry usually lands on a healthy one,
// so one replica going down is invisible to users.
async function callSimulationWithRetry(method, path, body, rid) {
  try { return await callSimulation(method, path, body, rid); }
  catch (first) {
    log.debug(`simulation call failed, retrying: ${first.message}`, { request_id: rid, path });
    await new Promise((r) => setTimeout(r, 50));
    return callSimulation(method, path, body, rid);
  }
}

// Collision size the browser draws each body at (same formula as frontend visualRadius at 1x), in AU
function visibleHitRadius(b) {
  if (b.type === "fragment" || b.type === "debris") return undefined; // tiny: real size
  const mult = b.type === "star" ? 2.5 : b.type === "blackhole" ? 1.6 : 1;
  const drawn = Math.max(0.05, (0.08 + 0.12 * Math.log10((b.radius || 1000) / 1000 + 1)) * mult) / 10;
  return Math.max(drawn, (b.radius || 0) / 1.495978707e8); // a supermassive black hole is drawn at its real horizon size
}

// Debris and fragments pile up; keep the newest few hundred so frames stay small and fast
const MAX_PIECES = 220;
function prunePieces(bodies) {
  const pieces = bodies.filter((b) => b.type === "debris" || b.type === "fragment");
  if (pieces.length <= MAX_PIECES) return bodies;
  const drop = new Set(pieces.slice(0, pieces.length - MAX_PIECES).map((b) => b.name));
  return bodies.filter((b) => !drop.has(b.name));
}
const quiet = (ev) => ev.type === "collision" && (["fragment", "debris"].includes(ev.absorbed_type) || ev.absorbed.startsWith("Belt-"));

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
      const preset = msg.preset ? await callSimulationWithRetry("GET", `/presets/${encodeURIComponent(msg.preset)}`, null, session.rid) : null;
      const bodies = preset ? preset.bodies : msg.bodies;
      if (!Array.isArray(bodies) || !bodies.length) throw new Error("nothing to load");
      // A preset can pick its own playback speed (e.g. slow motion for the supermassive black hole).
      // Remember the user's speed, and give it back when they load something without its own speed.
      if (preset && preset.speed) {
        if (!session.presetSpeed) session.userSpeed = session.daysPerSecond;
        session.daysPerSecond = preset.speed; session.presetSpeed = true;
      } else if (session.presetSpeed) {
        session.daysPerSecond = session.userSpeed || 30; session.presetSpeed = false;
      }
      session.bodies = bodies.map(cleanBody); session.trailReset = true;
      // a browser that kept running on its own while this service was down hands back its state and time
      session.t = !preset && Number.isFinite(msg.t) ? msg.t : 0;
      if (!preset && msg.resume) session.trailReset = false;
      session.epoch++; // any frame still being computed belongs to the old scenario: drop it
      session.msPerDay = 0; // a new scene: learn its cost again
      log.info(`loaded ${msg.preset || "custom scenario"} (${bodies.length} bodies)`, { request_id: session.rid, user: session.user, event: "load" });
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
    case "speed": // the user chose a speed: it is theirs now, even inside a slow-motion preset
      session.daysPerSecond = Math.max(0.1, Math.min(3650, Number(msg.daysPerSecond) || 30));
      session.presetSpeed = false; session.userSpeed = session.daysPerSecond; break;
    case "collisions": // mode: "visible" (what you see touching collides), "real" (true sizes) or "off"
      session.collisionMode = msg.mode || (msg.enabled === false ? "off" : "visible");
      break;
    case "launch": { // throw an asteroid that is aimed to hit `target` after `travelDays`
      if (!session.bodies.some((b) => b.name === msg.target)) throw new Error(`no body named ${msg.target}`);
      const radiusKm = Math.max(1, Math.min(2000, Number(msg.radiusKm) || 30));
      const massMsun = (4 / 3) * Math.PI * (radiusKm * 1000) ** 3 * 2500 / 1.989e30; // rock, 2500 kg/m3
      const name = `Asteroid ${Math.floor(Math.random() * 9000) + 1000}`;
      while (session.inFlight) await new Promise((r) => setTimeout(r, 5)); // aim from the current state
      session.inFlight = true; // hold the simulation still while aiming
      try {
        const travel = Math.max(5, Math.min(400, Number(msg.travelDays) || 40));
        const speed = Math.max(1, Math.min(80, Number(msg.speedKms) || 20)) * 86400 / 1.495978707e8; // km/s -> AU/day
        const r = await callSimulationWithRetry("POST", "/aim", { bodies: session.bodies, target: msg.target, travel_days: travel, speed,
          impactor: { name, type: "asteroid", mass: massMsun, radius: radiusKm, color: "#c9b8a0", x: 0, y: 0 } }, session.rid);
        log.info(`${session.user} launched a ${radiusKm} km asteroid at ${msg.target}`, { request_id: session.rid, user: session.user, event: "launch", travel_days: travel });
        session.bodies = [...session.bodies, cleanBody(r.body)];
        emit(session, { type: "launched", name, target: msg.target, impact_in_days: travel, radius_km: radiusKm });
      } finally { session.inFlight = false; }
      break;
    }
    default: throw new Error(`unknown command ${msg.type}`);
  }
  sendFrame(session, []); // show the change straight away, even when paused
}

function sendFrame(session, frameEvents, computeMs, backup = false) {
  send(session.ws, { type: "frame", t: session.t, running: session.running, daysPerSecond: session.daysPerSecond,
    effectiveDps: session.effectiveDps, backup,
    bodies: session.bodies, events: frameEvents, compute_ms: computeMs, resetTrails: !!session.trailReset });
  session.trailReset = false;
}

// ------------------------------------------------------------------ simulation loop
async function tick(session) {
  if (!session.running || session.inFlight || !session.bodies.length) return;
  let daysPerFrame = session.daysPerSecond / FPS;
  if (session.msPerDay) daysPerFrame = Math.min(daysPerFrame, Math.max(MAX_DT, FRAME_BUDGET_MS / session.msPerDay));
  const steps = Math.max(1, Math.ceil(daysPerFrame / MAX_DT));
  session.inFlight = true;
  const sent = session.bodies, epoch = session.epoch;
  // while the physics service is down, keep the planets moving on the backup physics and only check
  // once a second whether the real service is back (instead of hammering it 20 times a second)
  if (!session.physicsOk && Date.now() < session.nextProbe) {
    runBackup(session, session.daysPerSecond / FPS);
    session.inFlight = false;
    return;
  }
  try {
    await chaos.delay();
    const payload = session.collisionMode === "visible" ? sent.map((b) => ({ ...b, hit_radius: visibleHitRadius(b) })) : sent;
    const r = await callSimulationWithRetry("POST", "/step", { bodies: payload, dt: daysPerFrame / steps, steps,
      collisions: session.collisionMode !== "off", effects: session.collisionMode !== "off" }, `${session.rid}-f${++session.frames}`);
    r.bodies = prunePieces(r.bodies);
    if (session.epoch !== epoch) return; // a new scenario was loaded meanwhile
    // bodies added/changed while this frame was computing are kept
    if (session.bodies === sent) session.bodies = r.bodies;
    else session.bodies = mergeEdits(r.bodies, sent, session.bodies);
    session.t += r.elapsed_days;
    // learn how expensive this scene is (ms of physics per simulated day), smoothed over a few frames
    const perDay = r.compute_ms / Math.max(1e-6, Math.abs(r.elapsed_days));
    session.msPerDay = session.msPerDay ? session.msPerDay * 0.7 + perDay * 0.3 : perDay;
    session.effectiveDps = Math.round(r.elapsed_days * FPS * 10) / 10;
    for (const ev of r.events) if (!quiet(ev)) emit(session, ev); // the browser still gets every event in the frame
    if (!session.physicsOk) { // simulation came back: tell the browser once
      log.info(`physics service back after ${Date.now() - session.physicsDownSince} ms`, { request_id: session.rid, event: "recovered" });
      send(session.ws, { type: "status", service: "simulation", ok: true, down_ms: Date.now() - session.physicsDownSince });
      session.physicsOk = true;
    }
    sendFrame(session, r.events, r.compute_ms);
  } catch (e) {
    if (session.physicsOk) { // tell the browser once, not 20 times a second
      session.physicsOk = false; session.physicsDownSince = Date.now();
      log.error(`physics service unavailable, switching to backup physics: ${e.message}`, { request_id: session.rid, event: "outage" });
      send(session.ws, { type: "status", service: "simulation", ok: false, backup: true, error: e.message });
      emit(session, { type: "service-outage", service: "simulation", error: e.message });
    }
    session.nextProbe = Date.now() + 1000;
    if (session.epoch === epoch && session.bodies === sent) runBackup(session, daysPerFrame);
  } finally { session.inFlight = false; }
}

// Graceful degradation: gravity only (no collisions or black-hole tides), computed right here
function runBackup(session, days) {
  const r = backupStep(session.bodies, days);
  session.bodies = r.bodies;
  session.t += r.elapsed;
  session.effectiveDps = Math.round(r.elapsed * FPS * 10) / 10;
  sendFrame(session, [], 0, true);
}

// A frame was computing while the user edited something: take the stepped state and re-apply
// only the fields the user actually changed (e.g. the new mass), nothing else.
function mergeEdits(stepped, before, now) {
  const beforeByName = new Map(before.map((b) => [b.name, b]));
  const steppedByName = new Map(stepped.map((b) => [b.name, b]));
  const merged = now.map((b) => {
    const s = steppedByName.get(b.name), old = beforeByName.get(b.name);
    if (!old || !s) return b; // newly added
    if (old === b) return s;  // untouched
    const changed = {};
    for (const k of Object.keys(b)) if (b[k] !== old[k]) changed[k] = b[k];
    return { ...s, ...changed };
  }).filter((b) => steppedByName.has(b.name) || !beforeByName.has(b.name));
  // bodies the physics just created (impact debris, tidal fragments)
  const have = new Set(merged.map((b) => b.name));
  for (const b of stepped) if (!beforeByName.has(b.name) && !have.has(b.name)) merged.push(b);
  return merged;
}

// ------------------------------------------------------------------ servers
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const json = (s, b) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
  if (url.pathname === "/chaos") return chaos.handle(req, res, INTERNAL_TOKEN, "realtime");
  if (chaos.isDown() && url.pathname !== "/metrics") return json(503, { error: "realtime is down (simulated outage)" });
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
  if (sessions.size >= MAX_SESSIONS || chaos.isDown()) return socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
  wss.handleUpgrade(req, socket, head, (ws) => {
    const session = { id: `${process.env.HOSTNAME || "local"}-${nextId++}`, user: req.headers["x-user-id"], ws,
      bodies: [], t: 0, running: false, daysPerSecond: 30, collisionMode: "visible", inFlight: false, started: Date.now(),
      physicsOk: true, physicsDownSince: 0, epoch: 0 };
    session.rid = req.headers["x-request-id"] || `ws-${session.id}`; // ties this session's logs together
    session.frames = 0;
    sessions.set(session.id, session);
    log.info(`live session opened for ${session.user}`, { request_id: session.rid, user: session.user, event: "session-open", sessions: sessions.size });
    session.timer = setInterval(() => tick(session), 1000 / FPS);
    send(ws, { type: "hello", session: session.id, fps: FPS });
    // commands run strictly one after another (a "load" must finish before the next edit applies)
    let queue = Promise.resolve();
    ws.on("message", (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return send(ws, { type: "error", error: "messages must be JSON" }); }
      queue = queue.then(() => handleCommand(session, msg)).catch((e) => {
        log.warn(`command "${msg.type}" failed: ${e.message}`, { request_id: session.rid, user: session.user });
        send(ws, { type: "error", error: e.message });
      });
    });
    ws.on("close", () => {
      clearInterval(session.timer); sessions.delete(session.id);
      log.info(`live session closed for ${session.user}`, { request_id: session.rid, user: session.user, event: "session-close",
        minutes: +((Date.now() - session.started) / 60000).toFixed(1), frames: session.frames });
    });
  });
});

// simulated crash: drop every live connection (browsers will try to reconnect)
chaos.onChange((mode) => {
  if (mode === "down") for (const s of sessions.values()) s.ws.close(1012, "realtime service down");
});

events.init("realtime");
server.listen(PORT, () => log.info(`realtime listening on :${PORT}`, { events: events.mode() }));
