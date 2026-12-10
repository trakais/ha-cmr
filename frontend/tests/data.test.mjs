import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSync } from "esbuild";

const bundle = buildSync({ entryPoints: ["src/data.ts"], bundle: true, write: false, format: "esm" });
const { RuleDevices, JobDevices } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`);
const settle = () => new Promise((resolve) => setImmediate(resolve));

function controller() {
  const calls = [];
  const connection = { sendMessagePromise: () => new Promise((resolve, reject) => calls.push({ resolve, reject })) };
  return { connection, calls };
}

test("a late rule reply cannot overwrite the newest list or evict another card's cached result", async (t) => {
  const hass = controller();
  let time = 0;
  t.mock.method(Date, "now", () => time);
  const card = new RuleDevices(() => {});
  assert.equal(card.get(hass, "entry", "rule"), "loading");
  time += 31_000;
  card.invalidate();
  card.get(hass, "entry", "rule");
  hass.calls[1].resolve({ devices: ["new"] });
  await settle();
  hass.calls[0].reject(new Error("old request timed out"));
  await settle();
  assert.deepEqual(card.get(hass, "entry", "rule"), ["new"]);
  const other = new RuleDevices(() => {});
  other.get(hass, "entry", "rule");
  await settle();
  assert.deepEqual(other.get(hass, "entry", "rule"), ["new"]);
  assert.equal(hass.calls.length, 2);
});

test("a late job reply cannot replace the completed job's device list", async () => {
  const hass = controller();
  const card = new JobDevices(() => {});
  const job = { id: "job", state: "processing" };
  card.get(hass, "entry", job);
  job.state = "done";
  card.get(hass, "entry", job);
  hass.calls[1].resolve({ devices: [{ state: "done" }] });
  await settle();
  hass.calls[0].resolve({ devices: [{ state: "rebooting" }] });
  await settle();
  assert.deepEqual(card.get(hass, "entry", job), [{ state: "done" }]);
});
