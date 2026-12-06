import { describe, expect, it, vi } from 'vitest';
import type { AppSettings } from '../../src/persistence/settings-store';
import type { PersistedTaskDetailWindow } from '../../src/persistence/task-repository';
import { PanelService } from '../../src/tasks/panel-service';
import { parsePanelSnapshot } from '../../src/side-panel/state/panel-state';
import type { Checkpoint } from '../../src/tasks/checkpoint-types';
import type { MessageRecord } from '../../src/tasks/message-types';
import type { Task, TaskEvent, TaskRun } from '../../src/tasks/task-types';
import type { MaterializedToolResult } from '../../src/tasks/tool-result-types';

/** Builds a complete Panel service dependency fixture with no secret-bearing output. */
function buildFixture() {
  const conversation = {
    id: 'conversation_1',
    tabId: 7,
    title: 'Book a room',
    createdAt: 1_000,
    updatedAt: 1_200,
  };
  const task: Task = {
    id: 'task_1',
    conversationId: conversation.id,
    ordinal: 1,
    tabId: 7,
    goal: 'Book a room',
    status: 'completed' as const,
    latestRunId: 'run_1',
    lastEventSequence: 1,
    createdAt: 1_010,
    updatedAt: 1_190,
  };
  const run: TaskRun = {
    id: 'run_1',
    taskId: task.id,
    attempt: 1,
    status: 'completed',
    checkpointId: null,
    lease: null,
    error: null,
    startedAt: 1_010,
    endedAt: 1_190,
  };
  const checkpoint: Checkpoint = {
    id: 'checkpoint_1',
    taskId: task.id,
    runId: run.id,
    continuationItems: [{ type: 'message_ref' as const, messageId: 'message_1' }],
    pendingToolCall: null,
    browserToolCallsInAttempt: 0,
    browserTargetTabId: 7,
    createdAt: 1_190,
  };
  const events: TaskEvent[] = [
    {
      id: 'event_1',
      taskId: task.id,
      runId: run.id,
      sequence: 1,
      type: 'status.changed',
      taskStatus: 'completed',
      runStatus: 'completed',
      reason: 'task.completed',
      at: 1_190,
      error: null,
    },
  ];
  const archive: PersistedTaskDetailWindow = {
    task,
    runs: [run],
    events,
    toolResults: [],
  };
  const listMessages = vi.fn(async (_conversationId?: string): Promise<MessageRecord[]> => {
    void _conversationId;
    return [
      {
        id: 'message_1',
        kind: 'conversation',
        conversationId: conversation.id,
        taskId: task.id,
        role: 'user' as const,
        status: 'complete' as const,
        text: 'Book a room',
        attachmentIds: ['attachment_1'],
        createdAt: 1_010,
        updatedAt: 1_010,
      },
    ];
  });
  const dependencies = {
    conversations: {
      listAll: vi.fn(async () => [conversation]),
      get: vi.fn(async (): Promise<typeof conversation | undefined> => conversation),
      listMessages,
      listRecentMessages: vi.fn(async (conversationId: string, limit: number) =>
        (await listMessages(conversationId)).slice(-limit),
      ),
      listTaskMessages: vi.fn(async (taskId: string) =>
        (await listMessages()).filter((message) => message.taskId === taskId),
      ),
      appendSupplement: vi.fn(async () => undefined),
      clearConversation: vi.fn(async (): Promise<readonly string[]> => []),
    },
    tasks: {
      listAll: vi.fn(async (): Promise<Task[]> => [task]),
      listByConversation: vi.fn(async (conversationId: string): Promise<Task[]> => {
        void conversationId;
        return [task];
      }),
      listEvents: vi.fn(async (taskId: string): Promise<TaskEvent[]> => {
        void taskId;
        return events;
      }),
      readTaskTimelines: vi.fn(async (taskIds: readonly string[]) =>
        taskIds.includes(task.id)
          ? [{ task: archive.task, runs: archive.runs, events: archive.events }]
          : [],
      ),
      readTaskDetailWindow: vi.fn(async (taskId: string) =>
        taskId === task.id ? archive : undefined,
      ),
      getCheckpoint: vi.fn(async (...arguments_: [string]): Promise<Checkpoint | undefined> => {
        void arguments_;
        return checkpoint;
      }),
      get: vi.fn(async (...arguments_: [string]) => {
        void arguments_;
        return task;
      }),
    },
    attachments: {
      get: vi.fn(async () => ({
        id: 'attachment_1',
        blob: new Blob(['png'], { type: 'image/png' }),
        mimeType: 'image/png',
        byteSize: 3,
        width: 10,
        height: 10,
        source: 'file' as const,
        createdAt: 1_000,
        fileName: 'photo.png',
      })),
      deleteUnreferenced: vi.fn(async () => 0),
    },
    settings: {
      get: vi.fn(async () => ({
        model: 'gpt-5.6-terra',
        reasoningEffort: 'medium' as const,
        systemPrompt: '',
        language: 'zh-CN' as 'system' | 'zh-CN' | 'en' | 'ja',
        sandboxServer: '',
      })),
      save: vi.fn<(next: AppSettings) => Promise<void>>(async () => undefined),
    },
    credentials: {
      getSandboxToken: vi.fn(async (): Promise<string | undefined> => undefined),
      setSandboxToken: vi.fn(async () => undefined),
      clearSandboxToken: vi.fn(async () => undefined),
    },
    agent: {
      getProviderConfiguration: vi.fn(async () => ({
        providerId: 'fixture',
        model: 'gpt-5.6-terra',
        reasoningEffort: 'medium',
        credentialSource: 'manual' as const,
        authPath: '/fixture/auth.json',
        hasAccessToken: true,
        providers: [],
      })),
      readProviderToken: vi.fn(async () => 'secret-token'),
      saveProviderToken: vi.fn<(token: string, providerId?: string) => Promise<void>>(
        async () => undefined,
      ),
      syncProviderToken: vi.fn(async () => 'idle' as const),
      listModels: vi.fn(async () => []),
      start: vi.fn(async () => ({
        task,
        run,
        checkpoint,
        events: [],
        toolResults: [],
      })),
      supplement: vi.fn(async () => undefined),
      cancel: vi.fn(async () => ({
        task,
        run,
        checkpoint,
        events: [],
        toolResults: [],
      })),
    },
    tabs: {
      get: vi.fn(async () => ({
        id: 7,
        title: 'Example',
        url: 'https://example.com/form',
        favIconUrl: 'https://example.com/favicon.ico',
      })),
    },
    permissions: { contains: vi.fn(async () => true) },
    imagePreview: {
      open: vi.fn(async () => undefined),
    },
    clock: { now: () => 2_000 },
    ids: { create: (prefix: string) => `${prefix}_new` },
    stateVersion: { get: () => 0, changed: vi.fn() },
  };
  return { conversation, dependencies, task, run, checkpoint, events, archive };
}

type PanelFixture = ReturnType<typeof buildFixture>;

/** Replaces the permanent task archive returned to both summary and detail projections. */
function useArchive(
  fixture: PanelFixture,
  overrides: Partial<PersistedTaskDetailWindow>,
): PersistedTaskDetailWindow {
  const archive: PersistedTaskDetailWindow = {
    task: overrides.task ?? fixture.task,
    runs: overrides.runs ?? [fixture.run],
    events: overrides.events ?? fixture.events,
    toolResults: overrides.toolResults ?? [],
  };
  fixture.dependencies.tasks.readTaskTimelines.mockImplementation(async (taskIds) =>
    taskIds.includes(archive.task.id)
      ? [{ task: archive.task, runs: archive.runs, events: archive.events }]
      : [],
  );
  fixture.dependencies.tasks.readTaskDetailWindow.mockImplementation(async (taskId) =>
    taskId === archive.task.id ? archive : undefined,
  );
  return archive;
}

/** Creates one canonical permanent tool result for panel projection tests. */
function panelResult(
  fixture: PanelFixture,
  input: Pick<MaterializedToolResult, 'callId' | 'toolName' | 'argumentsJson' | 'output'> & {
    readonly attachmentIds?: readonly string[];
  },
): MaterializedToolResult {
  return {
    taskId: fixture.task.id,
    runId: fixture.run.id,
    callId: input.callId,
    toolName: input.toolName,
    argumentsJson: input.argumentsJson,
    output: input.output,
    attachmentIds: input.attachmentIds ?? [],
    createdAt: 1_100,
  };
}

describe('PanelService', () => {
  it('keeps every history entry selectable once there are more than 1,000 conversations', async () => {
    const { conversation, dependencies } = buildFixture();
    const history = Array.from({ length: 1_001 }, (_, index) => ({
      ...conversation,
      id: 'chat_' + String(index),
    }));
    dependencies.conversations.listAll.mockResolvedValue(history);
    const response = parsePanelSnapshot(
      await new PanelService(dependencies).getSnapshot(7, 'chat_1000'),
    );
    expect(response.conversations).toHaveLength(history.length);
    expect(response.conversation?.id).toBe('chat_1000');
  });

  it('projects durable supplement batches onto reply segments even without expanded details', async () => {
    const fixture = buildFixture();
    const base = (await fixture.dependencies.conversations.listMessages())[0];
    if (base === undefined) throw new Error('Fixture message is missing.');
    const records: MessageRecord[] = [
      base,
      {
        ...base,
        id: 'reply_original',
        role: 'assistant',
        text: 'Original answer',
      },
      { ...base, id: 'supplement_a', kind: 'supplement', text: 'Add A' },
      { ...base, id: 'supplement_b', kind: 'supplement', text: 'Add B' },
      {
        ...base,
        id: 'reply_inflight',
        role: 'assistant',
        text: 'Finishing the current step',
      },
      { ...base, id: 'reply_tool', role: 'assistant', text: 'Working on both' },
      { ...base, id: 'reply_final', role: 'assistant', text: 'Both answered' },
      { ...base, id: 'supplement_c', kind: 'supplement', text: 'Add C' },
      { ...base, id: 'reply_c', role: 'assistant', text: 'C answered' },
    ];
    // Equal timestamps can be returned in storage-key order, not process order.
    fixture.dependencies.conversations.listMessages.mockResolvedValue([...records].reverse());
    const sequence = [
      ['message.recorded', 'message_1'],
      ['message.recorded', 'reply_original'],
      ['supplement.queued', 'supplement_a'],
      ['supplement.queued', 'supplement_b'],
      ['message.recorded', 'reply_inflight'],
      ['supplement.applied', 'supplement_a'],
      ['supplement.applied', 'supplement_b'],
      ['message.recorded', 'reply_tool'],
      ['message.recorded', 'reply_final'],
      ['supplement.queued', 'supplement_c'],
      ['supplement.applied', 'supplement_c'],
      ['message.recorded', 'reply_c'],
    ] as const;
    useArchive(fixture, {
      events: sequence.map(([type, messageId], index): TaskEvent => ({
        id: `event_${index}`,
        taskId: base.taskId,
        runId: fixture.run.id,
        sequence: index + 1,
        at: 1_100,
        type,
        messageId,
      })),
    });
    const snapshot = parsePanelSnapshot(
      await new PanelService(fixture.dependencies).getSnapshot(7),
    );
    expect(snapshot.messages.map((m) => m.id)).toEqual([
      'message_1',
      'reply_original',
      'reply_inflight',
      'reply_tool',
      'reply_final',
      'reply_c',
    ]);
    expect(snapshot.messages.find((m) => m.id === 'reply_original')).not.toHaveProperty(
      'replySegment',
    );
    for (const id of ['reply_inflight', 'reply_tool', 'reply_final']) {
      expect(snapshot.messages.find((m) => m.id === id)).toMatchObject({
        replySegment: {
          id: 'supplement_a',
          supplements: [
            { id: 'supplement_a', text: 'Add A' },
            { id: 'supplement_b', text: 'Add B' },
          ],
        },
      });
    }
    expect(snapshot.messages.find((m) => m.id === 'reply_c')).toMatchObject({
      replySegment: {
        id: 'supplement_c',
        supplements: [{ id: 'supplement_c', text: 'Add C' }],
      },
    });
  });

  it('reads all task summaries once instead of querying once per conversation', async () => {
    const fixture = buildFixture();
    const anotherConversation = {
      id: 'conversation_2',
      tabId: 8,
      title: 'Another task',
      createdAt: 900,
      updatedAt: 1_100,
    };
    fixture.dependencies.conversations.listAll.mockResolvedValue([
      anotherConversation,
      fixture.conversation,
    ]);
    const listAll = vi.fn(async () => [fixture.task]);
    const service = new PanelService({
      ...fixture.dependencies,
      tasks: { ...fixture.dependencies.tasks, listAll },
      stateVersion: { get: () => 17, changed: vi.fn() },
    });

    const snapshot = await service.getSnapshot(7, fixture.conversation.id);

    expect(listAll).toHaveBeenCalledOnce();
    expect(fixture.dependencies.tasks.listByConversation).not.toHaveBeenCalled();
    expect(snapshot.stateVersion).toBe(17);
    expect(snapshot.conversations).toMatchObject([
      { id: anotherConversation.id, taskStatus: null },
      { id: fixture.conversation.id, taskStatus: 'completed' },
    ]);
  });

  it('uses bounded message, timeline, and task-detail projections', async () => {
    const fixture = buildFixture();
    const service = new PanelService(fixture.dependencies);

    await service.getSnapshot(7, fixture.conversation.id);
    await service.getTaskDetails(fixture.task.id);

    expect(fixture.dependencies.conversations.listRecentMessages).toHaveBeenCalledWith(
      fixture.conversation.id,
      500,
    );
    expect(fixture.dependencies.conversations.listTaskMessages).toHaveBeenCalledWith(
      fixture.task.id,
    );
    expect(fixture.dependencies.tasks.readTaskTimelines).toHaveBeenCalledWith([fixture.task.id]);
    expect(fixture.dependencies.tasks.readTaskDetailWindow).toHaveBeenCalledWith(
      fixture.task.id,
      100,
    );
  });

  it('projects message ownership and every persisted run lifecycle', async () => {
    const fixture = buildFixture();
    useArchive(fixture, {
      events: [
        {
          id: 'event_message_1',
          taskId: fixture.task.id,
          runId: fixture.run.id,
          sequence: 1,
          type: 'message.recorded',
          messageId: 'message_1',
          at: 1_010,
        },
      ],
      task: { ...fixture.task, lastEventSequence: 1 },
    });
    const service = new PanelService(fixture.dependencies);

    const snapshot = await service.getSnapshot(7, fixture.conversation.id);

    expect(snapshot.messages).toEqual([
      expect.objectContaining({ id: 'message_1', runId: fixture.run.id }),
    ]);
    expect(snapshot.tasks).toEqual([
      expect.objectContaining({
        id: fixture.task.id,
        latestRunId: fixture.run.id,
        runs: [
          {
            id: fixture.run.id,
            answerId: fixture.run.id,
            attempt: 1,
            status: 'completed',
            startedAt: 1_010,
            endedAt: 1_190,
            lastError: null,
          },
        ],
      }),
    ]);
  });

  it('projects stable answer identities from retry/resume boundaries even without visible user messages', async () => {
    const fixture = buildFixture();
    const reasons = ['task.queued', 'user_retry', 'user_resume', 'task.queued', 'user_retry'];
    const runs = reasons.map((_, index) => ({
      ...fixture.run,
      id: `run_${index + 1}`,
      attempt: index + 1,
    }));
    const events: TaskEvent[] = reasons.map((reason, index) => ({
      id: `start_${index}`,
      taskId: fixture.task.id,
      runId: `run_${index + 1}`,
      sequence: index + 1,
      at: 1_000,
      type: 'status.changed',
      taskStatus: 'queued',
      runStatus: 'queued',
      reason,
      error: null,
    }));
    useArchive(fixture, {
      runs,
      events,
      task: { ...fixture.task, latestRunId: 'run_5', lastEventSequence: 5 },
    });
    fixture.dependencies.conversations.listMessages.mockResolvedValue([]);
    const service = new PanelService(fixture.dependencies);
    const snapshot = parsePanelSnapshot(await service.getSnapshot(7, fixture.conversation.id));
    const details = await service.getTaskDetails(fixture.task.id);
    for (const task of [snapshot.task, details]) {
      expect(task?.runs.map((run) => run.answerId)).toEqual([
        'run_1',
        'run_1',
        'run_1',
        'run_4',
        'run_4',
      ]);
    }
  });

  it('shares history across tabs while keeping the current page context separate', async () => {
    const fixture = buildFixture();
    const otherConversation = {
      id: 'conversation_tab_9',
      tabId: 9,
      title: 'Task from another tab',
      createdAt: 1_300,
      updatedAt: 1_400,
    };
    fixture.dependencies.conversations.listAll.mockResolvedValue([
      otherConversation,
      fixture.conversation,
    ]);
    fixture.dependencies.tasks.listByConversation.mockImplementation(async (conversationId) =>
      conversationId === fixture.conversation.id ? [fixture.task] : [],
    );
    fixture.dependencies.tabs.get.mockResolvedValue({
      id: 9,
      title: 'Other page',
      url: 'https://other.example/page',
      favIconUrl: 'https://other.example/favicon.ico',
    });
    const service = new PanelService(fixture.dependencies);

    const snapshot = await service.getSnapshot(9, fixture.conversation.id);

    expect(snapshot.tab).toMatchObject({
      id: 9,
      origin: 'https://other.example',
    });
    expect(snapshot.conversation?.id).toBe(fixture.conversation.id);
    expect(snapshot.conversations.map(({ id }) => id)).toEqual([
      otherConversation.id,
      fixture.conversation.id,
    ]);
  });

  it('continues a global conversation from a different current tab', async () => {
    const fixture = buildFixture();
    const service = new PanelService(fixture.dependencies);

    await service.submit({
      tabId: 9,
      conversationId: fixture.conversation.id,
      text: 'Continue from another page',
      attachmentIds: [],
    });

    expect(fixture.dependencies.agent.start).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'create',
        submission: expect.objectContaining({
          conversation: fixture.conversation,
          createConversation: false,
          tabId: 9,
          goal: 'Continue from another page',
          message: expect.objectContaining({
            id: 'message_new',
            conversationId: fixture.conversation.id,
            text: 'Continue from another page',
          }),
        }),
      }),
    );
  });

  it('persists the source page snapshot on each submitted user message', async () => {
    const fixture = buildFixture();
    fixture.dependencies.tabs.get.mockResolvedValue({
      id: 9,
      title: 'Median of Two Sorted Arrays',
      url: 'https://leetcode.com/problems/median-of-two-sorted-arrays/description/',
      favIconUrl: 'https://leetcode.com/favicon.ico',
    });
    const service = new PanelService(fixture.dependencies);

    await service.submit({
      tabId: 9,
      conversationId: fixture.conversation.id,
      text: 'Fill in this solution',
      attachmentIds: [],
    });

    expect(fixture.dependencies.agent.start).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'create',
        submission: expect.objectContaining({
          message: expect.objectContaining({
            sourceTabId: 9,
            sourcePage: {
              title: 'Median of Two Sorted Arrays',
              url: 'https://leetcode.com/problems/median-of-two-sorted-arrays/description/',
              favIconUrl: 'https://leetcode.com/favicon.ico',
            },
          }),
        }),
      }),
    );
  });

  it('persists a validated assistant reply reference without depending on recent-history limits', async () => {
    const fixture = buildFixture();
    const target: MessageRecord = {
      id: 'message_assistant_old',
      kind: 'conversation',
      conversationId: fixture.conversation.id,
      taskId: fixture.task.id,
      role: 'assistant',
      status: 'complete',
      text: 'The complete historical answer that the user selected.',
      attachmentIds: ['attachment_reply_image'],
      createdAt: 1_100,
      updatedAt: 1_100,
    };
    fixture.dependencies.conversations.listTaskMessages.mockResolvedValue([target]);
    const service = new PanelService(fixture.dependencies);

    await service.submit({
      tabId: 9,
      conversationId: fixture.conversation.id,
      text: 'Please explain the second point.',
      attachmentIds: [],
      replyTo: { messageId: target.id, taskId: target.taskId },
    });

    expect(fixture.dependencies.conversations.listTaskMessages).toHaveBeenCalledWith(target.taskId);
    expect(fixture.dependencies.agent.start).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'create',
        submission: expect.objectContaining({
          message: expect.objectContaining({
            replyTo: {
              messageId: target.id,
              taskId: target.taskId,
              role: 'assistant',
              excerpt: target.text,
              attachmentCount: 1,
              createdAt: target.createdAt,
            },
          }),
        }),
      }),
    );
  });

  it('persists a validated user quote reference and rejects system messages', async () => {
    const fixture = buildFixture();
    const userTarget: MessageRecord = {
      id: 'message_user_old',
      kind: 'conversation',
      conversationId: fixture.conversation.id,
      taskId: fixture.task.id,
      role: 'user',
      status: 'complete',
      text: 'Earlier user question to quote.',
      attachmentIds: [],
      createdAt: 1_050,
      updatedAt: 1_050,
    };
    const systemTarget: MessageRecord = {
      ...userTarget,
      id: 'message_system_old',
      role: 'system',
    };
    fixture.dependencies.conversations.listTaskMessages.mockResolvedValue([
      userTarget,
      systemTarget,
    ]);
    const service = new PanelService(fixture.dependencies);

    await service.submit({
      tabId: 9,
      conversationId: fixture.conversation.id,
      text: 'Please re-run that earlier request.',
      attachmentIds: [],
      replyTo: { messageId: userTarget.id, taskId: userTarget.taskId },
    });

    expect(fixture.dependencies.agent.start).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'create',
        submission: expect.objectContaining({
          message: expect.objectContaining({
            replyTo: {
              messageId: userTarget.id,
              taskId: userTarget.taskId,
              role: 'user',
              excerpt: userTarget.text,
              attachmentCount: 0,
              createdAt: userTarget.createdAt,
            },
          }),
        }),
      }),
    );

    await expect(
      service.submit({
        tabId: 9,
        conversationId: fixture.conversation.id,
        text: 'Cannot quote system messages.',
        attachmentIds: [],
        replyTo: { messageId: systemTarget.id, taskId: systemTarget.taskId },
      }),
    ).rejects.toThrow('Reply target is unavailable.');
  });

  it('continues the latest cancelled logical task with a new run', async () => {
    const fixture = buildFixture();
    const cancelledTask = { ...fixture.task, status: 'cancelled' as const };
    const continuedTask = {
      ...fixture.task,
      status: 'queued' as const,
      tabId: 9,
      latestRunId: 'run_continued',
    };
    const continuedRun: TaskRun = {
      ...fixture.run,
      id: 'run_continued',
      attempt: 2,
      status: 'queued',
      checkpointId: 'checkpoint_continued',
      endedAt: null,
    };
    fixture.dependencies.tasks.listByConversation.mockResolvedValue([cancelledTask]);
    fixture.dependencies.agent.start.mockResolvedValue({
      task: continuedTask,
      run: continuedRun,
      checkpoint: {
        id: 'checkpoint_continued',
        taskId: continuedTask.id,
        runId: continuedRun.id,
        continuationItems: [
          { type: 'message_ref', messageId: 'message_1' },
          { type: 'message_ref', messageId: 'message_new' },
        ],
        pendingToolCall: null,
        browserToolCallsInAttempt: 0,
        browserTargetTabId: 9,
        createdAt: 2_000,
      },
      events: [],
      toolResults: [],
    });
    const service = new PanelService(fixture.dependencies);

    await service.submit({
      tabId: 9,
      conversationId: fixture.conversation.id,
      text: 'Continue after cancellation',
      attachmentIds: [],
    });

    expect(fixture.dependencies.agent.start).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'continue',
        submission: expect.objectContaining({
          sourceTaskId: cancelledTask.id,
          tabId: 9,
          conversation: fixture.conversation,
          message: expect.objectContaining({ id: 'message_new' }),
        }),
      }),
    );
    expect(fixture.dependencies.agent.start).toHaveBeenCalledOnce();
  });

  it('continues the latest failed logical task for any next user message', async () => {
    const fixture = buildFixture();
    const failedTask = { ...fixture.task, status: 'failed' as const };
    fixture.dependencies.tasks.listByConversation.mockResolvedValue([failedTask]);
    const service = new PanelService(fixture.dependencies);

    await service.submit({
      tabId: 9,
      conversationId: fixture.conversation.id,
      text: '不要用外部 CLI，改用浏览器工具。',
      attachmentIds: [],
    });

    expect(fixture.dependencies.agent.start).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'continue',
        submission: expect.objectContaining({ sourceTaskId: failedTask.id }),
      }),
    );
  });

  it('does not infer a new logical task from wording after a failure', async () => {
    const fixture = buildFixture();
    const failedTask = { ...fixture.task, status: 'failed' as const };
    fixture.dependencies.tasks.listByConversation.mockResolvedValue([failedTask]);
    const service = new PanelService(fixture.dependencies);

    await service.submit({
      tabId: 9,
      conversationId: fixture.conversation.id,
      text: '打开另一个页面查看天气',
      attachmentIds: [],
    });

    expect(fixture.dependencies.agent.start).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'continue',
        submission: expect.objectContaining({ sourceTaskId: failedTask.id }),
      }),
    );
    expect(fixture.dependencies.agent.start).toHaveBeenCalledOnce();
  });

  it('creates a fresh logical task after the cancelled task context was cleared', async () => {
    const fixture = buildFixture();
    const cancelledTask = { ...fixture.task, status: 'cancelled' as const };
    const freshTask = {
      ...fixture.task,
      id: 'task_fresh',
      ordinal: 2,
      status: 'queued' as const,
      tabId: 9,
      latestRunId: 'run_fresh',
    };
    const freshRun: TaskRun = {
      ...fixture.run,
      id: 'run_fresh',
      taskId: freshTask.id,
      status: 'queued',
      checkpointId: 'checkpoint_fresh',
      endedAt: null,
    };
    fixture.dependencies.tasks.listAll.mockResolvedValue([cancelledTask]);
    fixture.dependencies.tasks.listByConversation.mockResolvedValue([cancelledTask]);
    const clearEvents: TaskEvent[] = [
      {
        id: 'event_clear',
        taskId: cancelledTask.id,
        runId: fixture.run.id,
        sequence: 1,
        type: 'context.cleared',
        at: 1_500,
      },
    ];
    fixture.dependencies.tasks.listEvents.mockResolvedValue(clearEvents);
    useArchive(fixture, { task: cancelledTask, events: clearEvents });
    fixture.dependencies.agent.start.mockResolvedValue({
      task: freshTask,
      run: freshRun,
      checkpoint: {
        id: 'checkpoint_fresh',
        taskId: freshTask.id,
        runId: freshRun.id,
        continuationItems: [{ type: 'message_ref', messageId: 'message_new' }],
        pendingToolCall: null,
        browserToolCallsInAttempt: 0,
        browserTargetTabId: 9,
        createdAt: 2_000,
      },
      events: [],
      toolResults: [],
    });
    const service = new PanelService(fixture.dependencies);

    await expect(service.getSnapshot(9, fixture.conversation.id)).resolves.toMatchObject({
      task: { id: cancelledTask.id, contextCleared: true },
    });

    await service.submit({
      tabId: 9,
      conversationId: fixture.conversation.id,
      text: 'Start from a clean task context',
      attachmentIds: [],
    });

    expect(fixture.dependencies.agent.start).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'create',
        submission: expect.objectContaining({
          conversationId: fixture.conversation.id,
          tabId: 9,
          goal: 'Start from a clean task context',
          message: expect.objectContaining({ id: 'message_new' }),
        }),
      }),
    );
  });

  it('falls back to the latest global conversation after another panel deletes the selection', async () => {
    const fixture = buildFixture();
    const service = new PanelService(fixture.dependencies);

    const snapshot = await service.getSnapshot(7, 'conversation_already_deleted');

    expect(snapshot.conversation?.id).toBe(fixture.conversation.id);
    expect(snapshot.messages).toHaveLength(1);
  });

  it('builds a complete sanitized snapshot without credential values or attachment bytes', async () => {
    const fixture = buildFixture();
    const service = new PanelService(fixture.dependencies);

    const snapshot = await service.getSnapshot(7);

    expect(snapshot).toMatchObject({
      tab: {
        id: 7,
        origin: 'https://example.com',
        supported: true,
        hasPermission: true,
      },
      conversation: { id: fixture.conversation.id, taskStatus: 'completed' },
      task: { id: fixture.task.id, sequence: 1 },
      settings: { hasAccessToken: true },
    });
    expect(JSON.stringify(snapshot)).not.toContain('secret-token');
    expect(JSON.stringify(snapshot)).not.toContain('blob');
    expect(snapshot.tab).not.toHaveProperty('debuggerAttached');
  });

  it('keeps summary snapshots to the latest status event without hidden reasoning text', async () => {
    const fixture = buildFixture();
    const events: TaskEvent[] = [
      {
        id: 'event_reasoning',
        taskId: fixture.task.id,
        runId: fixture.run.id,
        sequence: 1,
        type: 'reasoning.summary',
        summary: 'r'.repeat(20_100),
        at: 1_180,
      },
      {
        id: 'event_completed',
        taskId: fixture.task.id,
        runId: fixture.run.id,
        sequence: 2,
        type: 'status.changed',
        taskStatus: 'completed',
        runStatus: 'completed',
        reason: 'done',
        at: 1_190,
        error: null,
      },
    ];
    useArchive(fixture, {
      task: { ...fixture.task, lastEventSequence: 2 },
      events,
    });
    const service = new PanelService(fixture.dependencies);

    const snapshot = await service.getSnapshot(7);

    expect(snapshot.task?.events).toEqual([
      expect.objectContaining({
        type: 'done',
        sequence: 2,
      }),
    ]);
    expect(snapshot.task?.events[0]).not.toHaveProperty('reasoningSummary');
  });

  it('projects supplements under their running task without creating chat bubbles', async () => {
    const fixture = buildFixture();
    const runningTask = { ...fixture.task, status: 'planning' as const };
    fixture.dependencies.tasks.listAll.mockResolvedValue([runningTask]);
    fixture.dependencies.tasks.listByConversation.mockResolvedValue([runningTask]);
    const supplementEvents: TaskEvent[] = [
      {
        id: 'event_supplements',
        taskId: runningTask.id,
        runId: fixture.run.id,
        sequence: 1,
        type: 'supplement.queued',
        messageId: 'supplement_1',
        at: 1_150,
      },
      {
        id: 'event_supplements_applied',
        taskId: runningTask.id,
        runId: fixture.run.id,
        sequence: 2,
        type: 'supplement.applied',
        messageId: 'supplement_1',
        at: 1_151,
      },
    ];
    useArchive(fixture, { task: runningTask, events: supplementEvents });
    fixture.dependencies.conversations.listMessages.mockResolvedValue([
      {
        id: 'message_1',
        kind: 'conversation',
        conversationId: fixture.conversation.id,
        taskId: runningTask.id,
        role: 'user',
        status: 'complete',
        text: 'Research this',
        attachmentIds: [],
        createdAt: 1_010,
        updatedAt: 1_010,
      },
      {
        id: 'supplement_1',
        kind: 'supplement',
        conversationId: fixture.conversation.id,
        taskId: runningTask.id,
        role: 'user',
        status: 'complete',
        text: 'Use official sources',
        attachmentIds: ['attachment_1'],
        createdAt: 1_100,
        updatedAt: 1_100,
      },
    ]);
    const service = new PanelService(fixture.dependencies);

    const snapshot = await service.getSnapshot(7);

    expect(snapshot.messages.map(({ id }) => id)).toEqual(['message_1']);
    const details = await service.getTaskDetails(runningTask.id);
    expect(details.supplements).toEqual([
      {
        id: 'supplement_1',
        runId: 'run_1',
        text: 'Use official sources',
        attachmentIds: ['attachment_1'],
        createdAt: 1_100,
        detailIndex: 1,
        applicationState: 'applied',
      },
    ]);
    expect(details.events[0]?.supplementIds).toEqual(['supplement_1']);
  });

  it('keeps a newly queued supplement pending until an applied event is recorded', async () => {
    const fixture = buildFixture();
    const runningTask = { ...fixture.task, status: 'planning' as const };
    fixture.dependencies.tasks.listAll.mockResolvedValue([runningTask]);
    fixture.dependencies.tasks.listByConversation.mockResolvedValue([runningTask]);
    useArchive(fixture, {
      task: runningTask,
      events: [
        {
          id: 'event_other_supplement',
          taskId: runningTask.id,
          runId: fixture.run.id,
          sequence: 1,
          type: 'supplement.queued',
          messageId: 'supplement_pending',
          at: 1_200,
        },
      ],
    });
    fixture.dependencies.conversations.listMessages.mockResolvedValue([
      {
        id: 'message_1',
        kind: 'conversation',
        conversationId: fixture.conversation.id,
        taskId: runningTask.id,
        role: 'user',
        status: 'complete',
        text: 'Research this',
        attachmentIds: [],
        createdAt: 1_010,
        updatedAt: 1_010,
      },
      {
        id: 'supplement_pending',
        kind: 'supplement',
        conversationId: fixture.conversation.id,
        taskId: runningTask.id,
        role: 'user',
        status: 'complete',
        text: 'Use Go instead.',
        attachmentIds: [],
        createdAt: 1_100,
        updatedAt: 1_100,
      },
    ]);
    const service = new PanelService(fixture.dependencies);

    const snapshot = await service.getSnapshot(7);
    const details = await service.getTaskDetails(runningTask.id);

    expect(snapshot.task?.supplements).toEqual([]);
    expect(snapshot.task?.liveSupplements).toEqual([
      { id: 'supplement_pending', text: 'Use Go instead.', attachmentIds: [] },
    ]);
    expect(details.supplements).toEqual([
      expect.objectContaining({
        id: 'supplement_pending',
        applicationState: 'pending',
      }),
    ]);
  });

  it('projects one continuous detail index across tool results and user supplements', async () => {
    const fixture = buildFixture();
    const first = panelResult(fixture, {
      callId: 'call_1',
      toolName: 'browser_inspect',
      argumentsJson: '{}',
      output: '{"ok":true}',
    });
    const second = panelResult(fixture, {
      callId: 'call_2',
      toolName: 'browser_click',
      argumentsJson: '{"ref":"e2"}',
      output: '{"ok":true}',
    });
    const events: TaskEvent[] = [
      {
        id: 'event_result_1',
        taskId: fixture.task.id,
        runId: fixture.run.id,
        sequence: 1,
        type: 'tool.result',
        callId: first.callId,
        at: 1_100,
      },
      {
        id: 'event_supplement',
        taskId: fixture.task.id,
        runId: fixture.run.id,
        sequence: 2,
        type: 'supplement.queued',
        messageId: 'supplement_1',
        at: 1_200,
      },
      {
        id: 'event_result_2',
        taskId: fixture.task.id,
        runId: fixture.run.id,
        sequence: 3,
        type: 'tool.result',
        callId: second.callId,
        at: 1_300,
      },
    ];
    useArchive(fixture, {
      task: { ...fixture.task, lastEventSequence: 3 },
      events,
      toolResults: [first, second],
    });
    fixture.dependencies.conversations.listMessages.mockResolvedValue([
      {
        id: 'message_1',
        kind: 'conversation',
        conversationId: fixture.conversation.id,
        taskId: fixture.task.id,
        role: 'user',
        status: 'complete',
        text: 'Book a room',
        attachmentIds: [],
        createdAt: 1_010,
        updatedAt: 1_010,
      },
      {
        id: 'supplement_1',
        kind: 'supplement',
        conversationId: fixture.conversation.id,
        taskId: fixture.task.id,
        role: 'user',
        status: 'complete',
        text: 'Prefer a room with natural light.',
        attachmentIds: [],
        createdAt: 1_150,
        updatedAt: 1_150,
      },
    ]);
    const service = new PanelService(fixture.dependencies);

    const details = await service.getTaskDetails(fixture.task.id);

    expect(details.detailItemCount).toBe(3);
    expect(details.toolResults.map(({ callId, detailIndex }) => [callId, detailIndex])).toEqual([
      ['call_1', 1],
      ['call_2', 3],
    ]);
    expect(details.supplements).toEqual([
      expect.objectContaining({ id: 'supplement_1', detailIndex: 2 }),
    ]);
  });

  it('persists a sanitized supplement for the current running task', async () => {
    const fixture = buildFixture();
    const runningTask = { ...fixture.task, status: 'queued' as const };
    fixture.dependencies.tasks.get.mockResolvedValue(runningTask);
    const service = new PanelService(fixture.dependencies);

    await expect(
      service.supplement({
        taskId: runningTask.id,
        text: ' Prioritize official sources. ',
        attachmentIds: [],
      }),
    ).resolves.toEqual({ accepted: true, id: 'supplement_new' });
    expect(fixture.dependencies.agent.supplement).toHaveBeenCalledWith({
      id: 'supplement_new',
      kind: 'supplement',
      conversationId: fixture.conversation.id,
      taskId: runningTask.id,
      role: 'user',
      status: 'complete',
      text: 'Prioritize official sources.',
      attachmentIds: [],
      createdAt: 2_000,
      updatedAt: 2_000,
    });
  });

  it('projects message task IDs and bounded task execution details for answer-level rendering', async () => {
    const fixture = buildFixture();
    const secondTask = {
      ...fixture.task,
      id: 'task_2',
      ordinal: 2,
      goal: 'Run tests',
      latestRunId: 'run_2',
      lastEventSequence: 23,
      createdAt: 1_200,
      updatedAt: 1_300,
    };
    const secondRun: TaskRun = {
      ...fixture.run,
      id: 'run_2',
      taskId: secondTask.id,
      startedAt: 1_200,
      endedAt: 1_300,
    };
    const longArguments = `{"cmd":"${'a'.repeat(20_100)}"}`;
    const longOutput = 'o'.repeat(100_100);
    const toolResults: MaterializedToolResult[] = Array.from({ length: 22 }, (_, index) => ({
      taskId: secondTask.id,
      runId: secondRun.id,
      callId: `call_${index}`,
      toolName: index === 21 ? 'bash' : 'lookup',
      argumentsJson: index === 21 ? longArguments : '{}',
      output: index === 21 ? longOutput : `output_${index}`,
      attachmentIds: index === 21 ? ['attachment_tool'] : [],
      createdAt: 1_200 + index,
    }));
    const secondEvents: TaskEvent[] = [
      ...toolResults.map((result, index): TaskEvent => ({
        id: `event_tool_${index}`,
        taskId: secondTask.id,
        runId: secondRun.id,
        sequence: index + 1,
        type: 'tool.result',
        callId: result.callId,
        at: 1_200 + index,
      })),
      {
        id: `event_${secondTask.id}`,
        taskId: secondTask.id,
        runId: secondRun.id,
        sequence: 23,
        type: 'status.changed',
        taskStatus: 'completed',
        runStatus: 'completed',
        reason: 'done',
        at: 1_300,
        error: null,
      },
    ];
    const secondArchive: PersistedTaskDetailWindow = {
      task: secondTask,
      runs: [secondRun],
      events: secondEvents,
      toolResults,
    };
    fixture.dependencies.conversations.listMessages.mockResolvedValue([
      {
        id: 'message_user_1',
        kind: 'conversation',
        conversationId: fixture.conversation.id,
        taskId: fixture.task.id,
        role: 'user',
        status: 'complete',
        text: 'First task',
        attachmentIds: [],
        createdAt: 1_010,
        updatedAt: 1_010,
      },
      {
        id: 'message_assistant_1',
        kind: 'conversation',
        conversationId: fixture.conversation.id,
        taskId: fixture.task.id,
        role: 'assistant',
        status: 'complete',
        text: 'First answer',
        attachmentIds: [],
        createdAt: 1_100,
        updatedAt: 1_100,
      },
      {
        id: 'message_assistant_2',
        kind: 'conversation',
        conversationId: fixture.conversation.id,
        taskId: secondTask.id,
        role: 'assistant',
        status: 'complete',
        text: 'Tests passed',
        attachmentIds: [],
        createdAt: 1_300,
        updatedAt: 1_300,
      },
    ]);
    fixture.dependencies.tasks.listAll.mockResolvedValue([fixture.task, secondTask]);
    fixture.dependencies.tasks.listByConversation.mockResolvedValue([fixture.task, secondTask]);
    fixture.dependencies.tasks.readTaskTimelines.mockImplementation(async (taskIds) =>
      [fixture.archive, secondArchive]
        .filter(({ task }) => taskIds.includes(task.id))
        .map(({ task, runs, events }) => ({ task, runs, events })),
    );
    fixture.dependencies.tasks.readTaskDetailWindow.mockImplementation(async (taskId) =>
      taskId === secondTask.id
        ? secondArchive
        : taskId === fixture.task.id
          ? fixture.archive
          : undefined,
    );
    const service = new PanelService(fixture.dependencies);

    const snapshot = await service.getSnapshot(7);

    expect(snapshot.messages.map(({ taskId }) => taskId)).toEqual([
      fixture.task.id,
      fixture.task.id,
      secondTask.id,
    ]);
    expect(snapshot.tasks.map(({ id }) => id)).toEqual([fixture.task.id, secondTask.id]);
    const bashTask = snapshot.tasks.find(({ id }) => id === secondTask.id);
    expect(bashTask?.toolResults).toEqual([]);

    const details = await service.getTaskDetails(secondTask.id);

    expect(details.detailLevel).toBe('full');
    expect(details.toolResults).toHaveLength(22);
    expect(details.toolResults[0]?.callId).toBe('call_0');
    expect(details.toolResults.at(-1)).toMatchObject({
      callId: 'call_21',
      toolName: 'bash',
    });
    expect(details.toolResults.at(-1)?.argumentsJson).toHaveLength(20_000);
    expect(details.toolResults.at(-1)?.output).toHaveLength(100_000);
    expect(details.toolResults.at(-1)?.attachmentIds).toEqual(['attachment_tool']);
    expect(fixture.dependencies.tasks.readTaskDetailWindow).toHaveBeenCalledWith(
      secondTask.id,
      100,
    );
  });

  it('defers orphan tool-result validation until task details are requested', async () => {
    const fixture = buildFixture();
    const events: TaskEvent[] = [
      ...Array.from({ length: 441 }, (_, index): TaskEvent => ({
        id: `event_${index + 1}`,
        taskId: fixture.task.id,
        runId: fixture.run.id,
        sequence: index + 1,
        type: 'reasoning.summary',
        summary: 'progress',
        at: 1_000 + index,
      })),
      {
        id: 'event_442',
        taskId: fixture.task.id,
        runId: fixture.run.id,
        sequence: 442,
        type: 'status.changed',
        taskStatus: 'completed',
        runStatus: 'completed',
        reason: 'done',
        at: 1_442,
        error: null,
      },
    ];
    const result = panelResult(fixture, {
      callId: 'call_without_event',
      toolName: 'browser_inspect',
      argumentsJson: '{}',
      output: 'old output',
    });
    useArchive(fixture, {
      task: { ...fixture.task, lastEventSequence: 442 },
      events,
      toolResults: [result],
    });
    const service = new PanelService(fixture.dependencies);

    await expect(service.getSnapshot(7)).resolves.toMatchObject({
      task: { detailItemCount: 0, toolResults: [] },
    });
    await expect(service.getTaskDetails(fixture.task.id)).rejects.toThrow(
      'A permanent tool result is missing its TaskEvent association.',
    );
  });

  it('returns the latest 100 tool results even when audit events surround every call', async () => {
    const fixture = buildFixture();
    const toolResults: MaterializedToolResult[] = Array.from({ length: 120 }, (_, index) => ({
      taskId: fixture.task.id,
      runId: fixture.run.id,
      callId: `call_${index + 1}`,
      toolName: 'browser_inspect',
      argumentsJson: '{}',
      output: `output_${index + 1}`,
      attachmentIds: [],
      createdAt: 1_000 + index * 4 + 3,
    }));
    const events: TaskEvent[] = toolResults.flatMap((result, index): TaskEvent[] => [
      {
        id: `event_${index + 1}_1`,
        taskId: fixture.task.id,
        runId: fixture.run.id,
        sequence: index * 4 + 1,
        type: 'reasoning.summary',
        summary: 'Inspect the page.',
        at: 1_000 + index * 4,
      },
      {
        id: `event_${index + 1}_2`,
        taskId: fixture.task.id,
        runId: fixture.run.id,
        sequence: index * 4 + 2,
        type: 'tool.call',
        callId: result.callId,
        name: result.toolName,
        argumentsJson: result.argumentsJson,
        at: 1_000 + index * 4 + 1,
      },
      {
        id: `event_${index + 1}_3`,
        taskId: fixture.task.id,
        runId: fixture.run.id,
        sequence: index * 4 + 3,
        type: 'tool.dispatched',
        callId: result.callId,
        at: 1_000 + index * 4 + 2,
      },
      {
        id: `event_${index + 1}_4`,
        taskId: fixture.task.id,
        runId: fixture.run.id,
        sequence: index * 4 + 4,
        type: 'tool.result',
        callId: result.callId,
        at: 1_000 + index * 4 + 3,
      },
    ]);
    useArchive(fixture, {
      task: { ...fixture.task, lastEventSequence: 480 },
      events,
      toolResults,
    });
    const service = new PanelService(fixture.dependencies);

    const summary = await service.getSnapshot(7);
    const details = await service.getTaskDetails(fixture.task.id);

    expect(summary.task?.toolResults).toEqual([]);
    expect(summary.task?.detailItemCount).toBe(120);
    expect(details.events).toHaveLength(100);
    expect(details.events[0]?.sequence).toBe(84);
    expect(details.events.every(({ type }) => type === 'tool.result-recorded')).toBe(true);
    expect(details.toolResults).toHaveLength(100);
    expect(details.toolResults[0]?.callId).toBe('call_21');
    expect(details.toolResults.at(-1)?.callId).toBe('call_120');
  });

  it('returns persisted credentials only from the explicit settings query', async () => {
    const fixture = buildFixture();
    fixture.dependencies.credentials.getSandboxToken.mockResolvedValue('secret-sandbox-token');
    const service = new PanelService(fixture.dependencies);

    await expect(service.getSettings()).resolves.toEqual({
      providerId: 'fixture',
      providers: [],
      credentialSource: 'manual',
      authPath: '/fixture/auth.json',
      hasAccessToken: true,
      models: [],
      modelDiscoveryFailed: false,
      model: 'gpt-5.6-terra',
      reasoningEffort: 'medium',
      systemPrompt: '',
      language: 'zh-CN',
      sandboxServer: '',
      accessToken: 'secret-token',
      sandboxToken: 'secret-sandbox-token',
    });
  });

  it('materializes one persisted image for a page-wide preview', async () => {
    const fixture = buildFixture();
    const service = new PanelService(fixture.dependencies);

    await service.openImagePreview(9, 'attachment_1');

    expect(fixture.dependencies.imagePreview.open).toHaveBeenCalledWith(9, {
      src: 'data:image/png;base64,cG5n',
      alt: 'photo.png',
      language: 'zh-CN',
    });
  });

  it('still previews a valid persisted image when deserialized Blob omits blob.type', async () => {
    const fixture = buildFixture();
    fixture.dependencies.attachments.get.mockResolvedValueOnce({
      id: 'attachment_typeless',
      blob: new Blob(['png']),
      mimeType: 'image/png',
      byteSize: 3,
      width: 1,
      height: 1,
      source: 'file',
      fileName: 'clip.png',
      createdAt: 1,
    });
    const service = new PanelService(fixture.dependencies);

    await service.openImagePreview(9, 'attachment_typeless');

    expect(fixture.dependencies.imagePreview.open).toHaveBeenCalledWith(9, {
      src: 'data:image/png;base64,cG5n',
      alt: 'clip.png',
      language: 'zh-CN',
    });
  });

  it('omits language override when app language is set to system', async () => {
    const fixture = buildFixture();
    fixture.dependencies.settings.get.mockResolvedValueOnce({
      model: 'gpt-5.6-terra',
      reasoningEffort: 'medium',
      systemPrompt: '',
      language: 'system',
      sandboxServer: '',
    });
    const service = new PanelService(fixture.dependencies);

    await service.openImagePreview(9, 'attachment_1');

    expect(fixture.dependencies.imagePreview.open).toHaveBeenCalledWith(9, {
      src: 'data:image/png;base64,cG5n',
      alt: 'photo.png',
    });
  });

  it('delegates one complete conversation submission through the Agent boundary', async () => {
    const fixture = buildFixture();
    fixture.dependencies.conversations.get.mockResolvedValueOnce(undefined);
    const order: string[] = [];
    fixture.dependencies.agent.start.mockImplementationOnce(async () => {
      order.push('agent.start');
      return {
        task: fixture.task,
        checkpoint: await fixture.dependencies.tasks.getCheckpoint('checkpoint_1'),
        events: [],
      } as never;
    });
    const service = new PanelService(fixture.dependencies);

    await service.submit({ tabId: 7, text: 'Book a room', attachmentIds: [] });

    expect(order).toEqual(['agent.start']);
    expect(fixture.dependencies.agent.start).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'create',
        submission: expect.objectContaining({
          createConversation: true,
          message: expect.objectContaining({ id: 'message_new' }),
        }),
      }),
    );
  });

  it('rejects a new task when any other global conversation has unfinished work', async () => {
    const fixture = buildFixture();
    fixture.dependencies.agent.start.mockRejectedValueOnce(
      Object.assign(new Error('已有任务运行中'), {
        code: 'TASK_ALREADY_RUNNING',
      }),
    );
    const service = new PanelService(fixture.dependencies);

    await expect(
      service.submit({
        tabId: 7,
        text: 'Start a parallel task',
        attachmentIds: [],
      }),
    ).rejects.toMatchObject({
      code: 'TASK_ALREADY_RUNNING',
      message: '已有任务运行中',
    });
    expect(fixture.dependencies.agent.start).toHaveBeenCalledTimes(1);
  });

  it('saves only supplied secrets and clears terminal history before garbage collection', async () => {
    const fixture = buildFixture();
    const service = new PanelService(fixture.dependencies);

    await service.saveSettings({
      model: 'custom-model-id',
      reasoningEffort: 'high',
      systemPrompt: 'Be concise',
      language: 'en',
      accessToken: 'new-token',
    });
    await service.clearConversation(fixture.conversation.id);

    expect(fixture.dependencies.agent.saveProviderToken).toHaveBeenCalledWith(
      'new-token',
      undefined,
    );
    expect(fixture.dependencies.settings.save).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'custom-model-id' }),
    );
    expect(fixture.dependencies.conversations.clearConversation).toHaveBeenCalledWith(
      fixture.conversation.id,
    );
    expect(fixture.dependencies.attachments.deleteUnreferenced).toHaveBeenCalledWith(
      2_000 - 24 * 60 * 60 * 1_000,
    );
  });

  it('saves optional Sandbox settings and credentials', async () => {
    const fixture = buildFixture();
    fixture.dependencies.settings.get.mockResolvedValue({
      model: 'gpt-5.6-terra',
      reasoningEffort: 'medium',
      systemPrompt: '',
      language: 'zh-CN',
      sandboxServer: 'https://old-sandbox.example.com',
    });
    fixture.dependencies.credentials.getSandboxToken.mockResolvedValue('stored-sandbox-token');
    const service = new PanelService(fixture.dependencies);

    await service.saveSettings({
      reasoningEffort: 'high',
      systemPrompt: 'Be concise',
      language: 'en',
      sandboxServer: 'https://new-sandbox.example.com/root',
      sandboxToken: 'new-sandbox-token',
    });

    expect(fixture.dependencies.settings.save).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt-5.6-terra',
        sandboxServer: 'https://new-sandbox.example.com/root',
      }),
    );
    expect(fixture.dependencies.credentials.setSandboxToken).toHaveBeenCalledWith(
      'new-sandbox-token',
      'https://new-sandbox.example.com/root',
    );
  });

  it('writes provider credentials to explicit providerId slots even when two saves interleave', async () => {
    const fixture = buildFixture();
    let activeProviderId = 'codex';
    const order: string[] = [];
    fixture.dependencies.settings.get.mockImplementation(async () => ({
      providerId: activeProviderId,
      model: 'gpt-5.6-terra',
      reasoningEffort: 'medium',
      systemPrompt: '',
      language: 'zh-CN',
      sandboxServer: '',
    }));
    fixture.dependencies.settings.save.mockImplementation(async (next) => {
      activeProviderId = next.providerId ?? '';
      order.push(`settings:${activeProviderId}`);
    });
    const savedByProvider = new Map<string, string>();
    fixture.dependencies.agent.saveProviderToken.mockImplementation(async (token, targetId) => {
      await Promise.resolve();
      savedByProvider.set(targetId ?? activeProviderId, token);
      order.push(`token:${targetId ?? activeProviderId}`);
    });
    const service = new PanelService(fixture.dependencies);

    await Promise.all([
      service.saveSettings({
        providerId: 'codex',
        model: 'gpt-5.6-terra',
        reasoningEffort: 'medium',
        systemPrompt: '',
        language: 'zh-CN',
        accessToken: 'codex-secret',
      }),
      service.saveSettings({
        providerId: 'gemini',
        model: 'gemini-3.5-flash',
        reasoningEffort: 'medium',
        systemPrompt: '',
        language: 'zh-CN',
        accessToken: 'gemini-secret',
      }),
    ]);

    expect(savedByProvider.get('codex')).toBe('codex-secret');
    expect(savedByProvider.get('gemini')).toBe('gemini-secret');
    expect(order).toEqual(['token:codex', 'settings:codex', 'token:gemini', 'settings:gemini']);
  });

  it('unbinds old Sandbox tokens on server change and prevents concurrent probes from sending stale tokens to a new origin', async () => {
    const { MemoryStorageArea } = await import('../persistence/test-helpers');
    const { ChromeSettingsStore } = await import('../../src/persistence/settings-store');
    const { ChromeCredentialStore } = await import('../../src/persistence/credential-store');
    const { SandboxClient } = await import('../../src/sandbox/sandbox-client');

    const storage = new MemoryStorageArea();
    const settingsStore = new ChromeSettingsStore(storage);
    const credentialStore = new ChromeCredentialStore(storage);
    await settingsStore.save({
      providerId: 'codex',
      model: 'gpt-5.6-terra',
      reasoningEffort: 'medium',
      systemPrompt: '',
      language: 'zh-CN',
      sandboxServer: 'https://old-sandbox.example.com',
      credentialSource: 'manual',
      authPath: '',
    });
    await credentialStore.setSandboxToken('old-secret-token', 'https://old-sandbox.example.com');

    const sentRequests: Array<{ url: string; auth: string | null }> = [];
    const sandboxClient = new SandboxClient(settingsStore, credentialStore, async (input, init) => {
      sentRequests.push({
        url: String(input),
        auth: new Headers(init?.headers).get('Authorization'),
      });
      return new Response(
        JSON.stringify({ code: 0, url: 'http://127.0.0.1:43130/#token=viewer' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const fixture = buildFixture();
    const service = new PanelService({
      ...fixture.dependencies,
      settings: settingsStore,
      credentials: credentialStore,
    });

    // 1. Changing only the Sandbox URL must unbind the old token; a probe must NOT send old-secret-token to new origin.
    const afterUrlOnlyChange = await service.saveSettings({
      reasoningEffort: 'medium',
      systemPrompt: '',
      language: 'zh-CN',
      sandboxServer: 'https://new-sandbox.example.com',
    });
    expect(afterUrlOnlyChange.hasSandboxToken).toBe(false);
    await expect(sandboxClient.getConsoleUrl(new AbortController().signal)).rejects.toMatchObject({
      code: 'AUTH',
    });
    expect(sentRequests).toHaveLength(0);

    // 2. Restore old binding, then race a console probe right between credential update and settings.save.
    await service.saveSettings({
      reasoningEffort: 'medium',
      systemPrompt: '',
      language: 'zh-CN',
      sandboxServer: 'https://old-sandbox.example.com',
      sandboxToken: 'old-secret-token',
    });
    let probeDuringSave: Promise<unknown> | undefined;
    const realSave = settingsStore.save.bind(settingsStore);
    vi.spyOn(settingsStore, 'save').mockImplementationOnce(async (next) => {
      probeDuringSave = sandboxClient.getConsoleUrl(new AbortController().signal).catch((e) => e);
      await probeDuringSave;
      return realSave(next);
    });
    await service.saveSettings({
      reasoningEffort: 'medium',
      systemPrompt: '',
      language: 'zh-CN',
      sandboxServer: 'https://rotated-sandbox.example.com',
      sandboxToken: 'rotated-secret-token',
    });

    // The racing probe must fail closed rather than sending old-secret-token to rotated origin or rotated-secret-token to old origin.
    expect(await probeDuringSave).toMatchObject({ code: 'AUTH' });
    expect(sentRequests).toHaveLength(0);

    // After save completes, the new origin receives only the new token.
    await expect(sandboxClient.getConsoleUrl(new AbortController().signal)).resolves.toBe(
      'http://127.0.0.1:43130/#token=viewer',
    );
    expect(sentRequests).toEqual([
      {
        url: 'https://rotated-sandbox.example.com/console',
        auth: 'Bearer rotated-secret-token',
      },
    ]);
  });

  it('cancels unfinished work before deleting the complete conversation aggregate', async () => {
    const fixture = buildFixture();
    const runningTask = { ...fixture.task, status: 'planning' as const };
    fixture.dependencies.tasks.listByConversation.mockResolvedValue([runningTask]);
    const order: string[] = [];
    fixture.dependencies.agent.cancel.mockImplementation(async () => {
      order.push('cancel');
      return {
        task: { ...runningTask, status: 'cancelled' },
        checkpoint: {
          ...(await fixture.dependencies.tasks.getCheckpoint('checkpoint_1')),
        },
        events: [],
      } as never;
    });
    fixture.dependencies.conversations.clearConversation.mockImplementation(async () => {
      order.push('clear');
      return [];
    });
    const service = new PanelService(fixture.dependencies);

    await service.clearConversation(fixture.conversation.id);

    expect(fixture.dependencies.agent.cancel).toHaveBeenCalledWith(runningTask.id);
    expect(order).toEqual(['cancel', 'clear']);
  });
});
