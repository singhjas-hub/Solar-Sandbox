// Realistic 3D models for the bodies: photo textures, axial tilt, spin, clouds, atmospheres,
// Saturn's rings and a glowing Sun. Textures: Solar System Scope (CC BY 4.0), served from /textures.
// If a texture is missing the body simply keeps its plain colour.
import * as THREE from "three";

const loader = new THREE.TextureLoader();
const cache = new Map();
function loadTexture(file, onLoad, color = true) {
  if (!cache.has(file)) {
    cache.set(file, new Promise((resolve) => {
      loader.load(`textures/${file}`, (t) => {
        t.colorSpace = color ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        t.anisotropy = 8;
        resolve(t);
      }, undefined, () => resolve(null));
    }));
  }
  cache.get(file).then((t) => t && onLoad(t));
}

// Lava cracks for a devastated planet, drawn once on a canvas (no image download needed)
let lavaTexture = null;
function getLavaTexture() {
  if (lavaTexture) return lavaTexture;
  const c = document.createElement("canvas"); c.width = 1024; c.height = 512;
  const g = c.getContext("2d");
  g.fillStyle = "#000"; g.fillRect(0, 0, c.width, c.height);
  // big glowing magma seas
  for (let i = 0; i < 40; i++) {
    const x = Math.random() * c.width, y = 60 + Math.random() * (c.height - 120), r = 20 + Math.random() * 90;
    const grad = g.createRadialGradient(x, y, 0, x, y, r);
    grad.addColorStop(0, "rgba(255,190,90,0.9)"); grad.addColorStop(0.5, "rgba(255,90,20,0.45)"); grad.addColorStop(1, "rgba(120,20,0,0)");
    g.fillStyle = grad; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
  }
  // a network of thin cracks
  g.lineCap = "round";
  for (let i = 0; i < 220; i++) {
    let x = Math.random() * c.width, y = Math.random() * c.height, a = Math.random() * Math.PI * 2;
    g.strokeStyle = `rgba(255,${120 + Math.random() * 100},40,${0.5 + Math.random() * 0.5})`;
    g.lineWidth = 0.6 + Math.random() * 2.2;
    g.beginPath(); g.moveTo(x, y);
    for (let k = 0; k < 8 + Math.random() * 14; k++) {
      a += (Math.random() - 0.5) * 1.2; x += Math.cos(a) * 14; y += Math.sin(a) * 9; g.lineTo(x, y);
    }
    g.stroke();
  }
  lavaTexture = new THREE.CanvasTexture(c);
  lavaTexture.colorSpace = THREE.SRGBColorSpace;
  return lavaTexture;
}

// tilt = axial tilt (deg), day = rotation period in Earth days (negative = spins backwards)
const CATALOG = {
  Sun: { map: "2k_sun.jpg", tilt: 7.25, day: 25.4 },
  Mercury: { map: "2k_mercury.jpg", tilt: 0.03, day: 58.6 },
  Venus: { map: "2k_venus_atmosphere.jpg", tilt: 177.4, day: -243, atmosphere: 0xffe0a8 },
  Earth: { map: "2k_earth_daymap.jpg", clouds: "2k_earth_clouds.jpg", tilt: 23.44, day: 1, atmosphere: 0x5ea8ff },
  Mars: { map: "2k_mars.jpg", tilt: 25.19, day: 1.03, atmosphere: 0xff9a6a, atmosphereStrength: 0.5 },
  Jupiter: { map: "2k_jupiter.jpg", tilt: 3.13, day: 0.41, atmosphere: 0xf4d4a8, atmosphereStrength: 0.5 },
  Saturn: { map: "2k_saturn.jpg", ring: "2k_saturn_ring_alpha.png", tilt: 26.73, day: 0.44, atmosphere: 0xf3e3b0, atmosphereStrength: 0.4 },
  Uranus: { map: "2k_uranus.jpg", tilt: 97.77, day: -0.72, atmosphere: 0xa6f0f5 },
  Neptune: { map: "2k_neptune.jpg", tilt: 28.32, day: 0.67, atmosphere: 0x5d83ff },
  Moon: { map: "2k_moon.jpg", tilt: 6.7, day: 27.3 },
};
const BY_TYPE = {
  star: { map: "2k_sun.jpg", tint: true, tilt: 7, day: 25 },
  moon: { map: "2k_moon.jpg", tilt: 0, day: 27 },
  asteroid: { map: "2k_ceres_fictional.jpg", tilt: 4, day: 0.4 },
  comet: { map: "2k_haumea_fictional.jpg", tilt: 10, day: 0.3 },
  planet: { maps: ["2k_makemake_fictional.jpg", "2k_eris_fictional.jpg", "2k_haumea_fictional.jpg", "2k_ceres_fictional.jpg"], tint: true, tilt: 15, day: 0.8 },
};

function hash(s) { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0; return Math.abs(h); }

let glowTexture = null;
export function getGlowTexture() {
  if (glowTexture) return glowTexture;
  const c = document.createElement("canvas"); c.width = c.height = 256;
  const g = c.getContext("2d");
  const grad = g.createRadialGradient(128, 128, 0, 128, 128, 128);
  grad.addColorStop(0, "rgba(255,255,255,1)");
  grad.addColorStop(0.15, "rgba(255,240,200,0.85)");
  grad.addColorStop(0.4, "rgba(255,190,90,0.25)");
  grad.addColorStop(1, "rgba(255,150,50,0)");
  g.fillStyle = grad; g.fillRect(0, 0, 256, 256);
  glowTexture = new THREE.CanvasTexture(c);
  glowTexture.colorSpace = THREE.SRGBColorSpace;
  return glowTexture;
}

// Soft glow around the edge of a planet (thicker towards the rim, like a real atmosphere)
function atmosphereMaterial(color, strength = 0.9) {
  return new THREE.ShaderMaterial({
    uniforms: { glowColor: { value: new THREE.Color(color) }, strength: { value: strength } },
    vertexShader: `#include <common>
      #include <logdepthbuf_pars_vertex>
      varying vec3 vNormal; varying vec3 vView;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vNormal = normalize(normalMatrix * normal);
        vView = normalize(-mv.xyz);
        gl_Position = projectionMatrix * mv;
        #include <logdepthbuf_vertex>
      }`,
    fragmentShader: `#include <logdepthbuf_pars_fragment>
      uniform vec3 glowColor; uniform float strength; varying vec3 vNormal; varying vec3 vView;
      void main() {
        #include <logdepthbuf_fragment>
        float rim = 1.0 - max(dot(normalize(vNormal), normalize(vView)), 0.0);
        gl_FragColor = vec4(glowColor, pow(rim, 2.5) * strength);
      }`,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.FrontSide,
  });
}

function ringGeometry(inner, outer) {
  const geo = new THREE.RingGeometry(inner, outer, 160, 1);
  const pos = geo.attributes.position, uv = geo.attributes.uv, v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) { // map the ring texture radially (inner edge -> outer edge)
    v.fromBufferAttribute(pos, i);
    uv.setXY(i, (v.length() - inner) / (outer - inner), 0.5);
  }
  return geo;
}

// Belt asteroids: one shared lumpy rock shape + material, so 150 of them stay cheap to draw
let beltGeometry = null, beltMaterial = null;
function beltModel(body) {
  if (!beltGeometry) {
    beltGeometry = new THREE.IcosahedronGeometry(1, 1);
    const p = beltGeometry.attributes.position, v = new THREE.Vector3();
    for (let i = 0; i < p.count; i++) { v.fromBufferAttribute(p, i).multiplyScalar(0.75 + Math.random() * 0.5); p.setXYZ(i, v.x, v.y, v.z); }
    beltGeometry.computeVertexNormals();
    beltMaterial = new THREE.MeshStandardMaterial({ color: 0x9a9088, roughness: 1, flatShading: true });
    loadTexture("2k_ceres_fictional.jpg", (t) => { beltMaterial.map = t; beltMaterial.color.set(0xcfc6bb); beltMaterial.needsUpdate = true; });
  }
  const root = new THREE.Group(), stretch = new THREE.Group(), tiltGroup = new THREE.Group();
  const mesh = new THREE.Mesh(beltGeometry, beltMaterial);
  mesh.userData.name = body.name;
  mesh.rotation.set(Math.random() * 6, Math.random() * 6, Math.random() * 6);
  tiltGroup.add(mesh); stretch.add(tiltGroup); root.add(stretch);
  // a faint dot that stays visible from far away, so the belt reads as a band of rocks
  root.add(beltDot());
  const spin = new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5);
  return { root, stretch, mesh, tiltGroup, update(dt) { mesh.rotation.x += spin.x * dt; mesh.rotation.y += spin.y * dt; }, dispose() {} };
}

let dotGeometry = null, dotMaterial = null;
function beltDot() {
  if (!dotGeometry) {
    dotGeometry = new THREE.BufferGeometry();
    dotGeometry.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0], 3));
    dotMaterial = new THREE.PointsMaterial({ color: 0xb8ab98, size: 2.2, sizeAttenuation: false, transparent: true, opacity: 0.75, depthWrite: false });
  }
  const p = new THREE.Points(dotGeometry, dotMaterial);
  p.raycast = () => {}; // clicks go to the rock itself
  return p;
}

// Fragments (from spaghettification) and impact debris: small glowing blobs.
// A black hole can shred bodies into hundreds of pieces. Drawn one by one (a mesh plus a glow each)
// that is hundreds of draw calls per frame, which is what made the GPU struggle. Instead every piece
// is drawn by two shared objects: one instanced mesh for the blobs and one point cloud for the glows.
// Each piece keeps its own (invisible) group, so positions, stretching, clicking and labels work as before.
const MAX_BATCH = 512;
const pieceGeometry = new THREE.IcosahedronGeometry(1, 1);
const batchMembers = new Set();
const pieceMesh = new THREE.InstancedMesh(pieceGeometry, new THREE.MeshBasicMaterial({ color: 0xffffff }), MAX_BATCH);
pieceMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
pieceMesh.setColorAt(0, new THREE.Color()); // creates the per-instance colour buffer
pieceMesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
pieceMesh.frustumCulled = false; pieceMesh.count = 0;
pieceMesh.raycast = () => {}; // clicks go to each piece's own proxy mesh
const glowGeo = new THREE.BufferGeometry();
glowGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(MAX_BATCH * 3), 3).setUsage(THREE.DynamicDrawUsage));
glowGeo.setAttribute("color", new THREE.BufferAttribute(new Float32Array(MAX_BATCH * 3), 3).setUsage(THREE.DynamicDrawUsage));
glowGeo.setAttribute("size", new THREE.BufferAttribute(new Float32Array(MAX_BATCH), 1).setUsage(THREE.DynamicDrawUsage));
const glowMat = new THREE.ShaderMaterial({
  uniforms: { map: { value: null }, scale: { value: 500 } },
  vertexShader: `#include <common>
    #include <logdepthbuf_pars_vertex>
    attribute float size; varying vec3 vColor; uniform float scale;
    void main() { vColor = color; vec4 mv = modelViewMatrix * vec4(position, 1.0);
      gl_PointSize = min(size * scale / -mv.z, 512.0); gl_Position = projectionMatrix * mv;
      #include <logdepthbuf_vertex>
    }`,
  fragmentShader: `#include <logdepthbuf_pars_fragment>
    uniform sampler2D map; varying vec3 vColor;
    void main() {
      #include <logdepthbuf_fragment>
      vec4 t = texture2D(map, gl_PointCoord); gl_FragColor = vec4(vColor * t.rgb, t.a * 0.8); }`,
  vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
});
const pieceGlows = new THREE.Points(glowGeo, glowMat);
pieceGlows.frustumCulled = false; pieceGlows.raycast = () => {};
export const pieceBatch = new THREE.Group();
pieceBatch.add(pieceMesh, pieceGlows);
const _wp = new THREE.Vector3(), _ws = new THREE.Vector3(), _wq = new THREE.Quaternion();
// call once per frame, after the pieces have moved
export function updatePieceBatch(camera, drawingHeight) {
  glowMat.uniforms.map.value ||= getGlowTexture();
  glowMat.uniforms.scale.value = drawingHeight / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
  const pos = glowGeo.attributes.position.array, col = glowGeo.attributes.color.array, size = glowGeo.attributes.size.array;
  let i = 0;
  for (const m of batchMembers) {
    if (i >= MAX_BATCH) break;
    if (!m.root.parent) continue;
    m.mesh.updateWorldMatrix(true, false);
    pieceMesh.setMatrixAt(i, m.mesh.matrixWorld);
    pieceMesh.setColorAt(i, m.color);
    m.mesh.matrixWorld.decompose(_wp, _wq, _ws);
    pos[i * 3] = _wp.x; pos[i * 3 + 1] = _wp.y; pos[i * 3 + 2] = _wp.z;
    col[i * 3] = m.glow.r; col[i * 3 + 1] = m.glow.g; col[i * 3 + 2] = m.glow.b;
    size[i] = 4 * Math.max(_ws.x, _ws.y, _ws.z);
    i++;
  }
  pieceMesh.count = i;
  pieceMesh.instanceMatrix.needsUpdate = true;
  if (pieceMesh.instanceColor) pieceMesh.instanceColor.needsUpdate = true;
  glowGeo.setDrawRange(0, i);
  for (const a of ["position", "color", "size"]) glowGeo.attributes[a].needsUpdate = true;
}
const proxyMaterial = new THREE.MeshBasicMaterial({ visible: false });
function pieceModel(body) {
  const c = new THREE.Color(body.color);
  const color = body.type === "debris" ? new THREE.Color(0xffb070) : c.clone().lerp(new THREE.Color(0xffc080), 0.35);
  const glow = body.type === "debris" ? new THREE.Color(0xff9040) : c.clone().lerp(new THREE.Color(0xffaa55), 0.5);
  const root = new THREE.Group(), stretch = new THREE.Group(), tiltGroup = new THREE.Group();
  const mesh = new THREE.Mesh(pieceGeometry, proxyMaterial); // invisible stand-in: position, size and clicks
  mesh.userData.name = body.name;
  tiltGroup.add(mesh); stretch.add(tiltGroup); root.add(stretch);
  const member = { root, mesh, color, glow };
  batchMembers.add(member);
  return { root, stretch, mesh, tiltGroup, piece: true, update() {}, dispose() { batchMembers.delete(member); } };
}

// Black hole: a perfectly black event horizon, a thin bright photon ring, a hot turbulent accretion
// disk (white-blue near the hole, orange-red further out, brighter on the side spinning towards you:
// relativistic beaming) and faint jets along its axis. app.js adds gravitational lensing on top.
function blackHoleModel(body) {
  const root = new THREE.Group(), stretch = new THREE.Group(), tiltGroup = new THREE.Group();
  stretch.add(tiltGroup); root.add(stretch);
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 64, 32), new THREE.MeshBasicMaterial({ color: 0x000000 }));
  mesh.userData.name = body.name;
  tiltGroup.add(mesh);
  const diskMat = new THREE.ShaderMaterial({
    uniforms: { time: { value: 0 }, boost: { value: 0 } },
    vertexShader: `#include <common>
      #include <logdepthbuf_pars_vertex>
      varying vec2 vPos;
      void main() { vPos = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        #include <logdepthbuf_vertex>
      }`,
    fragmentShader: `#include <logdepthbuf_pars_fragment>
      uniform float time; uniform float boost; varying vec2 vPos;
      float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float noise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y); }
      void main() {
        #include <logdepthbuf_fragment>
        float r = length(vPos);                        // 1.25 (inner edge) .. 7 (outer edge)
        float t = clamp((r - 1.25) / 5.75, 0.0, 1.0);
        float a = atan(vPos.y, vPos.x);
        float spin = a + time * 1.6 / (r * r) ;          // inner gas orbits much faster (Kepler)
        float turb = noise(vec2(spin * 4.0, r * 3.0)) * 0.6 + noise(vec2(spin * 11.0, r * 9.0)) * 0.4;
        float bands = 0.7 + 0.3 * sin(r * 14.0 + turb * 4.0);
        float beaming = 1.0 + 0.75 * sin(a);            // gas moving towards you looks brighter
        vec3 hot = vec3(0.9, 0.95, 1.0), warm = vec3(1.0, 0.6, 0.2), cool = vec3(0.55, 0.08, 0.03);
        vec3 col = t < 0.3 ? mix(hot, warm, t / 0.3) : mix(warm, cool, (t - 0.3) / 0.7);
        float alpha = smoothstep(0.0, 0.04, t) * (1.0 - smoothstep(0.6, 1.0, t)) * (0.35 + 0.65 * turb) * bands;
        gl_FragColor = vec4(col * (1.4 + boost) * beaming, alpha);
      }`,
    transparent: true, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthWrite: false,
  });
  const disk = new THREE.Mesh(new THREE.RingGeometry(1.25, 7, 160, 6), diskMat);
  disk.rotation.x = -Math.PI / 2 + 0.3;
  tiltGroup.add(disk);
  // jets of gas shot out along the spin axis
  const jetMat = new THREE.MeshBasicMaterial({ color: 0x8fb8ff, transparent: true, opacity: 0.18, blending: THREE.AdditiveBlending,
    depthWrite: false, side: THREE.DoubleSide });
  for (const dir of [1, -1]) {
    const jet = new THREE.Mesh(new THREE.ConeGeometry(0.45, 14, 24, 1, true), jetMat);
    jet.geometry.translate(0, -7, 0);
    jet.rotation.x = disk.rotation.x + Math.PI / 2 + (dir < 0 ? Math.PI : 0);
    tiltGroup.add(jet);
  }
  const ring = new THREE.Mesh(new THREE.RingGeometry(1.0, 1.06, 160),
    new THREE.MeshBasicMaterial({ color: 0xffd9a0, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide }));
  root.add(ring); // turned to face the camera every frame (app.js), like the light bent around the hole
  root.userData.photonRing = ring;
  root.userData.blackHole = true;
  const aura = new THREE.Sprite(new THREE.SpriteMaterial({ map: getGlowTexture(), color: 0xff5a20, transparent: true, opacity: 0.3,
    blending: THREE.AdditiveBlending, depthWrite: false }));
  aura.scale.setScalar(11);
  tiltGroup.add(aura);
  let t = 0;
  return { root, stretch, mesh, tiltGroup, disk,
    update(dt, flare = 0) {
      t += dt;
      diskMat.uniforms.time.value = t;
      diskMat.uniforms.boost.value = flare * 1.5;
      jetMat.opacity = 0.12 + 0.1 * Math.sin(t * 7) * Math.sin(t * 3.1) + flare * 0.4;
      aura.material.opacity = 0.22 + 0.08 * Math.sin(t * 1.3) + flare * 0.3;
    },
    dispose() { root.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); }); } };
}

export const isBeltAsteroid = (body) => body.name.startsWith("Belt-");

/**
 * Builds the 3D model for one body. Returns { root, mesh, tiltGroup, update(dt) }.
 * root: positioned in the scene; tiltGroup: scaled to the body's visual size; mesh: used for clicking.
 */
export function buildBodyModel(body) {
  if (body.type === "asteroid") return beltModel(body); // all asteroids are lumpy rocks
  if (body.type === "fragment" || body.type === "debris") return pieceModel(body);
  if (body.type === "blackhole") return blackHoleModel(body);
  const spec = CATALOG[body.name] || BY_TYPE[body.type] || BY_TYPE.planet;
  const root = new THREE.Group();
  const stretch = new THREE.Group(); // stretched towards a nearby black hole (spaghettification)
  const tiltGroup = new THREE.Group();
  tiltGroup.rotation.z = THREE.MathUtils.degToRad(spec.tilt || 0);
  stretch.add(tiltGroup);
  root.add(stretch);
  const isStar = body.type === "star";
  const isHole = body.type === "blackhole";

  let material;
  if (isHole) material = new THREE.MeshBasicMaterial({ color: 0x000000 });
  else if (isStar) material = new THREE.MeshBasicMaterial({ color: new THREE.Color(body.color) });
  else material = new THREE.MeshStandardMaterial({ color: new THREE.Color(body.color), roughness: 1, metalness: 0 });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 64, 32), material);
  mesh.userData.name = body.name;
  tiltGroup.add(mesh);

  const mapFile = spec.maps ? spec.maps[hash(body.name) % spec.maps.length] : spec.map;
  if (mapFile && !isHole) {
    loadTexture(mapFile, (t) => {
      material.map = t;
      // real planets show their true colours; invented bodies keep a hint of the colour you picked
      material.color = spec.tint ? new THREE.Color(body.color).lerp(new THREE.Color(0xffffff), isStar ? 0.35 : 0.55) : new THREE.Color(0xffffff);
      material.needsUpdate = true;
    });
  }

  const spinners = [{ obj: mesh, rate: spec.day ? (2 * Math.PI / 24) / spec.day : 0 }];

  let cloudMat = null, atmoMat = null;
  if (spec.clouds) {
    cloudMat = new THREE.MeshStandardMaterial({ color: 0xffffff, transparent: true, opacity: 0.9, depthWrite: false, roughness: 1 });
    const clouds = new THREE.Mesh(new THREE.SphereGeometry(1.012, 64, 32), cloudMat);
    clouds.visible = false;
    loadTexture(spec.clouds, (t) => { cloudMat.alphaMap = t; cloudMat.needsUpdate = true; clouds.visible = true; }, false);
    tiltGroup.add(clouds);
    spinners.push({ obj: clouds, rate: spinners[0].rate * 1.15 });
  }
  if (spec.atmosphere && !isStar) {
    atmoMat = atmosphereMaterial(spec.atmosphere, spec.atmosphereStrength);
    const atmo = new THREE.Mesh(new THREE.SphereGeometry(1.08, 48, 24), atmoMat);
    tiltGroup.add(atmo);
  }
  if (spec.ring) {
    const ringMat = new THREE.MeshBasicMaterial({ color: 0xd8c9a0, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthWrite: false });
    const ring = new THREE.Mesh(ringGeometry(1.24, 2.27), ringMat);
    ring.rotation.x = -Math.PI / 2; // lie flat in the planet's equator
    loadTexture(spec.ring, (t) => { ringMat.map = t; ringMat.color.set(0xffffff); ringMat.opacity = 0.95; ringMat.needsUpdate = true; });
    tiltGroup.add(ring);
  }
  if (isStar) {
    const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: getGlowTexture(), color: new THREE.Color(body.color).lerp(new THREE.Color(0xffffff), 0.4),
      transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
    glow.scale.setScalar(7);
    tiltGroup.add(glow);
    root.userData.glow = glow;
    root.userData.star = true; // lit by app.js's fixed pool of star lights
  }
  if (isHole) {
    const disk = new THREE.Mesh(new THREE.RingGeometry(1.5, 3.2, 96),
      new THREE.MeshBasicMaterial({ color: 0xff8a3d, side: THREE.DoubleSide, transparent: true, opacity: 0.75, blending: THREE.AdditiveBlending, depthWrite: false }));
    disk.rotation.x = Math.PI / 2.3;
    tiltGroup.add(disk);
  }
  if (body.type === "comet") { // a faint tail; app.js points it away from the nearest star
    const tail = new THREE.Mesh(new THREE.ConeGeometry(0.9, 12, 24, 1, true),
      new THREE.MeshBasicMaterial({ color: 0xbfe8ff, transparent: true, opacity: 0.18, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide }));
    tail.geometry.translate(0, 6, 0);
    root.add(tail);
    root.userData.tail = tail;
  }

  // After a planet-killing impact: molten surface that slowly cools to dark crust with glowing cracks,
  // a thick ash cloud instead of white clouds, and a dusky red haze instead of a blue sky.
  let scorch = null;
  function devastate(level) {
    if (isStar || isHole || !material.isMeshStandardMaterial) return;
    if (!scorch) {
      scorch = { heat: 0, level: 0 };
      material.emissiveMap = getLavaTexture();
      material.emissive = new THREE.Color(0xff5a14);
      material.needsUpdate = true;
      if (!cloudMat) { // planets without clouds get an ash layer too
        cloudMat = new THREE.MeshStandardMaterial({ color: 0x4a443e, transparent: true, opacity: 0, depthWrite: false, roughness: 1 });
        const ash = new THREE.Mesh(new THREE.SphereGeometry(1.015, 48, 24), cloudMat);
        loadTexture("2k_earth_clouds.jpg", (t) => { cloudMat.alphaMap = t; cloudMat.needsUpdate = true; }, false);
        tiltGroup.add(ash);
        spinners.push({ obj: ash, rate: spinners[0].rate * 1.4 });
      }
    }
    scorch.level = Math.max(scorch.level, level);
    scorch.heat = 1;
  }
  return {
    root, stretch, mesh, tiltGroup, devastate,
    get devastated() { return !!scorch; },
    update(dt) {
      for (const s of spinners) s.obj.rotation.y += s.rate * dt;
      if (scorch) {
        // glowing hot right after the impact, cooling over ~40 s to a permanent dull glow in the cracks
        scorch.heat = Math.max(0.18, scorch.heat - dt / 40);
        const L = scorch.level, h = scorch.heat;
        material.emissiveIntensity = (0.6 + 2.4 * h) * L;
        const crust = 1 - 0.75 * L;                                   // the surface darkens to scorched rock
        material.color.setRGB(crust, crust * 0.86, crust * 0.78);
        if (cloudMat) { cloudMat.color.setRGB(0.32 + 0.25 * h, 0.27 + 0.1 * h, 0.23); cloudMat.opacity = Math.min(0.97, 0.55 + 0.45 * L); }
        if (atmoMat) atmoMat.uniforms.glowColor.value.setRGB(1, 0.42 - 0.12 * L, 0.18);
      }
    },
    dispose() {
      root.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material && !o.material.map) o.material.dispose(); });
    },
  };
}
