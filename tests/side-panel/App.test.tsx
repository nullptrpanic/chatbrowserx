import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimePort } from '../../src/platform/chrome/runtime-port';
import type { PanelSnapshot } from '../../src/shared/protocol/panel-types';
import { App } from '../../src/side-panel/App';

/** Builds the minimal complete panel snapshot rendered by the conversation-first shell. */
function buildSnapshot(): PanelSnapshot {
  return {
    stateVersion: 1,
    generatedAt: 1_000,
    tab: {
      id: 7,
      title: 'Example form',
      url: 'https://example.com/form',
      origin: 'https://example.com',
      supported: true,
      hasPermission: true,
    },
    conversation: null,
    conversations: [],
    messages: [],
    tasks: [],
    task: null,
    settings: {
      model: 'gpt-5.6-terra',
      reasoningEffort: 'medium',
      systemPrompt: '',
      language: 'zh-CN',
      hasAccessToken: true,
    },
  };
}

const environment = {
  getActiveTab: vi.fn(async () => buildSnapshot().tab),
};
const attachments = {
  addFiles: vi.fn(async () => []),
  get: vi.fn(async () => undefined),
};

describe('App background connection', () => {
  it('sends a fresh text-only draft after starting a new task with an unsent image', async () => {
    const file = new File(['png'], 'previous.png', { type: 'image/png' });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:previous');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data: message.type === 'panel.getSnapshot' ? buildSnapshot() : {},
    }));
    const user = userEvent.setup();
    render(
      <App
        runtimePort={{ send }}
        environment={environment}
        attachmentClient={{
          ...attachments,
          addFiles: async () => [
            {
              id: 'previous',
              blob: file,
              mimeType: file.type,
              byteSize: file.size,
              width: null,
              height: null,
              source: 'file',
              createdAt: 1,
            },
          ],
        }}
      />,
    );
    await user.upload(await screen.findByLabelText('添加图片'), file);
    expect(await screen.findByRole('img', { name: '待发送图片' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '新建任务' }));
    await user.type(screen.getByRole('textbox'), 'Fresh topic');
    await user.click(screen.getByRole('button', { name: '发送' }));
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'chat.submit',
        payload: { tabId: 7, text: 'Fresh topic', attachmentIds: [] },
      }),
    );
  });

  it('keeps text and images added while a previous send is waiting for a response', async () => {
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
        data: message.type === 'panel.getSnapshot' ? buildSnapshot() : {},
      };
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:next');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const user = userEvent.setup();
    render(
      <App
        runtimePort={{ send }}
        environment={environment}
        attachmentClient={{
          ...attachments,
          addFiles: async (files, source) =>
            files.map((file) => ({
              id: file.name,
              blob: file,
              mimeType: file.type,
              byteSize: file.size,
              width: null,
              height: null,
              source,
              createdAt: 1,
            })),
        }}
      />,
    );
    const input = await screen.findByRole('textbox');
    await user.type(input, 'First message');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await user.clear(input);
    await user.type(input, 'Next draft');
    const file = new File(['png'], 'next.png', { type: 'image/png' });
    fireEvent.paste(input, {
      clipboardData: {
        items: [{ kind: 'file', type: file.type, getAsFile: () => file }],
      },
    });
    expect(await screen.findByRole('img', { name: '待发送图片' })).toBeVisible();
    expect(release).toBeDefined();
    await act(async () => release?.());
    expect(input).toHaveValue('Next draft');
    expect(screen.getByRole('img', { name: '待发送图片' })).toBeVisible();
    expect(screen.getByRole('button', { name: '发送' })).toBeEnabled();
  });

  it('submits with Sandbox authentication configured without requiring a stored manual token', async () => {
    const base = buildSnapshot();
    const current: PanelSnapshot = {
      ...base,
      settings: {
        ...base.settings,
        credentialSource: 'sandbox',
        hasAccessToken: false,
        sandboxServer: 'http://127.0.0.1:43130',
        hasSandboxToken: true,
      },
    };
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data:
        message.type === 'panel.getSnapshot'
          ? current
          : message.type === 'chat.submit'
            ? { task: { conversationId: 'sandbox_auth' } }
            : { connected: true },
    }));
    const user = userEvent.setup();
    render(<App runtimePort={{ send }} environment={environment} attachmentClient={attachments} />);
    await user.type(await screen.findByRole('textbox'), 'Use Sandbox authentication.');
    await user.click(screen.getByRole('button', { name: '发送' }));
    expect(send.mock.calls.some(([message]) => message.type === 'chat.submit')).toBe(true);
  });

  it('requires a manual API Key for providers without Sandbox sync even when Sandbox is configured', async () => {
    const base = buildSnapshot();
    const current: PanelSnapshot = {
      ...base,
      settings: {
        ...base.settings,
        providerId: 'gemini',
        providers: [
          {
            id: 'gemini',
            name: 'Gemini',
            supportsSandboxSync: false,
            credentialKind: 'api_key',
            defaults: { model: 'gemini-3.5-flash', reasoningEffort: 'medium', authPath: '' },
          },
        ],
        credentialSource: 'sandbox',
        hasAccessToken: false,
        sandboxServer: 'http://127.0.0.1:43130',
        hasSandboxToken: true,
      },
    };
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data: message.type === 'panel.getSnapshot' ? current : { connected: true },
    }));
    render(<App runtimePort={{ send }} environment={environment} attachmentClient={attachments} />);
    expect(await screen.findByText('先在设置中填写 API Key，聊天记录不会受影响。')).toBeVisible();
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
  });

  it('selects an assistant answer for reply and submits its stable identifiers', async () => {
    const base = buildSnapshot();
    const task = {
      id: 'task_reply_target',
      latestRunId: null,
      runs: [],
      detailLevel: 'summary' as const,
      status: 'completed' as const,
      goal: 'Original question',
      tabId: 7,
      createdAt: 900,
      updatedAt: 1_000,
      sequence: 0,
      detailItemCount: 0,
      contextCleared: false,
      lastError: null,
      events: [],
      toolResults: [],
      supplements: [],
    };
    const current: PanelSnapshot = {
      ...base,
      conversation: {
        id: 'conversation_reply',
        title: 'Original question',
        tabId: 7,
        createdAt: 900,
        updatedAt: 1_000,
        taskStatus: 'completed',
      },
      messages: [
        {
          id: 'assistant_reply_target',
          taskId: task.id,
          role: 'assistant',
          status: 'complete',
          text: 'Original full answer',
          attachmentIds: [],
          createdAt: 1_000,
          updatedAt: 1_000,
        },
      ],
      tasks: [task],
      task,
    };
    const submitted: unknown[] = [];
    const send = vi.fn<RuntimePort['send']>(async (message) => {
      if (message.type === 'chat.submit') {
        submitted.push(message.payload);
        return {
          version: 1,
          requestId: message.requestId,
          ok: true,
          data: { task: { conversationId: 'conversation_reply' } },
        };
      }
      return {
        version: 1,
        requestId: message.requestId,
        ok: true,
        data: message.type === 'panel.getSnapshot' ? current : { connected: true },
      };
    });
    const user = userEvent.setup();

    render(<App runtimePort={{ send }} environment={environment} attachmentClient={attachments} />);
    await user.click(await screen.findByRole('button', { name: '引用' }));
    expect(screen.getByText('引用 ChatBrowserX')).toBeVisible();
    await user.type(screen.getByRole('textbox'), 'Follow-up question');
    await user.click(screen.getByRole('button', { name: '发送' }));

    expect(submitted).toEqual([
      expect.objectContaining({
        text: 'Follow-up question',
        replyTo: {
          messageId: 'assistant_reply_target',
          taskId: 'task_reply_target',
        },
      }),
    ]);
    expect(screen.queryByText('引用 ChatBrowserX')).not.toBeInTheDocument();
  });

  it('preserves an arbitrary model ID without a fixed history-count setting', async () => {
    const send = vi.fn<RuntimePort['send']>(async (message) => {
      const settings = {
        model: 'gpt-5.6-terra',
        reasoningEffort: 'medium' as const,
        systemPrompt: '',
        language: 'zh-CN' as const,
        hasAccessToken: true,
      };
      return {
        version: 1,
        requestId: message.requestId,
        ok: true,
        data:
          message.type === 'panel.getSnapshot'
            ? { ...buildSnapshot(), settings }
            : message.type === 'settings.get'
              ? { ...settings, accessToken: '' }
              : message.type === 'settings.save'
                ? settings
                : { connected: true },
      };
    });
    const user = userEvent.setup();

    render(<App runtimePort={{ send }} environment={environment} attachmentClient={attachments} />);
    await user.click(await screen.findByRole('button', { name: '设置' }));
    expect(screen.queryByRole('spinbutton', { name: '历史消息条数' })).not.toBeInTheDocument();
    const model = screen.getByRole('textbox', { name: '模型' });
    await user.clear(model);
    await user.type(model, 'custom-model-id');
    await user.click(screen.getByRole('button', { name: '保存设置' }));

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'settings.save',
        payload: expect.objectContaining({ model: 'custom-model-id' }),
      }),
    );
  });

  it('edits Sandbox Server and Token on a separate settings tab', async () => {
    const send = vi.fn<RuntimePort['send']>(async (message) => {
      const settings = {
        ...buildSnapshot().settings,
        sandboxServer: 'https://sandbox.example.com/root',
        hasSandboxToken: true,
      };
      return {
        version: 1,
        requestId: message.requestId,
        ok: true,
        data:
          message.type === 'panel.getSnapshot'
            ? { ...buildSnapshot(), settings }
            : message.type === 'settings.get'
              ? {
                  model: settings.model,
                  reasoningEffort: settings.reasoningEffort,
                  systemPrompt: settings.systemPrompt,
                  language: settings.language,
                  sandboxServer: settings.sandboxServer,
                  accessToken: '',
                  sandboxToken: 'stored-sandbox-token',
                }
              : message.type === 'settings.save'
                ? settings
                : { connected: true },
      };
    });
    const user = userEvent.setup();

    render(<App runtimePort={{ send }} environment={environment} attachmentClient={attachments} />);
    await user.click(await screen.findByRole('button', { name: '设置' }));
    await user.click(await screen.findByRole('tab', { name: '沙箱' }));
    const server = await screen.findByLabelText('Sandbox Server');
    const token = await screen.findByDisplayValue('stored-sandbox-token');
    expect(server).toHaveValue('https://sandbox.example.com/root');
    expect(token).toHaveValue('stored-sandbox-token');
    expect(token).toHaveAttribute('type', 'password');
    await user.clear(server);
    await user.type(server, 'http://localhost:8787');
    await user.clear(token);
    await user.type(token, 'new-sandbox-token');
    await user.click(screen.getByRole('button', { name: '保存设置' }));

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'settings.save',
        payload: expect.objectContaining({
          sandboxServer: 'http://localhost:8787',
          sandboxToken: 'new-sandbox-token',
        }),
      }),
    );
  });

  it('loads persisted credentials into masked settings fields and reveals them on request', async () => {
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data:
        message.type === 'panel.getSnapshot'
          ? buildSnapshot()
          : message.type === 'settings.get'
            ? {
                model: 'gpt-5.6-terra',
                reasoningEffort: 'medium',
                systemPrompt: '',
                language: 'zh-CN',
                accessToken: 'saved-token',
              }
            : { connected: true },
    }));
    const user = userEvent.setup();

    render(<App runtimePort={{ send }} environment={environment} attachmentClient={attachments} />);
    await user.click(await screen.findByRole('button', { name: '设置' }));

    const tokenInput = await screen.findByDisplayValue('saved-token');
    expect(tokenInput).toHaveAttribute('type', 'password');

    const showTokenButton = screen.getAllByRole('button', {
      name: '显示密钥',
    })[0];
    if (showTokenButton === undefined) throw new Error('Token reveal button is missing.');
    await user.click(showTokenButton);
    expect(tokenInput).toHaveAttribute('type', 'text');
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'settings.get', payload: {} }),
    );
  });

  it('keeps newly saved credentials visible in the settings fields', async () => {
    let saved = false;
    const send = vi.fn<RuntimePort['send']>(async (message) => {
      let data: unknown = { connected: true };
      if (message.type === 'panel.getSnapshot') {
        const current = buildSnapshot();
        data = {
          ...current,
          settings: {
            ...current.settings,
            hasAccessToken: saved,
          },
        };
      } else if (message.type === 'settings.get') {
        data = {
          model: 'gpt-5.6-terra',
          reasoningEffort: 'medium',
          systemPrompt: '',
          language: 'zh-CN',
          accessToken: '',
        };
      } else if (message.type === 'settings.save') {
        saved = true;
        data = {
          ...buildSnapshot().settings,
          hasAccessToken: true,
        };
      }
      return { version: 1, requestId: message.requestId, ok: true, data };
    });
    const user = userEvent.setup();

    render(<App runtimePort={{ send }} environment={environment} attachmentClient={attachments} />);
    await user.click(await screen.findByRole('button', { name: '设置' }));
    const tokenInput = screen.getByLabelText(/Access Token/);
    await user.type(tokenInput, 'new-token');

    await user.click(screen.getByRole('button', { name: '保存设置' }));

    expect(await screen.findByText('设置已保存')).toBeVisible();
    expect(tokenInput).toHaveValue('new-token');
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'settings.save',
        payload: expect.objectContaining({
          accessToken: 'new-token',
        }),
      }),
    );
  });

  it('omits a manual access token that the user clears so the stored value is preserved', async () => {
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data:
        message.type === 'panel.getSnapshot'
          ? buildSnapshot()
          : message.type === 'settings.get'
            ? {
                model: 'gpt-5.6-terra',
                reasoningEffort: 'medium',
                systemPrompt: '',
                language: 'zh-CN',
                accessToken: 'saved-token',
              }
            : message.type === 'settings.save'
              ? buildSnapshot().settings
              : { connected: true },
    }));
    const user = userEvent.setup();

    render(<App runtimePort={{ send }} environment={environment} attachmentClient={attachments} />);
    await user.click(await screen.findByRole('button', { name: '设置' }));
    const tokenInput = await screen.findByLabelText(/Access Token/);
    await user.clear(tokenInput);
    await user.click(screen.getByRole('button', { name: '保存设置' }));

    const saveMessage = send.mock.calls
      .map(([message]) => message)
      .find((message) => message.type === 'settings.save');
    expect(saveMessage?.payload).not.toHaveProperty('accessToken');
  });

  it('reports a credential load failure separately from save failures', async () => {
    const send = vi.fn<RuntimePort['send']>(async (message) =>
      message.type === 'settings.get'
        ? {
            version: 1,
            requestId: message.requestId,
            ok: false,
            error: {
              code: 'COMMAND_FAILED',
              message: 'Settings could not be loaded.',
            },
          }
        : {
            version: 1,
            requestId: message.requestId,
            ok: true,
            data: message.type === 'panel.getSnapshot' ? buildSnapshot() : { connected: true },
          },
    );
    const user = userEvent.setup();

    render(<App runtimePort={{ send }} environment={environment} attachmentClient={attachments} />);
    await user.click(await screen.findByRole('button', { name: '设置' }));

    expect(await screen.findByText('密钥读取失败，请重新打开设置重试。')).toBeVisible();
    expect(screen.queryByText('设置保存失败，请检查输入。')).not.toBeInTheDocument();
  });

  it('preserves unsent draft text when switching to settings and returning', async () => {
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data:
        message.type === 'panel.getSnapshot'
          ? buildSnapshot()
          : message.type === 'settings.get'
            ? {
                model: 'gpt-5.6-terra',
                reasoningEffort: 'medium',
                systemPrompt: '',
                language: 'zh-CN',
                accessToken: 'saved-token',
              }
            : { connected: true },
    }));
    const user = userEvent.setup();

    render(<App runtimePort={{ send }} environment={environment} attachmentClient={attachments} />);
    const input = await screen.findByRole('textbox');
    await user.type(input, 'keep this unsent prompt');
    await user.click(screen.getByRole('button', { name: '设置' }));
    expect(await screen.findByDisplayValue('saved-token')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '返回对话' }));

    expect(await screen.findByRole('textbox')).toHaveValue('keep this unsent prompt');
  });

  it('renders the connected page context and conversation-first empty state', async () => {
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data: message.type === 'panel.getSnapshot' ? buildSnapshot() : { connected: true },
    }));

    render(<App runtimePort={{ send }} environment={environment} attachmentClient={attachments} />);

    expect(await screen.findByText('今天想聊什么？')).toBeVisible();
    expect(screen.getByText('Example form')).toBeVisible();
    expect(screen.queryByText('ChatBrowserX')).not.toBeInTheDocument();
    expect(screen.getByLabelText('ChatBrowserX')).toBeVisible();
    expect(screen.getByLabelText('已连接')).toBeVisible();
    expect(screen.queryByRole('button', { name: '清空当前对话' })).not.toBeInTheDocument();
    expect(screen.queryByTitle('Debugger 按需连接')).not.toBeInTheDocument();
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ version: 1, type: 'system.ping', payload: {} }),
    );
  });

  it('shows the connected Sandbox console action before trash only in the conversation view', async () => {
    const current = buildSnapshot();
    const snapshot: PanelSnapshot = {
      ...current,
      settings: {
        ...current.settings,
        sandboxServer: 'http://127.0.0.1:8787',
        hasSandboxToken: true,
      },
      conversation: {
        id: 'conversation_1',
        title: 'Existing conversation',
        tabId: 7,
        createdAt: 900,
        updatedAt: 1_000,
        taskStatus: null,
      },
    };
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data:
        message.type === 'panel.getSnapshot'
          ? snapshot
          : message.type === 'sandbox.getConsole'
            ? { url: 'http://127.0.0.1:43130/#token=viewer-token' }
            : { connected: true },
    }));
    const openSandboxConsole = vi.fn(async () => undefined);
    const user = userEvent.setup();

    render(
      <App
        runtimePort={{ send }}
        environment={{ ...environment, openSandboxConsole }}
        attachmentClient={attachments}
      />,
    );

    const consoleButton = await screen.findByRole('button', {
      name: '沙箱控制台',
    });
    expect(consoleButton).toBeEnabled();
    const clearButton = screen.getByRole('button', { name: '清空当前对话' });
    expect(consoleButton).toHaveClass('sandbox-console-button');
    expect(
      consoleButton.compareDocumentPosition(clearButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);

    await user.click(consoleButton);
    expect(openSandboxConsole).toHaveBeenCalledWith('http://127.0.0.1:43130/#token=viewer-token');

    await user.click(screen.getByRole('button', { name: '设置' }));
    expect(screen.queryByRole('button', { name: '沙箱控制台' })).not.toBeInTheDocument();
  });

  it('shows a disabled red Sandbox action with an x after a configured console probe fails', async () => {
    const current = buildSnapshot();
    const snapshot: PanelSnapshot = {
      ...current,
      settings: {
        ...current.settings,
        sandboxServer: 'http://127.0.0.1:8787',
        hasSandboxToken: true,
      },
    };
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
            data: message.type === 'panel.getSnapshot' ? snapshot : { connected: true },
          },
    );

    render(<App runtimePort={{ send }} environment={environment} attachmentClient={attachments} />);

    const consoleButton = await screen.findByRole('button', {
      name: '沙箱控制台',
    });
    expect(consoleButton).toBeDisabled();
    expect(consoleButton).toHaveClass('is-unavailable');
    expect(consoleButton.querySelectorAll('svg')).toHaveLength(2);
  });

  it('submits directly without requesting current-site access', async () => {
    const events: string[] = [];
    const snapshot = buildSnapshot();
    const guardedEnvironment = {
      getActiveTab: vi.fn(async () => buildSnapshot().tab),
      requestOriginPermission: vi.fn(async () => {
        events.push('permission.granted');
        return true;
      }),
    };
    const send = vi.fn<RuntimePort['send']>(async (message) => {
      events.push(message.type);
      return {
        version: 1,
        requestId: message.requestId,
        ok: true,
        data:
          message.type === 'panel.getSnapshot'
            ? { ...snapshot, tab: { ...snapshot.tab, hasPermission: false } }
            : { connected: true },
      };
    });
    const user = userEvent.setup();

    render(
      <App
        runtimePort={{ send }}
        environment={guardedEnvironment}
        attachmentClient={attachments}
      />,
    );
    await user.type(await screen.findByRole('textbox'), 'Summarize this page');
    await user.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'chat.submit' })),
    );
    expect(guardedEnvironment.requestOriginPermission).not.toHaveBeenCalled();
    expect(events).not.toContain('permission.granted');
  });

  it('routes the running composer to a supplement while keeping Stop separate', async () => {
    const base = buildSnapshot();
    const task = {
      id: 'task_running',
      latestRunId: null,
      runs: [],
      detailLevel: 'full' as const,
      status: 'planning' as const,
      goal: 'Inspect the current layout',
      tabId: 7,
      createdAt: 900,
      updatedAt: 1_000,
      sequence: 1,
      detailItemCount: 0,
      contextCleared: false,
      lastError: null,
      events: [{ sequence: 1, type: 'planning.started', reason: 'started', at: 1_000 }],
      toolResults: [],
      supplements: [],
    };
    const runningSnapshot: PanelSnapshot = {
      ...base,
      conversation: {
        id: 'conversation_running',
        title: task.goal,
        tabId: 7,
        createdAt: 900,
        updatedAt: 1_000,
        taskStatus: task.status,
      },
      tasks: [task],
      task,
    };
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data:
        message.type === 'panel.getSnapshot'
          ? runningSnapshot
          : message.type === 'chat.supplement'
            ? { accepted: true, id: 'supplement_1' }
            : {},
    }));
    const user = userEvent.setup();

    render(<App runtimePort={{ send }} environment={environment} attachmentClient={attachments} />);
    await user.type(await screen.findByRole('textbox'), 'Also check the compact header');
    await user.click(screen.getByRole('button', { name: '补充' }));

    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'chat.supplement',
          payload: {
            taskId: task.id,
            text: 'Also check the compact header',
            attachmentIds: [],
          },
        }),
      ),
    );
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'chat.submit' }));
    expect(screen.getByRole('button', { name: '停止' })).toBeVisible();
    expect(screen.getByRole('textbox')).toHaveValue('');
  });

  it('shows an unavailable recovery action when the background cannot answer', async () => {
    const send = vi.fn<RuntimePort['send']>(async () => {
      throw new Error('Service worker stopped');
    });

    render(<App runtimePort={{ send }} environment={environment} attachmentClient={attachments} />);

    expect(await screen.findByText('Background unavailable')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeVisible();
  });

  it('keeps the composer locked while the conversation has an unfinished paused task', async () => {
    const snapshot: PanelSnapshot = {
      ...buildSnapshot(),
      conversation: {
        id: 'conversation_1',
        title: 'Existing task',
        tabId: 7,
        createdAt: 900,
        updatedAt: 1_000,
        taskStatus: 'paused',
      },
      task: {
        id: 'task_1',
        latestRunId: null,
        runs: [],
        detailLevel: 'full',
        status: 'paused',
        goal: 'Existing task',
        tabId: 7,
        createdAt: 900,
        updatedAt: 1_000,
        sequence: 1,
        detailItemCount: 0,
        contextCleared: false,
        lastError: null,
        events: [{ sequence: 1, type: 'task.paused', reason: 'user_pause', at: 1_000 }],
        toolResults: [],
        supplements: [],
      },
    };
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data: message.type === 'panel.getSnapshot' ? snapshot : { connected: true },
    }));
    const user = userEvent.setup();

    render(<App runtimePort={{ send }} environment={environment} attachmentClient={attachments} />);
    const textbox = await screen.findByRole('textbox');
    await user.type(textbox, 'Start another task');

    expect(textbox).toBeDisabled();
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
    expect(screen.getAllByText('任务已暂停').length).toBeGreaterThan(0);
    expect(screen.queryByText(/浏览器动作/)).not.toBeInTheDocument();
    expect(screen.queryByText(/1\/50/)).not.toBeInTheDocument();
    expect(screen.queryByText('user_pause')).not.toBeInTheDocument();
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'chat.submit' }));
  });

  it('locks a different conversation composer when a globally shared task is unfinished', async () => {
    const snapshot: PanelSnapshot = {
      ...buildSnapshot(),
      conversations: [
        {
          id: 'conversation_running_elsewhere',
          title: 'Running elsewhere',
          tabId: 9,
          createdAt: 900,
          updatedAt: 1_000,
          taskStatus: 'planning',
        },
      ],
    };
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data: message.type === 'panel.getSnapshot' ? snapshot : { connected: true },
    }));

    render(<App runtimePort={{ send }} environment={environment} attachmentClient={attachments} />);

    expect(await screen.findByRole('textbox')).toBeDisabled();
    expect(screen.getByRole('button', { name: /图片/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^截图/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
  });

  it('shows Retry for a failed task and sends the dedicated retry command', async () => {
    const base = buildSnapshot();
    const failedSnapshot: PanelSnapshot = {
      ...base,
      conversation: {
        id: 'conversation_1',
        title: 'Failed task',
        tabId: 7,
        createdAt: 900,
        updatedAt: 1_000,
        taskStatus: 'failed',
      },
      task: {
        id: 'task_1',
        latestRunId: null,
        runs: [],
        detailLevel: 'full',
        status: 'failed',
        goal: 'Failed task',
        tabId: 7,
        createdAt: 900,
        updatedAt: 1_000,
        sequence: 1,
        detailItemCount: 0,
        contextCleared: false,
        lastError: {
          code: 'TransientProviderError',
          retryable: true,
          userMessage: 'Temporary failure.',
        },
        events: [
          {
            sequence: 1,
            type: 'task.failed',
            reason: 'provider_failure',
            at: 1_000,
          },
        ],
        toolResults: [],
        supplements: [],
      },
    };
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data: message.type === 'panel.getSnapshot' ? failedSnapshot : {},
    }));
    const user = userEvent.setup();

    render(<App runtimePort={{ send }} environment={environment} attachmentClient={attachments} />);
    await user.click(await screen.findByRole('button', { name: '重试' }));

    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'task.retry' }));
    expect(screen.queryByRole('button', { name: '继续' })).not.toBeInTheDocument();
  });

  it('clears the current conversation from the top bar only after confirmation', async () => {
    const activeSnapshot: PanelSnapshot = {
      ...buildSnapshot(),
      conversation: {
        id: 'conversation_1',
        title: 'Current conversation',
        tabId: 7,
        createdAt: 900,
        updatedAt: 1_000,
        taskStatus: null,
      },
    };
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data: message.type === 'panel.getSnapshot' ? activeSnapshot : {},
    }));
    const user = userEvent.setup();

    render(<App runtimePort={{ send }} environment={environment} attachmentClient={attachments} />);
    await user.click(await screen.findByRole('button', { name: '清空当前对话' }));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'conversation.clear' }));
    await user.click(screen.getByRole('button', { name: '确认清空' }));

    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'conversation.clear',
          payload: { conversationId: 'conversation_1' },
        }),
      ),
    );
  });

  it('places the back button on the left subview header when entering history or settings', async () => {
    const send = vi.fn<RuntimePort['send']>(async (message) => ({
      version: 1,
      requestId: message.requestId,
      ok: true,
      data: message.type === 'panel.getSnapshot' ? buildSnapshot() : {},
    }));
    const user = userEvent.setup();

    render(<App runtimePort={{ send }} environment={environment} attachmentClient={attachments} />);
    await user.click(await screen.findByRole('button', { name: '历史记录' }));

    const backButton = screen.getByRole('button', { name: '返回对话' });
    const statusDot = screen.getByRole('status', { name: '已连接' });
    expect(backButton.closest('.top-bar-subview')).not.toBeNull();
    expect(
      backButton.compareDocumentPosition(statusDot) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    await user.click(backButton);
    expect(screen.getByRole('button', { name: '历史记录' })).toBeVisible();
  });
});
