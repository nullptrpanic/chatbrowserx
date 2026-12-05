import type { RuntimePort } from '../../platform/chrome/runtime-port';
import type { CredentialSyncSelection } from '../../providers/provider';
import type {
  PanelEditableSettings,
  PanelMessageSourcePage,
  PanelSnapshot,
  PanelSettingsSnapshot,
  PanelTask,
} from '../../shared/protocol/panel-types';
import { PROTOCOL_VERSION, type ExtensionMessage } from '../../shared/protocol/message-types';
import type { SavePanelSettingsInput } from '../../tasks/panel-service';
import type { RequestHeadersState } from '../../headers/header-types';
import {
  credentialSyncStatusSchema,
  parsePanelEditableSettings,
  parsePanelSettings,
  parsePanelSnapshot,
  parsePanelTaskDetails,
  parseRequestHeadersState,
} from './panel-state';

export type PanelConnectionStatus = 'idle' | 'loading' | 'ready' | 'error';
export type SandboxConsoleConnectionStatus = 'checking' | 'connected' | 'unavailable';

export interface PanelClientState {
  readonly status: PanelConnectionStatus;
  readonly snapshot: PanelSnapshot | null;
  readonly error: string | null;
  readonly activeConversationId: string | null | undefined;
  readonly conversationRevision: number;
  readonly sandboxConsoleUrl: string | null;
  readonly sandboxConsoleStatus: SandboxConsoleConnectionStatus;
  readonly regionTranslationActive: boolean;
}

export interface PanelEnvironment {
  getActiveTab(): Promise<Pick<PanelSnapshot['tab'], 'id' | 'title' | 'url'> | null>;
  openSourcePage?(source: PanelMessageSourcePage): Promise<void>;
  openSandboxConsole?(url: string): Promise<void>;
  openImagePreviewTab?(attachmentId: string): Promise<void>;
}

export interface PanelClientOptions {
  readonly pollIntervalMs?: number;
}

type PanelListener = () => void;

function snapshotVersion(snapshot: PanelSnapshot | null): number {
  return snapshot?.stateVersion ?? -1;
}

function mergeTaskDetails(summary: PanelTask, details: PanelTask): PanelTask {
  // A detail-only read can see completion before the matching final message is in the panel.
  const latest =
    details.sequence > summary.sequence && details.status !== 'completed' ? details : summary;
  return {
    ...latest,
    liveSupplements: summary.liveSupplements,
    detailLevel: details.sequence >= summary.sequence ? 'full' : 'summary',
    events: details.events,
    toolResults: details.toolResults,
    supplements: details.supplements,
  };
}

function readStateVersion(value: unknown): number | null {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('stateVersion' in value) ||
    typeof value.stateVersion !== 'number' ||
    !Number.isSafeInteger(value.stateVersion) ||
    value.stateVersion < 0
  ) {
    return null;
  }
  return value.stateVersion;
}

function readPushedStateVersion(value: unknown): number | null {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('version' in value) ||
    value.version !== PROTOCOL_VERSION ||
    !('type' in value) ||
    value.type !== 'panel.stateChanged'
  ) {
    return null;
  }
  return readStateVersion(value);
}

interface LiveStreamDraft {
  readonly conversationId: string;
  readonly taskId: string;
  readonly runId: string;
  readonly messageId?: string | undefined;
  readonly text?: string | undefined;
  readonly reasoningSummary?: string | undefined;
  readonly done?: boolean | undefined;
}

function readPushedStreamDraft(value: unknown): LiveStreamDraft | null {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('version' in value) ||
    value.version !== PROTOCOL_VERSION ||
    !('type' in value) ||
    value.type !== 'panel.streamDraft'
  ) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.conversationId !== 'string' ||
    record.conversationId.length === 0 ||
    record.conversationId.length > 256 ||
    typeof record.taskId !== 'string' ||
    record.taskId.length === 0 ||
    record.taskId.length > 256 ||
    typeof record.runId !== 'string' ||
    record.runId.length === 0 ||
    record.runId.length > 256
  ) {
    return null;
  }
  const messageId =
    typeof record.messageId === 'string' &&
    record.messageId.length > 0 &&
    record.messageId.length <= 256
      ? record.messageId
      : undefined;
  const text =
    typeof record.text === 'string' && record.text.length <= 200_000 ? record.text : undefined;
  const reasoningSummary =
    typeof record.reasoningSummary === 'string' && record.reasoningSummary.length <= 20_000
      ? record.reasoningSummary
      : undefined;
  const done = record.done === true ? true : undefined;
  return {
    conversationId: record.conversationId,
    taskId: record.taskId,
    runId: record.runId,
    ...(messageId === undefined ? {} : { messageId }),
    ...(text === undefined ? {} : { text }),
    ...(reasoningSummary === undefined ? {} : { reasoningSummary }),
    ...(done === undefined ? {} : { done }),
  };
}

function readSandboxConsoleUrl(value: unknown): string | null {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('url' in value) ||
    typeof value.url !== 'string' ||
    value.url.length === 0 ||
    value.url.length > 2_048
  ) {
    return null;
  }
  try {
    const protocol = new URL(value.url).protocol;
    return protocol === 'http:' || protocol === 'https:' ? value.url : null;
  } catch {
    return null;
  }
}

/** Creates one cryptographically unique runtime request identifier. */
function requestId(): string {
  return `panel_${crypto.randomUUID()}`;
}

/** Creates the production Chrome tab boundary for the Side Panel. */
export function createChromePanelEnvironment(): PanelEnvironment {
  return {
    async getActiveTab() {
      const [tab] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      return tab?.id === undefined
        ? null
        : {
            id: tab.id,
            title: (tab.title ?? '').slice(0, 500),
            url: (tab.url ?? '').slice(0, 4_096),
          };
    },
    async openSourcePage(source) {
      await chrome.tabs.create({ url: source.url, active: true });
    },
    async openSandboxConsole(url) {
      await chrome.tabs.create({ url, active: true });
    },
    async openImagePreviewTab(attachmentId) {
      const url = chrome.runtime.getURL(
        `src/entries/image-preview/index.html#${encodeURIComponent(attachmentId)}`,
      );
      await chrome.tabs.create({ url, active: true });
    },
  };
}

export class PanelClient {
  readonly #runtime: RuntimePort;
  readonly #environment: PanelEnvironment;
  readonly #pollIntervalMs: number;
  readonly #listeners = new Set<PanelListener>();
  #state: PanelClientState = {
    status: 'idle',
    snapshot: null,
    error: null,
    activeConversationId: undefined,
    conversationRevision: 0,
    sandboxConsoleUrl: null,
    sandboxConsoleStatus: 'checking',
    regionTranslationActive: false,
  };
  #tabId: number | null = null;
  #generation = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #unsubscribeRuntime: (() => void) | null = null;
  #notificationRefresh: Promise<void> | null = null;
  #sandboxConsoleRefresh: Promise<void> | null = null;
  #translationRefresh: Promise<void> | null = null;
  #translationRevision = 0;
  #requestedStateVersion = -1;
  #disposed = false;
  #featuresEnsuredKey: string | null = null;
  #liveDraft: LiveStreamDraft | null = null;
  readonly #detailedTasks = new Map<string, NonNullable<PanelSnapshot['task']>>();
  readonly #taskDetailLoads = new Map<string, Promise<void>>();
  readonly #taskDetailTargets = new Map<string, number>();

  /** Creates a full-snapshot polling client resilient to MV3 worker and UI reconnection. */
  constructor(
    runtime: RuntimePort,
    environment: PanelEnvironment,
    options: PanelClientOptions = {},
  ) {
    this.#runtime = runtime;
    this.#environment = environment;
    this.#pollIntervalMs = Math.max(250, options.pollIntervalMs ?? 5_000);
  }

  /** Returns the immutable external-store snapshot consumed through useSyncExternalStore. */
  getSnapshot = (): PanelClientState => this.#state;

  /** Subscribes one React external-store listener and returns its idempotent cleanup callback. */
  subscribe = (listener: PanelListener): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** Connects to the active tab, requests recovery, loads state, and begins bounded polling. */
  async connect(): Promise<void> {
    this.#disposed = false;
    this.#unsubscribeRuntime ??= this.#runtime.subscribe?.(this.#handleRuntimeNotification) ?? null;
    this.#setState({ ...this.#state, status: 'loading', error: null });
    await this.#send({
      version: PROTOCOL_VERSION,
      requestId: requestId(),
      type: 'system.ping',
      payload: {},
    }).catch(() => undefined);
    await this.refresh();
    this.#queueSandboxConsoleRefresh();
    this.#queueTranslationRefresh();
    this.#schedulePoll();
  }

  /** Loads the latest full snapshot and ignores responses superseded by a newer tab/request. */
  async refresh(): Promise<void> {
    const generation = ++this.#generation;
    try {
      const activeTab = await this.#environment.getActiveTab();
      if (this.#disposed || generation !== this.#generation) return;
      if (activeTab === null) throw new Error('No active browser tab is available.');
      if (this.#tabId !== activeTab.id) {
        this.#tabId = activeTab.id;
        this.#translationRevision++;
        this.#setState({ ...this.#state, regionTranslationActive: false });
      }
      const requestedId = this.#state.activeConversationId;
      const data = await this.#send({
        version: PROTOCOL_VERSION,
        requestId: requestId(),
        type: 'panel.getSnapshot',
        payload: {
          tabId: activeTab.id,
          ...(typeof requestedId === 'string' ? { conversationId: requestedId } : {}),
        },
      });
      if (this.#disposed || generation !== this.#generation) return;
      const activeConversationId = this.#state.activeConversationId;
      let snapshot = this.#applyLiveDraft(this.#mergeDetailedTasks(parsePanelSnapshot(data)), true);
      if (activeConversationId === null) {
        snapshot = {
          ...snapshot,
          conversation: null,
          messages: [],
          tasks: [],
          task: null,
        };
      }
      const previousId = this.#selectedConversationId();
      const selectionChanged =
        typeof previousId === 'string' && previousId !== snapshot.conversation?.id;
      this.#setState({
        status: 'ready',
        snapshot,
        error: null,
        conversationRevision: this.#state.conversationRevision + (selectionChanged ? 1 : 0),
        sandboxConsoleUrl: this.#state.sandboxConsoleUrl,
        sandboxConsoleStatus: this.#state.sandboxConsoleStatus,
        regionTranslationActive: this.#state.regionTranslationActive,
        activeConversationId:
          activeConversationId === undefined
            ? undefined
            : activeConversationId === null
              ? null
              : (snapshot.conversation?.id ?? undefined),
      });
      if (!snapshot.tab.hasPermission) {
        this.#featuresEnsuredKey = null;
      } else {
        const featureKey = `${String(snapshot.tab.id)}:${snapshot.tab.url}`;
        if (this.#featuresEnsuredKey !== featureKey) {
          this.#featuresEnsuredKey = featureKey;
          void this.#ensurePageFeatures(snapshot.tab.id).catch(() => {
            if (this.#featuresEnsuredKey === featureKey) this.#featuresEnsuredKey = null;
          });
        }
      }
    } catch {
      if (this.#disposed || generation !== this.#generation) return;
      this.#setState({
        ...this.#state,
        status: 'error',
        error: 'PANEL_UNAVAILABLE',
      });
    }
  }

  /** Switches to an existing global conversation and refreshes its full durable state. */
  async selectConversation(conversationId: string): Promise<void> {
    const selectionChanged = conversationId !== this.#selectedConversationId();
    if (selectionChanged) this.#liveDraft = null;
    this.#setState({
      ...this.#state,
      activeConversationId: conversationId,
      conversationRevision: this.#state.conversationRevision + (selectionChanged ? 1 : 0),
    });
    await this.refresh();
  }

  /** Loads and caches the complete persisted execution detail for one expanded task card. */
  loadTaskDetails(taskId: string): Promise<void> {
    const visibleTask = this.#state.snapshot?.tasks.find((task) => task.id === taskId);
    if (visibleTask !== undefined) {
      this.#taskDetailTargets.set(
        taskId,
        Math.max(this.#taskDetailTargets.get(taskId) ?? 0, visibleTask.sequence),
      );
    }
    const existing = this.#taskDetailLoads.get(taskId);
    if (existing !== undefined) return existing;
    const loading = this.#loadTaskDetailsThroughTarget(taskId).finally(() => {
      if (this.#taskDetailLoads.get(taskId) === loading) this.#taskDetailLoads.delete(taskId);
      this.#taskDetailTargets.delete(taskId);
    });
    this.#taskDetailLoads.set(taskId, loading);
    return loading;
  }

  /** Starts a clean local draft while retaining the history list from the latest snapshot. */
  newConversation(): void {
    this.#liveDraft = null;
    this.#detailedTasks.clear();
    const snapshot = this.#state.snapshot;
    // The initial read still supplies the tab, settings, and history for an empty draft.
    if (snapshot !== null) this.#generation++;
    this.#setState({
      ...this.#state,
      activeConversationId: null,
      conversationRevision: this.#state.conversationRevision + 1,
      snapshot:
        snapshot === null
          ? null
          : {
              ...snapshot,
              conversation: null,
              messages: [],
              tasks: [],
              task: null,
            },
    });
  }

  /** Submits one text/image goal and activates the newly created durable conversation if needed. */
  async submit(
    text: string,
    attachmentIds: readonly string[],
    replyTo?: { readonly messageId: string; readonly taskId: string },
  ): Promise<void> {
    const revision = this.#state.conversationRevision;
    const submissionConversationId = this.#selectedConversationId();
    const activeTab = await this.#environment.getActiveTab();
    if (activeTab === null) throw new Error('No active browser tab is available.');
    const tabId = activeTab.id;
    if (this.#tabId !== tabId) {
      this.#tabId = tabId;
      this.#translationRevision++;
      this.#setState({ ...this.#state, regionTranslationActive: false });
    }
    const data = await this.#send({
      version: PROTOCOL_VERSION,
      requestId: requestId(),
      type: 'chat.submit',
      payload: {
        tabId,
        ...(typeof submissionConversationId === 'string'
          ? { conversationId: submissionConversationId }
          : {}),
        text,
        attachmentIds,
        ...(replyTo === undefined ? {} : { replyTo }),
      },
    });
    if (
      revision === this.#state.conversationRevision &&
      typeof data === 'object' &&
      data !== null &&
      'task' in data &&
      typeof data.task === 'object' &&
      data.task !== null &&
      'conversationId' in data.task &&
      typeof data.task.conversationId === 'string'
    ) {
      this.#state = {
        ...this.#state,
        activeConversationId: data.task.conversationId,
      };
    }
    await this.refresh();
  }

  /** Queues text or images for the next safe Agent Loop boundary of the running task. */
  async supplement(text: string, attachmentIds: readonly string[]): Promise<void> {
    const taskId = this.#state.snapshot?.task?.id;
    if (taskId === undefined) throw new Error('No active task is available for supplementation.');
    await this.#send({
      version: PROTOCOL_VERSION,
      requestId: requestId(),
      type: 'chat.supplement',
      payload: { taskId, text, attachmentIds },
    });
    await this.refresh();
  }

  /** Toggles only the currently visible page, without touching the chat draft or task state. */
  async toggleRegionTranslation(): Promise<void> {
    const tab = await this.#environment.getActiveTab();
    if (!tab) throw new Error('TAB_NOT_VISIBLE');
    const revision = ++this.#translationRevision;
    const data = await this.#send({
      version: PROTOCOL_VERSION,
      requestId: requestId(),
      type: 'translation.toggle',
      payload: { tabId: tab.id },
    });
    if (!this.#disposed && revision === this.#translationRevision && tab.id === this.#tabId) {
      this.#setState({
        ...this.#state,
        regionTranslationActive: this.#readTranslationActive(data),
      });
    }
  }

  /** Captures a viewport or selected region and returns its new attachment identifier. */
  async captureScreenshot(mode: 'viewport' | 'region'): Promise<string | null> {
    const activeTab = await this.#environment.getActiveTab();
    if (activeTab === null) throw new Error('TAB_NOT_VISIBLE');
    const data = await this.#send({
      version: PROTOCOL_VERSION,
      requestId: requestId(),
      type: 'screenshot.capture',
      payload: { tabId: activeTab.id, mode },
    });
    if (data === null) return null;
    if (typeof data !== 'object' || !('id' in data) || typeof data.id !== 'string') {
      throw new Error('Screenshot response is invalid.');
    }
    return data.id;
  }

  /** Opens an attachment across the active web page, falling back to a full browser preview tab. */
  async openImagePreview(attachmentId: string): Promise<boolean> {
    try {
      const activeTab = await this.#environment.getActiveTab();
      if (activeTab !== null) {
        const data = await this.#send({
          version: PROTOCOL_VERSION,
          requestId: requestId(),
          type: 'image.preview.open',
          payload: { tabId: activeTab.id, attachmentId },
        });
        if (typeof data === 'object' && data !== null && 'opened' in data && data.opened === true) {
          return true;
        }
      }
    } catch {
      // Fall through to a dedicated full-window preview tab when page injection is unavailable.
    }
    if (this.#environment.openImagePreviewTab !== undefined) {
      try {
        await this.#environment.openImagePreviewTab(attachmentId);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  /** Opens the immutable URL captured when one user message was submitted. */
  async openSourcePage(source: PanelMessageSourcePage): Promise<void> {
    if (this.#environment.openSourcePage === undefined) return;
    await this.#environment.openSourcePage(source);
  }

  /** Opens the current ephemeral Sandbox console link without persisting it in panel data. */
  async openSandboxConsole(): Promise<void> {
    const url = this.#state.sandboxConsoleUrl;
    if (url === null || this.#environment.openSandboxConsole === undefined) return;
    await this.#environment.openSandboxConsole(url);
  }

  /** Ensures page commands are installed on one already-authorized tab. */
  async #ensurePageFeatures(tabId: number): Promise<void> {
    await this.#send({
      version: PROTOCOL_VERSION,
      requestId: requestId(),
      type: 'page.features.ensure',
      payload: { tabId },
    });
  }

  /** Loads credential-bearing settings only when the trusted settings screen requests them. */
  async getSettings(providerId?: string): Promise<PanelEditableSettings> {
    const data = await this.#send({
      version: PROTOCOL_VERSION,
      requestId: requestId(),
      type: 'settings.get',
      payload: providerId ? { providerId } : {},
    });
    return parsePanelEditableSettings(data);
  }

  async syncProviderToken(selection: CredentialSyncSelection) {
    const data = await this.#send({
      version: PROTOCOL_VERSION,
      requestId: requestId(),
      type: 'settings.syncProviderToken',
      payload: selection,
    });
    return credentialSyncStatusSchema.parse(data);
  }

  /** Persists trusted settings fields and refreshes the sanitized settings projection. */
  async saveSettings(input: SavePanelSettingsInput): Promise<PanelSettingsSnapshot> {
    const data = await this.#send({
      version: PROTOCOL_VERSION,
      requestId: requestId(),
      type: 'settings.save',
      payload: input,
    });
    await this.refresh();
    return parsePanelSettings(data);
  }

  /** Loads full request-header profiles when the trusted headers screen opens. */
  async getRequestHeaders(): Promise<RequestHeadersState> {
    const data = await this.#send({
      version: PROTOCOL_VERSION,
      requestId: requestId(),
      type: 'headers.get',
      payload: {},
    });
    return parseRequestHeadersState(data);
  }

  /** Validates, syncs to Chrome DNR, persists request headers, and refreshes badge state. */
  async saveRequestHeaders(state: RequestHeadersState): Promise<RequestHeadersState> {
    const data = await this.#send({
      version: PROTOCOL_VERSION,
      requestId: requestId(),
      type: 'headers.save',
      payload: state,
    });
    const saved = parseRequestHeadersState(data);
    await this.refresh();
    return saved;
  }

  /** Clears the active (or pinned) conversation and returns to a clean local draft. */
  async clearActiveConversation(expectedConversationId?: string): Promise<void> {
    const conversationId = expectedConversationId ?? this.#state.snapshot?.conversation?.id;
    if (conversationId === undefined) return;
    await this.deleteConversation(conversationId);
  }

  /** Deletes any history conversation while preserving a different active selection. */
  async deleteConversation(conversationId: string): Promise<void> {
    const revision = this.#state.conversationRevision;
    const deletingCurrent = this.#state.snapshot?.conversation?.id === conversationId;
    await this.#send({
      version: PROTOCOL_VERSION,
      requestId: requestId(),
      type: 'conversation.clear',
      payload: { conversationId },
    });
    if (deletingCurrent && revision === this.#state.conversationRevision) this.newConversation();
    await this.refresh();
  }

  /** Pauses the active task after aborting its in-memory runner. */
  pauseTask(): Promise<void> {
    return this.#runTaskCommand('task.pause');
  }

  /** Resumes the active task from its durable model boundary. */
  resumeTask(): Promise<void> {
    return this.#runTaskCommand('task.resume');
  }

  /** Retries the active failed task without appending a duplicate user message. */
  retryTask(): Promise<void> {
    return this.#runTaskCommand('task.retry');
  }

  /** Cancels the active task without deleting its conversation history. */
  cancelTask(): Promise<void> {
    return this.#runTaskCommand('task.cancel');
  }

  /** Discards one cancelled task's continuation while retaining visible history and audit data. */
  async clearTaskContext(taskId: string): Promise<void> {
    await this.#send({
      version: PROTOCOL_VERSION,
      requestId: requestId(),
      type: 'task.clearContext',
      payload: { taskId },
    });
    await this.refresh();
  }

  /** Stops polling and invalidates every in-flight response without dropping store subscribers. */
  dispose(): void {
    this.#disposed = true;
    this.#generation += 1;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#unsubscribeRuntime?.();
    this.#unsubscribeRuntime = null;
    this.#featuresEnsuredKey = null;
    this.#liveDraft = null;
    this.#detailedTasks.clear();
    this.#taskDetailLoads.clear();
    this.#taskDetailTargets.clear();
  }

  /** Coalesces pushed versions and refreshes only when they are newer than rendered state. */
  readonly #handleRuntimeNotification = (value: unknown): void => {
    if (
      typeof value === 'object' &&
      value !== null &&
      'version' in value &&
      value.version === PROTOCOL_VERSION &&
      'type' in value &&
      value.type === 'translation.stateChanged'
    ) {
      // Treat the event as an invalidation only; never trust its payload as UI state.
      this.#translationRevision++;
      this.#queueTranslationRefresh();
      return;
    }
    const streamDraft = readPushedStreamDraft(value);
    if (streamDraft !== null) {
      if (this.#disposed) return;
      if (streamDraft.done) {
        if (
          this.#liveDraft !== null &&
          this.#liveDraft.taskId === streamDraft.taskId &&
          this.#liveDraft.runId === streamDraft.runId
        ) {
          this.#liveDraft = { ...this.#liveDraft, done: true };
        }
        return;
      }
      const sameActiveTurn =
        this.#liveDraft !== null &&
        this.#liveDraft.done !== true &&
        this.#liveDraft.conversationId === streamDraft.conversationId &&
        this.#liveDraft.taskId === streamDraft.taskId &&
        this.#liveDraft.runId === streamDraft.runId &&
        (streamDraft.messageId === undefined ||
          this.#liveDraft.messageId === undefined ||
          streamDraft.messageId === this.#liveDraft.messageId);
      const mergedText = streamDraft.text ?? (sameActiveTurn ? this.#liveDraft?.text : undefined);
      const mergedReasoning =
        streamDraft.reasoningSummary ??
        (sameActiveTurn ? this.#liveDraft?.reasoningSummary : undefined);
      const mergedMessageId =
        streamDraft.messageId ?? (sameActiveTurn ? this.#liveDraft?.messageId : undefined);
      this.#liveDraft = {
        conversationId: streamDraft.conversationId,
        taskId: streamDraft.taskId,
        runId: streamDraft.runId,
        ...(mergedMessageId === undefined ? {} : { messageId: mergedMessageId }),
        ...(mergedText === undefined ? {} : { text: mergedText }),
        ...(mergedReasoning === undefined ? {} : { reasoningSummary: mergedReasoning }),
      };
      const snapshot = this.#state.snapshot;
      if (snapshot !== null) {
        const updated = this.#applyLiveDraft(snapshot, false);
        if (updated !== snapshot) {
          this.#setState({ ...this.#state, snapshot: updated });
        }
      }
      return;
    }
    const stateVersion = readPushedStateVersion(value);
    if (
      this.#disposed ||
      stateVersion === null ||
      stateVersion <= snapshotVersion(this.#state.snapshot) ||
      stateVersion <= this.#requestedStateVersion
    ) {
      return;
    }
    this.#requestedStateVersion = stateVersion;
    this.#queueNotificationRefresh();
  };

  #readTranslationActive(value: unknown): boolean {
    return (
      typeof value === 'object' && value !== null && 'active' in value && value.active === true
    );
  }

  /** Reuses panel polling plus page-close notifications; never blocks chat refresh on a page probe. */
  #queueTranslationRefresh(): void {
    if (this.#translationRefresh !== null || this.#disposed) return;
    const revision = this.#translationRevision;
    this.#translationRefresh = (async () => {
      const tab = await this.#environment.getActiveTab();
      const data =
        tab === null
          ? null
          : await this.#send({
              version: PROTOCOL_VERSION,
              requestId: requestId(),
              type: 'translation.getState',
              payload: { tabId: tab.id },
            }).catch(() => null);
      if (this.#disposed || revision !== this.#translationRevision) return;
      const active = tab?.id === this.#tabId && this.#readTranslationActive(data);
      if (active !== this.#state.regionTranslationActive)
        this.#setState({ ...this.#state, regionTranslationActive: active });
    })()
      .catch(() => undefined)
      .finally(() => {
        this.#translationRefresh = null;
        if (!this.#disposed && revision !== this.#translationRevision)
          this.#queueTranslationRefresh();
      });
  }

  /** Runs at most one pushed refresh at a time and follows only genuinely newer queued versions. */
  #queueNotificationRefresh(): void {
    if (this.#notificationRefresh !== null || this.#disposed) return;
    const refreshTarget = this.#requestedStateVersion;
    this.#notificationRefresh = Promise.resolve()
      .then(() => this.refresh())
      .finally(() => {
        this.#notificationRefresh = null;
        if (!this.#disposed && this.#requestedStateVersion > refreshTarget)
          this.#queueNotificationRefresh();
      });
  }

  /** Coalesces non-blocking probes so a slow Sandbox never delays chat state or stacks requests. */
  #queueSandboxConsoleRefresh(): void {
    if (this.#sandboxConsoleRefresh !== null || this.#disposed) return;
    const refresh = this.#refreshSandboxConsole().finally(() => {
      if (this.#sandboxConsoleRefresh === refresh) this.#sandboxConsoleRefresh = null;
    });
    this.#sandboxConsoleRefresh = refresh;
  }

  /** Publishes the validated console link and the completed non-blocking probe status. */
  async #refreshSandboxConsole(): Promise<void> {
    const url = await this.#send({
      version: PROTOCOL_VERSION,
      requestId: requestId(),
      type: 'sandbox.getConsole',
      payload: {},
    })
      .then((data) => readSandboxConsoleUrl(data))
      .catch(() => null);
    const sandboxConsoleStatus = url === null ? 'unavailable' : 'connected';
    if (
      this.#disposed ||
      (url === this.#state.sandboxConsoleUrl &&
        sandboxConsoleStatus === this.#state.sandboxConsoleStatus)
    ) {
      return;
    }
    this.#setState({
      ...this.#state,
      sandboxConsoleUrl: url,
      sandboxConsoleStatus,
    });
  }

  /** Repeats a local detail read when an in-flight response predates a newer requested boundary. */
  async #loadTaskDetailsThroughTarget(taskId: string): Promise<void> {
    const maxPasses = 5;
    for (let pass = 0; pass < maxPasses && !this.#disposed; pass += 1) {
      const visibleTask = this.#state.snapshot?.tasks.find((task) => task.id === taskId);
      if (visibleTask === undefined) return;
      const targetBefore = Math.max(this.#taskDetailTargets.get(taskId) ?? 0, visibleTask.sequence);
      const loadedBefore = this.#detailedTasks.get(taskId)?.sequence ?? -1;
      await this.#loadTaskDetails(taskId);
      const currentVisible = this.#state.snapshot?.tasks.find((task) => task.id === taskId);
      if (currentVisible === undefined) return;
      const requestedSequence = Math.max(
        this.#taskDetailTargets.get(taskId) ?? 0,
        currentVisible.sequence,
      );
      const loadedSequence = this.#detailedTasks.get(taskId)?.sequence ?? -1;
      if (loadedSequence >= requestedSequence) return;
      if (requestedSequence <= targetBefore && loadedSequence <= loadedBefore) {
        return;
      }
    }
  }

  /** Fetches one detail projection and applies it only while that task remains visible. */
  async #loadTaskDetails(taskId: string): Promise<void> {
    const data = await this.#send({
      version: PROTOCOL_VERSION,
      requestId: requestId(),
      type: 'panel.getTaskDetails',
      payload: { taskId },
    });
    const detailedTask = parsePanelTaskDetails(data);
    if (detailedTask.id !== taskId) throw new Error('Panel task detail identifier is invalid.');
    const snapshot = this.#state.snapshot;
    const current = snapshot?.tasks.find((task) => task.id === taskId);
    if (snapshot === null || current === undefined || detailedTask.sequence < current.sequence) {
      return;
    }
    this.#detailedTasks.set(taskId, detailedTask);
    const taskWithDetails = mergeTaskDetails(current, detailedTask);
    const tasks = snapshot.tasks.map((task) => (task.id === taskId ? taskWithDetails : task));
    this.#setState({
      ...this.#state,
      snapshot: {
        ...snapshot,
        tasks,
        task: snapshot.task?.id === taskId ? taskWithDetails : snapshot.task,
      },
    });
  }

  /** Overlays ephemeral live streaming text/reasoning onto a running durable snapshot without flicker. */
  #applyLiveDraft(snapshot: PanelSnapshot, prune: boolean): PanelSnapshot {
    const draft = this.#liveDraft;
    if (draft === null) return snapshot;
    if (snapshot.conversation?.id !== draft.conversationId) {
      if (prune) this.#liveDraft = null;
      return snapshot;
    }
    const matchingTask = snapshot.tasks.find((task) => task.id === draft.taskId);
    if (
      matchingTask === undefined ||
      (matchingTask.status !== 'queued' && matchingTask.status !== 'planning')
    ) {
      if (prune) this.#liveDraft = null;
      return snapshot;
    }
    let changed = false;
    let tasks = snapshot.tasks;
    let task = snapshot.task;
    if (
      draft.reasoningSummary !== undefined &&
      draft.reasoningSummary.length > (matchingTask.reasoningSummary?.length ?? 0)
    ) {
      const updatedTask = { ...matchingTask, reasoningSummary: draft.reasoningSummary };
      tasks = snapshot.tasks.map((item) => (item.id === matchingTask.id ? updatedTask : item));
      if (task?.id === matchingTask.id) task = updatedTask;
      changed = true;
    }
    let messages = snapshot.messages;
    if (draft.text !== undefined && draft.text.length > 0) {
      const draftText = draft.text;
      const existingIndex =
        draft.messageId !== undefined
          ? messages.findIndex((m) => m.id === draft.messageId)
          : messages.findLastIndex(
              (m) =>
                m.taskId === draft.taskId &&
                m.role === 'assistant' &&
                m.status === 'streaming' &&
                (m.runId === undefined || m.runId === draft.runId),
            );
      if (existingIndex >= 0) {
        const existing = messages[existingIndex];
        if (
          existing !== undefined &&
          existing.status === 'streaming' &&
          draftText.length > existing.text.length
        ) {
          messages = messages.map((item, idx) =>
            idx === existingIndex ? { ...item, text: draftText } : item,
          );
          changed = true;
        } else if (
          prune &&
          draft.done === true &&
          existing !== undefined &&
          (existing.status !== 'streaming' || existing.text.length >= draftText.length)
        ) {
          this.#liveDraft = null;
        }
      } else if (draft.done !== true) {
        const syntheticId = draft.messageId ?? `run-reply:${draft.runId}`;
        messages = [
          ...messages,
          {
            id: syntheticId,
            taskId: draft.taskId,
            runId: draft.runId,
            role: 'assistant',
            status: 'streaming',
            text: draftText,
            attachmentIds: [],
            createdAt: matchingTask.updatedAt,
            updatedAt: matchingTask.updatedAt,
          },
        ];
        changed = true;
      }
    }
    return changed ? { ...snapshot, tasks, task, messages } : snapshot;
  }

  /** Keeps loaded detail nodes mounted until a newer full projection replaces them. */
  #mergeDetailedTasks(snapshot: PanelSnapshot): PanelSnapshot {
    const visibleIds = new Set(snapshot.tasks.map(({ id }) => id));
    for (const taskId of this.#detailedTasks.keys()) {
      if (!visibleIds.has(taskId)) this.#detailedTasks.delete(taskId);
    }
    const tasks = snapshot.tasks.map((task) => {
      const detailed = this.#detailedTasks.get(task.id);
      if (detailed === undefined) return task;
      if (task.detailLevel === 'full') {
        if (detailed.sequence > task.sequence) return mergeTaskDetails(task, detailed);
        this.#detailedTasks.set(task.id, task);
        return task;
      }
      return mergeTaskDetails(task, detailed);
    });
    const task =
      snapshot.task === null
        ? null
        : (tasks.find(({ id }) => id === snapshot.task?.id) ?? snapshot.task);
    return { ...snapshot, tasks, task };
  }

  /** Sends one task command for the current snapshot and reloads its resulting boundary. */
  async #runTaskCommand(
    type: 'task.pause' | 'task.resume' | 'task.retry' | 'task.cancel',
  ): Promise<void> {
    const taskId = this.#state.snapshot?.task?.id;
    if (taskId === undefined) return;
    const message: ExtensionMessage = {
      version: PROTOCOL_VERSION,
      requestId: requestId(),
      type,
      payload: { taskId },
    };
    await this.#send(message);
    await this.refresh();
  }

  #selectedConversationId(): string | null | undefined {
    const selected = this.#state.activeConversationId;
    return selected === undefined ? this.#state.snapshot?.conversation?.id : selected;
  }

  /** Sends one runtime message and returns only a successful response data field. */
  async #send(message: ExtensionMessage): Promise<unknown> {
    const response = await this.#runtime.send(message);
    if (!response.ok) throw new Error(response.error.code);
    return response.data;
  }

  /** Publishes one immutable state replacement to a stable listener snapshot. */
  #setState(state: PanelClientState): void {
    this.#state = state;
    for (const listener of [...this.#listeners]) listener();
  }

  /** Reloads only when in an error state, or when active page identity or durable state version changes. */
  async #recoverIfChanged(): Promise<void> {
    if (this.#state.status === 'error' || this.#state.snapshot === null) {
      await this.refresh();
      return;
    }
    const activeTab = await this.#environment.getActiveTab();
    const tab = this.#state.snapshot?.tab;
    if (
      activeTab === null ||
      activeTab.id !== tab?.id ||
      activeTab.title !== tab.title ||
      activeTab.url !== tab.url
    ) {
      await this.refresh();
      return;
    }
    const data = await this.#send({
      version: PROTOCOL_VERSION,
      requestId: requestId(),
      type: 'panel.getStateVersion',
      payload: {},
    });
    const stateVersion = readStateVersion(data);
    if (stateVersion === null) throw new Error('Panel state version is invalid.');
    if (stateVersion > snapshotVersion(this.#state.snapshot)) await this.refresh();
  }

  /** Schedules the next cheap recovery probe after the current event loop remains idle. */
  #schedulePoll(): void {
    if (this.#disposed || this.#timer !== null) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#queueSandboxConsoleRefresh();
      this.#queueTranslationRefresh();
      void this.#recoverIfChanged()
        .catch(() => undefined)
        .finally(() => this.#schedulePoll());
    }, this.#pollIntervalMs);
  }
}
