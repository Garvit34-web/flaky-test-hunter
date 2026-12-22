import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { ActionLogger } from "./logger.ts";
import type { HuntStore } from "./store.ts";
import { parseTapOutput } from "./tap-parser.ts";
import type {
  HuntRoundRecord,
  HunterConfig,
  HunterSummary,
  HuntSessionRecord,
} from "./types.ts";

const IGNORED_DIRS = new Set(["node_modules", "dist", ".git", ".omega-flaky", ".agents", ".tirion"]);
const TEST_FILE_RE = /\.test\.(?:ts|mts|js|mjs|cjs)$/;
const MAX_SUMMARY_CHARS = 2000;

export function roundScopeKey(roundNumber: number): string {
  return `round:${roundNumber}`;
}

export function defaultSeed(): number {
  return randomInt(1, 0x7fffffff);
}

/** Deterministic PRNG (Mulberry32) keyed by round seed for reproducible shuffles. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffleWithSeed<T>(items: readonly T[], seed: number): T[] {
  const copy = [...items];
  const rand = mulberry32(seed);
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

/**
 * Recursively discover Node test files relative to `repoPath`, returning sorted
 * POSIX-normalized relative paths (converted back via `path.join` when spawning).
 */
export function discoverTestFiles(repoPath: string): string[] {
  const resolvedRoot = path.resolve(repoPath);
  const found: string[] = [];

  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        walk(path.join(dir, entry.name));
      } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
        const rel = path.relative(resolvedRoot, path.join(dir, entry.name));
        found.push(rel.split(path.sep).join("/"));
      }
    }
  };

  walk(resolvedRoot);
  found.sort((a, b) => a.localeCompare(b));
  return found;
}

export interface CommandRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly startedAt: string;
  readonly endedAt: string;
}

function summarizeTail(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_SUMMARY_CHARS) {
    return trimmed;
  }
  return trimmed.slice(-MAX_SUMMARY_CHARS);
}

/**
 * Execute one test command run cleanly on both Windows and POSIX.
 * When `testCommand` is omitted, spawns `process.execPath --test --test-reporter=tap <files>`
 * directly with `shell: false` (safe for Windows paths with spaces).
 */
export function executeTestRun(options: {
  readonly repoPath: string;
  readonly testCommand: string | null;
  readonly testOrder: readonly string[];
  readonly seed: number;
  readonly roundNumber: number;
  readonly runNumber: number;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}): Promise<CommandRunResult> {
  const now = options.now ?? (() => Date.now());
  const startMs = now();
  const startedAt = new Date(startMs).toISOString();

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FLAKY_SEED: String(options.seed),
    FLAKY_ROUND: String(options.roundNumber),
    FLAKY_RUN: String(options.runNumber),
    FLAKY_TEST_ORDER: options.testOrder.join(","),
    NO_COLOR: "1",
  };
  // Strip parent test runner context so nested `node --test` emits TAP cleanly.
  delete env.NODE_TEST_CONTEXT;

  return new Promise<CommandRunResult>((resolve, reject) => {
    let command: string;
    let args: string[];

    if (options.testCommand !== null && options.testCommand.trim().length > 0) {
      if (process.platform === "win32") {
        command = process.env.ComSpec || "cmd.exe";
        args = ["/d", "/s", "/c", options.testCommand];
      } else {
        command = "/bin/sh";
        args = ["-c", options.testCommand];
      }
    } else {
      command = process.execPath;
      const nativePaths = options.testOrder.map((p) => path.join(...p.split("/")));
      args = ["--test", "--test-reporter=tap", ...nativePaths];
    }

    const child = spawn(command, args, {
      cwd: options.repoPath,
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    const onAbort = () => {
      child.kill();
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.on("error", (err) => {
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
      reject(err);
    });

    child.on("close", (code, sig) => {
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
      const endMs = now();
      const durationMs = Math.max(0, endMs - startMs);
      const exitCode = code ?? (sig ? 128 : 1);
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        durationMs,
        startedAt,
        endedAt: new Date(endMs).toISOString(),
      });
    });
  });
}

function buildSummary(
  store: HuntStore,
  session: HuntSessionRecord,
  resumedRunsSkipped: number,
  runsExecutedThisInvocation: number,
): HunterSummary {
  const rounds = store.listRounds(session.sessionId);
  const roundsCompleted = rounds.filter((r) => r.status === "completed").length;
  const totalRunsRecorded = store.getCompletedRunCount(session.sessionId, "hunt");
  const allTests = store.summarizeTests(session.sessionId, "hunt");
  const flakyTests = allTests.filter((t) => t.isFlaky);
  const minHoursMs = Math.round(session.minHours * 3_600_000);

  return {
    sessionId: session.sessionId,
    repoPath: session.repoPath,
    status: session.status,
    roundsCompleted,
    totalRunsRecorded,
    resumedRunsSkipped,
    runsExecutedThisInvocation,
    elapsedMs: session.elapsedMs,
    minHoursMs,
    flakyTests,
    allTests,
  };
}

export function createSessionId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  return `hunt-${stamp}-${randomInt(1000, 9999)}`;
}

/**
 * Run (or resume) the Hunter step:
 * - Saves every single test run atomically to disk in `HuntStore`.
 * - On restart, continues the interrupted round with its exact saved seed/order
 *   from `nextRunNumber = max(run_number) + 1` (never repeating finished runs).
 * - Keeps starting new rounds with fresh random seeds and shuffled test order
 *   until `minHours` of real hunting time AND `minRounds` have completed
 *   (or optional `maxRounds` / abort signal pauses the session).
 */
export async function runHunter(
  config: HunterConfig,
  store: HuntStore,
  logger: ActionLogger,
): Promise<HunterSummary> {
  const resolvedRepo = path.resolve(config.repoPath);
  if (!statSync(resolvedRepo).isDirectory()) {
    throw new Error(`Target repo path is not a directory: ${resolvedRepo}`);
  }

  const now = config.now ?? (() => Date.now());
  const seedFactory = config.seedFactory ?? (() => defaultSeed());
  const sessionId = config.sessionId ?? createSessionId(new Date(now()));

  let session = store.getSession(sessionId);
  if (!session) {
    session = store.createSession({
      sessionId,
      repoPath: resolvedRepo,
      testCommand: config.testCommand ?? null,
      minHours: config.minHours,
      minRounds: config.minRounds,
      runsPerRound: config.runsPerRound,
      startedAt: new Date(now()).toISOString(),
    });
    logger.info("hunt.session.started", {
      sessionId,
      repoPath: resolvedRepo,
      minHours: config.minHours,
      minRounds: config.minRounds,
      runsPerRound: config.runsPerRound,
      testCommand: config.testCommand ?? "node --test --test-reporter=tap",
    });
  } else {
    logger.info("hunt.session.resumed", {
      sessionId,
      status: session.status,
      elapsedMs: session.elapsedMs,
      globalRunCount: session.globalRunCount,
      currentRound: session.currentRound,
    });
  }

  const resumedRunsSkipped = store.getCompletedRunCount(sessionId, "hunt");
  let runsExecutedThisInvocation = 0;

  const discoveredFiles =
    session.testCommand === null ? discoverTestFiles(resolvedRepo) : [];
  if (session.testCommand === null && discoveredFiles.length === 0) {
    throw new Error(`No test files (*.test.{ts,mts,js,mjs,cjs}) found in ${resolvedRepo}`);
  }

  const minHoursMs = Math.round(session.minHours * 3_600_000);

  while (true) {
    session = store.getSession(sessionId)!;
    const existingRounds = store.listRounds(sessionId);
    const completedRounds = existingRounds.filter((r) => r.status === "completed").length;

    const timeSatisfied = session.elapsedMs >= minHoursMs;
    const roundsSatisfied = completedRounds >= session.minRounds;
    const maxRoundsHit = config.maxRounds !== undefined && completedRounds >= config.maxRounds;

    const activeRound: HuntRoundRecord | undefined = existingRounds.find(
      (r) => r.status === "running",
    );

    if (!activeRound && timeSatisfied && roundsSatisfied) {
      if (session.status !== "completed") {
        store.completeSession(sessionId, new Date(now()).toISOString());
        session = store.getSession(sessionId)!;
        logger.info("hunt.session.completed", {
          sessionId,
          roundsCompleted: completedRounds,
          totalRunsRecorded: store.getCompletedRunCount(sessionId, "hunt"),
          elapsedMs: session.elapsedMs,
          minHoursMs,
        });
      }
      break;
    }

    if (!activeRound && maxRoundsHit) {
      logger.info("hunt.session.paused", {
        reason: "max_rounds_reached",
        sessionId,
        roundsCompleted: completedRounds,
        maxRounds: config.maxRounds,
        elapsedMs: session.elapsedMs,
        minHoursMs,
      });
      break;
    }

    if (config.signal?.aborted) {
      logger.warn("hunt.session.aborted", {
        sessionId,
        roundsCompleted: completedRounds,
        elapsedMs: session.elapsedMs,
      });
      break;
    }

    let round: HuntRoundRecord;
    if (activeRound) {
      round = activeRound;
      const nextRunNumber = store.getNextRunNumber(
        sessionId,
        "hunt",
        roundScopeKey(round.roundNumber),
      );
      logger.info("hunt.round.resumed", {
        sessionId,
        roundNumber: round.roundNumber,
        seed: round.seed,
        testOrder: round.testOrder,
        nextRunNumber,
        plannedRuns: round.plannedRuns,
      });
    } else {
      const roundNumber = completedRounds + 1;
      const seed = seedFactory(roundNumber);
      const testOrder =
        session.testCommand === null ? shuffleWithSeed(discoveredFiles, seed) : ["__suite__"];
      round = store.startRound({
        sessionId,
        roundNumber,
        seed,
        testOrder,
        plannedRuns: session.runsPerRound,
        startedAt: new Date(now()).toISOString(),
      });
      logger.info("hunt.round.started", {
        sessionId,
        roundNumber,
        seed,
        testOrder,
        plannedRuns: round.plannedRuns,
      });
    }

    const scopeKey = roundScopeKey(round.roundNumber);
    const startRunNumber = store.getNextRunNumber(sessionId, "hunt", scopeKey);
    let abortedMidRound = false;

    for (let runNumber = startRunNumber; runNumber <= round.plannedRuns; runNumber += 1) {
      if (config.signal?.aborted) {
        abortedMidRound = true;
        logger.warn("hunt.round.aborted", {
          sessionId,
          roundNumber: round.roundNumber,
          stoppedBeforeRun: runNumber,
        });
        break;
      }

      logger.info("hunt.run.started", {
        sessionId,
        roundNumber: round.roundNumber,
        runNumber,
        plannedRuns: round.plannedRuns,
        seed: round.seed,
      });

      const execResult = await executeTestRun({
        repoPath: resolvedRepo,
        testCommand: session.testCommand,
        testOrder: round.testOrder,
        seed: round.seed,
        roundNumber: round.roundNumber,
        runNumber,
        ...(config.signal ? { signal: config.signal } : {}),
        now,
      });

      // If aborted while the child was running, do not record a partial/killed run.
      if (config.signal?.aborted) {
        abortedMidRound = true;
        logger.warn("hunt.run.aborted", {
          sessionId,
          roundNumber: round.roundNumber,
          runNumber,
        });
        break;
      }

      const combinedOutput =
        execResult.stdout.length > 0 ? execResult.stdout : execResult.stderr;
      const results = parseTapOutput(
        combinedOutput,
        execResult.exitCode,
        execResult.durationMs,
      );

      const saved = store.recordExecutionRun({
        sessionId,
        phase: "hunt",
        scopeKey,
        runNumber,
        roundNumber: round.roundNumber,
        seed: round.seed,
        testOrder: round.testOrder,
        exitCode: execResult.exitCode,
        passed: execResult.exitCode === 0,
        durationMs: execResult.durationMs,
        startedAt: execResult.startedAt,
        endedAt: execResult.endedAt,
        stdoutSummary: summarizeTail(execResult.stdout),
        stderrSummary: summarizeTail(execResult.stderr),
        results,
      });

      runsExecutedThisInvocation += 1;
      const failedCount = results.filter((r) => r.outcome === "fail").length;
      logger.info("hunt.run.completed", {
        sessionId,
        roundNumber: round.roundNumber,
        runNumber,
        globalRunNumber: saved.globalRunNumber,
        seed: round.seed,
        exitCode: saved.exitCode,
        durationMs: saved.durationMs,
        testsObserved: results.length,
        failedCount,
      });
    }

    if (abortedMidRound) {
      break;
    }

    store.completeRound(sessionId, round.roundNumber, new Date(now()).toISOString());
    const afterRound = store.getSession(sessionId)!;
    logger.info("hunt.round.completed", {
      sessionId,
      roundNumber: round.roundNumber,
      seed: round.seed,
      elapsedMs: afterRound.elapsedMs,
      minHoursMs,
    });
  }

  const finalSession = store.getSession(sessionId)!;
  return buildSummary(store, finalSession, resumedRunsSkipped, runsExecutedThisInvocation);
}

export function getHunterSummary(store: HuntStore, sessionId: string): HunterSummary {
  const session = store.getSession(sessionId);
  if (!session) {
    throw new Error(`Session not found: ${sessionId}`);
  }
  return buildSummary(store, session, 0, 0);
}
