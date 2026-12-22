import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { getHunterSummary } from "./hunter.ts";
import { ActionLogger } from "./logger.ts";
import { HuntStore } from "./store.ts";
import { runHuntWorkflow } from "./workflow.ts";

interface CliOptions {
  readonly repoPath: string;
  readonly stateDir: string;
  readonly sessionId?: string;
  readonly resume: boolean;
  readonly statusOnly: boolean;
  readonly minHours: number;
  readonly minRounds: number;
  readonly maxRounds?: number;
  readonly runsPerRound: number;
  readonly testCommand?: string;
  readonly quiet: boolean;
}

function parsePositiveNumber(raw: string, flag: string, allowZero = false): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || (allowZero ? n < 0 : n <= 0)) {
    throw new Error(`Invalid ${flag} value: ${raw}`);
  }
  return n;
}

function parsePositiveInt(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid ${flag} value: ${raw}`);
  }
  return n;
}

function printUsage(): void {
  process.stdout.write(`Usage: node src/cli.ts [options]

Options:
  --repo <path>            Target repository path (default: ./demo-repo if present, else .)
  --state-dir <path>       Durable state & log directory (default: ./.omega-flaky)
  --session <id>           Explicit session id (create or resume)
  --resume                 Resume latest unfinished session (or --session <id>)
  --status                 Print saved progress and flaky test stats without running tests
  --min-hours <n>          Keep running new shuffled/seeded rounds until <n> hours elapsed (default: 6)
  --min-rounds <n>         Minimum completed hunt rounds (default: 1)
  --max-rounds <n>         Optional cap on total completed rounds (leaves session resumable if time < min-hours)
  --runs-per-round <n>     Number of test runs per hunt round (default: 5)
  --test-cmd <cmd>         Custom test command (default: node --test --test-reporter=tap <shuffled-files>)
  --quiet                  Write logs only to actions.log.jsonl
  -h, --help               Show this help
`);
}

function parseCliArgs(argv: readonly string[]): CliOptions | null {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      repo: { type: "string" },
      "state-dir": { type: "string" },
      session: { type: "string" },
      resume: { type: "boolean", default: false },
      status: { type: "boolean", default: false },
      "min-hours": { type: "string" },
      "min-rounds": { type: "string" },
      "max-rounds": { type: "string" },
      "runs-per-round": { type: "string" },
      "test-cmd": { type: "string" },
      quiet: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });

  if (values.help) {
    printUsage();
    return null;
  }

  const defaultRepo = existsSync(path.resolve("demo-repo")) ? "demo-repo" : ".";
  const repoPath = path.resolve(values.repo ?? defaultRepo);
  const stateDir = path.resolve(values["state-dir"] ?? ".omega-flaky");

  return {
    repoPath,
    stateDir,
    ...(values.session !== undefined ? { sessionId: values.session } : {}),
    resume: values.resume,
    statusOnly: values.status,
    minHours:
      values["min-hours"] !== undefined
        ? parsePositiveNumber(values["min-hours"], "--min-hours", true)
        : 6,
    minRounds:
      values["min-rounds"] !== undefined
        ? parsePositiveInt(values["min-rounds"], "--min-rounds")
        : 1,
    ...(values["max-rounds"] !== undefined
      ? { maxRounds: parsePositiveInt(values["max-rounds"], "--max-rounds") }
      : {}),
    runsPerRound:
      values["runs-per-round"] !== undefined
        ? parsePositiveInt(values["runs-per-round"], "--runs-per-round")
        : 5,
    ...(values["test-cmd"] !== undefined ? { testCommand: values["test-cmd"] } : {}),
    quiet: values.quiet,
  };
}

function formatSummary(summary: ReturnType<typeof getHunterSummary>): string {
  const lines = [
    `Session: ${summary.sessionId} (${summary.status})`,
    `Repo: ${summary.repoPath}`,
    `Rounds completed: ${summary.roundsCompleted}`,
    `Runs recorded: ${summary.totalRunsRecorded} (resumed/skipped: ${summary.resumedRunsSkipped}, executed now: ${summary.runsExecutedThisInvocation})`,
    `Elapsed hunt time: ${(summary.elapsedMs / 1000).toFixed(2)}s / ${(summary.minHoursMs / 1000).toFixed(2)}s`,
    `Flaky tests detected: ${summary.flakyTests.length} / ${summary.allTests.length}`,
  ];
  for (const t of summary.allTests) {
    const pct = (t.failureRate * 100).toFixed(1);
    const tag = t.isFlaky ? "FLAKY" : t.failed > 0 ? "ALWAYS_FAIL" : "STABLE";
    lines.push(`  [${tag}] ${t.testId}: ${t.failed} fail / ${t.passed} pass / ${t.skipped} skip (${pct}%)`);
  }
  return `${lines.join("\n")}\n`;
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
  if (!options) {
    return;
  }

  const dbPath = path.join(options.stateDir, "state.db");
  const logFilePath = path.join(options.stateDir, "actions.log.jsonl");
  const store = new HuntStore(dbPath);
  const logger = new ActionLogger({ logFilePath, echoToConsole: !options.quiet });

  const abortController = new AbortController();
  const handleSignal = (sig: NodeJS.Signals) => {
    logger.warn("cli.signal.received", { signal: sig });
    abortController.abort();
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  try {
    let sessionId = options.sessionId;
    if (options.statusOnly) {
      const target =
        sessionId !== undefined
          ? store.getSession(sessionId)
          : store.getLatestSession();
      if (!target) {
        process.stderr.write("No recorded hunt session found.\n");
        process.exitCode = 1;
        return;
      }
      process.stdout.write(formatSummary(getHunterSummary(store, target.sessionId)));
      return;
    }

    if (options.resume && sessionId === undefined) {
      const resumable = store.getLatestSession("running") ?? store.getLatestSession();
      if (!resumable) {
        process.stderr.write("No hunt session found to resume.\n");
        process.exitCode = 1;
        return;
      }
      sessionId = resumable.sessionId;
    }

    const existing = sessionId !== undefined ? store.getSession(sessionId) : undefined;
    const effectiveRepoPath = existing ? existing.repoPath : options.repoPath;
    const effectiveTestCommand = existing ? existing.testCommand ?? undefined : options.testCommand;

    const result = await runHuntWorkflow(
      {
        repoPath: effectiveRepoPath,
        stateDir: options.stateDir,
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(effectiveTestCommand !== undefined ? { testCommand: effectiveTestCommand } : {}),
        minHours: existing ? existing.minHours : options.minHours,
        minRounds: existing ? existing.minRounds : options.minRounds,
        ...(options.maxRounds !== undefined ? { maxRounds: options.maxRounds } : {}),
        runsPerRound: existing ? existing.runsPerRound : options.runsPerRound,
        signal: abortController.signal,
      },
      store,
      logger,
    );

    process.stdout.write(formatSummary(result.summary));
    process.stdout.write(`Omega run: ${result.omegaRunId} (${result.omegaStatus})\n`);
    process.stdout.write(`Action log: ${logFilePath}\n`);
  } finally {
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
    store.close();
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${message}\n`);
  process.exitCode = 1;
});
