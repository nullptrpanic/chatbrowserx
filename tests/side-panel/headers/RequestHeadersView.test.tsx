import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  summarizeRequestHeaders,
  type RequestHeadersState,
} from '../../../src/headers/header-types';
import type { RuntimePort } from '../../../src/platform/chrome/runtime-port';
import type { PanelSnapshot } from '../../../src/shared/protocol/panel-types';
import { App } from '../../../src/side-panel/App';

function createInitialHeadersState(): RequestHeadersState {
  return {
    paused: false,
    profiles: [
      {
        id: 'profile_1',
        name: 'Profile 1',
        enabled: true,
        headers: [
          { id: 'h1', enabled: true, operation: 'set', name: 'X-Env', value: 'staging' },
          {
            id: 'h2',
            enabled: true,
            operation: 'set',
            name: 'Authorization',
            value: 'Token test-secret-123',
          },
        ],
        filters: [
          {
            id: 'f1',
            enabled: true,
            mode: 'include',
            pattern: '*://*.staging.example.com/*',
          },
        ],
      },
      {
        id: 'profile_2',
        name: 'Prod Guard',
        enabled: false,
        headers: [{ id: 'h3', enabled: true, operation: 'set', name: 'X-Env', value: 'override' }],
        filters: [],
      },
    ],
  };
}

function createHarness(initialState: RequestHeadersState = createInitialHeadersState()) {
  let headersState: RequestHeadersState = initialState;
  let stateVersion = 1;
  let onMessageListener: ((message: unknown) => void) | null = null;
  let failNextSave = false;

  const buildSnapshot = (): PanelSnapshot => ({
    stateVersion,
    generatedAt: 1_000,
    tab: {
      id: 7,
      title: 'Orders API',
      url: 'https://api.staging.example.com/v1/orders',
      origin: 'https://api.staging.example.com',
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
    headers: summarizeRequestHeaders(headersState),
  });

  const savedStates: RequestHeadersState[] = [];
  const send = vi.fn<RuntimePort['send']>(async (message) => {
    if (message.type === 'panel.getSnapshot') {
      return {
        version: 1,
        requestId: message.requestId,
        ok: true,
        data: buildSnapshot(),
      };
    }
    if (message.type === 'headers.get') {
      return {
        version: 1,
        requestId: message.requestId,
        ok: true,
        data: headersState,
      };
    }
    if (message.type === 'headers.save') {
      if (failNextSave) {
        failNextSave = false;
        return {
          version: 1,
          requestId: message.requestId,
          ok: false,
          error: { code: 'HEADERS_INVALID', message: 'Invalid header rule.' },
        };
      }
      headersState = message.payload as RequestHeadersState;
      savedStates.push(headersState);
      stateVersion += 1;
      return {
        version: 1,
        requestId: message.requestId,
        ok: true,
        data: headersState,
      };
    }
    return {
      version: 1,
      requestId: message.requestId,
      ok: true,
      data: {},
    };
  });

  const runtimePort: RuntimePort = {
    send,
    subscribe(listener) {
      onMessageListener = listener;
      return () => {
        if (onMessageListener === listener) onMessageListener = null;
      };
    },
  };

  const environment = {
    getActiveTab: vi.fn(async () => buildSnapshot().tab),
  };
  const attachments = {
    addFiles: vi.fn(async () => []),
    get: vi.fn(async () => undefined),
  };

  return {
    runtimePort,
    environment,
    attachments,
    send,
    savedStates,
    getState: () => headersState,
    setFailNextSave: (value: boolean) => {
      failNextSave = value;
    },
    pushRemoteHeadersUpdate: (next: RequestHeadersState) => {
      headersState = next;
      stateVersion += 1;
      onMessageListener?.({
        version: 1,
        type: 'panel.stateChanged',
        stateVersion,
      });
    },
  };
}

describe('RequestHeadersView & TopBar integration', () => {
  it('shows active header count in TopBar, opens headers subview, masks sensitive values, and previews redacted matches', async () => {
    const harness = createHarness();
    const user = userEvent.setup();

    render(
      <App
        runtimePort={harness.runtimePort}
        environment={harness.environment}
        attachmentClient={harness.attachments}
      />,
    );

    const entryButton = await screen.findByRole('button', { name: '请求头改包' });
    expect(entryButton.textContent).toContain('2');

    await user.click(entryButton);

    // Top horizontal profile tabs rendered.
    const profile1Tab = await screen.findByRole('tab', { name: /Profile 1/ });
    const profile2Tab = screen.getByRole('tab', { name: /Prod Guard/ });
    expect(profile1Tab).toHaveAttribute('aria-selected', 'true');
    expect(profile2Tab).toHaveAttribute('aria-selected', 'false');

    // Authorization value is masked by default and can be toggled.
    const valueInputs = screen.getAllByLabelText('Value');
    expect(valueInputs[0]).toHaveAttribute('type', 'text');
    expect(valueInputs[1]).toHaveAttribute('type', 'password');

    await user.click(screen.getByRole('button', { name: '显示值' }));
    expect(valueInputs[1]).toHaveAttribute('type', 'text');
    await user.click(screen.getByRole('button', { name: '隐藏值' }));
    expect(valueInputs[1]).toHaveAttribute('type', 'password');

    // Bottom live test preview prefilled from active tab and redacts sensitive header.
    expect(screen.getByLabelText('URL 命中即时测试')).toHaveValue(
      'https://api.staging.example.com/v1/orders',
    );
    expect(screen.getByText('命中 2 条 Header')).toBeVisible();
    expect(screen.getByText(/X-Env: staging \| Authorization: \[REDACTED\]/)).toBeVisible();

    // Switching a header row via shared SelectMenu to "删除" hides its Value input and previews `-HeaderName`.
    const opTriggers = screen.getAllByRole('combobox', { name: '请求头操作' });
    const firstTrigger = opTriggers[0];
    expect(opTriggers).toHaveLength(2);
    if (firstTrigger === undefined) throw new Error('Expected header operation dropdown trigger');
    await user.click(firstTrigger);
    await user.click(screen.getByRole('option', { name: '删除' }));
    await waitFor(() => {
      expect(screen.getAllByLabelText('Value')).toHaveLength(1);
    });
    expect(screen.getByText(/-X-Env \| Authorization: \[REDACTED\]/)).toBeVisible();

    // Shared SelectMenu works for URL filter mode (包含 / 排除) as well.
    const filterModeTrigger = screen.getByRole('combobox', { name: 'URL Filters' });
    expect(filterModeTrigger).toHaveTextContent('包含');
    await user.click(filterModeTrigger);
    await user.click(screen.getByRole('option', { name: '排除' }));
    expect(filterModeTrigger).toHaveTextContent('排除');
  });

  it('supports profile disable/enable, concurrent multi-profile override, inline rename, duplicate, and 2-step delete', async () => {
    const harness = createHarness();
    const user = userEvent.setup();

    render(
      <App
        runtimePort={harness.runtimePort}
        environment={harness.environment}
        attachmentClient={harness.attachments}
      />,
    );

    await user.click(await screen.findByRole('button', { name: '请求头改包' }));
    await screen.findByRole('tab', { name: /Prod Guard/ });

    // Switch to Profile 2 (disabled) and enable it so it runs concurrently and overrides X-Env.
    await user.click(screen.getByRole('tab', { name: /Prod Guard/ }));
    const profileSwitch = screen.getByRole('switch', { name: '启用或禁用当前 Profile' });
    expect(profileSwitch).toHaveAttribute('aria-checked', 'false');
    await user.click(profileSwitch);

    await waitFor(() => {
      expect(screen.getByText(/X-Env: override/)).toBeVisible();
    });
    // Shows all-sites warning because Profile 2 has 0 URL filters.
    expect(screen.getByText(/未设置 URL 过滤/)).toBeVisible();

    // Add current site filter via + 当前站点.
    await user.click(screen.getByRole('button', { name: '+ 当前站点' }));
    await waitFor(() => {
      expect(screen.getByDisplayValue('*://api.staging.example.com/*')).toBeVisible();
    });
    expect(screen.queryByText(/未设置 URL 过滤/)).not.toBeInTheDocument();

    // Inline rename Profile 2.
    await user.click(screen.getByRole('button', { name: 'Prod Guard' }));
    const renameInput = screen.getByLabelText('点击重命名 Profile');
    await user.clear(renameInput);
    await user.type(renameInput, 'Canary{Enter}');
    expect(await screen.findByRole('tab', { name: /Canary/ })).toBeVisible();

    // Duplicate Profile.
    await user.click(screen.getByRole('button', { name: '复制 Profile' }));
    expect(await screen.findByRole('tab', { name: /Canary Copy/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    // 2-step delete: cancel first, then confirm delete.
    await user.click(screen.getByRole('button', { name: '删除 Profile' }));
    expect(screen.getByRole('button', { name: '确认删除' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('button', { name: '确认删除' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '删除 Profile' }));
    await user.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => {
      expect(screen.queryByRole('tab', { name: /Canary Copy/ })).not.toBeInTheDocument();
    });

    // Reorder Canary left (ahead of Profile 1) so Profile 1 now overrides Canary on X-Env.
    await user.click(screen.getByRole('tab', { name: /Canary/ }));
    await user.click(screen.getByRole('button', { name: '左移（降低优先级）' }));
    await waitFor(() => {
      expect(screen.getByText(/X-Env: staging/)).toBeVisible();
    });

    // 2-step clear rules: cancel keeps rules, confirm clears all headers and filters.
    await user.click(screen.getByRole('button', { name: '清空规则' }));
    expect(screen.getByRole('button', { name: '确认清空' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('button', { name: '确认清空' })).not.toBeInTheDocument();
    expect(screen.getByDisplayValue('X-Env')).toBeVisible();

    await user.click(screen.getByRole('button', { name: '清空规则' }));
    await user.click(screen.getByRole('button', { name: '确认清空' }));
    await waitFor(() => {
      expect(screen.queryByDisplayValue('X-Env')).not.toBeInTheDocument();
    });
    expect(screen.getByText(/已同步/)).toBeVisible();
  });

  it('pauses globally from TopBar, reflects paused badge in conversation view, and live-syncs AI updates', async () => {
    const harness = createHarness();
    const user = userEvent.setup();

    render(
      <App
        runtimePort={harness.runtimePort}
        environment={harness.environment}
        attachmentClient={harness.attachments}
      />,
    );

    await user.click(await screen.findByRole('button', { name: '请求头改包' }));
    const pauseButton = await screen.findByRole('button', { name: '暂停所有改包规则' });
    await user.click(pauseButton);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '恢复改包规则' })).toBeVisible();
    });
    expect(screen.getByText('已暂停，当前不会修改任何请求头')).toBeVisible();

    // Return to conversation view and verify amber pause badge on TopBar entry.
    await user.click(screen.getByRole('button', { name: '返回对话' }));
    const entryButton = await screen.findByRole('button', { name: '请求头改包' });
    expect(entryButton.textContent).toContain('Ⅱ');

    // Re-open headers subview and push a remote AI tool mutation via panel.stateChanged.
    await user.click(entryButton);
    await screen.findByRole('tab', { name: /Profile 1/ });

    harness.pushRemoteHeadersUpdate({
      paused: false,
      profiles: [
        ...harness.getState().profiles,
        {
          id: 'profile_ai',
          name: 'AI Canary',
          enabled: true,
          headers: [{ id: 'h_ai', enabled: true, operation: 'set', name: 'X-Gray', value: '1' }],
          filters: [{ id: 'f_ai', enabled: true, mode: 'include', pattern: '*://*.example.com/*' }],
        },
      ],
    });

    expect(await screen.findByRole('tab', { name: /AI Canary/ })).toBeVisible();
  });

  it('surfaces inline save error without losing edits when backend rejects save', async () => {
    const harness = createHarness();
    const user = userEvent.setup();

    render(
      <App
        runtimePort={harness.runtimePort}
        environment={harness.environment}
        attachmentClient={harness.attachments}
      />,
    );

    await user.click(await screen.findByRole('button', { name: '请求头改包' }));
    await screen.findByRole('tab', { name: /Profile 1/ });

    harness.setFailNextSave(true);
    await user.click(screen.getByRole('button', { name: '新建 Profile' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      '保存失败：请检查 Header 名称或 URL Pattern 格式。',
    );
    // Draft profile remains visible so the user can correct or retry.
    expect(screen.getByRole('tab', { name: /Profile 2/ })).toBeVisible();
  });

  it('hides the TopBar pause badge when globally paused with zero active headers', async () => {
    const harness = createHarness({
      paused: true,
      profiles: [
        {
          id: 'p_empty',
          name: 'Profile 1',
          enabled: true,
          headers: [],
          filters: [],
        },
      ],
    });

    render(
      <App
        runtimePort={harness.runtimePort}
        environment={harness.environment}
        attachmentClient={harness.attachments}
      />,
    );

    const entryButton = await screen.findByRole('button', { name: '请求头改包' });
    expect(entryButton.textContent).not.toContain('Ⅱ');
  });
});
