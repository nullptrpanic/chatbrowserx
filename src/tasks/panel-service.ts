import type { AttachmentRepository } from '../persistence/attachment-repository';
import { IMAGE_POLICY } from '../attachments/attachment-policy';
import type { ConversationRepository } from '../persistence/conversation-repository';
import type { CredentialStore } from '../persistence/credential-store';
import {
  normalizeSandboxServerUrl,
  type SettingsStore,
  type AppLanguage,
  type ReasoningEffort,
} from '../persistence/settings-store';
import type {
  PersistedTaskDetailWindow,
  PersistedTaskTimeline,
  TaskRepository,
} from '../persistence/task-repository';
import type {
  PanelConversationSummary,
  PanelEditableSettings,
  PanelMessage,
  PanelSettingsSnapshot,
  PanelSnapshot,
  PanelTask,
} from '../shared/protocol/panel-types';
import type { IdGenerator } from '../shared/ids';
import { bytesToBase64 } from '../shared/base64';
import type { Clock } from '../shared/time';
import type { Agent } from '../agent/agent';
import type { RequestHeadersService } from '../headers/headers-service';
import type { CredentialSyncSelection } from '../providers/provider';
import type { MessageRecord, TaskMessageDraft } from './message-types';
import type { TaskSnapshot } from './task-command-service';
import type { Task } from './task-types';
import { taskGoal } from './task-factory';
import {
  MAX_PANEL_EVENTS,
  MAX_PANEL_MESSAGES,
  MAX_PANEL_SUPPLEMENTS,
  conversationTitle,
  projectPanelTask,
  readMessageSourcePage,
  readWebOrigin,
  supplementQuote,
} from './panel-projection';

const ATTACHMENT_GC_GRACE_MS = 24 * 60 * 60 * 1_000;
const terminalTaskStatuses = new Set<Task['status']>(['completed', 'failed', 'cancelled']);
const previewImageTypes = new Set<string>(IMAGE_POLICY.acceptedMimeTypes);

export interface PanelServiceDependencies {
  readonly conversations: Pick<
    ConversationRepository,
    'listAll' | 'get' | 'listRecentMessages' | 'listTaskMessages' | 'clearConversation'
  >;
  readonly tasks: Pick<
    TaskRepository,
    | 'get'
    | 'listAll'
    | 'listByConversation'
    | 'listEvents'
    | 'readTaskTimelines'
    | 'readTaskDetailWindow'
  >;
  readonly attachments: Pick<
    AttachmentRepository,
    'get' | 'deleteUnreferenced' | 'deleteIfUnreferenced'
  >;
  readonly settings: Pick<SettingsStore, 'get' | 'save'>;
  readonly credentials: Pick<
    CredentialStore,
    'getSandboxToken' | 'setSandboxToken' | 'clearSandboxToken'
  >;
  readonly agent: Pick<
    Agent,
    | 'start'
    | 'supplement'
    | 'cancel'
    | 'listModels'
    | 'getProviderConfiguration'
    | 'readProviderToken'
    | 'saveProviderToken'
    | 'syncProviderToken'
  >;
  readonly tabs: {
    get(tabId: number): Promise<{
      readonly id?: number | undefined;
      readonly title?: string | undefined;
      readonly url?: string | undefined;
      readonly favIconUrl?: string | undefined;
    }>;
  };
  readonly permissions: {
    contains(permissions: { readonly origins: readonly string[] }): Promise<boolean>;
  };
  readonly imagePreview: {
    open(
      tabId: number,
      preview: {
        readonly src: string;
        readonly alt: string;
        readonly language?: 'zh-CN' | 'en' | 'ja' | undefined;
      },
    ): Promise<void>;
  };
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly stateVersion: {
    readonly get: () => number;
    readonly changed: () => void;
  };
  readonly headers?: Pick<RequestHeadersService, 'getSummary'> | undefined;
}

export interface SubmitPanelMessageInput {
  readonly tabId: number;
  readonly conversationId?: string | undefined;
  readonly text: string;
  readonly attachmentIds: readonly string[];
  readonly replyTo?: { readonly messageId: string; readonly taskId: string } | undefined;
}

export interface SupplementPanelMessageInput {
  readonly taskId: string;
  readonly text: string;
  readonly attachmentIds: readonly string[];
}

export interface SavePanelSettingsInput {
  readonly providerId?: string | undefined;
  readonly credentialSource?: 'manual' | 'sandbox' | undefined;
  readonly authPath?: string | undefined;
  readonly model?: string | undefined;
  readonly reasoningEffort: ReasoningEffort;
  readonly systemPrompt: string;
  readonly language: AppLanguage;
  readonly accessToken?: string | undefined;
  readonly sandboxServer?: string | undefined;
  readonly sandboxToken?: string | undefined;
  readonly clearSandboxToken?: boolean | undefined;
}

export class PanelService {
  readonly #dependencies: PanelServiceDependencies;
  #settingsSaveChain: Promise<void> = Promise.resolve();

  /** Creates the sanitized Side Panel query and command boundary. */
  constructor(dependencies: PanelServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** Builds a fresh global-conversation snapshot with current-tab page context. */
  async getSnapshot(tabId: number, conversationId?: string): Promise<PanelSnapshot> {
    const stateVersion = this.#dependencies.stateVersion.get();
    const [tab, conversations, settings, allTasks, headersSummary] = await Promise.all([
      this.#dependencies.tabs.get(tabId),
      this.#dependencies.conversations.listAll(),
      this.#readSettings(),
      this.#dependencies.tasks.listAll(),
      this.#dependencies.headers?.getSummary().catch(() => undefined) ?? Promise.resolve(undefined),
    ]);
    const url = (tab.url ?? '').slice(0, 4_096);
    const webOrigin = readWebOrigin(url);
    const hasPermission =
      webOrigin === null
        ? false
        : await this.#dependencies.permissions
            .contains({ origins: [webOrigin.pattern] })
            .catch(() => false);
    const tasksByConversation = new Map<string, Task[]>();
    for (const task of allTasks) {
      const tasks = tasksByConversation.get(task.conversationId);
      if (tasks === undefined) tasksByConversation.set(task.conversationId, [task]);
      else tasks.push(task);
    }
    const taskLists = conversations.map((conversation) =>
      [...(tasksByConversation.get(conversation.id) ?? [])].sort(
        (left, right) => left.ordinal - right.ordinal || left.id.localeCompare(right.id),
      ),
    );
    const summaries: PanelConversationSummary[] = conversations.map((conversation, index) => {
      const task = taskLists[index]?.at(-1) ?? null;
      return {
        id: conversation.id,
        title: conversation.title,
        tabId: conversation.tabId,
        createdAt: conversation.createdAt,
        updatedAt: conversation.updatedAt,
        taskStatus: task?.status ?? null,
      };
    });
    const requestedIndex =
      conversationId === undefined
        ? -1
        : summaries.findIndex((conversation) => conversation.id === conversationId);
    const selectedIndex = summaries.length === 0 ? -1 : Math.max(0, requestedIndex);
    const selected = selectedIndex < 0 ? null : (conversations[selectedIndex] ?? null);
    const selectedSummary = selectedIndex < 0 ? null : (summaries[selectedIndex] ?? null);
    let selectedTasks = selectedIndex < 0 ? [] : (taskLists[selectedIndex] ?? []);
    let latestTask = selectedTasks.at(-1) ?? null;
    const readMessages = () =>
      selected === null
        ? Promise.resolve([])
        : this.#dependencies.conversations.listRecentMessages(selected.id, MAX_PANEL_MESSAGES);
    let storedMessages = await readMessages();
    const resolveVisibleTasks = (
      tasks: readonly Task[],
      messages_: readonly MessageRecord[],
      latest: Task | null,
    ): Task[] => {
      const ids = new Set(messages_.map((message) => message.taskId));
      if (latest !== null) ids.add(latest.id);
      return tasks.filter((task) => ids.has(task.id));
    };
    let visibleTasks = resolveVisibleTasks(selectedTasks, storedMessages, latestTask);
    let timelines = await this.#dependencies.tasks.readTaskTimelines(
      visibleTasks.map(({ id }) => id),
    );
    let timelineByTaskId = new Map(timelines.map((timeline) => [timeline.task.id, timeline]));
    // Re-read messages, tasks, and timelines if any visible task advanced or a new task committed between transactions.
    if (
      selected !== null &&
      (storedMessages.some((message) => !timelineByTaskId.has(message.taskId)) ||
        visibleTasks.some((task) => {
          const timelineTask = timelineByTaskId.get(task.id)?.task;
          return (
            timelineTask !== undefined &&
            (timelineTask.status !== task.status ||
              timelineTask.lastEventSequence !== task.lastEventSequence)
          );
        }))
    ) {
      const [refreshedMessages, refreshedTasks] = await Promise.all([
        readMessages(),
        this.#dependencies.tasks.listByConversation(selected.id),
      ]);
      storedMessages = refreshedMessages;
      selectedTasks = [...refreshedTasks].sort(
        (left, right) => left.ordinal - right.ordinal || left.id.localeCompare(right.id),
      );
      latestTask = selectedTasks.at(-1) ?? null;
      visibleTasks = resolveVisibleTasks(selectedTasks, storedMessages, latestTask);
      timelines = await this.#dependencies.tasks.readTaskTimelines(
        visibleTasks.map(({ id }) => id),
      );
      timelineByTaskId = new Map(timelines.map((timeline) => [timeline.task.id, timeline]));
      if (selectedSummary !== null && latestTask !== null) {
        summaries[selectedIndex] = {
          ...selectedSummary,
          taskStatus: timelineByTaskId.get(latestTask.id)?.task.status ?? latestTask.status,
        };
      }
    }
    const messages = storedMessages.filter((message) => message.kind === 'conversation');
    const messageRunById = new Map<string, string>();
    const messageSequenceById = new Map<string, number>();
    const replySegmentById = new Map<string, NonNullable<PanelMessage['replySegment']>>();
    const liveSupplementsByTask = new Map<string, NonNullable<PanelTask['liveSupplements']>>();
    const storedById = new Map(storedMessages.map((message) => [message.id, message]));
    for (const timeline of timelines) {
      const { task } = timeline;
      const live = new Map<string, ReturnType<typeof supplementQuote>>();
      const queuedSupplementRuns = new Map<string, string>();
      const segments = new Map<
        string,
        {
          id: string;
          supplements: NonNullable<PanelMessage['replySegment']>['supplements'];
          hasReply: boolean;
        }
      >();
      for (const event of [...timeline.events].sort((a, b) => a.sequence - b.sequence)) {
        if (event.type === 'supplement.queued' || event.type === 'supplement.applied') {
          const supplement = storedById.get(event.messageId);
          if (supplement?.kind !== 'supplement' || supplement.taskId !== task.id) continue;
          // Quotes follow the user's send order, just like execution details. Applying a
          // supplement later must not move it past a reply that arrived while it was queued.
          if (event.type === 'supplement.queued') {
            queuedSupplementRuns.set(event.messageId, event.runId);
          } else if (queuedSupplementRuns.get(event.messageId) === event.runId) {
            continue;
          }
          const quote = supplementQuote(supplement);
          if (event.runId === task.latestRunId) live.set(quote.id, quote);
          const previous = segments.get(event.runId);
          const segment =
            !previous || previous.hasReply
              ? { id: event.messageId, supplements: [], hasReply: false }
              : previous;
          segments.set(event.runId, {
            ...segment,
            supplements: [...segment.supplements, quote].slice(-MAX_PANEL_SUPPLEMENTS),
          });
          continue;
        }
        if (event.type !== 'message.recorded') continue;
        const existing = messageRunById.get(event.messageId);
        if (existing !== undefined && existing !== event.runId) {
          throw new Error('Conversation message has conflicting TaskEvent associations.');
        }
        messageRunById.set(event.messageId, event.runId);
        messageSequenceById.set(event.messageId, event.sequence);
        const segment = segments.get(event.runId);
        if (segment) {
          replySegmentById.set(event.messageId, {
            id: segment.id,
            supplements: segment.supplements,
          });
          const message = storedById.get(event.messageId);
          if (
            message?.role === 'assistant' &&
            (message.status !== 'interrupted' || message.text || message.attachmentIds.length)
          ) {
            segment.hasReply = true;
            for (const { id } of segment.supplements) live.delete(id);
          }
        }
      }
      if (!terminalTaskStatuses.has(task.status)) {
        liveSupplementsByTask.set(task.id, [...live.values()].slice(-MAX_PANEL_SUPPLEMENTS));
      }
    }
    const taskOrdinals = new Map(selectedTasks.map((task) => [task.id, task.ordinal]));
    messages.sort(
      (a, b) =>
        (taskOrdinals.get(a.taskId) ?? 0) - (taskOrdinals.get(b.taskId) ?? 0) ||
        (messageSequenceById.get(a.id) ?? Infinity) - (messageSequenceById.get(b.id) ?? Infinity) ||
        a.createdAt - b.createdAt,
    );
    const panelTasks = visibleTasks.flatMap((task) => {
      const timeline = timelineByTaskId.get(task.id);
      if (timeline === undefined) return [];
      const liveSupplements = liveSupplementsByTask.get(task.id);
      return [
        {
          ...this.#projectTask(timeline, [], 'summary'),
          ...(liveSupplements ? { liveSupplements } : {}),
        },
      ];
    });
    const panelTask =
      latestTask === null ? null : (panelTasks.find((task) => task.id === latestTask.id) ?? null);

    return {
      stateVersion,
      generatedAt: this.#dependencies.clock.now(),
      tab: {
        id: tab.id ?? tabId,
        title: (tab.title ?? '').slice(0, 500),
        url,
        origin: webOrigin?.origin ?? '',
        supported: webOrigin !== null,
        hasPermission,
      },
      conversation: selectedSummary,
      conversations: summaries,
      messages: messages.map((message) => {
        const sourcePage = readMessageSourcePage(message.sourcePage);
        return {
          id: message.id,
          taskId: message.taskId,
          ...(messageRunById.has(message.id) ? { runId: messageRunById.get(message.id) } : {}),
          role: message.role,
          status: message.status,
          ...(message.phase === undefined ? {} : { phase: message.phase }),
          text: message.text,
          attachmentIds: [...message.attachmentIds],
          ...(sourcePage === undefined ? {} : { sourcePage }),
          ...(message.replyTo === undefined ? {} : { replyTo: { ...message.replyTo } }),
          ...(message.role === 'assistant' && replySegmentById.has(message.id)
            ? { replySegment: replySegmentById.get(message.id) }
            : {}),
          createdAt: message.createdAt,
          updatedAt: message.updatedAt,
        };
      }),
      tasks: panelTasks,
      task: panelTask,
      settings,
      ...(headersSummary === undefined ? {} : { headers: headersSummary }),
    };
  }

  /** Returns the cheap process-wide durable-state version used by recovery polling. */
  getStateVersion(): { readonly stateVersion: number } {
    return { stateVersion: this.#dependencies.stateVersion.get() };
  }

  /** Loads result bodies aligned with the retained event window for one expanded task. */
  async getTaskDetails(taskId: string): Promise<PanelTask> {
    const normalizedTaskId = taskId.trim();
    if (normalizedTaskId.length === 0 || normalizedTaskId.length > 256) {
      throw new Error('Task detail request is invalid.');
    }
    const window = await this.#dependencies.tasks.readTaskDetailWindow(
      normalizedTaskId,
      MAX_PANEL_EVENTS,
    );
    if (window === undefined) throw new Error('Task details are unavailable.');
    const messages = await this.#dependencies.conversations.listTaskMessages(window.task.id);
    return this.#projectTask(window, messages, 'full');
  }

  /** Persists a user message before creating and scheduling its recoverable browser task. */
  async submit(input: SubmitPanelMessageInput): Promise<TaskSnapshot> {
    if (!Number.isInteger(input.tabId) || input.tabId < 0) throw new Error('Tab is invalid.');
    const text = input.text.trim();
    const attachmentIds = [...new Set(input.attachmentIds.map((id) => id.trim()))];
    if (text.length > 20_000 || (text.length === 0 && attachmentIds.length === 0)) {
      throw new Error('Message content is invalid.');
    }
    if (
      attachmentIds.length > IMAGE_POLICY.maxCount ||
      attachmentIds.some((id) => id.length === 0 || id.length > 256)
    ) {
      throw new Error('Message attachments are invalid.');
    }

    const sourceTab = await this.#dependencies.tabs.get(input.tabId);
    const sourcePage = readMessageSourcePage({
      title: sourceTab.title ?? '',
      url: sourceTab.url ?? '',
      favIconUrl: sourceTab.favIconUrl ?? null,
    });
    const now = this.#dependencies.clock.now();
    let latestTask: Task | undefined;
    const conversation =
      input.conversationId === undefined
        ? {
            id: this.#createId('conversation'),
            tabId: input.tabId,
            title: conversationTitle(text, attachmentIds.length > 0),
            createdAt: now,
            updatedAt: now,
          }
        : await this.#dependencies.conversations.get(input.conversationId);
    if (conversation === undefined) {
      throw new Error('Conversation is unavailable.');
    }
    const replyTo =
      input.replyTo === undefined
        ? undefined
        : await this.#readReplyReference(conversation.id, input.replyTo);
    if (input.conversationId !== undefined) {
      latestTask = (await this.#dependencies.tasks.listByConversation(conversation.id)).at(-1);
    }
    const message: TaskMessageDraft = {
      id: this.#createId('message'),
      kind: 'conversation',
      conversationId: conversation.id,
      role: 'user',
      status: 'complete',
      text,
      attachmentIds,
      ...(sourcePage === undefined ? {} : { sourceTabId: input.tabId, sourcePage }),
      ...(replyTo === undefined ? {} : { replyTo }),
      createdAt: now,
      updatedAt: now,
    };
    const goal = taskGoal(text);
    if (
      latestTask !== undefined &&
      (latestTask.status === 'cancelled' || latestTask.status === 'failed')
    ) {
      const contextWasCleared = (await this.#dependencies.tasks.listEvents(latestTask.id)).some(
        (event) => event.type === 'context.cleared',
      );
      if (!contextWasCleared) {
        return this.#dependencies.agent.start({
          kind: 'continue',
          submission: {
            sourceTaskId: latestTask.id,
            tabId: input.tabId,
            conversation,
            message,
          },
        });
      }
    }
    return this.#dependencies.agent.start({
      kind: 'create',
      submission: {
        conversation,
        createConversation: input.conversationId === undefined,
        conversationId: conversation.id,
        tabId: input.tabId,
        goal,
        message,
      },
    });
  }

  /** Resolves one client-supplied lookup hint to a bounded canonical message quote reference. */
  async #readReplyReference(
    conversationId: string,
    input: { readonly messageId: string; readonly taskId: string },
  ): Promise<NonNullable<MessageRecord['replyTo']>> {
    const messageId = input.messageId.trim();
    const taskId = input.taskId.trim();
    if (
      messageId.length === 0 ||
      messageId.length > 256 ||
      taskId.length === 0 ||
      taskId.length > 256
    ) {
      throw new Error('Reply target is invalid.');
    }
    const target = (await this.#dependencies.conversations.listTaskMessages(taskId)).find(
      (message) => message.id === messageId,
    );
    if (
      target === undefined ||
      target.taskId !== taskId ||
      target.conversationId !== conversationId ||
      target.kind !== 'conversation' ||
      (target.role !== 'assistant' && target.role !== 'user') ||
      target.status === 'streaming' ||
      (target.text.length === 0 && target.attachmentIds.length === 0)
    ) {
      throw new Error('Reply target is unavailable.');
    }
    return {
      messageId: target.id,
      taskId: target.taskId,
      role: target.role,
      excerpt: target.text.slice(0, 1_000),
      attachmentCount: target.attachmentIds.length,
      createdAt: target.createdAt,
    };
  }

  /** Persists additional text or images for the next safe loop boundary of a running task. */
  async supplement(
    input: SupplementPanelMessageInput,
  ): Promise<{ readonly accepted: true; readonly id: string }> {
    const taskId = input.taskId.trim();
    const text = input.text.trim();
    const attachmentIds = [...new Set(input.attachmentIds.map((id) => id.trim()))];
    if (
      taskId.length === 0 ||
      taskId.length > 256 ||
      text.length > 20_000 ||
      (text.length === 0 && attachmentIds.length === 0) ||
      attachmentIds.length > IMAGE_POLICY.maxCount ||
      attachmentIds.some((id) => id.length === 0 || id.length > 256)
    ) {
      throw new Error('Supplement content is invalid.');
    }
    const task = await this.#dependencies.tasks.get(taskId);
    if (task === undefined) {
      throw new Error('Supplement task is unavailable.');
    }

    const now = this.#dependencies.clock.now();
    const message: MessageRecord = {
      id: this.#createId('supplement'),
      kind: 'supplement',
      conversationId: task.conversationId,
      taskId: task.id,
      role: 'user',
      status: 'complete',
      text,
      attachmentIds,
      createdAt: now,
      updatedAt: now,
    };
    await this.#dependencies.agent.supplement(message);
    return { accepted: true, id: message.id };
  }

  /** Opens one validated persisted image in the current page's full-viewport overlay. */
  async openImagePreview(tabId: number, attachmentId: string): Promise<{ readonly opened: true }> {
    if (!Number.isInteger(tabId) || tabId < 0 || attachmentId.trim().length === 0) {
      throw new Error('Image preview request is invalid.');
    }
    const attachment = await this.#dependencies.attachments.get(attachmentId);
    const mimeType = attachment?.mimeType.toLowerCase() ?? '';
    const blobType = attachment?.blob.type.toLowerCase() ?? '';
    if (
      attachment === undefined ||
      !previewImageTypes.has(mimeType) ||
      attachment.byteSize <= 0 ||
      attachment.byteSize > IMAGE_POLICY.maxBytesPerImage ||
      attachment.byteSize !== attachment.blob.size ||
      (blobType.length > 0 && blobType !== mimeType)
    ) {
      throw new Error('Image preview attachment is invalid.');
    }
    const [bytes, appSettings] = await Promise.all([
      attachment.blob.arrayBuffer().then((buffer) => new Uint8Array(buffer)),
      this.#dependencies.settings.get().catch(() => null),
    ]);
    const language =
      appSettings !== null && appSettings.language !== 'system' ? appSettings.language : undefined;
    await this.#dependencies.imagePreview.open(tabId, {
      src: `data:${mimeType};base64,${bytesToBase64(bytes)}`,
      alt: (attachment.fileName ?? 'Image preview').slice(0, 500),
      ...(language === undefined ? {} : { language }),
    });
    return { opened: true };
  }

  /** Stops unfinished work, deletes the complete conversation aggregate, then runs safe GC. */
  async clearConversation(
    conversationId: string,
  ): Promise<{ readonly deletedAttachments: number }> {
    const tasks = await this.#dependencies.tasks.listByConversation(conversationId);
    for (const task of tasks) {
      if (!terminalTaskStatuses.has(task.status)) {
        await this.#dependencies.agent.cancel(task.id);
      }
    }
    const releasedAttachmentIds =
      (await this.#dependencies.conversations.clearConversation(conversationId)) ?? [];
    const immediateDeleted =
      releasedAttachmentIds.length > 0 && this.#dependencies.attachments.deleteIfUnreferenced
        ? await this.#dependencies.attachments.deleteIfUnreferenced(releasedAttachmentIds)
        : 0;
    const graceDeleted = await this.#dependencies.attachments.deleteUnreferenced(
      this.#dependencies.clock.now() - ATTACHMENT_GC_GRACE_MS,
    );
    return { deletedAttachments: immediateDeleted + graceDeleted };
  }

  /** Saves non-secret settings and only credential fields explicitly supplied by the trusted UI. */
  async saveSettings(input: SavePanelSettingsInput): Promise<PanelSettingsSnapshot> {
    const previous = this.#settingsSaveChain;
    let release!: () => void;
    this.#settingsSaveChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await this.#saveSettingsSerialized(input);
    } finally {
      release();
    }
  }

  async #saveSettingsSerialized(input: SavePanelSettingsInput): Promise<PanelSettingsSnapshot> {
    const [current, currentConfig] = await Promise.all([
      this.#dependencies.settings.get(),
      this.#dependencies.agent.getProviderConfiguration().catch(() => undefined),
    ]);
    let currentSandboxServer = current.sandboxServer ?? '';
    try {
      currentSandboxServer = normalizeSandboxServerUrl(currentSandboxServer);
    } catch {
      currentSandboxServer = current.sandboxServer ?? '';
    }
    const sandboxServer = normalizeSandboxServerUrl(input.sandboxServer ?? currentSandboxServer);
    const sandboxServerChanged = sandboxServer !== currentSandboxServer;
    const providerId = input.providerId ?? current.providerId ?? '';
    const targetProvider = currentConfig?.providers.find((provider) => provider.id === providerId);
    const sandboxAllowed = targetProvider?.supportsSandboxSync !== false;

    // Update or unbind the Sandbox token before updating sandboxServer so no concurrent
    // probe can pair a new origin with an old token (or vice versa).
    if (sandboxServer.length === 0) {
      if (sandboxServerChanged || input.clearSandboxToken === true) {
        await this.#dependencies.credentials.clearSandboxToken();
      }
    } else if (input.sandboxToken !== undefined) {
      await this.#dependencies.credentials.setSandboxToken(input.sandboxToken, sandboxServer);
    } else if (sandboxServerChanged || input.clearSandboxToken === true) {
      await this.#dependencies.credentials.clearSandboxToken();
    }

    if (input.accessToken !== undefined) {
      await this.#dependencies.agent.saveProviderToken(input.accessToken, providerId || undefined);
    }

    await this.#dependencies.settings.save({
      ...current,
      providerId,
      model: input.model ?? current.model,
      reasoningEffort: input.reasoningEffort,
      systemPrompt: input.systemPrompt,
      language: input.language,
      sandboxServer,
      credentialSource: sandboxAllowed
        ? (input.credentialSource ?? current.credentialSource ?? 'manual')
        : 'manual',
      authPath: sandboxAllowed ? (input.authPath ?? current.authPath ?? '') : '',
    });
    this.#dependencies.stateVersion.changed();
    return this.#readSettings();
  }

  /** Reads editable settings, including credentials, only for the explicit trusted UI query. */
  async getSettings(providerId?: string): Promise<PanelEditableSettings> {
    const targetProviderId = providerId?.trim() || undefined;
    const settings = await this.#dependencies.settings.get();
    const sandboxServer = settings.sandboxServer ?? '';
    const [accessToken, sandboxToken, catalog] = await Promise.all([
      targetProviderId === undefined
        ? this.#dependencies.agent.readProviderToken()
        : this.#dependencies.agent.readProviderToken(targetProviderId),
      this.#dependencies.credentials.getSandboxToken(sandboxServer || undefined),
      (targetProviderId === undefined
        ? this.#dependencies.agent.listModels(AbortSignal.timeout(15_000))
        : this.#dependencies.agent.listModels(AbortSignal.timeout(15_000), targetProviderId)
      )
        .then((models) => ({ models, modelDiscoveryFailed: false }))
        .catch(() => ({ models: [], modelDiscoveryFailed: true })),
    ]);
    const configuration =
      targetProviderId === undefined
        ? await this.#dependencies.agent.getProviderConfiguration()
        : await this.#dependencies.agent.getProviderConfiguration(targetProviderId);
    return {
      ...settings,
      ...configuration,
      ...catalog,
      sandboxServer,
      accessToken: accessToken ?? '',
      sandboxToken: sandboxToken ?? '',
    };
  }

  /** Refreshes credentials through the agent for trusted UI requests. */
  async syncProviderToken(selection?: CredentialSyncSelection) {
    const status = await this.#dependencies.agent.syncProviderToken(selection);
    if (status !== 'idle') this.#dependencies.stateVersion.changed();
    return status;
  }

  /** Projects permanent task facts without reading or inferring from a runtime Checkpoint. */
  #projectTask(
    archive: PersistedTaskTimeline | PersistedTaskDetailWindow,
    messages: readonly MessageRecord[],
    detailLevel: 'summary' | 'full',
  ): PanelTask {
    return projectPanelTask(archive, messages, detailLevel);
  }

  /** Reads persisted app settings plus credential-presence booleans without exposing their values. */
  async #readSettings(): Promise<PanelSettingsSnapshot> {
    const settings = await this.#dependencies.settings.get();
    const sandboxServer = settings.sandboxServer ?? '';
    const [configuration, sandboxToken] = await Promise.all([
      this.#dependencies.agent.getProviderConfiguration(),
      this.#dependencies.credentials
        .getSandboxToken(sandboxServer || undefined)
        .catch(() => undefined),
    ]);
    return {
      ...settings,
      ...configuration,
      sandboxServer,
      hasSandboxToken: sandboxToken !== undefined,
    };
  }

  /** Requests one stable nonblank identifier from the injected generator. */
  #createId(prefix: string): string {
    const id = this.#dependencies.ids.create(prefix).trim();
    if (id.length === 0) throw new Error('Panel identifier generation failed.');
    return id;
  }
}
