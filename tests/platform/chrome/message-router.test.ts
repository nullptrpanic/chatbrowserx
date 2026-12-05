import { describe, expect, it, vi } from 'vitest';
import { ScreenshotError } from '../../../src/attachments/screenshot-error';
import type { Agent } from '../../../src/agent/agent';
import {
  DEFAULT_REQUEST_HEADERS_STATE,
  RequestHeadersError,
} from '../../../src/headers/header-types';
import { PROTOCOL_VERSION } from '../../../src/shared/protocol/message-types';
import { TaskCommandError, type TaskSnapshot } from '../../../src/tasks/task-command-service';
import { createMessageRouter } from '../../../src/platform/chrome/message-router';
import { createTaskRecords } from '../../../src/tasks/task-factory';
import { TranslationController } from '../../../src/translation/translation-controller';
import { DEFAULT_APP_SETTINGS } from '../../../src/persistence/settings-store';
import { ProviderError } from '../../../src/providers/provider-error';
import { ChromeTranslationPagePort } from '../../../src/platform/chrome/translation-page-port';
import type { Checkpoint } from '../../../src/tasks/checkpoint-types';
import type {
  PanelEditableSettings,
  PanelSettingsSnapshot,
  PanelSnapshot,
  PanelTask,
} from '../../../src/shared/protocol/panel-types';

it.each([
  { failure: new ProviderError('AUTH'), code: 'MODEL_AUTH' },
  { failure: new ProviderError('RATE_LIMIT'), code: 'MODEL_RATE_LIMIT' },
  {
    failure: new ProviderError('INVALID_RESPONSE', {
      invalidResponseStage: 'sse_protocol',
    }),
    code: 'MODEL_INVALID_RESPONSE_SSE_PROTOCOL',
  },
  {
    failure: new DOMException('private timeout text', 'TimeoutError'),
    code: 'TRANSLATION_TIMEOUT',
  },
  { output: 'not JSON: private output', code: 'TRANSLATION_RESPONSE_INVALID' },
  { output: '{"blocks":[]}', code: 'TRANSLATION_RESPONSE_INVALID' },
  {
    output: '{"blocks":"private malformed output"}',
    code: 'TRANSLATION_RESPONSE_INVALID',
  },
  { failure: new Error('private unexpected error'), code: 'COMMAND_FAILED' },
])('preserves a safe translation failure reason: $code', async ({ failure, output, code }) => {
  const translation = new TranslationController({
    getSession: async () => 's',
    toggle: async () => true,
    settings: { get: async () => DEFAULT_APP_SETTINGS },
    provider: {
      async *stream() {
        if (failure) throw failure;
        if (output === undefined) throw new Error('Missing fixture output');
        yield { type: 'text.delta' as const, delta: output };
        yield {
          type: 'response.completed' as const,
          responseId: 'r',
          usage: null,
        };
      },
    },
  });
  const router = createMessageRouter({
    agent: buildAgent(buildSnapshot()),
    panel: buildPanel(),
    screenshots: buildScreenshots(),
    translation,
  });
  const result = await router(
    {
      version: 1,
      requestId: 'safe-error',
      type: 'translation.read',
      payload: { sessionId: 's', texts: [{ id: 'p', text: 'Hello' }] },
    },
    { senderTabId: 7, senderFrameId: 0 },
  );
  expect(result).toMatchObject({ ok: false, error: { code } });
  expect(JSON.stringify(result)).not.toContain('private');
});

it.each([
  { unavailable: true, code: 'TRANSLATION_PAGE_UNAVAILABLE' },
  { unavailable: false, code: 'TRANSLATION_SESSION_CLOSED' },
])('reports $code instead of a generic text command failure', async ({ unavailable, code }) => {
  const page = new ChromeTranslationPagePort({
    ids: { create: () => 'page-session' },
    installer: { ensureInstalled: vi.fn() },
    tabs: {
      get: async () => ({ active: true }),
      sendMessage: async (_tab, message) => {
        if (unavailable) throw new Error('private page details');
        return {
          version: 1,
          requestId: message.requestId,
          ok: true,
          data: { sessionId: null },
        };
      },
    },
  });
  const stream = vi.fn();
  const translation = new TranslationController({
    getSession: (id) => page.getSession(id),
    toggle: async () => false,
    settings: { get: async () => DEFAULT_APP_SETTINGS },
    provider: { stream },
  });
  const router = createMessageRouter({
    agent: buildAgent(buildSnapshot()),
    panel: buildPanel(),
    screenshots: buildScreenshots(),
    translation,
  });
  const result = await router(
    {
      version: 1,
      requestId: 'page-error',
      type: 'translation.read',
      payload: { sessionId: 's', texts: [{ id: 'p', text: 'Hello' }] },
    },
    { senderTabId: 7, senderFrameId: 0 },
  );
  expect(result).toMatchObject({ ok: false, error: { code } });
  expect(JSON.stringify(result)).not.toContain('private');
  expect(stream).not.toHaveBeenCalled();
});

/**
 * Builds a complete queued snapshot returned by command doubles.
 */
function buildSnapshot(): TaskSnapshot {
  let identifier = 0;
  const records = createTaskRecords(
    { conversationId: 'conv_1', tabId: 7, goal: 'Complete the page' },
    {
      clock: { now: () => 1_000 },
      ids: { create: (prefix) => `${prefix}_${String(++identifier)}` },
    },
  );
  const task = {
    ...records.task,
    latestRunId: records.run.id,
    lastEventSequence: 1,
  };
  const run = { ...records.run, checkpointId: 'checkpoint_1' };
  const checkpoint: Checkpoint = {
    id: 'checkpoint_1',
    taskId: task.id,
    runId: run.id,
    continuationItems: [],
    pendingToolCall: null,
    browserToolCallsInAttempt: 0,
    browserTargetTabId: 7,
    createdAt: task.createdAt,
  };
  return { task, run, checkpoint, events: [], toolResults: [] };
}

/**
 * Builds command doubles that return the same valid snapshot by default.
 */
function buildAgent(
  snapshot: TaskSnapshot,
): Pick<
  Agent,
  'getSnapshot' | 'pause' | 'resume' | 'retry' | 'cancel' | 'clearContext' | 'recover'
> {
  return {
    getSnapshot: vi.fn(async () => snapshot),
    pause: vi.fn(async () => snapshot),
    resume: vi.fn(async () => snapshot),
    retry: vi.fn(async () => snapshot),
    cancel: vi.fn(async () => snapshot),
    clearContext: vi.fn(async () => snapshot),
    recover: vi.fn(async () => undefined),
  };
}

/** Builds screenshot command doubles that return only serializable attachment identifiers. */
function buildScreenshots() {
  return {
    captureViewport: vi.fn(async () => ({ id: 'attachment_viewport' })),
    captureRegion: vi.fn(async () => ({ id: 'attachment_region' })),
  };
}

/** Builds sanitized panel query and command doubles for runtime routing tests. */
function buildPanel() {
  const settings: PanelSettingsSnapshot = {
    model: 'gpt-5.6-terra',
    reasoningEffort: 'medium',
    systemPrompt: '',
    language: 'system',
    hasAccessToken: false,
  };
  const editableSettings: PanelEditableSettings = {
    model: settings.model,
    reasoningEffort: settings.reasoningEffort,
    systemPrompt: settings.systemPrompt,
    language: settings.language,
    accessToken: 'saved-token',
  };
  const snapshot: PanelSnapshot = {
    stateVersion: 7,
    generatedAt: 1_000,
    tab: {
      id: 7,
      title: 'Example',
      url: 'https://example.com',
      origin: 'https://example.com',
      supported: true,
      hasPermission: true,
    },
    conversation: null,
    conversations: [],
    messages: [],
    tasks: [],
    task: null,
    settings,
  };
  return {
    getStateVersion: vi.fn(() => ({ stateVersion: 7 })),
    getSnapshot: vi.fn(async () => snapshot),
    getTaskDetails: vi.fn(async (): Promise<PanelTask> => ({
      id: 'task_1',
      latestRunId: null,
      runs: [],
      detailLevel: 'full',
      status: 'completed',
      goal: 'Complete the page',
      tabId: 7,
      createdAt: 1_000,
      updatedAt: 2_000,
      sequence: 1,
      detailItemCount: 0,
      contextCleared: false,
      lastError: null,
      events: [],
      toolResults: [],
      supplements: [],
    })),
    submit: vi.fn(async () => buildSnapshot()),
    supplement: vi.fn(async () => ({
      accepted: true as const,
      id: 'supplement_1',
    })),
    openImagePreview: vi.fn(async () => ({ opened: true as const })),
    clearConversation: vi.fn(async () => ({ deletedAttachments: 0 })),
    getSettings: vi.fn(async () => editableSettings),
    syncProviderToken: vi.fn(async () => 'synced' as const),
    saveSettings: vi.fn(async () => ({
      ...settings,
      hasAccessToken: true,
    })),
  };
}

describe('createMessageRouter', () => {
  it('uses the runtime sender for translation reads and only allows the UI to enable them', async () => {
    const translation = {
      toggle: vi.fn(async () => ({ active: true })),
      getState: vi.fn(async () => ({ active: false })),
      read: vi.fn(async () => ({
        blocks: [],
        cacheKey: 'configured',
      })),
      cancel: vi.fn(),
    };
    const router = createMessageRouter({
      agent: buildAgent(buildSnapshot()),
      panel: buildPanel(),
      screenshots: buildScreenshots(),
      translation,
    });
    const toggle = {
      version: 1,
      requestId: 'enable',
      type: 'translation.toggle',
      payload: { tabId: 7 },
    };
    expect(await router(toggle, { senderTabId: 8 })).toMatchObject({
      ok: false,
    });
    expect(translation.toggle).not.toHaveBeenCalled();
    expect(await router(toggle)).toMatchObject({ ok: true });
    expect(translation.toggle).toHaveBeenCalledWith(7);
    expect(await router({ ...toggle, type: 'translation.getState' })).toMatchObject({
      ok: true,
      data: { active: false },
    });
    const payload = {
      sessionId: 'enabled',
      texts: [{ id: 'p', text: 'Paragraph' }],
    };
    const read = {
      version: 1,
      requestId: 'read',
      type: 'translation.read',
      payload,
    };
    expect(await router(read)).toMatchObject({ ok: false });
    expect(translation.read).not.toHaveBeenCalled();
    expect(await router(read, { senderTabId: 7, senderFrameId: 3 })).toMatchObject({ ok: false });
    expect(translation.read).not.toHaveBeenCalled();
    expect(await router(read, { senderTabId: 7, senderFrameId: 0 })).toMatchObject({ ok: true });
    expect(translation.read).toHaveBeenCalledWith(7, payload, 'read');
    await router(
      {
        version: 1,
        requestId: 'close',
        type: 'translation.cancel',
        payload: { sessionId: 'enabled' },
      },
      { senderTabId: 7, senderFrameId: 0 },
    );
    expect(translation.cancel).toHaveBeenCalledWith(7, 'enabled');
    await router(
      {
        ...read,
        type: 'translation.cancel',
        payload: { sessionId: 'enabled', close: false, kind: 'pixels' },
      },
      { senderTabId: 7, senderFrameId: 0 },
    );
    expect(translation.cancel).toHaveBeenCalledTimes(1);
    expect(
      await router({ ...read, type: 'translation.inspect' }, { senderTabId: 7, senderFrameId: 0 }),
    ).toMatchObject({ ok: false });
  });

  it('returns a redacted INVALID_MESSAGE envelope for malformed input', async () => {
    const secret = 'must-not-appear';
    const router = createMessageRouter({
      agent: buildAgent(buildSnapshot()),
      panel: buildPanel(),
      screenshots: buildScreenshots(),
    });

    const response = await router({
      version: PROTOCOL_VERSION,
      requestId: 'req_bad',
      type: 'task.create',
      payload: {
        tabId: 7,
        conversationId: 'conv_1',
        goal: secret,
        extra: secret,
      },
    });

    expect(response).toMatchObject({
      version: PROTOCOL_VERSION,
      requestId: 'req_bad',
      ok: false,
      error: { code: 'INVALID_MESSAGE' },
    });
    expect(JSON.stringify(response)).not.toContain(secret);
  });

  it('pings the background and requests an ordinary recovery scan', async () => {
    const agent = buildAgent(buildSnapshot());
    const router = createMessageRouter({
      agent,
      panel: buildPanel(),
      screenshots: buildScreenshots(),
    });

    await expect(
      router({
        version: PROTOCOL_VERSION,
        requestId: 'req_ping',
        type: 'system.ping',
        payload: {},
      }),
    ).resolves.toEqual({
      version: PROTOCOL_VERSION,
      requestId: 'req_ping',
      ok: true,
      data: { connected: true },
    });
    expect(agent.recover).toHaveBeenCalledTimes(1);
  });

  it('returns the Sandbox console URL only to a trusted extension context', async () => {
    const sandboxConsole = {
      getConsoleUrl: vi.fn(async () => 'http://127.0.0.1:43130/#token=viewer-token'),
    };
    const router = createMessageRouter({
      agent: buildAgent(buildSnapshot()),
      panel: buildPanel(),
      screenshots: buildScreenshots(),
      sandboxConsole,
    });

    await expect(
      router({
        version: PROTOCOL_VERSION,
        requestId: 'req_console',
        type: 'sandbox.getConsole',
        payload: {},
      }),
    ).resolves.toEqual({
      version: PROTOCOL_VERSION,
      requestId: 'req_console',
      ok: true,
      data: { url: 'http://127.0.0.1:43130/#token=viewer-token' },
    });

    await expect(
      router(
        {
          version: PROTOCOL_VERSION,
          requestId: 'req_page_console',
          type: 'sandbox.getConsole',
          payload: {},
        },
        { senderTabId: 7 },
      ),
    ).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_CONTEXT' } });
    expect(sandboxConsole.getConsoleUrl).toHaveBeenCalledTimes(1);
  });

  it('installs page features through the trusted background service', async () => {
    const pageFeatures = {
      ensure: vi.fn(async () => ({ status: 'installed' })),
    };
    const router = createMessageRouter({
      agent: buildAgent(buildSnapshot()),
      panel: buildPanel(),
      screenshots: buildScreenshots(),
      pageFeatures,
    });
    await router({
      version: PROTOCOL_VERSION,
      requestId: 'req_features',
      type: 'page.features.ensure',
      payload: { tabId: 9 },
    });

    expect(pageFeatures.ensure).toHaveBeenCalledWith(9);
  });

  it('rejects credential settings commands sent from a page context', async () => {
    const panel = buildPanel();
    const router = createMessageRouter({
      agent: buildAgent(buildSnapshot()),
      panel,
      screenshots: buildScreenshots(),
    });

    const readResponse = await router(
      {
        version: PROTOCOL_VERSION,
        requestId: 'req_settings_read',
        type: 'settings.get',
        payload: {},
      },
      { senderTabId: 7 },
    );
    const saveResponse = await router(
      {
        version: PROTOCOL_VERSION,
        requestId: 'req_settings_save',
        type: 'settings.save',
        payload: {
          reasoningEffort: 'medium',
          systemPrompt: '',
          language: 'zh-CN',
          accessToken: 'must-not-be-stored',
        },
      },
      { senderTabId: 7 },
    );
    const syncResponse = await router(
      {
        version: PROTOCOL_VERSION,
        requestId: 'req_settings_sync',
        type: 'settings.syncProviderToken',
        payload: { authPath: '/fixture/auth.json' },
      },
      { senderTabId: 7 },
    );

    expect(readResponse).toMatchObject({
      ok: false,
      error: { code: 'INVALID_CONTEXT' },
    });
    expect(saveResponse).toMatchObject({
      ok: false,
      error: { code: 'INVALID_CONTEXT' },
    });
    expect(syncResponse).toMatchObject({
      ok: false,
      error: { code: 'INVALID_CONTEXT' },
    });
    expect(JSON.stringify([readResponse, saveResponse])).not.toContain('must-not-be-stored');
    expect(panel.getSettings).not.toHaveBeenCalled();
    expect(panel.saveSettings).not.toHaveBeenCalled();
    expect(panel.syncProviderToken).not.toHaveBeenCalled();
  });

  it('delegates every task lifecycle command through the Agent boundary', async () => {
    const snapshot = buildSnapshot();
    const agent = buildAgent(snapshot);
    const router = createMessageRouter({
      agent,
      panel: buildPanel(),
      screenshots: buildScreenshots(),
    });

    await router({
      version: PROTOCOL_VERSION,
      requestId: 'req_pause',
      type: 'task.pause',
      payload: { taskId: snapshot.task.id },
    });
    await router({
      version: PROTOCOL_VERSION,
      requestId: 'req_clear_context',
      type: 'task.clearContext',
      payload: { taskId: snapshot.task.id },
    });
    await router({
      version: PROTOCOL_VERSION,
      requestId: 'req_snapshot',
      type: 'task.getSnapshot',
      payload: { taskId: snapshot.task.id },
    });
    await router({
      version: PROTOCOL_VERSION,
      requestId: 'req_resume',
      type: 'task.resume',
      payload: { taskId: snapshot.task.id },
    });
    await router({
      version: PROTOCOL_VERSION,
      requestId: 'req_retry',
      type: 'task.retry',
      payload: { taskId: snapshot.task.id },
    });
    await router({
      version: PROTOCOL_VERSION,
      requestId: 'req_cancel',
      type: 'task.cancel',
      payload: { taskId: snapshot.task.id },
    });

    expect(agent.pause).toHaveBeenCalledWith(snapshot.task.id);
    expect(agent.getSnapshot).toHaveBeenCalledWith(snapshot.task.id);
    expect(agent.resume).toHaveBeenCalledWith(snapshot.task.id);
    expect(agent.retry).toHaveBeenCalledWith(snapshot.task.id);
    expect(agent.cancel).toHaveBeenCalledWith(snapshot.task.id);
    expect(agent.clearContext).toHaveBeenCalledWith(snapshot.task.id);
  });

  it('maps known and unexpected command failures to stable public errors', async () => {
    const agent = buildAgent(buildSnapshot());
    vi.mocked(agent.getSnapshot).mockRejectedValueOnce(
      new TaskCommandError('TASK_NOT_FOUND', 'Task does not exist.'),
    );
    vi.mocked(agent.pause).mockRejectedValueOnce(new Error('private storage details'));
    const router = createMessageRouter({
      agent,
      panel: buildPanel(),
      screenshots: buildScreenshots(),
    });

    const missing = await router({
      version: PROTOCOL_VERSION,
      requestId: 'req_missing',
      type: 'task.getSnapshot',
      payload: { taskId: 'missing' },
    });
    const unexpected = await router({
      version: PROTOCOL_VERSION,
      requestId: 'req_failed',
      type: 'task.pause',
      payload: { taskId: 'task_1' },
    });

    expect(missing).toMatchObject({
      ok: false,
      error: { code: 'TASK_NOT_FOUND' },
    });
    expect(unexpected).toEqual({
      version: PROTOCOL_VERSION,
      requestId: 'req_failed',
      ok: false,
      error: {
        code: 'COMMAND_FAILED',
        message: 'Task command could not be completed.',
      },
    });
    expect(JSON.stringify(unexpected)).not.toContain('private storage details');
  });

  it('preserves a safe screenshot error code for the panel instead of erasing it', async () => {
    const screenshots = buildScreenshots();
    screenshots.captureViewport.mockRejectedValueOnce(new ScreenshotError('TAB_NOT_VISIBLE'));
    const router = createMessageRouter({
      agent: buildAgent(buildSnapshot()),
      panel: buildPanel(),
      screenshots,
    });
    await expect(
      router({
        version: 1,
        requestId: 'req_capture',
        type: 'screenshot.capture',
        payload: { tabId: 7, mode: 'viewport' },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'TAB_NOT_VISIBLE' } });
  });

  it('routes viewport and region screenshot capture without exposing image bytes', async () => {
    const screenshots = buildScreenshots();
    const router = createMessageRouter({
      agent: buildAgent(buildSnapshot()),
      panel: buildPanel(),
      screenshots,
    });

    const viewport = await router({
      version: PROTOCOL_VERSION,
      requestId: 'req_viewport',
      type: 'screenshot.capture',
      payload: { tabId: 7, mode: 'viewport' },
    });
    const region = await router({
      version: PROTOCOL_VERSION,
      requestId: 'req_region',
      type: 'screenshot.capture',
      payload: { tabId: 7, mode: 'region' },
    });

    expect(viewport).toMatchObject({
      ok: true,
      data: { id: 'attachment_viewport' },
    });
    expect(region).toMatchObject({
      ok: true,
      data: { id: 'attachment_region' },
    });
    expect(screenshots.captureViewport).toHaveBeenCalledWith(7);
    expect(screenshots.captureRegion).toHaveBeenCalledWith(7);
  });

  it('routes a trusted side-panel image preview request by attachment reference only', async () => {
    const panel = buildPanel();
    const router = createMessageRouter({
      agent: buildAgent(buildSnapshot()),
      panel,
      screenshots: buildScreenshots(),
    });

    const response = await router({
      version: PROTOCOL_VERSION,
      requestId: 'req_preview',
      type: 'image.preview.open',
      payload: { tabId: 7, attachmentId: 'attachment_1' },
    });

    expect(response).toMatchObject({ ok: true, data: { opened: true } });
    expect(panel.openImagePreview).toHaveBeenCalledWith(7, 'attachment_1');
    expect(JSON.stringify(response)).not.toContain('data:image');
  });

  it('routes panel snapshots and chat submission through the sanitized panel boundary', async () => {
    const panel = buildPanel();
    const router = createMessageRouter({
      agent: buildAgent(buildSnapshot()),
      panel,
      screenshots: buildScreenshots(),
    });

    await router({
      version: PROTOCOL_VERSION,
      requestId: 'req_panel',
      type: 'panel.getSnapshot',
      payload: { tabId: 7 },
    });
    await router({
      version: PROTOCOL_VERSION,
      requestId: 'req_chat',
      type: 'chat.submit',
      payload: { tabId: 7, text: 'Do it', attachmentIds: [] },
    });
    await router({
      version: PROTOCOL_VERSION,
      requestId: 'req_supplement',
      type: 'chat.supplement',
      payload: {
        taskId: 'task_1',
        text: 'Use official sources',
        attachmentIds: [],
      },
    });
    await router({
      version: PROTOCOL_VERSION,
      requestId: 'req_task_details',
      type: 'panel.getTaskDetails',
      payload: { taskId: 'task_1' },
    });

    expect(panel.getSnapshot).toHaveBeenCalledWith(7, undefined);
    expect(panel.getTaskDetails).toHaveBeenCalledWith('task_1');
    expect(panel.submit).toHaveBeenCalledWith({
      tabId: 7,
      text: 'Do it',
      attachmentIds: [],
    });
    expect(panel.supplement).toHaveBeenCalledWith({
      taskId: 'task_1',
      text: 'Use official sources',
      attachmentIds: [],
    });
  });

  it.each([
    { type: 'system.ping', payload: {} },
    { type: 'panel.getStateVersion', payload: {} },
    { type: 'panel.getSnapshot', payload: { tabId: 7 } },
    { type: 'panel.getTaskDetails', payload: { taskId: 'task_1' } },
    {
      type: 'chat.submit',
      payload: { tabId: 7, text: 'Hi', attachmentIds: [] },
    },
    {
      type: 'chat.supplement',
      payload: { taskId: 'task_1', text: 'More', attachmentIds: [] },
    },
    { type: 'conversation.clear', payload: { conversationId: 'conv_1' } },
    { type: 'task.getSnapshot', payload: { taskId: 'task_1' } },
    { type: 'task.pause', payload: { taskId: 'task_1' } },
    { type: 'task.resume', payload: { taskId: 'task_1' } },
    { type: 'task.retry', payload: { taskId: 'task_1' } },
    { type: 'task.cancel', payload: { taskId: 'task_1' } },
    { type: 'task.clearContext', payload: { taskId: 'task_1' } },
    { type: 'screenshot.capture', payload: { tabId: 7, mode: 'viewport' } },
    { type: 'page.features.ensure', payload: { tabId: 7 } },
    { type: 'headers.get', payload: {} },
    { type: 'headers.save', payload: DEFAULT_REQUEST_HEADERS_STATE },
  ])('rejects privileged route $type from a content-script sender', async (command) => {
    const panel = buildPanel();
    const agent = buildAgent(buildSnapshot());
    const screenshots = buildScreenshots();
    const pageFeatures = {
      ensure: vi.fn(async () => ({ status: 'installed' })),
    };
    const headers = {
      getState: vi.fn(async () => DEFAULT_REQUEST_HEADERS_STATE),
      saveState: vi.fn(async (next) => next),
    };
    const router = createMessageRouter({
      agent,
      panel,
      screenshots,
      pageFeatures,
      headers,
    });

    const response = await router(
      { version: PROTOCOL_VERSION, requestId: 'req_tab_sender', ...command },
      { senderTabId: 7, senderFrameId: 0 },
    );

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'INVALID_CONTEXT' },
    });
    expect(panel.getSnapshot).not.toHaveBeenCalled();
    expect(panel.submit).not.toHaveBeenCalled();
    expect(agent.cancel).not.toHaveBeenCalled();
    expect(screenshots.captureViewport).not.toHaveBeenCalled();
    expect(pageFeatures.ensure).not.toHaveBeenCalled();
    expect(headers.getState).not.toHaveBeenCalled();
    expect(headers.saveState).not.toHaveBeenCalled();
  });

  it('routes headers.get and headers.save for trusted extension senders and maps RequestHeadersError', async () => {
    const headers = {
      getState: vi.fn(async () => DEFAULT_REQUEST_HEADERS_STATE),
      saveState: vi.fn(async () => {
        throw new RequestHeadersError('HEADERS_INVALID', 'Invalid URL pattern.');
      }),
    };
    const router = createMessageRouter({
      agent: buildAgent(buildSnapshot()),
      panel: buildPanel(),
      screenshots: buildScreenshots(),
      headers,
    });

    const getResponse = await router({
      version: PROTOCOL_VERSION,
      requestId: 'req_headers_get',
      type: 'headers.get',
      payload: {},
    });
    expect(getResponse).toMatchObject({
      ok: true,
      data: DEFAULT_REQUEST_HEADERS_STATE,
    });

    const saveResponse = await router({
      version: PROTOCOL_VERSION,
      requestId: 'req_headers_save',
      type: 'headers.save',
      payload: DEFAULT_REQUEST_HEADERS_STATE,
    });
    expect(saveResponse).toMatchObject({
      ok: false,
      error: {
        code: 'HEADERS_INVALID',
        message: 'Invalid URL pattern.',
      },
    });
  });
});
