import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseTapOutput } from "../src/tap-parser.ts";

describe("parseTapOutput", () => {
  it("parses Windows CRLF TAP output with pass, fail, and skip", () => {
    const tap = [
      "TAP version 13",
      "# Subtest: timing jitter stays within 100ms budget",
      "not ok 1 - timing jitter stays within 100ms budget",
      "  ---",
      "  duration_ms: 14.25",
      "  error: |-",
      "    expected latency < 100ms, got 131ms",
      "  ...",
      "# Subtest: stable addition returns exact sum",
      "ok 2 - stable addition returns exact sum",
      "  ---",
      "  duration_ms: 0.42",
      "  ...",
      "ok 3 - skipped test # SKIP not applicable on windows",
      "1..3",
    ].join("\r\n");

    const results = parseTapOutput(tap, 1, 20);
    assert.equal(results.length, 3);
    assert.deepEqual(results[0], {
      testId: "timing jitter stays within 100ms budget",
      outcome: "fail",
      durationMs: 14.25,
      detail: "expected latency < 100ms, got 131ms",
    });
    assert.deepEqual(results[1], {
      testId: "stable addition returns exact sum",
      outcome: "pass",
      durationMs: 0.42,
      detail: null,
    });
    assert.deepEqual(results[2], {
      testId: "skipped test",
      outcome: "skip",
      durationMs: null,
      detail: "not applicable on windows",
    });
  });

  it("drops enclosing suite summary rows when leaf subtests exist", () => {
    const tap = [
      "TAP version 13",
      "# Subtest: suite",
      "    # Subtest: child A",
      "    ok 1 - child A",
      "    # Subtest: child B",
      "    not ok 2 - child B",
      "    1..2",
      "not ok 1 - suite",
      "1..1",
    ].join("\n");

    const results = parseTapOutput(tap, 1, 10);
    assert.deepEqual(
      results.map((r) => [r.testId, r.outcome]),
      [
        ["suite > child A", "pass"],
        ["suite > child B", "fail"],
      ],
    );
  });

  it("falls back to __suite__ when no TAP points are present", () => {
    const results = parseTapOutput("plain text output", 1, 123);
    assert.deepEqual(results, [
      {
        testId: "__suite__",
        outcome: "fail",
        durationMs: 123,
        detail: "exit code 1",
      },
    ]);
  });
});
