# Solar Sandbox 

**A gravity playground for our solar system, built as cloud-native microservices.**

Solar Sandbox lets you explore the solar system in a 360° 3D view and run "what if" experiments: drop in a
second sun, make Jupiter ten times heavier, fling a rogue planet through the inner system, or speed up and slow
down any planet while the simulation runs. Gravity is computed with a real N-body integrator, and you can save
your scenarios and load them later.

Behind the 3D view is a set of microservices (Node.js and Python) talking over REST, WebSockets and Kafka. They
run in Docker containers on Kubernetes (Amazon EKS), with access control, per-endpoint usage statistics,
Prometheus/Grafana monitoring and a load-testing tool to demonstrate scaling.

---

## Contents
1. [Features](#features)
2. [Architecture](#architecture)
3. [Run it locally](#run-it-locally-docker)
4. [Deploy to AWS (EKS)](#deploy-to-aws-eks)
5. [API documentation](#api-documentation)
6. [Example use cases](#example-use-cases)
7. [Testing, load testing and monitoring](#testing-load-testing-and-monitoring)
8. [Performance](#performance)
9. [Logging](#logging)
10. [Project structure](#project-structure)

---

## Features

| | |
|---|---|
| **360° 3D view** | Three.js scene: drag to rotate, scroll to zoom, right-drag to pan, click a body to inspect or follow it |
| **Track a planet** | Pick any star, planet or black hole from the **Track a planet** list (or press <kbd>0</kbd>-<kbd>9</kbd>, or the inspector's **Track** button): the camera glides to a spot a few body-widths away and stays with it, so you can watch what happens to it up close. If it's swallowed, the camera follows whatever swallowed it. <kbd>Esc</kbd> lets go |
| **Fly with the keyboard** | <kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> to fly, <kbd>Q</kbd>/<kbd>E</kbd> down/up, arrow keys to look around, <kbd>Shift</kbd> to go faster, <kbd>R</kbd> to reset the view |
| **Realistic planets** | Photo textures, real axial tilts and spin (Uranus on its side, Venus backwards), Earth's clouds and atmosphere, Saturn's rings, glowing Sun |
| **Real night sky** | ~5,000 real stars with true colours, constellation and bright-star names, and the Milky Way |
| **Real physics** | N-body gravity (velocity Verlet integrator), real planet masses, distances and orbital tilts; Earth takes 365 days to orbit |
| **Experiments** | Add planets, asteroids, comets, stars or black holes on circular, falling, escaping or backwards orbits; change mass or speed mid-run |
| **Collisions & impacts** | Bodies that touch merge, conserving momentum. Collision checks are swept, so fast objects can't skip through each other between steps. Bodies can collide at the size you see them, at their real size, or not at all. Impacts show explosions in three sizes (flash, shockwaves, debris, a glowing cloud, camera shake), stars flare up when they swallow something, and planets glow red-hot. The notification gives impact speed and energy |
| **Asteroid belt** | 150 asteroids plus Ceres, Vesta and Pallas between Mars and Jupiter. Small rocks are "test particles" (they feel gravity but don't pull), which keeps hundreds of bodies cheap to simulate. Rocks knocked off their orbits (by a rogue planet, a black hole...) grow brighter and leave red trails |
| **Planet-killer impacts** | A big enough hit changes a planet for good: its crust melts into glowing magma that slowly cools to dark rock with glowing cracks, a thick ash cloud replaces its clouds, and its sky turns a dusky red |
| **Impact debris** | An asteroid hitting a planet throws real debris particles off the surface: slow pieces fall back, fast ones escape into their own orbits |
| **Realistic black holes** | Ray-traced in the browser: every pixel near the hole follows a light ray through the curved space around it (Schwarzschild geometry). You see the black shadow (about 2.6x the event horizon) edged by a thin photon ring, the far side of the accretion disk lifted over the top and under the bottom of the shadow, and the stars, the Milky Way, planets and orbit trails behind the hole bent into arcs and an Einstein ring. The disk's gas orbits faster near the hole, is white-hot at its inner edge and dark red further out, looks brighter on the side moving towards you (Doppler beaming) and redder close to the horizon (gravitational redshift). It flares when the hole swallows something, and your vision darkens and reddens at the edges as you get close. A *small* black hole tears anything that comes too close into a stream of fragments (spaghettification): you see the body stretch, break up, and the stream wrap around the hole while some of it falls in. A *supermassive* one has an event horizon so large that its tides are gentle there, so planets and even the Sun cross it whole, dimming and reddening as they fall in. Adaptive time steps keep the fast orbits near a black hole accurate |
| **Launch asteroids** | Click any body and press **Launch asteroid**: the physics service works out the launch point by running time backwards, so the rock really hits after the number of days you pick |
| **Presets** | Real solar system with asteroid belt, a 500 km planet-killer asteroid on a collision course with Earth, rogue planet (10x Jupiter) that either swings past Earth or, about 40% of the time, plunges into the Sun, rogue brown dwarf, Jupiter turned into a star (80x), binary suns, a small black hole that spaghettifies Earth, a supermassive black hole that swallows the solar system (plays in slow motion) |
| **Outage demo** | Admins can break any service (or one copy of it) and watch the app degrade gracefully and recover; see [Resilience demo](#resilience-demo-what-happens-when-a-service-goes-down) |
| **Orbit read-outs** | The inspector shows each body's orbit size, eccentricity, year length and whether it's escaping; you get a notification when something is flung out or captured |
| **Saved scenarios** | Save, share publicly, load and delete your own setups (PostgreSQL) |
| **Accounts and access control** | Register/login with JWT; user and admin roles; per-user rate limiting; internal services reject anything that doesn't come through the gateway |
| **Usage statistics** | Every endpoint call is recorded (latency, status, user) through Kafka; admins see count, errors and avg/p50/p95/p99 latency per endpoint |
| **Scalable** | Physics service is stateless, with a Kubernetes HorizontalPodAutoscaler from 2 to 10 pods |
| **AI agent** | Click **🤖 Ask AI** and type experiments in plain English ("make the Sun twice as heavy", "throw a 300 km asteroid at Mars", "show me a black hole") or ask questions ("which planet is closest to the Sun?"). Runs on a built-in offline parser by default (free), or on Amazon Bedrock (Claude, with tool use) if you switch it on |
| **Disturbed-orbit trails** | Every planet, star and asteroid remembers its normal orbit. When something knocks it off, its trail turns red from that moment, and once it settles back the trail returns to its normal colour. You can see at a glance which bodies were affected |
| **Monitoring** | `/metrics` on every service, Prometheus scraping and a Grafana dashboard |

## Architecture

```
                 Browser (Three.js 360° view)
                     │  REST /api/*        WebSocket /api/stream
                     ▼
        ┌──────────────────────────────┐
        │  gateway  (Node.js)          │  JWT auth · roles · rate limit · usage logging
        │  serves the frontend         │  only public service (AWS Load Balancer)
        └──┬─────────┬──────────┬──────┘
           │         │          │ (x-internal-token + user headers)
     ┌─────▼───┐ ┌───▼──────┐ ┌─▼──────────┐       ┌──────────────┐
     │scenarios│ │simulation│◄┤  realtime  │       │    stats     │
     │ Python  │ │ Python   │ │  Node.js   │       │   Node.js    │
     │ + Postgres│ NumPy   │ │ live WS    │       │ /stats admin │
     └─────────┘ └──────────┘ │ sessions   │       └──────▲───────┘
                  stateless,  └─────┬──────┘              │
                  autoscaled        │ sim-events          │ consumes
                                    ▼                     │
          gateway ── usage-events ──► ┌────────────────┐ ─┘
                                      │  Kafka (KRaft) │
                                      └────────────────┘
```

| Service | Language | Responsibility | Endpoints (internal) |
|---|---|---|---|
| **gateway** | Node.js | Entry point. Serves the UI, register/login (JWT), checks token and role on every call, rate-limits, proxies to internal services, publishes a usage event for every request | `/api/*`, `/health`, `/metrics` |
| **simulation** | Python (Starlette + NumPy) | **Stateless** N-body physics: advances any set of bodies by N steps. Presets. Any replica can answer any request, so it scales horizontally | `/presets`, `/presets/{name}`, `/step` |
| **realtime** | Node.js (ws) | One live session per WebSocket. Holds bodies/time/speed, asks *simulation* to advance about 20x per second, streams frames, applies commands (add/update/remove) between frames, publishes simulation events | `/stream` (WS), `/sessions` |
| **scenarios** | Python (Starlette) + PostgreSQL | Save/list/load/update/delete scenarios with owner and public/private checks | `/scenarios`, `/scenarios/{id}` |
| **agent** | Python (Starlette) + Amazon Bedrock | Turns plain English into simulation actions using Claude with tool use (load scenario, change mass or velocity, add or remove bodies, launch asteroids, set speed). Validates every action. Falls back to a rule-based parser without Bedrock | `/chat`, `/capabilities` |
| **stats** | Node.js | Consumes `usage-events` and `sim-events` from Kafka, aggregates per-endpoint statistics (count, errors, avg/p50/p95/p99/max latency, status codes, requests per minute, top users) | `/stats`, `/usage/recent`, `/events` |
| **postgres** | – | Users (gateway) and scenarios | |
| **kafka** | – | Topics `usage-events`, `sim-events` | |

**Access control, in layers**
1. Every `/api` endpoint except register/login needs a valid, unexpired JWT (HMAC-SHA256 signed).
2. Admin endpoints (`/api/admin/*`) also need the `admin` role.
3. Per-user rate limit (`RATE_LIMIT_PER_MIN`, default 6000).
4. Internal services only accept requests carrying the shared `INTERNAL_TOKEN`, so they can't be called directly even from inside the cluster without it. Scenarios also enforce ownership, and stats re-checks the admin role.

**Why the physics service is stateless.** Live sessions need state, but state makes scaling hard. So the state lives in
*realtime* (each WebSocket stays on one pod), and the heavy maths lives in *simulation*, which keeps nothing between
requests. Kubernetes can then add or remove simulation pods freely, and the load balancer spreads frames across them.

## Run it locally (Docker)

Requirements: [Docker Desktop](https://www.docker.com/products/docker-desktop/).

```bash
git clone https://github.com/singhjas-hub/Solar-Sandbox.git
cd Solar-Sandbox
docker compose up --build
```

Open **http://localhost:8080**, create an account, and the solar system starts running.
Log in as `admin` / `admin123` to see the **Admin stats** button. Change the secrets with a `.env` file (copy `.env.example`).

With monitoring: `docker compose --profile monitoring up --build`. Grafana is at http://localhost:3000 (dashboard
"Solar Sandbox") and Prometheus at http://localhost:9090.

<details>
<summary>Running without Docker (for development)</summary>

Each service also runs on its own. Without `KAFKA_BROKERS`, usage events are sent to the stats service over HTTP;
without `DATABASE_URL`, scenarios use SQLite and users are kept in memory.

```bash
export INTERNAL_TOKEN=dev STATS_URL=http://localhost:8103
(cd services/simulation && pip install -r requirements.txt && uvicorn app.main:app --port 8101) &
(cd services/scenarios  && pip install -r requirements.txt && uvicorn app.main:app --port 8102) &
(cd services/stats    && npm install && PORT=8103 node src/server.js) &
(cd services/realtime && npm install && PORT=8104 node src/server.js) &
(cd services/gateway  && npm install && PORT=8080 node src/server.js)
```
</details>

## Deploy to AWS (one EC2 instance)

The quickest way to run it in the cloud, and it fits the AWS Free plan: the whole app on one virtual server with
Docker Compose.

1. EC2 console → **Launch instance**: **Ubuntu Server 24.04**, instance type **m7i-flex.large** (2 vCPU, 8 GB,
   free-plan eligible; billed against the credits, about $2 a day, nothing while stopped), storage **30 GB gp3**.
2. Network settings → allow **HTTP (port 80)** from anywhere. SSH isn't needed (use **EC2 Instance Connect** in
   the console if you want a terminal).
3. Advanced details → **User data**: paste [`scripts/ec2-user-data.sh`](scripts/ec2-user-data.sh) after changing
   the admin password at the top. It installs Docker, clones the repo, generates random secrets and starts every
   service with [`docker-compose.cloud.yml`](docker-compose.cloud.yml) (port 80, automatic restarts).
4. After 5-10 minutes open `http://<public IPv4 address>`. Progress: `sudo tail -f /var/log/solar-setup.log`.

Updating after a `git push`: connect with Instance Connect and run `sudo solar-update`.
Load test the cloud copy: `python loadtest/loadtest.py --url http://<public IP> --levels 1,5,10,25,50 --duration 20`.
**Stop** the instance when you're not using it (the app comes back by itself on start; the public IP changes unless
you attach an Elastic IP), and **terminate** it when the course is done.

## Deploy to AWS (EKS)

Tools needed: AWS CLI (configured with `aws configure`), `eksctl`, `kubectl`, Docker.

```powershell
# 1. Create the cluster (15-20 minutes): 2 x t3.medium nodes, EBS driver and metrics-server add-ons
eksctl create cluster -f k8s/eks-cluster.yaml

# 2. (Recommended) set real secrets in k8s/00-namespace-config.yaml

# 3. Build all images, push them to ECR and apply the manifests
.\scripts\deploy-aws.ps1 -Region us-east-1          # Windows PowerShell
./scripts/deploy-aws.sh us-east-1                    # macOS / Linux / Git Bash

# 4. When EXTERNAL-IP shows a hostname, open http://<that-hostname>
kubectl -n solar-sandbox get pods,svc,hpa
```

Watch the autoscaler during a load test: `kubectl -n solar-sandbox get hpa -w`.

> **Cost warning:** EKS bills about $0.10/hour for the control plane plus the EC2 nodes. Delete everything when you're done:
> `eksctl delete cluster -f k8s/eks-cluster.yaml`.
>
> If your account can't create EKS clusters (some AWS Academy/Learner Lab accounts can't), the same manifests work on
> k3s running on one EC2 instance (`curl -sfL https://get.k3s.io | sh -`). Push the images to ECR or Docker Hub the same way.

## API documentation

Base URL: `http://localhost:8080` locally, or the load balancer hostname on AWS. All bodies are JSON.
Send the token as `Authorization: Bearer <token>`.

**Units:** distance in AU (Earth-Sun distance), time in days, mass in solar masses (Earth = 3.003e-6), radius in km.

### Auth
| Method | Path | Auth | Description |
|---|---|---|---|
| POST | `/api/auth/register` | public | `{"username","password"}` → `201 {"token","username","role"}`; `409` if taken |
| POST | `/api/auth/login` | public | `{"username","password"}` → `200 {"token",...}`; `401` if wrong |
| GET | `/api/auth/me` | user | Current user and token expiry |

### Simulation
| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/api/presets` | user | List of preset scenarios |
| GET | `/api/presets/{id}` | user | Bodies for a preset (`solar-system`, `asteroid-impact`, `rogue-planet`, `rogue-star`, `jupiter-star`, `binary-suns`, `small-black-hole`, `supermassive-black-hole`), plus a suggested playback `speed` for some |
| POST | `/api/simulate/step` | user | Advance bodies: `{"bodies":[...], "dt":1, "steps":365, "collisions":true, "effects":false, "include_energy":false}` → `{"bodies","events","elapsed_days","compute_ms","substeps","pod"}`. `effects` turns on impact debris and black-hole tidal disruption. Events: `collision` (with impact speed, energy, `horizon` for black holes, `debris`) and `tidal-disruption`. Max 500 bodies, 5000 steps. `422` on invalid input |

A **body** looks like this:
```json
{"name":"Earth","type":"planet","mass":3.003e-6,"radius":6371,"color":"#3d7bd9",
 "x":1.0,"y":0,"z":0,"vx":0,"vy":0.0172,"vz":0}
```
`type` is one of `star`, `planet`, `moon`, `asteroid`, `comet`, `blackhole`, `fragment`, `debris`. A black hole's `radius` is its event horizon (2.95 km per solar mass).

### Scenarios
| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/api/scenarios` | user | Your scenarios plus public ones (admins see all) |
| POST | `/api/scenarios` | user | `{"name","description","public":false,"bodies":[...]}` → `201` |
| GET | `/api/scenarios/{id}` | owner, or anyone if public | Full scenario with bodies |
| PUT | `/api/scenarios/{id}` | owner/admin | Replace name/description/public/bodies |
| DELETE | `/api/scenarios/{id}` | owner/admin | `204` |

### Live stream (WebSocket)
`ws://<host>/api/stream?token=<jwt>`. The server sends `hello`, then a `frame` about 20 times per second:
```json
{"type":"frame","t":412.5,"running":true,"daysPerSecond":30,"bodies":[...],"events":[],"compute_ms":3.1}
```
Commands the client can send:
```json
{"type":"load","preset":"solar-system"}      {"type":"load","bodies":[...]}
{"type":"play"}   {"type":"pause"}            {"type":"speed","daysPerSecond":100}
{"type":"add","body":{...}}                   {"type":"remove","name":"Mars"}
{"type":"update","name":"Jupiter","changes":{"mass":0.00954}}
{"type":"update","name":"Earth","changes":{"velocityScale":1.2}}
{"type":"collisions","mode":"visible"}       {"type":"collisions","mode":"real"}   {"type":"collisions","mode":"off"}
{"type":"launch","target":"Earth","travelDays":40,"radiusKm":60}
```
The server also pushes `{"type":"event","event":{...}}` for collisions and changes, and `{"type":"error","error":"..."}`.

### Admin (role `admin`)
| Method | Path | Description |
|---|---|---|
| POST | `/api/agent/chat` | `{"message":"...","state":{...},"history":[...]}` → `{"reply","actions":[...],"mode":"bedrock"\|"offline"}` (user) |
| GET | `/api/agent/capabilities` | The actions and scenarios the agent knows (user) |
| GET | `/api/admin/stats` | **Usage statistics per endpoint**: count, errors, error rate, avg/min/p50/p95/p99/max latency (ms), status codes, last call; plus total requests, requests per minute and top users |
| GET | `/api/admin/usage?limit=50` | Most recent individual requests |
| GET | `/api/admin/events?limit=50` | Recent simulation events (collisions, bodies added/changed) |
| GET | `/api/admin/sessions` | Live simulation sessions on a realtime pod |
| GET | `/api/admin/health` | Up/down and response time of every service |
| GET | `/api/admin/logs` | **Central logs** from every service, newest first. Filters: `service`, `level` (minimum: `debug`/`info`/`warn`/`error`), `request_id` (prefix), `q` (text search), `since` (ISO time), `limit` (max 1000). Also returns counts per service and level |
| GET | `/api/admin/chaos` | Outage-demo status of every copy (replica) of every service |
| POST | `/api/admin/chaos` | `{"service":"simulation","mode":"down"\|"slow"\|"normal","scope":"all"\|"one"}`: break, slow down or restore a service |

Every service also exposes `GET /health` and `GET /metrics` (Prometheus format).

## Example use cases

The examples use bash/Git Bash syntax. In PowerShell, use `curl.exe` and escape the quotes, or use `Invoke-RestMethod`.

**1. Log in and see what happens to Earth after one year**
```bash
TOKEN=$(curl -s -X POST localhost:8080/api/auth/register -H 'content-type: application/json' \
  -d '{"username":"astro","password":"orbit123"}' | python -c "import sys,json;print(json.load(sys.stdin)['token'])")

curl -s localhost:8080/api/presets/solar-system -H "Authorization: Bearer $TOKEN" > solar.json
python -c "import json;b=json.load(open('solar.json'))['bodies'];print(json.dumps({'bodies':b,'dt':1,'steps':365}))" > req.json
curl -s -X POST localhost:8080/api/simulate/step -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d @req.json | python -m json.tool | head -30
```

**2. Save a "two suns" experiment and share it**
```bash
curl -s -X POST localhost:8080/api/scenarios -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"Two suns","public":true,"bodies":[
        {"name":"Sun A","type":"star","mass":0.5,"radius":696340,"x":-0.15,"y":0,"vx":0,"vy":-0.0157},
        {"name":"Sun B","type":"star","mass":0.5,"radius":500000,"x":0.15,"y":0,"vx":0,"vy":0.0157},
        {"name":"Earth","mass":3e-6,"radius":6371,"x":1.5,"y":0,"vx":0,"vy":0.0140}]}'
```

**3. In the browser:** pick "A rogue planet 10x Jupiter's mass swings past Earth" and press **Load preset**. Click
Earth to watch its eccentricity jump from 0 to about 0.4 as the rogue passes. Or click the Sun and press **x0.1**: with
the Sun's gravity gone, every planet flies off and you get a notification for each one.

**4. As admin:** `curl -s localhost:8080/api/admin/stats -H "Authorization: Bearer $ADMIN_TOKEN"` returns the
per-endpoint statistics, the same data as the **Admin stats** window in the UI.

## Testing, load testing and monitoring

| What | Command |
|---|---|
| Physics unit tests (23): orbit period, energy, momentum and mass conservation, Kepler's third law, that each "what if" preset really disturbs the planets, aimed impacts, swept collisions (no tunnelling), the asteroid belt, impact debris, spaghettification, swallowing whole, adaptive time steps | `cd services/simulation && pytest -q` |
| AI agent tests (6): English → actions, questions answered from the state, the model's tool calls are validated | `cd services/agent && pytest -q` |
| End-to-end test of the running system (69 checks): auth, access control, physics, scenarios, the WebSocket, live edits changing the physics, asteroid launches, debris, both black holes, the rogue planet hitting the Sun, the AI agent, every outage scenario, admin stats | `node tests/e2e.mjs http://localhost:8080` |
| Load test: ramps concurrent users, records latency, saves CSV and chart | `python loadtest/loadtest.py --url http://localhost:8080 --levels 1,5,10,25,50 --duration 20` |
| Locust (off-the-shelf alternative with a web UI) | `pip install locust && locust -f loadtest/locustfile.py --host http://localhost:8080` |
| Live dashboards | `docker compose --profile monitoring up` → Grafana at http://localhost:3000 |

`loadtest.py` writes `loadtest/results/<time>/summary.csv`, `requests.csv` and `latency.png`, and reports how many
different simulation pods answered, which shows load balancing across replicas. To show scaling, run it against EKS
with `--levels 1,10,25,50,100,150` while `kubectl get hpa -w` shows pods being added, then compare with
`kubectl scale deployment simulation --replicas=1` and the HPA removed.

### Load test results (AWS, one m7i-flex.large instance)

Run on 2026-12-04 against the EC2 deployment from a home connection, 20 seconds per level. Full data and chart:
[`loadtest/results/2026-12-04-aws-ec2/`](loadtest/results/2026-12-04-aws-ec2/).

| Concurrent users | Requests | Errors | Throughput (req/s) | p50 (ms) | p95 (ms) | p99 (ms) |
|---|---|---|---|---|---|---|
| 1 | 369 | 0 | 18.4 | 52 | 67 | 90 |
| 5 | 655 | 0 | 32.5 | 152 | 202 | 232 |
| 10 | 691 | 0 | 34.2 | 287 | 427 | 498 |
| 25 | 775 | 0 | 37.6 | 652 | 832 | 962 |
| 50 | 782 | 0 | 37.2 | 1319 | 1458 | 1874 |

No request failed at any level. Throughput levels off at about 37 requests per second because the physics steps
are CPU-bound and the instance has 2 vCPUs: past that point extra users wait in line, so latency grows roughly
linearly with load instead of requests failing. The simulation service is stateless, so the fix is more copies of it
(Kubernetes HPA on EKS, or a bigger instance), not code changes.

![Load test latency and throughput](loadtest/results/2026-12-04-aws-ec2/latency.png)

## Performance

- **Physics.** Each request runs hundreds of small steps. Body properties are worked out once per request, not
  per step; the distances computed for gravity are reused for collision checks; and a quick distance test means the
  exact (swept) collision test only runs for pairs that are actually close. A year of the solar system with its
  asteroid belt takes about 45 ms.
- **Steady frame rate.** The realtime service learns how expensive the current scene is and never asks for more
  physics per frame than fits in `FRAME_BUDGET_MS`, so the stream stays at about 20 frames per second at any speed.
- **Adaptive resolution.** The browser lowers its rendering resolution when frames take too long (a big window, a
  ray-traced black hole filling the screen, a slow GPU) and raises it again when there is time to spare.

## Logging

Every service writes **structured JSON logs**, one line per event, and ships them in batches (every second) to a
central log collector that runs inside the `stats` service. Admins can search them in the app (**Logs** button) or
through `GET /api/admin/logs`.

```json
{"ts":"2026-12-01T23:44:57.120Z","level":"warn","service":"gateway","pod":"gateway-7d9f-x2","msg":"failed login","username":"bob","ip":"10.0.0.4","request_id":"5f1c2a9e-b3d4"}
```

- **Request IDs.** The gateway gives every request an `x-request-id` (or keeps the caller's) and returns it in the
  response header. It is forwarded to every service the request touches, so filtering by one ID shows the whole path:
  gateway → scenarios, or gateway → realtime → simulation. Each simulation frame of a live session gets
  `<session id>-f<frame number>`.
- **What gets logged.** Every API request (method, path, status, time, user), logins and failed logins, sign-ups,
  live session start and end, scenario saves, collisions and tidal disruptions, slow physics steps (over 250 ms), the
  AI agent's actions, service outages and recoveries, outage-demo changes, Kafka and database connection problems, and
  every unhandled error with its stack trace. Passwords and tokens are never logged.
- **Levels.** `debug` (health checks, metrics scrapes, routine per-frame physics steps), `info`, `warn` (4xx, failed
  logins, slow steps), `error` (5xx, crashes, outages). Set `LOG_LEVEL=debug` to see everything.
- **Storage.** The collector keeps the newest 5,000 entries in memory (`MAX_LOGS`). The JSON lines also go to
  stdout, so `docker compose logs -f gateway` or `kubectl logs -n solar deploy/gateway` (and CloudWatch on EKS)
  still have the full history.
- **When the collector is down** (for example during the outage demo), services keep their logs in a queue and
  send them when it comes back, so nothing about the outage is lost.

## Resilience demo: what happens when a service goes down

Log in as an admin and click **Outage demo**. The panel shows every service and every copy of it, polls
their health every 2 seconds, and keeps an incident log. **Break** makes a service answer every request with
`503` as if it had crashed, **Slow** adds 800 ms to every request, and **Restore** brings it back.

| Break... | What you'll see | Why |
|---|---|---|
| `simulation`, **1 of 2** copies | Nothing at all | The realtime service retries a failed physics request, and the retry lands on the healthy copy |
| `simulation` (all) | The planets **keep orbiting**: a banner says the app is running on backup physics (gravity only, no collisions or black-hole tides). Saving and loading scenarios still work. On restore: "The physics service is back after N s down. Full physics again." | Graceful degradation: the realtime service switches to its own small gravity integrator and checks once a second whether the physics service is back |
| `realtime` | The status pill switches to **local** and the simulation **keeps running in the browser** on the same backup physics (play, pause and speed still work). When the service is back, the browser hands over its current state and the live session carries on from there instead of restarting. Login and scenarios keep working | The browser has a copy of the backup integrator; live sessions are independent of the REST services |
| `scenarios` | The saved-scenario list shows "unavailable" and saving fails. The simulation keeps running | |
| `agent` | The AI chat says the assistant is unavailable. Everything else works normally | |
| `stats` | Only the admin stats disappear. On restore the numbers catch up, including the requests made during the outage | Usage events wait in Kafka until the stats service reads them again: nothing is lost |
| **Slow** `simulation` | The animation gets choppy, but nothing breaks | The realtime service skips frames while one is still computing |

Real failures for the presentation:
```bash
docker compose stop simulation        # then: docker compose start simulation
docker compose stop kafka             # the app keeps working; usage stats pause until Kafka is back
kubectl -n solar-sandbox delete pod -l app=simulation   # Kubernetes immediately starts replacements
```
On Kubernetes a broken copy also fails its liveness probe, so it gets restarted automatically after about
30 seconds. That's self-healing you can show live with `kubectl -n solar-sandbox get pods -w`.

## Project structure

```
frontend/              Three.js single-page app (served by the gateway)
services/
  gateway/             Node.js: auth, access control, proxy, usage events
  realtime/            Node.js: WebSocket live sessions
  stats/               Node.js: Kafka consumer + admin statistics
  simulation/          Python: N-body physics (+ pytest tests)
  scenarios/           Python: saved scenarios (PostgreSQL / SQLite)
k8s/                   Kubernetes manifests (+ eksctl cluster config, HPAs)
monitoring/            Prometheus config + Grafana dashboard
loadtest/              Load test script and Locust file
scripts/               Build-push-deploy scripts for AWS
tests/e2e.mjs          End-to-end test through the gateway
docker-compose.yml     Whole stack locally
```

## Credits

- Planet, Sun, ring and Milky Way textures: [Solar System Scope](https://www.solarsystemscope.com/textures/), licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Downloaded when the gateway image is built.
- Star positions, magnitudes, colours, constellation and star names: [d3-celestial](https://github.com/ofrohn/d3-celestial) by Olaf Frohn (BSD 3-Clause), loaded from the jsDelivr CDN.
- 3D rendering: [three.js](https://threejs.org) (MIT).

## AI agent setup (Amazon Bedrock)

By default the agent runs in **demo mode**: a built-in, rule-based assistant that understands common requests
("make the Sun twice as heavy", "throw an asteroid at Mars") and questions about the simulation. It uses no AI
model and costs nothing, and the chat panel says so. A real LLM plugs into the same chat and the same actions:
any AWS account with Amazon Bedrock model access can switch it on (Bedrock is billed per message, which is why
it is opt-in; AWS Academy / Learner Lab accounts usually don't include Bedrock).
To use Claude on Amazon Bedrock:
1. In the AWS console, open **Amazon Bedrock → Model access** and enable an Anthropic Claude model (the default is Claude 3 Haiku).
2. Locally: put `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (and `AWS_SESSION_TOKEN` for temporary credentials) in `.env`, then `docker compose up --build`.
   On EKS: give the node role the `bedrock:InvokeModel` permission, or put the keys in the `solar-secrets` secret.
3. Set `AGENT_MODE=bedrock`. Optional: `BEDROCK_MODEL_ID` to pick another model.

The chat panel shows which mode answered. If Bedrock fails, the agent automatically answers in demo mode and says why.

## Configuration

| Variable | Used by | Default |
|---|---|---|
| `INTERNAL_TOKEN` | all | (none = internal checks off) |
| `JWT_SECRET`, `TOKEN_TTL_SECONDS` | gateway | dev secret, 8 h |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | gateway | `admin` / `admin123` |
| `RATE_LIMIT_PER_MIN` | gateway | 6000 (0 = off) |
| `DATABASE_URL` | gateway, scenarios | in-memory / SQLite |
| `KAFKA_BROKERS` | gateway, realtime, stats | HTTP fallback to stats |
| `FPS`, `MAX_SESSIONS` | realtime | 20, 200 |
| `FRAME_BUDGET_MS` | realtime | 40: physics time per frame; a scene too heavy for the chosen speed runs a little slower instead of stuttering, and the speed label shows the speed reached |
| `WORKERS` | simulation | 1 |
| `LOG_COLLECTOR_URL` | all | none (stdout only); `http://stats:8000` in Compose and Kubernetes |
| `LOG_LEVEL` | all | `info` |
| `MAX_LOGS` | stats | 5000 |
| `AGENT_MODE`, `BEDROCK_MODEL_ID`, `AWS_*` | agent | `offline` (free); `bedrock` to use Claude 3 Haiku on Bedrock |
