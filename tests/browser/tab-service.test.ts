import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserTabError,
  TabService,
  type BrowserTabLike,
  type ChromeTabsApi,
} from '../../src/browser/tab-service';

type UpdatedListener = (
  tabId: number,
  changeInfo: Readonly<{ status?: string; url?: string }>,
  tab: BrowserTabLike,
) => void;

function tabsApi(initial: readonly BrowserTabLike[] = []): ChromeTabsApi & {
  emitUpdated(tabId: number, status?: string, url?: string): void;
  emitRemoved(tabId: number): void;
} {
  const tabs = new Map(initial.flatMap((tab) => (tab.id === undefined ? [] : [[tab.id, tab]])));
  const listeners = new Set<UpdatedListener>();
  const removedListeners = new Set<(tabId: number) => void>();
  return {
    query: vi.fn(async () => [...tabs.values()]),
    get: vi.fn(async (tabId) => {
      const tab = tabs.get(tabId);
      if (!tab) throw new Error(`Raw missing tab ${tabId}`);
      return tab;
    }),
    create: vi.fn(async ({ url, active }) => {
      const tab = {
        id: 91,
        windowId: 3,
        url,
        title: 'New tab',
        active,
        status: 'complete',
      };
      tabs.set(91, tab);
      return tab;
    }),
    update: vi.fn(async (tabId, changes) => {
      const tab = tabs.get(tabId);
      if (!tab) throw new Error('Raw missing tab');
      const updated = {
        ...tab,
        ...changes,
        status: changes.url ? 'loading' : tab.status,
      };
      tabs.set(tabId, updated);
      return updated;
    }),
    remove: vi.fn(async (tabId) => {
      tabs.delete(tabId);
    }),
    reload: vi.fn(async () => undefined),
    onUpdated: {
      addListener: (listener) => listeners.add(listener),
      removeListener: (listener) => listeners.delete(listener),
    },
    onRemoved: {
      addListener: (listener) => removedListeners.add(listener),
      removeListener: (listener) => removedListeners.delete(listener),
    },
    emitUpdated(tabId, status, url) {
      const changes = {
        ...(status === undefined ? {} : { status }),
        ...(url === undefined ? {} : { url }),
      };
      const tab = { ...tabs.get(tabId), id: tabId, ...changes };
      tabs.set(tabId, tab);
      for (const listener of listeners) listener(tabId, changes, tab);
    },
    emitRemoved(tabId) {
      tabs.delete(tabId);
      for (const listener of removedListeners) listener(tabId);
    },
  };
}

const HTTP_TAB: BrowserTabLike = {
  id: 7,
  windowId: 2,
  url: 'http://intranet.local/app',
  title: 'Internal application',
  active: false,
  status: 'complete',
};

afterEach(() => {
  vi.useRealTimers();
});

describe('TabService', () => {
  it('lists bounded tab metadata and marks protected tabs uncontrollable', async () => {
    const api = tabsApi([
      HTTP_TAB,
      {
        id: 8,
        windowId: 2,
        url: 'chrome://settings',
        title: 'x'.repeat(700),
        active: true,
        status: 'complete',
      },
    ]);
    const service = new TabService(api);

    await expect(service.list()).resolves.toEqual([
      {
        tabId: 7,
        windowId: 2,
        url: 'http://intranet.local/app',
        title: 'Internal application',
        active: false,
        controllable: true,
      },
      expect.objectContaining({
        tabId: 8,
        url: 'chrome://settings',
        active: true,
        controllable: false,
        title: 'x'.repeat(500),
      }),
    ]);
  });

  it('strips URL fragments, userinfo, and sensitive query parameters when listing tabs', async () => {
    const api = tabsApi([
      {
        id: 11,
        windowId: 1,
        url: 'http://127.0.0.1:43130/#token=fake-console-viewer-secret',
        title: 'Sandbox Audit',
        active: false,
        status: 'complete',
      },
      {
        id: 12,
        windowId: 1,
        url: 'https://alice:fake-pass@app.example.com/report?api_key=fake-key&page=2#access_token=fake-oauth',
        title: 'Private Report',
        active: true,
        status: 'complete',
      },
    ]);
    const listed = await new TabService(api).list();

    expect(listed).toEqual([
      {
        tabId: 11,
        windowId: 1,
        url: 'http://127.0.0.1:43130/',
        title: 'Sandbox Audit',
        active: false,
        controllable: true,
      },
      {
        tabId: 12,
        windowId: 1,
        url: 'https://app.example.com/report?api_key=%5Bredacted%5D&page=2',
        title: 'Private Report',
        active: true,
        controllable: false,
      },
    ]);
    const serialized = JSON.stringify(listed);
    expect(serialized).not.toContain('fake-console-viewer-secret');
    expect(serialized).not.toContain('fake-pass');
    expect(serialized).not.toContain('fake-key');
    expect(serialized).not.toContain('fake-oauth');
  });

  it('opens, activates, and closes only explicit controllable tabs', async () => {
    const api = tabsApi([HTTP_TAB]);
    const service = new TabService(api);

    await expect(service.get(7)).resolves.toMatchObject({
      tabId: 7,
      url: 'http://intranet.local/app',
    });
    await expect(service.open('about:blank', true)).resolves.toMatchObject({
      tabId: 91,
    });
    await expect(service.activate(7)).resolves.toMatchObject({
      tabId: 7,
      active: true,
    });
    await service.close(7);

    expect(api.create).toHaveBeenCalledWith({
      url: 'about:blank',
      active: true,
    });
    expect(api.update).toHaveBeenCalledWith(7, { active: true });
    expect(api.remove).toHaveBeenCalledWith(7);
  });

  it.each([
    'chrome://settings',
    'devtools://devtools/bundled/inspector.html',
    'file:///tmp/private.txt',
    'https://user:password@example.com/private',
    'https://chromewebstore.google.com/detail/example',
  ])('rejects protected navigation targets: %s', async (url) => {
    const api = tabsApi([HTTP_TAB]);
    const service = new TabService(api);

    await expect(service.open(url, true)).rejects.toMatchObject({
      code: 'URL_NOT_ALLOWED',
    });
    await expect(service.navigate(7, url)).rejects.toBeInstanceOf(BrowserTabError);

    expect(api.create).not.toHaveBeenCalled();
    expect(api.update).not.toHaveBeenCalled();
  });

  it('navigates and resolves after the matching tab completes', async () => {
    const api = tabsApi([HTTP_TAB]);
    const service = new TabService(api, { loadTimeoutMs: 1_000 });

    const navigation = service.navigate(7, 'https://example.com/next');
    await vi.waitFor(() => expect(api.update).toHaveBeenCalledOnce());
    api.emitUpdated(88, 'complete');
    api.emitUpdated(7, 'complete');

    await expect(navigation).resolves.toMatchObject({
      tabId: 7,
      url: 'https://example.com/next',
    });
  });

  it('propagates a rejected navigation even when the previous page finishes first', async () => {
    const api = tabsApi([{ ...HTTP_TAB, status: 'loading' }]);
    let rejectUpdate: ((error: Error) => void) | undefined;
    vi.spyOn(api, 'update').mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectUpdate = reject;
        }),
    );
    const navigation = new TabService(api).navigate(7, 'https://example.com/next');
    await vi.waitFor(() => expect(rejectUpdate).toBeDefined());
    api.emitUpdated(7, 'complete');
    rejectUpdate?.(new Error('Navigation rejected'));
    await expect(navigation).rejects.toMatchObject({
      code: 'BROWSER_OPERATION_FAILED',
    });
  });

  it('waits past a complete old document with a pending URL and accepts a redirect', async () => {
    const api = tabsApi([HTTP_TAB]);
    const destination = 'https://example.com/next';
    const final = 'https://example.com/redirected';
    vi.spyOn(api, 'update').mockResolvedValue({
      ...HTTP_TAB,
      pendingUrl: destination,
    });
    const received = vi.fn();
    const navigation = new TabService(api).navigate(7, destination).then(received);
    await vi.waitFor(() => expect(api.update).toHaveBeenCalledOnce());
    api.emitUpdated(7, 'complete');
    await Promise.resolve();
    expect(received).not.toHaveBeenCalled();
    api.emitUpdated(7, 'loading', final);
    api.emitUpdated(7, 'complete', final);
    await navigation;
    expect(received).toHaveBeenCalledWith(expect.objectContaining({ url: final }));
  });

  it('accepts a same-document navigation that reports only a URL change', async () => {
    const api = tabsApi([HTTP_TAB]);
    const destination = `${HTTP_TAB.url}#section`;
    vi.spyOn(api, 'update').mockResolvedValue({
      ...HTTP_TAB,
      pendingUrl: destination,
    });
    const navigation = new TabService(api, { loadTimeoutMs: 500 }).navigate(7, destination);
    await vi.waitFor(() => expect(api.update).toHaveBeenCalledOnce());
    api.emitUpdated(7, undefined, destination);
    await expect(navigation).resolves.toMatchObject({ url: destination });
  });

  it('remembers a fast reload that completes before the command is acknowledged', async () => {
    const api = tabsApi([HTTP_TAB]);
    let acknowledge: (() => void) | undefined;
    vi.spyOn(api, 'reload').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          acknowledge = resolve;
        }),
    );
    const received = vi.fn();
    const reload = new TabService(api).reload(7).then(received);
    await vi.waitFor(() => expect(acknowledge).toBeDefined());
    api.emitUpdated(7, 'loading');
    api.emitUpdated(7, 'complete');
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(received).not.toHaveBeenCalled();
    acknowledge?.();
    await reload;
    expect(received).toHaveBeenCalledWith(expect.objectContaining({ url: HTTP_TAB.url }));
  });

  it('times out reload without leaking a raw Chrome error', async () => {
    vi.useFakeTimers();
    const api = tabsApi([HTTP_TAB]);
    const service = new TabService(api, { loadTimeoutMs: 250 });

    const reload = service.reload(7).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(251);

    await expect(reload).resolves.toMatchObject({ code: 'LOAD_TIMEOUT' });
    await expect(reload).resolves.not.toMatchObject({
      message: expect.stringMatching(/Raw/),
    });
  });

  it('aborts navigate immediately on AbortSignal and survives redirects without resetting load state', async () => {
    const api = tabsApi([HTTP_TAB]);
    const service = new TabService(api, { loadTimeoutMs: 5_000 });
    const controller = new AbortController();
    const pending = service.navigate(7, 'https://example.com/slow', controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

    const redirectPending = service.navigate(7, 'https://example.com/start');
    await vi.waitFor(() =>
      expect(api.update).toHaveBeenCalledWith(7, {
        url: 'https://example.com/start',
      }),
    );
    // Initial loading event for requested URL, followed by redirect loading event to another URL.
    api.emitUpdated(7, 'loading', 'https://example.com/start');
    api.emitUpdated(7, 'loading', HTTP_TAB.url);
    api.emitUpdated(7, 'complete', 'https://example.com/final');
    await expect(redirectPending).resolves.toMatchObject({
      tabId: 7,
      url: 'https://example.com/final',
    });

    const removedPending = service.navigate(7, 'https://example.com/will-close');
    await vi.waitFor(() =>
      expect(api.update).toHaveBeenCalledWith(7, {
        url: 'https://example.com/will-close',
      }),
    );
    api.emitRemoved(7);
    await expect(removedPending).rejects.toMatchObject({
      code: 'TAB_NOT_FOUND',
    });
  });

  it('does not remove a tab when AbortSignal fires while tab lookup is in flight', async () => {
    let resolveLookup!: (tab: BrowserTabLike) => void;
    const api = tabsApi([HTTP_TAB]);
    api.get = vi.fn(
      () =>
        new Promise<BrowserTabLike>((resolve) => {
          resolveLookup = resolve;
        }),
    );
    const service = new TabService(api);
    const controller = new AbortController();

    const closing = service.close(7, controller.signal);
    controller.abort();
    resolveLookup(HTTP_TAB);

    await expect(closing).rejects.toMatchObject({ name: 'AbortError' });
    expect(api.remove).not.toHaveBeenCalled();
  });

  it('includes a priority task tab beyond index 80 within the 80-tab cap', async () => {
    const manyTabs: BrowserTabLike[] = Array.from({ length: 85 }, (_, index) => ({
      id: 101 + index,
      windowId: 1,
      url: `https://example.com/tab-${String(index + 1)}`,
      title: `Tab ${String(index + 1)}`,
      active: index === 0,
      status: 'complete',
    }));
    const service = new TabService(tabsApi(manyTabs));

    const listed = await service.list(185);

    expect(listed).toHaveLength(80);
    expect(listed.some((tab) => tab.tabId === 185)).toBe(true);
  });
});
