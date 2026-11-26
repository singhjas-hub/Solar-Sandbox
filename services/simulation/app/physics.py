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


def accelerations(pos: np.ndarray, mass: np.ndarray) -> np.ndarray:
    """Return the acceleration of every body caused by every other body.

    pos: (n, 3) positions, mass: (n,) masses. Fully vectorised: O(n^2) but in NumPy.
    """
    diff = pos[np.newaxis, :, :] - pos[:, np.newaxis, :]          # r_j - r_i, shape (n, n, 3)
    dist2 = np.sum(diff * diff, axis=-1) + SOFTENING ** 2          # (n, n)
    np.fill_diagonal(dist2, np.inf)                                # no self-force
    inv_d3 = dist2 ** -1.5
    return G * np.einsum("ij,ijk->ik", mass[np.newaxis, :] * inv_d3, diff)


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
            self.pos += dt * self.vel
            acc = accelerations(self.pos, self.mass)
            self.vel += 0.5 * dt * acc
            if collisions and len(self.mass) > 1:
                merged = self._merge_collisions()
                if merged:
                    events.extend(merged)
                    acc = accelerations(self.pos, self.mass)
        return events

    def _merge_collisions(self) -> list[dict]:
        """Merge any two bodies whose surfaces touch (perfectly inelastic collision)."""
        radii_au = np.array([m["radius"] for m in self.meta]) / KM_PER_AU
        diff = self.pos[np.newaxis, :, :] - self.pos[:, np.newaxis, :]
        dist = np.sqrt(np.sum(diff * diff, axis=-1))
        touch = dist < (radii_au[:, None] + radii_au[None, :])
        np.fill_diagonal(touch, False)
        pairs = np.argwhere(np.triu(touch))
        if len(pairs) == 0:
            return []
        events, removed = [], set()
        for i, j in pairs:
            if i in removed or j in removed:
                continue
            big, small = (i, j) if self.mass[i] >= self.mass[j] else (j, i)
            m_total = self.mass[big] + self.mass[small]
            # conserve momentum and centre of mass
            self.vel[big] = (self.mass[big] * self.vel[big] + self.mass[small] * self.vel[small]) / m_total
            self.pos[big] = (self.mass[big] * self.pos[big] + self.mass[small] * self.pos[small]) / m_total
            # combine volumes so the merged body grows a little
            r_new = (self.meta[big]["radius"] ** 3 + self.meta[small]["radius"] ** 3) ** (1 / 3)
            events.append({"type": "collision", "survivor": self.names[big],
                           "absorbed": self.names[small],
                           "new_mass": float(m_total)})
            self.mass[big] = m_total
            self.meta[big]["radius"] = float(r_new)
            removed.add(small)
        keep = [k for k in range(len(self.mass)) if k not in removed]
        self.mass, self.pos, self.vel = self.mass[keep], self.pos[keep], self.vel[keep]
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
