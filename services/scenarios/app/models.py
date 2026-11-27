from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

MAX_BODIES = 200
MAX_STEPS = 5000


class Body(BaseModel):
    name: str = Field(min_length=1, max_length=40)
    type: Literal["star", "planet", "moon", "asteroid", "comet", "blackhole", "fragment", "debris"] = "planet"
    mass: float = Field(gt=0, le=1e10, description="solar masses (supermassive black holes go up to billions)")
    radius: float = Field(default=1000.0, gt=0, le=1e11, description="km")
    color: str = "#cccccc"
    x: float
    y: float
    z: float = 0.0
    vx: float = 0.0
    vy: float = 0.0
    vz: float = 0.0
