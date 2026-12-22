import assert from "node:assert/strict";
import { test } from "node:test";

// Flaky test #3: simulates an off-by-one retry budget / transient token check (~30% failure rate).
test("retry helper succeeds within attempt budget", () => {
  const neededAttempts = 1 + Math.floor(Math.random() * 4);
  const maxAttempts = 2;
  assert.ok(
    neededAttempts <= maxAttempts,
    `needed ${neededAttempts} attempts, budget was ${maxAttempts} (round=${process.env.FLAKY_ROUND ?? "none"})`,
  );
});
