import type { TaskId } from '../shared/ids';
import type { MessageRecord } from '../tasks/message-types';
import type { RecoveryScanner } from '../tasks/recovery-scanner';
import type {
  ContinueTaskSubmissionInput,
  CreateTaskSubmissionInput,
  TaskCommandPort,
  TaskSnapshot,
  TaskSubmissionPort,
} from '../tasks/task-command-service';
import type { TaskCoordinator } from '../tasks/task-coordinator';
import type {
  CredentialSyncSelection,
  CredentialSyncStatus,
  ProviderModel,
} from '../providers/provider';
import type { AppSettings } from '../persistence/settings-store';
import type { ProviderConfiguration, ProviderRegistry } from '../providers/registry';
import type { ModelProviderPort, ModelRequest } from './model/model-provider';

export type AgentStartInput =
  | { readonly kind: 'create'; readonly submission: CreateTaskSubmissionInput }
  | { readonly kind: 'continue'; readonly submission: ContinueTaskSubmissionInput };

/** Public task lifecycle boundary used by every production adapter outside Agent composition. */
export interface Agent extends ModelProviderPort {
  listModels(signal: AbortSignal, providerId?: string): Promise<readonly ProviderModel[]>;
  getProviderConfiguration(providerId?: string): Promise<ProviderConfiguration>;
  getResolvedSettings(): Promise<AppSettings>;
  readProviderToken(providerId?: string): Promise<string | undefined>;
  saveProviderToken(token: string, providerId?: string): Promise<void>;
  syncProviderToken(selection?: CredentialSyncSelection): Promise<CredentialSyncStatus>;
  start(input: AgentStartInput): Promise<TaskSnapshot>;
  supplement(message: MessageRecord): Promise<void>;
  getSnapshot(taskId: TaskId): Promise<TaskSnapshot>;
  pause(taskId: TaskId): Promise<TaskSnapshot>;
  resume(taskId: TaskId): Promise<TaskSnapshot>;
  retry(taskId: TaskId): Promise<TaskSnapshot>;
  cancel(taskId: TaskId): Promise<TaskSnapshot>;
  clearContext(taskId: TaskId): Promise<TaskSnapshot>;
  recover(): Promise<void>;
  handleBrowserStartup(): Promise<void>;
  dispose(): Promise<void>;
}

export interface AgentFacadeDependencies {
  readonly generation: ModelProviderPort;
  readonly providers: Pick<
    ProviderRegistry,
    'listModels' | 'configuration' | 'resolvedSettings' | 'readToken' | 'saveToken' | 'syncToken'
  >;
  readonly submissions: TaskSubmissionPort;
  readonly commands: Pick<TaskCommandPort, 'getSnapshot' | 'clearContext'>;
  readonly coordinator: Pick<
    TaskCoordinator,
    'schedule' | 'pause' | 'resume' | 'retry' | 'cancel' | 'dispose'
  >;
  readonly recovery: Pick<RecoveryScanner, 'requestRecoveryScan' | 'handleBrowserStartup'>;
}

/** Keeps persistence, scheduling, recovery, and cancellation behind one stable task API. */
export class AgentFacade implements Agent {
  readonly #dependencies: AgentFacadeDependencies;

  constructor(dependencies: AgentFacadeDependencies) {
    this.#dependencies = dependencies;
  }

  listModels(signal: AbortSignal, providerId?: string): Promise<readonly ProviderModel[]> {
    return this.#dependencies.providers.listModels(signal, providerId);
  }

  getProviderConfiguration(providerId?: string): Promise<ProviderConfiguration> {
    return this.#dependencies.providers.configuration(providerId);
  }

  getResolvedSettings(): Promise<AppSettings> {
    return this.#dependencies.providers.resolvedSettings();
  }

  readProviderToken(providerId?: string): Promise<string | undefined> {
    return this.#dependencies.providers.readToken(providerId);
  }

  saveProviderToken(token: string, providerId?: string): Promise<void> {
    return this.#dependencies.providers.saveToken(token, providerId);
  }

  syncProviderToken(selection?: CredentialSyncSelection): Promise<CredentialSyncStatus> {
    return this.#dependencies.providers.syncToken(selection);
  }

  stream(request: ModelRequest, signal: AbortSignal) {
    return this.#dependencies.generation.stream(request, signal);
  }

  /** Persists the complete submission before starting detached execution. */
  async start(input: AgentStartInput): Promise<TaskSnapshot> {
    const snapshot =
      input.kind === 'create'
        ? await this.#dependencies.submissions.createSubmission(input.submission)
        : await this.#dependencies.submissions.continueSubmission(input.submission);
    this.#dependencies.coordinator.schedule(snapshot.task.id, snapshot.run.id);
    return snapshot;
  }

  async supplement(message: MessageRecord): Promise<void> {
    const followUp = await this.#dependencies.submissions.appendSupplement(message);
    if (followUp) this.#dependencies.coordinator.schedule(followUp.taskId, followUp.runId);
  }

  getSnapshot(taskId: TaskId): Promise<TaskSnapshot> {
    return this.#dependencies.commands.getSnapshot(taskId);
  }

  pause(taskId: TaskId): Promise<TaskSnapshot> {
    return this.#dependencies.coordinator.pause(taskId);
  }

  resume(taskId: TaskId): Promise<TaskSnapshot> {
    return this.#dependencies.coordinator.resume(taskId);
  }

  retry(taskId: TaskId): Promise<TaskSnapshot> {
    return this.#dependencies.coordinator.retry(taskId);
  }

  cancel(taskId: TaskId): Promise<TaskSnapshot> {
    return this.#dependencies.coordinator.cancel(taskId);
  }

  clearContext(taskId: TaskId): Promise<TaskSnapshot> {
    return this.#dependencies.commands.clearContext(taskId);
  }

  recover(): Promise<void> {
    return this.#dependencies.recovery.requestRecoveryScan();
  }

  handleBrowserStartup(): Promise<void> {
    return this.#dependencies.recovery.handleBrowserStartup();
  }

  dispose(): Promise<void> {
    return this.#dependencies.coordinator.dispose();
  }
}
