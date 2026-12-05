import type { Agent } from '../agent/agent';
import { createAgent } from '../agent/create-agent';
import { AttachmentService } from '../attachments/attachment-service';
import { cropCapturedImage } from '../attachments/crop-captured-image';
import { BrowserToolExecutor } from '../browser/browser-tool-executor';
import { BrowserActionExecutor } from '../browser/actions/browser-action-executor';
import { ChromeDebuggerTransport } from '../browser/debugger/debugger-transport';
import { TargetSessionRegistry } from '../browser/debugger/target-session-registry';
import { ElementRefStore } from '../browser/observation/element-ref-store';
import { PageObserver } from '../browser/observation/page-observer';
import { NetworkCaptureRegistry } from '../browser/network/network-capture-registry';
import { TabService } from '../browser/tab-service';
import { IndexedDbAttachmentRepository } from '../persistence/attachment-repository';
import { IndexedDbConversationRepository } from '../persistence/conversation-repository';
import { ChromeCredentialStore } from '../persistence/credential-store';
import { openChatBrowserDatabase } from '../persistence/open-database';
import { ChromeSettingsStore } from '../persistence/settings-store';
import { IndexedDbTaskRepository } from '../persistence/task-repository';
import { ContentScriptInstaller } from '../platform/chrome/content-script-installer';
import { ChromePageObservationPort } from '../platform/chrome/page-observation-port';
import { ChromePointerPagePort } from '../platform/chrome/pointer-page-port';
import { captureVisibleTab } from '../platform/chrome/capture-visible-tab';
import { createMessageRouter, type MessageRouter } from '../platform/chrome/message-router';
import { ChromeScreenshotPagePort } from '../platform/chrome/screenshot-page-port';
import { ChromeTranslationPagePort } from '../platform/chrome/translation-page-port';
import {
  registerSelectionTranslationMenu,
  serveSelectionTranslation,
} from '../platform/chrome/selection-translation-menu';
import {
  registerBackground,
  type BackgroundChromeApi,
  type RecoveryTriggerPort,
} from '../platform/chrome/register-background';
import { SandboxClient } from '../sandbox/sandbox-client';
import { SandboxToolExecutor } from '../sandbox/sandbox-tool-executor';
import { ChromeDnrRulesPort, RequestHeadersService } from '../headers/headers-service';
import { ChromeRequestHeadersStore } from '../headers/headers-store';
import type { IdGenerator } from '../shared/ids';
import { createTranslator, resolveLanguage } from '../shared/i18n/i18n';
import type { Clock } from '../shared/time';
import { PanelService } from '../tasks/panel-service';
import { PanelChangeNotifier } from '../tasks/panel-change-notifier';
import { ScreenshotController } from '../tasks/screenshot-controller';
import { TaskHistoryReader } from '../tasks/task-history-reader';
import { TranslationController } from '../translation/translation-controller';
import type { SelectionTranslationOptions } from '../translation/selection-translation';

interface BackgroundServices {
  readonly router: MessageRouter;
  readonly agent: Pick<Agent, 'recover' | 'handleBrowserStartup'>;
  readonly translation: TranslationController;
  openSelection(
    tabId: number,
    frameId: number,
    options: SelectionTranslationOptions,
  ): Promise<boolean>;
  invalidateTab(tabId: number): Promise<void>;
  removeTab(tabId: number): void;
  gcAttachments(): Promise<number>;
}

const systemClock: Clock = {
  now: () => Date.now(),
};

const cryptoIds: IdGenerator = {
  create: (prefix) => `${prefix}_${crypto.randomUUID()}`,
};

/** Reports a detached task failure without exposing task, provider, page, or credential values. */
function reportTaskExecutionFailure(): void {
  console.error('ChatBrowserX task execution failed.');
}

/**
 * Composes the complete durable agent runtime once behind the synchronously registered MV3 boundary.
 */
async function createBackgroundServices(
  credentials: ChromeCredentialStore,
  onDatabaseTerminated: () => void,
): Promise<BackgroundServices> {
  const database = await openChatBrowserDatabase(undefined, {
    onTerminated: onDatabaseTerminated,
  });
  const panelChanges = new PanelChangeNotifier({
    clock: systemClock,
    publish: async (notification) => {
      await chrome.runtime.sendMessage(notification).catch(() => undefined);
    },
  });
  const repository = new IndexedDbTaskRepository(database, () => panelChanges.changed());
  const conversations = new IndexedDbConversationRepository(database, () => panelChanges.changed());
  const attachments = new IndexedDbAttachmentRepository(database);
  const history = new TaskHistoryReader({
    tasks: repository,
    conversations,
    attachments,
  });
  const attachmentService = new AttachmentService(attachments, {
    clock: systemClock,
    ids: cryptoIds,
  });
  const settings = new ChromeSettingsStore();
  const installer = new ContentScriptInstaller();
  const screenshotPage = new ChromeScreenshotPagePort({
    installer,
    tabs: chrome.tabs,
    ids: cryptoIds,
  });
  const screenshots = new ScreenshotController({
    page: screenshotPage,
    capture: (tabId) => captureVisibleTab(tabId),
    crop: (blob, selection) => cropCapturedImage(blob, selection),
    persist: async (blob, source) => {
      const attachment = await attachmentService.addImageBlob(blob, source);
      return { id: attachment.id };
    },
  });
  const debuggerTransport = new ChromeDebuggerTransport();
  const browserSessions = new TargetSessionRegistry(debuggerTransport);
  const translationPage = new ChromeTranslationPagePort({
    installer,
    tabs: chrome.tabs,
    ids: cryptoIds,
  });
  const sandboxClient = new SandboxClient(settings, credentials);
  const sandbox = new SandboxToolExecutor(sandboxClient);
  const browserRefs = new ElementRefStore(cryptoIds);
  const browserPage = new ChromePageObservationPort({
    installer,
    tabs: chrome.tabs,
    ids: cryptoIds,
  });
  const browserObserver = new PageObserver({
    sessions: browserSessions,
    transport: debuggerTransport,
    content: browserPage,
    refs: browserRefs,
    persistScreenshot: async (blob, source) => {
      const attachment = await attachmentService.addImageBlob(blob, source);
      return { id: attachment.id };
    },
  });
  const browserNetwork = new NetworkCaptureRegistry({
    sessions: browserSessions,
    transport: debuggerTransport,
    ids: cryptoIds,
    clock: systemClock,
  });
  debuggerTransport.onDetach((session) => {
    if (session.sessionId === undefined) {
      browserRefs.invalidate(session.tabId);
      browserObserver.invalidateTab(session.tabId);
      browser.invalidateTab(session.tabId);
    }
  });
  const browserActions = new BrowserActionExecutor({
    sessions: browserSessions,
    transport: debuggerTransport,
    refs: browserRefs,
    pointer: new ChromePointerPagePort({
      installer,
      tabs: chrome.tabs,
      ids: cryptoIds,
    }),
    platform: {
      getOs: async () => (await chrome.runtime.getPlatformInfo()).os,
    },
    page: browserPage,
    attachments,
    network: browserNetwork,
  });
  const browser = new BrowserToolExecutor({
    tabs: new TabService(),
    observer: browserObserver,
    actions: browserActions,
    network: browserNetwork,
    sessions: browserSessions,
    refs: browserRefs,
  });
  const headers = new RequestHeadersService({
    store: new ChromeRequestHeadersStore(),
    dnr: new ChromeDnrRulesPort(),
    ids: cryptoIds,
    excludedInitiatorDomains: chrome.runtime?.id ? [chrome.runtime.id] : [],
    onChanged: () => panelChanges.changed(),
  });
  await headers.syncDnr().catch(() => undefined);
  const agent = await createAgent({
    tasks: repository,
    conversations,
    attachments,
    credentials,
    settings,
    browser,
    sandbox,
    sandboxClient,
    history,
    headers,
    clock: systemClock,
    ids: cryptoIds,
    onExecutionError: reportTaskExecutionFailure,
    onStreamDraft: (draft) => {
      void chrome.runtime
        .sendMessage({ version: 1, type: 'panel.streamDraft', ...draft })
        .catch(() => undefined);
    },
  });
  const translation = new TranslationController({
    provider: agent,
    settings: {
      get: () => agent.getResolvedSettings(),
    },
    toggle: (tabId, options) => translationPage.toggle(tabId, options),
    getSession: (tabId) => translationPage.getSession(tabId),
    closeLens: (tabId) => translationPage.close(tabId),
    onStateChanged: (tabId) => {
      void chrome.runtime
        .sendMessage({ version: 1, type: 'translation.stateChanged', tabId })
        .catch(() => undefined);
    },
    progress: async (tabId, value) => {
      await chrome.tabs.sendMessage(tabId, value, { frameId: 0 });
    },
  });
  const panel = new PanelService({
    conversations,
    tasks: repository,
    attachments,
    settings,
    credentials,
    agent,
    tabs: chrome.tabs,
    permissions: {
      contains: (permissions) => chrome.permissions.contains({ origins: [...permissions.origins] }),
    },
    imagePreview: {
      open: (tabId, preview) => screenshotPage.openImagePreview(tabId, preview),
    },
    clock: systemClock,
    ids: cryptoIds,
    stateVersion: {
      get: () => panelChanges.getVersion(),
      changed: () => panelChanges.changed(),
    },
    headers,
  });
  const router = createMessageRouter({
    translation,
    headers,
    agent,
    panel,
    screenshots,
    sandboxConsole: sandboxClient,
    pageFeatures: {
      /** Installs only the isolated page feature bundle after optional origin access exists. */
      async ensure(tabId) {
        const tab = await chrome.tabs.get(tabId);
        return installer.ensureInstalled(tabId, tab.url ?? '');
      },
    },
  });
  return {
    router,
    agent,
    translation,
    async invalidateTab(tabId: number): Promise<void> {
      browserRefs.invalidate(tabId);
      browserObserver.invalidateTab(tabId);
      browser.invalidateTab(tabId);
      await translation.cancelTab(tabId);
    },
    removeTab(tabId: number): void {
      browserSessions.forgetTab(tabId);
    },
    gcAttachments(): Promise<number> {
      return attachments.deleteUnreferenced(systemClock.now() - 24 * 60 * 60 * 1_000);
    },
    async openSelection(tabId, frameId, options) {
      const { language } = await settings.get();
      const t = createTranslator(resolveLanguage(language, navigator.language));
      return translationPage.openSelection(tabId, frameId, {
        ...options,
        title: t('translationSelection'),
        loadingText: t('translationLoading'),
        errorText: t('translationSelectionFailed'),
        closeText: t('close'),
        tooLongText: t('translationSelectionTooLong'),
      });
    },
  };
}

const credentialStore = new ChromeCredentialStore();
let pendingServices: Promise<BackgroundServices> | undefined;

const lazyRouter: MessageRouter = async (value, context) =>
  (await getBackgroundServices()).router(value, context);
const lazyRecovery: RecoveryTriggerPort = {
  requestRecoveryScan: async () => (await getBackgroundServices()).agent.recover(),
  handleBrowserStartup: async () => (await getBackgroundServices()).agent.handleBrowserStartup(),
};

const registration = registerBackground({
  api: chrome as unknown as BackgroundChromeApi,
  router: lazyRouter,
  recovery: lazyRecovery,
  credentialStore,
  onTabInvalidated: async (tabId) => (await getBackgroundServices()).invalidateTab(tabId),
  onTabRemoved: async (tabId) => (await getBackgroundServices()).removeTab(tabId),
  onActiveTabChanged: async (activeTabId) =>
    (await getBackgroundServices()).translation.deactivateOtherTabs(activeTabId),
  onAttachmentGc: async () => {
    await (await getBackgroundServices()).gcAttachments();
  },
});

function getBackgroundServices(): Promise<BackgroundServices> {
  if (pendingServices === undefined) {
    const created = registration.ready
      .catch(() => credentialStore.initialize())
      .then(() =>
        createBackgroundServices(credentialStore, () => {
          if (pendingServices === created) {
            pendingServices = undefined;
          }
        }),
      )
      .catch((error: unknown) => {
        if (pendingServices === created) {
          pendingServices = undefined;
        }
        throw error;
      });
    pendingServices = created;
  }
  return pendingServices;
}

registerSelectionTranslationMenu({
  contextMenus: chrome.contextMenus,
  runtime: chrome.runtime,
  language: navigator.language,
  open: async (tabId, frameId, options) =>
    (await getBackgroundServices()).openSelection(tabId, frameId, options),
});
chrome.runtime.onConnect.addListener((port) => {
  serveSelectionTranslation(port, async (text, signal) =>
    (await getBackgroundServices()).translation.readSelection(text, signal),
  );
});

void registration.ready.catch(() => undefined);
