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
C = 173.1446326846693       # speed of light in AU/day
ETA = 0.04                  # accuracy of the adaptive time step (smaller = more accurate)
MAX_SUBSTEPS = 150          # per requested step (keeps each request fast even near a black hole)
DEBRIS_MASS = 1e-16


def schwarzschild_radius_km(mass_msun: float) -> float:
    """Event horizon radius of a black hole: r = 2GM/c^2 (about 2.95 km per solar mass)."""
    return 2 * G * mass_msun / C ** 2 * KM_PER_AU


def accelerations(pos: np.ndarray, mass: np.ndarray, active: np.ndarray | None = None) -> np.ndarray:
    """Return the acceleration of every body caused by every massive body.

    pos: (n, 3) positions, mass: (n,) masses, active: optional mask of bodies whose gravity counts.
    Fully vectorised in NumPy.
    """
    src = np.nonzero((mass > MASSLESS) if active is None else active)[0]   # bodies whose gravity counts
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
    """Holds the state arrays for one simulation and advances them in time.

    effects=True turns on the "extra physics" used by the live app:
      * impact debris: an asteroid hitting a planet throws real debris particles off the surface
      * tidal disruption: a body that gets too close to a small black hole is torn into a stream
        of fragments (spaghettification); a supermassive black hole swallows bodies whole
    """

    def __init__(self, bodies: list[dict], effects: bool = False):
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
        self.effects = effects
        self.rng = np.random.default_rng()
        self.substeps_used = 0
        self._cache = None

    # ------------------------------------------------------------------ per-body properties
    # These only change when bodies merge, break up or are added, so they are worked out once and
    # reused for every small step instead of being rebuilt hundreds of times per request.
    def _static(self) -> dict:
        if self._cache is None:
            types = np.array([m["type"] for m in self.meta])
            real = np.array([m["radius"] for m in self.meta]) / KM_PER_AU
            frag = (types == "fragment") | (types == "debris")
            bh = types == "blackhole"
            active = (self.mass > MASSLESS) & ~frag
            src = np.nonzero(active)[0]
            # collision distance for every (body, source) pair; black holes use their real horizon,
            # pieces of debris never hit each other (-inf)
            reach = self.hit[:, None] + self.hit[src][None, :]
            bh_reach = np.where(frag[:, None] & bh[src][None, :], self.hit[src][None, :] + real[:, None],
                                np.where(bh[:, None] & frag[src][None, :], self.hit[:, None] + real[src][None, :],
                                         real[:, None] + real[src][None, :]))
            reach = np.where(bh[:, None] | bh[src][None, :], bh_reach, reach)
            reach[frag[:, None] & frag[src][None, :]] = -np.inf
            self._cache = {"types": types, "real": real, "frag": frag, "bh": bh, "active": active, "src": src,
                           "reach": reach, "self_idx": (src, np.arange(len(src)))}
        return self._cache

    # ------------------------------------------------------------------ helpers for the arrays
    def _real_radius(self) -> np.ndarray:
        return self._static()["real"]

    def _types(self) -> np.ndarray:
        return self._static()["types"]

    def _sources(self) -> np.ndarray:
        """Bodies whose gravity is computed. Fragments and debris still carry their mass (it is added
        to whatever swallows them) but their own tiny pull is ignored: far cheaper, same result."""
        return self._static()["active"]

    def _pairs(self):
        """Separation and squared distance from every body to every gravity source (computed once per
        small step and shared by gravity, collisions and the time-step limit)."""
        st = self._static()
        src = st["src"]
        diff = self.pos[src][np.newaxis, :, :] - self.pos[:, np.newaxis, :]
        d2 = np.einsum("ijk,ijk->ij", diff, diff) + SOFTENING ** 2
        d2[st["self_idx"]] = np.inf
        return src, diff, d2

    def _acc(self, pairs) -> np.ndarray:
        src, diff, d2 = pairs
        if len(src) == 0:
            return np.zeros_like(self.pos)
        return G * np.einsum("ij,ijk->ik", self.mass[src][np.newaxis, :] * d2 ** -1.5, diff)

    def _keep(self, keep: list[int]):
        self.mass, self.pos, self.vel, self.hit = self.mass[keep], self.pos[keep], self.vel[keep], self.hit[keep]
        self.names = [self.names[k] for k in keep]
        self.meta = [self.meta[k] for k in keep]
        self._cache = None

    def _add(self, new: list[dict]):
        if not new:
            return
        self.names += [b["name"] for b in new]
        self.meta += [{"name": b["name"], "radius": b["radius"], "color": b["color"], "type": b["type"]} for b in new]
        self.hit = np.concatenate([self.hit, [b["radius"] / KM_PER_AU for b in new]])
        self.mass = np.concatenate([self.mass, [b["mass"] for b in new]])
        self.pos = np.vstack([self.pos, [b["pos"] for b in new]])
        self.vel = np.vstack([self.vel, [b["vel"] for b in new]])
        self._cache = None

    # ------------------------------------------------------------------ stepping
    def _time_step_limit(self, acc: np.ndarray, pairs=None) -> float:
        """Largest safe step: ETA * sqrt(distance to the strongest attractor / acceleration).

        Near the Sun this is days, so nothing changes. Near a black hole it drops to minutes,
        which keeps fast, close orbits accurate instead of slinging bodies off to infinity.
        """
        src, _, d2 = pairs if pairs is not None else self._pairs()
        if len(src) == 0 or len(self.mass) < 2:
            return np.inf
        pull = self.mass[src][np.newaxis, :] / d2
        r_dom = np.sqrt(d2[np.arange(len(self.mass)), pull.argmax(axis=1)])
        a = np.sqrt(np.einsum("ij,ij->i", acc, acc))
        ok = (a > 0) & np.isfinite(r_dom)
        return float(ETA * np.sqrt(r_dom[ok] / a[ok]).min()) if ok.any() else np.inf

    def step(self, dt: float, steps: int = 1, collisions: bool = True) -> list[dict]:
        """Advance `steps` steps of size `dt` days (negative dt runs time backwards). Returns events."""
        events: list[dict] = []
        if len(self.mass) == 0:
            return events
        pairs = self._pairs()
        acc = self._acc(pairs)
        for _ in range(steps):
            limit = self._time_step_limit(acc, pairs)
            sub = 1 if abs(dt) <= limit else min(MAX_SUBSTEPS, int(np.ceil(abs(dt) / limit)))
            h = dt / sub
            self.substeps_used += sub
            for _ in range(sub):
                self.vel += 0.5 * h * acc
                prev = self.pos.copy()
                self.pos += h * self.vel
                pairs = self._pairs()
                # check for contact BEFORE the next gravity kick: overlapping bodies would otherwise
                # get a huge, unphysical kick from being almost on top of each other
                if collisions and len(self.mass) > 1:
                    cache = self._cache
                    events.extend(self._merge_collisions(prev, pairs))
                    if self.effects:
                        events.extend(self._tidal_disruptions())
                    if self._cache is not cache:   # bodies merged, broke up or were added
                        pairs = self._pairs()
                acc = self._acc(pairs)
                self.vel += 0.5 * h * acc
        return events

    # ------------------------------------------------------------------ collisions
    def _merge_collisions(self, prev: np.ndarray | None = None, pairs=None) -> list[dict]:
        """Merge bodies whose surfaces touch (perfectly inelastic collision).

        Swept test: uses the closest approach during the last step (bodies move in straight lines
        within one step), so fast objects can't skip through each other between two steps.
        Only pairs involving at least one massive body are checked (asteroids don't hit each other).
        Black holes always use their real event horizon: something "hits" a black hole when it
        crosses the horizon.
        """
        st = self._static()
        src, end, d2 = pairs if pairs is not None else self._pairs()
        if len(src) == 0:
            return []
        reach = st["reach"]
        types, bh = st["types"], st["bh"]
        # quick test first: a pair can only have touched during the step if it is now closer than
        # its contact distance plus how far both bodies moved. Usually no pair passes, and we stop here.
        if prev is None:
            near = d2 < reach ** 2
        else:
            moved = np.sqrt(np.einsum("ij,ij->i", self.pos - prev, self.pos - prev))
            lim = reach + moved[:, None] + moved[src][None, :]
            near = d2 < np.where(lim > 0, lim, 0) ** 2
        rows, cols = np.nonzero(near)
        if len(rows) == 0:
            return []
        # exact swept test for the few close pairs: closest approach during the step
        e = end[rows, cols]
        if prev is None:
            dist = np.sqrt(np.einsum("ij,ij->i", e, e))
        else:
            start = prev[src[cols]] - prev[rows]
            move = e - start
            mm = np.einsum("ij,ij->i", move, move)
            t = np.clip(-np.einsum("ij,ij->i", start, move) / np.where(mm > 0, mm, 1), 0.0, 1.0)
            closest = start + t[:, None] * move
            dist = np.sqrt(np.einsum("ij,ij->i", closest, closest))
        touch = dist < reach[rows, cols]
        rows, cols = rows[touch], cols[touch]
        if len(rows) == 0:
            return []
        pairs = sorted({tuple(sorted((int(i), int(src[j])))) for i, j in zip(rows, cols)},
                       key=lambda p: -(self.mass[p[0]] + self.mass[p[1]]))
        events, removed, debris = [], set(), []
        for i, j in pairs:
            if i in removed or j in removed:
                continue
            big, small = (i, j) if self.mass[i] >= self.mass[j] else (j, i)
            if bh[small] and not bh[big]:          # a black hole always wins
                big, small = small, big
            m_total = self.mass[big] + self.mass[small]
            rel_speed = float(np.linalg.norm(self.vel[big] - self.vel[small]))
            impact = self.pos[small].copy()
            surface_normal = impact - self.pos[big]
            # conserve momentum and centre of mass
            self.vel[big] = (self.mass[big] * self.vel[big] + self.mass[small] * self.vel[small]) / m_total
            self.pos[big] = (self.mass[big] * self.pos[big] + self.mass[small] * self.pos[small]) / m_total
            # energy released (J): 1/2 * reduced mass * v^2, with solar masses and AU/day converted to SI
            mu_kg = self.mass[big] * self.mass[small] / m_total * 1.989e30
            energy_j = 0.5 * mu_kg * (rel_speed * KM_PER_AU * 1000 / 86400) ** 2
            event = {"type": "collision", "survivor": self.names[big], "absorbed": self.names[small],
                     "survivor_type": self.meta[big]["type"], "absorbed_type": self.meta[small]["type"],
                     "new_mass": float(m_total), "impact_speed_kms": round(rel_speed * KM_PER_AU / 86400, 2),
                     "energy_megatons": float(f"{energy_j / 4.184e15:.3g}"),
                     "mass_ratio": float(self.mass[small] / self.mass[big]),
                     "x": float(impact[0]), "y": float(impact[1]), "z": float(impact[2])}
            if bh[big]:
                event["horizon"] = True      # crossed the event horizon: swallowed, no explosion
            elif self.effects:
                debris += self._impact_debris(big, small, surface_normal, rel_speed)
                if debris:
                    event["debris"] = len(debris)
            events.append(event)
            if not bh[big]:  # combine volumes so the merged body grows a little (a black hole's size is set by its mass)
                self.meta[big]["radius"] = float((self.meta[big]["radius"] ** 3 + self.meta[small]["radius"] ** 3) ** (1 / 3))
                self.hit[big] = max(self.hit[big], (self.hit[big] ** 3 + self.hit[small] ** 3) ** (1 / 3))
            else:
                self.meta[big]["radius"] = schwarzschild_radius_km(m_total)
            self.mass[big] = m_total
            removed.add(small)
        self._keep([k for k in range(len(self.mass)) if k not in removed])
        self._add(debris)
        return events

    def _impact_debris(self, big: int, small: int, normal: np.ndarray, rel_speed: float) -> list[dict]:
        """An asteroid or comet hitting a planet blasts real debris particles off the surface.

        Debris leaves in a cone around the impact point at a fraction of the impact speed; slow pieces
        fall back (and are re-absorbed by the planet), fast ones escape into their own orbits around the Sun.
        """
        bt, st = self.meta[big]["type"], self.meta[small]["type"]
        if bt not in ("planet", "moon") or st not in ("asteroid", "comet", "planet", "moon"):
            return []
        if self.mass[small] > 0.2 * self.mass[big] or self.meta[small]["radius"] < 3:
            return []
        n_len = float(np.linalg.norm(normal))
        normal = normal / n_len if n_len > 0 else self.rng.normal(size=3) / np.sqrt(3)
        count = int(np.clip(10 + 10 * np.log10(self.meta[small]["radius"]), 10, 50))
        v_eject = float(np.clip(0.35 * rel_speed, 0.002, 0.012))       # AU/day (~3.5-20 km/s)
        base = self.pos[big] + normal * self.hit[big] * 1.08
        out = []
        for k in range(count):
            d = normal + self.rng.normal(size=3) * 0.55
            if d @ normal < 0.25:
                d = d + normal * (0.25 - d @ normal + 0.1)
            d /= np.linalg.norm(d)
            out.append({"name": f"Debris {self.names[small]} {k + 1}", "type": "debris", "mass": DEBRIS_MASS, "radius": 1.0,
                        "color": "#e8a062", "pos": base + self.rng.normal(size=3) * self.hit[big] * 0.05,
                        "vel": self.vel[big] + d * v_eject * self.rng.uniform(0.3, 1.25)})
        return out

    # ------------------------------------------------------------------ black holes
    def _tidal_disruptions(self) -> list[dict]:
        """Spaghettification: tear apart bodies that come inside a black hole's tidal radius.

        Tidal radius r_t = R * (M_bh / m)^(1/3): where the black hole pulls the near side of a body
        harder than the body's own gravity holds it together. For a small black hole r_t is far
        outside the event horizon, so bodies are stretched into a stream of fragments first. For a
        supermassive one r_t is INSIDE the horizon, so bodies cross it whole.
        """
        types = self._types()
        holes = np.nonzero((types == "blackhole") & (self.mass > MASSLESS))[0]
        if len(holes) == 0:
            return []
        real = self._real_radius()
        events, doomed, pieces = [], [], []
        candidates = (types != "blackhole") & (types != "fragment") & (types != "debris") & (np.array([m["radius"] for m in self.meta]) >= 100)
        inflate = np.sqrt(np.maximum(1.0, self.hit / np.maximum(real, 1e-30)))
        for b in holes:
            # real tidal radius: decides WHETHER the body is shredded (outside the horizon) or swallowed whole
            r_t = real * (self.mass[b] / np.maximum(self.mass, 1e-20)) ** (1 / 3)
            # ...and WHERE: scaled with how much bigger the body is drawn than it really is (square root,
            # as a compromise), so you see the planet torn apart before it overlaps the hole on screen
            dist = np.linalg.norm(self.pos - self.pos[b], axis=1)
            hit = candidates & (r_t > real[b]) & (dist < r_t * inflate)
            hit[b] = False
            for i in np.nonzero(hit)[0]:
                if i in doomed:
                    continue
                doomed.append(int(i))
                pieces += self._fragments(i, b, (self.pos[i] - self.pos[b]) / dist[i], float(dist[i]))
                events.append({"type": "tidal-disruption", "body": self.names[i], "by": self.names[b],
                               "body_type": self.meta[i]["type"], "fragments": 40 if self.meta[i]["radius"] > 1000 else 16,
                               "tidal_radius_au": float(r_t[i] * inflate[i]),
                               "x": float(self.pos[i][0]), "y": float(self.pos[i][1]), "z": float(self.pos[i][2])})
        if doomed:
            self._keep([k for k in range(len(self.mass)) if k not in doomed])
            self._add(pieces)
        return events

    def _fragments(self, i: int, b: int, radial: np.ndarray, dist: float) -> list[dict]:
        """Split body i into fragments lined up along the direction to the black hole (already stretched).
        The black hole's uneven pull then draws them out into a long stream."""
        n = 40 if self.meta[i]["radius"] > 1000 else 16
        length = 0.25 * dist
        rel_v = self.vel[i] - self.vel[b]
        orbital = float(np.linalg.norm(rel_v))
        out = []
        for k in range(n):
            u = (k / (n - 1)) - 0.5                                    # -0.5 (nearest) .. 0.5 (farthest)
            # pieces nearer the hole move a little faster, farther ones slower: the stream shears apart
            v = self.vel[i] - rel_v / max(orbital, 1e-12) * orbital * 0.25 * u + self.rng.normal(size=3) * orbital * 0.01
            out.append({"name": f"{self.names[i]} fragment {k + 1}", "type": "fragment", "mass": self.mass[i] / n,
                        "radius": self.meta[i]["radius"] / n ** (1 / 3), "color": self.meta[i]["color"],
                        "pos": self.pos[i] + radial * u * length, "vel": v})
        return out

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
