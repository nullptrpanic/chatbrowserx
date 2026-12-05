import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RuntimePort } from '../../../src/platform/chrome/runtime-port';
import type {
  PanelMessageSourcePage,
  PanelSnapshot,
} from '../../../src/shared/protocol/panel-types';
import {
  createChromePanelEnvironment,
  PanelClient,
} from '../../../src/side-panel/state/panel-client';
import { parsePanelSettings, parsePanelSnapshot } from '../../../src/side-panel/state/panel-state';

/** Builds a valid sanitized snapshot at one deterministic task sequence. */
function snapshot(sequence = 1): PanelSnapshot {
  const task = {
    id: 'task_1',
    latestRunId: null,
    runs: [],
    detailLevel: 'summary' as const,
    status: 'planning' as const,
    goal: 'Task',
    tabId: 7,
    createdAt: 1_000,
    updatedAt: 1_000,
    sequence,
    detailItemCount: 0,
    contextCleared: false,
    lastError: null,
    events: [],
    toolResults: [],
    supplements: [],
  };
  return {
    stateVersion: sequence,
    generatedAt: 1_000 + sequence,
    tab: {
      id: 7,
      title: 'Example',
      url: 'https://example.com',
      origin: 'https://example.com',
      supported: true,
      hasPermission: true,
    },
    conversation: {
      id: 'conversation_1',
      title: 'Task',
      tabId: 7,
      createdAt: 1_000,
      updatedAt: 1_000,
      taskStatus: 'planning',
    },
    conversations: [],
    messages: [],
    tasks: [task],
    task,
    settings: {
      model: 'gpt-5.6-terra',
      reasoningEffort: 'medium',
      systemPrompt: '',
      language: 'system',
      hasAccessToken: true,
    },
  };
}

const sourcePage: PanelMessageSourcePage = {
  title: 'Median of Two Sorted Arrays',
  url: 'https://leetcode.com/problems/median-of-two-sorted-arrays/description/',
  favIconUrl: 'https://leetcode.com/favicon.ico',
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('PanelClient', () => {
  it('shows a new supplement from the snapshot while retaining loaded execution details', async () => {
    let sequence = 1;
    const supplements = [
      {
        id: 'supplement_a',
        text: 'First detail',
        attachmentIds: [],
        createdAt: 1_000,
        applicationState: 'applied' as 'applied' | 'pending',
        detailIndex: 1,
      },
    ];
    const observed: string[][] = [];
    const send: RuntimePort['send'] = async (message) => {
      if (message.type === 'chat.supplement') {
        sequence++;
        supplements.push({
          id: 'supplement_b',
          text: 'Second detail',
          attachmentIds: [],
          createdAt: 1_100,
          applicationState: 'pending',
          detailIndex: 2,
        });
      }
      const current = snapshot(sequence);
      const currentTask = current.tasks[0];
      if (!currentTask) throw new Error('Task fixture is missing.');
      const liveTask = {
        ...currentTask,
        liveSupplements: supplements.flatMap(({ id, text, attachmentIds, applicationState }) =>
          applicationState === 'pending' ? [{ id, text, attachmentIds }] : [],
        ),
      };
      return {
        version: 1,
        requestId: message.requestId,
        ok: true,
        data:
          message.type === 'panel.getSnapshot'
            ? { ...current, tasks: [liveTask], task: liveTask }
            : message.type === 'panel.getTaskDetails'
              ? {
                  ...currentTask,
                  detailLevel: 'full',
                  supplements: [...supplements],
                }
              : { accepted: true, id: 'supplement_b' },
      };
    };
    const client = new PanelClient({ send }, { getActiveTab: async () => snapshot().tab });
    try {
      await client.connect();
      await client.loadTaskDetails('task_1');
      client.subscribe(() =>
        observed.push(client.getSnapshot().snapshot?.task?.supplements.map(({ id }) => id) ?? []),
      );
      await client.supplement('Second detail', []);
      expect(observed.length).toBeGreaterThan(0);
      expect(observed.every((ids) => ids.includes('supplement_a'))).toBe(true);
      expect(client.getSnapshot().snapshot?.task?.liveSupplements).toMatchObject([
        { id: 'supplement_b' },
      ]);
      await client.loadTaskDetails('task_1');
      expect(client.getSnapshot().snapshot?.task?.liveSupplements).toMatchObject([
        { id: 'supplement_b' },
      ]);
      expect(client.getSnapshot().snapshot?.task?.supplements).toMatchObject([
        { id: 'supplement_a', applicationState: 'applied' },
        { id: 'supplement_b', applicationState: 'pending' },
      ]);
      await client.refresh();
      expect(client.getSnapshot().snapshot?.task?.supplements).toHaveLength(2);
      supplements.length = 0;
      sequence++;
      await client.loadTaskDetails('task_1');
      expect(client.getSnapshot().snapshot?.task?.supplements).toEqual([]);
    } finally {
      client.dispose();
    }
  });

  it('reconciles page-owned translation state after Escape without reloading chat history', async () => {
    let active = false;
    let notify!: (value: unknown) => void;
    const send = vi.fn<RuntimePort['send']>(async (m) => {
      if (m.type === 'translation.toggle') active = !active;
      return {
        version: 1,
        requestId: m.requestId,
        ok: true,
        data:
          m.type === 'panel.getSnapshot'
            ? snapshot()
            : m.type.startsWith('translation.')
              ? { active }
              : {},
      };
    });
    const client = new PanelClient(
      {
        send,
        subscribe: (fn) => {
          notify = fn;
          return () => {};
        },
      },
      { getActiveTab: async () => snapshot().tab },
    );
    await client.connect();
    try {
      await client.toggleRegionTranslation();
      expect(client.getSnapshot().regionTranslationActive).toBe(true);
      active = false;
      notify({
        version: 1,
        type: 'translation.stateChanged',
        tabId: 7,
      });
      await vi.waitFor(() => expect(client.getSnapshot().regionTranslationActive).toBe(false));
      expect(send.mock.calls.filter(([m]) => m.type === 'panel.getSnapshot')).toHaveLength(1);
    } finally {
      client.dispose();
    }
  });
  it('does not reuse the cached tab when no active page remains for capture', async () => {
    const environment = {
      getActiveTab: vi
        .fn<() => Promise<PanelSnapshot['tab'] | null>>()
        .mockResolvedValue(snapshot().tab),
    };
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data: message.type === 'panel.getSnapshot' ? snapshot() : {},
    }));
    const client = new PanelClient({ send }, environment, {
      pollIntervalMs: 60_000,
    });
    await client.connect();
    try {
      environment.getActiveTab.mockResolvedValue(null);
      send.mockClear();
      await expect(client.captureScreenshot('viewport')).rejects.toThrow('TAB_NOT_VISIBLE');
      expect(send).not.toHaveBeenCalled();
    } finally {
      client.dispose();
    }
  });

  it.each(['viewport', 'region'] as const)(
    'captures %s on the newly active tab before the next poll',
    async (mode) => {
      let activeTabId = 7;
      const send = vi.fn<RuntimePort['send']>(async (message) => ({
        version: 1,
        requestId: message.requestId,
        ok: true,
        data: message.type === 'panel.getSnapshot' ? snapshot() : { id: 'attachment_capture' },
      }));
      const client = new PanelClient(
        { send },
        {
          getActiveTab: vi.fn(async () => ({
            ...snapshot().tab,
            id: activeTabId,
          })),
        },
        { pollIntervalMs: 60_000 },
      );
      await client.connect();
      try {
        activeTabId = 9;
        await expect(client.captureScreenshot(mode)).resolves.toBe('attachment_capture');
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'screenshot.capture',
            payload: { tabId: 9, mode },
          }),
        );
      } finally {
        client.dispose();
      }
    },
  );

  it('refreshes once for a newer pushed state version and ignores duplicate notifications', async () => {
    let current = { ...snapshot(), stateVersion: 1 };
    let notify: ((value: unknown) => void) | undefined;
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data: message.type === 'panel.getSnapshot' ? current : { connected: true },
    }));
    const client = new PanelClient(
      {
        send,
        subscribe(listener) {
          notify = listener;
          return () => {
            notify = undefined;
          };
        },
      },
      { getActiveTab: vi.fn(async () => snapshot().tab) },
      { pollIntervalMs: 60_000 },
    );
    await client.connect();

    current = { ...snapshot(2), stateVersion: 2 };
    notify?.({ version: 1, type: 'panel.stateChanged', stateVersion: 2 });
    await vi.waitFor(() => {
      expect(client.getSnapshot().snapshot?.stateVersion).toBe(2);
    });
    notify?.({ version: 1, type: 'panel.stateChanged', stateVersion: 2 });
    await Promise.resolve();

    expect(
      send.mock.calls.filter(([message]) => message.type === 'panel.getSnapshot'),
    ).toHaveLength(2);
    client.dispose();
  });

  it('uses a version-only recovery poll when durable state is unchanged', async () => {
    vi.useFakeTimers();
    const current = { ...snapshot(), stateVersion: 7 };
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data:
        message.type === 'panel.getSnapshot'
          ? current
          : message.type === 'sandbox.getConsole'
            ? { url: 'http://127.0.0.1:43130/#token=viewer-token' }
            : message.type === 'panel.getStateVersion'
              ? { stateVersion: 7 }
              : { connected: true },
    }));
    const client = new PanelClient(
      { send },
      { getActiveTab: vi.fn(async () => snapshot().tab) },
      { pollIntervalMs: 250 },
    );
    await client.connect();

    await vi.advanceTimersByTimeAsync(250);

    expect(
      send.mock.calls.filter(([message]) => message.type === 'panel.getSnapshot'),
    ).toHaveLength(1);
    expect(
      send.mock.calls.filter(([message]) => message.type === 'panel.getStateVersion'),
    ).toHaveLength(1);
    expect(
      send.mock.calls.filter(([message]) => message.type === 'sandbox.getConsole'),
    ).toHaveLength(2);
    client.dispose();
  });

  it.each([
    {
      name: 'same-tab navigation',
      change: { url: 'https://example.com/next' },
    },
    { name: 'a title-only update', change: { title: 'Updated document' } },
    { name: 'an active-tab switch', change: { id: 9 } },
    {
      name: 'metadata exceeding the snapshot limits',
      change: {
        title: 'T'.repeat(501),
        url: `https://example.com/${'x'.repeat(4_096)}`,
      },
      visible: {
        title: 'T'.repeat(500),
        url: `https://example.com/${'x'.repeat(4_076)}`,
      },
    },
  ])('refreshes once on polling after $name without a task version change', async (testCase) => {
    vi.useFakeTimers();
    let current = snapshot();
    let browserTab = current.tab;
    vi.stubGlobal('chrome', {
      tabs: { query: vi.fn(async () => [browserTab]) },
    });
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data:
        message.type === 'panel.getSnapshot'
          ? current
          : message.type === 'panel.getStateVersion'
            ? { stateVersion: 1 }
            : {},
    }));
    const client = new PanelClient({ send }, createChromePanelEnvironment());
    try {
      await client.connect();
      browserTab = { ...browserTab, ...testCase.change };
      const visible = testCase.visible ?? testCase.change;
      current = { ...current, tab: { ...current.tab, ...visible } };

      await vi.advanceTimersByTimeAsync(5_000);

      expect(client.getSnapshot().snapshot).toMatchObject({
        stateVersion: 1,
        tab: visible,
        conversation: { id: 'conversation_1' },
        task: { id: 'task_1', tabId: 7 },
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(
        send.mock.calls.filter(([message]) => message.type === 'panel.getSnapshot'),
      ).toHaveLength(2);
      expect(
        send.mock.calls.filter(([message]) => message.type === 'panel.getStateVersion'),
      ).toHaveLength(2);
    } finally {
      client.dispose();
    }
  });

  it('renders the panel before a non-blocking Sandbox console probe completes', async () => {
    let resolveConsole: ((value: string) => void) | undefined;
    const consoleUrl = new Promise<string>((resolve) => {
      resolveConsole = resolve;
    });
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data:
        message.type === 'panel.getSnapshot'
          ? snapshot()
          : message.type === 'sandbox.getConsole'
            ? { url: await consoleUrl }
            : { connected: true },
    }));
    const openSandboxConsole = vi.fn(async () => undefined);
    const client = new PanelClient(
      { send },
      { getActiveTab: vi.fn(async () => snapshot().tab), openSandboxConsole },
      { pollIntervalMs: 60_000 },
    );

    await client.connect();

    expect(client.getSnapshot()).toMatchObject({
      status: 'ready',
      sandboxConsoleUrl: null,
      sandboxConsoleStatus: 'checking',
      snapshot: { tab: { id: 7 } },
    });

    resolveConsole?.('http://127.0.0.1:43130/#token=viewer-token');
    await vi.waitFor(() => {
      expect(client.getSnapshot().sandboxConsoleUrl).toBe(
        'http://127.0.0.1:43130/#token=viewer-token',
      );
      expect(client.getSnapshot()).toMatchObject({
        sandboxConsoleStatus: 'connected',
      });
    });
    await client.openSandboxConsole();

    expect(openSandboxConsole).toHaveBeenCalledWith('http://127.0.0.1:43130/#token=viewer-token');
    client.dispose();
  });

  it('records an unavailable Sandbox console only after its non-blocking probe fails', async () => {
    const send = vi.fn<RuntimePort['send']>(async (message) =>
      message.type === 'sandbox.getConsole'
        ? {
            version: 1,
            requestId: message.requestId,
            ok: false,
            error: {
              code: 'SANDBOX_UNAVAILABLE',
              message: 'Sandbox is unavailable.',
            },
          }
        : {
            version: 1,
            requestId: message.requestId,
            ok: true,
            data: message.type === 'panel.getSnapshot' ? snapshot() : { connected: true },
          },
    );
    const client = new PanelClient(
      { send },
      { getActiveTab: vi.fn(async () => snapshot().tab) },
      { pollIntervalMs: 60_000 },
    );

    await client.connect();

    await vi.waitFor(() => {
      expect(client.getSnapshot()).toMatchObject({
        sandboxConsoleUrl: null,
        sandboxConsoleStatus: 'unavailable',
      });
    });
    client.dispose();
  });

  it('sends the explicit cancelled-task context clear command and refreshes shared state', async () => {
    const current = snapshot();
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data: message.type === 'panel.getSnapshot' ? current : {},
    }));
    const client = new PanelClient(
      { send },
      { getActiveTab: vi.fn(async () => snapshot().tab) },
      { pollIntervalMs: 60_000 },
    );
    await client.connect();

    await client.clearTaskContext('task_1');

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'task.clearContext',
        payload: { taskId: 'task_1' },
      }),
    );
    expect(
      send.mock.calls.filter(([message]) => message.type === 'panel.getSnapshot'),
    ).toHaveLength(2);
    client.dispose();
  });

  it('opens the saved source URL without reusing a previously recorded tab', async () => {
    const get = vi.fn(async () => ({ id: 17, windowId: 4 }));
    const update = vi.fn(async () => ({ id: 17 }));
    const create = vi.fn(async () => ({ id: 18 }));
    const focusWindow = vi.fn(async () => ({ id: 4 }));
    vi.stubGlobal('chrome', {
      tabs: { query: vi.fn(), get, update, create },
      windows: { update: focusWindow },
    });
    const environment = createChromePanelEnvironment() as ReturnType<
      typeof createChromePanelEnvironment
    > & {
      openSourcePage(source: PanelMessageSourcePage): Promise<void>;
    };

    await environment.openSourcePage(sourcePage);

    expect(create).toHaveBeenCalledWith({ url: sourcePage.url, active: true });
    expect(get).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(focusWindow).not.toHaveBeenCalled();
  });

  it('opens the Sandbox console URL in an active browser tab', async () => {
    const create = vi.fn(async () => ({ id: 18 }));
    vi.stubGlobal('chrome', {
      tabs: { query: vi.fn(), create },
    });
    const environment = createChromePanelEnvironment();

    await environment.openSandboxConsole?.('http://127.0.0.1:43130/#token=viewer-token');

    expect(create).toHaveBeenCalledWith({
      url: 'http://127.0.0.1:43130/#token=viewer-token',
      active: true,
    });
  });

  it('accepts a bounded source page snapshot on a user message', () => {
    expect(
      parsePanelSnapshot({
        ...snapshot(),
        messages: [
          {
            id: 'message_source',
            taskId: 'task_1',
            role: 'user',
            status: 'complete',
            text: 'Fill in this solution',
            attachmentIds: [],
            sourcePage: {
              title: 'Median of Two Sorted Arrays',
              url: 'https://leetcode.com/problems/median-of-two-sorted-arrays/description/',
              favIconUrl: 'https://leetcode.com/favicon.ico',
            },
            createdAt: 1_000,
            updatedAt: 1_000,
          },
        ],
      }),
    ).toMatchObject({
      messages: [
        {
          sourcePage: {
            title: 'Median of Two Sorted Arrays',
            url: 'https://leetcode.com/problems/median-of-two-sorted-arrays/description/',
          },
        },
      ],
    });
  });

  it('accepts the projected task application state on a user supplement', () => {
    const base = snapshot();
    const task = {
      ...base.tasks[0],
      supplements: [
        {
          id: 'supplement_pending',
          text: 'Use Go instead.',
          attachmentIds: [],
          createdAt: 1_100,
          applicationState: 'pending' as const,
          detailIndex: 1,
        },
      ],
    };

    expect(
      parsePanelSnapshot({
        ...base,
        tasks: [task],
        task,
      }).task?.supplements[0]?.applicationState,
    ).toBe('pending');
  });

  it('rejects incomplete panel records instead of repairing an older projection', () => {
    const base = snapshot();
    const withoutStateVersion: Record<string, unknown> = { ...base };
    Reflect.deleteProperty(withoutStateVersion, 'stateVersion');
    expect(() => parsePanelSnapshot(withoutStateVersion)).toThrow();

    const task = base.task;
    if (task === null) throw new Error('Task fixture is incomplete.');
    const incompleteTask: Record<string, unknown> = { ...task };
    Reflect.deleteProperty(incompleteTask, 'detailItemCount');
    expect(() =>
      parsePanelSnapshot({
        ...base,
        tasks: [incompleteTask],
        task: incompleteTask,
      }),
    ).toThrow();
  });

  it('parses settings snapshots cleanly without retired fields', () => {
    expect(
      parsePanelSettings({
        model: 'gpt-5.6-terra',
        reasoningEffort: 'medium',
        systemPrompt: '',
        language: 'zh-CN',
        hasAccessToken: true,
      }),
    ).toMatchObject({ model: 'gpt-5.6-terra', hasAccessToken: true });
  });

  it('loads persisted credentials through the explicit settings query', async () => {
    const editableSettings = {
      model: 'gpt-5.6-terra',
      reasoningEffort: 'high' as const,
      systemPrompt: 'Be precise',
      language: 'zh-CN' as const,
      accessToken: 'saved-token',
      models: [
        {
          id: 'hidden-model',
          name: 'Hidden model',
          hidden: true,
          defaultReasoningEffort: 'medium',
          reasoningEfforts: ['medium'],
          contextWindow: 100000,
        },
      ],
    };
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data: message.type === 'settings.get' ? editableSettings : {},
    }));
    const client = new PanelClient(
      { send },
      {
        getActiveTab: vi.fn(async () => snapshot().tab),
      },
      { pollIntervalMs: 60_000 },
    );

    await expect(client.getSettings()).resolves.toEqual({
      ...editableSettings,
      sandboxServer: '',
      sandboxToken: '',
      credentialSource: 'manual',
      providerId: '',
      providers: [],
      authPath: '',
      modelDiscoveryFailed: false,
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'settings.get', payload: {} }),
    );
    client.dispose();
  });

  it('connects through a full snapshot and can start a clean conversation draft', async () => {
    const runtime: RuntimePort = {
      send: vi.fn(async (message) => ({
        version: 1 as const,
        requestId: message.requestId,
        ok: true as const,
        data: message.type === 'panel.getSnapshot' ? snapshot() : { connected: true },
      })),
    };
    const client = new PanelClient(
      runtime,
      {
        getActiveTab: vi.fn(async () => snapshot().tab),
      },
      { pollIntervalMs: 60_000 },
    );

    await client.connect();
    expect(client.getSnapshot()).toMatchObject({
      status: 'ready',
      activeConversationId: undefined,
      snapshot: { task: { sequence: 1 } },
    });

    client.newConversation();
    expect(client.getSnapshot()).toMatchObject({
      activeConversationId: null,
      snapshot: { conversation: null, messages: [], tasks: [], task: null },
    });
    client.dispose();
  });

  it('loads full historical task details on demand and retains them across polling', async () => {
    const summary = snapshot();
    const summaryTask = summary.tasks[0];
    if (summaryTask === undefined) throw new Error('Task fixture is missing.');
    const detailedTask = {
      ...summaryTask,
      detailLevel: 'full' as const,
      sequence: 442,
      updatedAt: 2_000,
      events: Array.from({ length: 100 }, (_, index) => ({
        sequence: index + 343,
        type: index === 99 ? 'task.completed' : 'reasoning.summary-recorded',
        reason: index === 99 ? 'done' : 'progress',
        at: 1_342 + index,
      })),
      toolResults: Array.from({ length: 22 }, (_, index) => ({
        callId: `call_${index}`,
        toolName: 'browser_inspect',
        argumentsJson: '{}',
        output: `output_${index}`,
        detailIndex: 1,
        attachmentIds: [],
      })),
    };
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data:
        message.type === 'panel.getTaskDetails'
          ? detailedTask
          : message.type === 'panel.getSnapshot'
            ? summary
            : { connected: true },
    }));
    const client = new PanelClient(
      { send },
      { getActiveTab: vi.fn(async () => snapshot().tab) },
      { pollIntervalMs: 60_000 },
    );
    await client.connect();

    await client.loadTaskDetails('task_1');
    await client.refresh();

    expect(client.getSnapshot().snapshot?.task).toMatchObject({
      id: 'task_1',
      detailLevel: 'full',
      sequence: 442,
    });
    expect(client.getSnapshot().snapshot?.task?.events).toHaveLength(100);
    expect(client.getSnapshot().snapshot?.task?.events[0]?.sequence).toBe(343);
    expect(client.getSnapshot().snapshot?.task?.toolResults).toHaveLength(22);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'panel.getTaskDetails',
        payload: { taskId: 'task_1' },
      }),
    );
    client.dispose();
  });

  it('keeps loaded tool details mounted while a newer live summary is being expanded', async () => {
    let liveSnapshot = snapshot(1);
    const initialTask = liveSnapshot.tasks[0];
    if (initialTask === undefined) throw new Error('Task fixture is missing.');
    let detailedTask = {
      ...initialTask,
      detailLevel: 'full' as const,
      events: [
        {
          sequence: 1,
          type: 'tool.result-recorded',
          reason: 'browser_inspect_result_recorded',
          at: 1_000,
        },
      ],
      toolResults: [
        {
          callId: 'call_1',
          toolName: 'browser_inspect',
          argumentsJson: '{"tabId":7}',
          output: '{"ok":true}',
          detailIndex: 1,
          attachmentIds: [],
        },
      ],
    };
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data:
        message.type === 'panel.getTaskDetails'
          ? detailedTask
          : message.type === 'panel.getSnapshot'
            ? liveSnapshot
            : { connected: true },
    }));
    const client = new PanelClient(
      { send },
      { getActiveTab: vi.fn(async () => snapshot().tab) },
      { pollIntervalMs: 60_000 },
    );
    await client.connect();
    await client.loadTaskDetails('task_1');

    const nextSnapshot = snapshot(2);
    const nextSummary = nextSnapshot.tasks[0];
    if (nextSummary === undefined) throw new Error('Next task fixture is missing.');
    liveSnapshot = {
      ...nextSnapshot,
      tasks: [{ ...nextSummary, detailItemCount: 2 }],
      task: { ...nextSummary, detailItemCount: 2 },
    };
    await client.refresh();

    expect(client.getSnapshot().snapshot?.task).toMatchObject({
      detailLevel: 'summary',
      sequence: 2,
      detailItemCount: 2,
      toolResults: [{ callId: 'call_1' }],
    });

    detailedTask = {
      ...nextSummary,
      detailLevel: 'full',
      detailItemCount: 2,
      events: [
        ...detailedTask.events,
        {
          sequence: 2,
          type: 'tool.result-recorded',
          reason: 'browser_click_result_recorded',
          at: 1_100,
        },
      ],
      toolResults: [
        ...detailedTask.toolResults,
        {
          callId: 'call_2',
          toolName: 'browser_click',
          argumentsJson: '{"tabId":7,"ref":"e2"}',
          output: '{"ok":true}',
          detailIndex: 1,
          attachmentIds: [],
        },
      ],
    };
    await client.loadTaskDetails('task_1');

    expect(client.getSnapshot().snapshot?.task).toMatchObject({
      detailLevel: 'full',
      sequence: 2,
      toolResults: [{ callId: 'call_1' }, { callId: 'call_2' }],
    });
    client.dispose();
  });

  it('queues a fresh detail read when the live sequence advances during an in-flight read', async () => {
    let liveSnapshot = snapshot(1);
    const firstSummary = liveSnapshot.tasks[0];
    if (firstSummary === undefined) throw new Error('Task fixture is missing.');
    let releaseFirstRead: (() => void) | undefined;
    const firstReadBlocked = new Promise<void>((resolve) => {
      releaseFirstRead = resolve;
    });
    let detailReads = 0;
    const send = vi.fn<RuntimePort['send']>(async (message) => {
      if (message.type === 'panel.getTaskDetails') {
        detailReads += 1;
        const current = liveSnapshot.tasks[0];
        if (current === undefined) throw new Error('Current task fixture is missing.');
        if (detailReads === 1) await firstReadBlocked;
        return {
          version: 1,
          requestId: message.requestId,
          ok: true,
          data: {
            ...current,
            detailLevel: 'full',
            toolResults: Array.from({ length: current.sequence }, (_, index) => ({
              callId: `call_${String(index + 1)}`,
              toolName: 'browser_inspect',
              argumentsJson: '{}',
              output: '{"ok":true}',
              detailIndex: 1,
              attachmentIds: [],
            })),
          },
        };
      }
      return {
        version: 1,
        requestId: message.requestId,
        ok: true,
        data: message.type === 'panel.getSnapshot' ? liveSnapshot : { connected: true },
      };
    });
    const client = new PanelClient(
      { send },
      { getActiveTab: vi.fn(async () => snapshot().tab) },
      { pollIntervalMs: 60_000 },
    );
    await client.connect();

    const firstLoad = client.loadTaskDetails('task_1');
    const nextSnapshot = snapshot(2);
    liveSnapshot = nextSnapshot;
    await client.refresh();
    const latestLoad = client.loadTaskDetails('task_1');
    releaseFirstRead?.();
    await Promise.all([firstLoad, latestLoad]);

    expect(detailReads).toBe(2);
    expect(client.getSnapshot().snapshot?.task).toMatchObject({
      detailLevel: 'full',
      sequence: 2,
      toolResults: [{ callId: 'call_1' }, { callId: 'call_2' }],
    });
    client.dispose();
  });

  it('submits into the latest conversation restored after reconnecting the panel', async () => {
    const submitted: Array<{
      readonly tabId: number;
      readonly conversationId?: string | undefined;
      readonly text: string;
      readonly attachmentIds: readonly string[];
    }> = [];
    const send = vi.fn<RuntimePort['send']>(async (message) => {
      if (message.type === 'panel.getSnapshot') {
        return {
          version: 1,
          requestId: message.requestId,
          ok: true,
          data: snapshot(),
        };
      }
      if (message.type === 'chat.submit') {
        submitted.push(message.payload);
        return {
          version: 1,
          requestId: message.requestId,
          ok: true,
          data: { task: { conversationId: 'conversation_1' } },
        };
      }
      return { version: 1, requestId: message.requestId, ok: true, data: {} };
    });
    const client = new PanelClient(
      { send },
      { getActiveTab: vi.fn(async () => snapshot().tab) },
      { pollIntervalMs: 60_000 },
    );
    await client.connect();

    await client.submit('Continue the restored task', []);

    expect(submitted).toEqual([
      {
        tabId: 7,
        conversationId: 'conversation_1',
        text: 'Continue the restored task',
        attachmentIds: [],
      },
    ]);
    client.dispose();
  });

  it('includes a stable reply target in chat.submit', async () => {
    const submitted: unknown[] = [];
    const send = vi.fn<RuntimePort['send']>(async (message) => {
      if (message.type === 'panel.getSnapshot') {
        return {
          version: 1,
          requestId: message.requestId,
          ok: true,
          data: snapshot(),
        };
      }
      if (message.type === 'chat.submit') {
        submitted.push(message.payload);
        return {
          version: 1,
          requestId: message.requestId,
          ok: true,
          data: { task: { conversationId: 'conversation_1' } },
        };
      }
      return { version: 1, requestId: message.requestId, ok: true, data: {} };
    });
    const client = new PanelClient(
      { send },
      { getActiveTab: vi.fn(async () => snapshot().tab) },
      { pollIntervalMs: 60_000 },
    );
    await client.connect();

    await client.submit('Explain this further', [], {
      messageId: 'assistant_target',
      taskId: 'task_target',
    });

    expect(submitted).toEqual([
      expect.objectContaining({
        text: 'Explain this further',
        replyTo: { messageId: 'assistant_target', taskId: 'task_target' },
      }),
    ]);
    client.dispose();
  });

  it('uses the active tab at send time when the user switches before the next poll', async () => {
    let activeTabId = 7;
    const submittedTabIds: number[] = [];
    const send = vi.fn<RuntimePort['send']>(async (message) => {
      if (message.type === 'panel.getSnapshot') {
        return {
          version: 1,
          requestId: message.requestId,
          ok: true,
          data: {
            ...snapshot(),
            tab: { ...snapshot().tab, id: activeTabId },
          },
        };
      }
      if (message.type === 'chat.submit') {
        submittedTabIds.push(message.payload.tabId);
        return {
          version: 1,
          requestId: message.requestId,
          ok: true,
          data: { task: { conversationId: 'conversation_1' } },
        };
      }
      return { version: 1, requestId: message.requestId, ok: true, data: {} };
    });
    const client = new PanelClient(
      { send },
      {
        getActiveTab: vi.fn(async () => ({
          ...snapshot().tab,
          id: activeTabId,
        })),
      },
      { pollIntervalMs: 60_000 },
    );
    await client.connect();

    activeTabId = 9;
    await client.submit('Question from the newly active page', []);

    expect(submittedTabIds).toEqual([9]);
    client.dispose();
  });

  it('submits a runtime supplement to the current running task and refreshes it', async () => {
    const sentTypes: string[] = [];
    const send = vi.fn<RuntimePort['send']>(async (message) => {
      sentTypes.push(message.type);
      return {
        version: 1,
        requestId: message.requestId,
        ok: true,
        data:
          message.type === 'panel.getSnapshot'
            ? snapshot()
            : message.type === 'chat.supplement'
              ? { accepted: true, id: 'supplement_1' }
              : {},
      };
    });
    const client = new PanelClient(
      { send },
      { getActiveTab: vi.fn(async () => snapshot().tab) },
      { pollIntervalMs: 60_000 },
    );
    await client.connect();
    sentTypes.length = 0;

    await client.supplement('Use the attached detail', ['attachment_1']);

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'chat.supplement',
        payload: {
          taskId: 'task_1',
          text: 'Use the attached detail',
          attachmentIds: ['attachment_1'],
        },
      }),
    );
    expect(sentTypes).toEqual(['chat.supplement', 'panel.getSnapshot']);
    client.dispose();
  });

  it('requests a page-wide preview for one persisted attachment', async () => {
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data:
        message.type === 'panel.getSnapshot'
          ? snapshot()
          : message.type === 'image.preview.open'
            ? { opened: true }
            : {},
    }));
    const client = new PanelClient(
      { send },
      { getActiveTab: vi.fn(async () => snapshot().tab) },
      { pollIntervalMs: 60_000 },
    );
    await client.connect();

    await expect(client.openImagePreview('attachment_1')).resolves.toBe(true);

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'image.preview.open',
        payload: { tabId: 7, attachmentId: 'attachment_1' },
      }),
    );
    client.dispose();
  });

  it('falls back to a full browser preview tab when the active tab cannot run page overlays', async () => {
    const openImagePreviewTab = vi.fn(async () => undefined);
    const send = vi.fn<RuntimePort['send']>(async (message) =>
      message.type === 'image.preview.open'
        ? {
            version: 1,
            requestId: message.requestId,
            ok: false,
            error: { code: 'PAGE_ACCESS_UNAVAILABLE', message: 'Unavailable' },
          }
        : {
            version: 1,
            requestId: message.requestId,
            ok: true,
            data: message.type === 'panel.getSnapshot' ? snapshot() : {},
          },
    );
    const client = new PanelClient(
      { send },
      {
        getActiveTab: vi.fn(async () => ({
          id: 9,
          title: 'Extensions',
          url: 'chrome://extensions/',
        })),
        openImagePreviewTab,
      },
      { pollIntervalMs: 60_000 },
    );
    await client.connect();

    await expect(client.openImagePreview('attachment_1')).resolves.toBe(true);
    expect(openImagePreviewTab).toHaveBeenCalledWith('attachment_1');
    client.dispose();
  });

  it('keeps an explicitly selected global conversation when the active tab changes', async () => {
    let activeTabId = 7;
    const sentSnapshots: Array<{
      tabId: number;
      conversationId?: string | undefined;
    }> = [];
    const send = vi.fn<RuntimePort['send']>(async (message) => {
      if (message.type === 'panel.getSnapshot') {
        sentSnapshots.push(message.payload);
        return {
          version: 1,
          requestId: message.requestId,
          ok: true,
          data: {
            ...snapshot(),
            tab: { ...snapshot().tab, id: activeTabId },
          },
        };
      }
      return { version: 1, requestId: message.requestId, ok: true, data: {} };
    });
    const client = new PanelClient(
      { send },
      {
        getActiveTab: vi.fn(async () => ({
          ...snapshot().tab,
          id: activeTabId,
        })),
      },
      { pollIntervalMs: 60_000 },
    );
    await client.connect();
    await client.selectConversation('conversation_1');

    activeTabId = 9;
    await client.refresh();

    expect(sentSnapshots.at(-1)).toEqual({
      tabId: 9,
      conversationId: 'conversation_1',
    });
    expect(client.getSnapshot()).toMatchObject({
      activeConversationId: 'conversation_1',
      snapshot: {
        conversation: { id: 'conversation_1' },
        task: { id: 'task_1' },
      },
    });
    client.dispose();
  });

  it('keeps an implicit panel selection following the globally latest conversation', async () => {
    let conversationId = 'conversation_1';
    const snapshotPayloads: Array<{
      tabId: number;
      conversationId?: string | undefined;
    }> = [];
    const send = vi.fn<RuntimePort['send']>(async (message) => {
      if (message.type === 'panel.getSnapshot') {
        snapshotPayloads.push(message.payload);
        const current = snapshot();
        return {
          version: 1,
          requestId: message.requestId,
          ok: true,
          data: {
            ...current,
            conversation:
              current.conversation === null
                ? null
                : { ...current.conversation, id: conversationId },
          },
        };
      }
      return { version: 1, requestId: message.requestId, ok: true, data: {} };
    });
    const client = new PanelClient(
      { send },
      { getActiveTab: vi.fn(async () => snapshot().tab) },
      { pollIntervalMs: 60_000 },
    );
    await client.connect();

    conversationId = 'conversation_2';
    await client.refresh();

    expect(snapshotPayloads.at(-1)).toEqual({ tabId: 7 });
    expect(client.getSnapshot()).toMatchObject({
      activeConversationId: undefined,
      snapshot: { conversation: { id: 'conversation_2' } },
    });
    client.dispose();
  });

  it('keeps a clean draft empty across polling while still receiving global history', async () => {
    const runtime: RuntimePort = {
      send: vi.fn(async (message) => ({
        version: 1 as const,
        requestId: message.requestId,
        ok: true as const,
        data:
          message.type === 'panel.getSnapshot'
            ? { ...snapshot(), conversations: [snapshot().conversation] }
            : {},
      })),
    };
    const client = new PanelClient(
      runtime,
      { getActiveTab: vi.fn(async () => snapshot().tab) },
      { pollIntervalMs: 60_000 },
    );
    await client.connect();
    client.newConversation();

    await client.refresh();

    expect(client.getSnapshot()).toMatchObject({
      activeConversationId: null,
      snapshot: {
        conversation: null,
        conversations: [{ id: 'conversation_1' }],
        messages: [],
        tasks: [],
        task: null,
      },
    });
    client.dispose();
  });

  it('ignores a stale snapshot after a newer refresh completes', async () => {
    const resolvers: Array<(value: ReturnType<typeof snapshot>) => void> = [];
    let snapshotRequests = 0;
    const runtime: RuntimePort = {
      send: vi.fn(async (message) => {
        if (message.type !== 'panel.getSnapshot') {
          return {
            version: 1 as const,
            requestId: message.requestId,
            ok: true as const,
            data: {},
          };
        }
        snapshotRequests += 1;
        const data = await new Promise<PanelSnapshot>((resolve) => resolvers.push(resolve));
        return {
          version: 1 as const,
          requestId: message.requestId,
          ok: true as const,
          data,
        };
      }),
    };
    const client = new PanelClient(
      runtime,
      {
        getActiveTab: vi.fn(async () => snapshot().tab),
      },
      { pollIntervalMs: 60_000 },
    );

    const first = client.refresh();
    await vi.waitFor(() => expect(snapshotRequests).toBe(1));
    const second = client.refresh();
    await vi.waitFor(() => expect(snapshotRequests).toBe(2));
    resolvers[1]?.(snapshot(2));
    await second;
    resolvers[0]?.(snapshot(1));
    await first;

    expect(client.getSnapshot().snapshot?.task?.sequence).toBe(2);
    client.dispose();
  });

  it('finishes connecting to a new draft selected during the first snapshot read', async () => {
    let finishRead: (() => void) | undefined;
    const firstRead = new Promise<void>((resolve) => {
      finishRead = resolve;
    });
    let reads = 0;
    const send = vi.fn<RuntimePort['send']>(async (message) => {
      if (message.type === 'panel.getSnapshot' && ++reads === 1) await firstRead;
      return {
        version: 1,
        requestId: message.requestId,
        ok: true,
        data: message.type === 'panel.getSnapshot' ? snapshot() : {},
      };
    });
    const client = new PanelClient({ send }, { getActiveTab: async () => snapshot().tab });
    try {
      const connecting = client.connect();
      await vi.waitFor(() => expect(reads).toBe(1));
      client.newConversation();
      finishRead?.();
      await connecting;
      await vi.waitFor(() =>
        expect(client.getSnapshot()).toMatchObject({
          status: 'ready',
          activeConversationId: null,
          snapshot: { conversation: null },
        }),
      );
    } finally {
      client.dispose();
    }
  });

  it('preserves the current draft when reopening the same conversation from history', async () => {
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data: message.type === 'panel.getSnapshot' ? snapshot() : {},
    }));
    const client = new PanelClient({ send }, { getActiveTab: async () => snapshot().tab });
    try {
      await client.connect();
      const before = client.getSnapshot();
      await client.selectConversation('conversation_1');
      expect(client.getSnapshot().conversationRevision).toBe(before.conversationRevision);
    } finally {
      client.dispose();
    }
  });

  it('keeps the new draft selected when an older refresh finishes before sending', async () => {
    let release: (() => void) | undefined;
    const send = vi.fn<RuntimePort['send']>(async (message) => {
      if (message.type === 'panel.getSnapshot' && send.mock.calls.length > 1 && !release) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return {
        version: 1,
        requestId: message.requestId,
        ok: true,
        data: message.type === 'panel.getSnapshot' ? snapshot() : {},
      };
    });
    const client = new PanelClient({ send }, { getActiveTab: async () => snapshot().tab });
    try {
      await client.selectConversation('conversation_1');
      const pending = client.refresh();
      await vi.waitFor(() => expect(release).toBeDefined());
      client.newConversation();
      release?.();
      await pending;
      await client.submit('Fresh topic', []);
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'chat.submit',
          payload: { tabId: 7, text: 'Fresh topic', attachmentIds: [] },
        }),
      );
    } finally {
      client.dispose();
    }
  });

  it('keeps a newer blank draft when an earlier submission assigns a conversation ID', async () => {
    let release: (() => void) | undefined;
    const send = vi.fn<RuntimePort['send']>(async (message) => {
      if (message.type === 'chat.submit')
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return {
        version: 1,
        requestId: message.requestId,
        ok: true,
        data:
          message.type === 'panel.getSnapshot'
            ? snapshot()
            : { task: { conversationId: 'conversation_1' } },
      };
    });
    const client = new PanelClient({ send }, { getActiveTab: async () => snapshot().tab });
    try {
      client.newConversation();
      const submission = client.submit('Previous draft', []);
      await vi.waitFor(() => expect(release).toBeDefined());
      client.newConversation();
      release?.();
      await submission;
      expect(client.getSnapshot()).toMatchObject({
        activeConversationId: null,
        snapshot: { conversation: null },
      });
    } finally {
      client.dispose();
    }
  });

  it('reinstalls page features when the same tab navigates to a newly authorized origin', async () => {
    let origin = 'https://first.example';
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data:
        message.type === 'panel.getSnapshot'
          ? {
              ...snapshot(),
              tab: {
                ...snapshot().tab,
                url: `${origin}/page`,
                origin,
              },
            }
          : {},
    }));
    const client = new PanelClient(
      { send },
      {
        getActiveTab: vi.fn(async () => snapshot().tab),
      },
      { pollIntervalMs: 60_000 },
    );

    await client.refresh();
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'page.features.ensure' })),
    );
    const firstEnsureCount = send.mock.calls.filter(
      ([message]) => message.type === 'page.features.ensure',
    ).length;
    await client.refresh();
    expect(
      send.mock.calls.filter(([message]) => message.type === 'page.features.ensure'),
    ).toHaveLength(firstEnsureCount);

    origin = 'https://second.example';
    await client.refresh();
    await vi.waitFor(() =>
      expect(
        send.mock.calls.filter(([message]) => message.type === 'page.features.ensure'),
      ).toHaveLength(firstEnsureCount + 1),
    );
    client.dispose();
  });

  it('resumes a paused task without requesting current-site access', async () => {
    const events: string[] = [];
    const current = snapshot();
    if (current.conversation === null || current.task === null) {
      throw new Error('Task fixture is incomplete.');
    }
    const pausedSnapshot: PanelSnapshot = {
      ...current,
      tab: { ...current.tab, hasPermission: false },
      conversation: { ...current.conversation, taskStatus: 'paused' },
      task: { ...current.task, status: 'paused' },
    };
    const send = vi.fn<RuntimePort['send']>(async (message) => {
      events.push(message.type);
      return {
        version: 1,
        requestId: message.requestId,
        ok: true,
        data: message.type === 'panel.getSnapshot' ? pausedSnapshot : {},
      };
    });
    const requestOriginPermission = vi.fn(async () => {
      events.push('permission.granted');
      return true;
    });
    const environmentWithLegacyRequest = {
      getActiveTab: vi.fn(async () => snapshot().tab),
      requestOriginPermission,
    };
    const client = new PanelClient({ send }, environmentWithLegacyRequest, {
      pollIntervalMs: 60_000,
    });
    await client.connect();

    await client.resumeTask();

    expect(requestOriginPermission).not.toHaveBeenCalled();
    expect(events).not.toContain('permission.granted');
    client.dispose();
  });

  it('retries a failed task with the dedicated retry command', async () => {
    const failed = snapshot();
    if (failed.conversation === null || failed.task === null) {
      throw new Error('Task fixture is incomplete.');
    }
    const failedSnapshot: PanelSnapshot = {
      ...failed,
      conversation: { ...failed.conversation, taskStatus: 'failed' },
      task: {
        ...failed.task,
        status: 'failed',
        lastError: {
          code: 'TransientProviderError',
          retryable: true,
          userMessage: 'The provider is temporarily unavailable.',
        },
      },
    };
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data: message.type === 'panel.getSnapshot' ? failedSnapshot : {},
    }));
    const client = new PanelClient(
      { send },
      { getActiveTab: vi.fn(async () => snapshot().tab) },
      { pollIntervalMs: 60_000 },
    );
    await client.connect();

    await client.retryTask();

    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'task.retry' }));
    client.dispose();
  });

  it('deletes a selected history conversation without clearing the active conversation', async () => {
    const current = snapshot();
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data: message.type === 'panel.getSnapshot' ? current : {},
    }));
    const client = new PanelClient(
      { send },
      { getActiveTab: vi.fn(async () => snapshot().tab) },
      { pollIntervalMs: 60_000 },
    );
    await client.connect();

    await client.deleteConversation('conversation_old');

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'conversation.clear',
        payload: { conversationId: 'conversation_old' },
      }),
    );
    expect(client.getSnapshot()).toMatchObject({
      activeConversationId: undefined,
      snapshot: { conversation: { id: 'conversation_1' } },
    });
    client.dispose();
  });

  it('stops retrying task details when the backend keeps returning a stale sequence', async () => {
    const summary = snapshot(5);
    const staleDetail = {
      ...summary.tasks[0],
      detailLevel: 'full' as const,
      sequence: 2,
    };
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data:
        message.type === 'panel.getTaskDetails'
          ? staleDetail
          : message.type === 'panel.getSnapshot'
            ? summary
            : {},
    }));
    const client = new PanelClient(
      { send },
      { getActiveTab: vi.fn(async () => snapshot().tab) },
      { pollIntervalMs: 60_000 },
    );
    await client.connect();

    await client.loadTaskDetails('task_1');

    expect(send.mock.calls.filter(([m]) => m.type === 'panel.getTaskDetails')).toHaveLength(1);
    client.dispose();
  });

  it('recovers automatically on the next poll when stuck in error status with unchanged version', async () => {
    vi.useFakeTimers();
    let failSnapshot = false;
    const current = snapshot(3);
    const send = vi.fn<RuntimePort['send']>(async (message) => {
      if (message.type === 'panel.getSnapshot' && failSnapshot) {
        return {
          version: 1,
          requestId: message.requestId,
          ok: false,
          error: { code: 'BACKGROUND_UNAVAILABLE', message: 'down' },
        };
      }
      return {
        version: 1,
        requestId: message.requestId,
        ok: true,
        data:
          message.type === 'panel.getSnapshot'
            ? current
            : message.type === 'panel.getStateVersion'
              ? { stateVersion: 3 }
              : {},
      };
    });
    const client = new PanelClient(
      { send },
      { getActiveTab: vi.fn(async () => current.tab) },
      { pollIntervalMs: 250 },
    );
    await client.connect();
    expect(client.getSnapshot().status).toBe('ready');

    failSnapshot = true;
    await client.refresh();
    expect(client.getSnapshot().status).toBe('error');

    failSnapshot = false;
    await vi.advanceTimersByTimeAsync(250);
    expect(client.getSnapshot().status).toBe('ready');
    client.dispose();
  });

  it('allows reconnecting after dispose without dropping external store subscribers', async () => {
    const current = snapshot(1);
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data: message.type === 'panel.getSnapshot' ? current : {},
    }));
    const client = new PanelClient(
      { send },
      { getActiveTab: vi.fn(async () => current.tab) },
      { pollIntervalMs: 60_000 },
    );
    const listener = vi.fn();
    const unsubscribe = client.subscribe(listener);

    await client.connect();
    client.dispose();
    listener.mockClear();

    await client.connect();
    expect(client.getSnapshot().status).toBe('ready');
    expect(listener).toHaveBeenCalled();

    unsubscribe();
    client.dispose();
  });

  it('resets regionTranslationActive when submit runs on a newly switched tab and re-ensures features on same-origin navigation', async () => {
    let tabId = 7;
    let url = 'https://example.com/a';
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data:
        message.type === 'panel.getSnapshot'
          ? {
              ...snapshot(),
              tab: {
                ...snapshot().tab,
                id: tabId,
                url,
                origin: 'https://example.com',
              },
            }
          : message.type === 'translation.toggle'
            ? { active: true }
            : message.type === 'chat.submit'
              ? { task: { conversationId: 'conversation_1' } }
              : {},
    }));
    const client = new PanelClient(
      { send },
      {
        getActiveTab: vi.fn(async () => ({
          ...snapshot().tab,
          id: tabId,
          url,
        })),
      },
      { pollIntervalMs: 60_000 },
    );
    await client.connect();
    await client.toggleRegionTranslation();
    expect(client.getSnapshot().regionTranslationActive).toBe(true);

    // Same-origin URL navigation triggers page.features.ensure again.
    url = 'https://example.com/b';
    await client.refresh();
    await vi.waitFor(() =>
      expect(send.mock.calls.filter(([m]) => m.type === 'page.features.ensure')).toHaveLength(2),
    );

    // Switching tabs before submit resets regionTranslationActive.
    tabId = 9;
    await client.submit('New tab prompt', []);
    expect(client.getSnapshot().regionTranslationActive).toBe(false);
    client.dispose();
  });

  it('overlays live panel.streamDraft text and reasoning without flicker until durable completion', async () => {
    let notify: ((value: unknown) => void) | undefined;
    let current = snapshot(1);
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data: message.type === 'panel.getSnapshot' ? current : {},
    }));
    const client = new PanelClient(
      {
        send,
        subscribe(listener) {
          notify = listener;
          return () => {
            notify = undefined;
          };
        },
      },
      { getActiveTab: vi.fn(async () => snapshot().tab) },
      { pollIntervalMs: 60_000 },
    );
    await client.connect();
    expect(send.mock.calls.filter(([m]) => m.type === 'panel.getSnapshot')).toHaveLength(1);

    // Live reasoning + first text token render immediately without another panel.getSnapshot round-trip.
    notify?.({
      version: 1,
      type: 'panel.streamDraft',
      conversationId: 'conversation_1',
      taskId: 'task_1',
      runId: 'run_1',
      messageId: 'message_stream_1',
      text: '你好，',
      reasoningSummary: '正在思考回答',
    });
    expect(client.getSnapshot().snapshot?.task?.reasoningSummary).toBe('正在思考回答');
    expect(client.getSnapshot().snapshot?.messages.at(-1)).toMatchObject({
      id: 'message_stream_1',
      role: 'assistant',
      status: 'streaming',
      text: '你好，',
    });
    expect(send.mock.calls.filter(([m]) => m.type === 'panel.getSnapshot')).toHaveLength(1);

    // An older durable snapshot arriving mid-stream must not rewind the live streamed text.
    current = {
      ...snapshot(2),
      messages: [
        ...snapshot(2).messages,
        {
          id: 'message_stream_1',
          taskId: 'task_1',
          runId: 'run_1',
          role: 'assistant',
          status: 'streaming',
          text: '',
          attachmentIds: [],
          createdAt: 20,
          updatedAt: 20,
        },
      ],
    };
    await client.refresh();
    expect(client.getSnapshot().snapshot?.messages.at(-1)?.text).toBe('你好，');

    // Authoritative terminal snapshot replaces and clears the live draft cleanly.
    notify?.({
      version: 1,
      type: 'panel.streamDraft',
      conversationId: 'conversation_1',
      taskId: 'task_1',
      runId: 'run_1',
      done: true,
    });
    const baseSnapshot = snapshot(3);
    const baseTask = baseSnapshot.task;
    if (baseTask === null) throw new Error('Expected active task in fixture');
    current = {
      ...baseSnapshot,
      task: { ...baseTask, status: 'completed' },
      tasks: [{ ...baseTask, status: 'completed' }],
      messages: [
        ...snapshot(3).messages,
        {
          id: 'message_stream_1',
          taskId: 'task_1',
          runId: 'run_1',
          role: 'assistant',
          status: 'complete',
          text: '你好，最终回复已完成。',
          attachmentIds: [],
          createdAt: 20,
          updatedAt: 30,
        },
      ],
    };
    await client.refresh();
    expect(client.getSnapshot().snapshot?.messages.at(-1)).toMatchObject({
      id: 'message_stream_1',
      status: 'complete',
      text: '你好，最终回复已完成。',
    });
    client.dispose();
  });
});
