"""Load test for Solar Sandbox: ramps up concurrent users and records response latency.

Only needs the Python standard library (matplotlib is optional, for the chart).

  python loadtest/loadtest.py --url http://localhost:8080
  python loadtest/loadtest.py --url http://<aws-load-balancer> --levels 1,10,25,50,100 --duration 30

Each simulated user logs in once, then keeps calling POST /api/simulate/step
(advance the full solar system N steps) as fast as it can. For every concurrency
level the script reports throughput, p50/p95/p99 latency, errors, and how many
different simulation pods answered (shows Kubernetes load balancing at work).
Results go to loadtest/results/<timestamp>/.
"""
from __future__ import annotations

import argparse
import csv
import http.client
import json
import os
import statistics
import threading
import time
from urllib.parse import urlparse


def request(conn, method, path, body=None, token=None):
    headers = {"content-type": "application/json"}
    if token:
        headers["authorization"] = f"Bearer {token}"
    conn.request(method, path, body=json.dumps(body) if body is not None else None, headers=headers)
    res = conn.getresponse()
    data = res.read()
    return res.status, (json.loads(data) if data else None)


def new_conn(url):
    u = urlparse(url)
    cls = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
    return cls(u.hostname, u.port or (443 if u.scheme == "https" else 80), timeout=60)


def get_tokens(url, count, prefix):
    conn, tokens = new_conn(url), []
    for i in range(count):
        cred = {"username": f"{prefix}{i}", "password": "loadtest123"}
        status, data = request(conn, "POST", "/api/auth/register", cred)
        if status == 409:
            status, data = request(conn, "POST", "/api/auth/login", cred)
        if status not in (200, 201):
            raise SystemExit(f"could not log in load-test user: {status} {data}")
        tokens.append(data["token"])
    return tokens


def pct(sorted_vals, p):
    if not sorted_vals:
        return float("nan")
    return sorted_vals[min(len(sorted_vals) - 1, int(p / 100 * len(sorted_vals)))]


def run_level(url, tokens, bodies, users, duration, steps, writer, lock):
    stop_at = time.perf_counter() + duration
    results = []  # (latency_ms, status, pod)

    def worker(i):
        conn, token = new_conn(url), tokens[i % len(tokens)]
        payload = {"bodies": bodies, "dt": 1.0, "steps": steps}
        while time.perf_counter() < stop_at:
            t0 = time.perf_counter()
            try:
                status, data = request(conn, "POST", "/api/simulate/step", payload, token)
                pod = (data or {}).get("pod", "")
            except Exception:  # noqa: BLE001  - count as an error and reconnect
                status, pod = 0, ""
                conn = new_conn(url)
            ms = (time.perf_counter() - t0) * 1000
            with lock:
                results.append((ms, status, pod))
                writer.writerow([users, round(time.time(), 3), round(ms, 3), status, pod])

    threads = [threading.Thread(target=worker, args=(i,), daemon=True) for i in range(users)]
    start = time.perf_counter()
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    elapsed = time.perf_counter() - start
    ok = sorted(ms for ms, s, _ in results if s == 200)
    return {
        "users": users, "requests": len(results), "errors": sum(1 for _, s, _ in results if s != 200),
        "throughput_rps": round(len(ok) / elapsed, 2),
        "avg_ms": round(statistics.mean(ok), 2) if ok else None,
        "p50_ms": round(pct(ok, 50), 2), "p95_ms": round(pct(ok, 95), 2), "p99_ms": round(pct(ok, 99), 2),
        "max_ms": round(ok[-1], 2) if ok else None,
        "pods": len({p for _, s, p in results if s == 200 and p}),
    }


def chart(summary, out_dir):
    try:
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
    except ImportError:
        print("(matplotlib not installed: skipping chart)")
        return
    users = [r["users"] for r in summary]
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(11, 4))
    for key, label in (("p50_ms", "p50"), ("p95_ms", "p95"), ("p99_ms", "p99")):
        ax1.plot(users, [r[key] for r in summary], marker="o", label=label)
    ax1.set(xlabel="Concurrent users", ylabel="Latency (ms)", title="Response latency under load")
    ax1.legend(); ax1.grid(alpha=.3)
    ax2.plot(users, [r["throughput_rps"] for r in summary], marker="o", color="tab:green")
    ax2.set(xlabel="Concurrent users", ylabel="Requests / second", title="Throughput")
    ax2.grid(alpha=.3)
    fig.tight_layout()
    path = os.path.join(out_dir, "latency.png")
    fig.savefig(path, dpi=150)
    print(f"chart saved to {path}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--url", default="http://localhost:8080")
    ap.add_argument("--levels", default="1,5,10,25,50", help="comma-separated concurrent user counts")
    ap.add_argument("--duration", type=float, default=20, help="seconds per level")
    ap.add_argument("--steps", type=int, default=100, help="physics steps per request (more = heavier)")
    ap.add_argument("--user-prefix", default="loadtester")
    args = ap.parse_args()

    levels = [int(x) for x in args.levels.split(",")]
    url = args.url.rstrip("/")
    print(f"Logging in {max(levels)} load-test users at {url} ...")
    tokens = get_tokens(url, max(levels), args.user_prefix)
    _, preset = request(new_conn(url), "GET", "/api/presets/solar-system", token=tokens[0])
    bodies = preset["bodies"]

    out_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "results", time.strftime("%Y%m%d-%H%M%S"))
    os.makedirs(out_dir, exist_ok=True)
    lock, summary = threading.Lock(), []
    with open(os.path.join(out_dir, "requests.csv"), "w", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(["users", "timestamp", "latency_ms", "status", "pod"])
        for users in levels:
            print(f"  {users:>4} users for {args.duration:.0f}s ...", end="", flush=True)
            r = run_level(url, tokens, bodies, users, args.duration, args.steps, writer, lock)
            summary.append(r)
            print(f" {r['throughput_rps']} req/s, p95 {r['p95_ms']} ms, errors {r['errors']}, pods {r['pods']}")

    with open(os.path.join(out_dir, "summary.csv"), "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(summary[0].keys()))
        w.writeheader(); w.writerows(summary)
    print(f"\n{'users':>6} {'req/s':>8} {'avg':>8} {'p50':>8} {'p95':>8} {'p99':>8} {'max':>8} {'errors':>7} {'pods':>5}")
    for r in summary:
        print(f"{r['users']:>6} {r['throughput_rps']:>8} {r['avg_ms']:>8} {r['p50_ms']:>8} {r['p95_ms']:>8} "
              f"{r['p99_ms']:>8} {r['max_ms']:>8} {r['errors']:>7} {r['pods']:>5}")
    print(f"\nresults in {out_dir}")
    chart(summary, out_dir)


if __name__ == "__main__":
    main()
