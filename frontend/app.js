// Solar Sandbox frontend: Three.js 360° view + controls.
// Talks only to the gateway: REST under /api and a WebSocket at /api/stream.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CSS2DRenderer, CSS2DObject } from "three/addons/renderers/CSS2DRenderer.js";
import { createSky } from "./sky.js";
import { buildBodyModel, isBeltAsteroid } from "./bodies.js";
import { createFx } from "./fx.js";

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
  while ($("toasts").children.length > 4) $("toasts").firstChild.remove(); // keep the newest 4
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
controls.zoomSpeed = 1.8;

scene.add(new THREE.AmbientLight(0xffffff, 0.07));
const sky = createSky(scene);
const fx = createFx(scene, camera);

addEventListener("resize", () => {
  camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight); labelRenderer.setSize(innerWidth, innerHeight);
});

// physics uses z as "up" out of the orbital plane; three.js uses y as up
const toScene = (b, v = new THREE.Vector3()) => v.set(b.x * AU, b.z * AU, -b.y * AU);

const KM_PER_AU = 1.495978707e8;
function visualRadius(b) {
  if (b.type === "fragment") return 0.035 * Number($("size").value);
  if (b.type === "debris") return 0.02 * Number($("size").value);
  const base = 0.08 + 0.12 * Math.log10(b.radius / 1000 + 1);
  const mult = b.type === "star" ? 2.5 : b.type === "blackhole" ? 1.6 : 1;
  const drawn = Math.max(0.05, base * mult) * Number($("size").value);
  // a supermassive black hole's event horizon is huge: draw it at its true size
  return b.type === "blackhole" ? Math.max(drawn, (b.radius / KM_PER_AU) * AU) : drawn;
}
// the collision size the server uses for "visible" collisions (planet size slider at 1x), in AU
function visibleHitAU(b) {
  const mult = b.type === "star" ? 2.5 : b.type === "blackhole" ? 1.6 : 1;
  return Math.max(0.05, (0.08 + 0.12 * Math.log10(b.radius / 1000 + 1)) * mult) / 10;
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
  const belt = isBeltAsteroid(b);
  return { group, model, mesh: model.mesh, label, trail, belt, heat: 0, count: 0, prev: toScene(b), curr: toScene(b), body: b };
}

function resizeVisual(v) {
  const r = visualRadius(v.body) * (v.disturbed ? 1.8 : 1);
  v.model.tiltGroup.scale.setScalar(r);
  if (v.group.userData.photonRing) v.group.userData.photonRing.scale.setScalar(r * 1.5);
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
  for (const ev of msg.events || []) {
    if (ev.type === "collision") showImpact(ev);
    if (ev.type === "tidal-disruption") showDisruption(ev);
  }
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
    if (msg.running && $("trails").checked && (!v.belt || v.disturbed)) pushTrail(v, v.curr);
  }
  lastBodies = msg.bodies;
  checkEscapes(msg);
  markDisturbedAsteroids();
  // a scenario can choose its own playback speed (e.g. slow motion for the supermassive black hole)
  if (msg.daysPerSecond && Math.abs(msg.daysPerSecond - speedValue()) / msg.daysPerSecond > 0.08) {
    $("speed").value = ((Math.log10(msg.daysPerSecond) + 1) / 4.56) * 100;
    $("speed-label").textContent = `${speedValue()} days/s`;
  }
  state.t = msg.t; state.running = msg.running;
  $("sim-time").textContent = formatTime(msg.t);
  $("btn-play").textContent = msg.running ? "Pause" : "Play";
  if (selected) updateInspector();
}

// Belt rocks knocked off their normal orbit (by a rogue planet, a black hole...) turn orange and
// leave a trail, so you can see the asteroids being shoved out of the way
const DISTURBED_COLOR = new THREE.Color(0xff8a3a);
function markDisturbedAsteroids() {
  const anchors = lastBodies.filter((b) => b.type === "star" || b.type === "blackhole");
  if (!anchors.length) return;
  for (const v of visuals.values()) {
    if (!v.belt || v.disturbed) continue;
    // measure the orbit around whatever pulls hardest on this rock (normally the Sun)
    const b = v.body;
    const star = anchors.reduce((best, a) => (a.mass / ((a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2) >
      best.mass / ((best.x - b.x) ** 2 + (best.y - b.y) ** 2 + (best.z - b.z) ** 2) ? a : best));
    const o = orbitInfo(v.body, star);
    if (!o.bound || o.e > 0.22 || o.a < 1.7 || o.a > 4) {
      v.disturbed = true;
      v.count = 0;
      v.trail.material.color.copy(DISTURBED_COLOR);
      v.trail.material.opacity = 0.7;
    }
  }
}

// Tell the user when something gets flung out of (or captured into) orbit
function checkEscapes(msg) {
  if (!msg.running) return;
  for (const v of visuals.values()) {
    const b = v.body;
    if (["star", "blackhole", "asteroid", "fragment", "debris"].includes(b.type)) continue; // too many to announce one by one
    const star = heaviestStar(b.name);
    if (!star) continue;
    const bound = orbitInfo(b, star).bound;
    v.boundFrames = bound ? Math.max(1, (v.boundFrames || 0) + 1) : Math.min(-1, (v.boundFrames || 0) - 1);
    if (v.wasBound === undefined && Math.abs(v.boundFrames) >= 5) v.wasBound = bound;
    if (v.wasBound === true && v.boundFrames <= -10) { v.wasBound = false; toast(`🚀 ${b.name} has been flung out of orbit around ${star.name}!`); }
    if (v.wasBound === false && v.boundFrames >= 10) { v.wasBound = true; toast(`🪐 ${b.name} was captured into orbit around ${star.name}`); }
  }
}

// Explosion where two bodies met (sized by what collided), the survivor flares or glows red-hot,
// and a notification with the impact speed and energy
// Spaghettification: the body is torn into a stream of fragments
function showDisruption(ev) {
  const v = visuals.get(ev.body), hole = visuals.get(ev.by);
  fx.explode(toScene(ev), { size: v ? visualRadius(v.body) * 1.3 : 0.3, tier: "planetary",
    color: 0xffb070, debrisColor: v ? v.body.color : "#ffaa66", follow: null });
  if (hole) hole.flare = 1;
  toast(`🌀 ${ev.body} was spaghettified by the ${ev.by}: its near side was pulled so much harder than its far side that it was torn into ${ev.fragments} fragments, now stretching into a stream.`, 9000);
}

function impactTier(ev) {
  const starInvolved = ev.survivor_type === "star" || ev.absorbed_type === "star";
  if (ev.absorbed_type === "star" || (starInvolved && ev.absorbed_type === "planet") || ev.mass_ratio > 0.05) return "cataclysm";
  if (ev.absorbed_type === "planet" || ev.absorbed_type === "moon" || ev.mass_ratio > 1e-4) return "planetary";
  return "small";
}
// Huge numbers are meaningless, so compare with the asteroid that killed the dinosaurs (~100 million megatons)
function bigNumber(x) {
  for (const [v, w] of [[1e12, "trillion"], [1e9, "billion"], [1e6, "million"], [1e3, "thousand"]]) if (x >= v && x < v * 1000) return `${+(x / v).toPrecision(2)} ${w}`;
  if (x >= 1e15) { const e = Math.floor(Math.log10(x)); return `${+(x / 10 ** e).toPrecision(2)}×10^${e}`; }
  return `${+x.toPrecision(2)}`;
}
function describeEnergy(mt) {
  const dino = mt / 1e8;
  if (dino >= 2) return `${bigNumber(dino)} times the energy of the asteroid that killed the dinosaurs`;
  if (dino >= 0.5) return "about the energy of the asteroid that killed the dinosaurs";
  return `${bigNumber(mt)} megatons of energy`;
}

let lastAccretionFlash = 0;
function showImpact(ev) {
  const absorbed = visuals.get(ev.absorbed), survivor = visuals.get(ev.survivor);
  if (ev.horizon) { // fell into a black hole: no explosion, it simply crosses the event horizon
    const pieces = ["fragment", "debris"].includes(ev.absorbed_type) || ev.absorbed.startsWith("Belt-");
    const big = survivor && visualRadius(survivor.body) > 2;
    if (pieces && !big && performance.now() - lastAccretionFlash > 120 && survivor) { // matter heating up as it falls in
      lastAccretionFlash = performance.now();
      fx.explode(survivor.group.position.clone(), { size: visualRadius(survivor.body) * 1.2, tier: "small", color: 0x9ec8ff, follow: survivor.group });
    }
    if (!pieces) toast(big
      ? `🕳️ ${ev.absorbed} crossed the event horizon of the ${ev.survivor} in one piece. The hole is so big that its tides are gentle at the horizon: no spaghettification.`
      : `🕳️ ${ev.absorbed} fell into the ${ev.survivor}`, 9000);
    return;
  }
  const tier = impactTier(ev);
  const sizes = [absorbed, survivor].filter(Boolean).map((v) => visualRadius(v.body));
  const size = Math.max(0.2, ...sizes) * (tier === "small" ? 0.8 : 1);
  const intoStar = ev.survivor_type === "star";
  fx.explode(toScene(ev), { size, tier, follow: survivor ? survivor.group : null,
    color: intoStar ? 0xfff2c0 : 0xff8a3a, debrisColor: absorbed ? absorbed.body.color : "#ffaa66" });
  if (survivor) {
    if (intoStar) survivor.flare = Math.max(survivor.flare || 0, tier === "small" ? 0.35 : 1);
    else survivor.heat = tier === "small" ? 0.6 : 1;
  }
  if (!(absorbed && absorbed.belt)) {
    const energy = describeEnergy(ev.energy_megatons);
    const verb = tier === "cataclysm" ? "was destroyed by" : "crashed into";
    toast(`💥 ${ev.absorbed} ${verb} ${ev.survivor} at ${fmt(ev.impact_speed_kms)} km/s: ${energy}`, 8000);
  }
}

function formatTime(days) {
  const y = Math.floor(days / 365.25), d = Math.floor(days - y * 365.25);
  return y ? `Year ${y}, day ${d}` : `Day ${d}`;
}

// Near a black hole: bodies that will be torn apart stretch towards it (spaghettification);
// bodies falling into a supermassive one instead dim and redden as they approach the horizon
// (their light is stretched to longer wavelengths and they appear to slow down).
const _toHole = new THREE.Vector3(), _yAxis = new THREE.Vector3(0, 1, 0), REDSHIFT = new THREE.Color(0.9, 0.18, 0.08);
function tidalLook(v, holes) {
  let stretch = 1, dim = 1, dir = null;
  for (const h of holes) {
    _toHole.subVectors(h.group.position, v.group.position);
    const d = _toHole.length() / AU; // AU
    const horizon = h.body.radius / KM_PER_AU, real = v.body.radius / KM_PER_AU;
    const rt = real * Math.cbrt(h.body.mass / Math.max(v.body.mass, 1e-20));
    if (rt > horizon && !v.belt && v.body.type !== "fragment" && v.body.type !== "debris") {
      const rtVisible = rt * Math.sqrt(Math.max(1, visibleHitAU(v.body) / real)); // same rule as the physics service
      const f = Math.min(1, rtVisible / d);
      const s = 1 + 3 * f ** 3;
      if (s > stretch) { stretch = s; dir = _toHole.clone().normalize(); }
    } else if (rt <= horizon) {
      dim = Math.min(dim, THREE.MathUtils.clamp((d - horizon) / (1.5 * horizon), 0, 1));
    }
  }
  const st = v.model.stretch;
  if (dir) { st.quaternion.setFromUnitVectors(_yAxis, dir); st.scale.set(1 / Math.sqrt(stretch), stretch, 1 / Math.sqrt(stretch)); }
  else if (st.scale.y !== 1) st.scale.set(1, 1, 1);
  const m = v.model.mesh.material;
  if (!v.belt && m && m.color) {
    if (dim < 1) {
      if (!v.dimmed) { v.baseColor = m.color.clone(); v.dimmed = true; }
      m.color.copy(v.baseColor).multiply(REDSHIFT.clone().lerp(new THREE.Color(1, 1, 1), dim)).multiplyScalar(0.25 + 0.75 * dim);
    } else if (v.dimmed) { m.color.copy(v.baseColor); v.dimmed = false; }
  }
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
  const speed = THREE.MathUtils.clamp(nearest * 1.6, 1.5, 8000) * (shiftHeld ? 5 : 1);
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
  const holes = [];
  for (const v of visuals.values()) if (v.body.type === "blackhole" && v.body.mass > 1e-3) holes.push(v);
  for (const v of visuals.values()) {
    v.group.position.lerpVectors(v.prev, v.curr, alpha);
    if (holes.length && v.body.type !== "blackhole") tidalLook(v, holes);
    const ring = v.group.userData.photonRing;
    if (ring) ring.lookAt(camera.position);
    // asteroids only get a name tag when selected, so the belt doesn't bury the planets in labels
    v.label.visible = showLabels && (v.body.type !== "asteroid" || selected === v.body.name);
    v.trail.visible = showTrails && (!v.belt || v.disturbed);
    v.model.update(dt);
    if (v.heat > 0) { // red-hot after an impact, cooling down over ~4 seconds
      v.heat = Math.max(0, v.heat - dt / 4);
      const m = v.model.mesh.material;
      if (m.emissive) m.emissive.setRGB(1, 0.3, 0.05).multiplyScalar(v.heat * 0.9);
    }
    const glow = v.group.userData.glow;
    if (glow && v.flare > 0) { // a star that swallowed something flares up and pulses for a few seconds
      v.flare = Math.max(0, v.flare - dt / 7);
      glow.scale.setScalar(7 * (1 + 2.5 * v.flare * (0.8 + 0.2 * Math.sin(clock.elapsedTime * 9))));
    } else if (glow && glow.scale.x !== 7) glow.scale.setScalar(7);
    const tail = v.group.userData.tail;
    if (tail && star) { // comet tails always point away from the star
      _dir.subVectors(v.group.position, star.group.position).normalize();
      tail.quaternion.setFromUnitVectors(_up, _dir);
    }
  }
  fly(dt);
  fx.update(dt);
  if (following && visuals.has(selected)) {
    const p = visuals.get(selected).group.position;
    followOffset.subVectors(camera.position, controls.target);
    controls.target.copy(p); camera.position.copy(p).add(followOffset);
  }
  controls.update();
  sky.update(camera, clock.elapsedTime);
  fx.shakeCamera(true);
  renderer.render(scene, camera);
  labelRenderer.render(scene, camera);
  fx.shakeCamera(false);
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

// ------------------------------------------------------------------ service problems banner
const issues = new Map();
function setIssue(key, text) {
  if (text) issues.set(key, text); else issues.delete(key);
  $("banner").innerHTML = [...issues.values()].map((t) => `<div>⚠️ ${escapeHtml(t)}</div>`).join("");
  $("banner").classList.toggle("hidden", issues.size === 0);
}
function physicsStatus(msg) {
  if (msg.ok) { setIssue("simulation", null); toast(`✅ Physics service is back (it was down for ${(msg.down_ms / 1000).toFixed(1)} s)`); }
  else setIssue("simulation", "Physics service unavailable: the simulation is frozen until it comes back. Saved scenarios still work.");
}

// ------------------------------------------------------------------ WebSocket session

function connect() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/api/stream?token=${encodeURIComponent(auth.token)}`);
  state.ws = ws;
  ws.onopen = () => { $("conn").textContent = "live"; $("conn").classList.add("ok");
    if (issues.has("realtime")) { toast("✅ Live connection restored"); setIssue("realtime", null); } };
  ws.onclose = () => {
    $("conn").textContent = "offline"; $("conn").classList.remove("ok");
    if (auth.token && state.ws === ws) setIssue("realtime", "Live simulation connection lost (realtime service unreachable): reconnecting every 2 s…");
    if (auth.token && state.ws === ws) setTimeout(connect, 2000);
  };
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.type === "hello") { send({ type: "speed", daysPerSecond: speedValue() }); send({ type: "load", preset: state.preset }); send({ type: "play" }); }
    else if (msg.type === "frame") applyFrame(msg);
    else if (msg.type === "event" && msg.event.type === "launched") toast(`☄️ ${msg.event.name} launched at ${msg.event.target}: impact in ${msg.event.impact_in_days} days`);
    else if (msg.type === "status") physicsStatus(msg);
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
$("collision-mode").addEventListener("change", (e) => send({ type: "collisions", mode: e.target.value }));
$("btn-launch").onclick = () => {
  if (!selected) return;
  send({ type: "launch", target: selected, travelDays: Number($("launch-days").value), radiusKm: Number($("launch-size").value) });
};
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
  const radius = { planet: 6000 * Math.cbrt(massEarths), asteroid: 500, comet: 300, star: 500000,
    blackhole: Math.max(1, 2.953 * massEarths * EARTH_MASS) /* event horizon = 2.95 km per solar mass */ }[type];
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
  } catch (e) {
    $("scenario-list").innerHTML = `<li class="muted">Scenarios unavailable right now (${escapeHtml(e.message)}). The simulation keeps running.</li>`;
  }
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

// ------------------------------------------------------------------ outage demo (admin)
const SERVICE_INFO = {
  simulation: "Physics engine. Down: the planets freeze and a warning appears; everything else keeps working. Break just 1 of 2 copies and nobody notices, because the realtime service retries on the healthy copy.",
  realtime: "Live WebSocket stream. Down: the live view disconnects and keeps trying to reconnect. Logging in and saved scenarios still work.",
  scenarios: "Saved systems (PostgreSQL). Down: saving and loading fail, but the simulation keeps running.",
  stats: "Usage statistics (reads from Kafka). Down: only the admin stats disappear. When it comes back it catches up on every event it missed, because Kafka kept them.",
  gateway: "The single entry point. It can't be broken from here (it runs this page). Try docker compose stop gateway to see everything go offline.",
};
let chaosTimer = null, chaosPrev = {};
function chaosLog(text) {
  const li = document.createElement("li");
  li.textContent = `${new Date().toLocaleTimeString()} · ${text}`;
  $("chaos-log").prepend(li);
}
async function refreshChaos() {
  let data;
  try { data = await api("GET", "/api/admin/chaos"); } catch (e) { $("chaos-services").innerHTML = `<p class="muted">${escapeHtml(e.message)}</p>`; return; }
  $("chaos-services").innerHTML = Object.entries(data).map(([svc, reps]) => {
    const down = reps.filter((r) => !r.healthy).length, slow = reps.filter((r) => r.mode === "slow").length;
    const cls = down === reps.length ? "down" : down ? "partial" : slow ? "slow" : "";
    const label = down === reps.length ? "DOWN" : down ? `${down} of ${reps.length} copies down` : slow ? "slow" : "healthy";
    const ms = reps.filter((r) => r.healthy && r.ms != null).map((r) => r.ms);
    const buttons = svc === "gateway" ? "" : `<div class="row">
        <button data-svc="${svc}" data-mode="down" class="danger">Break</button>
        ${reps.length > 1 ? `<button data-svc="${svc}" data-mode="down" data-scope="one" class="danger">Break 1 of ${reps.length}</button>` : ""}
        <button data-svc="${svc}" data-mode="slow" class="secondary">Slow</button>
        <button data-svc="${svc}" data-mode="normal">Restore</button></div>`;
    // incident log: note when a service goes down / comes back
    const prev = chaosPrev[svc];
    if (prev && prev.label !== label) {
      if (label === "healthy") chaosLog(`${svc} recovered after ${((Date.now() - prev.since) / 1000).toFixed(1)} s`);
      else chaosLog(`${svc}: ${label}`);
    }
    if (!prev || prev.label !== label) chaosPrev[svc] = { label, since: Date.now() };
    return `<div class="svc"><div class="svc-head"><span class="dot ${cls}"></span><strong>${svc}</strong>
        <span class="pill ${down ? "down" : slow ? "slow" : "ok"}">${label}</span></div>
      <p class="muted">${reps.length} cop${reps.length > 1 ? "ies" : "y"}${ms.length ? ` · ${Math.max(...ms)} ms` : ""} · ${SERVICE_INFO[svc]}</p>${buttons}</div>`;
  }).join("");
}
$("chaos-services").addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-svc]");
  if (!b) return;
  try {
    const r = await api("POST", "/api/admin/chaos", { service: b.dataset.svc, mode: b.dataset.mode, scope: b.dataset.scope || "all" });
    chaosLog(`you set ${r.service} to "${r.mode}" on ${r.affected} of ${r.replicas} cop${r.replicas > 1 ? "ies" : "y"}`);
  } catch (err) { toast(err.message); }
  refreshChaos();
});
function toggleChaos(open) {
  $("chaos-panel").classList.toggle("hidden", !open);
  document.body.classList.toggle("chaos-open", open);
  clearInterval(chaosTimer);
  if (open) { refreshChaos(); chaosTimer = setInterval(refreshChaos, 2000); }
}
$("btn-chaos").onclick = () => toggleChaos($("chaos-panel").classList.contains("hidden"));
$("btn-chaos-close").onclick = () => toggleChaos(false);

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
  toggleChaos(false);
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
  $("btn-chaos").classList.toggle("hidden", auth.role !== "admin");
  $("speed-label").textContent = `${speedValue()} days/s`;
  refreshScenarios();
  connect();
}

if (auth.token) start();
