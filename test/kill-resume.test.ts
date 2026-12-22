import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { HuntStore, openOmegaWorkflowStore } from "../src/store.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omega-flaky-kill-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function waitForExit(child: ReturnType<typeof spawn>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (c: Buffer) => out.push(c));
    child.stderr?.on("data", (c: Buffer) => err.push(c));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

async function waitForLogLines(
  logPath: string,
  predicate: (entries: Array<{ action?: string; data?: Record<string, unknown> }>) => boolean,
  timeoutMs = 45000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (existsSync(logPath)) {
      const content = readFileSync(logPath, "utf8");
      const entries = content
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0)
        .flatMap((line) => {
          try {
            return [JSON.parse(line) as { action?: string; data?: Record<string, unknown> }];
          } catch {
            return [];
          }
        });
      if (predicate(entries)) {
        return;
      }
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for log condition in ${logPath}`);
}

describe("Kill and restart resume proof", () => {
  it("hard-killed CLI resumes from exact next run number without repeating finished runs", async () => {
    const repo = makeTempDir();
    const stateDir = makeTempDir();
    const logPath = path.join(stateDir, "actions.log.jsonl");
    const dbPath = path.join(stateDir, "state.db");
    const cliPath = path.resolve("src", "cli.ts");

    // Fixture test takes ~250ms per run so we can reliably kill right after run #2 saves.
    writeFileSync(
      path.join(repo, "slow-flaky.test.ts"),
      `import assert from "node:assert/strict";
import { test } from "node:test";
test("slow flaky check", async () => {
  await new Promise((r) => setTimeout(r, 250));
  const run = Number(process.env.FLAKY_RUN ?? "1");
  assert.ok(run % 2 === 1, "fails on even runs");
});\n`,
    );

    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    delete cleanEnv.NODE_TEST_CONTEXT;

    // 1. Launch real CLI process.
    const proc1 = spawn(
      process.execPath,
      [
        cliPath,
        "--repo",
        repo,
        "--state-dir",
        stateDir,
        "--session",
        "kill-proof",
        "--runs-per-round",
        "6",
        "--min-hours",
        "0",
        "--min-rounds",
        "1",
        "--quiet",
      ],
      { env: cleanEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    const proc1Exit = waitForExit(proc1);

    // Wait until run #2 is durably completed and logged, and run #3 has started.
    await waitForLogLines(logPath, (entries) => {
      const completed2 = entries.some(
        (e) => e.action === "hunt.run.completed" && e.data?.runNumber === 2,
      );
      const started3 = entries.some(
        (e) => e.action === "hunt.run.started" && e.data?.runNumber === 3,
      );
      return completed2 && started3;
    });

    // Hard kill the process mid-run #3.
    proc1.kill("SIGKILL");
    await proc1Exit;

    // 2. Inspect disk state immediately after kill.
    const midStore = new HuntStore(dbPath);
    const midSession = midStore.getSession("kill-proof");
    assert.ok(midSession);
    assert.equal(midSession.status, "running");
    const midRound = midStore.getActiveRound("kill-proof");
    assert.ok(midRound);
    const savedSeed = midRound.seed;
    const savedOrder = [...midRound.testOrder];
    const completedBeforeKill = midStore.listExecutionRuns("kill-proof", "hunt", "round:1");
    assert.ok(completedBeforeKill.length >= 2 && completedBeforeKill.length < 6, `expected 2..5 completed before kill, got ${completedBeforeKill.length}`);
    const nextRunExpected = midStore.getNextRunNumber("kill-proof", "hunt", "round:1");
    assert.equal(nextRunExpected, completedBeforeKill.length + 1);
    midStore.close();

    // 3. Restart with --resume.
    const proc2 = spawn(
      process.execPath,
      [
        cliPath,
        "--state-dir",
        stateDir,
        "--resume",
        "--session",
        "kill-proof",
        "--quiet",
      ],
      { env: cleanEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    const res2 = await waitForExit(proc2);
    assert.equal(res2.code, 0, `resume failed: ${res2.stderr}`);
    assert.match(res2.stdout, /resumed\/skipped: [2-5]/);

    // 4. Verify SQLite has exactly runs 1..6, no gaps, no duplicates, same seed/order.
    const finalStore = new HuntStore(dbPath);
    const finalSession = finalStore.getSession("kill-proof");
    assert.ok(finalSession);
    assert.equal(finalSession.status, "completed");
    assert.ok(finalSession.omegaRunId);

    const finalRound = finalStore.getRound("kill-proof", 1)!;
    assert.equal(finalRound.status, "completed");
    assert.equal(finalRound.seed, savedSeed);
    assert.deepEqual(finalRound.testOrder, savedOrder);

    const runs = finalStore.listExecutionRuns("kill-proof", "hunt", "round:1");
    assert.deepEqual(runs.map((r) => r.runNumber), [1, 2, 3, 4, 5, 6]);

    const tests = finalStore.summarizeTests("kill-proof", "hunt");
    assert.equal(tests.length, 1);
    assert.equal(tests[0]?.isFlaky, true);
    assert.equal(tests[0]?.passed, 3);
    assert.equal(tests[0]?.failed, 3);
    assert.equal(tests[0]?.failureRate, 0.5);
    finalStore.close();

    // Verify Omega workflow run store holds the succeeded run.
    const omegaStore = await openOmegaWorkflowStore(stateDir);
    const omegaRecord = await omegaStore.get(finalSession.omegaRunId!);
    assert.ok(omegaRecord);
    assert.equal(omegaRecord.status, "succeeded");
    omegaStore.close();

    // 5. Third invocation with --resume executes 0 extra runs.
    const proc3 = spawn(
      process.execPath,
      [cliPath, "--state-dir", stateDir, "--resume", "--session", "kill-proof", "--quiet"],
      { env: cleanEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    const res3 = await waitForExit(proc3);
    assert.equal(res3.code, 0, `third resume failed: ${res3.stderr}`);
    assert.match(res3.stdout, /executed now: 0/);
  });
});
