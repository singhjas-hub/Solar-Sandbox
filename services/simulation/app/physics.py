"""N-body gravity engine.

Units used everywhere in Solar Sandbox:
  distance  = AU (astronomical units, Earth-Sun distance)
  time      = days
  mass      = solar masses
  radius    = km (only used for drawing and collision checks)

The integrator is velocity Verlet (kick-drift-kick leapfrog). It is symplectic,
so orbits stay stable over long runs instead of slowly spiralling in or out.
"""
from __future__ import annotations

import numpy as np

# Gravitational constant in AU^3 / (solar mass * day^2)
G = 2.959122082855911e-4
KM_PER_AU = 1.495978707e8
# Small softening length (AU) so close encounters don't blow up to infinity.
SOFTENING = 1e-7
# Bodies lighter than this (e.g. belt asteroids) are "test particles": they feel gravity but their own
# pull is ignored. That keeps hundreds of asteroids cheap: O(n * massive) instead of O(n^2).
MASSLESS = 1e-11


def accelerations(pos: np.ndarray, mass: np.ndarray) -> np.ndarray:
    """Return the acceleration of every body caused by every massive body.

    pos: (n, 3) positions, mass: (n,) masses. Fully vectorised in NumPy.
    """
    src = np.nonzero(mass > MASSLESS)[0]                           # bodies whose gravity counts
    if len(src) == 0:
        return np.zeros_like(pos)
    diff = pos[src][np.newaxis, :, :] - pos[:, np.newaxis, :]      # r_j - r_i, shape (n, m, 3)
    dist2 = np.sum(diff * diff, axis=-1) + SOFTENING ** 2          # (n, m)
    dist2[src, np.arange(len(src))] = np.inf                       # no self-force
    inv_d3 = dist2 ** -1.5
    return G * np.einsum("ij,ijk->ik", mass[src][np.newaxis, :] * inv_d3, diff)


def total_energy(pos: np.ndarray, vel: np.ndarray, mass: np.ndarray) -> float:
    """Kinetic + potential energy. Should stay (nearly) constant: a good sanity check."""
    kinetic = 0.5 * np.sum(mass * np.sum(vel * vel, axis=1))
    n = len(mass)
    if n < 2:
        return float(kinetic)
    diff = pos[np.newaxis, :, :] - pos[:, np.newaxis, :]
    dist = np.sqrt(np.sum(diff * diff, axis=-1) + SOFTENING ** 2)
    iu = np.triu_indices(n, k=1)
    potential = -G * np.sum(mass[iu[0]] * mass[iu[1]] / dist[iu])
    return float(kinetic + potential)


class NBodySystem:
    """Holds the state arrays for one simulation and advances them in time."""

    def __init__(self, bodies: list[dict]):
        self.names = [b["name"] for b in bodies]
        self.meta = [
            {"name": b["name"], "radius": float(b.get("radius", 1000.0)),
             "color": b.get("color", "#cccccc"), "type": b.get("type", "planet")}
            for b in bodies
        ]
        # collision size in AU: the real radius, unless the caller asks for a bigger "hit radius"
        # (the app uses the size bodies are drawn at, so what you see touching really collides)
        self.hit = np.array([float(b["hit_radius"]) if b.get("hit_radius") else float(b.get("radius", 1000.0)) / KM_PER_AU
                             for b in bodies], dtype=float)
        self.mass = np.array([float(b["mass"]) for b in bodies], dtype=float)
        self.pos = np.array([[b["x"], b["y"], b["z"]] for b in bodies], dtype=float).reshape(-1, 3)
        self.vel = np.array([[b["vx"], b["vy"], b["vz"]] for b in bodies], dtype=float).reshape(-1, 3)

    # ------------------------------------------------------------------ stepping
    def step(self, dt: float, steps: int = 1, collisions: bool = True) -> list[dict]:
        """Advance `steps` steps of size `dt` days. Returns collision events."""
        events: list[dict] = []
        if len(self.mass) == 0:
            return events
        acc = accelerations(self.pos, self.mass)
        for _ in range(steps):
            self.vel += 0.5 * dt * acc
            prev = self.pos.copy()
            self.pos += dt * self.vel
            # check for contact BEFORE the next gravity kick: overlapping bodies would otherwise
            # get a huge, unphysical kick from being almost on top of each other
            if collisions and len(self.mass) > 1:
                events.extend(self._merge_collisions(prev))
            acc = accelerations(self.pos, self.mass)
            self.vel += 0.5 * dt * acc
        return events

    def _merge_collisions(self, prev: np.ndarray | None = None) -> list[dict]:
        """Merge bodies whose surfaces touch (perfectly inelastic collision).

        Swept test: uses the closest approach during the last step (bodies move in straight lines
        within one step), so fast objects can't skip through each other between two steps.
        Only pairs involving at least one massive body are checked (asteroids don't hit each other).
        """
        src = np.nonzero(self.mass > MASSLESS)[0]
        if len(src) == 0:
            return []
        end = self.pos[src][np.newaxis, :, :] - self.pos[:, np.newaxis, :]   # separation now, (n, m, 3)
        if prev is None:
            dist = np.sqrt(np.sum(end * end, axis=-1))
        else:
            start = prev[src][np.newaxis, :, :] - prev[:, np.newaxis, :]     # separation at step start
            move = end - start
            mm = np.sum(move * move, axis=-1)
            t = np.clip(-np.sum(start * move, axis=-1) / np.where(mm > 0, mm, 1), 0.0, 1.0)
            closest = start + t[..., None] * move
            dist = np.sqrt(np.sum(closest * closest, axis=-1))           # (n, m)
        touch = dist < (self.hit[:, None] + self.hit[src][None, :])
        touch[src, np.arange(len(src))] = False
        rows, cols = np.nonzero(touch)
        if len(rows) == 0:
            return []
        pairs = sorted({tuple(sorted((int(i), int(src[j])))) for i, j in zip(rows, cols)},
                       key=lambda p: -(self.mass[p[0]] + self.mass[p[1]]))
        events, removed = [], set()
        for i, j in pairs:
            if i in removed or j in removed:
                continue
            big, small = (i, j) if self.mass[i] >= self.mass[j] else (j, i)
            m_total = self.mass[big] + self.mass[small]
            rel_speed = float(np.linalg.norm(self.vel[big] - self.vel[small]))
            impact = self.pos[small].copy()
            # conserve momentum and centre of mass
            self.vel[big] = (self.mass[big] * self.vel[big] + self.mass[small] * self.vel[small]) / m_total
            self.pos[big] = (self.mass[big] * self.pos[big] + self.mass[small] * self.pos[small]) / m_total
            # combine volumes so the merged body grows a little
            r_new = (self.meta[big]["radius"] ** 3 + self.meta[small]["radius"] ** 3) ** (1 / 3)
            # energy released (J): 1/2 * reduced mass * v^2, with solar masses and AU/day converted to SI
            mu_kg = self.mass[big] * self.mass[small] / m_total * 1.989e30
            energy_j = 0.5 * mu_kg * (rel_speed * KM_PER_AU * 1000 / 86400) ** 2
            events.append({"type": "collision", "survivor": self.names[big], "absorbed": self.names[small],
                           "survivor_type": self.meta[big]["type"], "absorbed_type": self.meta[small]["type"],
                           "new_mass": float(m_total), "impact_speed_kms": round(rel_speed * KM_PER_AU / 86400, 2),
                           "energy_megatons": float(f"{energy_j / 4.184e15:.3g}"),
                           "mass_ratio": float(self.mass[small] / self.mass[big]),
                           "x": float(impact[0]), "y": float(impact[1]), "z": float(impact[2])})
            self.mass[big] = m_total
            self.meta[big]["radius"] = float(r_new)
            self.hit[big] = max(self.hit[big], (self.hit[big] ** 3 + self.hit[small] ** 3) ** (1 / 3))
            removed.add(small)
        keep = [k for k in range(len(self.mass)) if k not in removed]
        self.mass, self.pos, self.vel, self.hit = self.mass[keep], self.pos[keep], self.vel[keep], self.hit[keep]
        self.names = [self.names[k] for k in keep]
        self.meta = [self.meta[k] for k in keep]
        return events

    # --------------------------------------------------------------- helpers
    def energy(self) -> float:
        return total_energy(self.pos, self.vel, self.mass)

    def to_bodies(self) -> list[dict]:
        out = []
        for k, m in enumerate(self.meta):
            out.append({**m, "mass": float(self.mass[k]),
                        "x": float(self.pos[k, 0]), "y": float(self.pos[k, 1]), "z": float(self.pos[k, 2]),
                        "vx": float(self.vel[k, 0]), "vy": float(self.vel[k, 1]), "vz": float(self.vel[k, 2])})
        return out
