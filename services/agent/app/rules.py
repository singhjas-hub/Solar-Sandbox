"""Offline fallback: a small rule-based parser for common requests, used when Amazon Bedrock isn't
configured or can't be reached. It understands the same actions as the AI model."""
from __future__ import annotations

import re

WORD_NUMBERS = {"half": 0.5, "twice": 2, "double": 2, "triple": 3, "two": 2, "three": 3, "four": 4, "five": 5,
                "ten": 10, "twenty": 20, "fifty": 50, "hundred": 100, "a hundred": 100, "thousand": 1000, "a thousand": 1000}

SCENARIO_WORDS = [
    (r"supermassive|giant black hole|huge black hole|big black hole", "supermassive-black-hole"),
    (r"black hole|spaghetti", "small-black-hole"),
    (r"brown dwarf|rogue star|passing star", "rogue-star"),
    (r"rogue", "rogue-planet"),
    (r"two suns|binary|second sun|double sun", "binary-suns"),
    (r"jupiter (becomes|into|turn\w* into) a star|jupiter star", "jupiter-star"),
    (r"asteroid (impact|hit\w*|strike\w*|collision)|hit earth|dinosaur", "asteroid-impact"),
    (r"reset|normal solar system|real solar system|start over|restart", "solar-system"),
]


def find_body(text: str, names: list[str]) -> str | None:
    """Longest body name mentioned in the text (so "Earth fragment" beats "Earth")."""
    t = text.lower()
    hits = [n for n in names if re.search(rf"\b{re.escape(n.lower())}\b", t)]
    return max(hits, key=len) if hits else None


def number_before(text: str, unit_pattern: str) -> float | None:
    m = re.search(rf"(\d+(?:\.\d+)?)\s*(?:{unit_pattern})", text)
    return float(m.group(1)) if m else None


def factor_in(text: str) -> float | None:
    t = text.lower()
    m = re.search(r"(\d+(?:\.\d+)?)\s*(?:x|times)\b", t)
    if m:
        f = float(m.group(1))
        return 1 / f if re.search(r"lighter|smaller|less massive|slower", t) and f > 1 else f
    for word, value in sorted(WORD_NUMBERS.items(), key=lambda kv: -len(kv[0])):
        if re.search(rf"\b{word}\b", t):
            return 1 / value if value > 1 and re.search(r"lighter|smaller|less massive|slower", t) else value
    if re.search(r"heavier|more massive|bigger", t):
        return 2.0
    if re.search(r"lighter|less massive|smaller", t):
        return 0.5
    return None


def parse(message: str, state: dict) -> tuple[str, list[dict]]:
    text = message.strip()
    t = text.lower()
    names = [b["name"] for b in state.get("bodies", [])]
    body = find_body(t, names)
    actions: list[dict] = []

    if re.search(r"\b(pause|freeze|stop)\b", t) and not body:
        return "Paused.", [{"action": "pause"}]
    if re.search(r"\b(play|resume|unpause|start|go)\b", t) and len(t.split()) <= 3:
        return "Running.", [{"action": "play"}]

    dps = number_before(t, r"days? ?(?:per|/|a) ?s(?:ec(?:ond)?)?")
    if dps:
        return f"Speed set to {dps:g} days per second.", [{"action": "set_speed", "days_per_second": dps}]
    if re.search(r"(speed (it |things |time )?up|faster|fast forward)", t) and not body:
        return "Speeding up time 3x.", [{"action": "set_speed", "days_per_second": state.get("days_per_second", 30) * 3}]
    if re.search(r"(slow (it |things |time )?down|slower|slow motion)", t) and not body:
        return "Slowing time down 3x.", [{"action": "set_speed", "days_per_second": state.get("days_per_second", 30) / 3}]

    if re.search(r"\b(asteroid|meteor|rock|comet)\b", t) and re.search(r"\b(launch|throw|fire|send|shoot|hit|smash|crash)\b", t) and body:
        size = number_before(t, r"km|kilomet") or (1500 if "huge" in t or "giant" in t else 60)
        days = number_before(t, r"days?") or 40
        return (f"Launching a {size:g} km asteroid at {body}. Impact in {days:g} days.",
                [{"action": "launch_asteroid", "target": body, "radius_km": size, "travel_days": days}, {"action": "play"}])

    if body and re.search(r"\b(track|follow|focus|zoom in|zoom to|go to|fly to|take me to|show me)\b", t) and not re.search(r"\b(heav|mass|asteroid|black hole)", t):
        return f"Tracking {body}: the camera will stay with it.", [{"action": "track_body", "name": body}]

    if body and re.search(r"\b(remove|delete|destroy|get rid of|erase)\b", t):
        return f"Removed {body}.", [{"action": "remove_body", "name": body}]

    if body and re.search(r"heav|mass|light|weigh|massive", t):
        f = factor_in(t)
        if f:
            return f"{body}'s mass x{f:g}. Watch the orbits around it change.", [{"action": "change_mass", "name": body, "factor": f}]

    if body and re.search(r"faster|slower|speed|push|kick|stop|velocity", t):
        f = 0.0 if re.search(r"\bstop\b", t) else (factor_in(t) or (1.3 if re.search(r"faster|push|kick", t) else 0.7))
        return f"{body}'s velocity x{f:g}.", [{"action": "change_velocity", "name": body, "factor": f}]

    m = re.search(r"\badd\b.*?\b(planet|star|black hole|blackhole|asteroid|comet|sun)\b", t)
    if m:
        kind = {"black hole": "blackhole", "sun": "star"}.get(m.group(1), m.group(1))
        dist = number_before(t, r"au\b|astronomical") or 2.5
        default_mass = {"planet": 1, "star": 333000, "blackhole": 333000 * 5, "asteroid": 1e-5, "comet": 1e-7}[kind]
        mass = number_before(t, r"earths?|earth masses") or default_mass
        named = re.search(r"\b(?:called|named)\s+([A-Za-z0-9\-]+(?:\s+(?!(?:at|with|of|in|near|on|and|that|which)\b)[A-Za-z0-9\-]+){0,3})", text)
        orbit = "falling" if re.search(r"fall|crash|plunge", t) else "escaping" if "escap" in t else \
            "backwards" if "backward" in t or "retrograde" in t else "circular"
        name = named.group(1).strip() if named else {"blackhole": "Black hole", "star": "New star"}.get(kind, f"New {kind}")
        return (f"Adding a {kind.replace('blackhole', 'black hole')} at {dist:g} AU on a {orbit} orbit.",
                [{"action": "add_body", "name": name, "type": kind, "mass_earths": mass, "distance_au": dist, "angle_deg": 0, "orbit": orbit}])

    for pattern, preset in SCENARIO_WORDS:
        if re.search(pattern, t):
            return f"Loading the \"{preset}\" scenario.", [{"action": "load_scenario", "preset": preset}, {"action": "play"}]

    if re.search(r"\b(what|which|how|why|where|tell me|describe)\b", t):
        return answer(t, state), []

    return ("I can change masses (\"make the Sun twice as heavy\"), speeds (\"push Earth faster\"), add bodies "
            "(\"add a planet at 4 AU\"), launch asteroids (\"throw an asteroid at Mars\"), remove things, change "
            "the time speed, or load scenarios (\"show me a black hole\"). What would you like to try?"), []


def answer(t: str, state: dict) -> str:
    bodies = [b for b in state.get("bodies", []) if b.get("type") not in ("debris", "fragment")]
    if not bodies:
        return "The simulation is empty right now. Try loading a scenario."
    if "how many" in t:
        return f"There are {len(bodies)} bodies right now (not counting debris)."
    if "heaviest" in t or "biggest" in t or "most massive" in t:
        b = max(bodies, key=lambda b: b.get("mass_earths", 0))
        return f"The most massive body is {b['name']} at {b['mass_earths']:,.0f} Earth masses."
    closest = [b for b in bodies if b.get("distance_au") is not None and b.get("type") not in ("star", "blackhole")]
    if "closest" in t and closest:
        b = min(closest, key=lambda b: b["distance_au"])
        return f"{b['name']} is closest to the Sun, {b['distance_au']:.2f} AU away."
    escaping = [b["name"] for b in bodies if b.get("orbit") == "escaping"]
    planets = ", ".join(f"{b['name']} ({b.get('distance_au', 0):.2f} AU)" for b in bodies if b.get("type") == "planet")
    msg = f"Day {state.get('day', 0):.0f}. Planets: {planets or 'none'}."
    if escaping:
        msg += f" Escaping: {', '.join(escaping[:6])}."
    return msg
