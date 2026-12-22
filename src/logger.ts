import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  readonly ts: string;
  readonly level: LogLevel;
  readonly action: string;
  readonly data?: Record<string, unknown>;
}

export interface ActionLoggerOptions {
  readonly logFilePath: string;
  readonly echoToConsole?: boolean;
  readonly now?: () => Date;
}

/**
 * Synchronous, append-only timestamped JSONL logger so a hard kill (SIGKILL /
 * taskkill /F) never drops the last recorded action.
 */
export class ActionLogger {
  readonly logFilePath: string;
  private readonly echoToConsole: boolean;
  private readonly now: () => Date;

  constructor(options: ActionLoggerOptions) {
    this.logFilePath = path.resolve(options.logFilePath);
    this.echoToConsole = options.echoToConsole ?? false;
    this.now = options.now ?? (() => new Date());
    mkdirSync(path.dirname(this.logFilePath), { recursive: true });
  }

  log(level: LogLevel, action: string, data?: Record<string, unknown>): LogEntry {
    const entry: LogEntry =
      data !== undefined
        ? { ts: this.now().toISOString(), level, action, data }
        : { ts: this.now().toISOString(), level, action };

    appendFileSync(this.logFilePath, `${JSON.stringify(entry)}\n`, "utf8");

    if (this.echoToConsole) {
      const suffix = data !== undefined ? ` ${JSON.stringify(data)}` : "";
      const line = `[${entry.ts}] ${level.toUpperCase()} ${action}${suffix}\n`;
      if (level === "error" || level === "warn") {
        process.stderr.write(line);
      } else {
        process.stdout.write(line);
      }
    }

    return entry;
  }

  info(action: string, data?: Record<string, unknown>): LogEntry {
    return this.log("info", action, data);
  }

  warn(action: string, data?: Record<string, unknown>): LogEntry {
    return this.log("warn", action, data);
  }

  error(action: string, data?: Record<string, unknown>): LogEntry {
    return this.log("error", action, data);
  }

  debug(action: string, data?: Record<string, unknown>): LogEntry {
    return this.log("debug", action, data);
  }
}
