// The night sky: the real Milky Way, ~5,000 real stars (to magnitude 6, i.e. what the naked eye sees)
// and constellation names. Stars and Milky Way use real coordinates, so they line up with each other.
// The whole sky is then turned so the Milky Way runs across the middle of the view with its bright
// core behind the Sun (prettier than the true orientation, where it is tilted ~60 degrees).
// Star data: d3-celestial by Olaf Frohn (BSD-3), Milky Way texture: Solar System Scope (CC BY 4.0).
import * as THREE from "three";
import { CSS2DObject } from "three/addons/renderers/CSS2DRenderer.js";

const DATA = "https://cdn.jsdelivr.net/gh/ofrohn/d3-celestial@master/data/";
const D2R = Math.PI / 180;
const OBLIQUITY = 23.4393 * D2R; // tilt between Earth's equator and its orbit
const cosE = Math.cos(OBLIQUITY), sinE = Math.sin(OBLIQUITY);
const R_STARS = 40000, R_LINES = 39000, R_MILKYWAY = 45000;

// Right ascension / declination (degrees) -> direction in the scene.
// equatorial -> ecliptic, then the same axis mapping the planets use (sim z = scene y).
function equatorialToScene(raDeg, decDeg, radius) {
  const ra = raDeg * D2R, dec = decDeg * D2R;
  const xq = Math.cos(dec) * Math.cos(ra), yq = Math.cos(dec) * Math.sin(ra), zq = Math.sin(dec);
  const xe = xq, ye = yq * cosE + zq * sinE, ze = -yq * sinE + zq * cosE;
  return new THREE.Vector3(xe, ze, -ye).multiplyScalar(radius);
}

// Approximate star colour from its B-V colour index (blue-white hot stars -> orange-red cool stars)
function bvToColor(bv) {
  bv = Math.min(2, Math.max(-0.4, Number.isFinite(bv) ? bv : 0.6));
  const t = 4600 * (1 / (0.92 * bv + 1.7) + 1 / (0.92 * bv + 0.62)) / 100; // temperature / 100
  let r, g, b;
  if (t <= 66) { r = 255; g = 99.47 * Math.log(t) - 161.12; b = t <= 19 ? 0 : 138.52 * Math.log(t - 10) - 305.04; }
  else { r = 329.7 * Math.pow(t - 60, -0.1332); g = 288.12 * Math.pow(t - 60, -0.0755); b = 255; }
  const c = (x) => Math.min(255, Math.max(0, x)) / 255;
  return [c(r), c(g), c(b)];
}

function milkyWay() {
  // The Milky Way image is a map in galactic coordinates. The shader turns each viewing
  // direction into galactic longitude/latitude, so the band lands in its true place in the sky.
  const eclToEq = new THREE.Matrix3().set(1, 0, 0, 0, cosE, -sinE, 0, sinE, cosE);
  const eqToGal = new THREE.Matrix3().set(
    -0.0548755604, -0.8734370902, -0.4838350155,
    0.4941094279, -0.4448296300, 0.7469822445,
    -0.8676661490, -0.1980763734, 0.4559837762);
  const tex = new THREE.TextureLoader().load("textures/2k_stars_milky_way.jpg", () => (mesh.visible = true));
  tex.colorSpace = THREE.NoColorSpace;
  const mat = new THREE.ShaderMaterial({
    uniforms: { map: { value: tex }, eclToGal: { value: eqToGal.multiply(eclToEq) }, brightness: { value: 1.6 } },
    vertexShader: `varying vec3 vDir;
      void main() { vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `uniform sampler2D map; uniform mat3 eclToGal; uniform float brightness; varying vec3 vDir;
      void main() {
        vec3 d = normalize(vDir);
        vec3 g = eclToGal * vec3(d.x, -d.z, d.y);
        float l = atan(g.y, g.x);
        float b = asin(clamp(g.z, -1.0, 1.0));
        vec2 uv = vec2(fract(0.5 - l / 6.2831853), 0.5 + b / 3.14159265);
        gl_FragColor = vec4(texture2D(map, uv).rgb * brightness, 1.0);
      }`,
    side: THREE.BackSide, depthWrite: false, depthTest: false,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(R_MILKYWAY, 64, 32), mat);
  mesh.renderOrder = -3;
  mesh.visible = false; // until the texture arrives (black background otherwise)
  mesh.frustumCulled = false;
  return mesh;
}

function starPoints(features) {
  const n = features.length;
  const pos = new Float32Array(n * 3), col = new Float32Array(n * 3), size = new Float32Array(n), phase = new Float32Array(n);
  features.forEach((f, i) => {
    const [ra, dec] = f.geometry.coordinates;
    const p = equatorialToScene(ra, dec, R_STARS);
    pos.set([p.x, p.y, p.z], i * 3);
    col.set(bvToColor(parseFloat(f.properties.bv)), i * 3);
    size[i] = Math.max(1.4, Math.min(11, (6.6 - f.properties.mag) * 1.45));
    phase[i] = Math.random() * 100;
  });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geo.setAttribute("starColor", new THREE.BufferAttribute(col, 3));
  geo.setAttribute("size", new THREE.BufferAttribute(size, 1));
  geo.setAttribute("phase", new THREE.BufferAttribute(phase, 1));
  const mat = new THREE.ShaderMaterial({
    uniforms: { time: { value: 0 }, pixelRatio: { value: Math.min(devicePixelRatio, 2) } },
    vertexShader: `attribute vec3 starColor; attribute float size; attribute float phase;
      uniform float time; uniform float pixelRatio; varying vec3 vColor; varying float vTwinkle;
      void main() {
        vColor = starColor;
        vTwinkle = 0.82 + 0.18 * sin(time * (1.5 + mod(phase, 2.0)) + phase);
        gl_PointSize = size * pixelRatio;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `varying vec3 vColor; varying float vTwinkle;
      void main() {
        float r = length(gl_PointCoord - 0.5);
        float core = smoothstep(0.5, 0.0, r);
        gl_FragColor = vec4(vColor * vTwinkle, core * core);
      }`,
    transparent: true, depthWrite: false, depthTest: false, blending: THREE.AdditiveBlending,
  });
  const points = new THREE.Points(geo, mat);
  points.renderOrder = -2;
  points.frustumCulled = false;
  return points;
}

// Rotation that puts the galactic plane flat (around the horizon of the default view)
// and the galactic centre (in Sagittarius) straight ahead, behind the Sun.
function galacticAlignment() {
  const north = equatorialToScene(192.85948, 27.12825, 1).normalize();  // galactic north pole
  const centre = equatorialToScene(266.40510, -28.93617, 1);              // galactic centre
  centre.addScaledVector(north, -centre.dot(north)).normalize();
  const z = centre.clone().negate();           // centre -> scene -z (straight ahead from the start view)
  const x = new THREE.Vector3().crossVectors(north, z).normalize();
  const basis = new THREE.Matrix4().makeBasis(x, north, z);
  return new THREE.Quaternion().setFromRotationMatrix(basis.transpose());
}

function label(text, pos, className) {
  const div = document.createElement("div");
  div.className = className; div.textContent = text;
  const obj = new CSS2DObject(div);
  obj.position.copy(pos);
  return obj;
}

export function createSky(scene) {
  const group = new THREE.Group();
  const parts = { milkyWay: milkyWay(), stars: null, constLabels: new THREE.Group(), starLabels: new THREE.Group() };
  group.add(parts.milkyWay, parts.constLabels, parts.starLabels);
  // tilt down ~15 degrees so the band crosses the middle of the screen in the default (slightly downward) view
  const tilt = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(-15));
  group.quaternion.copy(tilt.multiply(galacticAlignment()));
  scene.add(group);

  const getJson = (f) => fetch(DATA + f).then((r) => { if (!r.ok) throw new Error(f); return r.json(); });
  Promise.all([getJson("stars.6.json"), getJson("constellations.json")])
    .then(([stars, cons]) => {
      parts.stars = starPoints(stars.features);
      group.add(parts.stars);
      for (const c of cons.features) {
        if (c.geometry && c.geometry.type === "Point") {
          parts.constLabels.add(label(c.properties.en || c.properties.name, equatorialToScene(...c.geometry.coordinates, R_LINES), "const-label"));
        }
      }
      applyVisibility();
      // names for the brightest stars (Sirius, Vega, Betelgeuse...)
      const bright = stars.features.filter((f) => f.properties.mag < 1.6);
      return getJson("starnames.json").then((names) => {
        for (const f of bright) {
          const n = names[f.id];
          if (n && n.name) parts.starLabels.add(label(n.name, equatorialToScene(...f.geometry.coordinates, R_STARS), "star-label"));
        }
        applyVisibility();
      });
    })
    .catch((e) => console.warn("Star catalogue could not be loaded:", e.message));

  const show = { milkyWay: true, constellations: true, starNames: true };
  function applyVisibility() {
    parts.milkyWay.material.uniforms.brightness.value = show.milkyWay ? 1.6 : 0;
    parts.constLabels.visible = show.constellations;
    parts.constLabels.children.forEach((l) => (l.visible = show.constellations));
    parts.starLabels.children.forEach((l) => (l.visible = show.starNames));
  }

  return {
    update(camera, time) {
      group.position.copy(camera.position); // the sky is "infinitely" far away: it moves with you
      if (parts.stars) parts.stars.material.uniforms.time.value = time;
    },
    set(option, value) { show[option] = value; applyVisibility(); },
  };
}
