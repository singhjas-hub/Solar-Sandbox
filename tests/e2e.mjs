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
check("load solar system preset", solar.data.bodies.length === 9);
const step = await api("POST", "/api/simulate/step", { token, body: { bodies: solar.data.bodies, dt: 1, steps: 365, include_energy: true } });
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

console.log("-- admin usage statistics");
const adminToken = (await api("POST", "/api/auth/login", { body: ADMIN })).data?.token;
check("admin login", !!adminToken);
await new Promise((r) => setTimeout(r, 1500)); // let usage events flow through Kafka
const stats = await api("GET", "/api/admin/stats", { token: adminToken });
check("admin stats available", stats.status === 200 && stats.data.total_requests > 10, JSON.stringify(stats.data).slice(0, 200));
const step_ep = stats.data.endpoints?.find((e) => e.endpoint === "POST /api/simulate/step");
check("per-endpoint latency recorded", step_ep && step_ep.count >= 2 && step_ep.p95_ms > 0);
const ev = await api("GET", "/api/admin/events", { token: adminToken });
check("simulation events recorded", ev.status === 200 && ev.data.events.some((e) => e.type === "body-added"));
const health = await api("GET", "/api/admin/health", { token: adminToken });
check("all services healthy", Object.values(health.data).every((s) => s.up), JSON.stringify(health.data));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
