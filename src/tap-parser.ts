import type { TestOutcome, TestResultRecord } from "./types.ts";

const TAP_RESULT_RE = /^(\s*)(ok|not ok)\s+(\d+)(?:\s+-\s+(.*))?$/;
const TAP_DIRECTIVE_RE = /\s+#\s*(SKIP|TODO)(?:\s+(.*))?$/i;
const TAP_SUBTEST_HEADER_RE = /^\s*#\s+Subtest:\s+(.*)$/;
const TAP_DURATION_RE = /^\s*duration_ms:\s*([0-9]+(?:\.[0-9]+)?)\s*$/;
const TAP_ERROR_RE = /^\s*error:\s*(.+)$/;

/**
 * Parse TAP output emitted by `node --test --test-reporter=tap`.
 * Handles Windows CRLF line endings, nested subtests (keeps leaf tests),
 * SKIP/TODO directives, and YAML diagnostic blocks for duration/error.
 */
export function parseTapOutput(
  output: string,
  fallbackExitCode: number,
  fallbackDurationMs: number,
): TestResultRecord[] {
  const lines = output.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const results: TestResultRecord[] = [];
  const indentStack: Array<{ indent: number; name: string; hasChildren: boolean }> = [];
  let pendingIndex: number | null = null;
  let inYaml = false;
  let awaitingBlockError = false;
  let seenTapPoint = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";

    if (inYaml) {
      if (/^\s*\.\.\.\s*$/.test(line)) {
        inYaml = false;
        awaitingBlockError = false;
        continue;
      }
      if (pendingIndex !== null) {
        const current = results[pendingIndex];
        if (current) {
          if (awaitingBlockError) {
            const trimmed = line.trim();
            if (trimmed.length > 0) {
              results[pendingIndex] = { ...current, detail: trimmed };
              awaitingBlockError = false;
            }
            continue;
          }
          const durMatch = TAP_DURATION_RE.exec(line);
          if (durMatch?.[1] !== undefined) {
            results[pendingIndex] = {
              ...current,
              durationMs: Number(durMatch[1]),
            };
            continue;
          }
          const errMatch = TAP_ERROR_RE.exec(line);
          if (errMatch?.[1] !== undefined && !current.detail) {
            const rawErr = errMatch[1].trim();
            if (rawErr === "|-" || rawErr === "|" || rawErr === ">-" || rawErr === ">") {
              awaitingBlockError = true;
            } else {
              results[pendingIndex] = {
                ...current,
                detail: rawErr,
              };
            }
          }
        }
      }
      continue;
    }

    if (/^\s*---\s*$/.test(line)) {
      inYaml = true;
      continue;
    }

    const headerMatch = TAP_SUBTEST_HEADER_RE.exec(line);
    if (headerMatch?.[1] !== undefined) {
      const indent = line.search(/\S/);
      const name = headerMatch[1].trim();
      while (indentStack.length > 0 && (indentStack[indentStack.length - 1]?.indent ?? -1) >= indent) {
        indentStack.pop();
      }
      const parent = indentStack[indentStack.length - 1];
      if (parent && parent.indent < indent) {
        parent.hasChildren = true;
      }
      indentStack.push({ indent, name, hasChildren: false });
      continue;
    }

    const resultMatch = TAP_RESULT_RE.exec(line);
    if (!resultMatch) {
      continue;
    }

    seenTapPoint = true;
    const indent = (resultMatch[1] ?? "").length;
    const statusWord = resultMatch[2];
    let rawName = (resultMatch[4] ?? `test-${resultMatch[3] ?? "unknown"}`).trim();
    let directive: string | null = null;
    let detail: string | null = null;

    const dirMatch = TAP_DIRECTIVE_RE.exec(rawName);
    if (dirMatch?.[1] !== undefined) {
      directive = dirMatch[1].toUpperCase();
      detail = dirMatch[2]?.trim() || null;
      rawName = rawName.slice(0, dirMatch.index).trim();
    }

    // Pop any deeper stack frames.
    while (indentStack.length > 0 && (indentStack[indentStack.length - 1]?.indent ?? -1) > indent) {
      indentStack.pop();
    }

    const topFrame = indentStack[indentStack.length - 1];
    const matchesTopHeader =
      topFrame !== undefined && topFrame.indent === indent && topFrame.name === rawName;

    const ancestors = matchesTopHeader
      ? indentStack.slice(0, -1).map((f) => f.name)
      : indentStack.map((f) => f.name);
    const frameHadChildren = matchesTopHeader ? topFrame.hasChildren : false;
    if (matchesTopHeader) {
      indentStack.pop();
    }

    // Also mark enclosing frame as having a child test (handles flat TAP without # Subtest header).
    const enclosing = indentStack[indentStack.length - 1];
    if (enclosing && enclosing.indent < indent) {
      enclosing.hasChildren = true;
    }

    // Skip enclosing suite/file summary lines when child leaf tests were emitted.
    if (frameHadChildren && directive === null) {
      pendingIndex = null;
      continue;
    }
    const fullName = ancestors.length > 0 ? `${ancestors.join(" > ")} > ${rawName}` : rawName;
    const outcome: TestOutcome =
      directive === "SKIP" || directive === "TODO"
        ? "skip"
        : statusWord === "ok"
          ? "pass"
          : "fail";

    results.push({
      testId: fullName,
      outcome,
      durationMs: null,
      detail,
    });
    pendingIndex = results.length - 1;
  }

  if (!seenTapPoint || results.length === 0) {
    return [
      {
        testId: "__suite__",
        outcome: fallbackExitCode === 0 ? "pass" : "fail",
        durationMs: fallbackDurationMs,
        detail: fallbackExitCode === 0 ? null : `exit code ${fallbackExitCode}`,
      },
    ];
  }

  // Deduplicate exact testId within one run (keep failure over pass if ever duplicated).
  const byId = new Map<string, TestResultRecord>();
  for (const r of results) {
    const existing = byId.get(r.testId);
    if (!existing || (existing.outcome === "pass" && r.outcome === "fail")) {
      byId.set(r.testId, r);
    }
  }
  return Array.from(byId.values());
}
