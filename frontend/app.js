// Solar Sandbox frontend: Three.js 360° view + controls.
// Talks only to the gateway: REST under /api and a WebSocket at /api/stream.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CSS2DRenderer, CSS2DObject } from "three/addons/renderers/CSS2DRenderer.js";
import { createSky } from "./sky.js";
import { buildBodyModel } from "./bodies.js";

const G = 2.959122082855911e-4;      // AU^3 / (Msun day^2), same as the physics service
const EARTH_MASS = 3.003e-6;          // in solar masses
const AU = 10;                        // scene units per AU
const TRAIL_POINTS = 600;
const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------------ API helpers
const auth = { token: localStorage.getItem("token"), username: localStorage.getItem("username"), role: localStorage.getItem("role") };

async function api(method, path, body) {
  const res = await fetch(path, { method, headers: { "content-type": "application/json",
    ...(auth.token ? { authorization: `Bearer ${auth.token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (res.status === 401 && path !== "/api/auth/login") { logout(); throw new Error("session expired, please log in again"); }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new Error((data && data.error) || `request failed (${res.status})`);
  return data;
}

function toast(text, ms = 4500) {
  const el = document.createElement("div");
  el.className = "toast"; el.textContent = text;
  $("toasts").appendChild(el);
  setTimeout(() => el.remove(), ms);
}

// ------------------------------------------------------------------ three.js scene
const renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
$("scene").appendChild(renderer.domElement);
const labelRenderer = new CSS2DRenderer();
labelRenderer.setSize(innerWidth, innerHeight);
Object.assign(labelRenderer.domElement.style, { position: "absolute", top: "0", pointerEvents: "none" });
$("scene").appendChild(labelRenderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 0.01, 1e6);
camera.position.set(0, 22, 85);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.minDistance = 0.5;
controls.maxDistance = 6000;

scene.add(new THREE.AmbientLight(0xffffff, 0.07));
const sky = createSky(scene);

addEventListener("resize", () => {
  camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight); labelRenderer.setSize(innerWidth, innerHeight);
});

// physics uses z as "up" out of the orbital plane; three.js uses y as up
const toScene = (b, v = new THREE.Vector3()) => v.set(b.x * AU, b.z * AU, -b.y * AU);

function visualRadius(b) {
  const base = 0.08 + 0.12 * Math.log10(b.radius / 1000 + 1);
  const mult = b.type === "star" ? 2.5 : b.type === "blackhole" ? 1.6 : 1;
  return Math.max(0.05, base * mult) * Number($("size").value);
}

// ------------------------------------------------------------------ bodies in the scene
const visuals = new Map(); // name -> { group, mesh, label, trail, prev, curr }
const state = { ws: null, t: 0, running: false, preset: "solar-system" };
let selected = null, following = false; // declared before the render loop starts
let lastBodies = [];
let frameTime = 0, frameInterval = 50;

function makeVisual(b) {
  const model = buildBodyModel(b);
  const group = model.root;
  const div = document.createElement("div"); div.className = "label"; div.textContent = b.name;
  const label = new CSS2DObject(div);
  group.add(label);

  const trailGeo = new THREE.BufferGeometry();
  trailGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(TRAIL_POINTS * 3), 3));
  trailGeo.setDrawRange(0, 0);
  const trail = new THREE.Line(trailGeo, new THREE.LineBasicMaterial({ color: b.type === "star" ? "#ffcc66" : b.color, transparent: true, opacity: 0.4 }));
  trail.frustumCulled = false;
  scene.add(group, trail);
  return { group, model, mesh: model.mesh, label, trail, count: 0, prev: toScene(b), curr: toScene(b), body: b };
}

function resizeVisual(v) {
  const r = visualRadius(v.body);
  v.model.tiltGroup.scale.setScalar(r);
  v.label.position.set(0, r * 1.35 + 0.15, 0);
  if (v.group.userData.tail) v.group.userData.tail.scale.setScalar(r);
}

function removeVisual(name) {
  const v = visuals.get(name);
  if (!v) return;
  scene.remove(v.group, v.trail);
  v.label.element.remove();
  v.trail.geometry.dispose();
  v.model.dispose();
  visuals.delete(name);
  if (selected === name) selectBody(null);
}

function pushTrail(v, p) {
  const arr = v.trail.geometry.attributes.position.array;
  if (v.count < TRAIL_POINTS) { arr.set([p.x, p.y, p.z], v.count * 3); v.count++; }
  else { arr.copyWithin(0, 3); arr.set([p.x, p.y, p.z], (TRAIL_POINTS - 1) * 3); }
  v.trail.geometry.setDrawRange(0, v.count);
  v.trail.geometry.attributes.position.needsUpdate = true;
}

function applyFrame(msg) {
  const now = performance.now();
  frameInterval = Math.min(200, Math.max(20, now - frameTime || 50));
  frameTime = now;
  const names = new Set(msg.bodies.map((b) => b.name));
  for (const name of [...visuals.keys()]) if (!names.has(name)) removeVisual(name);
  for (const b of msg.bodies) {
    let v = visuals.get(b.name);
    if (!v) { v = makeVisual(b); visuals.set(b.name, v); }
    if (msg.resetTrails) { v.count = 0; v.wasBound = undefined; v.boundFrames = 0; }
    v.prev.copy(v.group.position.lengthSq() ? v.group.position : toScene(b));
    toScene(b, v.curr);
    v.body = b;
    resizeVisual(v);
    if (msg.running && $("trails").checked) pushTrail(v, v.curr);
  }
  lastBodies = msg.bodies;
  checkEscapes(msg);
  state.t = msg.t; state.running = msg.running;
  $("sim-time").textContent = formatTime(msg.t);
  $("btn-play").textContent = msg.running ? "Pause" : "Play";
  if (selected) updateInspector();
}

// Tell the user when something gets flung out of (or captured into) orbit
function checkEscapes(msg) {
  if (!msg.running) return;
  for (const v of visuals.values()) {
    const b = v.body;
    if (b.type === "star") continue;
    const star = heaviestStar(b.name);
    if (!star) continue;
    const bound = orbitInfo(b, star).bound;
    v.boundFrames = bound ? Math.max(1, (v.boundFrames || 0) + 1) : Math.min(-1, (v.boundFrames || 0) - 1);
    if (v.wasBound === undefined && Math.abs(v.boundFrames) >= 5) v.wasBound = bound;
    if (v.wasBound === true && v.boundFrames <= -10) { v.wasBound = false; toast(`🚀 ${b.name} has been flung out of orbit around ${star.name}!`); }
    if (v.wasBound === false && v.boundFrames >= 10) { v.wasBound = true; toast(`🪐 ${b.name} was captured into orbit around ${star.name}`); }
  }
}

function formatTime(days) {
  const y = Math.floor(days / 365.25), d = Math.floor(days - y * 365.25);
  return y ? `Year ${y}, day ${d}` : `Day ${d}`;
}

// ------------------------------------------------------------------ keyboard flight (WASD + arrows)
// W/S forward/back, A/D left/right, E/Q up/down, Shift = faster, arrow keys turn/look, R = reset view
const keys = new Set();
const FLIGHT_KEYS = new Set(["KeyW", "KeyA", "KeyS", "KeyD", "KeyQ", "KeyE", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);
const typing = (e) => ["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName);
addEventListener("keydown", (e) => {
  if (typing(e) || !auth.token) return;
  if (FLIGHT_KEYS.has(e.code)) { keys.add(e.code); e.preventDefault(); following = false; $("btn-follow").textContent = "Follow"; }
  if (e.code === "KeyR" && !e.ctrlKey && !e.metaKey) resetView();
});
addEventListener("keyup", (e) => keys.delete(e.code));
addEventListener("blur", () => keys.clear());

function resetView() {
  following = false;
  controls.target.set(0, 0, 0);
  camera.position.set(0, 22, 85);
}

const _fwd = new THREE.Vector3(), _right = new THREE.Vector3(), _move = new THREE.Vector3(), _off = new THREE.Vector3();
function fly(dt) {
  if (!keys.size) return;
  const has = (k) => keys.has(k);
  // slow near planets, fast in empty space: speed scales with the distance to the nearest body
  let nearest = Infinity;
  for (const v of visuals.values()) nearest = Math.min(nearest, camera.position.distanceTo(v.group.position));
  if (!Number.isFinite(nearest)) nearest = 50;
  const speed = THREE.MathUtils.clamp(nearest * 0.6, 0.4, 2500) * (shiftHeld ? 4 : 1);
  camera.getWorldDirection(_fwd);
  _right.crossVectors(_fwd, camera.up).normalize();
  _move.set(0, 0, 0)
    .addScaledVector(_fwd, (has("KeyW") ? 1 : 0) - (has("KeyS") ? 1 : 0))
    .addScaledVector(_right, (has("KeyD") ? 1 : 0) - (has("KeyA") ? 1 : 0))
    .addScaledVector(camera.up, (has("KeyE") ? 1 : 0) - (has("KeyQ") ? 1 : 0));
  if (_move.lengthSq() > 0) {
    _move.normalize().multiplyScalar(speed * dt);
    camera.position.add(_move);
    controls.target.add(_move);
  }
  // arrow keys turn the view around the camera itself (like turning your head)
  const yaw = (has("ArrowLeft") ? 1 : 0) - (has("ArrowRight") ? 1 : 0);
  const pitch = (has("ArrowUp") ? 1 : 0) - (has("ArrowDown") ? 1 : 0);
  if (yaw || pitch) {
    _off.subVectors(controls.target, camera.position);
    if (yaw) _off.applyAxisAngle(camera.up, yaw * dt * 1.3);
    if (pitch) {
      const axis = new THREE.Vector3().crossVectors(_off, camera.up).normalize();
      const turned = _off.clone().applyAxisAngle(axis, pitch * dt * 1.0);
      const a = turned.angleTo(camera.up);
      if (a > 0.08 && a < Math.PI - 0.08) _off.copy(turned);
    }
    controls.target.copy(camera.position).add(_off);
  }
}
let shiftHeld = false;
addEventListener("keydown", (e) => { if (e.key === "Shift") shiftHeld = true; });
addEventListener("keyup", (e) => { if (e.key === "Shift") shiftHeld = false; });

// ------------------------------------------------------------------ render loop
const followOffset = new THREE.Vector3();
const clock = new THREE.Clock();
const _up = new THREE.Vector3(0, 1, 0), _dir = new THREE.Vector3();
function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.1);
  const alpha = Math.min(1, (performance.now() - frameTime) / frameInterval);
  const showLabels = $("labels").checked, showTrails = $("trails").checked;
  let star = null;
  for (const v of visuals.values()) if (v.body.type === "star" && (!star || v.body.mass > star.body.mass)) star = v;
  for (const v of visuals.values()) {
    v.group.position.lerpVectors(v.prev, v.curr, alpha);
    v.label.visible = showLabels;
    v.trail.visible = showTrails;
    v.model.update(dt);
    const tail = v.group.userData.tail;
    if (tail && star) { // comet tails always point away from the star
      _dir.subVectors(v.group.position, star.group.position).normalize();
      tail.quaternion.setFromUnitVectors(_up, _dir);
    }
  }
  fly(dt);
  if (following && visuals.has(selected)) {
    const p = visuals.get(selected).group.position;
    followOffset.subVectors(camera.position, controls.target);
    controls.target.copy(p); camera.position.copy(p).add(followOffset);
  }
  controls.update();
  sky.update(camera, clock.elapsedTime);
  renderer.render(scene, camera);
  labelRenderer.render(scene, camera);
}
animate();

// ------------------------------------------------------------------ selecting bodies
const raycaster = new THREE.Raycaster(), pointer = new THREE.Vector2();
let downAt = null;
renderer.domElement.addEventListener("pointerdown", (e) => (downAt = [e.clientX, e.clientY]));
renderer.domElement.addEventListener("pointerup", (e) => {
  if (!downAt || Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 5) return; // it was a drag
  pointer.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
  raycaster.setFromCamera(pointer, camera);
  const hits = raycaster.intersectObjects([...visuals.values()].map((v) => v.mesh), false);
  if (hits.length) selectBody(hits[0].object.userData.name);
});

function selectBody(name) {
  selected = name; following = false;
  $("btn-follow").textContent = "Follow";
  $("inspector").classList.toggle("hidden", !name);
  if (name) { $("sel-mass").value = +(visuals.get(name).body.mass / EARTH_MASS).toPrecision(5); updateInspector(); }
}

function heaviestStar(exclude) {
  return lastBodies.filter((b) => b.name !== exclude).sort((a, b) => b.mass - a.mass)[0];
}

// Orbit of body b around body c: semi-major axis (AU), eccentricity, period (days), bound or escaping
function orbitInfo(b, c) {
  const r = [b.x - c.x, b.y - c.y, b.z - c.z], v = [b.vx - c.vx, b.vy - c.vy, b.vz - c.vz];
  const rr = Math.hypot(...r), mu = G * (b.mass + c.mass);
  const energy = (v[0] ** 2 + v[1] ** 2 + v[2] ** 2) / 2 - mu / rr;
  const h = [r[1] * v[2] - r[2] * v[1], r[2] * v[0] - r[0] * v[2], r[0] * v[1] - r[1] * v[0]];
  const e = Math.sqrt(Math.max(0, 1 + (2 * energy * (h[0] ** 2 + h[1] ** 2 + h[2] ** 2)) / mu ** 2));
  if (energy >= 0) return { bound: false, e, distance: rr };
  const a = -mu / (2 * energy);
  return { bound: true, a, e, period: 2 * Math.PI * Math.sqrt(a ** 3 / mu), distance: rr };
}

function updateInspector() {
  const v = visuals.get(selected);
  if (!v) return selectBody(null);
  const b = v.body, sun = heaviestStar(b.name);
  const speed = Math.hypot(b.vx, b.vy, b.vz) * 1731.46; // AU/day -> km/s
  const rows = [["Type", b.type], ["Mass", `${fmt(b.mass / EARTH_MASS)} Earths`], ["Radius", `${fmt(b.radius)} km`], ["Speed", `${fmt(speed)} km/s`]];
  if (sun) {
    const o = orbitInfo(b, sun);
    rows.push([`From ${sun.name}`, `${fmt(o.distance)} AU`]);
    if (o.bound) {
      rows.push(["Orbit size", `${fmt(o.a)} AU`], ["Eccentricity", `${fmt(o.e)} ${o.e < 0.1 ? "(round)" : o.e < 0.5 ? "(oval)" : "(very stretched)"}`],
        ["Year length", o.period > 730 ? `${fmt(o.period / 365.25)} years` : `${fmt(o.period)} days`], ["Status", "Orbiting"]);
    } else {
      rows.push(["Status", `<span style="color:#ff8a65">Escaping ${escapeHtml(sun.name)}!</span>`]);
    }
  }
  $("sel-name").textContent = b.name;
  $("sel-stats").innerHTML = rows.map(([k, val]) => `<dt>${k}</dt><dd>${val}</dd>`).join("");
}

const fmt = (x) => (Math.abs(x) >= 1e5 || (Math.abs(x) < 0.01 && x !== 0) ? x.toExponential(2) : +x.toPrecision(4)).toLocaleString();

// ------------------------------------------------------------------ WebSocket session

function connect() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/api/stream?token=${encodeURIComponent(auth.token)}`);
  state.ws = ws;
  ws.onopen = () => { $("conn").textContent = "live"; $("conn").classList.add("ok"); };
  ws.onclose = () => {
    $("conn").textContent = "offline"; $("conn").classList.remove("ok");
    if (auth.token && state.ws === ws) setTimeout(connect, 2000);
  };
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.type === "hello") { send({ type: "speed", daysPerSecond: speedValue() }); send({ type: "load", preset: state.preset }); send({ type: "play" }); }
    else if (msg.type === "frame") applyFrame(msg);
    else if (msg.type === "event" && msg.event.type === "collision") toast(`💥 ${msg.event.survivor} absorbed ${msg.event.absorbed} (${formatTime(msg.event.sim_day)})`);
    else if (msg.type === "error") toast(`⚠️ ${msg.error}`);
  };
}

function send(msg) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(msg));
  else toast("Not connected to the simulation yet");
}

const speedValue = () => +Math.pow(10, -1 + 4.56 * $("speed").value / 100).toPrecision(2);

// ------------------------------------------------------------------ controls
$("speed").addEventListener("input", () => {
  $("speed-label").textContent = `${speedValue()} days/s`;
  send({ type: "speed", daysPerSecond: speedValue() });
});
$("size").addEventListener("input", () => {
  $("size-label").textContent = `${$("size").value}x`;
  for (const v of visuals.values()) resizeVisual(v);
});
$("sky-milkyway").addEventListener("change", (e) => sky.set("milkyWay", e.target.checked));
$("sky-constellations").addEventListener("change", (e) => sky.set("constellations", e.target.checked));
$("sky-starnames").addEventListener("change", (e) => sky.set("starNames", e.target.checked));
$("btn-reset-view").onclick = resetView;
$("collisions").addEventListener("change", (e) => send({ type: "collisions", enabled: e.target.checked }));
$("btn-play").onclick = () => send({ type: state.running ? "pause" : "play" });
$("btn-load").onclick = () => { state.preset = $("preset").value; send({ type: "load", preset: state.preset }); clearTrails(); };
$("btn-reset").onclick = () => { send({ type: "load", preset: state.preset }); clearTrails(); };
function clearTrails() { for (const v of visuals.values()) v.count = 0; }

$("btn-add").onclick = () => {
  const type = $("add-type").value;
  const massEarths = Number($("add-mass").value), dist = Number($("add-dist").value);
  const angle = (Number($("add-angle").value) * Math.PI) / 180, orbit = Number($("add-orbit").value);
  if (!(massEarths > 0) || !(dist > 0)) return toast("Mass and distance must be positive numbers");
  const center = heaviestStar() || { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, mass: 1 };
  const v = orbit * Math.sqrt((G * center.mass) / dist);
  const radius = { planet: 6000 * Math.cbrt(massEarths), asteroid: 500, comet: 300, star: 500000, blackhole: 20000 }[type];
  const color = { planet: "#7fd3a8", asteroid: "#9b8f80", comet: "#bfe8ff", star: "#ffd27a", blackhole: "#000000" }[type];
  send({ type: "add", body: {
    name: $("add-name").value.trim() || "New body", type, mass: massEarths * EARTH_MASS, radius, color,
    x: center.x + dist * Math.cos(angle), y: center.y + dist * Math.sin(angle), z: center.z,
    vx: center.vx - v * Math.sin(angle), vy: center.vy + v * Math.cos(angle), vz: center.vz,
  } });
};

$("inspector").addEventListener("click", (e) => {
  const b = selected && visuals.get(selected)?.body;
  if (!b) return;
  if (e.target.dataset.mass) {
    const mass = b.mass * Number(e.target.dataset.mass);
    send({ type: "update", name: b.name, changes: { mass } });
    $("sel-mass").value = +(mass / EARTH_MASS).toPrecision(5);
  }
  if (e.target.dataset.vel) send({ type: "update", name: b.name, changes: { velocityScale: Number(e.target.dataset.vel) } });
});
$("sel-mass").addEventListener("change", () => {
  const m = Number($("sel-mass").value);
  if (m > 0) send({ type: "update", name: selected, changes: { mass: m * EARTH_MASS } });
});
$("btn-remove").onclick = () => { send({ type: "remove", name: selected }); selectBody(null); };
$("btn-follow").onclick = () => { following = !following; $("btn-follow").textContent = following ? "Stop following" : "Follow"; };
$("btn-close-sel").onclick = () => selectBody(null);

// ------------------------------------------------------------------ scenarios
async function refreshScenarios() {
  try {
    const { scenarios } = await api("GET", "/api/scenarios");
    $("scenario-list").innerHTML = scenarios.length ? "" : "<li class='muted'>Nothing saved yet</li>";
    for (const s of scenarios) {
      const li = document.createElement("li");
      const mine = s.owner === auth.username || auth.role === "admin";
      li.innerHTML = `<span title="${escapeHtml(s.description || "")}">${escapeHtml(s.name)} <small class="muted">${s.body_count} bodies${s.public ? " · public" : ""}${mine ? "" : " · " + escapeHtml(s.owner)}</small></span>`;
      const load = document.createElement("button"); load.textContent = "Load";
      load.onclick = async () => { const full = await api("GET", `/api/scenarios/${s.id}`); send({ type: "load", bodies: full.bodies }); toast(`Loaded "${s.name}"`); };
      li.appendChild(load);
      if (mine) {
        const del = document.createElement("button"); del.textContent = "✕"; del.className = "secondary";
        del.onclick = async () => { await api("DELETE", `/api/scenarios/${s.id}`); refreshScenarios(); };
        li.appendChild(del);
      }
      $("scenario-list").appendChild(li);
    }
  } catch (e) { toast(e.message); }
}
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

$("btn-save").onclick = async () => {
  const name = $("save-name").value.trim();
  if (!name) return toast("Give the scenario a name first");
  if (!lastBodies.length) return toast("Nothing to save");
  try {
    await api("POST", "/api/scenarios", { name, public: $("save-public").checked,
      description: `Saved at ${formatTime(state.t)}`, bodies: lastBodies.map(({ name, type, mass, radius, color, x, y, z, vx, vy, vz }) => ({ name, type, mass, radius, color, x, y, z, vx, vy, vz })) });
    $("save-name").value = ""; toast(`Saved "${name}"`); refreshScenarios();
  } catch (e) { toast(e.message); }
};

// ------------------------------------------------------------------ admin view
async function showAdmin() {
  $("admin").classList.remove("hidden");
  try {
    const [stats, health, ev] = await Promise.all([api("GET", "/api/admin/stats"), api("GET", "/api/admin/health"), api("GET", "/api/admin/events?limit=15")]);
    $("admin-summary").textContent = `${stats.total_requests} requests across ${stats.endpoint_count} endpoints since ${new Date(stats.since).toLocaleString()} (via ${stats.source})`;
    $("admin-table").querySelector("tbody").innerHTML = stats.endpoints.map((e) =>
      `<tr><td>${e.endpoint}</td><td>${e.service}</td><td>${e.count}</td><td>${e.errors}</td><td>${e.avg_ms}</td><td>${e.p50_ms}</td><td>${e.p95_ms}</td><td>${e.p99_ms}</td><td>${e.max_ms}</td></tr>`).join("");
    $("admin-health").textContent = Object.entries(health).map(([k, v]) => `${k}: ${v.up ? "up" : "DOWN"}${v.ms != null ? ` (${v.ms} ms)` : ""}`).join(" · ");
    $("admin-events").innerHTML = ev.events.map((e) => `<li>${new Date(e.ts).toLocaleTimeString()} · ${escapeHtml(e.user || "")} · ${e.type}${e.name ? " " + escapeHtml(e.name) : ""}${e.absorbed ? ` ${escapeHtml(e.survivor)} ← ${escapeHtml(e.absorbed)}` : ""}</li>`).join("") || "<li>No events yet</li>";
  } catch (e) { toast(e.message); }
}
$("btn-admin").onclick = showAdmin;
$("btn-admin-refresh").onclick = showAdmin;
$("btn-admin-close").onclick = () => $("admin").classList.add("hidden");

// ------------------------------------------------------------------ login flow
async function doAuth(path) {
  $("login-error").textContent = "";
  try {
    const r = await api("POST", path, { username: $("username").value.trim(), password: $("password").value });
    Object.assign(auth, { token: r.token, username: r.username, role: r.role });
    localStorage.setItem("token", r.token); localStorage.setItem("username", r.username); localStorage.setItem("role", r.role);
    start();
  } catch (e) { $("login-error").textContent = e.message; }
}
$("login-form").onsubmit = (e) => { e.preventDefault(); doAuth("/api/auth/login"); };
$("btn-register").onclick = () => doAuth("/api/auth/register");
$("btn-logout").onclick = () => logout();

function logout() {
  auth.token = null; localStorage.clear();
  const ws = state.ws; state.ws = null; if (ws) ws.close();
  for (const name of [...visuals.keys()]) removeVisual(name);
  ["topbar", "controls", "inspector", "hint"].forEach((id) => $(id).classList.add("hidden"));
  $("login").classList.remove("hidden");
}

async function start() {
  try {
    const me = await api("GET", "/api/auth/me");
    auth.role = me.role;
    const { presets } = await api("GET", "/api/presets");
    $("preset").innerHTML = presets.map((p) => `<option value="${p.id}">${escapeHtml(p.description)}</option>`).join("");
  } catch (e) { return; }
  $("login").classList.add("hidden");
  ["topbar", "controls", "hint"].forEach((id) => $(id).classList.remove("hidden"));
  $("who").textContent = `${auth.username}${auth.role === "admin" ? " (admin)" : ""}`;
  $("btn-admin").classList.toggle("hidden", auth.role !== "admin");
  $("speed-label").textContent = `${speedValue()} days/s`;
  refreshScenarios();
  connect();
}

if (auth.token) start();
