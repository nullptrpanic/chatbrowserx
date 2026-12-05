import { describe, expect, it } from 'vitest';
import { createTranslator } from '../../../src/shared/i18n/i18n';
import { toolDisplayName } from '../../../src/side-panel/tasks/browser-tool-label';
import { taskEventLabel } from '../../../src/side-panel/tasks/TaskStatusLabel';

describe('browser tool labels', () => {
  it('localizes unified scrolling in every interface language', () => {
    expect(toolDisplayName('browser_scroll', createTranslator('zh-CN'))).toBe('滚动页面');
    expect(toolDisplayName('browser_scroll', createTranslator('en'))).toBe('Scroll page');
    expect(toolDisplayName('browser_scroll', createTranslator('ja'))).toBe('ページをスクロール');
  });

  it('localizes Sandbox read and command tools', () => {
    expect(toolDisplayName('sandbox_read', createTranslator('zh-CN'))).toBe('读取沙箱文件');
    expect(toolDisplayName('sandbox_exec', createTranslator('zh-CN'))).toBe('执行沙箱命令');
    expect(toolDisplayName('sandbox_read', createTranslator('en'))).toBe('Read sandbox file');
    expect(toolDisplayName('sandbox_exec', createTranslator('en'))).toBe('Run sandbox command');
  });

  it('localizes request header tools for both canonical and underscore wire names', () => {
    expect(toolDisplayName('headers.get', createTranslator('zh-CN'))).toBe('读取请求头规则');
    expect(toolDisplayName('headers.manage', createTranslator('zh-CN'))).toBe('修改请求头规则');
    expect(toolDisplayName('headers_get', createTranslator('en'))).toBe('Read request headers');
    expect(toolDisplayName('headers_manage', createTranslator('en'))).toBe(
      'Update request headers',
    );
    expect(toolDisplayName('headers_manage', createTranslator('ja'))).toBe(
      'リクエストヘッダーを更新',
    );
  });

  it('ignores Object.prototype keys in tool and event label lookups', () => {
    const t = createTranslator('en');
    expect(toolDisplayName('constructor', t)).toBe('constructor');
    expect(toolDisplayName('toString', t)).toBe('toString');
    expect(taskEventLabel('constructor', t)).toBe(t('taskUnknownEvent'));
    expect(taskEventLabel('__proto__', t)).toBe(t('taskUnknownEvent'));
  });
});
