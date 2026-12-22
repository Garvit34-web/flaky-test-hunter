export type ExecutionPhase = "hunt" | "judge";

export type TestOutcome = "pass" | "fail" | "skip";

export type RoundStatus = "running" | "completed";

export type SessionStatus = "running" | "completed";

export interface HuntSessionRecord {
  readonly sessionId: string;
  readonly repoPath: string;
  readonly testCommand: string | null;
  readonly minHours: number;
  readonly minRounds: number;
  readonly runsPerRound: number;
  readonly status: SessionStatus;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly elapsedMs: number;
  readonly globalRunCount: number;
  readonly currentRound: number;
  readonly omegaRunId: string | null;
}

export interface HuntRoundRecord {
  readonly sessionId: string;
  readonly roundNumber: number;
  readonly seed: number;
  readonly testOrder: readonly string[];
  readonly plannedRuns: number;
  readonly status: RoundStatus;
  readonly startedAt: string;
  readonly endedAt: string | null;
}

export interface TestResultRecord {
  readonly testId: string;
  readonly outcome: TestOutcome;
  readonly durationMs: number | null;
  readonly detail: string | null;
}

export interface ExecutionRunRecord {
  readonly sessionId: string;
  readonly phase: ExecutionPhase;
  readonly scopeKey: string;
  readonly runNumber: number;
  readonly globalRunNumber: number;
  readonly roundNumber: number | null;
  readonly seed: number;
  readonly testOrder: readonly string[];
  readonly exitCode: number;
  readonly passed: boolean;
  readonly durationMs: number;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly stdoutSummary: string;
  readonly stderrSummary: string;
  readonly results: readonly TestResultRecord[];
}

export interface FlakyTestSummary {
  readonly testId: string;
  readonly totalRuns: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly failureRate: number;
  readonly isFlaky: boolean;
}

export interface HunterConfig {
  readonly repoPath: string;
  readonly stateDir: string;
  readonly sessionId?: string;
  readonly testCommand?: string;
  readonly minHours: number;
  readonly minRounds: number;
  readonly maxRounds?: number;
  readonly runsPerRound: number;
  readonly seedFactory?: (roundNumber: number) => number;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}

export interface HunterSummary {
  readonly sessionId: string;
  readonly repoPath: string;
  readonly status: SessionStatus;
  readonly roundsCompleted: number;
  readonly totalRunsRecorded: number;
  readonly resumedRunsSkipped: number;
  readonly runsExecutedThisInvocation: number;
  readonly elapsedMs: number;
  readonly minHoursMs: number;
  readonly flakyTests: readonly FlakyTestSummary[];
  readonly allTests: readonly FlakyTestSummary[];
}
