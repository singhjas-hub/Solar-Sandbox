import math

from app.physics import NBodySystem, G
from app.presets import get_preset, list_presets


def test_earth_completes_one_orbit_in_a_year():
    bodies = get_preset("solar-system")
    sim = NBodySystem(bodies)
    earth0 = next(b for b in sim.to_bodies() if b["name"] == "Earth")
    start_angle = math.atan2(earth0["y"], earth0["x"])
    sim.step(dt=0.5, steps=730)  # 365 days
    earth = next(b for b in sim.to_bodies() if b["name"] == "Earth")
    angle = math.atan2(earth["y"], earth["x"])
    diff = abs((angle - start_angle + math.pi) % (2 * math.pi) - math.pi)
    assert diff < 0.05, f"Earth should be back near its start, off by {diff:.3f} rad"
    r = math.hypot(earth["x"], earth["y"])
    assert 0.97 < r < 1.03


def test_energy_is_conserved():
    sim = NBodySystem(get_preset("solar-system"))
    e0 = sim.energy()
    sim.step(dt=1.0, steps=2000)
    assert abs((sim.energy() - e0) / e0) < 1e-4


def test_collision_merges_bodies_and_conserves_momentum():
    a = {"name": "A", "mass": 1e-3, "radius": 7e6, "x": -0.05, "y": 0, "z": 0, "vx": 0.01, "vy": 0, "vz": 0}
    b = {"name": "B", "mass": 1e-4, "radius": 7e6, "x": 0.05, "y": 0, "z": 0, "vx": -0.01, "vy": 0, "vz": 0}
    sim = NBodySystem([a, b])
    p0 = 1e-3 * 0.01 + 1e-4 * -0.01
    events = sim.step(dt=0.1, steps=100)
    assert len(events) == 1 and events[0]["survivor"] == "A"
    assert len(sim.mass) == 1
    assert math.isclose(sim.mass[0], 1.1e-3)
    assert math.isclose(sim.mass[0] * sim.vel[0, 0], p0, rel_tol=1e-6, abs_tol=1e-12)


def test_presets_all_load():
    for p in list_presets():
        bodies = get_preset(p["id"])
        assert len(bodies) >= 3
        NBodySystem(bodies).step(1.0, 10)


def test_gravity_constant_gives_one_year_period():
    period = 2 * math.pi * math.sqrt(1 / G)
    assert 364 < period < 366.5
