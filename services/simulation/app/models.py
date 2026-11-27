from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

MAX_BODIES = 500
MAX_STEPS = 5000


class Body(BaseModel):
    name: str = Field(min_length=1, max_length=40)
    type: Literal["star", "planet", "moon", "asteroid", "comet", "blackhole"] = "planet"
    mass: float = Field(gt=0, le=1e3, description="solar masses")
    radius: float = Field(default=1000.0, gt=0, le=5e7, description="km")
    color: str = "#cccccc"
    x: float
    y: float
    z: float = 0.0
    vx: float = 0.0
    vy: float = 0.0
    vz: float = 0.0
    hit_radius: float | None = Field(default=None, gt=0, le=10, description="collision radius in AU (default: real radius)")


class StepRequest(BaseModel):
    bodies: list[Body] = Field(max_length=MAX_BODIES)
    dt: float = Field(default=1.0, gt=0, le=365.0, description="days per step")
    steps: int = Field(default=1, ge=1, le=MAX_STEPS)
    collisions: bool = True
    include_energy: bool = False


class AimRequest(BaseModel):
    """Work out where to launch `impactor` so it hits `target` after `travel_days`."""
    bodies: list[Body] = Field(max_length=MAX_BODIES)
    target: str
    impactor: Body
    travel_days: float = Field(default=60, gt=1, le=2000)
    speed: float = Field(default=0.012, gt=0, le=1, description="speed relative to the target at impact, AU/day")
