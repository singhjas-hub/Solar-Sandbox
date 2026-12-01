from app.rules import parse
from app.tools import clean_action

STATE = {"day": 120, "days_per_second": 30, "bodies": [
    {"name": "Sun", "type": "star", "mass_earths": 333000, "distance_au": 0, "orbit": "-"},
    {"name": "Earth", "type": "planet", "mass_earths": 1, "distance_au": 1.0, "orbit": "round"},
    {"name": "Mars", "type": "planet", "mass_earths": 0.107, "distance_au": 1.52, "orbit": "round"},
    {"name": "Jupiter", "type": "planet", "mass_earths": 318, "distance_au": 5.2, "orbit": "round"},
]}


def acts(msg):
    return parse(msg, STATE)[1]


def test_mass_changes():
    assert acts("make the Sun twice as heavy") == [{"action": "change_mass", "name": "Sun", "factor": 2}]
    assert acts("Jupiter 10x heavier please")[0]["factor"] == 10
    assert acts("make jupiter ten times lighter")[0]["factor"] == 0.1


def test_launch_asteroid():
    a = acts("throw a 300 km asteroid at Mars")
    assert a[0] == {"action": "launch_asteroid", "target": "Mars", "radius_km": 300, "travel_days": 40}


def test_scenarios():
    assert acts("show me a supermassive black hole")[0]["preset"] == "supermassive-black-hole"
    assert acts("what happens with a black hole?")[0]["preset"] == "small-black-hole"
    assert acts("send a rogue planet")[0]["preset"] == "rogue-planet"
    assert acts("reset everything")[0]["preset"] == "solar-system"


def test_other_actions():
    assert acts("remove Mars") == [{"action": "remove_body", "name": "Mars"}]
    assert acts("push Earth faster")[0] == {"action": "change_velocity", "name": "Earth", "factor": 1.3}
    assert acts("pause") == [{"action": "pause"}]
    assert acts("100 days per second")[0]["days_per_second"] == 100
    add = acts("add a planet called Vulcan at 0.5 AU")[0]
    assert add["type"] == "planet" and add["distance_au"] == 0.5 and add["name"] == "Vulcan"


def test_questions_answered_from_state():
    reply, actions = parse("which planet is closest to the sun?", STATE)
    assert actions == [] and "Earth" in reply
    reply, _ = parse("what's the heaviest thing?", STATE)
    assert "Sun" in reply


def test_model_tool_calls_are_validated():
    assert clean_action("delete_universe", {}) is None
    assert clean_action("load_scenario", {"preset": "nope"}) is None
    assert clean_action("change_mass", {"name": "Sun", "factor": 1e12})["factor"] == 1e6  # clamped
    assert clean_action("change_mass", {"name": "Sun", "factor": "lots"}) is None


def test_camera_tracking():
    assert acts("follow Mars") == [{"action": "track_body", "name": "Mars"}]
    assert acts("zoom in on jupiter")[0]["name"] == "Jupiter"
