"""Starting setups ("presets") for the sandbox.

Planets start on circular orbits at their real average distance, mass, radius and
orbital tilt. That is close enough to look and behave like the real solar system
without needing a live ephemeris download.
"""
from __future__ import annotations

import copy
import math

from .physics import G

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


def _solar_system(sun_mass=1.0):
    sun = {**SUN, "mass": sun_mass, "x": 0.0, "y": 0.0, "z": 0.0, "vx": 0.0, "vy": 0.0, "vz": 0.0}
    planets = [circular_orbit(*p, central_mass=sun_mass) for p in PLANETS]
    return [sun] + planets


def solar_system():
    return to_barycentric(_solar_system())


def heavy_jupiter():
    bodies = _solar_system()
    for b in bodies:
        if b["name"] == "Jupiter":
            b["mass"] *= 10
            b["radius"] *= 1.6
    return to_barycentric(bodies)


def binary_suns():
    """Two suns orbiting each other with the inner planets trying to survive around them."""
    m = 0.5
    d = 0.3  # AU between the suns
    v = math.sqrt(G * (2 * m) / d) / 2
    suns = [
        {**SUN, "name": "Sun A", "mass": m, "x": -d / 2, "y": 0.0, "z": 0.0, "vx": 0.0, "vy": -v, "vz": 0.0},
        {**SUN, "name": "Sun B", "mass": m, "color": "#ff7744", "radius": 500000.0,
         "x": d / 2, "y": 0.0, "z": 0.0, "vx": 0.0, "vy": v, "vz": 0.0},
    ]
    planets = [circular_orbit(*p, central_mass=2 * m) for p in PLANETS[2:6]]
    return to_barycentric(suns + planets)


def rogue_planet():
    """A Jupiter-sized wanderer dives through the inner solar system."""
    bodies = _solar_system()
    bodies.append({"name": "Rogue", "type": "planet", "mass": 2e-3, "radius": 80000.0, "color": "#ff3df5",
                   "x": -12.0, "y": 6.0, "z": 0.5, "vx": 0.0105, "vy": -0.0052, "vz": -0.0004})
    return to_barycentric(bodies)


PRESETS = {
    "solar-system": ("The real solar system: Sun and eight planets", solar_system),
    "heavy-jupiter": ("What if Jupiter were 10x heavier?", heavy_jupiter),
    "binary-suns": ("Two suns orbiting each other, Earth to Saturn around them", binary_suns),
    "rogue-planet": ("A rogue gas giant passes through the solar system", rogue_planet),
}


def list_presets():
    return [{"id": k, "description": v[0]} for k, v in PRESETS.items()]


def get_preset(name):
    if name not in PRESETS:
        return None
    return copy.deepcopy(PRESETS[name][1]())
