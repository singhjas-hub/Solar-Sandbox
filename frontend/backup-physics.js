// Backup physics: a small gravity-only integrator used when the simulation service is unreachable.
// (Copy of services/realtime/src/backup-physics.js, as an ES module.)
// It keeps planets moving (velocity Verlet, the same method as the real engine) but has no collisions,
// debris, black-hole tides or adaptive time steps. The browser carries an identical copy
// (frontend/backup-physics.js) for when the realtime service itself is down.
// Units: AU, days, solar masses.
const G = 2.959122082855911e-4;
const MASSLESS = 1e-11, SOFT2 = 1e-14;
const MAX_DT = 0.5, MAX_STEPS = 40; // at most 20 simulated days per frame

function backupStep(bodies, days) {
  const n = bodies.length;
  if (!n || !(days > 0)) return { bodies, elapsed: 0 };
  const steps = Math.min(MAX_STEPS, Math.max(1, Math.ceil(days / MAX_DT)));
  const dt = Math.min(days / steps, MAX_DT);
  const out = bodies.map((b) => ({ ...b }));
  const src = out.filter((b) => b.mass > MASSLESS && b.type !== "fragment" && b.type !== "debris");
  const ax = new Float64Array(n), ay = new Float64Array(n), az = new Float64Array(n);
  const accel = () => {
    for (let i = 0; i < n; i++) {
      const b = out[i]; let x = 0, y = 0, z = 0;
      for (const s of src) {
        if (s === b) continue;
        const dx = s.x - b.x, dy = s.y - b.y, dz = s.z - b.z;
        const d2 = dx * dx + dy * dy + dz * dz + SOFT2, f = G * s.mass / (d2 * Math.sqrt(d2));
        x += f * dx; y += f * dy; z += f * dz;
      }
      ax[i] = x; ay[i] = y; az[i] = z;
    }
  };
  accel();
  for (let k = 0; k < steps; k++) {
    for (let i = 0; i < n; i++) {
      const b = out[i];
      b.vx += 0.5 * dt * ax[i]; b.vy += 0.5 * dt * ay[i]; b.vz += 0.5 * dt * az[i];
      b.x += dt * b.vx; b.y += dt * b.vy; b.z += dt * b.vz;
    }
    accel();
    for (let i = 0; i < n; i++) {
      const b = out[i];
      b.vx += 0.5 * dt * ax[i]; b.vy += 0.5 * dt * ay[i]; b.vz += 0.5 * dt * az[i];
    }
  }
  return { bodies: out, elapsed: dt * steps };
}

export { backupStep };
