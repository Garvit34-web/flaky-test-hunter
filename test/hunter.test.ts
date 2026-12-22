import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { runHunter, shuffleWithSeed } from "../src/hunter.ts";
import { ActionLogger } from "../src/logger.ts";
import { HuntStore } from "../src/store.ts";
import { runHuntWorkflow } from "../src/workflow.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omega-flaky-hunter-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("Hunter", () => {
  it("shuffles deterministically per seed and differs across seeds", () => {
    const items = ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts", "f.test.ts"];
    assert.deepEqual(shuffleWithSeed(items, 12345), shuffleWithSeed(items, 12345));
    assert.notDeepEqual(shuffleWithSeed(items, 12345), shuffleWithSeed(items, 67890));
  });

  it("runs multiple rounds with new seeds and shuffled order until minHours elapses", async () => {
    const repo = makeTempDir();
    const stateDir = makeTempDir();

    writeFileSync(
      path.join(repo, "alpha.test.ts"),
      `import { test } from "node:test";
import assert from "node:assert/strict";
test("alpha", () => { assert.equal(1, 1); });\n`,
    );
    writeFileSync(
      path.join(repo, "beta.test.ts"),
      `import { test } from "node:test";
import assert from "node:assert/strict";
test("beta", () => {
  const run = Number(process.env.FLAKY_RUN ?? "1");
  assert.ok(run !== 2, "flaky on run 2");
});\n`,
    );
    writeFileSync(
      path.join(repo, "gamma.test.ts"),
      `import { test } from "node:test";
import assert from "node:assert/strict";
test("gamma", () => { assert.ok(true); });\n`,
    );
    writeFileSync(
      path.join(repo, "delta.test.ts"),
      `import { test } from "node:test";
import assert from "node:assert/strict";
test("delta", () => { assert.ok(true); });\n`,
    );
    writeFileSync(
      path.join(repo, "epsilon.test.ts"),
      `import { test } from "node:test";
import assert from "node:assert/strict";
test("epsilon", () => { assert.ok(true); });\n`,
    );

    const store = new HuntStore(path.join(stateDir, "state.db"));
    const logger = new ActionLogger({ logFilePath: path.join(stateDir, "actions.log.jsonl") });

    try {
      // Simulated clock: each test run takes 1500ms, so minHours=0.001 (3600ms)
      // requires 2 rounds of 2 runs (4 * 1500 = 6000ms >= 3600ms).
      let fakeClock = Date.parse("2026-12-22T00:00:00.000Z");
      let clockCalls = 0;
      const now = () => {
        clockCalls += 1;
        fakeClock += clockCalls % 2 === 0 ? 1500 : 10;
        return fakeClock;
      };

      const seeds = [101, 67890, 303];
      const summary1 = await runHunter(
        {
          repoPath: repo,
          stateDir,
          sessionId: "multi-round",
          minHours: 0.001,
          minRounds: 1,
          maxRounds: 1,
          runsPerRound: 2,
          seedFactory: (r) => seeds[r - 1]!,
          now,
        },
        store,
        logger,
      );

      assert.equal(summary1.roundsCompleted, 1);
      assert.equal(summary1.status, "running"); // Still below minHours!
      assert.equal(summary1.flakyTests.length, 1);
      assert.equal(summary1.flakyTests[0]?.testId, "beta");

      // Resume without maxRounds cap — must keep round 1 progress and execute round 2 with new seed.
      const summary2 = await runHunter(
        {
          repoPath: repo,
          stateDir,
          sessionId: "multi-round",
          minHours: 0.001,
          minRounds: 1,
          runsPerRound: 2,
          seedFactory: (r) => seeds[r - 1]!,
          now,
        },
        store,
        logger,
      );

      assert.equal(summary2.status, "completed");
      assert.equal(summary2.roundsCompleted, 2);
      assert.equal(summary2.resumedRunsSkipped, 2);
      assert.equal(summary2.runsExecutedThisInvocation, 2);
      assert.equal(summary2.totalRunsRecorded, 4);

      const rounds = store.listRounds("multi-round");
      assert.equal(rounds.length, 2);
      assert.equal(rounds[0]?.seed, 101);
      assert.equal(rounds[1]?.seed, 67890);
      assert.notDeepEqual(rounds[0]?.testOrder, rounds[1]?.testOrder);
    } finally {
      store.close();
    }
  });

  it("runs inside an Omega Core workflow and skips work on second resume after success", async () => {
    const stateDir = makeTempDir();
    const demoRepo = path.resolve("demo-repo");
    const store = new HuntStore(path.join(stateDir, "state.db"));
    const logger = new ActionLogger({ logFilePath: path.join(stateDir, "actions.log.jsonl") });

    try {
      const first = await runHuntWorkflow(
        {
          repoPath: demoRepo,
          stateDir,
          sessionId: "omega-demo",
          minHours: 0,
          minRounds: 1,
          runsPerRound: 4,
        },
        store,
        logger,
      );

      assert.equal(first.omegaStatus, "succeeded");
      assert.equal(first.summary.status, "completed");
      assert.equal(first.summary.totalRunsRecorded, 4);
      assert.equal(first.summary.allTests.length, 4);
      assert.ok(
        first.summary.allTests.some((t) => t.testId === "stable addition returns exact sum" && !t.isFlaky),
      );

      const second = await runHuntWorkflow(
        {
          repoPath: demoRepo,
          stateDir,
          sessionId: "omega-demo",
          minHours: 0,
          minRounds: 1,
          runsPerRound: 4,
        },
        store,
        logger,
      );

      assert.equal(second.omegaStatus, "succeeded");
      assert.equal(second.omegaRunId, first.omegaRunId);
      assert.equal(second.summary.totalRunsRecorded, 4);
      assert.equal(second.summary.runsExecutedThisInvocation, 0);
    } finally {
      store.close();
    }
  });
});
