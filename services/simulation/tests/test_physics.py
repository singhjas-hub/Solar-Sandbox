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


# ---------------------------------------------------------------- "does the physics actually do something?"
def orbit_elements(body, central):
    """Semi-major axis (AU) and eccentricity of `body` around `central`."""
    r = [body[k] - central[k] for k in "xyz"]
    v = [body["v" + k] - central["v" + k] for k in "xyz"]
    rr = math.sqrt(sum(x * x for x in r))
    mu = G * (central["mass"] + body["mass"])
    energy = sum(x * x for x in v) / 2 - mu / rr
    h = [r[1] * v[2] - r[2] * v[1], r[2] * v[0] - r[0] * v[2], r[0] * v[1] - r[1] * v[0]]
    e = math.sqrt(max(0.0, 1 + 2 * energy * sum(x * x for x in h) / mu ** 2))
    return (-mu / (2 * energy) if energy < 0 else math.inf), e


def run_preset(name, days, dt=0.5):
    sim = NBodySystem(get_preset(name))
    events = []
    for _ in range(int(days / dt / 20)):
        events += sim.step(dt, 20)
    return {b["name"]: b for b in sim.to_bodies()}, events


def test_rogue_planet_disturbs_earth():
    bodies, _ = run_preset("rogue-planet", 2 * 365)
    a, e = orbit_elements(bodies["Earth"], bodies["Sun"])
    assert e > 0.2, f"Earth orbit should be visibly stretched by the flyby (e={e:.2f})"


def test_rogue_star_scatters_planets():
    bodies, _ = run_preset("rogue-star", 3 * 365)
    disturbed = 0
    for name in ["Mercury", "Venus", "Earth", "Mars", "Jupiter", "Saturn"]:
        if name not in bodies:
            disturbed += 1
            continue
        a, e = orbit_elements(bodies[name], bodies["Sun"])
        if e > 0.3 or math.isinf(a):
            disturbed += 1
    assert disturbed >= 4, f"only {disturbed} planets were disturbed"


def test_jupiter_star_pulls_saturn():
    bodies, _ = run_preset("jupiter-star", 6 * 365)
    _, e = orbit_elements(bodies["Saturn"], bodies["Sun"])
    assert e > 0.2


def test_heavier_sun_makes_planets_orbit_faster():
    # Kepler's third law: period ~ 1/sqrt(M). Double the Sun -> Earth covers ~41% more angle.
    def earth_angle(sun_mass):
        sun = {"name": "Sun", "mass": sun_mass, "radius": 696340, "x": 0, "y": 0, "z": 0, "vx": 0, "vy": 0, "vz": 0}
        v = math.sqrt(G * 1.0 / 1.0)  # Earth launched at its normal speed
        earth = {"name": "Earth", "mass": 3e-6, "radius": 6371, "x": 1, "y": 0, "z": 0, "vx": 0, "vy": v, "vz": 0}
        sim = NBodySystem([sun, earth])
        sim.step(0.25, 200)  # 50 days
        e = sim.to_bodies()[1]
        return math.atan2(e["y"], e["x"])
    normal, heavy = earth_angle(1.0), earth_angle(2.0)
    assert heavy > normal * 1.3


def test_removing_the_sun_sends_planets_straight():
    bodies = [b for b in get_preset("solar-system") if b["name"] != "Sun"]
    sim = NBodySystem(bodies)
    earth0 = next(b for b in sim.to_bodies() if b["name"] == "Earth")
    sim.step(1.0, 365)
    earth = next(b for b in sim.to_bodies() if b["name"] == "Earth")
    dist = math.hypot(earth["x"] - earth0["x"], earth["y"] - earth0["y"])
    speed = math.hypot(earth0["vx"], earth0["vy"])
    assert dist > 0.95 * speed * 365  # flies off in (almost) a straight line


def test_momentum_is_conserved_in_chaos():
    sim = NBodySystem(get_preset("rogue-star"))
    p0 = (sim.mass[:, None] * sim.vel).sum(axis=0)
    sim.step(0.5, 2000)
    p1 = (sim.mass[:, None] * sim.vel).sum(axis=0)
    assert abs(p1 - p0).max() < 1e-9


# ---------------------------------------------------------------- collisions, impacts and the asteroid belt
def test_asteroid_impact_preset_hits_earth():
    sim = NBodySystem(get_preset("asteroid-impact"))
    for day in range(1, 200):
        events = [e for e in sim.step(0.5, 2) if e["absorbed"] == "Impactor"]
        if events:
            hit = events[0]
            assert hit["survivor"] == "Earth" and 115 <= day <= 125
            assert 15 < hit["impact_speed_kms"] < 30          # realistic asteroid impact speed
            assert hit["energy_megatons"] > 1e6
            return
    raise AssertionError("the impactor never hit Earth")


def test_fast_objects_cannot_tunnel_through_planets():
    # 0.05 AU per step is ~1,000x Earth's radius, yet the swept test still catches the hit
    earth = {"name": "Earth", "mass": 3e-6, "radius": 6371, "x": 0, "y": 0, "z": 0, "vx": 0, "vy": 0, "vz": 0}
    rock = {"name": "Rock", "type": "asteroid", "mass": 1e-14, "radius": 10, "x": -0.5, "y": 0, "z": 0, "vx": 0.05, "vy": 0, "vz": 0}
    sim = NBodySystem([earth, rock])
    events = sim.step(1.0, 20)
    assert len(events) == 1 and events[0]["absorbed"] == "Rock"


def test_hit_radius_makes_visible_size_collide():
    a = {"name": "A", "mass": 1e-6, "radius": 1000, "x": 0, "y": 0, "z": 0, "vx": 0, "vy": 0, "vz": 0, "hit_radius": 0.05}
    b = {"name": "B", "mass": 1e-6, "radius": 1000, "x": 0.08, "y": 0, "z": 0, "vx": 0, "vy": 0, "vz": 0, "hit_radius": 0.05}
    assert len(NBodySystem([a, b]).step(0.01, 1)) == 1                       # 0.08 < 0.05 + 0.05
    a.pop("hit_radius"), b.pop("hit_radius")
    assert len(NBodySystem([a, b]).step(0.01, 1)) == 0                       # real sizes don't touch


def test_belt_asteroids_dont_disturb_planets():
    with_belt = NBodySystem(get_preset("solar-system"))
    without = NBodySystem([b for b in get_preset("solar-system") if not b["name"].startswith("Belt-")])
    with_belt.step(1.0, 365)
    without.step(1.0, 365)
    e1 = next(b for b in with_belt.to_bodies() if b["name"] == "Earth")
    e2 = next(b for b in without.to_bodies() if b["name"] == "Earth")
    assert abs(e1["x"] - e2["x"]) < 1e-6 and abs(e1["y"] - e2["y"]) < 1e-6


def test_belt_stays_between_mars_and_jupiter():
    sim = NBodySystem(get_preset("solar-system"))
    sim.step(1.0, 3 * 365)
    sun = next(b for b in sim.to_bodies() if b["name"] == "Sun")
    belt = [b for b in sim.to_bodies() if b["name"].startswith("Belt-")]
    dists = [math.hypot(b["x"] - sun["x"], b["y"] - sun["y"]) for b in belt]
    assert len(belt) == 150 and 1.6 < min(dists) and max(dists) < 4.2


def test_aim_hits_any_planet():
    from app.presets import aim_impactor
    bodies = get_preset("solar-system")
    rock = {"name": "Rock", "type": "asteroid", "mass": 1e-14, "radius": 20, "color": "#999"}
    start = aim_impactor(bodies, "Mars", rock, travel_days=40, speed=0.01)
    sim = NBodySystem(bodies + [start])
    events = []
    for _ in range(100):
        events += sim.step(0.5, 1)
    assert any(e["absorbed"] == "Rock" and e["survivor"] == "Mars" for e in events)
