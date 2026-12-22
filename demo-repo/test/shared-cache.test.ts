import assert from "node:assert/strict";
import { test } from "node:test";

// Flaky test #2: simulates a race writing to a shared cache key (~40% failure rate).
test("shared cache returns latest value after concurrent write", async () => {
  const cache = new Map<string, string>();
  const writeA = new Promise<void>((resolve) =>
    setTimeout(() => {
      cache.set("k", "stale");
      resolve();
    }, Math.floor(Math.random() * 15)),
  );
  const writeB = new Promise<void>((resolve) =>
    setTimeout(() => {
      cache.set("k", "fresh");
      resolve();
    }, Math.floor(Math.random() * 15)),
  );
  await Promise.all([writeA, writeB]);
  assert.equal(cache.get("k"), "fresh", "cache returned stale value due to race");
});
