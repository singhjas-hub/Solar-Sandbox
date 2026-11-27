"""Tiny Prometheus exporter (no extra dependency needed)."""
from __future__ import annotations

import threading
from collections import defaultdict

BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]


class Metrics:
    def __init__(self, service: str):
        self.service = service
        self.lock = threading.Lock()
        self.count = defaultdict(int)
        self.total = defaultdict(float)
        self.buckets = defaultdict(lambda: [0] * len(BUCKETS))

    def observe(self, method: str, path: str, status: int, seconds: float):
        key = (method, path, str(status))
        with self.lock:
            self.count[key] += 1
            self.total[key] += seconds
            for i, b in enumerate(BUCKETS):
                if seconds <= b:
                    self.buckets[key][i] += 1

    def render(self) -> str:
        lines = ["# TYPE http_requests_total counter",
                 "# TYPE http_request_duration_seconds histogram"]
        with self.lock:
            for (m, p, s), c in self.count.items():
                labels = f'service="{self.service}",method="{m}",path="{p}",status="{s}"'
                lines.append(f"http_requests_total{{{labels}}} {c}")
                for i, b in enumerate(BUCKETS):
                    lines.append(f'http_request_duration_seconds_bucket{{{labels},le="{b}"}} {self.buckets[(m, p, s)][i]}')
                lines.append(f'http_request_duration_seconds_bucket{{{labels},le="+Inf"}} {c}')
                lines.append(f"http_request_duration_seconds_sum{{{labels}}} {self.total[(m, p, s)]:.6f}")
                lines.append(f"http_request_duration_seconds_count{{{labels}}} {c}")
        return "\n".join(lines) + "\n"
