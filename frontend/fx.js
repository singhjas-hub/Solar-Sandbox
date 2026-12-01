// Impact effects. Three sizes:
//   small      - asteroid hits a planet/star: flash + puff of debris
//   planetary  - planet-scale impact: bigger flash, shockwave, debris, the planet glows red-hot
//   cataclysm  - a star or planet is destroyed: huge flash, several shockwaves, streaking debris,
//                a glowing cloud that lingers, light flash on nearby planets and camera shake
// Effects follow the surviving body, so they stay attached even when it is moving fast.
import * as THREE from "three";
import { getGlowTexture } from "./bodies.js";

const TIERS = {
  small: { life: 2.0, particles: 160, rings: 1, streaks: 0, cloud: false, flash: 3, light: 8, shake: 0 },
  planetary: { life: 3.5, particles: 450, rings: 2, streaks: 120, cloud: true, flash: 6, light: 30, shake: 0.15 },
  cataclysm: { life: 7.0, particles: 1200, rings: 3, streaks: 400, cloud: true, flash: 12, light: 120, shake: 0.6 },
};

export function createFx(scene, camera) {
  const effects = [];
  let shake = 0;
  // A fixed pool of lights, reused by explosions. Adding or removing lights would force three.js
  // to recompile every material in the scene, which causes big stutters during busy collisions.
  const lights = [0, 1, 2].map(() => { const l = new THREE.PointLight(0xffffff, 0, 0, 1.2); scene.add(l); return { light: l, owner: null }; });
  function grabLight(effect) {
    const slot = lights.find((l) => !l.owner) || lights.reduce((a, b) => (a.owner.t / a.owner.T.life > b.owner.t / b.owner.T.life ? a : b));
    slot.owner = effect;
    return slot;
  }

  function sprite(color, opacity = 1) {
    return new THREE.Sprite(new THREE.SpriteMaterial({ map: getGlowTexture(), color, transparent: true, opacity,
      blending: THREE.AdditiveBlending, depthWrite: false }));
  }

  function explode(position, { size = 0.5, color = 0xffa040, debrisColor, tier = "small", follow = null } = {}) {
    const T = TIERS[tier] || TIERS.small;
    const col = new THREE.Color(color);
    const dcol = new THREE.Color(debrisColor || color);
    const group = new THREE.Group();
    group.position.copy(position);
    const offset = follow ? position.clone().sub(follow.position) : null;

    const flash = sprite(col.clone().lerp(new THREE.Color(0xffffff), 0.6));
    group.add(flash);

    const rings = [];
    for (let i = 0; i < T.rings; i++) {
      const ring = new THREE.Mesh(new THREE.RingGeometry(0.985, 1, 128),
        new THREE.MeshBasicMaterial({ color: i === 0 ? col : col.clone().lerp(new THREE.Color(0x88bbff), 0.5), transparent: true,
          side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthWrite: false }));
      ring.rotation.set(Math.random() * Math.PI, Math.random() * Math.PI, 0);
      ring.userData.delay = i * 0.35;
      group.add(ring); rings.push(ring);
    }

    // debris: glowing particles flying outwards, fast at first then slowing
    const n = T.particles;
    const dirs = [], speeds = new Float32Array(n);
    for (let i = 0; i < n; i++) { dirs.push(new THREE.Vector3().randomDirection()); speeds[i] = 0.25 + Math.pow(Math.random(), 1.5) * 1.2; }
    const pGeo = new THREE.BufferGeometry();
    pGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    // round, soft glowing specks (plain points would be drawn as squares, very visible up close)
    const debris = new THREE.Points(pGeo, new THREE.PointsMaterial({ color: dcol, map: getGlowTexture(), size: Math.max(0.03, size * 0.1),
      transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, sizeAttenuation: true }));
    debris.frustumCulled = false;
    group.add(debris);

    // streaks: short bright lines (motion-blurred fragments)
    let streaks = null;
    if (T.streaks) {
      const sGeo = new THREE.BufferGeometry();
      sGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(T.streaks * 6), 3));
      streaks = new THREE.LineSegments(sGeo, new THREE.LineBasicMaterial({ color: col.clone().lerp(new THREE.Color(0xffffff), 0.3),
        transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
      streaks.frustumCulled = false;
      group.add(streaks);
    }

    const cloud = T.cloud ? sprite(dcol.clone().lerp(new THREE.Color(0xff5522), 0.4), 0) : null;
    if (cloud) group.add(cloud);

    scene.add(group);
    shake = Math.max(shake, T.shake);
    const effect = { group, flash, rings, debris, dirs, speeds, streaks, cloud, size, T, follow, offset, t: 0 };
    if (tier !== "small") { // small hits don't need their own light
      effect.slot = grabLight(effect);
      effect.slot.light.color.copy(col);
      effect.slot.light.distance = size * 60;
    }
    effects.push(effect);
  }

  function update(dt) {
    for (let i = effects.length - 1; i >= 0; i--) {
      const e = effects[i];
      e.t += dt;
      const k = e.t / e.T.life;
      if (k >= 1) {
        if (e.slot && e.slot.owner === e) { e.slot.light.intensity = 0; e.slot.owner = null; }
        scene.remove(e.group);
        e.group.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); });
        effects.splice(i, 1);
        continue;
      }
      if (e.follow) e.group.position.copy(e.follow.position).add(e.offset.multiplyScalar(Math.pow(0.1, dt))); // drift onto the survivor
      const s = e.size;
      // flash: blooms fast, fades over the first third
      const fk = Math.min(1, e.t / (e.T.life * 0.35));
      e.flash.scale.setScalar(s * e.T.flash * (0.4 + 1.6 * Math.sqrt(fk)));
      e.flash.material.opacity = Math.pow(1 - fk, 1.5);
      // shockwaves: thin rings racing outwards
      for (const r of e.rings) {
        const rk = Math.max(0, (e.t - r.userData.delay) / (e.T.life * 0.7));
        r.visible = rk > 0 && rk < 1;
        r.scale.setScalar(s * (1 + e.T.flash * 2.2 * Math.sqrt(rk)));
        r.material.opacity = 0.45 * Math.pow(1 - rk, 1.5);
        r.lookAt(camera.position);
      }
      // debris
      const ease = 1 - Math.pow(1 - Math.min(1, k * 1.3), 3);
      const reach = s * e.T.flash * 1.8 * ease;
      const arr = e.debris.geometry.attributes.position.array;
      for (let j = 0; j < e.dirs.length; j++) {
        const d = e.dirs[j], r = reach * e.speeds[j];
        arr[j * 3] = d.x * r; arr[j * 3 + 1] = d.y * r; arr[j * 3 + 2] = d.z * r;
      }
      e.debris.geometry.attributes.position.needsUpdate = true;
      e.debris.material.opacity = Math.pow(1 - k, 0.7);
      if (e.streaks) {
        const sa = e.streaks.geometry.attributes.position.array, ns = sa.length / 6;
        for (let j = 0; j < ns; j++) {
          const d = e.dirs[j], r = reach * e.speeds[j] * 1.1;
          sa.set([d.x * r * 0.8, d.y * r * 0.8, d.z * r * 0.8, d.x * r, d.y * r, d.z * r], j * 6);
        }
        e.streaks.geometry.attributes.position.needsUpdate = true;
        e.streaks.material.opacity = Math.max(0, 1 - k * 1.8);
      }
      // glowing cloud of hot gas that lingers
      if (e.cloud) {
        e.cloud.scale.setScalar(s * e.T.flash * (0.8 + 2.2 * ease));
        e.cloud.material.opacity = 0.55 * Math.sin(Math.PI * Math.min(1, k * 1.1));
      }
      if (e.slot && e.slot.owner === e) {
        e.slot.light.position.copy(e.group.position);
        e.slot.light.intensity = e.T.light * Math.pow(1 - k, 3);
      }
    }
    shake = Math.max(0, shake - dt * 0.25);
  }

  // small random camera offset while a big impact is shaking things (applied around each render)
  const shakeOffset = new THREE.Vector3();
  function shakeCamera(apply) {
    if (apply) {
      if (shake <= 0) return shakeOffset.set(0, 0, 0);
      const amt = shake * shake * Math.min(3, camera.position.length() * 0.02 + 0.2);
      shakeOffset.set((Math.random() - 0.5) * amt, (Math.random() - 0.5) * amt, (Math.random() - 0.5) * amt);
      camera.position.add(shakeOffset);
    } else camera.position.sub(shakeOffset);
  }

  return { explode, update, shakeCamera };
}
