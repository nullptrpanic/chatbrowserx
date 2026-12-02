import type { ConversationRepository } from '../persistence/conversation-repository';
import {
  TaskRepositoryBusyError,
  TaskRepositoryConflictError,
  type TaskRepository,
} from '../persistence/task-repository';
import {
  isProviderError,
  providerErrorFromCode,
  type ProviderError,
} from '../providers/provider-error';
import { isAbortFailure, throwIfAborted as assertNotAborted } from '../shared/abort';
import type { IdGenerator, TaskId, TaskRunId } from '../shared/ids';
import type { Clock } from '../shared/time';
import type { Checkpoint } from '../tasks/checkpoint-types';
import type { ContinuationItem, PendingToolCall } from '../tasks/continuation-types';
import type { TaskSnapshot } from '../tasks/task-command-service';
import type { MessageRecord } from '../tasks/message-types';
import type { TaskError } from '../tasks/task-errors';
import { LEASE_HEARTBEAT_INTERVAL_MS, TaskLeaseManager } from '../tasks/task-lease';
import { transitionTask, type TaskTransitionType } from '../tasks/task-transition';
import type { Task, TaskEvent, TaskModelTurnMetrics, TaskRun } from '../tasks/task-types';
import type { MaterializedToolResult, ToolResult } from '../tasks/tool-result-types';
import { pendingTaskSupplementIds, selectPendingTaskSupplements } from '../tasks/task-supplements';
import type {
  AgentEvent,
  AgentModelTurn,
  AgentObservationOutcome,
  AgentRuntimePort,
  AssistantCommentary,
} from './execution-types';
import type { ToolExecutionPolicy, ToolRuntimePort, ValidatedToolCall } from '../tools/types';
import type { AgentSession } from '../tasks/agent-session-types';
import { sessionToolResult } from './context/agent-session';
import { isModelInputPreparationError } from './model/model-input-preparation-error';

export type TaskExecutorErrorCode =
  'TASK_NOT_FOUND' | 'CHECKPOINT_NOT_FOUND' | 'TASK_BUSY' | 'TASK_STATE_STALE';

export class TaskExecutorError extends Error {
  readonly code: TaskExecutorErrorCode;

  constructor(code: TaskExecutorErrorCode, message: string) {
    super(message);
    this.name = 'TaskExecutorError';
    this.code = code;
  }
}

export interface TaskExecutorDependencies {
  readonly repository: TaskRepository;
  readonly conversations: Pick<ConversationRepository, 'listTaskMessages' | 'updateMessage'>;
  readonly runtime: AgentRuntimePort;
  readonly tools: ToolRuntimePort;
  readonly clock: Clock;
  readonly ids: IdGenerator;
}

interface BoundaryInput {
  readonly session?: AgentSession;
  readonly hostedTool?: MaterializedToolResult;
  readonly type: TaskTransitionType;
  readonly reason: string;
  readonly error?: TaskError;
  readonly toolResults?: readonly MaterializedToolResult[];
  readonly continuationItems?: readonly ContinuationItem[];
  readonly pendingToolCall?: PendingToolCall | null;
  readonly reasoningSummary?: string;
  readonly commentary?: readonly AssistantCommentary[];
  readonly modelTurn?: TaskModelTurnMetrics;
  readonly browserToolCallsInAttempt?: number;
  readonly browserTargetTabId?: number | null;
  readonly supplementIds?: readonly string[];
  readonly lastModelInputTokens?: number | null;
}

interface ActiveTaskSnapshot extends TaskSnapshot {
  readonly checkpoint: Checkpoint;
}

const runnableStatuses = new Set<TaskRun['status']>(['queued', 'planning']);
const MAX_STALE_BOUNDARY_RETRIES = 8;
function throwIfAborted(signal: AbortSignal): void {
  assertNotAborted(signal, 'Task execution was aborted.');
}

function isAbortError(error: unknown): boolean {
  return isAbortFailure(error);
}

function invalidPlannerResultError(): TaskError {
  return {
    code: 'InvalidProviderResponse',
    retryable: false,
    recoveryAction: 'review_provider_status',
    userMessage: 'The provider returned an invalid response.',
    evidenceRef: null,
  };
}

function modelInputPreparationStage(error: unknown): string | null {
  return isModelInputPreparationError(error) ? error.stage : null;
}

function taskInputError(error: unknown): TaskError {
  const stage = modelInputPreparationStage(error);
  return {
    code: 'TaskInputError',
    retryable: false,
    recoveryAction: 'review_task_input',
    userMessage:
      stage === null
        ? 'Task input could not be prepared.'
        : `Task input could not be prepared (stage: ${stage}).`,
    evidenceRef: stage === null ? null : `input_preparation:${stage}`,
  };
}

function toolCallLimitError(family: string): TaskError {
  return {
    code: 'ToolCallLimitError',
    retryable: false,
    recoveryAction: 'review_task_input',
    userMessage: `The task exceeded the ${family} tool-call limit.`,
    evidenceRef: null,
  };
}

function taskErrorFromProvider(error: ProviderError): TaskError {
  switch (error.code) {
    case 'PROVIDER_MISMATCH':
    case 'FORBIDDEN':
    case 'CONTEXT_LIMIT':
      return {
        code: 'TaskInputError',
        retryable: false,
        recoveryAction: 'review_task_input',
        userMessage: error.message,
        evidenceRef: `provider:${error.code.toLowerCase()}`,
      };
    case 'AUTH':
      return {
        code: 'AuthError',
        retryable: false,
        recoveryAction: 'update_credentials',
        userMessage: error.message,
        evidenceRef: null,
      };
    case 'RATE_LIMIT':
      return {
        code: 'RateLimitError',
        retryable: true,
        recoveryAction: 'resume_later',
        userMessage: 'The provider rate limit was reached.',
        evidenceRef: null,
      };
    case 'TRANSIENT':
      return {
        code: 'TransientProviderError',
        retryable: true,
        recoveryAction: 'resume_task',
        userMessage: 'The provider is temporarily unavailable.',
        evidenceRef: error.transientStage ? `provider:${error.transientStage}` : null,
      };
    case 'INVALID_RESPONSE':
      return {
        code: 'InvalidProviderResponse',
        retryable: false,
        recoveryAction: 'review_provider_status',
        userMessage:
          error.invalidResponseStage === null
            ? 'The provider returned an invalid response.'
            : `The provider returned an invalid response (stage: ${error.invalidResponseStage}).`,
        evidenceRef: null,
      };
    case 'ABORTED':
      return {
        code: 'TaskInterrupted',
        retryable: true,
        recoveryAction: 'resume_task',
        userMessage: 'The task was interrupted.',
        evidenceRef: null,
      };
  }
}

/** Bound repeated final answers without intervening work; ordinary tool budgets still apply. */
function completionReviewRetryCount(
  events: readonly TaskEvent[],
  runId: string,
  toolName: string,
): number {
  let count = 0;
  const previousName = toolName.replace('.', '_');
  for (const event of [...events].reverse()) {
    if (event.runId !== runId) break;
    if (event.type === 'tool.call' && event.name !== toolName && event.name !== previousName) break;
    if (
      event.type === 'status.changed' &&
      (event.reason === `completion_review:${toolName}` ||
        event.reason === `completion_review:${previousName}`)
    )
      count += 1;
  }
  return count;
}

/** Projects one completed provider turn onto bounded numeric task telemetry. */
function taskModelTurnMetrics(turn: AgentModelTurn): TaskModelTurnMetrics {
  const usage = turn.usage;
  return {
    ...(turn.kind === undefined ? {} : { kind: turn.kind }),
    inputItemCount: turn.inputItemCount,
    elapsedMs: turn.elapsedMs,
    firstEventMs: turn.firstEventMs,
    ...(turn.firstTextMs === undefined ? {} : { firstTextMs: turn.firstTextMs }),
    ...(usage === null
      ? {}
      : {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          totalTokens: usage.totalTokens,
          ...(usage.cachedInputTokens === undefined
            ? {}
            : { cachedInputTokens: usage.cachedInputTokens }),
          ...(usage.cacheWriteInputTokens === undefined
            ? {}
            : { cacheWriteInputTokens: usage.cacheWriteInputTokens }),
          ...(usage.reasoningOutputTokens === undefined
            ? {}
            : { reasoningOutputTokens: usage.reasoningOutputTokens }),
        }),
  };
}

/** Hosts durable task boundaries and external effects for the framework runtime. */
export class TaskExecutor {
  readonly #dependencies: TaskExecutorDependencies;
  readonly #leases: TaskLeaseManager;

  constructor(dependencies: TaskExecutorDependencies) {
    this.#dependencies = dependencies;
    this.#leases = new TaskLeaseManager(dependencies.repository);
  }

  async run(taskId: TaskId, signal: AbortSignal, expectedRunId?: TaskRunId): Promise<TaskSnapshot> {
    throwIfAborted(signal);
    const ownerId = this.#createId('runner');
    if (!(await this.#leases.acquire(taskId, ownerId, this.#dependencies.clock.now()))) {
      throw new TaskExecutorError('TASK_BUSY', 'Task is already running.');
    }
    let snapshot: TaskSnapshot;
    const leaseAbort = new AbortController();
    const executionSignal = AbortSignal.any([signal, leaseAbort.signal]);
    let leaseLost = false;
    let heartbeatStopped = false;
    let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleHeartbeat = (): void => {
      if (heartbeatStopped) return;
      heartbeatTimer = setTimeout(() => {
        if (heartbeatStopped) return;
        void this.#leases.renew(taskId, ownerId, this.#dependencies.clock.now()).then(
          (renewed) => {
            if (heartbeatStopped) return;
            if (!renewed) {
              leaseLost = true;
              leaseAbort.abort(new TaskExecutorError('TASK_BUSY', 'Task lease was lost.'));
              return;
            }
            scheduleHeartbeat();
          },
          () => {
            if (heartbeatStopped) return;
            leaseLost = true;
            leaseAbort.abort(new TaskExecutorError('TASK_BUSY', 'Task lease was lost.'));
          },
        );
      }, LEASE_HEARTBEAT_INTERVAL_MS);
    };
    scheduleHeartbeat();
    const active = (): ActiveTaskSnapshot => {
      if (!snapshot.checkpoint)
        throw new TaskExecutorError('CHECKPOINT_NOT_FOUND', 'Task checkpoint is missing.');
      return { ...snapshot, checkpoint: snapshot.checkpoint };
    };
    try {
      snapshot = await this.#loadSnapshot(taskId);
      if (expectedRunId !== undefined && snapshot.run.id !== expectedRunId) return snapshot;
      if (!runnableStatuses.has(snapshot.task.status)) return snapshot;
      if (snapshot.task.status !== 'planning')
        snapshot = await this.#saveBoundary(active(), ownerId, executionSignal, {
          type: 'planning.started',
          reason: 'model_request_started',
        });
      if (active().checkpoint.pendingToolCall) {
        snapshot = await this.#executePendingTool(active(), ownerId, executionSignal);
        if (!runnableStatuses.has(snapshot.task.status)) return snapshot;
      }
      try {
        await this.#dependencies.runtime.run(
          {
            prepare: async () => {
              snapshot = await this.#applySupplements(active(), ownerId, executionSignal);
              return active();
            },
            observe: async (event) => {
              snapshot = await this.#acceptEvent(active(), ownerId, executionSignal, event);
              return snapshot;
            },
          },
          executionSignal,
        );
      } catch (error) {
        if (leaseLost && !signal.aborted) {
          throw new TaskExecutorError('TASK_BUSY', 'Task lease was lost.');
        }
        if (!runnableStatuses.has(snapshot.task.status)) return snapshot;
        // Framework errors retain their underlying tool/model error for the host taxonomy.
        const cause = error && typeof error === 'object' && 'error' in error ? error.error : error;
        snapshot = await this.#handleFailure(active(), ownerId, executionSignal, cause, 'model');
      }
      if (leaseLost && !signal.aborted) {
        throw new TaskExecutorError('TASK_BUSY', 'Task lease was lost.');
      }
      return snapshot;
    } catch (error) {
      if (leaseLost && !signal.aborted) {
        throw new TaskExecutorError('TASK_BUSY', 'Task lease was lost.');
      }
      throw error;
    } finally {
      heartbeatStopped = true;
      if (heartbeatTimer !== undefined) clearTimeout(heartbeatTimer);
      try {
        await this.#dependencies.tools.release(ownerId);
      } finally {
        await this.#leases.release(taskId, ownerId);
      }
    }
  }

  async #acceptEvent(
    snapshot: ActiveTaskSnapshot,
    ownerId: string,
    signal: AbortSignal,
    result: AgentEvent,
  ): Promise<AgentObservationOutcome> {
    snapshot = await this.#refreshCurrentAttempt(snapshot);
    if (!runnableStatuses.has(snapshot.task.status)) return snapshot;
    if (result.type === 'tool.hosted') {
      const callId = result.item.id;
      if (!callId) throw new Error('Hosted tool result has no identity.');
      if (snapshot.toolResults.some((item) => item.callId === callId)) return snapshot;
      return this.#saveProgress(snapshot, ownerId, signal, {
        type: 'planning.retrying',
        reason: 'hosted_tool_recorded',
        ...(result.session ? { session: result.session } : {}),
        ...(result.commentary?.length ? { commentary: result.commentary } : {}),
        hostedTool: {
          taskId: snapshot.task.id,
          runId: snapshot.run.id,
          callId,
          toolName: result.item.name,
          providerHosted: true,
          argumentsJson: JSON.stringify(result.item.providerData ?? {}),
          output: JSON.stringify(result.item),
          attachmentIds: [],
          createdAt: this.#dependencies.clock.now(),
        },
      });
    }
    if (result.type === 'assistant.commentary')
      return this.#saveProgress(snapshot, ownerId, signal, {
        type: 'assistant.commentary-recorded',
        reason: 'assistant_commentary_recorded',
        commentary: [result.item],
      });
    if (result.type === 'reasoning.summary')
      return this.#saveProgress(snapshot, ownerId, signal, {
        type: 'reasoning.summary-recorded',
        reason: 'model_reasoning_summary_recorded',
        reasoningSummary: result.text,
      });
    if (result.type === 'session.updated')
      return this.#saveBoundary(snapshot, ownerId, signal, {
        type: 'planning.retrying',
        reason: result.reason,
        ...(result.session ? { session: result.session } : {}),
        ...(result.modelTurn ? { modelTurn: taskModelTurnMetrics(result.modelTurn) } : {}),
      });
    if (result.type === 'context.compaction') {
      if (result.phase === 'completed') await this.#dependencies.tools.contextCompacted();
      const compactedItem =
        result.phase === 'completed'
          ? result.session?.items.find((item) => item.type === 'compaction')
          : undefined;
      const compactionBoundary: ContinuationItem | null =
        result.phase === 'completed'
          ? {
              type: 'compaction',
              itemId:
                compactedItem &&
                'id' in compactedItem &&
                typeof compactedItem.id === 'string' &&
                compactedItem.id.length > 0
                  ? compactedItem.id
                  : this.#createId('compaction'),
              encryptedContent:
                compactedItem &&
                'encrypted_content' in compactedItem &&
                typeof compactedItem.encrypted_content === 'string' &&
                compactedItem.encrypted_content.length > 0
                  ? compactedItem.encrypted_content
                  : 'compacted',
            }
          : null;
      return this.#saveBoundary(snapshot, ownerId, signal, {
        type: result.phase === 'completed' ? 'task.context-compacted' : 'planning.retrying',
        reason: `context_compaction_${result.phase}`,
        ...(result.session ? { session: result.session } : {}),
        ...(compactionBoundary === null ? {} : { continuationItems: [compactionBoundary] }),
        ...(result.modelTurn ? { modelTurn: taskModelTurnMetrics(result.modelTurn) } : {}),
        ...(result.phase === 'completed' ? { lastModelInputTokens: null } : {}),
      });
    }
    const metadata = {
      ...(result.session ? { session: result.session } : {}),
      ...(result.modelTurn ? { modelTurn: taskModelTurnMetrics(result.modelTurn) } : {}),
      ...(result.commentary?.length ? { commentary: result.commentary } : {}),
    };
    if (result.type === 'task.completed') {
      const review = await this.#dependencies.tools.reviewCompletion?.({
        ...snapshot,
      });
      const exhausted =
        review?.type === 'continue' &&
        completionReviewRetryCount(snapshot.events, snapshot.run.id, review.toolName) >= 2;
      if (review?.type === 'continue' && !exhausted) {
        await this.#interruptReply(snapshot.task, result.messageId);
        const saved = await this.#saveBoundary(snapshot, ownerId, signal, {
          type: 'planning.retrying',
          reason: `completion_review:${review.toolName}`,
          ...metadata,
        });
        return { ...saved, completionReview: review };
      }
      const continuationItems = snapshot.checkpoint.continuationItems.some(
        (item) => item.type === 'message_ref' && item.messageId === result.messageId,
      )
        ? snapshot.checkpoint.continuationItems
        : [
            ...snapshot.checkpoint.continuationItems,
            { type: 'message_ref' as const, messageId: result.messageId },
          ];
      if (review) {
        return this.#saveProgress(snapshot, ownerId, signal, {
          type: 'task.paused',
          reason: 'completion_review_blocked',
          error: {
            code: 'TaskInputError',
            retryable: true,
            recoveryAction: 'resume_task',
            userMessage:
              review.type === 'blocked'
                ? review.reason
                : 'The task still has unresolved progress. Review the remaining work before resuming.',
            evidenceRef: null,
          },
          continuationItems,
          pendingToolCall: null,
          ...metadata,
        });
      }
      return this.#saveProgress(snapshot, ownerId, signal, {
        type: 'task.completed',
        reason: result.reason,
        continuationItems,
        pendingToolCall: null,
        ...metadata,
      });
    }
    const call = result.call;
    if (snapshot.toolResults.some((completed) => completed.callId === call.callId))
      return this.#saveBoundary(snapshot, ownerId, signal, {
        type: 'task.failed',
        reason: 'duplicate_tool_call_id',
        error: invalidPlannerResultError(),
      });
    const policy = this.#dependencies.tools.policyFor(call.name, call);
    if (!policy)
      return this.#saveBoundary(snapshot, ownerId, signal, {
        type: 'task.failed',
        reason: 'unregistered_tool_call',
        error: invalidPlannerResultError(),
      });
    if (this.#dependencies.tools.callsUsed(call.name, { ...snapshot }) >= policy.maxCalls)
      return this.#saveBoundary(snapshot, ownerId, signal, {
        type: 'task.failed',
        reason: `${policy.budgetGroup}_tool_call_limit_reached`,
        error: toolCallLimitError(policy.budgetLabel ?? policy.budgetGroup),
      });
    snapshot = await this.#saveBoundary(snapshot, ownerId, signal, {
      type: 'tool.call-recorded',
      reason: `${call.name}_call_recorded`,
      continuationItems: [
        ...snapshot.checkpoint.continuationItems,
        {
          type: 'function_call',
          callId: call.callId,
          name: call.name,
          argumentsJson: call.argumentsJson,
          ...(result.modelOutputItems ? { modelOutputItems: result.modelOutputItems } : {}),
        },
      ],
      pendingToolCall: {
        callId: call.callId,
        name: call.name,
        argumentsJson: call.argumentsJson,
        executionState: 'recorded',
        ...(policy.executionIdPrefix
          ? { executionId: this.#createId(policy.executionIdPrefix) }
          : {}),
      },
      ...metadata,
    });
    return this.#executePendingTool(snapshot, ownerId, signal);
  }

  /** Executes a durably recorded tool and prevents ambiguous browser mutations from replaying. */
  async #executePendingTool(
    snapshot: ActiveTaskSnapshot,
    ownerId: string,
    signal: AbortSignal,
  ): Promise<ActiveTaskSnapshot> {
    const pending = snapshot.checkpoint.pendingToolCall;
    if (pending === null) return snapshot;

    if (this.#dependencies.tools.policyFor(pending.name) !== null) {
      return this.#executePendingRegisteredTool(snapshot, ownerId, signal, pending);
    }
    return this.#handleFailure(
      snapshot,
      ownerId,
      signal,
      providerErrorFromCode('INVALID_RESPONSE', {
        invalidResponseStage: 'tool_call',
      }),
      'model',
    );
  }

  async #executePendingRegisteredTool(
    snapshot: ActiveTaskSnapshot,
    ownerId: string,
    signal: AbortSignal,
    pending: PendingToolCall,
  ): Promise<ActiveTaskSnapshot> {
    const defaultPolicy = this.#dependencies.tools.policyFor(pending.name);
    if (defaultPolicy === null) {
      return this.#handleFailure(
        snapshot,
        ownerId,
        signal,
        providerErrorFromCode('INVALID_RESPONSE', {
          invalidResponseStage: 'tool_call',
        }),
        'model',
      );
    }
    let call;
    try {
      call = this.#dependencies.tools.parseRecorded(pending);
    } catch {
      return this.#handleFailure(
        snapshot,
        ownerId,
        signal,
        providerErrorFromCode('INVALID_RESPONSE', {
          invalidResponseStage: 'tool_call',
        }),
        defaultPolicy.errorSource ?? 'model',
      );
    }
    snapshot = await this.#refreshCurrentAttempt(snapshot);
    if (!runnableStatuses.has(snapshot.task.status)) return snapshot;
    const activePending = snapshot.checkpoint.pendingToolCall ?? pending;
    const policy = this.#dependencies.tools.policyFor(activePending.name, call) ?? defaultPolicy;
    const buildExecutionContext = (
      currentSnapshot: ActiveTaskSnapshot,
      currentPending: PendingToolCall,
    ) => ({
      task: currentSnapshot.task,
      checkpoint: currentSnapshot.checkpoint,
      toolResults: currentSnapshot.toolResults,
      events: currentSnapshot.events,
      executionState: currentPending.executionState,
      currentTabId: currentSnapshot.checkpoint.browserTargetTabId,
      sessionOwnerId: ownerId,
      availableAssetIds: [
        ...new Set(
          currentSnapshot.toolResults.flatMap((result) => [...(result.attachmentIds ?? [])]),
        ),
      ],
      ...(currentPending.executionId === undefined
        ? {}
        : { executionId: currentPending.executionId }),
    });
    const executionContext = buildExecutionContext(snapshot, activePending);
    try {
      const preflight = await this.#dependencies.tools.preflight(call, executionContext, signal);
      if (preflight !== null) {
        return this.#recordRegisteredToolResult(
          snapshot,
          ownerId,
          signal,
          activePending,
          preflight,
        );
      }
    } catch (error) {
      return this.#handleRegisteredToolFailure(
        snapshot,
        ownerId,
        signal,
        activePending,
        call,
        policy,
        error,
        'execute',
      );
    }
    if (policy.mutation && activePending.executionState === 'may_have_dispatched') {
      if (activePending.executionId === undefined) {
        return this.#recordToolResult(
          snapshot,
          ownerId,
          signal,
          activePending,
          JSON.stringify({
            ok: false,
            code: 'AMBIGUOUS_EXECUTION',
            message:
              policy.ambiguousMessage ??
              'The previous tool action may already have run. Inspect its effects before choosing the next action.',
            retryable: false,
          }),
        );
      }
      if (!this.#dependencies.tools.canRecover(call.name)) {
        return this.#recordToolResult(
          snapshot,
          ownerId,
          signal,
          activePending,
          JSON.stringify({
            ok: false,
            code: 'AMBIGUOUS_EXECUTION',
            message:
              policy.ambiguousMessage ??
              'The previous tool action may already have run. Inspect its effects before choosing the next action.',
            retryable: false,
          }),
        );
      }
      try {
        const recovery = await this.#dependencies.tools.recover(call, executionContext, signal);
        if (recovery.status === 'finished') {
          return this.#recordRegisteredToolResult(
            snapshot,
            ownerId,
            signal,
            activePending,
            recovery.result,
          );
        }
        if (recovery.status === 'running') {
          return this.#pauseRegisteredToolRecovery(
            snapshot,
            ownerId,
            signal,
            activePending,
            recovery.reason,
            recovery.userMessage,
          );
        }
      } catch (error) {
        return this.#handleRegisteredToolFailure(
          snapshot,
          ownerId,
          signal,
          activePending,
          call,
          policy,
          error,
          'recover',
        );
      }
    }

    let dispatchedPending = activePending;
    if (policy.mutation) {
      snapshot = await this.#refreshCurrentAttempt(snapshot);
      if (!runnableStatuses.has(snapshot.task.status)) return snapshot;
      // Recover existing effects first; newer instructions must be read before any fresh dispatch.
      if (await this.#hasNewerUserInput(snapshot, activePending)) {
        return this.#recordToolResult(
          snapshot,
          ownerId,
          signal,
          activePending,
          JSON.stringify({
            ok: false,
            code: 'SUPERSEDED_BY_USER_INPUT',
            message:
              'This action was not dispatched because newer user input arrived. Read the latest user instructions before choosing another action.',
            retryable: false,
          }),
        );
      }
      if (activePending.executionState === 'recorded') {
        dispatchedPending = {
          ...activePending,
          executionState: 'may_have_dispatched',
        };
        snapshot = await this.#saveBoundary(snapshot, ownerId, signal, {
          type: 'tool.execution-started',
          reason: `${call.name}_execution_started`,
          pendingToolCall: dispatchedPending,
        });
        if (!runnableStatuses.has(snapshot.task.status)) return snapshot;
      }
    }
    try {
      const result = await this.#dependencies.tools.execute(
        call,
        buildExecutionContext(snapshot, dispatchedPending),
        signal,
      );
      return this.#recordRegisteredToolResult(snapshot, ownerId, signal, dispatchedPending, result);
    } catch (error) {
      return this.#handleRegisteredToolFailure(
        snapshot,
        ownerId,
        signal,
        dispatchedPending,
        call,
        policy,
        error,
        'execute',
      );
    }
  }

  async #hasNewerUserInput(
    snapshot: ActiveTaskSnapshot,
    pending: PendingToolCall,
  ): Promise<boolean> {
    if (pendingTaskSupplementIds(snapshot.events, snapshot.task.id).size > 0) return true;
    const callEvent = snapshot.events.findLast(
      (event) => event.type === 'tool.call' && event.callId === pending.callId,
    );
    if (callEvent === undefined) return false;
    const messageIds = new Set(
      snapshot.events.flatMap((event) =>
        event.sequence > callEvent.sequence &&
        (event.type === 'message.recorded' || event.type === 'supplement.applied')
          ? [event.messageId]
          : [],
      ),
    );
    if (messageIds.size === 0) return false;
    const messages = await this.#dependencies.conversations.listTaskMessages(snapshot.task.id);
    return messages.some((message) => message.role === 'user' && messageIds.has(message.id));
  }

  async #recordRegisteredToolResult(
    snapshot: ActiveTaskSnapshot,
    ownerId: string,
    signal: AbortSignal,
    pending: PendingToolCall,
    result: Awaited<ReturnType<ToolRuntimePort['execute']>>,
  ): Promise<ActiveTaskSnapshot> {
    return this.#recordToolResult(
      snapshot,
      ownerId,
      signal,
      pending,
      result.output,
      result.attachmentIds,
      result.modelAttachmentIds,
      result.modelOutput,
      result.checkpoint,
    );
  }

  #pauseRegisteredToolRecovery(
    snapshot: ActiveTaskSnapshot,
    ownerId: string,
    signal: AbortSignal,
    pending: PendingToolCall,
    reason: string,
    userMessage: string,
  ): Promise<ActiveTaskSnapshot> {
    return this.#saveBoundary(snapshot, ownerId, signal, {
      type: 'task.paused',
      reason,
      error: {
        code: 'TransientProviderError',
        retryable: true,
        recoveryAction: 'retry',
        userMessage,
        evidenceRef: null,
      },
      pendingToolCall: { ...pending, executionState: 'may_have_dispatched' },
    });
  }

  #handleRegisteredToolFailure(
    snapshot: ActiveTaskSnapshot,
    ownerId: string,
    signal: AbortSignal,
    pending: PendingToolCall,
    call: ValidatedToolCall,
    policy: ToolExecutionPolicy,
    error: unknown,
    phase: 'execute' | 'recover',
  ): Promise<ActiveTaskSnapshot> {
    if (signal.aborted || isAbortError(error)) throw error;
    const executionState =
      snapshot.checkpoint.pendingToolCall?.executionState ?? pending.executionState;
    const action = this.#dependencies.tools.failureFor(call, error, {
      phase,
      executionState,
    });
    if (action === null) {
      return this.#handleFailure(snapshot, ownerId, signal, error, policy.errorSource ?? 'model');
    }
    if (action.type === 'record') {
      return this.#recordToolResult(snapshot, ownerId, signal, pending, action.output);
    }
    if (action.type === 'auth') {
      return this.#saveBoundary(snapshot, ownerId, signal, {
        type: 'task.auth-required',
        reason: action.reason,
        error: {
          code: 'AuthError',
          retryable: false,
          recoveryAction: 'update_credentials',
          userMessage: action.userMessage,
          evidenceRef: null,
        },
        pendingToolCall: phase === 'recover' ? pending : { ...pending, executionState: 'recorded' },
      });
    }
    if (action.type === 'fail') {
      return this.#saveBoundary(snapshot, ownerId, signal, {
        type: 'task.failed',
        reason: action.reason,
        error: {
          code: action.code,
          retryable: false,
          recoveryAction: action.recoveryAction,
          userMessage: action.userMessage,
          evidenceRef: null,
        },
      });
    }
    return this.#saveBoundary(snapshot, ownerId, signal, {
      type: 'task.paused',
      reason: action.reason,
      error: {
        code: action.code ?? 'TransientProviderError',
        retryable: true,
        recoveryAction: action.recoveryAction ?? 'retry',
        userMessage: action.userMessage,
        evidenceRef: null,
      },
      pendingToolCall: { ...pending, executionState: 'may_have_dispatched' },
    });
  }

  async #recordToolResult(
    snapshot: ActiveTaskSnapshot,
    ownerId: string,
    signal: AbortSignal,
    pending: PendingToolCall,
    output: string,
    attachmentIds: readonly string[] = [],
    modelAttachmentIds: readonly string[] | undefined = undefined,
    modelOutput: string | undefined = undefined,
    checkpointEffect: Awaited<ReturnType<ToolRuntimePort['execute']>>['checkpoint'] = undefined,
  ): Promise<ActiveTaskSnapshot> {
    const durableAttachmentIds = [...new Set(attachmentIds)];
    const continuationAttachmentIds = [...new Set(modelAttachmentIds ?? durableAttachmentIds)];
    if (
      durableAttachmentIds.length > 8 ||
      durableAttachmentIds.some((id) => id.length === 0 || id.length > 256) ||
      continuationAttachmentIds.length > 8 ||
      continuationAttachmentIds.some(
        (id) => id.length === 0 || id.length > 256 || !durableAttachmentIds.includes(id),
      )
    ) {
      throw new Error('Tool attachment references are invalid.');
    }
    const completedResult: MaterializedToolResult = {
      taskId: snapshot.task.id,
      runId: snapshot.run.id,
      callId: pending.callId,
      toolName: pending.name,
      argumentsJson: pending.argumentsJson,
      output,
      ...(modelOutput === undefined || modelOutput.length >= output.length ? {} : { modelOutput }),
      attachmentIds: durableAttachmentIds,
      createdAt: this.#dependencies.clock.now(),
    };
    const session = await this.#dependencies.repository.getAgentSession(
      snapshot.task.conversationId,
    );
    const nextSession =
      session?.taskId === snapshot.task.id
        ? {
            ...session,
            items: [
              ...session.items,
              sessionToolResult({
                ...completedResult,
                attachmentIds: continuationAttachmentIds,
              }),
            ],
          }
        : undefined;
    return this.#saveBoundary(snapshot, ownerId, signal, {
      ...(nextSession ? { session: nextSession } : {}),
      type: 'tool.result-recorded',
      reason: `${pending.name}_result_recorded`,
      toolResults: [...snapshot.toolResults, completedResult],
      continuationItems: [
        ...snapshot.checkpoint.continuationItems,
        {
          type: 'function_call_output_ref',
          callId: pending.callId,
          attachmentIds: continuationAttachmentIds,
        },
      ],
      pendingToolCall: null,
      browserToolCallsInAttempt:
        (snapshot.checkpoint.browserToolCallsInAttempt ?? 0) +
        (checkpointEffect?.browserToolCallsInAttemptDelta ?? 0),
      ...(checkpointEffect?.browserTargetTabId === undefined
        ? {}
        : { browserTargetTabId: checkpointEffect.browserTargetTabId }),
    });
  }

  /** Commits every accepted but unconsumed task supplement before the next model request. */
  async #applySupplements(
    snapshot: ActiveTaskSnapshot,
    ownerId: string,
    signal: AbortSignal,
  ): Promise<ActiveTaskSnapshot> {
    snapshot = await this.#refreshCurrentAttempt(snapshot);
    if (!runnableStatuses.has(snapshot.task.status)) return snapshot;
    if (pendingTaskSupplementIds(snapshot.events, snapshot.task.id).size === 0) return snapshot;
    const messages = await this.#dependencies.conversations.listTaskMessages(snapshot.task.id);
    const supplements = selectPendingTaskSupplements(messages, snapshot.events, snapshot.task.id);
    if (supplements.length === 0) return snapshot;

    // Freeze the visible answer into context before starting a supplement's new reply segment.
    // A completion race or worker restart may leave it outside the last committed checkpoint.
    const messagesById = new Map(messages.map((message) => [message.id, message]));
    let previousReply: MessageRecord | undefined;
    for (const event of snapshot.events) {
      if (event.runId !== snapshot.run.id) continue;
      if (event.type === 'supplement.applied' || event.type === 'context.compacted') {
        previousReply = undefined;
      } else if (event.type === 'message.recorded') {
        const message = messagesById.get(event.messageId);
        if (message?.role === 'assistant') previousReply = message;
      }
    }
    const continuationItems = [...snapshot.checkpoint.continuationItems];
    if (
      previousReply !== undefined &&
      previousReply.status !== 'error' &&
      (previousReply.text.length > 0 || previousReply.attachmentIds.length > 0) &&
      !continuationItems.some((item) =>
        item.type === 'message_ref'
          ? item.messageId === previousReply?.id
          : item.type === 'function_call' &&
            item.modelOutputItems?.some(
              (output) =>
                output.type === 'assistant_message_ref' && output.messageId === previousReply?.id,
            ),
      )
    ) {
      if (previousReply.status === 'streaming') {
        await this.#dependencies.conversations.updateMessage({
          ...previousReply,
          status: 'interrupted',
          updatedAt: Math.max(previousReply.updatedAt, this.#dependencies.clock.now()),
        });
      }
      continuationItems.push({
        type: 'message_ref',
        messageId: previousReply.id,
      });
    }

    const appliedSupplements = supplements.slice(0, 100);
    return this.#saveBoundary(snapshot, ownerId, signal, {
      type: 'task.supplements-applied',
      reason: 'user_supplements_applied',
      supplementIds: appliedSupplements.map(({ id }) => id),
      continuationItems: [
        ...continuationItems,
        ...appliedSupplements.map((message): ContinuationItem => ({
          type: 'message_ref',
          messageId: message.id,
        })),
      ],
    });
  }

  /** Returns a just-completed reply to the reusable interrupted state without changing its text. */
  async #interruptReply(task: Task, messageId: string): Promise<void> {
    const messages = await this.#dependencies.conversations.listTaskMessages(task.id);
    const message = messages.find(
      (candidate) =>
        candidate.id === messageId &&
        candidate.taskId === task.id &&
        candidate.kind === 'conversation' &&
        candidate.role === 'assistant',
    );
    if (message === undefined) {
      throw new TaskExecutorError('TASK_STATE_STALE', 'Completed reply message is missing.');
    }
    if (message.status === 'interrupted') return;
    if (message.status !== 'complete') {
      throw new TaskExecutorError('TASK_STATE_STALE', 'Completed reply message is invalid.');
    }
    await this.#dependencies.conversations.updateMessage({
      ...message,
      status: 'interrupted',
      updatedAt: Math.max(message.updatedAt, this.#dependencies.clock.now()),
    });
  }

  /** Converts one safe model failure into its durable task boundary. */
  async #handleFailure(
    snapshot: ActiveTaskSnapshot,
    ownerId: string,
    signal: AbortSignal,
    error: unknown,
    source: string,
  ): Promise<ActiveTaskSnapshot> {
    if (signal.aborted || isAbortError(error)) throw error;
    if (!isProviderError(error)) {
      const inputError = taskInputError(error);
      const inputStage = modelInputPreparationStage(error);
      return this.#saveBoundary(snapshot, ownerId, signal, {
        type: 'task.failed',
        reason:
          source === 'model'
            ? `task_input_preparation_failed${inputStage === null ? '' : `:${inputStage}`}`
            : `${source}_execution_failed`,
        error: inputError,
      });
    }
    if (error.code === 'ABORTED') throw error;
    const taskError = taskErrorFromProvider(error);
    return this.#saveBoundary(snapshot, ownerId, signal, {
      type:
        error.code === 'AUTH'
          ? 'task.auth-required'
          : error.code === 'INVALID_RESPONSE'
            ? 'task.failed'
            : 'task.paused',
      reason:
        error.code === 'AUTH'
          ? `${source}_authentication_required`
          : error.code === 'INVALID_RESPONSE'
            ? `invalid_${source}_response${
                error.invalidResponseStage === null ? '' : `:${error.invalidResponseStage}`
              }`
            : `${source}_retry_required`,
      error: taskError,
    });
  }

  async #loadSnapshot(taskId: TaskId): Promise<ActiveTaskSnapshot> {
    const snapshot = await this.#dependencies.repository.readActiveRuntimeSnapshot(taskId);
    if (snapshot === undefined) {
      throw new TaskExecutorError('TASK_NOT_FOUND', 'Task does not exist.');
    }
    if (snapshot.run.checkpointId === null) {
      throw new TaskExecutorError('CHECKPOINT_NOT_FOUND', 'Task checkpoint is missing.');
    }
    if (snapshot.checkpoint === undefined) {
      throw new TaskExecutorError('CHECKPOINT_NOT_FOUND', 'Task checkpoint is missing.');
    }
    return {
      task: snapshot.task,
      run: snapshot.run,
      checkpoint: snapshot.checkpoint,
      events: snapshot.events,
      toolResults: snapshot.toolResults,
    };
  }

  /** Reloads durable events written during a model turn without crossing attempt boundaries. */
  async #refreshCurrentAttempt(snapshot: ActiveTaskSnapshot): Promise<ActiveTaskSnapshot> {
    const delta = await this.#dependencies.repository.readActiveRuntimeDelta(
      snapshot.task.id,
      snapshot.task.lastEventSequence,
    );
    if (
      delta === undefined ||
      delta.run.id !== snapshot.run.id ||
      delta.checkpoint?.id !== snapshot.checkpoint.id
    ) {
      throw new TaskExecutorError(
        'TASK_STATE_STALE',
        'Task attempt changed while preparing the next model request.',
      );
    }
    return {
      task: delta.task,
      run: delta.run,
      checkpoint: delta.checkpoint,
      events: [...snapshot.events, ...delta.events],
      toolResults: snapshot.toolResults,
    };
  }

  /** A supplement can advance the event sequence while a streamed item is being recorded. */
  async #saveProgress(
    snapshot: ActiveTaskSnapshot,
    ownerId: string,
    signal: AbortSignal,
    input: BoundaryInput & { readonly type: 'task.completed' },
  ): Promise<TaskSnapshot>;
  async #saveProgress(
    snapshot: ActiveTaskSnapshot,
    ownerId: string,
    signal: AbortSignal,
    input: BoundaryInput,
  ): Promise<ActiveTaskSnapshot>;
  async #saveProgress(
    snapshot: ActiveTaskSnapshot,
    ownerId: string,
    signal: AbortSignal,
    input: BoundaryInput,
  ): Promise<TaskSnapshot> {
    return this.#saveBoundary(snapshot, ownerId, signal, input);
  }

  async #saveBoundary(
    snapshot: ActiveTaskSnapshot,
    ownerId: string,
    signal: AbortSignal,
    input: BoundaryInput & { readonly type: 'task.completed' },
  ): Promise<TaskSnapshot>;
  async #saveBoundary(
    snapshot: ActiveTaskSnapshot,
    ownerId: string,
    signal: AbortSignal,
    input: BoundaryInput,
  ): Promise<ActiveTaskSnapshot>;
  async #saveBoundary(
    snapshot: ActiveTaskSnapshot,
    ownerId: string,
    signal: AbortSignal,
    input: BoundaryInput,
  ): Promise<TaskSnapshot> {
    let workingSnapshot = snapshot;
    for (let attempt = 0; ; attempt += 1) {
      throwIfAborted(signal);
      const leaseNow = this.#dependencies.clock.now();
      const renewed = await this.#leases.renew(workingSnapshot.task.id, ownerId, leaseNow);
      if (!renewed) throw new TaskExecutorError('TASK_BUSY', 'Task lease was lost.');
      const current = await this.#refreshCurrentAttempt(workingSnapshot);
      const currentTask = current.task;
      const currentRun = current.run;
      const currentCheckpoint = current.checkpoint;
      if (
        currentTask.latestRunId !== workingSnapshot.run.id ||
        currentRun.checkpointId !== workingSnapshot.checkpoint.id ||
        currentCheckpoint.id !== workingSnapshot.checkpoint.id
      ) {
        throw new TaskExecutorError('TASK_STATE_STALE', 'Task changed during execution.');
      }
      if (!runnableStatuses.has(currentTask.status)) {
        return current;
      }
      const now = Math.max(
        this.#dependencies.clock.now(),
        currentTask.updatedAt,
        currentRun.startedAt,
      );

      const transitioned = transitionTask(currentTask, currentRun, {
        type: input.type,
        at: now,
        reason: input.reason,
        ...(input.error === undefined ? {} : { error: input.error }),
      });
      const nextToolResults = input.hostedTool
        ? [...current.toolResults, input.hostedTool]
        : (input.toolResults ?? current.toolResults);
      const completedCallIds = new Set(current.toolResults.map((result) => result.callId));
      const newResults = nextToolResults.filter((result) => !completedCallIds.has(result.callId));
      const canonicalResults: ToolResult[] = newResults.map((result) => ({
        taskId: result.taskId,
        runId: result.runId,
        callId: result.callId,
        toolName: result.toolName,
        output: result.output,
        ...(result.modelOutput === undefined ? {} : { modelOutput: result.modelOutput }),
        attachmentIds: result.attachmentIds,
        createdAt: result.createdAt,
        ...(result.providerHosted ? { providerHosted: true } : {}),
      }));

      let sequence = currentTask.lastEventSequence;
      const eventBase = () => ({
        id: this.#createId('event'),
        taskId: currentTask.id,
        runId: currentRun.id,
        sequence: (sequence += 1),
        at: now,
      });
      const events: TaskEvent[] = (input.commentary ?? []).map((item) =>
        'text' in item
          ? { ...eventBase(), type: 'assistant.commentary', ...item }
          : { ...eventBase(), type: 'assistant.commentary-linked', ...item },
      );
      if (input.hostedTool) {
        events.push({
          ...eventBase(),
          type: 'tool.call',
          callId: input.hostedTool.callId,
          name: input.hostedTool.toolName,
          argumentsJson: input.hostedTool.argumentsJson,
        });
        events.push({
          ...eventBase(),
          type: 'tool.result',
          callId: input.hostedTool.callId,
        });
      }
      if (input.modelTurn !== undefined) {
        events.push({
          ...eventBase(),
          type: 'model.turn',
          metrics: input.modelTurn,
        });
      }
      if (input.type === 'reasoning.summary-recorded') {
        if (input.reasoningSummary === undefined) {
          throw new TaskExecutorError('TASK_STATE_STALE', 'Reasoning summary is missing.');
        }
        events.push({
          ...eventBase(),
          type: 'reasoning.summary',
          summary: input.reasoningSummary,
        });
      } else if (input.type === 'tool.call-recorded') {
        const pending = input.pendingToolCall;
        if (pending === undefined || pending === null) {
          throw new TaskExecutorError('TASK_STATE_STALE', 'Recorded tool call is missing.');
        }
        events.push({
          ...eventBase(),
          type: 'tool.call',
          callId: pending.callId,
          name: pending.name,
          argumentsJson: pending.argumentsJson,
        });
      } else if (input.type === 'tool.execution-started') {
        const pending = input.pendingToolCall ?? currentCheckpoint.pendingToolCall;
        if (pending === null || pending === undefined) {
          throw new TaskExecutorError('TASK_STATE_STALE', 'Dispatched tool call is missing.');
        }
        events.push({
          ...eventBase(),
          type: 'tool.dispatched',
          callId: pending.callId,
        });
      } else if (input.type === 'tool.result-recorded') {
        const result = newResults.at(-1);
        if (result === undefined) {
          throw new TaskExecutorError('TASK_STATE_STALE', 'Recorded tool result is missing.');
        }
        events.push({
          ...eventBase(),
          type: 'tool.result',
          callId: result.callId,
        });
      } else if (input.type === 'task.supplements-applied') {
        for (const messageId of input.supplementIds ?? []) {
          events.push({
            ...eventBase(),
            type: 'supplement.applied',
            messageId,
          });
        }
      } else if (input.type === 'task.context-compacted') {
        events.push({
          ...eventBase(),
          type: 'context.compacted',
          releasedTextCharacters: 0,
          releasedImages: 0,
        });
      } else if (input.type !== 'assistant.commentary-recorded') {
        events.push({
          ...eventBase(),
          type: 'status.changed',
          taskStatus: transitioned.task.status,
          runStatus: transitioned.run.status,
          reason: input.reason,
          error: input.error ?? transitioned.run.error,
        });
      }
      if (events.length === 0) {
        throw new TaskExecutorError('TASK_STATE_STALE', 'Task boundary produced no event.');
      }

      const { lastModelInputTokens: previousLastModelInputTokens, ...previousCheckpoint } =
        currentCheckpoint;
      const lastModelInputTokens =
        input.lastModelInputTokens === null
          ? undefined
          : (input.lastModelInputTokens ??
            input.modelTurn?.inputTokens ??
            previousLastModelInputTokens);
      const checkpoint: Checkpoint = {
        ...previousCheckpoint,
        continuationItems: input.continuationItems ?? currentCheckpoint.continuationItems,
        pendingToolCall:
          input.pendingToolCall === undefined
            ? currentCheckpoint.pendingToolCall
            : input.pendingToolCall,
        ...(lastModelInputTokens === undefined ? {} : { lastModelInputTokens }),
        browserToolCallsInAttempt:
          input.browserToolCallsInAttempt ?? currentCheckpoint.browserToolCallsInAttempt ?? 0,
        ...(input.browserTargetTabId === undefined
          ? {}
          : { browserTargetTabId: input.browserTargetTabId }),
      };
      const completed = input.type === 'task.completed';
      const task: Task = { ...transitioned.task, lastEventSequence: sequence };
      const run: TaskRun = {
        ...transitioned.run,
        checkpointId: completed ? null : checkpoint.id,
      };
      const leaseGeneration = this.#leases.getGeneration(workingSnapshot.task.id, ownerId);
      if (leaseGeneration === undefined) {
        throw new TaskExecutorError('TASK_BUSY', 'Task lease was lost.');
      }
      try {
        const saved = await this.#dependencies.repository.saveTransition({
          task,
          run,
          events,
          checkpoint,
          expectedLease: { ownerId, generation: leaseGeneration },
          ...(input.session ? { session: input.session } : {}),
          ...(completed
            ? {
                deleteCheckpoint: true,
                followUpFactory: {
                  ids: this.#dependencies.ids,
                  clock: {
                    now: () => Math.max(this.#dependencies.clock.now(), now),
                  },
                },
              }
            : {}),
          ...(canonicalResults.length === 0 ? {} : { toolResults: canonicalResults }),
        });
        return {
          task: saved
            ? {
                ...task,
                lastEventSequence: sequence + saved.sourceEvents.length,
              }
            : task,
          run,
          checkpoint: completed ? null : checkpoint,
          events: [...current.events, ...events, ...(saved?.sourceEvents ?? [])],
          toolResults: nextToolResults,
          ...(saved ? { nextTask: saved.nextTask } : {}),
        };
      } catch (error) {
        if (error instanceof TaskRepositoryBusyError) {
          throw new TaskExecutorError('TASK_BUSY', 'Task lease was lost.');
        }
        if (
          !(error instanceof TaskRepositoryConflictError) ||
          error.code !== 'STALE_BOUNDARY' ||
          attempt >= MAX_STALE_BOUNDARY_RETRIES
        ) {
          throw error;
        }
        workingSnapshot = await this.#refreshCurrentAttempt(current);
        if (!runnableStatuses.has(workingSnapshot.task.status)) {
          return workingSnapshot;
        }
      }
    }
  }

  #createId(prefix: string): string {
    const id = this.#dependencies.ids.create(prefix).trim();
    if (id.length === 0) {
      throw new TaskExecutorError('TASK_STATE_STALE', 'Identifier generation failed.');
    }
    return id;
  }
}
