import { describe, expect, it, vi } from 'vitest';
import {
  TURN_ABORTED_NOTICE,
  admitSessionMessages,
  finishInterruptedCalls,
  migrateSessionForProvider,
  restoreAgentSession,
  sessionToolResult,
  renderSessionItems,
} from '../../../src/agent/context/agent-session';
import type { AgentSession } from '../../../src/tasks/agent-session-types';
import type { MessageRecord } from '../../../src/tasks/message-types';
import type { Task } from '../../../src/tasks/task-types';

const task: Task = {
  id: 'task',
  conversationId: 'conversation',
  ordinal: 1,
  tabId: 7,
  goal: 'Read',
  status: 'planning',
  latestRunId: 'run',
  lastEventSequence: 1,
  createdAt: 1,
  updatedAt: 1,
};
const message = (
  id: string,
  kind: 'conversation' | 'supplement' = 'conversation',
): MessageRecord => ({
  id,
  kind,
  conversationId: task.conversationId,
  taskId: task.id,
  role: 'user',
  status: 'complete',
  text: id,
  attachmentIds: [],
  createdAt: 1,
  updatedAt: 1,
});
const empty: AgentSession = {
  conversationId: task.conversationId,
  taskId: task.id,
  items: [],
  admittedMessageIds: [],
  lastInputTokens: null,
};

describe('conversation model window', () => {
  it('reconstructs legacy messages with a linear number of message ID reads', async () => {
    let idReads = 0;
    const messages = Array.from({ length: 100 }, (_, index) => {
      const id = 'message_' + String(index);
      return {
        ...message(id),
        get id() {
          idReads++;
          return id;
        },
      };
    });
    const events = messages.map((m, index) => ({
      id: 'event_' + String(index),
      taskId: task.id,
      runId: 'run',
      at: 1,
      sequence: index + 1,
      type: 'message.recorded' as const,
      messageId: m.id,
      role: 'user' as const,
    }));
    idReads = 0;
    const restored = await restoreAgentSession(task, [task], messages, {
      getAgentSession: async () => undefined,
      listEvents: async () => events,
      listToolResults: async () => [],
    });
    expect(restored.items).toHaveLength(messages.length);
    expect(idReads).toBeLessThan(messages.length * 10);
  });

  it('preserves the exact user text and source tab separately from attachment metadata', () => {
    const input = {
      ...message('user'),
      text: '  original\ninput  ',
      attachmentIds: ['image'],
      sourceTabId: 12,
      sourcePage: {
        title: 'Fixture',
        url: 'https://example.com',
        favIconUrl: null,
      },
    };
    const session = admitSessionMessages(empty, task, [input]);
    expect(session.items[0]).toMatchObject({
      role: 'user',
      content: [
        { type: 'input_text', text: input.text },
        {
          type: 'input_text',
          text: expect.stringContaining('"sourceTabId":12'),
        },
        { type: 'input_image', image: 'attachment://image' },
        { type: 'input_text', text: '{"attachmentIds":["image"]}' },
      ],
    });
  });

  it('loads active images only at request time and leaves historical images as discoverable references', async () => {
    const session = admitSessionMessages(empty, task, [
      { ...message('user'), attachmentIds: ['image'] },
    ]);
    const blob = new Blob(['image'], { type: 'image/png' });
    const get = vi.fn(async () => ({
      id: 'image',
      blob,
      byteSize: blob.size,
      mimeType: blob.type,
      width: 1,
      height: 1,
      source: 'file' as const,
      createdAt: 1,
    }));
    expect(JSON.stringify(await renderSessionItems(session.items, { get }))).toContain(
      'data:image/png;base64,',
    );
    expect(JSON.stringify(session.items)).not.toContain('base64');
    get.mockClear();
    const next = { ...task, id: 'next', ordinal: 2 };
    const restored = await restoreAgentSession(next, [task, next], [], {
      getAgentSession: async () => session,
      listEvents: async () => [],
      listToolResults: async () => [],
    });
    const rendered = await renderSessionItems(restored.items, { get });
    expect(get).not.toHaveBeenCalled();
    expect(JSON.stringify(rendered)).toContain('attachmentId');
    expect(JSON.stringify(rendered)).not.toContain('input_image');
  });

  it('rejects image metadata that disagrees with the stored bytes', async () => {
    const session = admitSessionMessages(empty, task, [
      { ...message('user'), attachmentIds: ['image'] },
    ]);
    const blob = new Blob(['image'], { type: 'image/png' });
    await expect(
      renderSessionItems(session.items, {
        get: async () => ({
          id: 'image',
          blob,
          byteSize: 1,
          mimeType: blob.type,
          width: 1,
          height: 1,
          source: 'file',
          createdAt: 1,
        }),
      }),
    ).rejects.toThrow('Referenced image attachment is invalid');
  });

  it('retains more than fifty messages and admits a supplement only once', () => {
    const messages = Array.from({ length: 60 }, (_, index) => message(`input_${index}`));
    const supplement = message('Use the second option', 'supplement');
    const first = admitSessionMessages(empty, task, messages);
    const second = admitSessionMessages(first, task, [...messages, supplement]);
    const third = admitSessionMessages(second, task, [supplement]);
    expect(third.items).toHaveLength(61);
    expect(JSON.stringify(third.items[0])).toContain('input_0');
    expect(third.items).toEqual(second.items);
  });

  it('pairs an interrupted call with an explicit unknown outcome instead of inventing success', () => {
    const items = finishInterruptedCalls([
      {
        type: 'function_call',
        callId: 'call',
        name: 'write',
        arguments: '{}',
        status: 'completed',
      },
    ]);
    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({
      type: 'function_call_result',
      callId: 'call',
      status: 'incomplete',
    });
    expect(JSON.stringify(items[1])).toContain('EXECUTION_OUTCOME_UNKNOWN');
    expect(finishInterruptedCalls(items)).toEqual(items);
  });

  it('keeps the model-visible result and attachment references without storing image bytes', () => {
    const result = sessionToolResult({
      taskId: 'task',
      runId: 'run',
      callId: 'call',
      toolName: 'inspect',
      output: 'large audit payload',
      modelOutput: 'bounded evidence',
      attachmentIds: ['attachment_one'],
      createdAt: 1,
    });
    expect(result).toMatchObject({
      type: 'function_call_result',
      output: [
        { type: 'input_text', text: 'bounded evidence' },
        { type: 'input_image', image: 'attachment://attachment_one' },
      ],
    });
    expect(JSON.stringify(result)).not.toContain('large audit payload');
  });

  it('retains an unconsumed supplement and interrupted answer when a new task follows cancellation', async () => {
    const next = { ...task, id: 'next', ordinal: 2 };
    const initial = message('initial');
    const saved = admitSessionMessages(empty, task, [initial]);
    const supplement = message('unconsumed preference', 'supplement');
    const partial = {
      ...message('partial'),
      role: 'assistant' as const,
      status: 'interrupted' as const,
      text: 'Incomplete answer.',
    };
    const restored = await restoreAgentSession(next, [task, next], [initial, supplement, partial], {
      getAgentSession: async () => saved,
      listEvents: async () => [],
      listToolResults: async () => [],
    });
    expect(restored.items).toHaveLength(3);
    expect(JSON.stringify(restored.items)).toContain('unconsumed preference');
    expect(restored.items[2]).toMatchObject({
      role: 'assistant',
      status: 'incomplete',
    });
  });

  it('skips context.cleared prior tasks and avoids reading missing over-budget attachments', async () => {
    const clearedTask = task;
    const nextTask = { ...task, id: 'task_2', ordinal: 2 };
    const saved = admitSessionMessages(empty, clearedTask, [message('initial')]);
    const unconsumed = message('should not resurrect', 'supplement');
    const restored = await restoreAgentSession(
      nextTask,
      [clearedTask, nextTask],
      [message('initial'), unconsumed],
      {
        getAgentSession: async () => saved,
        listEvents: async (id) =>
          id === clearedTask.id
            ? [
                {
                  id: 'ev_1',
                  taskId: id,
                  runId: 'run_1',
                  sequence: 1,
                  type: 'context.cleared',
                  at: 2,
                },
              ]
            : [],
        listToolResults: async () => [],
      },
    );
    expect(JSON.stringify(restored.items)).not.toContain('should not resurrect');

    const get = vi.fn(async (id: string) =>
      id === 'missing_old'
        ? undefined
        : {
            id,
            source: 'file' as const,
            mimeType: 'image/png' as const,
            byteSize: 4,
            width: 1,
            height: 1,
            sha256: 'abc',
            createdAt: 1,
            blob: new Blob([new Uint8Array([1, 2, 3, 4])], {
              type: 'image/png',
            }),
          },
    );
    const items = [
      {
        type: 'message' as const,
        role: 'user' as const,
        content: [
          { type: 'input_image' as const, image: 'attachment://missing_old' },
          ...Array.from({ length: 8 }, (_, index) => ({
            type: 'input_image' as const,
            image: `attachment://fresh_${index}`,
          })),
        ],
      },
    ];
    const rendered = await renderSessionItems(items, { get });
    expect(get).not.toHaveBeenCalledWith('missing_old');
    expect(JSON.stringify(rendered)).toContain('IMAGE_BUDGET_EXCEEDED');
  });

  it('migrates sessions across providers by stripping vendor-private fields and items', () => {
    const original: AgentSession = {
      conversationId: 'conv',
      taskId: 'task_1',
      providerId: 'gemini',
      lastInputTokens: 4_200,
      admittedMessageIds: ['m1'],
      items: [
        {
          type: 'compaction',
          id: 'cmp_1',
          encrypted_content: 'opaque-secret-blob',
        },
        {
          type: 'message',
          id: 'user_msg_1',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: 'Inspect page',
              providerData: { vendorTag: 'x' },
              promptCacheBreakpoint: { mode: 'explicit' },
            },
            {
              type: 'input_image',
              image: 'attachment://img_1',
              detail: 'high',
              providerData: { vendorTag: 'y' },
            },
          ],
          providerData: { userVendor: true },
        },
        {
          type: 'reasoning',
          id: 'gemini_reasoning_0',
          content: [{ type: 'input_text', text: 'Private thought' }],
          providerData: { encrypted_content: 'secret-thought' },
        },
        {
          type: 'hosted_tool_call',
          id: 'gemini_search_1',
          name: 'web_search_call',
          status: 'completed',
          providerData: { type: 'web_search_call' },
        },
        {
          type: 'function_call',
          id: 'gemini_call_1',
          callId: 'call_1',
          namespace: 'browser',
          name: 'inspect',
          arguments: '{}',
          status: 'completed',
          providerData: { geminiThoughtSignature: 'sig-1' },
        },
        {
          type: 'function_call_result',
          id: 'res_1',
          callId: 'call_1',
          namespace: 'browser',
          name: 'inspect',
          status: 'completed',
          output: [
            { type: 'input_text', text: 'Title: Demo', providerData: { extra: 1 } },
            { type: 'input_image', image: 'attachment://shot_1', detail: 'original' },
          ],
          providerData: { extra: 2 },
        },
        {
          type: 'message',
          id: 'gemini_msg_1',
          role: 'assistant',
          phase: 'final_answer',
          status: 'completed',
          content: [{ type: 'output_text', text: 'Done.', providerData: { annotations: [] } }],
          providerData: { geminiThoughtSignature: 'sig-end' },
        },
      ],
    };

    expect(migrateSessionForProvider(original, 'gemini')).toBe(original);

    const migrated = migrateSessionForProvider(original, 'codex');
    expect(migrated.providerId).toBe('codex');
    expect(migrated.lastInputTokens).toBeNull();
    expect(migrated.items).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: expect.stringContaining('compacted by a previous model provider'),
          },
        ],
      },
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'Inspect page' },
          { type: 'input_image', image: 'attachment://img_1', detail: 'high' },
        ],
      },
      {
        type: 'function_call',
        callId: 'call_1',
        namespace: 'browser',
        name: 'inspect',
        arguments: '{}',
        status: 'completed',
      },
      {
        type: 'function_call_result',
        callId: 'call_1',
        namespace: 'browser',
        name: 'inspect',
        status: 'completed',
        output: [
          { type: 'input_text', text: 'Title: Demo' },
          { type: 'input_image', image: 'attachment://shot_1', detail: 'original' },
        ],
      },
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Done.' }],
      },
    ]);
    const serialized = JSON.stringify(migrated.items);
    expect(serialized).not.toContain('geminiThoughtSignature');
    expect(serialized).not.toContain('gemini_msg_1');
    expect(serialized).not.toContain('gemini_reasoning_0');
    expect(serialized).not.toContain('opaque-secret-blob');
    expect(serialized).not.toContain('web_search_call');

    // Same-provider model switch also strips model-private signatures and encrypted reasoning.
    const withModel: AgentSession = { ...original, modelId: 'gemini-3.5-flash' };
    expect(migrateSessionForProvider(withModel, 'gemini', 'gemini-3.5-flash')).toBe(withModel);
    const legacyStamped = migrateSessionForProvider(original, 'gemini', 'gemini-3.5-flash');
    expect(legacyStamped).toEqual({ ...original, modelId: 'gemini-3.5-flash' });
    const switchedModel = migrateSessionForProvider(withModel, 'gemini', 'gemini-4-neon');
    expect(switchedModel.providerId).toBe('gemini');
    expect(switchedModel.modelId).toBe('gemini-4-neon');
    expect(switchedModel.lastInputTokens).toBeNull();
    const switchedSerialized = JSON.stringify(switchedModel.items);
    expect(switchedSerialized).toContain('Inspect page');
    expect(switchedSerialized).toContain('Title: Demo');
    expect(switchedSerialized).toContain('Done.');
    expect(switchedSerialized).not.toContain('geminiThoughtSignature');
    expect(switchedSerialized).not.toContain('secret-thought');
    expect(switchedSerialized).not.toContain('opaque-secret-blob');
    expect(switchedSerialized).not.toContain('web_search_call');
  });

  it('inserts a single <turn_aborted> boundary on user cancellation and strips stale Task page context across all restore paths', async () => {
    const firstMsg: MessageRecord = {
      ...message('msg_1'),
      text: '12312',
      sourceTabId: 7,
      sourcePage: { title: 'Old Page', url: 'https://example.com/old', favIconUrl: null },
    };
    const secondMsg: MessageRecord = {
      ...message('msg_2'),
      text: '4321',
      createdAt: 2,
      updatedAt: 2,
      sourceTabId: 7,
      sourcePage: { title: 'Current Page', url: 'https://example.com/now', favIconUrl: null },
    };
    const cancelEvent = {
      id: 'ev_cancel_1',
      taskId: task.id,
      runId: 'run_1',
      sequence: 2,
      type: 'status.changed' as const,
      taskStatus: 'cancelled' as const,
      runStatus: 'cancelled' as const,
      reason: 'user_cancel',
      error: null,
      at: 2,
    };
    const sameTaskEvents = [
      {
        id: 'ev_m1',
        taskId: task.id,
        runId: 'run_1',
        sequence: 1,
        type: 'message.recorded' as const,
        messageId: firstMsg.id,
        role: 'user' as const,
        at: 1,
      },
      cancelEvent,
      {
        id: 'ev_m2',
        taskId: task.id,
        runId: 'run_2',
        sequence: 3,
        type: 'message.recorded' as const,
        messageId: secondMsg.id,
        role: 'user' as const,
        at: 3,
      },
    ];

    // Path 3: full rebuild when cancelled before AgentSession was ever persisted
    const rebuilt = await restoreAgentSession(task, [task], [firstMsg, secondMsg], {
      getAgentSession: async () => undefined,
      listEvents: async () => sameTaskEvents,
      listToolResults: async () => [],
    });
    expect(rebuilt.items).toHaveLength(3);
    expect(rebuilt.items[0]).toEqual({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: '12312' }],
    });
    expect(rebuilt.items[1]).toEqual({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: TURN_ABORTED_NOTICE }],
    });
    expect(rebuilt.items[2]).toMatchObject({
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: '4321' },
        {
          type: 'input_text',
          text: expect.stringContaining('https://example.com/now'),
        },
      ],
    });
    expect(JSON.stringify(rebuilt.items).match(/Task page context:/g)).toHaveLength(1);
    expect(rebuilt.admittedEventIds).toEqual(['ev_cancel_1']);

    // Idempotent on retry/re-restore (Path 1): must not duplicate <turn_aborted>
    const reRestored = await restoreAgentSession(
      task,
      [task],
      [firstMsg, secondMsg],
      {
        getAgentSession: async () => rebuilt,
        listEvents: async () => sameTaskEvents,
        listToolResults: async () => [],
      },
      rebuilt,
    );
    expect(reRestored.items).toEqual(rebuilt.items);

    // Path 1: saved session already admitted firstMsg with stale Task page context, then cancelled, then secondMsg arrives
    const savedBeforeCancel = admitSessionMessages(empty, task, [firstMsg]);
    expect(JSON.stringify(savedBeforeCancel.items)).toContain('https://example.com/old');
    const restoredAfterCancel = await restoreAgentSession(
      task,
      [task],
      [firstMsg, secondMsg],
      {
        getAgentSession: async () => savedBeforeCancel,
        listEvents: async () => sameTaskEvents,
        listToolResults: async () => [],
      },
      savedBeforeCancel,
    );
    const continued = admitSessionMessages(restoredAfterCancel, task, [firstMsg, secondMsg]);
    expect(continued.items).toHaveLength(3);
    expect(continued.items[0]).toEqual({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: '12312' }],
    });
    expect(continued.items[1]).toEqual({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: TURN_ABORTED_NOTICE }],
    });
    expect(JSON.stringify(continued.items)).not.toContain('https://example.com/old');
    expect(JSON.stringify(continued.items).match(/Task page context:/g)).toHaveLength(1);

    // Path 2: cross-task saved session respects context.cleared and appends <turn_aborted> when not cleared
    const nextTask: Task = { ...task, id: 'task_2', ordinal: 2 };
    const crossTask = await restoreAgentSession(
      nextTask,
      [task, nextTask],
      [firstMsg],
      {
        getAgentSession: async () => savedBeforeCancel,
        listEvents: async (id) => (id === task.id ? [cancelEvent] : []),
        listToolResults: async () => [],
      },
      savedBeforeCancel,
    );
    expect(crossTask.items.at(-1)).toEqual({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: TURN_ABORTED_NOTICE }],
    });

    const clearedCrossTask = await restoreAgentSession(
      nextTask,
      [task, nextTask],
      [firstMsg],
      {
        getAgentSession: async () => savedBeforeCancel,
        listEvents: async (id) =>
          id === task.id
            ? [
                cancelEvent,
                {
                  id: 'ev_clear',
                  taskId: id,
                  runId: 'run_1',
                  sequence: 3,
                  type: 'context.cleared' as const,
                  at: 3,
                },
              ]
            : [],
        listToolResults: async () => [],
      },
      savedBeforeCancel,
    );
    expect(JSON.stringify(clearedCrossTask.items)).not.toContain('<turn_aborted>');
  });

  it('keeps function_call paired with function_call_result before <turn_aborted> when cancelled mid-tool during rebuild', async () => {
    const firstMsg = { ...message('msg_1'), text: '12312' };
    const secondMsg = { ...message('msg_2'), text: '4321', createdAt: 2, updatedAt: 2 };
    const restored = await restoreAgentSession(task, [task], [firstMsg, secondMsg], {
      getAgentSession: async () => undefined,
      listEvents: async () => [
        {
          id: 'ev_1',
          taskId: task.id,
          runId: 'run_1',
          sequence: 1,
          type: 'message.recorded',
          messageId: firstMsg.id,
          role: 'user',
          at: 1,
        },
        {
          id: 'ev_2',
          taskId: task.id,
          runId: 'run_1',
          sequence: 2,
          type: 'tool.call',
          callId: 'call_1',
          name: 'browser_inspect',
          argumentsJson: '{}',
          at: 2,
        },
        {
          id: 'ev_3',
          taskId: task.id,
          runId: 'run_1',
          sequence: 3,
          type: 'status.changed',
          taskStatus: 'cancelled',
          runStatus: 'cancelled',
          reason: 'user_cancel',
          error: null,
          at: 3,
        },
        {
          id: 'ev_4',
          taskId: task.id,
          runId: 'run_2',
          sequence: 4,
          type: 'message.recorded',
          messageId: secondMsg.id,
          role: 'user',
          at: 4,
        },
        {
          id: 'ev_5',
          taskId: task.id,
          runId: 'run_2',
          sequence: 5,
          type: 'tool.result',
          callId: 'call_1',
          name: 'browser_inspect',
          at: 5,
        },
      ],
      listToolResults: async () => [
        {
          taskId: task.id,
          runId: 'run_2',
          callId: 'call_1',
          toolName: 'browser_inspect',
          argumentsJson: '{}',
          output: '{"ok":false,"code":"AMBIGUOUS_MUTATION"}',
          attachmentIds: [],
          createdAt: 5,
        },
      ],
    });

    expect(restored.items.map((item) => item.type)).toEqual([
      'message',
      'function_call',
      'function_call_result',
      'message',
      'message',
    ]);
    expect(restored.items[3]).toEqual({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: TURN_ABORTED_NOTICE }],
    });
    expect(restored.items[4]).toMatchObject({
      role: 'user',
      content: expect.arrayContaining([{ type: 'input_text', text: '4321' }]),
    });
  });

  it('preserves interleaved <turn_aborted> boundaries across consecutive cancellations when an intermediate attempt never persisted a session', async () => {
    const firstMsg: MessageRecord = {
      ...message('msg_1'),
      text: '12312',
      sourceTabId: 7,
      sourcePage: { title: 'Page 1', url: 'https://example.com/1', favIconUrl: null },
    };
    const secondMsg: MessageRecord = {
      ...message('msg_2'),
      text: 'typo-query',
      createdAt: 2,
      updatedAt: 2,
      sourceTabId: 7,
      sourcePage: { title: 'Page 2', url: 'https://example.com/2', favIconUrl: null },
    };
    const thirdMsg: MessageRecord = {
      ...message('msg_3'),
      text: '4321',
      createdAt: 3,
      updatedAt: 3,
      sourceTabId: 7,
      sourcePage: { title: 'Page 3', url: 'https://example.com/3', favIconUrl: null },
    };
    const savedAttempt1 = admitSessionMessages(empty, task, [firstMsg]);
    const events = [
      {
        id: 'ev_1',
        taskId: task.id,
        runId: 'run_1',
        sequence: 1,
        type: 'message.recorded' as const,
        messageId: firstMsg.id,
        role: 'user' as const,
        at: 1,
      },
      {
        id: 'ev_cancel_1',
        taskId: task.id,
        runId: 'run_1',
        sequence: 2,
        type: 'status.changed' as const,
        taskStatus: 'cancelled' as const,
        runStatus: 'cancelled' as const,
        reason: 'user_cancel',
        error: null,
        at: 2,
      },
      {
        id: 'ev_2',
        taskId: task.id,
        runId: 'run_2',
        sequence: 3,
        type: 'message.recorded' as const,
        messageId: secondMsg.id,
        role: 'user' as const,
        at: 3,
      },
      {
        id: 'ev_cancel_2',
        taskId: task.id,
        runId: 'run_2',
        sequence: 4,
        type: 'status.changed' as const,
        taskStatus: 'cancelled' as const,
        runStatus: 'cancelled' as const,
        reason: 'user_cancel',
        error: null,
        at: 4,
      },
      {
        id: 'ev_3',
        taskId: task.id,
        runId: 'run_3',
        sequence: 5,
        type: 'message.recorded' as const,
        messageId: thirdMsg.id,
        role: 'user' as const,
        at: 5,
      },
    ];

    const restored = await restoreAgentSession(
      task,
      [task],
      [firstMsg, secondMsg, thirdMsg],
      {
        getAgentSession: async () => savedAttempt1,
        listEvents: async () => events,
        listToolResults: async () => [],
      },
      savedAttempt1,
    );
    const continued = admitSessionMessages(restored, task, [firstMsg, secondMsg, thirdMsg]);

    expect(continued.items).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '12312' }] },
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: TURN_ABORTED_NOTICE }],
      },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'typo-query' }] },
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: TURN_ABORTED_NOTICE }],
      },
      expect.objectContaining({
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: '4321' },
          { type: 'input_text', text: expect.stringContaining('https://example.com/3') },
        ],
      }),
    ]);
    expect(JSON.stringify(continued.items).match(/Task page context:/g)).toHaveLength(1);
    expect(continued.admittedEventIds).toEqual(['ev_cancel_1', 'ev_cancel_2']);
  });

  it('admits a quoted historical user message with user role metadata and rejects mismatched roles', () => {
    const olderTask: Task = {
      ...task,
      id: 'task_older',
      status: 'completed',
      createdAt: 1,
      updatedAt: 1,
    };
    const currentTask: Task = {
      ...task,
      id: 'task_current',
      createdAt: 10,
      updatedAt: 10,
    };
    const quotedUserMessage: MessageRecord = {
      ...message('msg_user_old'),
      taskId: olderTask.id,
      role: 'user',
      text: 'Check the staging headers.',
      createdAt: 1,
      updatedAt: 1,
    };
    const followUp: MessageRecord = {
      ...message('msg_user_new'),
      taskId: currentTask.id,
      role: 'user',
      text: 'Do that for production too.',
      replyTo: {
        messageId: quotedUserMessage.id,
        taskId: olderTask.id,
        role: 'user',
        excerpt: quotedUserMessage.text,
        attachmentCount: 0,
        createdAt: quotedUserMessage.createdAt,
      },
      createdAt: 10,
      updatedAt: 10,
    };

    const sessionForCurrent: AgentSession = { ...empty, taskId: currentTask.id };
    const admitted = admitSessionMessages(
      sessionForCurrent,
      currentTask,
      [followUp],
      [quotedUserMessage, followUp],
      [olderTask, currentTask],
    );
    const replyText =
      admitted.items[0]?.type === 'message' &&
      Array.isArray(admitted.items[0].content) &&
      admitted.items[0].content[0]?.type === 'input_text'
        ? admitted.items[0].content[0].text
        : '';
    expect(replyText).toContain('historical user message');
    expect(replyText).toContain('"targetRole":"user"');
    expect(replyText).toContain('Check the staging headers.');

    const mismatchedRole: MessageRecord = {
      ...followUp,
      id: 'msg_user_bad_role',
      replyTo: {
        messageId: quotedUserMessage.id,
        taskId: olderTask.id,
        role: 'assistant',
        excerpt: quotedUserMessage.text,
        attachmentCount: 0,
        createdAt: quotedUserMessage.createdAt,
      },
    };
    expect(() =>
      admitSessionMessages(
        sessionForCurrent,
        currentTask,
        [mismatchedRole],
        [quotedUserMessage, mismatchedRole],
        [olderTask, currentTask],
      ),
    ).toThrow('Task reply reference is invalid.');
  });
});
