"""Starting setups ("presets") for the sandbox.

Planets start on circular orbits at their real average distance, mass, radius and
orbital tilt. That is close enough to look and behave like the real solar system
without needing a live ephemeris download.
"""
from __future__ import annotations

import copy
import math
import random

import numpy as np

from .physics import G, NBodySystem, schwarzschild_radius_km

SUN = {"name": "Sun", "type": "star", "mass": 1.0, "radius": 696340.0, "color": "#ffcc33"}

# name, semi-major axis (AU), mass (solar masses), radius (km), inclination (deg), start angle (deg), colour
PLANETS = [
    ("Mercury", 0.387, 1.652e-7, 2440.0, 7.00, 10, "#b1adad"),
    ("Venus", 0.723, 2.447e-6, 6052.0, 3.39, 75, "#e8c48a"),
    ("Earth", 1.000, 3.003e-6, 6371.0, 0.00, 140, "#3d7bd9"),
    ("Mars", 1.524, 3.227e-7, 3390.0, 1.85, 210, "#c1440e"),
    ("Jupiter", 5.203, 9.545e-4, 69911.0, 1.30, 300, "#d8a66b"),
    ("Saturn", 9.537, 2.858e-4, 58232.0, 2.49, 45, "#e3d29b"),
    ("Uranus", 19.19, 4.366e-5, 25362.0, 0.77, 160, "#9fe3e8"),
    ("Neptune", 30.07, 5.151e-5, 24622.0, 1.77, 250, "#4b6fe0"),
]


def circular_orbit(name, a, mass, radius, incl_deg, angle_deg, color, central_mass=1.0, kind="planet"):
    th, inc = math.radians(angle_deg), math.radians(incl_deg)
    v = math.sqrt(G * (central_mass + mass) / a)
    # position/velocity in the orbital plane, then tilt around the x axis
    x, y = a * math.cos(th), a * math.sin(th)
    vx, vy = -v * math.sin(th), v * math.cos(th)
    return {"name": name, "type": kind, "mass": mass, "radius": radius, "color": color,
            "x": x, "y": y * math.cos(inc), "z": y * math.sin(inc),
            "vx": vx, "vy": vy * math.cos(inc), "vz": vy * math.sin(inc)}


def to_barycentric(bodies):
    """Shift so the total momentum is zero. Otherwise the whole system drifts away."""
    m = sum(b["mass"] for b in bodies)
    for axis in ("x", "y", "z"):
        p = sum(b["mass"] * b[axis] for b in bodies) / m
        v = sum(b["mass"] * b["v" + axis] for b in bodies) / m
        for b in bodies:
            b[axis] -= p
            b["v" + axis] -= v
    return bodies


def _solar_system(sun_mass=1.0, belt=True):
    sun = {**SUN, "mass": sun_mass, "x": 0.0, "y": 0.0, "z": 0.0, "vx": 0.0, "vy": 0.0, "vz": 0.0}
    planets = [circular_orbit(*p, central_mass=sun_mass) for p in PLANETS]
    return [sun] + planets + (asteroid_belt() if belt else [])


# The three biggest asteroids (real distance, mass and size) plus a field of smaller rocks.
BIG_ASTEROIDS = [
    ("Ceres", 2.77, 4.7e-10, 473.0, 10.6, 30, "#a39e97"),
    ("Vesta", 2.36, 1.3e-10, 263.0, 7.1, 190, "#b8ad9c"),
    ("Pallas", 2.77, 1.0e-10, 256.0, 34.8, 280, "#9d968e"),
]


def asteroid_belt(count=150, seed=7):
    """Asteroids between Mars and Jupiter (2.1-3.3 AU) on slightly tilted, slightly oval orbits.

    The small ones are given tiny masses, so the physics treats them as test particles: they are
    pulled by the Sun and planets (and get scattered by rogue visitors) but don't pull on anything.
    """
    rng = random.Random(seed)
    rocks = [circular_orbit(*a, kind="asteroid") for a in BIG_ASTEROIDS]
    for i in range(count):
        a = rng.uniform(2.1, 3.3)
        body = circular_orbit(f"Belt-{i + 1}", a, 1e-14, rng.uniform(5, 40), rng.uniform(0, 14),
                              rng.uniform(0, 360), rng.choice(["#8a8177", "#9b9184", "#7a736b", "#a89f92"]), kind="asteroid")
        kick = rng.uniform(0.94, 1.06)  # +-6% speed gives eccentricities up to ~0.12
        for v in ("vx", "vy", "vz"):
            body[v] *= kick
        rocks.append(body)
    return rocks


def solar_system():
    return to_barycentric(_solar_system())


def jupiter_star():
    """Jupiter 80x heavier, about the mass of the smallest stars. The inner planets barely notice
    (they are far away), but Saturn's orbit is pulled apart and the Sun visibly wobbles."""
    bodies = _solar_system()
    for b in bodies:
        if b["name"] == "Jupiter":
            b["mass"] *= 80
            b["radius"] *= 1.4
            b["type"] = "star"
            b["color"] = "#ff9d5c"
    return to_barycentric(bodies)


def aim_impactor(bodies, target, impactor, travel_days=60.0, speed=0.012, dt=0.25, miss=0.0):
    """Return `impactor` with a start position/velocity that makes it hit `target` after `travel_days`.

    1. run the system forward to see where the target will be at impact time
    2. put the impactor right there, arriving at `speed` relative to the target from outside its orbit
    3. run time BACKWARDS (the integrator is time-reversible) to find where the impactor must start
    """
    names = [b["name"] for b in bodies]
    if target not in names:
        raise ValueError(f"no body named {target}")
    steps = max(1, int(round(travel_days / dt)))
    dt = travel_days / steps
    forward = NBodySystem(copy.deepcopy(bodies))
    forward.step(dt, steps, collisions=False)
    t = names.index(target) if forward.names == names else forward.names.index(target)
    star = int(forward.mass.argmax()) if forward.mass.argmax() != t else int(sorted(range(len(forward.mass)), key=lambda k: -forward.mass[k])[1])
    r = forward.pos[t] - forward.pos[star]
    v = forward.vel[t] - forward.vel[star]
    r_hat = r / math.sqrt((r * r).sum())
    v_hat = v / max(1e-12, math.sqrt((v * v).sum()))
    direction = -(r_hat + 0.5 * v_hat)              # coming in from outside, partly head-on
    direction /= math.sqrt((direction * direction).sum())
    imp = {**impactor, "x": 0.0, "y": 0.0, "z": 0.0, "vx": 0.0, "vy": 0.0, "vz": 0.0}
    state = forward.to_bodies() + [imp]
    # Start the backwards run OUTSIDE the target's gravity well, not at its centre: deep in the well
    # (especially a star's) the backwards run would trap the impactor in orbit around the target, and it
    # would then "start" right next to it. A planet's well is shallow (0.002 AU is enough); a star needs
    # ~0.3 AU. The speed there includes what the target's gravity will add on the way in.
    # miss > 0 aims to pass that far (AU) from the target instead of hitting it.
    side = np.cross(direction, [0.0, 0.0, 1.0])
    side /= max(1e-12, float(np.linalg.norm(side)))
    m_target = float(forward.mass[t])
    r0 = 0.0 if miss else (0.3 if m_target > 1e-3 else 0.002)
    v0 = math.sqrt(speed ** 2 + (2 * G * m_target / r0 if r0 else 0.0))
    sp = forward.pos[t] - direction * r0 + side * miss
    sv = forward.vel[t] + v0 * direction
    imp.update({"x": sp[0], "y": sp[1], "z": sp[2], "vx": sv[0], "vy": sv[1], "vz": sv[2]})
    back = NBodySystem(state)
    back.step(-dt, steps, collisions=False)
    start = back.to_bodies()[-1]
    return {**impactor, **{k: start[k] for k in ("x", "y", "z", "vx", "vy", "vz")}}


def asteroid_impact():
    """A 500 km asteroid on a collision course with Earth (impact after about 120 days).

    That is ~50x wider than the 10 km asteroid that killed the dinosaurs and ~125,000x its mass:
    an impact this size would melt Earth's crust and boil the oceans, sterilising the planet.
    Mass: a 500 km rocky body (3,000 kg/m^3) is about 1.6e21 kg = 7.9e-10 solar masses."""
    bodies = to_barycentric(_solar_system())
    impactor = {"name": "Impactor", "type": "asteroid", "mass": 7.9e-10, "radius": 500.0, "color": "#c9b8a0"}
    bodies.append(aim_impactor(bodies, "Earth", impactor, travel_days=120, speed=0.012))
    return bodies


def small_black_hole():
    """A 5-solar-mass black hole (event horizon only 15 km across) dives past Earth.

    Its tidal pull is far stronger on Earth's near side than its far side, so Earth is stretched
    and torn into a stream of fragments (spaghettification); the rest of the solar system is
    thrown into chaos by the extra 5 Suns of mass passing through.
    """
    bodies = to_barycentric(_solar_system())
    hole = {"name": "Black hole", "type": "blackhole", "mass": 5.0, "radius": schwarzschild_radius_km(5.0), "color": "#000000"}
    bodies.append(aim_impactor(bodies, "Earth", hole, travel_days=60, speed=0.05, miss=0.15))
    return bodies


def supermassive_black_hole():
    """A 300-million-solar-mass black hole appears 70 AU away. Its event horizon is ~6 AU across
    (bigger than Jupiter's orbit... in radius: 5.9 AU). Its tidal forces at the horizon are gentle,
    so planets, asteroids and even the Sun fall in whole: they cross the horizon intact and vanish.
    Everything is swallowed within about 2-3 days, so watch it at a slow speed."""
    bodies = to_barycentric(_solar_system())
    m = 3e8
    bodies.append({"name": "Supermassive black hole", "type": "blackhole", "mass": m, "radius": schwarzschild_radius_km(m),
                   "color": "#000000", "x": 0.0, "y": 70.0, "z": 0.0, "vx": 0.0, "vy": 0.0, "vz": 0.0})
    return bodies


def binary_suns():
    """Two suns orbiting each other with the whole solar system trying to survive around them."""
    m = 0.5
    d = 0.3  # AU between the suns
    v = math.sqrt(G * (2 * m) / d) / 2
    suns = [
        {**SUN, "name": "Sun A", "mass": m, "x": -d / 2, "y": 0.0, "z": 0.0, "vx": 0.0, "vy": -v, "vz": 0.0},
        {**SUN, "name": "Sun B", "mass": m, "color": "#ff7744", "radius": 500000.0,
         "x": d / 2, "y": 0.0, "z": 0.0, "vx": 0.0, "vy": v, "vz": 0.0},
    ]
    # every planet plus the belt. The outer ones are fine circling both suns, but Mercury and Venus are
    # too close: the two suns' changing pull throws them onto wild orbits (watch their trails turn red)
    planets = [circular_orbit(*p, central_mass=2 * m) for p in PLANETS]
    return to_barycentric(suns + planets + asteroid_belt())


def rogue_planet(variant=None):
    """A rogue planet 10x Jupiter's mass enters the solar system. Each time you load it, it either
    swings past Earth (knocking it onto a stretched orbit) or, about 40% of the time, plunges
    straight into the Sun. Pass variant="flyby" or "sun" to choose."""
    variant = variant or ("sun" if random.random() < 0.4 else "flyby")
    rogue = {"name": "Rogue", "type": "planet", "mass": 0.0095, "radius": 75000.0, "color": "#ff3df5"}
    if variant == "sun":
        bodies = to_barycentric(_solar_system())
        bodies.append(aim_impactor(bodies, "Sun", rogue, travel_days=240, speed=0.024))
        return bodies
    bodies = _solar_system()
    bodies.append({**rogue, "x": 7.9628, "y": -0.2977, "z": 0.05, "vx": -0.025799, "vy": 0.003226, "vz": 0.0})
    return to_barycentric(bodies)


def rogue_star():
    """A brown dwarf (about 50 Jupiter masses) tears through the inner solar system.
    Several planets are thrown onto wild orbits or out of the solar system entirely."""
    bodies = _solar_system()
    bodies.append({"name": "Brown dwarf", "type": "star", "mass": 0.05, "radius": 70000.0, "color": "#d2552d",
                   "x": -6.0, "y": 4.0, "z": 0.3, "vx": 0.012, "vy": -0.0075, "vz": -0.0005})
    return to_barycentric(bodies)


PRESETS = {
    "solar-system": ("The real solar system: Sun, eight planets and the asteroid belt", solar_system),
    "asteroid-impact": ("A planet-killer asteroid is on a collision course with Earth", asteroid_impact),
    "rogue-planet": ("A rogue planet 10x Jupiter's mass: past Earth, or into the Sun", rogue_planet),
    "rogue-star": ("A brown dwarf star tears through the solar system", rogue_star),
    "jupiter-star": ("What if Jupiter were 80x heavier (a tiny star)?", jupiter_star),
    "binary-suns": ("Two suns orbiting each other: can the planets survive?", binary_suns),
    "small-black-hole": ("A small black hole passes Earth: spaghettification!", small_black_hole),
    "supermassive-black-hole": ("A supermassive black hole swallows the solar system whole", supermassive_black_hole),
}

# Suggested playback speed (simulated days per real second) for presets that need it
SPEED = {"small-black-hole": 6, "supermassive-black-hole": 0.25, "asteroid-impact": 20}


def list_presets():
    return [{"id": k, "description": v[0], **({"speed": SPEED[k]} if k in SPEED else {})} for k, v in PRESETS.items()]


def get_preset(name, variant=None):
    if name not in PRESETS:
        return None
    fn = PRESETS[name][1]
    return copy.deepcopy(fn(variant) if variant and name == "rogue-planet" else fn())
