// Minimal Prometheus exporter for the Node services (no dependency needed).
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

module.exports = function createMetrics(service) {
  const series = new Map();
  return {
    observe(method, path, status, seconds) {
      const key = `${method}|${path}|${status}`;
      let s = series.get(key);
      if (!s) { s = { count: 0, sum: 0, buckets: BUCKETS.map(() => 0) }; series.set(key, s); }
      s.count++; s.sum += seconds;
      BUCKETS.forEach((b, i) => { if (seconds <= b) s.buckets[i]++; });
    },
    render(extra = "") {
      const out = ["# TYPE http_requests_total counter", "# TYPE http_request_duration_seconds histogram"];
      for (const [key, s] of series) {
        const [m, p, st] = key.split("|");
        const l = `service="${service}",method="${m}",path="${p}",status="${st}"`;
        out.push(`http_requests_total{${l}} ${s.count}`);
        BUCKETS.forEach((b, i) => out.push(`http_request_duration_seconds_bucket{${l},le="${b}"} ${s.buckets[i]}`));
        out.push(`http_request_duration_seconds_bucket{${l},le="+Inf"} ${s.count}`);
        out.push(`http_request_duration_seconds_sum{${l}} ${s.sum.toFixed(6)}`);
        out.push(`http_request_duration_seconds_count{${l}} ${s.count}`);
      }
      return out.join("\n") + "\n" + extra;
    },
  };
};
