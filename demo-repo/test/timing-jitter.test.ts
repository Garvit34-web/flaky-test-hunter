import assert from "node:assert/strict";
import { test } from "node:test";

// Flaky test #1: simulates a timing jitter threshold breach (~35% failure rate).
test("timing jitter stays within 100ms budget", async () => {
  await new Promise((resolve) => setTimeout(resolve, 10));
  const simulatedLatencyMs = Math.floor(Math.random() * 140);
  assert.ok(
    simulatedLatencyMs < 100,
    `expected latency < 100ms, got ${simulatedLatencyMs}ms (seed=${process.env.FLAKY_SEED ?? "none"})`,
  );
});
