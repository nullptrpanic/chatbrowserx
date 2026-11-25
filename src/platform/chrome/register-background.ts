import { PROTOCOL_VERSION, type ExtensionResponse } from '../../shared/protocol/message-types';
import type { MessageRouter } from './message-router';

export const RECOVERY_ALARM_NAME = 'task-recovery-scan';
export const ATTACHMENT_GC_ALARM_NAME = 'attachment-orphan-gc';
const ATTACHMENT_GC_PERIOD_MINUTES = 360;

export type BackgroundInstalledListener = () => void;
export type BackgroundStartupListener = () => void;
export type BackgroundMessageListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response: ExtensionResponse) => void,
) => boolean | undefined;
export type BackgroundAlarmListener = (alarm: { readonly name: string }) => void;
export type BackgroundTabRemovedListener = (tabId: number) => void;
export type BackgroundTabUpdatedListener = (
  tabId: number,
  changeInfo: unknown,
  tab: unknown,
) => void;
export type BackgroundTabActivatedListener = (activeInfo: { readonly tabId: number }) => void;
export type BackgroundWindowFocusChangedListener = (windowId: number) => void;

export interface ChromeListenerRegistry<TListener> {
  addListener(listener: TListener): void;
}

export interface BackgroundChromeApi {
  readonly runtime: {
    readonly id: string;
    readonly onInstalled: ChromeListenerRegistry<BackgroundInstalledListener>;
    readonly onStartup: ChromeListenerRegistry<BackgroundStartupListener>;
    readonly onMessage: ChromeListenerRegistry<BackgroundMessageListener>;
  };
  readonly alarms: {
    create(name: string, alarmInfo: { readonly periodInMinutes: number }): void | Promise<void>;
    get(name: string): Promise<{ readonly periodInMinutes?: number } | undefined>;
    readonly onAlarm: ChromeListenerRegistry<BackgroundAlarmListener>;
  };
  readonly tabs: {
    readonly onRemoved: ChromeListenerRegistry<BackgroundTabRemovedListener>;
    readonly onUpdated: ChromeListenerRegistry<BackgroundTabUpdatedListener>;
    readonly onActivated?: ChromeListenerRegistry<BackgroundTabActivatedListener>;
    query?(queryInfo: {
      readonly active: boolean;
      readonly windowId?: number;
    }): Promise<readonly { readonly id?: number }[]>;
  };
  readonly windows?: {
    readonly WINDOW_ID_NONE?: number;
    readonly onFocusChanged?: ChromeListenerRegistry<BackgroundWindowFocusChangedListener>;
  };
  readonly sidePanel: {
    setPanelBehavior(options: { readonly openPanelOnActionClick: boolean }): Promise<void>;
  };
}

export interface RecoveryTriggerPort {
  requestRecoveryScan(): Promise<void>;
  handleBrowserStartup(): Promise<void>;
}

export interface CredentialInitializationPort {
  initialize(): Promise<void>;
}

export interface RegisterBackgroundDependencies {
  readonly api: BackgroundChromeApi;
  readonly router: MessageRouter;
  readonly recovery: RecoveryTriggerPort;
  readonly credentialStore: CredentialInitializationPort;
  readonly onTabInvalidated?: (tabId: number) => Promise<void>;
  readonly onTabRemoved?: (tabId: number) => Promise<void>;
  readonly onActiveTabChanged?: (activeTabId: number | null) => Promise<void>;
  readonly onAttachmentGc?: () => Promise<void>;
  readonly onError?: (error: unknown) => void;
}

export interface BackgroundRegistration {
  readonly ready: Promise<void>;
}

/**
 * Reports a background boundary failure without logging unknown values that could contain secrets.
 */
function reportBackgroundError(): void {
  console.error('ChatBrowserX background operation failed.');
}

/**
 * Observes a background promise so listener callbacks never create unhandled rejections.
 */
function observeOperation(operation: Promise<unknown>, onError: (error: unknown) => void): void {
  void operation.catch(onError);
}

/**
 * Creates the stable fallback response used only if a supposedly total router rejects unexpectedly.
 */
function backgroundUnavailableResponse(message?: unknown): ExtensionResponse {
  const requestId =
    typeof message === 'object' &&
    message !== null &&
    'requestId' in message &&
    typeof message.requestId === 'string' &&
    message.requestId.trim().length > 0
      ? message.requestId
      : 'unavailable';
  return {
    version: PROTOCOL_VERSION,
    requestId,
    ok: false,
    error: {
      code: 'BACKGROUND_UNAVAILABLE',
      message: 'Background service is unavailable.',
    },
  };
}

/** Extracts the sender tab identifier without trusting arbitrary runtime sender fields. */
function senderTabId(sender: unknown, extensionId: string): number | null {
  if (typeof sender !== 'object' || sender === null || !('tab' in sender)) return null;
  // Extension documents can also be opened as tabs; their browser-owned URL identifies the UI.
  if (
    'url' in sender &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(`chrome-extension://${extensionId}/`)
  )
    return null;
  const tab = sender.tab;
  if (typeof tab !== 'object' || tab === null || !('id' in tab)) return null;
  return typeof tab.id === 'number' && Number.isInteger(tab.id) && tab.id >= 0 ? tab.id : null;
}

/**
 * Registers all MV3 wake-up boundaries synchronously and returns asynchronous initialization state.
 */
export function registerBackground(
  dependencies: RegisterBackgroundDependencies,
): BackgroundRegistration {
  const { api, router, recovery, credentialStore } = dependencies;
  const onError = dependencies.onError ?? reportBackgroundError;

  const ensureRecoveryAlarm = async (): Promise<void> => {
    const alarm = await api.alarms.get(RECOVERY_ALARM_NAME);
    if (alarm?.periodInMinutes !== 1) {
      await api.alarms.create(RECOVERY_ALARM_NAME, { periodInMinutes: 1 });
    }
    if (dependencies.onAttachmentGc) {
      const gcAlarm = await api.alarms.get(ATTACHMENT_GC_ALARM_NAME);
      if (gcAlarm?.periodInMinutes !== ATTACHMENT_GC_PERIOD_MINUTES) {
        await api.alarms.create(ATTACHMENT_GC_ALARM_NAME, {
          periodInMinutes: ATTACHMENT_GC_PERIOD_MINUTES,
        });
      }
    }
  };

  api.runtime.onInstalled.addListener(() => {
    observeOperation(
      Promise.all([
        api.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }),
        ensureRecoveryAlarm(),
      ]),
      onError,
    );
  });
  api.runtime.onStartup.addListener(() => {
    observeOperation(recovery.handleBrowserStartup(), onError);
  });
  api.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === RECOVERY_ALARM_NAME) {
      observeOperation(recovery.requestRecoveryScan(), onError);
    } else if (alarm.name === ATTACHMENT_GC_ALARM_NAME && dependencies.onAttachmentGc) {
      observeOperation(dependencies.onAttachmentGc(), onError);
    }
  });
  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const frameId =
      typeof sender === 'object' &&
      sender !== null &&
      'frameId' in sender &&
      typeof sender.frameId === 'number'
        ? sender.frameId
        : null;
    void router(message, {
      senderTabId: senderTabId(sender, api.runtime.id),
      senderFrameId: frameId,
    })
      .then(sendResponse)
      .catch((error: unknown) => {
        onError(error);
        sendResponse(backgroundUnavailableResponse(message));
      });
    return true;
  });
  api.tabs.onRemoved.addListener((tabId) => {
    if (dependencies.onTabInvalidated)
      observeOperation(dependencies.onTabInvalidated(tabId), onError);
    if (dependencies.onTabRemoved) observeOperation(dependencies.onTabRemoved(tabId), onError);
    observeOperation(recovery.requestRecoveryScan(), onError);
  });
  api.tabs.onUpdated.addListener((tabId, change) => {
    if (
      dependencies.onTabInvalidated &&
      typeof change === 'object' &&
      change !== null &&
      (('status' in change && change.status === 'loading') || 'url' in change)
    ) {
      observeOperation(dependencies.onTabInvalidated(tabId), onError);
    }
    observeOperation(recovery.requestRecoveryScan(), onError);
  });
  api.tabs.onActivated?.addListener((activeInfo) => {
    if (dependencies.onActiveTabChanged) {
      observeOperation(dependencies.onActiveTabChanged(activeInfo.tabId), onError);
    }
  });
  api.windows?.onFocusChanged?.addListener((windowId) => {
    const onActiveTabChanged = dependencies.onActiveTabChanged;
    if (!onActiveTabChanged) return;
    const noneId = api.windows?.WINDOW_ID_NONE ?? -1;
    if (windowId === noneId) {
      observeOperation(onActiveTabChanged(null), onError);
      return;
    }
    const query = api.tabs.query;
    if (!query) return;
    observeOperation(
      query({ active: true, windowId }).then((tabs) => {
        const activeId = tabs[0]?.id;
        return onActiveTabChanged(typeof activeId === 'number' ? activeId : null);
      }),
      onError,
    );
  });

  const ready = Promise.all([credentialStore.initialize(), ensureRecoveryAlarm()])
    .then(() => undefined)
    .catch((error: unknown) => {
      onError(error);
      throw error;
    });
  return { ready };
}
