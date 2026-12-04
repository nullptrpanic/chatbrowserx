import { describe, expect, it, vi } from 'vitest';
import {
  RECOVERY_ALARM_NAME,
  registerBackground,
  type BackgroundChromeApi,
} from '../../../src/platform/chrome/register-background';
import type { ExtensionResponse } from '../../../src/shared/protocol/message-types';

class TestChromeEvent<TListener> {
  readonly listeners: TListener[] = [];

  /**
   * Captures a Chrome listener so tests can invoke the registered boundary explicitly.
   */
  addListener(listener: TListener): void {
    this.listeners.push(listener);
  }
}

/**
 * Creates an inspectable subset of the Chrome APIs used by background registration.
 */
function buildChromeApi() {
  type InstalledListener = Parameters<
    BackgroundChromeApi['runtime']['onInstalled']['addListener']
  >[0];
  type StartupListener = Parameters<BackgroundChromeApi['runtime']['onStartup']['addListener']>[0];
  type MessageListener = Parameters<BackgroundChromeApi['runtime']['onMessage']['addListener']>[0];
  type AlarmListener = Parameters<BackgroundChromeApi['alarms']['onAlarm']['addListener']>[0];
  type RemovedListener = Parameters<BackgroundChromeApi['tabs']['onRemoved']['addListener']>[0];
  type UpdatedListener = Parameters<BackgroundChromeApi['tabs']['onUpdated']['addListener']>[0];
  type ActivatedListener = Parameters<
    NonNullable<BackgroundChromeApi['tabs']['onActivated']>['addListener']
  >[0];
  type FocusChangedListener = Parameters<
    NonNullable<NonNullable<BackgroundChromeApi['windows']>['onFocusChanged']>['addListener']
  >[0];

  const events = {
    installed: new TestChromeEvent<InstalledListener>(),
    startup: new TestChromeEvent<StartupListener>(),
    message: new TestChromeEvent<MessageListener>(),
    alarm: new TestChromeEvent<AlarmListener>(),
    removed: new TestChromeEvent<RemovedListener>(),
    updated: new TestChromeEvent<UpdatedListener>(),
    activated: new TestChromeEvent<ActivatedListener>(),
    focusChanged: new TestChromeEvent<FocusChangedListener>(),
  };
  const createAlarm = vi.fn();
  const getAlarm = vi.fn<BackgroundChromeApi['alarms']['get']>(async () => undefined);
  const setPanelBehavior = vi.fn(async () => undefined);
  const queryTabs = vi.fn<NonNullable<BackgroundChromeApi['tabs']['query']>>(async () => []);
  const api: BackgroundChromeApi = {
    runtime: {
      id: 'extension-under-test',
      onInstalled: events.installed,
      onStartup: events.startup,
      onMessage: events.message,
    },
    alarms: { create: createAlarm, get: getAlarm, onAlarm: events.alarm },
    tabs: {
      onRemoved: events.removed,
      onUpdated: events.updated,
      onActivated: events.activated,
      query: queryTabs,
    },
    windows: {
      WINDOW_ID_NONE: -1,
      onFocusChanged: events.focusChanged,
    },
    sidePanel: { setPanelBehavior },
  };

  return { api, events, createAlarm, getAlarm, setPanelBehavior, queryTabs };
}

describe('registerBackground', () => {
  it('cancels transient page requests on tab removal and navigation, not a title-only update', async () => {
    const chromeApi = buildChromeApi();
    const invalidated: number[] = [];
    const activated: (number | null)[] = [];
    await registerBackground({
      api: chromeApi.api,
      router: vi.fn(),
      recovery: {
        requestRecoveryScan: async () => undefined,
        handleBrowserStartup: async () => undefined,
      },
      credentialStore: { initialize: async () => undefined },
      onTabInvalidated: async (id) => {
        invalidated.push(id);
      },
      onActiveTabChanged: async (id) => {
        activated.push(id);
      },
    }).ready;
    chromeApi.events.updated.listeners[0]?.(7, { title: 'New title' }, {});
    chromeApi.events.updated.listeners[0]?.(8, { status: 'loading' }, {});
    chromeApi.events.updated.listeners[0]?.(9, { url: 'https://example.test/new' }, {});
    chromeApi.events.removed.listeners[0]?.(10);
    chromeApi.events.activated.listeners[0]?.({ tabId: 12 });
    expect(invalidated).toEqual([8, 9, 10]);
    expect(activated).toEqual([12]);
  });

  it('ignores OS window blur (WINDOW_ID_NONE) and tabless windows while still tracking active tabs across Chrome windows', async () => {
    const chromeApi = buildChromeApi();
    const activated: (number | null)[] = [];
    await registerBackground({
      api: chromeApi.api,
      router: vi.fn(),
      recovery: {
        requestRecoveryScan: async () => undefined,
        handleBrowserStartup: async () => undefined,
      },
      credentialStore: { initialize: async () => undefined },
      onActiveTabChanged: async (id) => {
        activated.push(id);
      },
    }).ready;

    chromeApi.events.focusChanged.listeners[0]?.(-1);
    chromeApi.queryTabs.mockResolvedValueOnce([]);
    chromeApi.events.focusChanged.listeners[0]?.(101);
    chromeApi.queryTabs.mockResolvedValueOnce([{ id: 42 }]);
    chromeApi.events.focusChanged.listeners[0]?.(202);

    await vi.waitFor(() => {
      expect(activated).toEqual([42]);
    });
  });
  it('distinguishes our extension document in a tab from injected page scripts', async () => {
    const chromeApi = buildChromeApi();
    const router = vi.fn(async () => ({
      version: 1 as const,
      requestId: 'r',
      ok: true as const,
      data: {},
    }));
    await registerBackground({
      api: chromeApi.api,
      router,
      recovery: {
        requestRecoveryScan: vi.fn(async () => undefined),
        handleBrowserStartup: vi.fn(async () => undefined),
      },
      credentialStore: { initialize: vi.fn(async () => undefined) },
    }).ready;
    const listener = chromeApi.events.message.listeners[0];
    listener?.(
      {},
      {
        tab: { id: 7 },
        url: 'chrome-extension://extension-under-test/panel.html',
      },
      vi.fn(),
    );
    expect(router).toHaveBeenLastCalledWith({}, { senderTabId: null, senderFrameId: null });
    for (const url of [
      'https://example.com/',
      'chrome-extension://another-extension/panel.html',
      'https://example.com/?url=chrome-extension://extension-under-test/',
    ]) {
      listener?.({}, { tab: { id: 7 }, url, frameId: 0 }, vi.fn());
      expect(router).toHaveBeenLastCalledWith({}, { senderTabId: 7, senderFrameId: 0 });
    }
  });

  it('registers recovery triggers, initializes credentials, and routes async messages', async () => {
    const chromeApi = buildChromeApi();
    const requestRecoveryScan = vi.fn(async () => undefined);
    const handleBrowserStartup = vi.fn(async () => undefined);
    const initialize = vi.fn(async () => undefined);
    const routerResponse: ExtensionResponse = {
      version: 1,
      requestId: 'req_1',
      ok: true,
      data: { connected: true },
    };
    const router = vi.fn(async () => routerResponse);
    const onError = vi.fn();

    const registration = registerBackground({
      api: chromeApi.api,
      router,
      recovery: { requestRecoveryScan, handleBrowserStartup },
      credentialStore: { initialize },
      onError,
    });
    await registration.ready;

    expect(initialize).toHaveBeenCalledTimes(1);
    expect(chromeApi.createAlarm).toHaveBeenCalledWith(RECOVERY_ALARM_NAME, {
      periodInMinutes: 1,
    });
    expect(chromeApi.events.installed.listeners).toHaveLength(1);
    expect(chromeApi.events.startup.listeners).toHaveLength(1);
    expect(chromeApi.events.message.listeners).toHaveLength(1);
    expect(chromeApi.events.alarm.listeners).toHaveLength(1);
    expect(chromeApi.events.removed.listeners).toHaveLength(1);
    expect(chromeApi.events.updated.listeners).toHaveLength(1);

    chromeApi.events.startup.listeners[0]?.();
    chromeApi.events.alarm.listeners[0]?.({ name: RECOVERY_ALARM_NAME });
    chromeApi.events.alarm.listeners[0]?.({ name: 'unrelated' });
    chromeApi.events.removed.listeners[0]?.(7);
    chromeApi.events.updated.listeners[0]?.(7, {}, {});
    const sendResponse = vi.fn();
    const keepChannelOpen = chromeApi.events.message.listeners[0]?.(
      { type: 'system.ping' },
      { tab: { id: 7 } },
      sendResponse,
    );
    await vi.waitFor(() => {
      expect(handleBrowserStartup).toHaveBeenCalledTimes(1);
      expect(requestRecoveryScan).toHaveBeenCalledTimes(2);
      expect(sendResponse).toHaveBeenCalledWith(routerResponse);
    });

    expect(keepChannelOpen).toBe(true);
    expect(router).toHaveBeenCalledWith(
      { type: 'system.ping' },
      { senderTabId: 7, senderFrameId: null },
    );
    expect(onError).not.toHaveBeenCalled();
  });

  it('preserves the scheduled one-minute tick when the worker wakes again', async () => {
    const chromeApi = buildChromeApi();
    chromeApi.getAlarm.mockResolvedValue({ periodInMinutes: 1 });
    await registerBackground({
      api: chromeApi.api,
      router: vi.fn(),
      recovery: {
        requestRecoveryScan: async () => undefined,
        handleBrowserStartup: async () => undefined,
      },
      credentialStore: { initialize: async () => undefined },
    }).ready;
    expect(chromeApi.createAlarm).not.toHaveBeenCalled();
  });

  it('configures toolbar Side Panel behavior after installation', async () => {
    const chromeApi = buildChromeApi();
    const registration = registerBackground({
      api: chromeApi.api,
      router: vi.fn(async () => ({
        version: 1 as const,
        requestId: 'req',
        ok: true as const,
        data: {},
      })),
      recovery: {
        requestRecoveryScan: vi.fn(async () => undefined),
        handleBrowserStartup: vi.fn(async () => undefined),
      },
      credentialStore: { initialize: vi.fn(async () => undefined) },
      onError: vi.fn(),
    });
    await registration.ready;

    chromeApi.events.installed.listeners[0]?.();
    await vi.waitFor(() => {
      expect(chromeApi.setPanelBehavior).toHaveBeenCalledWith({
        openPanelOnActionClick: true,
      });
    });
  });

  it('preserves requestId on unexpected router failure and dispatches attachment GC alarm', async () => {
    const chromeApi = buildChromeApi();
    const onAttachmentGc = vi.fn(async () => undefined);
    const registration = registerBackground({
      api: chromeApi.api,
      router: vi.fn(async () => {
        throw new Error('router boom');
      }),
      recovery: {
        requestRecoveryScan: vi.fn(async () => undefined),
        handleBrowserStartup: vi.fn(async () => undefined),
      },
      credentialStore: { initialize: vi.fn(async () => undefined) },
      onAttachmentGc,
      onError: vi.fn(),
    });
    await registration.ready;

    const sendResponse = vi.fn();
    chromeApi.events.message.listeners[0]?.(
      { version: 1, requestId: 'req_42', type: 'system.ping' },
      { tab: { id: 7 } },
      sendResponse,
    );
    chromeApi.events.alarm.listeners[0]?.({ name: 'attachment-orphan-gc' });

    await vi.waitFor(() => {
      expect(sendResponse).toHaveBeenCalledWith({
        version: 1,
        requestId: 'req_42',
        ok: false,
        error: {
          code: 'BACKGROUND_UNAVAILABLE',
          message: 'Background service is unavailable.',
        },
      });
      expect(onAttachmentGc).toHaveBeenCalledTimes(1);
    });
  });
});
