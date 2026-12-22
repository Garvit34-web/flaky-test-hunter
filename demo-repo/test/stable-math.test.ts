import assert from "node:assert/strict";
import { test } from "node:test";

// Stable control test: must always pass (0% failure rate).
test("stable addition returns exact sum", () => {
  assert.equal(2 + 2, 4);
});
