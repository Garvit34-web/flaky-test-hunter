import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ActionLogger } from "../src/logger.ts";
import { HuntStore } from "../src/store.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omega-flaky-store-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ActionLogger", () => {
  it("appends timestamped JSONL entries immediately", () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "logs", "actions.log.jsonl");
    const fixedTime = new Date("2026-12-22T01:02:03.456Z");
    const logger = new ActionLogger({ logFilePath: logPath, now: () => fixedTime });

    logger.info("hunt.run.started", { roundNumber: 1, runNumber: 2 });
    logger.warn("hunt.run.aborted", { reason: "SIGINT" });

    const lines = readFileSync(logPath, "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
    const first = JSON.parse(lines[0]!) as Record<string, unknown>;
    const second = JSON.parse(lines[1]!) as Record<string, unknown>;
    assert.equal(first.ts, "2026-12-22T01:02:03.456Z");
    assert.equal(first.level, "info");
    assert.equal(first.action, "hunt.run.started");
    assert.deepEqual(first.data, { roundNumber: 1, runNumber: 2 });
    assert.equal(second.level, "warn");
  });
});

describe("HuntStore", () => {
  it("persists sessions, rounds, and every hunt/judge run across reopen", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "state.db");

    const store1 = new HuntStore(dbPath);
    store1.createSession({
      sessionId: "sess-1",
      repoPath: dir,
      testCommand: null,
      minHours: 6,
      minRounds: 1,
      runsPerRound: 4,
    });
    store1.startRound({
      sessionId: "sess-1",
      roundNumber: 1,
      seed: 42,
      testOrder: ["a.test.ts", "b.test.ts"],
      plannedRuns: 4,
    });

    store1.recordExecutionRun({
      sessionId: "sess-1",
      phase: "hunt",
      scopeKey: "round:1",
      runNumber: 1,
      roundNumber: 1,
      seed: 42,
      testOrder: ["a.test.ts", "b.test.ts"],
      exitCode: 1,
      passed: false,
      durationMs: 250,
      startedAt: "2026-12-22T00:00:00.000Z",
      endedAt: "2026-12-22T00:00:00.250Z",
      stdoutSummary: "not ok 1",
      stderrSummary: "",
      results: [
        { testId: "flaky-a", outcome: "fail", durationMs: 100, detail: "boom" },
        { testId: "stable-b", outcome: "pass", durationMs: 50, detail: null },
      ],
    });
    store1.recordExecutionRun({
      sessionId: "sess-1",
      phase: "hunt",
      scopeKey: "round:1",
      runNumber: 2,
      roundNumber: 1,
      seed: 42,
      testOrder: ["a.test.ts", "b.test.ts"],
      exitCode: 0,
      passed: true,
      durationMs: 200,
      startedAt: "2026-12-22T00:00:00.300Z",
      endedAt: "2026-12-22T00:00:00.500Z",
      stdoutSummary: "ok 1",
      stderrSummary: "",
      results: [
        { testId: "flaky-a", outcome: "pass", durationMs: 90, detail: null },
        { testId: "stable-b", outcome: "pass", durationMs: 40, detail: null },
      ],
    });

    // Also verify judge phase reuses the same durable table cleanly.
    store1.recordExecutionRun({
      sessionId: "sess-1",
      phase: "judge",
      scopeKey: "flaky-a:attempt:1",
      runNumber: 1,
      roundNumber: null,
      seed: 99,
      testOrder: ["a.test.ts"],
      exitCode: 0,
      passed: true,
      durationMs: 100,
      startedAt: "2026-12-22T00:00:01.000Z",
      endedAt: "2026-12-22T00:00:01.100Z",
      stdoutSummary: "ok",
      stderrSummary: "",
      results: [{ testId: "flaky-a", outcome: "pass", durationMs: 80, detail: null }],
    });
    store1.close();

    // Reopen as if a killed process restarted.
    const store2 = new HuntStore(dbPath);
    const session = store2.getSession("sess-1");
    assert.ok(session);
    assert.equal(session.elapsedMs, 450); // Judge duration does not inflate hunt time.
    assert.equal(session.globalRunCount, 3);
    assert.equal(store2.getNextRunNumber("sess-1", "hunt", "round:1"), 3);
    assert.equal(store2.getNextRunNumber("sess-1", "judge", "flaky-a:attempt:1"), 2);

    const active = store2.getActiveRound("sess-1");
    assert.ok(active);
    assert.equal(active.seed, 42);
    assert.deepEqual(active.testOrder, ["a.test.ts", "b.test.ts"]);

    const summary = store2.summarizeTests("sess-1", "hunt");
    assert.equal(summary.length, 2);
    const flaky = summary.find((s) => s.testId === "flaky-a")!;
    assert.equal(flaky.isFlaky, true);
    assert.equal(flaky.passed, 1);
    assert.equal(flaky.failed, 1);
    assert.equal(flaky.failureRate, 0.5);

    const stable = summary.find((s) => s.testId === "stable-b")!;
    assert.equal(stable.isFlaky, false);
    assert.equal(stable.failureRate, 0);
    store2.close();
  });
});
