"""Off-the-shelf alternative to loadtest.py using Locust (pip install locust).

  locust -f loadtest/locustfile.py --host http://localhost:8080
  then open http://localhost:8089, pick a number of users and a spawn rate.
"""
import random

from locust import HttpUser, between, task


class Explorer(HttpUser):
    wait_time = between(0.2, 1.0)

    def on_start(self):
        cred = {"username": f"locust{random.randint(0, 10**9)}", "password": "loadtest123"}
        token = self.client.post("/api/auth/register", json=cred).json()["token"]
        self.client.headers["authorization"] = f"Bearer {token}"
        self.bodies = self.client.get("/api/presets/solar-system").json()["bodies"]

    @task(10)
    def step_simulation(self):
        self.client.post("/api/simulate/step", json={"bodies": self.bodies, "dt": 1, "steps": 100},
                         name="/api/simulate/step")

    @task(2)
    def list_presets(self):
        self.client.get("/api/presets")

    @task(1)
    def save_and_list_scenarios(self):
        self.client.post("/api/scenarios", json={"name": "locust run", "bodies": self.bodies[:3]})
        self.client.get("/api/scenarios")
