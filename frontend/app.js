// Solar Sandbox frontend: Three.js 360° view + controls.
// Talks only to the gateway: REST under /api and a WebSocket at /api/stream.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CSS2DRenderer, CSS2DObject } from "three/addons/renderers/CSS2DRenderer.js";
import { createSky } from "./sky.js";
import { buildBodyModel, isBeltAsteroid, pieceBatch, updatePieceBatch } from "./bodies.js";
import { createFx } from "./fx.js";
import { backupStep } from "./backup-physics.js";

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

// Notifications: a small coloured title, the message, and a bar that shows how long it stays.
// kind: info | impact | danger | success | cosmic | warn
const TOAST_TITLES = { info: "Notice", impact: "Impact", danger: "Orbit disturbed", success: "Recovered", cosmic: "Black hole", warn: "System" };
function toast(text, ms = 4500, kind = "info", title) {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.style.setProperty("--life", `${ms}ms`);
  const t = document.createElement("div"); t.className = "t-title"; t.textContent = title || TOAST_TITLES[kind] || "Notice";
  const b = document.createElement("div"); b.className = "t-body"; b.textContent = text;
  const bar = document.createElement("div"); bar.className = "t-bar";
  el.append(t, b, bar);
  $("toasts").appendChild(el);
  while ($("toasts").children.length > 4) $("toasts").firstChild.remove(); // keep the newest 4
  setTimeout(() => { el.classList.add("leaving"); setTimeout(() => el.remove(), 300); }, ms);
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
scene.add(pieceBatch); // every shredded piece and bit of debris, drawn in two calls
// Fixed pool of star lights (assigned to the heaviest stars every frame). The number of lights in
// a three.js scene must not change, or every material is recompiled: a big stutter mid-collision.
const starLights = [0, 1, 2, 3].map(() => { const l = new THREE.PointLight(0xffffff, 0, 0, 0); scene.add(l); return l; });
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
let tracked = null, trackArriving = false, trackDist = 1; // camera tracking (see trackBody)
let lastBodies = [];
let frameTime = 0, frameInterval = 50;

const isPiece = (b) => b.type === "fragment" || b.type === "debris";
function makeVisual(b) {
  const model = buildBodyModel(b);
  const group = model.root;
  const div = document.createElement("div"); div.className = "label"; div.textContent = b.name;
  const label = new CSS2DObject(div);
  if (!isPiece(b)) group.add(label); // debris and fragments never get name tags

  // trails store a colour per point: the stretch after an orbit was disturbed is red
  const trailLen = isPiece(b) ? 90 : isBeltAsteroid(b) ? 160 : TRAIL_POINTS;
  const trailGeo = new THREE.BufferGeometry();
  trailGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(trailLen * 3), 3));
  trailGeo.setAttribute("color", new THREE.BufferAttribute(new Float32Array(trailLen * 3), 3));
  trailGeo.setDrawRange(0, 0);
  const trail = new THREE.Line(trailGeo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true,
    opacity: isPiece(b) ? 0.55 : isBeltAsteroid(b) ? 0.3 : 0.45, depthWrite: false }));
  trail.frustumCulled = false;
  scene.add(group, trail);
  const belt = isBeltAsteroid(b);
  const normalColor = new THREE.Color(b.type === "star" ? "#ffcc66" : b.type === "debris" ? "#ff9a50" : b.color);
  return { group, model, mesh: model.mesh, label, trail, trailLen, belt, heat: 0, count: 0, prev: toScene(b), curr: toScene(b), body: b,
    normalColor, trailColor: normalColor.clone(), disturbed: false, framesSinceLoad: 0 };
}

function resizeVisual(v) {
  const r = visualRadius(v.body) * (v.belt && v.disturbed ? 1.8 : 1);
  v.model.tiltGroup.scale.setScalar(r);
  if (v.group.userData.photonRing) v.group.userData.photonRing.scale.setScalar(r * 1.5);
  v.label.position.set(0, r * 1.3 + 0.06, 0);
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
  const attr = v.trail.geometry.attributes, arr = attr.position.array, col = attr.color.array, c = v.trailColor, n = v.trailLen;
  if (v.count < n) { arr.set([p.x, p.y, p.z], v.count * 3); col.set([c.r, c.g, c.b], v.count * 3); v.count++; }
  else { arr.copyWithin(0, 3); col.copyWithin(0, 3); arr.set([p.x, p.y, p.z], (n - 1) * 3); col.set([c.r, c.g, c.b], (n - 1) * 3); }
  v.trail.geometry.setDrawRange(0, v.count);
  attr.position.needsUpdate = true;
  attr.color.needsUpdate = true;
}

function applyFrame(msg) {
  const now = performance.now();
  frameInterval = Math.min(200, Math.max(20, now - frameTime || 50));
  frameTime = now;
  for (const ev of msg.events || []) {
    if (ev.type === "collision") showImpact(ev);
    if (ev.type === "tidal-disruption") showDisruption(ev);
  }
  if (msg.resetTrails) for (const [name, v] of [...visuals]) if (v.model.devastated) removeVisual(name); // rebuilt fresh below
  const names = new Set(msg.bodies.map((b) => b.name));
  for (const name of [...visuals.keys()]) if (!names.has(name)) removeVisual(name);
  for (const b of msg.bodies) {
    let v = visuals.get(b.name);
    if (!v) { v = makeVisual(b); visuals.set(b.name, v); }
    if (msg.resetTrails) { v.count = 0; v.wasBound = undefined; v.boundFrames = 0; v.baseline = undefined; v.framesSinceLoad = 0;
      v.disturbed = false; v.showTrail = false; v.redFrames = 0; v.okFrames = 0; v.trailColor.copy(v.normalColor); }
    v.prev.copy(v.group.position.lengthSq() ? v.group.position : toScene(b));
    toScene(b, v.curr);
    v.body = b;
    resizeVisual(v);
    if (msg.running && $("trails").checked && (!v.belt || v.showTrail)) pushTrail(v, v.curr);
  }
  lastBodies = msg.bodies;
  updateTrackRoster();
  checkEscapes(msg);
  if (msg.running) updateOrbitHealth();
  // a scenario can choose its own playback speed (e.g. slow motion for the supermassive black hole)
  if (msg.daysPerSecond && Math.abs(msg.daysPerSecond - speedValue()) / msg.daysPerSecond > 0.08) {
    $("speed").value = ((Math.log10(msg.daysPerSecond) + 1) / 4.56) * 100;
    effSamples.length = 0;
    $("speed-label").textContent = `${speedValue()} days/s`;
  }
  // the server slows a heavy scene down rather than stutter: show the speed it really reaches
  if (msg.running && msg.effectiveDps) {
    effSamples.push(msg.effectiveDps); if (effSamples.length > 20) effSamples.shift();
    const eff = effSamples.reduce((a, b) => a + b, 0) / effSamples.length, want = speedValue();
    $("speed-label").textContent = eff < want * 0.85 && effSamples.length >= 10
      ? `${want} days/s (reaching ${+eff.toPrecision(2)})` : `${want} days/s`;
  }
  state.t = msg.t; state.running = msg.running;
  $("sim-time").textContent = formatTime(msg.t);
  $("btn-play").textContent = msg.running ? "Pause" : "Play";
  if (selected) updateInspector();
}

function beltTrailsShown() { let n = 0; for (const v of visuals.values()) if (v.belt && v.showTrail) n++; return n; }

// Orbit health: each body remembers its normal orbit (size, shape, what it goes around). When
// something knocks it off that orbit its trail turns red from that point on; once it settles back
// the trail returns to its normal colour. Stars use their distance from the system's centre of mass.
const RED = new THREE.Color(0xff2a2a);
function updateOrbitHealth() {
  const anchors = lastBodies.filter((b) => b.type === "star" || b.type === "blackhole");
  for (const v of visuals.values()) {
    const b = v.body;
    if (isPiece(b) || b.type === "blackhole") continue;
    v.framesSinceLoad++;
    let disturbed, recovered;
    const others = anchors.filter((a) => a.name !== b.name);
    const pull = (a) => a.mass / ((a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2);
    if (!v.baseline) {
      if (v.framesSinceLoad < 3) continue;
      // Decide once how to judge this body:
      //   orbit    - it circles something (planets, asteroids, a star in a pair): watch its orbit's size and shape
      //   velocity - the system's main star: watch whether its own motion changes
      //   (none)   - a visitor passing through (rogue star, brown dwarf): it has no normal orbit to lose
      const anchor = others.length ? others.reduce((best, a) => (pull(a) > pull(best) ? a : best)) : null;
      const o = anchor ? orbitInfo(b, anchor) : null;
      if (o && o.bound) v.baseline = { mode: "orbit", a: o.a, e: o.e, anchor: anchor.name };
      else if (b.type === "star" && !others.some((a) => a.mass > b.mass)) v.baseline = { mode: "velocity", vx: b.vx, vy: b.vy, vz: b.vz };
      else v.baseline = { mode: "none" };
      continue;
    }
    if (v.baseline.mode === "none") continue;
    if (v.baseline.mode === "velocity") {
      const dv = Math.hypot(b.vx - v.baseline.vx, b.vy - v.baseline.vy, b.vz - v.baseline.vz); // AU/day
      disturbed = dv > 0.0006;   // ~1 km/s change in the star's own motion
      recovered = dv < 0.0002;
    } else {
      // always measure against what the body NORMALLY orbits (re-picking every frame made bodies flip)
      const home = others.find((a) => a.name === v.baseline.anchor);
      const o = home ? orbitInfo(b, home) : { bound: false };
      const da = o.bound ? Math.abs(o.a - v.baseline.a) / v.baseline.a : Infinity, de = o.bound ? Math.abs(o.e - v.baseline.e) : Infinity;
      // belt rocks need a much bigger kick before they count: a small nudge to 150 rocks just paints
      // the whole belt red; planets react to smaller changes
      const big = v.belt ? 0.25 : 0.08, ok = v.belt ? 0.1 : 0.03;
      disturbed = !home || !o.bound || da > big || de > big;
      recovered = !!home && o.bound && da < ok && de < ok;
    }
    // A change has to last before the colour changes (about 0.5 s to turn red, 3 s to recover),
    // so a body hovering near the threshold can't flicker
    v.redFrames = disturbed ? (v.redFrames || 0) + 1 : 0;
    v.okFrames = recovered ? (v.okFrames || 0) + 1 : 0;
    disturbed = v.redFrames >= 10;
    recovered = v.okFrames >= 60;
    if (!v.disturbed && disturbed) {
      v.disturbed = true;
      v.trailColor.copy(RED);
      // belt rocks only get a (short, faint) trail once knocked well off course, and at most 25 at a time
      if (v.belt && beltTrailsShown() < 25) { v.count = 0; v.showTrail = true; }
      if (b.type === "planet" || b.type === "star") toast(`${b.name} has been knocked off its normal orbit. Its trail is red from this point.`, 5000, "danger");
    } else if (v.disturbed && recovered) {
      v.disturbed = false;
      v.trailColor.copy(v.normalColor);
      if (b.type === "planet" || b.type === "star") toast(`${b.name} has settled back onto its normal orbit.`, 5000, "success");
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
    if (v.wasBound === true && v.boundFrames <= -10) { v.wasBound = false; toast(`${b.name} has been flung out of orbit around ${star.name}.`, 6000, "danger", "Escape"); }
    if (v.wasBound === false && v.boundFrames >= 10) { v.wasBound = true; toast(`${b.name} was captured into orbit around ${star.name}.`, 6000, "success", "Captured"); }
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
  toast(`${ev.body} was torn apart by the ${ev.by}. Its near side was pulled much harder than its far side, ripping it into ${ev.fragments} fragments that stretch into a stream.`, 9000, "cosmic", "Spaghettification");
}

function impactTier(ev) {
  if (ev.energy_megatons > 1e12) return "cataclysm"; // planet-killer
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
  if (tracked === ev.absorbed && survivor) { tracked = ev.survivor; trackArriving = true; _trackLast.copy(survivor.group.position); trackDist = THREE.MathUtils.clamp(visualRadius(survivor.body) * 9, 0.9, 600); renderTrackList(); }
  if (ev.horizon) { // fell into a black hole: no explosion, it simply crosses the event horizon
    const pieces = ["fragment", "debris"].includes(ev.absorbed_type) || ev.absorbed.startsWith("Belt-");
    const big = survivor && visualRadius(survivor.body) > 2;
    if (pieces && !big && performance.now() - lastAccretionFlash > 120 && survivor) { // matter heating up as it falls in
      lastAccretionFlash = performance.now();
      fx.explode(survivor.group.position.clone(), { size: visualRadius(survivor.body) * 1.2, tier: "small", color: 0x9ec8ff, follow: survivor.group });
    }
    if (!pieces) toast(big
      ? `${ev.absorbed} crossed the event horizon of the ${ev.survivor} in one piece. A hole this big has gentle tides at its horizon, so nothing is spaghettified.`
      : `${ev.absorbed} fell into the ${ev.survivor}.`, 9000, "cosmic", "Event horizon");
    return;
  }
  if (["fragment", "debris"].includes(ev.absorbed_type)) { // debris falling back: a small puff, no notification
    if (survivor && performance.now() - lastAccretionFlash > 150) {
      lastAccretionFlash = performance.now();
      fx.explode(toScene(ev), { size: 0.12, tier: "small", color: 0xffa060, follow: survivor.group });
    }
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
    // a big enough hit changes the planet for good: molten crust, ash sky (see bodies.js devastate)
    const r = absorbed ? absorbed.body.radius : 0;
    if (!intoStar && ["planet", "moon"].includes(ev.survivor_type) && (ev.energy_megatons > 1e10 || r >= 100) && survivor.model.devastate) {
      const level = THREE.MathUtils.clamp(Math.log10(ev.energy_megatons / 1e8) / 5, 0.35, 1);
      const first = !survivor.model.devastated;
      survivor.model.devastate(level);
      if (first && level > 0.6) {
        toast(ev.survivor === "Earth"
          ? `The impact released ${describeEnergy(ev.energy_megatons).replace(/ of energy$/, "")}. Earth's crust has melted and its oceans have boiled away: nothing could survive.`
          : `${ev.survivor}'s surface has been melted by the impact.`, 11000, "impact", ev.survivor === "Earth" ? "Extinction event" : "Surface melted");
        return;
      }
    }
  }
  if (!(absorbed && absorbed.belt)) {
    const energy = describeEnergy(ev.energy_megatons);
    const verb = tier === "cataclysm" ? "was destroyed by" : "crashed into";
    toast(`${ev.absorbed} ${verb} ${ev.survivor} at ${fmt(ev.impact_speed_kms)} km/s: ${energy}.`, 8000, "impact", tier === "cataclysm" ? "Cataclysm" : "Impact");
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
const _tint = new THREE.Color(), WHITE = new THREE.Color(1, 1, 1), _dirTmp = new THREE.Vector3();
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
      if (s > stretch) { stretch = s; dir = _dirTmp.copy(_toHole).normalize(); }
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
      m.color.copy(v.baseColor).multiply(_tint.copy(REDSHIFT).lerp(WHITE, dim)).multiplyScalar(0.25 + 0.75 * dim);
    } else if (v.dimmed) { m.color.copy(v.baseColor); v.dimmed = false; }
  }
}

// ------------------------------------------------------------------ camera tracking
// Pick a body (Track list, the inspector's Track button, or keys 0-9): the camera glides to a spot a
// few body-widths away and stays with it as it moves, so you can watch what happens to it up close.
// Mouse rotate/zoom still work while tracking; WASD, R or Esc go back to the free camera.
const _trackDir = new THREE.Vector3(), _trackWant = new THREE.Vector3(), _trackLast = new THREE.Vector3(), _trackMove = new THREE.Vector3();
let trackRoster = [], trackRosterKey = "";
function trackBody(name) {
  const v = name && visuals.get(name);
  if (!v) return stopTracking();
  tracked = name;
  trackArriving = true;
  _trackLast.copy(v.group.position);
  // close enough to see the surface, far enough to see what's around it
  trackDist = THREE.MathUtils.clamp(visualRadius(v.body) * 9, 0.9, 600);
  if (selected !== name) selectBody(name);
  $("btn-follow").textContent = "Stop tracking";
  renderTrackList();
}
function stopTracking() {
  tracked = null;
  trackArriving = false;
  $("btn-follow").textContent = "Track";
  renderTrackList();
}
// The Track list: the stars, planets and black holes currently in the simulation, innermost first
function updateTrackRoster() {
  const sun = heaviestStar();
  const list = lastBodies.filter((b) => ["star", "planet", "blackhole", "moon"].includes(b.type))
    .sort((a, b) => (sun ? Math.hypot(a.x - sun.x, a.y - sun.y) - Math.hypot(b.x - sun.x, b.y - sun.y) : 0))
    .map((b) => b.name);
  const key = list.join("|");
  if (key !== trackRosterKey) { trackRosterKey = key; trackRoster = list; renderTrackList(); }
}
function renderTrackList() {
  const el = $("track-list");
  el.innerHTML = "";
  const free = document.createElement("button");
  free.className = `chip${tracked ? "" : " active"}`; free.textContent = "Free camera";
  free.onclick = () => { stopTracking(); };
  el.appendChild(free);
  trackRoster.forEach((name, i) => {
    const b = document.createElement("button");
    b.className = `chip${tracked === name ? " active" : ""}`;
    b.textContent = i < 10 ? `${i}  ${name}` : name;
    b.onclick = () => trackBody(name);
    el.appendChild(b);
  });
}

// ------------------------------------------------------------------ keyboard flight (WASD + arrows)
// W/S forward/back, A/D left/right, E/Q up/down, Shift = faster, arrow keys turn/look, R = reset view
const keys = new Set();
const FLIGHT_KEYS = new Set(["KeyW", "KeyA", "KeyS", "KeyD", "KeyQ", "KeyE", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);
const typing = (e) => ["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName);
addEventListener("keydown", (e) => {
  if (typing(e) || !auth.token) return;
  if (FLIGHT_KEYS.has(e.code)) { keys.add(e.code); e.preventDefault(); if (tracked) stopTracking(); }
  if (e.code === "Escape" && tracked) stopTracking();
  const digit = /^Digit(\d)$/.exec(e.code); // 0 = Sun, 1 = Mercury, 2 = Venus ... (the order of the Track list)
  if (digit && trackRoster[Number(digit[1])]) trackBody(trackRoster[Number(digit[1])]);
  if (e.code === "KeyR" && !e.ctrlKey && !e.metaKey) resetView();
});
addEventListener("keyup", (e) => keys.delete(e.code));
addEventListener("blur", () => keys.clear());

function resetView() {
  stopTracking();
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

// ------------------------------------------------------------------ ray-traced black hole
// When a black hole is on screen, the pixels around it are drawn by following light rays through
// the curved space around the hole (Schwarzschild geometry: photons bend with d²x/dλ² = -1.5 h² x / r⁵,
// in units of the Schwarzschild radius). That gives what you'd really see:
//   * a black shadow about 2.6x the event horizon, edged by a thin photon ring
//   * the far side of the accretion disk lifted over the top and under the bottom of the shadow
//   * the disk brighter on the side moving towards you (Doppler beaming) and redder close to the
//     horizon (gravitational redshift); the gas orbits faster the closer it is (Kepler)
//   * the stars, the Milky Way and planets behind the hole lensed into arcs and an Einstein ring
// The background seen through the bent light comes from a cube map rendered from the hole's position.
// The most prominent hole on screen is ray-traced; any others use their normal 3D model.
const sceneTarget = new THREE.WebGLRenderTarget(1, 1, { samples: 4 });
sceneTarget.texture.colorSpace = THREE.SRGBColorSpace;
sceneTarget.depthTexture = new THREE.DepthTexture(1, 1, THREE.FloatType);
const cubeTarget = new THREE.WebGLCubeRenderTarget(512, { generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
cubeTarget.texture.colorSpace = THREE.SRGBColorSpace;
const cubeCamera = new THREE.CubeCamera(0.01, 1e6, cubeTarget);
if (new URLSearchParams(location.search).has("debug")) window.__bh = { cubeTarget, sceneTarget, cubeCamera, renderer: () => renderer, mat: () => holeMaterial, camera: () => camera };
const holeMaterial = new THREE.ShaderMaterial({
  uniforms: {
    tScene: { value: sceneTarget.texture }, tDepth: { value: sceneTarget.depthTexture }, envMap: { value: cubeTarget.texture },
    invProj: { value: new THREE.Matrix4() }, camWorld: { value: new THREE.Matrix4() },
    proj: { value: new THREE.Matrix4() }, view: { value: new THREE.Matrix4() },
    camPos: { value: new THREE.Vector3() }, holePos: { value: new THREE.Vector3() },
    N: { value: new THREE.Vector3() }, U: { value: new THREE.Vector3() }, V: { value: new THREE.Vector3() },
    rs: { value: 1 }, time: { value: 0 }, boost: { value: 0 }, logFar: { value: 1 }, holeDepth: { value: 1 }, aspect: { value: 1 },
  },
  vertexShader: `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
  fragmentShader: `
    uniform sampler2D tScene, tDepth; uniform samplerCube envMap;
    uniform mat4 invProj, camWorld, proj, view; uniform vec3 camPos, holePos, N, U, V;
    uniform float rs, time, boost, logFar, holeDepth, aspect;
    varying vec2 vUv;
    const float RB = 30.0, RIN = 3.0, ROUT = 15.0;   // influence sphere, disk inner edge (ISCO) and outer edge, in rs
    float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float noise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y); }
    float hash3(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
    float noise3(vec3 p) { vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
      return mix(mix(mix(hash3(i), hash3(i + vec3(1, 0, 0)), f.x), mix(hash3(i + vec3(0, 1, 0)), hash3(i + vec3(1, 1, 0)), f.x), f.y),
                 mix(mix(hash3(i + vec3(0, 0, 1)), hash3(i + vec3(1, 0, 1)), f.x), mix(hash3(i + vec3(0, 1, 1)), hash3(i + vec3(1, 1, 1)), f.x), f.y), f.z); }
    // gas streaks: stretched along the orbit (low frequency around, high frequency across), seamless all the way round
    float streaks(float ang, float x) {
      vec3 p = vec3(cos(ang) * 2.2, sin(ang) * 2.2, x * 2.4);
      float v = 0.0, a = 0.5;
      for (int o = 0; o < 5; o++) { v += a * noise3(p); p = p * vec3(1.9, 1.9, 2.3) + 3.1; a *= 0.55; }
      return v;
    }
    // colour of hot gas by temperature: deep red -> orange -> white -> blue-white
    vec3 blackbody(float t) { t = max(t, 0.0);
      return vec3(clamp(t * 1.8, 0.0, 1.6), clamp(t * t * 1.1, 0.0, 1.5), clamp(t * t * t * 0.8, 0.0, 2.0)); }
    // what lies in a direction: the sharp scene image when that direction is on screen (and not
    // something in front of the hole), otherwise the cube map rendered from the hole
    vec3 background(vec3 d) {
      vec3 cube = textureCube(envMap, d).rgb;
      vec3 vd = mat3(view) * d;
      if (vd.z > -0.05) return cube;                                   // behind the camera
      vec4 c = proj * vec4(vd, 1.0);
      vec2 uv = c.xy / c.w * 0.5 + 0.5;
      vec2 edge = min(uv, 1.0 - uv);
      float onScreen = smoothstep(0.0, 0.06, min(edge.x, edge.y));
      if (onScreen <= 0.0) return cube;
      float dd = texture2D(tDepth, uv).x;
      if (dd < 1.0 && exp2(dd * logFar) - 1.0 < holeDepth) return cube;  // a foreground object, not background
      return mix(cube, texture2D(tScene, uv).rgb, onScreen);
    }
    vec3 trace(vec3 dir, vec3 pos, out float blend) {
      vec3 vel = dir, h = cross(pos, vel);
      float h2 = dot(h, h);
      // rays passing far from the hole bend less and less; fade the bending out towards the edge of the
      // traced region so it joins the normally drawn scene without a visible seam
      float fade = 1.0 - smoothstep(0.45 * RB, 0.9 * RB, sqrt(h2));
      h2 *= fade;
      vec3 disk = vec3(0.0); float tr = 1.0, minR = 1e9;
      bool captured = false;
      for (int i = 0; i < 280; i++) {
        float r = length(pos);
        minR = min(minR, r);
        if (r < 1.0) { captured = true; break; }                       // crossed the event horizon
        if (r > RB + 0.5 && dot(pos, vel) > 0.0) break;                 // escaped
        float dl = clamp(r * mix(0.05, 0.16, smoothstep(2.5, 12.0, r)), 0.015, 4.0);   // fine steps only near the hole
        vec3 nv = vel - 1.5 * h2 * pos / pow(r, 5.0) * dl;
        vec3 np = pos + nv * dl;
        float s0 = dot(pos, N), s1 = dot(np, N);
        if (s0 * s1 < 0.0) {                                            // passed through the disk plane
          vec3 pc = mix(pos, np, s0 / (s0 - s1));
          float x = length(pc);
          if (x > RIN && x < ROUT) {
            float phi = atan(dot(pc, V), dot(pc, U));
            float swirl = phi - time * 2.4 * pow(x, -1.5) * 3.0;        // inner gas laps the outer gas
            float turb = streaks(swirl, x);
            float fine = streaks(swirl * 3.0 + 1.7, x * 2.7 + turb);
            float lanes = 0.6 + 0.4 * smoothstep(0.25, 0.75, sin(x * 3.1 + turb * 7.0) * 0.5 + 0.5); // dark lanes, bright filaments
            float temp = pow(RIN / x, 0.75) * pow(max(1.0 - sqrt(RIN / x), 0.0), 0.25) * 2.0;
            vec3 vdir = normalize(cross(N, pc));
            float beta = min(sqrt(0.5 / x), 0.7), gam = inversesqrt(1.0 - beta * beta);
            float delta = 1.0 / (gam * (1.0 - beta * dot(vdir, -normalize(nv))));   // Doppler factor
            float shift = delta * sqrt(1.0 - 1.0 / x);                   // ... times gravitational redshift
            float dens = smoothstep(RIN, RIN + 0.5, x) * (1.0 - smoothstep(ROUT * 0.5, ROUT, x)) * (0.2 + 0.8 * turb + 0.6 * fine) * lanes;
            float a = clamp(dens * 1.1, 0.0, 0.96);
            disk += tr * a * blackbody(temp * shift) * pow(shift, 3.0) * (0.9 + 2.5 * boost);
            tr *= 1.0 - a;
            if (tr < 0.02) break;
          }
        }
        pos = np; vel = nv;
      }
      vec3 col = 1.0 - exp(-disk * 1.1);                                // tone-map the very bright gas
      if (!captured) {
        col += tr * background(normalize(vel));
        // faint orange glow from light skimming the photon sphere, stronger when the hole is feeding
        col += vec3(1.0, 0.45, 0.15) * 0.18 * (1.0 + 2.0 * boost) * exp(-max(minR - 1.5, 0.0) * 1.6) * tr;
      }
      blend = smoothstep(0.55 * RB, 0.9 * RB, sqrt(dot(h, h)));          // how much of the plain scene to show
      return col;
    }
    void main() {
      vec4 scene = texture2D(tScene, vUv);
      vec4 v = invProj * vec4(vUv * 2.0 - 1.0, -1.0, 1.0);   // near plane (the far plane loses precision)
      vec3 dir = normalize((camWorld * vec4(v.xyz / v.w, 0.0)).xyz);
      vec3 pos = (camPos - holePos) / rs;
      float camR = length(pos);
      vec3 col = scene.rgb;
      float b = dot(pos, dir), c = dot(pos, pos) - RB * RB, disc = b * b - c;
      bool inside = c <= 0.0, crosses = disc > 0.0 && b < 0.0;
      if (inside || crosses) {
        if (!inside) pos += dir * (-b - sqrt(disc));                    // start where the ray enters the sphere
        // anything clearly in front of the hole is drawn normally (scene depth from the log depth buffer)
        float d = texture2D(tDepth, vUv).x;
        float viewZ = exp2(d * logFar) - 1.0;
        bool front = d < 1.0 && viewZ < holeDepth;
        float blend;
        if (!front) { vec3 traced = trace(dir, pos, blend); col = mix(traced, scene.rgb, blend); }
      }
      // getting close: the edges of your vision darken and redden
      float near = smoothstep(120.0, 8.0, camR);
      vec2 e = (vUv - 0.5) * vec2(aspect, 1.0);
      float vig = smoothstep(0.25, 1.0, length(e) * 1.25) * near;
      col = mix(col, col * vec3(0.55, 0.12, 0.08), vig * 0.85);
      gl_FragColor = vec4(col, 1.0);
    }`,
  depthTest: false, depthWrite: false,
});
const holeScene = new THREE.Scene();
holeScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), holeMaterial));
const holeCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
const _ndc = new THREE.Vector3(), _camDir = new THREE.Vector3(), _hp = new THREE.Vector3(), _size = new THREE.Vector2();
let cubeFrame = 0, cubeHole = null;
// the black hole's size in the ray tracer: about half its drawn size (the shadow comes out ~2.6x that),
// or its true event horizon when that is bigger (supermassive)
function holeRs(b) { return Math.max(0.5 * visualRadius(b), (b.radius / KM_PER_AU) * AU); }
function renderLensed(holes) {
  if (!holes.length) return false;
  camera.getWorldDirection(_camDir);
  // pick the hole that matters most on screen
  let best = null, bestScore = 0;
  for (const h of holes) {
    const rs = holeRs(h.body), pos = h.group.position;
    const dist = camera.position.distanceTo(pos), depth = _hp.copy(pos).sub(camera.position).dot(_camDir);
    const inside = dist < 30 * rs;
    if (!inside) {
      if (depth <= 0) continue;
      _ndc.copy(pos).project(camera);
      const reach = (30 * rs / depth) / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)); // influence radius in screen units
      if (Math.abs(_ndc.x) > 1 + reach * 1.2 || Math.abs(_ndc.y) > 1 + reach) continue;
    }
    const score = inside ? 1e9 : rs / Math.max(depth, 1e-6);
    if (score > bestScore) { best = h; bestScore = score; }
  }
  if (!best) return false;
  const pos = best.group.position, rs = holeRs(best.body);
  renderer.getDrawingBufferSize(_size);
  if (sceneTarget.width !== _size.x || sceneTarget.height !== _size.y) sceneTarget.setSize(_size.x, _size.y);
  best.group.visible = false; // the ray tracer draws this hole itself
  // background for bent light: refresh the cube map every few frames (or straight away for a new hole)
  if (cubeHole !== best || ++cubeFrame >= 4) {
    cubeFrame = 0; cubeHole = best;
    // the background seen through bent light only needs the sky, stars and planets: leaving out
    // asteroids, debris, trails and effects saves thousands of draw calls per update
    const hidden = [pieceBatch];
    for (const v of visuals.values()) {
      if (v.trail.visible) hidden.push(v.trail);
      if (v.belt || ["asteroid", "comet", "fragment", "debris"].includes(v.body.type)) hidden.push(v.group);
    }
    hidden.forEach((o) => { o.userData._vis = o.visible; o.visible = false; });
    cubeCamera.position.copy(pos);
    // leave out what is right next to the hole (its own explosions and shredded pieces would fill the view)
    for (const c of cubeCamera.children) if (c.near !== 12 * rs) { c.near = 12 * rs; c.updateProjectionMatrix(); }
    sky.update(cubeCamera, clock.elapsedTime); // centre the sky on the hole for this render
    cubeCamera.update(renderer, scene);
    sky.update(camera, clock.elapsedTime);
    hidden.forEach((o) => { o.visible = o.userData._vis; });
  }
  renderer.setRenderTarget(sceneTarget);
  renderer.render(scene, camera);
  renderer.setRenderTarget(null);
  best.group.visible = true;
  const u = holeMaterial.uniforms, disk = best.model.disk;
  disk.updateWorldMatrix(true, false);
  disk.getWorldDirection(u.N.value);
  u.U.value.set(1, 0, 0).applyQuaternion(disk.getWorldQuaternion(new THREE.Quaternion())).normalize();
  u.V.value.crossVectors(u.N.value, u.U.value).normalize();
  u.invProj.value.copy(camera.projectionMatrixInverse);
  u.camWorld.value.copy(camera.matrixWorld);
  u.proj.value.copy(camera.projectionMatrix);
  u.view.value.copy(camera.matrixWorldInverse);
  u.camPos.value.copy(camera.position);
  u.holePos.value.copy(pos);
  u.rs.value = rs;
  u.time.value = clock.elapsedTime;
  u.boost.value = best.flare || 0;
  u.logFar.value = Math.log2(camera.far + 1);
  u.holeDepth.value = _hp.copy(pos).sub(camera.position).dot(_camDir);
  u.aspect.value = _size.x / _size.y;
  renderer.render(holeScene, holeCamera);
  return true;
}

// ------------------------------------------------------------------ adaptive resolution
// If frames take too long (a big window, huge planets filling the screen, a ray-traced black hole),
// draw fewer pixels and let the browser scale them up; go back up when there is time to spare.
const MAX_RATIO = Math.min(devicePixelRatio, 2), MIN_RATIO = Math.min(MAX_RATIO, Math.max(1, MAX_RATIO * 0.75)); // never blurrier than 1x
let pixelRatio = MAX_RATIO, perfTime = 0, perfFrames = 0;
function adaptResolution(dt) {
  if (document.hidden || dt >= 0.1) { perfTime = 0; perfFrames = 0; return; } // a hidden or throttled tab says nothing about speed
  perfTime += dt; perfFrames++;
  if (perfTime < 1.5) return;
  const avg = perfTime / perfFrames; perfTime = 0; perfFrames = 0;
  let next = pixelRatio;
  if (avg > 1 / 45) next = Math.max(MIN_RATIO, pixelRatio * (avg > 1 / 25 ? 0.75 : 0.88));
  else if (avg < 1 / 58) next = Math.min(MAX_RATIO, pixelRatio * 1.1);
  if (Math.abs(next - pixelRatio) > 0.02) { pixelRatio = next; renderer.setPixelRatio(pixelRatio); }
}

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
  const stars = [];
  for (const v of visuals.values()) if (v.body.type === "star") { stars.push(v); if (!star || v.body.mass > star.body.mass) star = v; }
  stars.sort((a, b) => b.body.mass - a.body.mass);
  starLights.forEach((l, i) => { const s = stars[i]; l.intensity = s ? 3.2 : 0; if (s) l.position.copy(s.group.position); });
  const holes = [];
  for (const v of visuals.values()) if (v.body.type === "blackhole" && v.body.mass > 1e-3) holes.push(v);
  for (const v of visuals.values()) {
    v.group.position.lerpVectors(v.prev, v.curr, alpha);
    if (holes.length && v.body.type !== "blackhole") tidalLook(v, holes);
    const ring = v.group.userData.photonRing;
    if (ring) ring.lookAt(camera.position);
    // asteroids only get a name tag when selected, so the belt doesn't bury the planets in labels
    v.label.visible = showLabels && (v.body.type !== "asteroid" || selected === v.body.name);
    v.trail.visible = showTrails && (!v.belt || v.showTrail) && !v.model.piece; // pieces: hundreds of trails would just be noise
    v.model.update(dt, v.flare || 0);
    if (v.flare > 0) v.flare = Math.max(0, v.flare - dt / 7);
    if (v.heat > 0) { // red-hot after an impact, cooling down over ~4 seconds
      v.heat = Math.max(0, v.heat - dt / 4);
      const m = v.model.mesh.material;
      if (m.emissive) m.emissive.setRGB(1, 0.3, 0.05).multiplyScalar(v.heat * 0.9);
    }
    const glow = v.group.userData.glow;
    if (glow && v.flare > 0) { // a star that swallowed something flares up and pulses for a few seconds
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
  renderer.getDrawingBufferSize(_size);
  updatePieceBatch(camera, _size.y);
  if (tracked) {
    const v = visuals.get(tracked);
    if (!v) stopTracking();
    else if (trackArriving) {
      // glide in: ease the camera towards a spot a few body-widths away, keeping the current viewing angle.
      // Carry the camera along with the body's own motion first, or a fast planet would outrun the glide.
      const p = v.group.position, k = 1 - Math.exp(-dt * 2.6);
      if (_trackLast.lengthSq()) { _trackMove.subVectors(p, _trackLast); camera.position.add(_trackMove); controls.target.add(_trackMove); }
      _trackLast.copy(p);
      _trackDir.subVectors(camera.position, p);
      if (_trackDir.lengthSq() < 1e-8) _trackDir.set(0, 0.35, 1);
      _trackDir.normalize();
      if (_trackDir.y < 0.15) _trackDir.y = 0.15; // look slightly down on it, so the orbit plane is visible
      _trackWant.copy(p).addScaledVector(_trackDir.normalize(), trackDist);
      controls.target.lerp(p, Math.min(1, k * 1.6));
      camera.position.lerp(_trackWant, k);
      if (camera.position.distanceTo(_trackWant) < trackDist * 0.04 && controls.target.distanceTo(p) < trackDist * 0.02) trackArriving = false;
    } else {
      // stay with it: keep whatever angle/zoom the user picked with the mouse, move along with the body
      const p = v.group.position;
      followOffset.subVectors(camera.position, controls.target);
      controls.target.copy(p); camera.position.copy(p).add(followOffset);
    }
  }
  controls.update();
  sky.update(camera, clock.elapsedTime);
  fx.shakeCamera(true);
  if (!renderLensed(holes)) renderer.render(scene, camera);
  adaptResolution(dt);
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
  selected = name;
  $("btn-follow").textContent = tracked && tracked === name ? "Stop tracking" : "Track";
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
  $("banner").innerHTML = [...issues.values()].map((t) => `<div>${escapeHtml(t)}</div>`).join("");
  $("banner").classList.toggle("hidden", issues.size === 0);
}
function physicsStatus(msg) {
  if (msg.ok) { setIssue("simulation", null); toast(`The physics service is back after ${(msg.down_ms / 1000).toFixed(1)} s down. Full physics again.`, 5000, "success", "Service restored"); }
  else setIssue("simulation", "Physics service down: the realtime service keeps the planets moving on its backup physics (gravity only: no collisions or black-hole tides) until it comes back.");
}

// ------------------------------------------------------------------ running on our own (realtime service down)
// If the live connection drops, the browser keeps the simulation going with the same backup physics,
// and when the connection is back it hands its current state to the server, so nothing restarts.
let local = null, localTimer = null;
function startLocal() {
  if (local || !lastBodies.length) return;
  local = { bodies: lastBodies, t: state.t };
  localTimer = setInterval(() => {
    if (!state.running) return;
    const r = backupStep(local.bodies, speedValue() / 20);
    local.bodies = r.bodies; local.t += r.elapsed;
    applyFrame({ type: "frame", t: local.t, running: true, daysPerSecond: speedValue(), bodies: local.bodies, events: [], backup: true });
  }, 50);
}
function stopLocal() { clearInterval(localTimer); const l = local; local = null; return l; }
function localCommand(msg) { // what still works while running locally
  if (msg.type === "play" || msg.type === "pause") { state.running = msg.type === "play"; $("btn-play").textContent = state.running ? "Pause" : "Play"; return; }
  if (msg.type === "speed") return;
  toast("The live service is down, so only play, pause and speed work for now. Everything else is back once it reconnects.", 5000, "warn");
}

// ------------------------------------------------------------------ WebSocket session

function connect() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/api/stream?token=${encodeURIComponent(auth.token)}`);
  state.ws = ws;
  ws.onopen = () => { $("conn").textContent = "live"; $("conn").classList.add("ok");
    if (issues.has("realtime")) { toast("Live connection restored.", 4500, "success", "Service restored"); setIssue("realtime", null); } };
  ws.onclose = () => {
    $("conn").textContent = "offline"; $("conn").classList.remove("ok");
    if (auth.token && state.ws === ws) {
      setIssue("realtime", "Live service unreachable: the simulation keeps running in your browser on backup physics (gravity only). Reconnecting every 2 s…");
      startLocal();
      if (local) $("conn").textContent = "local";
    }
    if (auth.token && state.ws === ws) setTimeout(connect, 2000);
  };
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.type === "hello") {
      const resumed = stopLocal();
      send({ type: "speed", daysPerSecond: speedValue() });
      if (resumed) { // carry on from where the browser got to
        send({ type: "load", bodies: resumed.bodies, t: resumed.t, resume: true });
        send({ type: state.running ? "play" : "pause" });
      } else { send({ type: "load", preset: state.preset }); send({ type: "play" }); }
    }
    else if (msg.type === "frame") applyFrame(msg);
    else if (msg.type === "event" && msg.event.type === "launched") toast(`${msg.event.name} is on its way to ${msg.event.target}. Impact in ${msg.event.impact_in_days} days.`, 5000, "impact", "Launched");
    else if (msg.type === "status") physicsStatus(msg);
    else if (msg.type === "error") toast(msg.error, 5000, "warn");
  };
}

function send(msg) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(msg));
  else if (local) localCommand(msg);
  else toast("Not connected to the simulation yet");
}

const speedValue = () => +Math.pow(10, -1 + 4.56 * $("speed").value / 100).toPrecision(2);

// ------------------------------------------------------------------ controls
const effSamples = [];
$("speed").addEventListener("input", () => {
  effSamples.length = 0;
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
function loadPreset(preset) {
  state.preset = preset;
  send({ type: "load", preset });
  clearTrails();
  if (tracked) stopTracking(); // the camera stays free: pick something to follow from the Track list
}
$("btn-load").onclick = () => loadPreset($("preset").value);
$("btn-reset").onclick = () => loadPreset(state.preset);
function clearTrails() { for (const v of visuals.values()) v.count = 0; }

function addBody({ type, name, massEarths, dist, angleDeg = 0, orbit = 1 }) {
  if (!(massEarths > 0) || !(dist > 0)) return toast("Mass and distance must be positive numbers");
  const angle = (angleDeg * Math.PI) / 180;
  const center = heaviestStar() || { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, mass: 1 };
  const v = orbit * Math.sqrt((G * center.mass) / dist);
  const radius = { planet: 6000 * Math.cbrt(massEarths), asteroid: 500, comet: 300, star: 500000,
    blackhole: Math.max(1, 2.953 * massEarths * EARTH_MASS) /* event horizon = 2.95 km per solar mass */ }[type] || 6000;
  const color = { planet: "#7fd3a8", asteroid: "#9b8f80", comet: "#bfe8ff", star: "#ffd27a", blackhole: "#000000" }[type] || "#7fd3a8";
  send({ type: "add", body: {
    name: name || "New body", type, mass: massEarths * EARTH_MASS, radius, color,
    x: center.x + dist * Math.cos(angle), y: center.y + dist * Math.sin(angle), z: center.z,
    vx: center.vx - v * Math.sin(angle), vy: center.vy + v * Math.cos(angle), vz: center.vz,
  } });
}
$("btn-add").onclick = () => addBody({ type: $("add-type").value, name: $("add-name").value.trim(), massEarths: Number($("add-mass").value),
  dist: Number($("add-dist").value), angleDeg: Number($("add-angle").value), orbit: Number($("add-orbit").value) });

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
$("btn-follow").onclick = () => (tracked === selected ? stopTracking() : trackBody(selected));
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

// ------------------------------------------------------------------ central logs (admin)
// Structured logs from every service, searched through GET /api/admin/logs (the stats service keeps them).
let logsTimer = null;
async function refreshLogs() {
  const p = new URLSearchParams({ limit: "300" });
  for (const [id, key] of [["logs-service", "service"], ["logs-level", "level"], ["logs-rid", "request_id"], ["logs-q", "q"]]) {
    const v = $(id).value.trim(); if (v) p.set(key, v);
  }
  let data;
  try { data = await api("GET", `/api/admin/logs?${p}`); }
  catch (e) { $("logs-summary").textContent = `Logs unavailable: ${e.message} (the stats service collects them)`; return; }
  const services = Object.keys(data.counts).sort();
  const sel = $("logs-service");
  for (const s of services) if (![...sel.options].some((o) => o.value === s)) sel.add(new Option(s, s));
  const errs = services.reduce((n, s) => n + data.counts[s].error, 0), warns = services.reduce((n, s) => n + data.counts[s].warn, 0);
  $("logs-summary").textContent = `Showing ${data.count} of ${data.stored} stored entries (newest first) · ${errs} errors and ${warns} warnings since the collector started · ` +
    services.map((s) => `${s} ${Object.values(data.counts[s]).reduce((a, b) => a + b, 0)}`).join(" · ");
  const known = new Set(["ts", "level", "service", "msg", "request_id", "pod"]);
  $("logs-table").querySelector("tbody").innerHTML = data.logs.map((e) => {
    const extra = Object.fromEntries(Object.entries(e).filter(([k]) => !known.has(k)));
    const time = new Date(e.ts).toLocaleTimeString([], { hour12: false }) + "." + String(new Date(e.ts).getMilliseconds()).padStart(3, "0");
    return `<tr class="lv-${e.level}" title="${escapeHtml(JSON.stringify(extra))}">
      <td class="mono">${time}</td><td><span class="lvl ${e.level}">${e.level}</span></td><td>${escapeHtml(e.service)}</td>
      <td>${escapeHtml(e.msg)}${Object.keys(extra).length ? `<div class="extra mono">${escapeHtml(JSON.stringify(extra)).slice(0, 220)}</div>` : ""}</td>
      <td>${e.request_id ? `<a href="#" class="rid mono" data-rid="${escapeHtml(String(e.request_id).replace(/-f\d+$/, ""))}">${escapeHtml(String(e.request_id))}</a>` : ""}</td></tr>`;
  }).join("") || `<tr><td colspan="5" class="muted">No matching log entries</td></tr>`;
}
$("logs-table").addEventListener("click", (e) => {
  const a = e.target.closest("a.rid");
  if (a) { e.preventDefault(); $("logs-rid").value = a.dataset.rid; refreshLogs(); return; } // follow one request through every service
  const row = e.target.closest("tr");
  if (row) row.classList.toggle("open");
});
for (const id of ["logs-service", "logs-level"]) $(id).addEventListener("change", refreshLogs);
let logsSearchTimer = null; // wait until typing pauses before searching
for (const id of ["logs-rid", "logs-q"]) $(id).addEventListener("input", () => { clearTimeout(logsSearchTimer); logsSearchTimer = setTimeout(refreshLogs, 300); });
function toggleLogs(open) {
  $("logs").classList.toggle("hidden", !open);
  clearInterval(logsTimer);
  if (open) { refreshLogs(); logsTimer = setInterval(() => { if ($("logs-live").checked) refreshLogs(); }, 2000); }
}
$("btn-logs").onclick = () => toggleLogs(true);
$("btn-logs-close").onclick = () => toggleLogs(false);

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

// ------------------------------------------------------------------ AI agent
// The agent service turns plain English into actions; the browser carries them out on its live session.
const agentHistory = [];
function agentState() {
  const sun = heaviestStar();
  const bodies = lastBodies.filter((b) => !isPiece(b) && !isBeltAsteroid(b)).map((b) => {
    const o = sun && b !== sun ? orbitInfo(b, sun) : null;
    return { name: b.name, type: b.type, mass_earths: +(b.mass / EARTH_MASS).toPrecision(4),
      distance_au: sun ? +Math.hypot(b.x - sun.x, b.y - sun.y, b.z - sun.z).toFixed(3) : 0,
      orbit: !o ? "-" : !o.bound ? "escaping" : o.e < 0.1 ? "round" : o.e < 0.5 ? "oval" : "very stretched" };
  });
  return { day: state.t, days_per_second: speedValue(), running: state.running, preset: state.preset, bodies,
    belt_count: lastBodies.filter(isBeltAsteroid).length };
}
function findName(name) {
  if (!name) return null;
  const n = String(name).toLowerCase();
  return (lastBodies.find((b) => b.name.toLowerCase() === n) || lastBodies.find((b) => b.name.toLowerCase().includes(n)) || {}).name || null;
}
const ORBITS = { circular: 1, falling: 0.7, escaping: 1.3, drop: 0, backwards: -1 };
function applyAgentAction(a) {
  const body = (n) => lastBodies.find((b) => b.name === findName(n));
  switch (a.action) {
    case "load_scenario": $("preset").value = a.preset; loadPreset(a.preset); break;
    case "change_mass": { const b = body(a.name); if (b) send({ type: "update", name: b.name, changes: { mass: b.mass * a.factor } }); break; }
    case "change_velocity": { const b = body(a.name); if (b) send({ type: "update", name: b.name, changes: { velocityScale: a.factor || 1e-9 } }); break; }
    case "remove_body": { const b = body(a.name); if (b) send({ type: "remove", name: b.name }); break; }
    case "add_body": addBody({ type: a.type, name: a.name, massEarths: a.mass_earths, dist: a.distance_au, angleDeg: a.angle_deg || 0,
      orbit: ORBITS[a.orbit] ?? 1 }); break;
    case "launch_asteroid": { const b = body(a.target); if (b) send({ type: "launch", target: b.name, radiusKm: a.radius_km || 60, travelDays: a.travel_days || 40 }); break; }
    case "set_speed": send({ type: "speed", daysPerSecond: a.days_per_second }); break;
    case "track_body": { const b = body(a.name); if (b) trackBody(b.name); break; }
    case "play": send({ type: "play" }); break;
    case "pause": send({ type: "pause" }); break;
  }
}
function agentMessage(role, text, extra = "") {
  const div = document.createElement("div");
  div.className = `msg ${role}`;
  div.textContent = text;
  if (extra) { const s = document.createElement("span"); s.className = "acts"; s.textContent = extra; div.appendChild(s); }
  $("agent-log").appendChild(div);
  $("agent-log").scrollTop = $("agent-log").scrollHeight;
}
async function askAgent(message) {
  if (!message.trim()) return;
  agentMessage("user", message);
  $("agent-input").value = "";
  $("agent-suggestions").classList.add("hidden");
  try {
    const r = await api("POST", "/api/agent/chat", { message, state: agentState(), history: agentHistory.slice(-6) });
    agentHistory.push({ role: "user", text: message }, { role: "assistant", text: r.reply });
    const acts = r.actions.map((a) => a.action.replace(/_/g, " ") + (a.name || a.target || a.preset ? `: ${a.name || a.target || a.preset}` : "")).join(" · ");
    agentMessage("ai", r.reply, acts ? `actions: ${acts}` : r.note || "");
    showAgentMode(r.mode);
    r.actions.forEach((a, i) => setTimeout(() => applyAgentAction(a), i * 150));
  } catch (e) {
    agentMessage("ai", `The AI agent is unavailable right now (${e.message}). Everything else keeps working.`);
  }
}
$("btn-agent").onclick = () => {
  $("agent-panel").classList.toggle("hidden");
  if ($("agent-panel").classList.contains("hidden")) return;
  $("agent-input").focus();
  api("GET", "/api/agent/capabilities").then((c) => showAgentMode(c.mode)).catch(() => {});
};
// Which "brain" answers: the free built-in assistant, or a real LLM (Claude on Amazon Bedrock)
function showAgentMode(mode) {
  const llm = mode === "bedrock";
  $("agent-mode").textContent = llm ? "Amazon Bedrock" : "demo mode";
  $("agent-mode").className = `pill ${llm ? "ok" : "slow"}`;
  $("agent-note").classList.toggle("hidden", llm);
  $("agent-note").innerHTML = "Answers come from a built-in demo assistant (free, no LLM). It understands common requests and " +
    "questions about the simulation. On AWS, an account with <b>Amazon Bedrock</b> model access can plug in a real LLM (Claude) " +
    "by setting <code>AGENT_MODE=bedrock</code> on the agent service: same chat, same actions.";
}
$("btn-agent-close").onclick = () => $("agent-panel").classList.add("hidden");
$("agent-form").onsubmit = (e) => { e.preventDefault(); askAgent($("agent-input").value); };
$("agent-suggestions").addEventListener("click", (e) => { if (e.target.classList.contains("chip")) askAgent(e.target.textContent); });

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
  stopLocal();
  const ws = state.ws; state.ws = null; if (ws) ws.close();
  for (const name of [...visuals.keys()]) removeVisual(name);
  ["topbar", "controls", "inspector", "hint"].forEach((id) => $(id).classList.add("hidden"));
  toggleChaos(false);
  toggleLogs(false);
  $("agent-panel").classList.add("hidden");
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
  $("btn-logs").classList.toggle("hidden", auth.role !== "admin");
  $("speed-label").textContent = `${speedValue()} days/s`;
  refreshScenarios();
  connect();
}

if (auth.token) start();
