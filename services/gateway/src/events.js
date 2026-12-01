// Event publisher: Kafka in Docker/Kubernetes, plain HTTP to the stats service when
// KAFKA_BROKERS isn't set (handy for running a service on its own while developing).
const http = require("http");
const log = require("./logger");

const BROKERS = (process.env.KAFKA_BROKERS || "").split(",").filter(Boolean);
const STATS_URL = process.env.STATS_URL || "";
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN || "";

let producer = null;
let ready = null;

function connectKafka(clientId) {
  const { Kafka, logLevel } = require("kafkajs"); // only loaded when Kafka is used
  const kafka = new Kafka({ clientId, brokers: BROKERS, logLevel: logLevel.WARN,
    retry: { retries: 10, initialRetryTime: 500 } });
  producer = kafka.producer({ allowAutoTopicCreation: true });
  ready = producer.connect().then(() => log.info("connected to Kafka", { brokers: BROKERS }))
    .catch((e) => { log.error(`Kafka connect failed: ${e.message}`); ready = null; });
}

function postToStats(topic, event) {
  if (!STATS_URL) return;
  const body = JSON.stringify({ topic, event });
  const req = http.request(`${STATS_URL}/ingest`, { method: "POST", headers: {
    "content-type": "application/json", "content-length": Buffer.byteLength(body),
    "x-internal-token": INTERNAL_TOKEN } });
  req.on("error", () => {}); // stats being down must never break the app
  req.end(body);
}

module.exports = {
  init(clientId) { if (BROKERS.length) connectKafka(clientId); },
  mode() { return BROKERS.length ? "kafka" : (STATS_URL ? "http" : "off"); },
  publish(topic, event) {
    if (producer && ready) {
      ready.then(() => producer.send({ topic, messages: [{ value: JSON.stringify(event) }] }))
        .catch((e) => log.warn(`Kafka publish failed: ${e.message}`, { topic }));
    } else {
      postToStats(topic, event);
    }
  },
};
