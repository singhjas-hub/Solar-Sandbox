// End-to-end test of the whole system through the gateway.
// Usage:  node tests/e2e.mjs [http://localhost:8080]
// Needs Node 22+ (built-in fetch and WebSocket). Admin login uses ADMIN_USERNAME / ADMIN_PASSWORD.
const BASE = process.argv[2] || process.env.BASE_URL || "http://localhost:8080";
const ADMIN = { username: process.env.ADMIN_USERNAME || "admin", password: process.env.ADMIN_PASSWORD || "admin123" };
let passed = 0, failed = 0;

function check(name, cond, extra = "") {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name} ${extra}`); }
}

async function api(method, path, { token, body } = {}) {
  const res = await fetch(BASE + path, { method, headers: { "content-type": "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let data = null; try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

const user = { username: `tester_${Date.now() % 100000}`, password: "orbit123" };

console.log(`Testing ${BASE}\n-- auth & access control`);
check("health is public", (await api("GET", "/health")).status === 200);
check("API rejects missing token", (await api("GET", "/api/presets")).status === 401);
check("API rejects forged token", (await api("GET", "/api/presets", { token: "a.b.c" })).status === 401);
const reg = await api("POST", "/api/auth/register", { body: user });
check("register new user", reg.status === 201 && reg.data.token, JSON.stringify(reg.data));
check("duplicate username refused", (await api("POST", "/api/auth/register", { body: user })).status === 409);
check("wrong password refused", (await api("POST", "/api/auth/login", { body: { ...user, password: "nope" } })).status === 401);
const token = (await api("POST", "/api/auth/login", { body: user })).data.token;
check("login returns token", !!token);
check("/me shows user role", (await api("GET", "/api/auth/me", { token })).data.role === "user");
check("normal user blocked from admin stats", (await api("GET", "/api/admin/stats", { token })).status === 403);

console.log("-- simulation");
const presets = await api("GET", "/api/presets", { token });
check("list presets", presets.status === 200 && presets.data.presets.length >= 4);
const solar = await api("GET", "/api/presets/solar-system", { token });
check("load solar system preset (planets + asteroid belt)", ["Sun", "Earth", "Neptune", "Ceres"].every((n) => solar.data.bodies.some((b) => b.name === n)) && solar.data.bodies.length > 100);
const step = await api("POST", "/api/simulate/step", { token, body: { bodies: solar.data.bodies, dt: 0.5, steps: 730, include_energy: true } });
const earth = step.data.bodies.find((b) => b.name === "Earth");
check("step one year", step.status === 200 && Math.abs(Math.hypot(earth.x, earth.y) - 1) < 0.03);
check("invalid body rejected (422)", (await api("POST", "/api/simulate/step", { token, body: { bodies: [{ name: "x", mass: -5, x: 0, y: 0 }] } })).status === 422);

console.log("-- scenarios");
const created = await api("POST", "/api/scenarios", { token, body: { name: "Test system", description: "e2e", bodies: solar.data.bodies.slice(0, 3) } });
check("save scenario", created.status === 201, JSON.stringify(created.data));
const sid = created.data.id;
check("list my scenarios", (await api("GET", "/api/scenarios", { token })).data.scenarios.some((s) => s.id === sid));
check("load scenario", (await api("GET", `/api/scenarios/${sid}`, { token })).data.bodies.length === 3);
const other = (await api("POST", "/api/auth/register", { body: { username: user.username + "b", password: "orbit123" } })).data.token;
check("other user can't read private scenario", (await api("GET", `/api/scenarios/${sid}`, { token: other })).status === 403);
check("other user can't delete it", (await api("DELETE", `/api/scenarios/${sid}`, { token: other })).status === 403);
check("owner deletes scenario", (await api("DELETE", `/api/scenarios/${sid}`, { token })).status === 204);

console.log("-- realtime WebSocket stream");
const wsUrl = BASE.replace(/^http/, "ws") + "/api/stream";
const refused = await new Promise((resolve) => {
  const ws = new WebSocket(wsUrl + "?token=bad");
  ws.onopen = () => resolve(false); ws.onerror = () => resolve(true);
});
check("stream refuses bad token", refused);
const streamResult = await new Promise((resolve) => {
  const ws = new WebSocket(`${wsUrl}?token=${token}`);
  const seen = { frames: 0, added: false, maxT: 0 };
  const timer = setTimeout(() => { ws.close(); resolve(seen); }, 4000);
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.type === "hello") {
      ws.send(JSON.stringify({ type: "load", preset: "solar-system" }));
      ws.send(JSON.stringify({ type: "speed", daysPerSecond: 200 }));
      ws.send(JSON.stringify({ type: "play" }));
      setTimeout(() => ws.send(JSON.stringify({ type: "add", body: { name: "Comet X", type: "comet", mass: 1e-9, x: 3, y: 0, z: 0, vx: 0, vy: 0.005, vz: 0 } })), 500);
    }
    if (msg.type === "frame") { seen.frames++; seen.maxT = Math.max(seen.maxT, msg.t); if (msg.bodies.some((b) => b.name === "Comet X")) seen.added = true; }
    if (msg.type === "error") { seen.error = msg.error; }
  };
  ws.onerror = () => { clearTimeout(timer); resolve(seen); };
});
check("receives streamed frames", streamResult.frames > 20, JSON.stringify(streamResult));
check("simulated time advances", streamResult.maxT > 300, `t=${streamResult.maxT}`);
check("body added mid-run appears", streamResult.added);

console.log("-- live edits really change the physics");
// helper: open a stream, run some commands, collect frames for `ms`, then close
function liveRun(setup, ms) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${wsUrl}?token=${token}`);
    const frames = [];
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.type === "hello") setup((c) => ws.send(JSON.stringify(c)));
      if (msg.type === "frame") frames.push(msg);
    };
    setTimeout(() => { ws.close(); resolve(frames); }, ms);
  });
}
const earthDist = (f) => { const e = f.bodies.find((b) => b.name === "Earth"), s = f.bodies.find((b) => b.name === "Sun");
  return e && s ? Math.hypot(e.x - s.x, e.y - s.y, e.z - s.z) : NaN; };

let frames = await liveRun((send) => { send({ type: "load", preset: "solar-system" }); send({ type: "speed", daysPerSecond: 300 });
  send({ type: "update", name: "Sun", changes: { mass: 0.1 } }); send({ type: "play" }); }, 3000);
let last = frames[frames.length - 1];
check("shrinking the Sun to 10% lets Earth fly away", earthDist(last) > 3, `Earth at ${earthDist(last).toFixed(2)} AU after ${last && last.t.toFixed(0)} days`);

frames = await liveRun((send) => { send({ type: "load", preset: "solar-system" }); send({ type: "speed", daysPerSecond: 150 });
  send({ type: "play" }); // change Earth's mass and Jupiter's mass while the simulation is already running
  setTimeout(() => send({ type: "update", name: "Jupiter", changes: { mass: 0.5 } }), 800); }, 3500);
last = frames[frames.length - 1];
const jup = last.bodies.find((b) => b.name === "Jupiter");
check("mid-run mass change sticks", jup && Math.abs(jup.mass - 0.5) < 1e-9, JSON.stringify(jup && jup.mass));

frames = await liveRun((send) => { send({ type: "load", preset: "solar-system" }); send({ type: "speed", daysPerSecond: 200 }); send({ type: "play" });
  setTimeout(() => send({ type: "update", name: "Earth", changes: { velocityScale: 1.3 } }), 700); }, 3500);
const dists = frames.map(earthDist).filter(Number.isFinite);
check("speeding Earth up 30% stretches its orbit", Math.max(...dists) > 1.6, `max distance ${Math.max(...dists).toFixed(2)} AU`);

const flyby = await api("GET", "/api/presets/rogue-planet?variant=flyby", { token });
frames = await liveRun((send) => { send({ type: "load", bodies: flyby.data.bodies }); send({ type: "speed", daysPerSecond: 400 }); send({ type: "play" }); }, 4500);
last = frames[frames.length - 1];
const ed = frames.map(earthDist).filter(Number.isFinite);
check("rogue planet pushes Earth off its circular orbit", Math.max(...ed) - Math.min(...ed.slice(-15)) > 0.25 || Math.max(...ed) > 1.25,
  `Earth distance ranged ${Math.min(...ed).toFixed(2)}-${Math.max(...ed).toFixed(2)} AU over ${last && last.t.toFixed(0)} days`);

frames = await liveRun((send) => { send({ type: "load", bodies: [
  { name: "A", type: "planet", mass: 1e-3, radius: 8e6, x: -0.3, y: 0, z: 0, vx: 0.02, vy: 0, vz: 0 },
  { name: "B", type: "planet", mass: 1e-3, radius: 8e6, x: 0.3, y: 0, z: 0, vx: -0.02, vy: 0, vz: 0 }] });
  send({ type: "speed", daysPerSecond: 20 }); send({ type: "play" }); }, 2500);
last = frames[frames.length - 1];
check("head-on collision merges the two bodies", last && last.bodies.length === 1 && Math.abs(last.bodies[0].mass - 2e-3) < 1e-9);

// switching scenario while running must not mix the old scenario's positions into the new one
frames = await liveRun((send) => { send({ type: "load", preset: "rogue-star" }); send({ type: "speed", daysPerSecond: 300 }); send({ type: "play" });
  for (let i = 1; i <= 6; i++) setTimeout(() => send({ type: "load", preset: "solar-system" }), i * 230); }, 3200);
const mercury = frames.slice(-10).map((f) => { const m = f.bodies.find((b) => b.name === "Mercury"), sun = f.bodies.find((b) => b.name === "Sun");
  return m && sun ? Math.hypot(m.x - sun.x, m.y - sun.y) : NaN; });
check("reloading scenarios mid-run keeps orbits intact", mercury.length && mercury.every((d) => Math.abs(d - 0.387) < 0.02), mercury.map((d) => d.toFixed(3)).join(","));

frames = await liveRun((send) => { send({ type: "load", preset: "solar-system" }); send({ type: "speed", daysPerSecond: 40 }); send({ type: "play" });
  setTimeout(() => send({ type: "launch", target: "Mars", travelDays: 30, radiusKm: 40 }), 500); }, 3500);
const marsHit = frames.flatMap((f) => f.events).find((e) => e.type === "collision" && e.survivor === "Mars");
check("launched asteroid hits its target", !!marsHit, marsHit ? `${marsHit.impact_speed_kms} km/s` : "no impact seen");

frames = await liveRun((send) => { send({ type: "load", preset: "asteroid-impact" }); send({ type: "speed", daysPerSecond: 120 }); send({ type: "play" }); }, 3000);
const earthHit = frames.flatMap((f) => f.events).find((e) => e.type === "collision" && e.absorbed === "Impactor");
check("asteroid-impact preset hits Earth", earthHit && earthHit.survivor === "Earth", JSON.stringify(earthHit || null));

frames = await liveRun((send) => { send({ type: "load", preset: "asteroid-impact" }); send({ type: "speed", daysPerSecond: 120 }); send({ type: "play" }); }, 3500);
const debrisFrame = frames.find((f) => f.bodies.some((b) => b.type === "debris"));
check("asteroid impact throws debris off Earth", !!debrisFrame, debrisFrame ? `${debrisFrame.bodies.filter((b) => b.type === "debris").length} debris pieces` : "none");

frames = await liveRun((send) => { send({ type: "load", preset: "small-black-hole" }); send({ type: "speed", daysPerSecond: 40 }); send({ type: "play" }); }, 4000);
const shred = frames.flatMap((f) => f.events).find((e) => e.type === "tidal-disruption" && e.body === "Earth");
const lastF = frames[frames.length - 1];
check("small black hole spaghettifies Earth", !!shred && lastF.bodies.filter((b) => b.name.startsWith("Earth fragment")).length >= 10,
  shred ? `torn apart ${shred.tidal_radius_au.toFixed(3)} AU from the hole` : "no disruption");

frames = await liveRun((send) => { send({ type: "load", preset: "supermassive-black-hole" }); send({ type: "speed", daysPerSecond: 2 }); send({ type: "play" }); }, 3500);
const swallowed = new Set(frames.flatMap((f) => f.events).filter((e) => e.horizon).map((e) => e.absorbed));
check("supermassive black hole swallows planets whole", swallowed.has("Earth") && swallowed.has("Sun") &&
  !frames.flatMap((f) => f.events).some((e) => e.type === "tidal-disruption"), [...swallowed].filter((n) => !n.startsWith("Belt")).join(", "));
frames = await liveRun((send) => { send({ type: "load", preset: "supermassive-black-hole" }); }, 800);
check("scenario sets its own slow-motion speed", frames.length && frames[frames.length - 1].daysPerSecond === 0.25);

console.log("-- AI agent");
const agentState = { day: 10, days_per_second: 30, bodies: [{ name: "Sun", type: "star", mass_earths: 333000, distance_au: 0 },
  { name: "Mars", type: "planet", mass_earths: 0.107, distance_au: 1.52, orbit: "round" }] };
let chat = await api("POST", "/api/agent/chat", { token, body: { message: "make the Sun twice as heavy", state: agentState } });
check("agent turns English into a simulation action", chat.status === 200 && chat.data.actions.some((a) => a.action === "change_mass" && a.name === "Sun" && a.factor === 2),
  JSON.stringify(chat.data));
chat = await api("POST", "/api/agent/chat", { token, body: { message: "throw a 300 km asteroid at Mars", state: agentState } });
check("agent can launch asteroids", chat.data.actions.some((a) => a.action === "launch_asteroid" && a.target === "Mars" && a.radius_km === 300));
chat = await api("POST", "/api/agent/chat", { token, body: { message: "which planet is closest to the sun?", state: agentState } });
check("agent answers questions about the simulation", chat.data.actions.length === 0 && chat.data.reply.includes("Mars"));
check("agent requires login", (await api("POST", "/api/agent/chat", { body: { message: "hi" } })).status === 401);
const sunRogue = await api("GET", "/api/presets/rogue-planet?variant=sun", { token });
frames = await liveRun((send) => { send({ type: "load", bodies: sunRogue.data.bodies }); send({ type: "speed", daysPerSecond: 150 }); send({ type: "play" }); }, 3500);
const rogueHit = frames.flatMap((f) => f.events).find((e) => e.absorbed === "Rogue");
check("rogue planet's 'into the Sun' variant hits the Sun", rogueHit && rogueHit.survivor === "Sun", JSON.stringify(rogueHit || null));

console.log("-- outage demo: services going down and coming back");
const adminTok = (await api("POST", "/api/auth/login", { body: ADMIN })).data?.token;
const chaos = (service, mode, scope = "all") => api("POST", "/api/admin/chaos", { token: adminTok, body: { service, mode, scope } });
check("normal user can't break services", (await api("POST", "/api/admin/chaos", { token, body: { service: "simulation", mode: "down" } })).status === 403);
const st = await api("GET", "/api/admin/chaos", { token: adminTok });
check("chaos status lists every service", st.status === 200 && ["simulation", "scenarios", "realtime", "stats", "agent"].every((s) => st.data[s] && st.data[s].length >= 1));

await chaos("scenarios", "down");
check("scenarios down -> saving fails with 503", (await api("GET", "/api/scenarios", { token })).status === 503);
check("...but physics keeps working", (await api("GET", "/api/presets", { token })).status === 200);
await chaos("scenarios", "normal");
check("scenarios restored", (await api("GET", "/api/scenarios", { token })).status === 200);

const statusMsgs = [], backupFrames = [];
await new Promise((resolve) => {
  const ws = new WebSocket(`${wsUrl}?token=${token}`);
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.type === "hello") { ws.send(JSON.stringify({ type: "load", preset: "solar-system" })); ws.send(JSON.stringify({ type: "play" }));
      setTimeout(() => chaos("simulation", "down"), 600); setTimeout(() => chaos("simulation", "normal"), 2600); }
    if (msg.type === "status") statusMsgs.push(msg);
    if (msg.type === "frame" && msg.backup) backupFrames.push(msg);
  };
  setTimeout(() => { ws.close(); resolve(); }, 4200);
});
check("simulation down -> planets keep moving on backup physics", backupFrames.length >= 10 && backupFrames.at(-1).t > backupFrames[0].t,
  `${backupFrames.length} backup frames`);
check("simulation down -> browser told physics is unavailable", statusMsgs.some((m) => m.service === "simulation" && !m.ok));
check("simulation restored -> browser told it's back", statusMsgs.some((m) => m.service === "simulation" && m.ok));

await chaos("stats", "down");
check("stats down -> admin stats unavailable", (await api("GET", "/api/admin/stats", { token: adminTok })).status === 503);
check("...but users can still use the app", (await api("GET", "/api/presets", { token })).status === 200);
await chaos("stats", "normal");

await chaos("agent", "down");
check("agent down -> chat fails with 503", (await api("POST", "/api/agent/chat", { token, body: { message: "pause", state: agentState } })).status === 503);
check("...but the simulation keeps working", (await api("GET", "/api/presets", { token })).status === 200);
await chaos("agent", "normal");

await chaos("realtime", "down");
const wsRefused = await new Promise((resolve) => { const ws = new WebSocket(`${wsUrl}?token=${token}`); ws.onopen = () => { ws.close(); resolve(false); }; ws.onerror = () => resolve(true); });
check("realtime down -> live stream refused", wsRefused);
check("...but saved scenarios still work", (await api("GET", "/api/scenarios", { token })).status === 200);
await chaos("realtime", "normal");
const wsBack = await new Promise((resolve) => { const ws = new WebSocket(`${wsUrl}?token=${token}`); ws.onopen = () => { ws.close(); resolve(true); }; ws.onerror = () => resolve(false); });
check("realtime restored -> live stream works again", wsBack);
// the browser ran on its own meanwhile and hands its state back: the session continues, it doesn't restart
const resumedT = await new Promise((resolve) => {
  const ws = new WebSocket(`${wsUrl}?token=${token}`);
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.type === "hello") ws.send(JSON.stringify({ type: "load", bodies: [{ name: "Sun", mass: 1, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, radius: 696000, type: "star" },
      { name: "Earth", mass: 3e-6, x: 1, y: 0, z: 0, vx: 0, vy: 0.0172, vz: 0, radius: 6371, type: "planet" }], t: 512, resume: true }));
    if (msg.type === "frame") { ws.close(); resolve(msg.t); }
  };
  setTimeout(() => resolve(null), 3000);
});
check("reconnecting browser resumes at its own time", resumedT === 512, String(resumedT));

console.log("-- central logging");
const traceId = `e2e-trace-${Date.now() % 100000}`;
let resp = await fetch(BASE + "/api/scenarios", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-request-id": traceId },
  body: JSON.stringify({ name: "Logged scenario", bodies: [{ name: "Sun", mass: 1, x: 0, y: 0 }] }) });
check("gateway returns the request id", resp.headers.get("x-request-id") === traceId);
resp = await fetch(BASE + "/api/presets", { headers: { authorization: `Bearer ${token}` } });
check("every response gets a request id", /^[\w.-]+$/.test(resp.headers.get("x-request-id") || ""));
await api("POST", "/api/auth/login", { body: { username: user.username, password: "definitely-wrong" } });
await new Promise((r) => setTimeout(r, 2500)); // logs are shipped to the collector in batches every second
const adminT = (await api("POST", "/api/auth/login", { body: ADMIN })).data.token;
check("normal users can't read logs", (await api("GET", "/api/admin/logs", { token })).status === 403);
const traced = await api("GET", `/api/admin/logs?request_id=${traceId}`, { token: adminT });
const tracedServices = new Set(traced.data.logs.map((e) => e.service));
check("one request can be followed across services", tracedServices.has("gateway") && tracedServices.has("scenarios"), [...tracedServices].join(", "));
const failedLogins = await api("GET", `/api/admin/logs?q=failed%20login&level=warn`, { token: adminT });
check("failed logins are logged as warnings", failedLogins.data.logs.some((e) => e.level === "warn" && e.msg.includes(user.username)));
const errorsOnly = await api("GET", "/api/admin/logs?level=error&limit=500", { token: adminT });
check("level filter works", errorsOnly.data.logs.every((e) => e.level === "error"));
const leaked = await api("GET", "/api/admin/logs?q=definitely-wrong&limit=1000", { token: adminT });
const leaked2 = await api("GET", `/api/admin/logs?q=${user.password}&limit=1000`, { token: adminT });
check("passwords never appear in the logs", leaked.data.count === 0 && leaked2.data.count === 0);
const all = await api("GET", "/api/admin/logs?limit=1000", { token: adminT });
check("logs arrive from every service", ["gateway", "realtime", "simulation", "scenarios", "agent", "stats"].every((sv) => all.data.counts[sv]),
  Object.keys(all.data.counts).join(", "));

console.log("-- admin usage statistics");
const adminToken = (await api("POST", "/api/auth/login", { body: ADMIN })).data?.token;
check("admin login", !!adminToken);
await new Promise((r) => setTimeout(r, 1500)); // let usage events flow through Kafka
const stats = await api("GET", "/api/admin/stats", { token: adminToken });
check("admin stats available", stats.status === 200 && stats.data.total_requests > 10, JSON.stringify(stats.data).slice(0, 200));
const step_ep = stats.data.endpoints?.find((e) => e.endpoint === "POST /api/simulate/step");
check("per-endpoint latency recorded", step_ep && step_ep.count >= 2 && step_ep.p95_ms > 0);
const ev = await api("GET", "/api/admin/events?limit=500", { token: adminToken });
check("simulation events recorded", ev.status === 200 && ev.data.events.some((e) => e.type === "body-added"));
const health = await api("GET", "/api/admin/health", { token: adminToken });
check("all services healthy", Object.values(health.data).every((s) => s.up), JSON.stringify(health.data));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
