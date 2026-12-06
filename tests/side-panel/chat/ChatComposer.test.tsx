import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { AttachmentRecord } from '../../../src/attachments/attachment-types';
import { createTranslator } from '../../../src/shared/i18n/i18n';
import { ChatComposer } from '../../../src/side-panel/chat/ChatComposer';
import type { PanelClient } from '../../../src/side-panel/state/panel-client';

describe('ChatComposer', () => {
  it('asks to reload an outdated background instead of blaming model settings', async () => {
    const client = {
      toggleRegionTranslation: vi.fn(async () => {
        throw new Error('INVALID_MESSAGE');
      }),
    } as unknown as PanelClient;
    render(
      <ChatComposer
        client={client}
        attachments={{ addFiles: vi.fn(async () => []), get: vi.fn(async () => undefined) }}
        text="保留草稿"
        running={false}
        taskLocked={false}
        hasToken
        t={createTranslator('zh-CN')}
        onTextChange={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );
    await userEvent.setup().click(screen.getByRole('button', { name: '区域翻译' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('重新加载 ChatBrowserX');
    expect(screen.getByRole('alert')).not.toHaveTextContent('模型');
    expect(screen.getByRole('textbox')).toHaveValue('保留草稿');
  });

  it('toggles region translation without submitting or changing the draft', async () => {
    const toggleRegionTranslation = vi.fn(async () => undefined);
    const onTextChange = vi.fn();
    render(
      <ChatComposer
        client={{ toggleRegionTranslation } as unknown as PanelClient}
        attachments={{ addFiles: vi.fn(async () => []), get: vi.fn(async () => undefined) }}
        text="保留草稿"
        running={false}
        taskLocked={false}
        hasToken
        t={createTranslator('zh-CN')}
        onTextChange={onTextChange}
        onOpenSettings={vi.fn()}
      />,
    );
    await userEvent.setup().click(screen.getByRole('button', { name: '区域翻译' }));
    expect(toggleRegionTranslation).toHaveBeenCalledOnce();
    expect(onTextChange).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox')).toHaveValue('保留草稿');
  });

  it('shows an enabled lens as pressed and lets the user close it even without credentials', async () => {
    const toggleRegionTranslation = vi.fn(async () => undefined);
    const onOpenSettings = vi.fn();
    render(
      <ChatComposer
        client={{ toggleRegionTranslation } as unknown as PanelClient}
        attachments={{ addFiles: async () => [], get: async () => undefined }}
        text=""
        running={false}
        taskLocked={false}
        hasToken={false}
        regionTranslationActive
        t={createTranslator('zh-CN')}
        onTextChange={vi.fn()}
        onOpenSettings={onOpenSettings}
      />,
    );
    const button = screen.getByRole('button', { name: '关闭区域翻译' });
    expect(button).toHaveAttribute('aria-pressed', 'true');
    await userEvent.setup().click(button);
    expect(toggleRegionTranslation).toHaveBeenCalledOnce();
    expect(onOpenSettings).not.toHaveBeenCalled();
  });

  it('explains a tab-switch capture failure and preserves the message draft', async () => {
    const client = {
      captureScreenshot: vi.fn().mockRejectedValue(new Error('TAB_NOT_VISIBLE')),
    } as unknown as PanelClient;
    const user = userEvent.setup();
    render(
      <ChatComposer
        client={client}
        attachments={{ addFiles: vi.fn(async () => []), get: vi.fn(async () => undefined) }}
        text="保留草稿"
        running={false}
        taskLocked={false}
        hasToken
        t={createTranslator('zh-CN')}
        onTextChange={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );
    await user.click(screen.getByRole('button', { name: '截图' }));
    await user.click(screen.getByRole('menuitem', { name: '当前视口' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('截图期间页面已切换或关闭');
    expect(screen.getByRole('textbox')).toHaveValue('保留草稿');
  });

  it('sends a stable reply reference and clears it only after a successful submit', async () => {
    const submit = vi.fn(async () => undefined);
    const onCancelReply = vi.fn();
    const client = {
      submit,
      captureScreenshot: vi.fn(async () => null),
      cancelTask: vi.fn(async () => undefined),
    } as unknown as PanelClient;
    const user = userEvent.setup();

    render(
      <ChatComposer
        client={client}
        attachments={{
          addFiles: vi.fn(async () => []),
          get: vi.fn(async () => undefined),
        }}
        text="请继续解释"
        running={false}
        taskLocked={false}
        hasToken
        replyTarget={{
          id: 'assistant_target',
          taskId: 'task_target',
          role: 'assistant',
          status: 'complete',
          text: '目标回答的完整内容',
          attachmentIds: [],
          createdAt: 1_000,
          updatedAt: 1_000,
        }}
        t={createTranslator('zh-CN')}
        onTextChange={vi.fn()}
        onCancelReply={onCancelReply}
        onOpenSettings={vi.fn()}
      />,
    );

    expect(screen.getByText('引用 ChatBrowserX')).toBeVisible();
    expect(screen.getByText('目标回答的完整内容')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '发送' }));

    expect(submit).toHaveBeenCalledWith('请继续解释', [], {
      messageId: 'assistant_target',
      taskId: 'task_target',
    });
    expect(onCancelReply).toHaveBeenCalledOnce();
  });

  it('shows the user author label when quoting a previous user message', () => {
    const client = {
      submit: vi.fn(async () => undefined),
      captureScreenshot: vi.fn(async () => null),
      cancelTask: vi.fn(async () => undefined),
    } as unknown as PanelClient;

    render(
      <ChatComposer
        client={client}
        attachments={{
          addFiles: vi.fn(async () => []),
          get: vi.fn(async () => undefined),
        }}
        text=""
        running={false}
        taskLocked={false}
        hasToken
        replyTarget={{
          id: 'user_target',
          taskId: 'task_target',
          role: 'user',
          status: 'complete',
          text: '之前提过的问题',
          attachmentIds: [],
          createdAt: 900,
          updatedAt: 900,
        }}
        t={createTranslator('zh-CN')}
        onTextChange={vi.fn()}
        onCancelReply={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    expect(screen.getByText('引用 你')).toBeVisible();
    expect(screen.getByText('之前提过的问题')).toBeVisible();
  });

  it('keeps the reply selection when sending fails', async () => {
    const onCancelReply = vi.fn();
    const client = {
      submit: vi.fn(async () => Promise.reject(new Error('send failed'))),
      captureScreenshot: vi.fn(async () => null),
      cancelTask: vi.fn(async () => undefined),
    } as unknown as PanelClient;
    const user = userEvent.setup();

    render(
      <ChatComposer
        client={client}
        attachments={{
          addFiles: vi.fn(async () => []),
          get: vi.fn(async () => undefined),
        }}
        text="保留草稿"
        running={false}
        taskLocked={false}
        hasToken
        replyTarget={{
          id: 'assistant_target',
          taskId: 'task_target',
          role: 'assistant',
          status: 'complete',
          text: '仍需保留的目标回答',
          attachmentIds: [],
          createdAt: 1_000,
          updatedAt: 1_000,
        }}
        t={createTranslator('zh-CN')}
        onTextChange={vi.fn()}
        onCancelReply={onCancelReply}
        onOpenSettings={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: '发送' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('发送失败');
    expect(screen.getByText('仍需保留的目标回答')).toBeVisible();
    expect(onCancelReply).not.toHaveBeenCalled();
  });

  it('shrinks the textarea when a controlled draft is cleared after expanding', () => {
    const client = {
      submit: vi.fn(async () => undefined),
      captureScreenshot: vi.fn(async () => null),
      cancelTask: vi.fn(async () => undefined),
    } as unknown as PanelClient;
    const props = {
      client,
      attachments: {
        addFiles: vi.fn(async () => []),
        get: vi.fn(async () => undefined),
      },
      running: false,
      taskLocked: false,
      hasToken: true,
      t: createTranslator('zh-CN'),
      onTextChange: vi.fn(),
      onOpenSettings: vi.fn(),
    } as const;
    const { rerender } = render(<ChatComposer {...props} text={'long draft\n'.repeat(40)} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    Object.defineProperty(textarea, 'scrollHeight', {
      configurable: true,
      get: () => (textarea.value.length === 0 ? 40 : 400),
    });

    fireEvent.input(textarea);
    expect(textarea.style.height).toBe('220px');

    rerender(<ChatComposer {...props} text="" />);
    expect(textarea.style.height).toBe('40px');
  });

  it('renders pending image thumbnails inside the same input surface as the textarea', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:draft-image');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const file = new File(['png'], 'draft.png', { type: 'image/png' });
    const attachments = {
      addFiles: vi.fn(async () => [
        {
          id: 'attachment_1',
          blob: file,
          mimeType: file.type,
          byteSize: file.size,
          width: 10,
          height: 10,
          source: 'file' as const,
          createdAt: 1_000,
          fileName: file.name,
        },
      ]),
      get: vi.fn(async () => undefined),
    };
    const client = {
      submit: vi.fn(async () => undefined),
      captureScreenshot: vi.fn(async () => null),
      cancelTask: vi.fn(async () => undefined),
    } as unknown as PanelClient;
    const user = userEvent.setup();

    render(
      <ChatComposer
        client={client}
        attachments={attachments}
        text=""
        running={false}
        taskLocked={false}
        hasToken
        t={createTranslator('zh-CN')}
        onTextChange={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );
    await user.upload(screen.getByLabelText('添加图片'), file);

    const surface = screen.getByRole('textbox').closest('.composer-input-surface');
    expect(surface).not.toBeNull();
    expect(surface).toContainElement(await screen.findByRole('img', { name: '待发送图片' }));
  });

  it('submits text as a runtime supplement and keeps Stop as a separate action', async () => {
    const supplement = vi.fn(async () => undefined);
    const submit = vi.fn(async () => undefined);
    const cancelTask = vi.fn(async () => undefined);
    const onTextChange = vi.fn();
    const client = {
      supplement,
      submit,
      captureScreenshot: vi.fn(async () => null),
      cancelTask,
    } as unknown as PanelClient;
    const user = userEvent.setup();

    render(
      <ChatComposer
        client={client}
        attachments={{
          addFiles: vi.fn(async () => []),
          get: vi.fn(async () => undefined),
        }}
        text="Please also compare the mobile layout"
        running
        taskLocked
        hasToken
        t={createTranslator('zh-CN')}
        onTextChange={onTextChange}
        onOpenSettings={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: '补充' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '停止' })).toBeEnabled();
    expect(screen.getByRole('button', { name: /图片/ })).toBeEnabled();
    expect(screen.getByRole('button', { name: /截图/ })).toBeEnabled();

    await user.click(screen.getByRole('textbox'));
    await user.keyboard('{Control>}{Enter}{/Control}');

    await waitFor(() =>
      expect(supplement).toHaveBeenCalledWith('Please also compare the mobile layout', []),
    );
    expect(submit).not.toHaveBeenCalled();
    expect(onTextChange).toHaveBeenCalledWith('');

    await user.click(screen.getByRole('button', { name: '停止' }));
    expect(cancelTask).toHaveBeenCalledTimes(1);
  });

  it('accepts an image-only runtime supplement', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:supplement-image');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const file = new File(['png'], 'detail.png', { type: 'image/png' });
    const supplement = vi.fn(async () => undefined);
    const client = {
      supplement,
      submit: vi.fn(async () => undefined),
      captureScreenshot: vi.fn(async () => null),
      cancelTask: vi.fn(async () => undefined),
    } as unknown as PanelClient;
    const user = userEvent.setup();

    render(
      <ChatComposer
        client={client}
        attachments={{
          addFiles: vi.fn(async () => [
            {
              id: 'attachment_detail',
              blob: file,
              mimeType: file.type,
              byteSize: file.size,
              width: 10,
              height: 10,
              source: 'file' as const,
              createdAt: 1_000,
              fileName: file.name,
            },
          ]),
          get: vi.fn(async () => undefined),
        }}
        text=""
        running
        taskLocked
        hasToken
        t={createTranslator('zh-CN')}
        onTextChange={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    await user.upload(screen.getByLabelText('添加图片'), file);
    await user.click(screen.getByRole('button', { name: '补充' }));

    expect(supplement).toHaveBeenCalledWith('', ['attachment_detail']);
  });

  it('preserves a running draft when a completion race rejects the supplement', async () => {
    const onTextChange = vi.fn();
    const client = {
      supplement: vi.fn(async () => Promise.reject(new Error('TASK_NOT_RUNNING'))),
      submit: vi.fn(async () => undefined),
      captureScreenshot: vi.fn(async () => null),
      cancelTask: vi.fn(async () => undefined),
    } as unknown as PanelClient;
    const user = userEvent.setup();

    render(
      <ChatComposer
        client={client}
        attachments={{
          addFiles: vi.fn(async () => []),
          get: vi.fn(async () => undefined),
        }}
        text="Keep this draft"
        running
        taskLocked
        hasToken
        t={createTranslator('zh-CN')}
        onTextChange={onTextChange}
        onOpenSettings={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: '补充' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('补充失败，草稿已保留');
    expect(onTextChange).not.toHaveBeenCalledWith('');
    expect(screen.getByRole('textbox')).toHaveValue('Keep this draft');
  });

  it('shows the global task message when a cross-tab submit race reaches the backend', async () => {
    const client = {
      submit: vi.fn(async () => Promise.reject(new Error('TASK_ALREADY_RUNNING'))),
      captureScreenshot: vi.fn(async () => null),
      cancelTask: vi.fn(async () => undefined),
    } as unknown as PanelClient;
    const user = userEvent.setup();

    render(
      <ChatComposer
        client={client}
        attachments={{
          addFiles: vi.fn(async () => []),
          get: vi.fn(async () => undefined),
        }}
        text="Keep this draft"
        running={false}
        taskLocked={false}
        hasToken
        t={createTranslator('zh-CN')}
        onTextChange={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: '发送' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('已有任务运行中');
    expect(screen.getByRole('textbox')).toHaveValue('Keep this draft');
  });

  it('closes the screenshot menu on Escape and outside pointerdown', async () => {
    const client = {
      captureScreenshot: vi.fn(async () => null),
    } as unknown as PanelClient;
    const user = userEvent.setup();

    render(
      <ChatComposer
        client={client}
        attachments={{ addFiles: vi.fn(async () => []), get: vi.fn(async () => undefined) }}
        text=""
        running={false}
        taskLocked={false}
        hasToken
        t={createTranslator('zh-CN')}
        onTextChange={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: '截图' }));
    expect(screen.getByRole('menu')).toBeVisible();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '截图' }));
    expect(screen.getByRole('menu')).toBeVisible();

    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('surfaces specific attachment policy errors instead of a generic failure', async () => {
    const { AttachmentPolicyError } = await import('../../../src/attachments/attachment-service');
    const client = {
      captureScreenshot: vi.fn(async () => null),
    } as unknown as PanelClient;
    const user = userEvent.setup();
    const oversized = new File(['x'], 'big.png', { type: 'image/png' });

    render(
      <ChatComposer
        client={client}
        attachments={{
          addFiles: vi.fn(async () => {
            throw new AttachmentPolicyError('IMAGE_TOO_LARGE');
          }),
          get: vi.fn(async () => undefined),
        }}
        text=""
        running={false}
        taskLocked={false}
        hasToken
        t={createTranslator('zh-CN')}
        onTextChange={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    await user.upload(screen.getByLabelText('添加图片'), oversized);
    expect(await screen.findByRole('alert')).toHaveTextContent('单张图片不能超过 10 MB');
  });

  it('waits for an in-flight image import before submitting and leaves the next draft clean', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:delayed-image');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const file = new File(['png'], 'delayed.png', { type: 'image/png' });
    let finishImport: ((records: readonly [AttachmentRecord]) => void) | undefined;
    const submit = vi.fn(async () => undefined);
    const onTextChange = vi.fn();
    const client = {
      submit,
      captureScreenshot: vi.fn(async () => null),
      cancelTask: vi.fn(async () => undefined),
    } as unknown as PanelClient;
    const user = userEvent.setup();

    render(
      <ChatComposer
        client={client}
        attachments={{
          addFiles: vi.fn(
            () =>
              new Promise<readonly AttachmentRecord[]>((resolve) => {
                finishImport = resolve;
              }),
          ),
          get: vi.fn(async () => undefined),
        }}
        text="Check this screenshot"
        running={false}
        taskLocked={false}
        hasToken
        t={createTranslator('zh-CN')}
        onTextChange={onTextChange}
        onOpenSettings={vi.fn()}
      />,
    );

    const fileInput = screen.getByLabelText('添加图片') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [file] } });
    await waitFor(() => expect(finishImport).toBeDefined());

    // Submit immediately while the image import is still pending.
    await user.click(screen.getByRole('button', { name: '发送' }));
    expect(submit).not.toHaveBeenCalled();

    finishImport?.([
      {
        id: 'attachment_delayed',
        blob: file,
        mimeType: file.type,
        byteSize: file.size,
        width: 10,
        height: 10,
        source: 'file',
        createdAt: 1_000,
        fileName: file.name,
      },
    ]);

    await waitFor(() =>
      expect(submit).toHaveBeenCalledWith(
        'Check this screenshot',
        ['attachment_delayed'],
        undefined,
      ),
    );
    expect(onTextChange).toHaveBeenCalledWith('');
    expect(screen.queryByRole('img', { name: '待发送图片' })).not.toBeInTheDocument();
  });

  it('aborts submit and preserves the text draft when an in-flight image import fails', async () => {
    const { AttachmentPolicyError } = await import('../../../src/attachments/attachment-service');
    const file = new File(['png'], 'bad.png', { type: 'image/png' });
    let rejectImport: ((reason?: unknown) => void) | undefined;
    const submit = vi.fn(async () => undefined);
    const onTextChange = vi.fn();
    const client = {
      submit,
      captureScreenshot: vi.fn(async () => null),
      cancelTask: vi.fn(async () => undefined),
    } as unknown as PanelClient;
    const user = userEvent.setup();

    render(
      <ChatComposer
        client={client}
        attachments={{
          addFiles: vi.fn(
            () =>
              new Promise<readonly AttachmentRecord[]>((_resolve, reject) => {
                rejectImport = reject;
              }),
          ),
          get: vi.fn(async () => undefined),
        }}
        text="Keep my draft"
        running={false}
        taskLocked={false}
        hasToken
        t={createTranslator('zh-CN')}
        onTextChange={onTextChange}
        onOpenSettings={vi.fn()}
      />,
    );

    const fileInput = screen.getByLabelText('添加图片') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [file] } });
    await waitFor(() => expect(rejectImport).toBeDefined());

    await user.click(screen.getByRole('button', { name: '发送' }));
    rejectImport?.(new AttachmentPolicyError('IMAGE_TOO_LARGE'));

    expect(await screen.findByRole('alert')).toHaveTextContent('单张图片不能超过 10 MB');
    expect(submit).not.toHaveBeenCalled();
    expect(onTextChange).not.toHaveBeenCalledWith('');
    expect(screen.getByRole('textbox')).toHaveValue('Keep my draft');
  });
});
