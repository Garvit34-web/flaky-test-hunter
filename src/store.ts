import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteWorkflowRunStore } from "@future-agi/omega-core";
import type {
  ExecutionPhase,
  ExecutionRunRecord,
  FlakyTestSummary,
  HuntRoundRecord,
  HuntSessionRecord,
  SessionStatus,
  TestOutcome,
  TestResultRecord,
} from "./types.ts";

export interface CreateSessionInput {
  readonly sessionId: string;
  readonly repoPath: string;
  readonly testCommand: string | null;
  readonly minHours: number;
  readonly minRounds: number;
  readonly runsPerRound: number;
  readonly startedAt?: string;
}

export interface StartRoundInput {
  readonly sessionId: string;
  readonly roundNumber: number;
  readonly seed: number;
  readonly testOrder: readonly string[];
  readonly plannedRuns: number;
  readonly startedAt?: string;
}

/**
 * Durable SQLite store (Node native `node:sqlite`, WAL mode, `BEGIN IMMEDIATE`)
 * that saves EVERY single test run atomically on disk for both Hunter and
 * future Judge 100-rerun verification so a killed process always resumes from
 * the next run number.
 */
export class HuntStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = path.resolve(dbPath);
    mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = FULL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        repo_path TEXT NOT NULL,
        test_command TEXT,
        min_hours REAL NOT NULL,
        min_rounds INTEGER NOT NULL,
        runs_per_round INTEGER NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        elapsed_ms INTEGER NOT NULL DEFAULT 0,
        global_run_count INTEGER NOT NULL DEFAULT 0,
        current_round INTEGER NOT NULL DEFAULT 0,
        omega_run_id TEXT
      );

      CREATE TABLE IF NOT EXISTS hunt_rounds (
        session_id TEXT NOT NULL,
        round_number INTEGER NOT NULL,
        seed INTEGER NOT NULL,
        test_order_json TEXT NOT NULL,
        planned_runs INTEGER NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        PRIMARY KEY (session_id, round_number),
        FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS execution_runs (
        session_id TEXT NOT NULL,
        phase TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        run_number INTEGER NOT NULL,
        global_run_number INTEGER NOT NULL,
        round_number INTEGER,
        seed INTEGER NOT NULL,
        test_order_json TEXT NOT NULL,
        exit_code INTEGER NOT NULL,
        passed INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT NOT NULL,
        stdout_summary TEXT NOT NULL,
        stderr_summary TEXT NOT NULL,
        PRIMARY KEY (session_id, phase, scope_key, run_number),
        FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS test_results (
        session_id TEXT NOT NULL,
        phase TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        run_number INTEGER NOT NULL,
        test_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        duration_ms REAL,
        detail TEXT,
        PRIMARY KEY (session_id, phase, scope_key, run_number, test_id),
        FOREIGN KEY (session_id, phase, scope_key, run_number)
          REFERENCES execution_runs(session_id, phase, scope_key, run_number)
          ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_execution_runs_session_phase
        ON execution_runs(session_id, phase, scope_key);

      CREATE INDEX IF NOT EXISTS idx_test_results_session_phase_test
        ON test_results(session_id, phase, test_id);
    `);
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback error if transaction was already aborted by SQLite.
      }
      throw err;
    }
  }

  createSession(input: CreateSessionInput): HuntSessionRecord {
    const now = input.startedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO sessions (
          session_id, repo_path, test_command, min_hours, min_rounds, runs_per_round,
          status, started_at, updated_at, completed_at, elapsed_ms, global_run_count,
          current_round, omega_run_id
        ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, NULL, 0, 0, 0, NULL)`,
      )
      .run(
        input.sessionId,
        path.resolve(input.repoPath),
        input.testCommand,
        input.minHours,
        input.minRounds,
        input.runsPerRound,
        now,
        now,
      );
    const created = this.getSession(input.sessionId);
    if (!created) {
      throw new Error(`Failed to create session ${input.sessionId}`);
    }
    return created;
  }

  getSession(sessionId: string): HuntSessionRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM sessions WHERE session_id = ?")
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? mapSessionRow(row) : undefined;
  }

  getLatestSession(status?: SessionStatus): HuntSessionRecord | undefined {
    const row = (
      status
        ? this.db
            .prepare("SELECT * FROM sessions WHERE status = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1")
            .get(status)
        : this.db
            .prepare("SELECT * FROM sessions ORDER BY updated_at DESC, rowid DESC LIMIT 1")
            .get()
    ) as Record<string, unknown> | undefined;
    return row ? mapSessionRow(row) : undefined;
  }

  listSessions(): HuntSessionRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM sessions ORDER BY started_at DESC, rowid DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapSessionRow);
  }

  setSessionOmegaRunId(sessionId: string, omegaRunId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE sessions SET omega_run_id = ?, updated_at = ? WHERE session_id = ?")
      .run(omegaRunId, now, sessionId);
  }

  updateSessionTargets(
    sessionId: string,
    targets: { minHours?: number; minRounds?: number; runsPerRound?: number },
  ): void {
    const existing = this.getSession(sessionId);
    if (!existing) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE sessions SET min_hours = ?, min_rounds = ?, runs_per_round = ?, updated_at = ? WHERE session_id = ?",
      )
      .run(
        targets.minHours ?? existing.minHours,
        targets.minRounds ?? existing.minRounds,
        targets.runsPerRound ?? existing.runsPerRound,
        now,
        sessionId,
      );
  }

  completeSession(sessionId: string, completedAt = new Date().toISOString()): void {
    this.db
      .prepare(
        "UPDATE sessions SET status = 'completed', completed_at = ?, updated_at = ? WHERE session_id = ?",
      )
      .run(completedAt, completedAt, sessionId);
  }

  startRound(input: StartRoundInput): HuntRoundRecord {
    const now = input.startedAt ?? new Date().toISOString();
    this.runInTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO hunt_rounds (
            session_id, round_number, seed, test_order_json, planned_runs, status, started_at, ended_at
          ) VALUES (?, ?, ?, ?, ?, 'running', ?, NULL)`,
        )
        .run(
          input.sessionId,
          input.roundNumber,
          input.seed,
          JSON.stringify(input.testOrder),
          input.plannedRuns,
          now,
        );
      this.db
        .prepare("UPDATE sessions SET current_round = ?, updated_at = ? WHERE session_id = ?")
        .run(input.roundNumber, now, input.sessionId);
    });
    const round = this.getRound(input.sessionId, input.roundNumber);
    if (!round) {
      throw new Error(`Failed to create round ${input.roundNumber} for session ${input.sessionId}`);
    }
    return round;
  }

  getRound(sessionId: string, roundNumber: number): HuntRoundRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM hunt_rounds WHERE session_id = ? AND round_number = ?")
      .get(sessionId, roundNumber) as Record<string, unknown> | undefined;
    return row ? mapRoundRow(row) : undefined;
  }

  listRounds(sessionId: string): HuntRoundRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM hunt_rounds WHERE session_id = ? ORDER BY round_number ASC")
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map(mapRoundRow);
  }

  getActiveRound(sessionId: string): HuntRoundRecord | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM hunt_rounds WHERE session_id = ? AND status = 'running' ORDER BY round_number DESC LIMIT 1",
      )
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? mapRoundRow(row) : undefined;
  }

  completeRound(sessionId: string, roundNumber: number, endedAt = new Date().toISOString()): void {
    this.runInTransaction(() => {
      this.db
        .prepare(
          "UPDATE hunt_rounds SET status = 'completed', ended_at = ? WHERE session_id = ? AND round_number = ?",
        )
        .run(endedAt, sessionId, roundNumber);
      this.db
        .prepare("UPDATE sessions SET updated_at = ? WHERE session_id = ?")
        .run(endedAt, sessionId);
    });
  }

  getNextRunNumber(sessionId: string, phase: ExecutionPhase, scopeKey: string): number {
    const row = this.db
      .prepare(
        "SELECT MAX(run_number) AS max_run FROM execution_runs WHERE session_id = ? AND phase = ? AND scope_key = ?",
      )
      .get(sessionId, phase, scopeKey) as { max_run: number | null } | undefined;
    return (row?.max_run ?? 0) + 1;
  }

  getCompletedRunCount(sessionId: string, phase: ExecutionPhase, scopeKey?: string): number {
    const row = (
      scopeKey !== undefined
        ? this.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM execution_runs WHERE session_id = ? AND phase = ? AND scope_key = ?",
            )
            .get(sessionId, phase, scopeKey)
        : this.db
            .prepare("SELECT COUNT(*) AS cnt FROM execution_runs WHERE session_id = ? AND phase = ?")
            .get(sessionId, phase)
    ) as { cnt: number } | undefined;
    return row?.cnt ?? 0;
  }

  /**
   * Atomically persist one complete test execution and all its per-test outcomes,
   * while advancing the session's `elapsed_ms` and `global_run_count`.
   */
  recordExecutionRun(record: Omit<ExecutionRunRecord, "globalRunNumber">): ExecutionRunRecord {
    return this.runInTransaction(() => {
      const session = this.getSession(record.sessionId);
      if (!session) {
        throw new Error(`Session not found: ${record.sessionId}`);
      }
      const globalRunNumber = session.globalRunCount + 1;
      const elapsedDelta = Math.max(0, Math.round(record.durationMs));

      this.db
        .prepare(
          `INSERT INTO execution_runs (
            session_id, phase, scope_key, run_number, global_run_number, round_number,
            seed, test_order_json, exit_code, passed, duration_ms,
            started_at, ended_at, stdout_summary, stderr_summary
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.sessionId,
          record.phase,
          record.scopeKey,
          record.runNumber,
          globalRunNumber,
          record.roundNumber,
          record.seed,
          JSON.stringify(record.testOrder),
          record.exitCode,
          record.passed ? 1 : 0,
          elapsedDelta,
          record.startedAt,
          record.endedAt,
          record.stdoutSummary,
          record.stderrSummary,
        );

      const insertResult = this.db.prepare(
        `INSERT INTO test_results (
          session_id, phase, scope_key, run_number, test_id, outcome, duration_ms, detail
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of record.results) {
        insertResult.run(
          record.sessionId,
          record.phase,
          record.scopeKey,
          record.runNumber,
          r.testId,
          r.outcome,
          r.durationMs,
          r.detail,
        );
      }

      if (record.phase === "hunt") {
        this.db
          .prepare(
            `UPDATE sessions
             SET global_run_count = ?, elapsed_ms = elapsed_ms + ?, updated_at = ?
             WHERE session_id = ?`,
          )
          .run(globalRunNumber, elapsedDelta, record.endedAt, record.sessionId);
      } else {
        this.db
          .prepare(
            `UPDATE sessions
             SET global_run_count = ?, updated_at = ?
             WHERE session_id = ?`,
          )
          .run(globalRunNumber, record.endedAt, record.sessionId);
      }

      return { ...record, globalRunNumber };
    });
  }

  listExecutionRuns(
    sessionId: string,
    phase: ExecutionPhase,
    scopeKey?: string,
  ): ExecutionRunRecord[] {
    const rows = (
      scopeKey !== undefined
        ? this.db
            .prepare(
              `SELECT * FROM execution_runs
               WHERE session_id = ? AND phase = ? AND scope_key = ?
               ORDER BY run_number ASC`,
            )
            .all(sessionId, phase, scopeKey)
        : this.db
            .prepare(
              `SELECT * FROM execution_runs
               WHERE session_id = ? AND phase = ?
               ORDER BY global_run_number ASC`,
            )
            .all(sessionId, phase)
    ) as Array<Record<string, unknown>>;

    const getResults = this.db.prepare(
      `SELECT test_id, outcome, duration_ms, detail FROM test_results
       WHERE session_id = ? AND phase = ? AND scope_key = ? AND run_number = ?
       ORDER BY test_id ASC`,
    );

    return rows.map((row) => {
      const sk = String(row.scope_key);
      const rn = Number(row.run_number);
      const resultRows = getResults.all(sessionId, phase, sk, rn) as Array<Record<string, unknown>>;
      const results: TestResultRecord[] = resultRows.map((rr) => ({
        testId: String(rr.test_id),
        outcome: String(rr.outcome) as TestOutcome,
        durationMs: rr.duration_ms === null ? null : Number(rr.duration_ms),
        detail: rr.detail === null ? null : String(rr.detail),
      }));
      return {
        sessionId: String(row.session_id),
        phase: String(row.phase) as ExecutionPhase,
        scopeKey: sk,
        runNumber: rn,
        globalRunNumber: Number(row.global_run_number),
        roundNumber: row.round_number === null ? null : Number(row.round_number),
        seed: Number(row.seed),
        testOrder: JSON.parse(String(row.test_order_json)) as string[],
        exitCode: Number(row.exit_code),
        passed: Number(row.passed) === 1,
        durationMs: Number(row.duration_ms),
        startedAt: String(row.started_at),
        endedAt: String(row.ended_at),
        stdoutSummary: String(row.stdout_summary),
        stderrSummary: String(row.stderr_summary),
        results,
      };
    });
  }

  summarizeTests(sessionId: string, phase: ExecutionPhase = "hunt"): FlakyTestSummary[] {
    const rows = this.db
      .prepare(
        `SELECT
           test_id,
           COUNT(*) AS total_runs,
           SUM(CASE WHEN outcome = 'pass' THEN 1 ELSE 0 END) AS passed,
           SUM(CASE WHEN outcome = 'fail' THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN outcome = 'skip' THEN 1 ELSE 0 END) AS skipped
         FROM test_results
         WHERE session_id = ? AND phase = ?
         GROUP BY test_id
         ORDER BY test_id ASC`,
      )
      .all(sessionId, phase) as Array<Record<string, unknown>>;

    return rows.map((row) => {
      const passed = Number(row.passed ?? 0);
      const failed = Number(row.failed ?? 0);
      const skipped = Number(row.skipped ?? 0);
      const executed = passed + failed;
      return {
        testId: String(row.test_id),
        totalRuns: Number(row.total_runs ?? 0),
        passed,
        failed,
        skipped,
        failureRate: executed > 0 ? failed / executed : 0,
        isFlaky: passed > 0 && failed > 0,
      };
    });
  }

  close(): void {
    this.db.close();
  }
}

export async function openOmegaWorkflowStore(stateDir: string): Promise<SqliteWorkflowRunStore> {
  const omegaDbPath = path.resolve(stateDir, "omega-runs.db");
  mkdirSync(path.dirname(omegaDbPath), { recursive: true });
  return SqliteWorkflowRunStore.open(omegaDbPath);
}

function mapSessionRow(row: Record<string, unknown>): HuntSessionRecord {
  return {
    sessionId: String(row.session_id),
    repoPath: String(row.repo_path),
    testCommand: row.test_command === null ? null : String(row.test_command),
    minHours: Number(row.min_hours),
    minRounds: Number(row.min_rounds),
    runsPerRound: Number(row.runs_per_round),
    status: String(row.status) as SessionStatus,
    startedAt: String(row.started_at),
    updatedAt: String(row.updated_at),
    completedAt: row.completed_at === null ? null : String(row.completed_at),
    elapsedMs: Number(row.elapsed_ms),
    globalRunCount: Number(row.global_run_count),
    currentRound: Number(row.current_round),
    omegaRunId: row.omega_run_id === null ? null : String(row.omega_run_id),
  };
}

function mapRoundRow(row: Record<string, unknown>): HuntRoundRecord {
  return {
    sessionId: String(row.session_id),
    roundNumber: Number(row.round_number),
    seed: Number(row.seed),
    testOrder: JSON.parse(String(row.test_order_json)) as string[],
    plannedRuns: Number(row.planned_runs),
    status: String(row.status) as "running" | "completed",
    startedAt: String(row.started_at),
    endedAt: row.ended_at === null ? null : String(row.ended_at),
  };
}
