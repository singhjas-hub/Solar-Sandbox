"""The actions the AI agent can take in the simulation. The browser carries them out over its live
WebSocket session, so the agent never needs direct access to anyone's simulation."""

PRESETS = {
    "solar-system": "the real solar system with the asteroid belt",
    "asteroid-impact": "an asteroid on a collision course with Earth",
    "rogue-planet": "a rogue planet 10x Jupiter's mass flies through (past Earth or into the Sun)",
    "rogue-star": "a brown dwarf star tears through the solar system",
    "jupiter-star": "Jupiter becomes 80x heavier, a tiny star",
    "binary-suns": "two suns orbiting each other",
    "small-black-hole": "a small black hole passes Earth and spaghettifies it",
    "supermassive-black-hole": "a supermassive black hole swallows everything whole",
}

TOOLS = [
    {"name": "load_scenario", "description": "Start one of the built-in scenarios (replaces the current simulation).",
     "input_schema": {"type": "object", "properties": {"preset": {"type": "string", "enum": list(PRESETS),
                      "description": "; ".join(f"{k}: {v}" for k, v in PRESETS.items())}}, "required": ["preset"]}},
    {"name": "change_mass", "description": "Multiply a body's mass by a factor (2 = twice as heavy, 0.1 = ten times lighter).",
     "input_schema": {"type": "object", "properties": {"name": {"type": "string"}, "factor": {"type": "number"}}, "required": ["name", "factor"]}},
    {"name": "change_velocity", "description": "Multiply a body's velocity by a factor (1.3 = 30% faster, 0 = stop it dead).",
     "input_schema": {"type": "object", "properties": {"name": {"type": "string"}, "factor": {"type": "number"}}, "required": ["name", "factor"]}},
    {"name": "remove_body", "description": "Delete a body from the simulation.",
     "input_schema": {"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]}},
    {"name": "add_body", "description": "Add a new body orbiting the Sun (or the heaviest star).",
     "input_schema": {"type": "object", "properties": {
         "name": {"type": "string"},
         "type": {"type": "string", "enum": ["planet", "star", "asteroid", "comet", "blackhole"]},
         "mass_earths": {"type": "number", "description": "mass in Earth masses (the Sun is 333,000; Jupiter 318)"},
         "distance_au": {"type": "number", "description": "distance from the Sun in AU (Earth = 1)"},
         "angle_deg": {"type": "number"},
         "orbit": {"type": "string", "enum": ["circular", "falling", "escaping", "drop", "backwards"]}},
         "required": ["name", "type", "mass_earths", "distance_au"]}},
    {"name": "launch_asteroid", "description": "Launch an asteroid that is aimed to hit a body after some days.",
     "input_schema": {"type": "object", "properties": {"target": {"type": "string"}, "radius_km": {"type": "number"},
                      "travel_days": {"type": "number"}}, "required": ["target"]}},
    {"name": "set_speed", "description": "Set how many simulated days pass per real second (0.1 to 3650).",
     "input_schema": {"type": "object", "properties": {"days_per_second": {"type": "number"}}, "required": ["days_per_second"]}},
    {"name": "track_body", "description": "Fly the camera to a body and keep following it up close.",
     "input_schema": {"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]}},
    {"name": "play", "description": "Run the simulation.", "input_schema": {"type": "object", "properties": {}}},
    {"name": "pause", "description": "Pause the simulation.", "input_schema": {"type": "object", "properties": {}}},
]

TOOL_NAMES = {t["name"] for t in TOOLS}


def clean_action(name: str, args: dict) -> dict | None:
    """Validate one tool call from the model (never trust it blindly)."""
    if name not in TOOL_NAMES:
        return None
    args = dict(args or {})
    if name == "load_scenario" and args.get("preset") not in PRESETS:
        return None
    for key, lo, hi in (("factor", 0.0, 1e6), ("mass_earths", 1e-9, 1e15), ("distance_au", 0.05, 500),
                        ("radius_km", 1, 2000), ("travel_days", 5, 400), ("days_per_second", 0.1, 3650)):
        if key in args:
            try:
                args[key] = min(hi, max(lo, float(args[key])))
            except (TypeError, ValueError):
                return None
    return {"action": name, **args}
