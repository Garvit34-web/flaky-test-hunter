import {
  agentWorkflowStreamEventToJson,
  continueWorkflowRunRecord,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
  workflowRunCheckpoint,
  workflowRunStoreToolJournal,
  type AgentWorkflowRunOutput,
  type JsonObject,
  type SqliteWorkflowRunStore,
} from "@future-agi/omega-core";
import { createSessionId, getHunterSummary, runHunter } from "./hunter.ts";
import type { ActionLogger } from "./logger.ts";
import { openOmegaWorkflowStore, type HuntStore } from "./store.ts";
import type { HunterConfig, HunterSummary } from "./types.ts";

export interface RunHuntWorkflowResult {
  readonly summary: HunterSummary;
  readonly omegaRunId: string;
  readonly omegaStatus: AgentWorkflowRunOutput["status"];
  readonly resumedFromOmegaRunId: string | null;
}

/**
 * Execute the Hunter stage inside an `@future-agi/omega-core` workflow backed by
 * `SqliteWorkflowRunStore` and `workflowRunStoreToolJournal`.
 *
 * - Every Omega workflow event is written to our timestamped `ActionLogger`.
 * - Every single test execution is written atomically to `HuntStore` on disk.
 * - If the process is killed mid-run and restarted with the same `sessionId`,
 *   Omega resumes (or re-enters the idempotent `hunt` tool step) and `HuntStore`
 *   continues from the exact next run number without repeating finished runs.
 */
export async function runHuntWorkflow(
  config: HunterConfig,
  store: HuntStore,
  logger: ActionLogger,
  omegaStoreOverride?: SqliteWorkflowRunStore,
): Promise<RunHuntWorkflowResult> {
  const nowMs = (config.now ?? (() => Date.now()))();
  const sessionId = config.sessionId ?? createSessionId(new Date(nowMs));
  const resolvedConfig: HunterConfig = { ...config, sessionId };

  const omegaStore = omegaStoreOverride ?? (await openOmegaWorkflowStore(config.stateDir));
  const ownsOmegaStore = omegaStoreOverride === undefined;

  try {
    const existingSession = store.getSession(sessionId);
    const previousOmegaRunId = existingSession?.omegaRunId ?? null;
    const previousRecord = previousOmegaRunId
      ? await omegaStore.get(previousOmegaRunId)
      : undefined;

    // If the Hunt session is already fully completed AND its Omega run succeeded,
    // return the stored summary without executing a single extra test run.
    if (
      existingSession?.status === "completed" &&
      previousRecord?.status === "succeeded"
    ) {
      logger.info("workflow.already_completed", {
        sessionId,
        omegaRunId: previousRecord.id,
      });
      return {
        summary: getHunterSummary(store, sessionId),
        omegaRunId: previousRecord.id,
        omegaStatus: "succeeded",
        resumedFromOmegaRunId: previousRecord.id,
      };
    }

    const huntTool = tool({
      name: "hunter_run",
      description:
        "Run flaky-test hunt rounds repeatedly with per-run disk persistence and resume.",
      annotations: {
        idempotent: true,
        readOnly: false,
        approval: { mode: "never" },
      },
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
        },
        required: ["sessionId"],
        additionalProperties: false,
      },
      async execute(): Promise<JsonObject> {
        const summary = await runHunter(resolvedConfig, store, logger);
        return summary as unknown as JsonObject;
      },
    });

    const workflow = defineWorkflow({
      id: "omega-flaky-hunter",
      name: "Omega Flaky Test Hunter",
      description: "Runs target repo tests repeatedly and records every result durably.",
      steps: [
        inputStep("start"),
        toolStep("hunt", huntTool, {
          label: "Hunter",
          description: "Run test rounds and persist every single run to SQLite.",
          arguments: { sessionId },
          failOnError: true,
        }),
        outputStep("done"),
      ],
      edges: [
        workflowEdge("start", "hunt"),
        workflowEdge("hunt", "done"),
      ],
    });

    const journal = workflowRunStoreToolJournal(omegaStore, sessionId);
    const app = createOmega({
      workflowNodeCache: false,
      ...(journal ? { journal } : {}),
    });

    const streamEvents: JsonObject[] = [];
    const onEvent = (event: Parameters<typeof agentWorkflowStreamEventToJson>[0]): void => {
      const jsonEvent = agentWorkflowStreamEventToJson(event);
      streamEvents.push(jsonEvent);
      logger.info(`omega.${event.kind}`, {
        sessionId,
        workflowRunId: event.workflowRunId,
        ...(event.nodeId ? { nodeId: event.nodeId } : {}),
        ...(event.superstep !== undefined ? { superstep: event.superstep } : {}),
        ...(event.error ? { error: event.error } : {}),
      });
    };

    let runOutput: AgentWorkflowRunOutput;
    let resumedFromCheckpointId: string | null = null;

    if (previousRecord && previousRecord.status !== "succeeded") {
      try {
        const checkpoint = workflowRunCheckpoint(previousRecord, "latest");
        resumedFromCheckpointId = checkpoint.id;
        logger.info("workflow.resuming_from_checkpoint", {
          sessionId,
          previousOmegaRunId: previousRecord.id,
          checkpointId: checkpoint.id,
          phase: checkpoint.phase,
        });
        runOutput = await app.resumeWorkflow(workflow, { sessionId }, {
          checkpoint,
          previousSteps: previousRecord.run.steps,
          previousCheckpoints: previousRecord.run.checkpoints,
          runId: previousRecord.id,
          sessionId,
          onEvent,
          ...(config.signal ? { signal: config.signal } : {}),
        });
      } catch (err) {
        logger.warn("workflow.resume_fallback_fresh", {
          sessionId,
          previousOmegaRunId: previousRecord.id,
          reason: err instanceof Error ? err.message : String(err),
        });
        runOutput = await app.runWorkflow(workflow, { sessionId }, {
          sessionId,
          onEvent,
          ...(config.signal ? { signal: config.signal } : {}),
        });
      }
    } else {
      runOutput = await app.runWorkflow(workflow, { sessionId }, {
        sessionId,
        onEvent,
        ...(config.signal ? { signal: config.signal } : {}),
      });
    }

    const storedRecord =
      previousRecord && resumedFromCheckpointId !== null
        ? await omegaStore.save(
            continueWorkflowRunRecord({
              record: previousRecord,
              workflow: workflow.workflow,
              input: { input: { sessionId }, sessionId },
              run: runOutput,
              streamEvents,
              checkpointId: resumedFromCheckpointId,
              source: "omega-flaky-cli-resume",
            }),
          )
        : await omegaStore.save({
            workflow: workflow.workflow,
            input: { input: { sessionId }, sessionId },
            run: runOutput,
            streamEvents,
            metadata: { sessionId },
          });

    if (store.getSession(sessionId)) {
      store.setSessionOmegaRunId(sessionId, storedRecord.id);
    }

    const summary = getHunterSummary(store, sessionId);
    return {
      summary,
      omegaRunId: storedRecord.id,
      omegaStatus: runOutput.status,
      resumedFromOmegaRunId: previousRecord?.id ?? null,
    };
  } finally {
    if (ownsOmegaStore) {
      omegaStore.close();
    }
  }
}
