import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { RestrictedMarkdown } from '../../../src/side-panel/chat/RestrictedMarkdown';

describe('RestrictedMarkdown', () => {
  it('renders a standalone Markdown thematic break instead of literal dashes', () => {
    const { container } = render(
      <RestrictedMarkdown text={['上面的内容', '', '---', '', '下面的内容'].join('\n')} />,
    );

    expect(container.querySelector('hr')).not.toBeNull();
    expect(screen.queryByText('---')).not.toBeInTheDocument();
  });

  it('renders a GFM table as semantic rows inside a horizontal scroll container', () => {
    render(
      <RestrictedMarkdown
        text={[
          '| 字段 | 页面内容 |',
          '| :--- | ---: |',
          '| 需求名称 | 网络出口管控、流量审计 |',
          '| 核心价值 | 记录每次 `toolcall` 的网络访问目标 |',
        ].join('\n')}
      />,
    );

    const table = screen.getByRole('table');
    const headers = within(table).getAllByRole('columnheader');
    const rows = within(table).getAllByRole('row');

    expect(table.parentElement).toHaveClass('markdown-table-scroll');
    expect(headers).toHaveLength(2);
    expect(headers[0]).toHaveTextContent('字段');
    expect(headers[0]).toHaveStyle({ textAlign: 'left' });
    expect(headers[1]).toHaveTextContent('页面内容');
    expect(headers[1]).toHaveStyle({ textAlign: 'right' });
    expect(rows).toHaveLength(3);
    expect(within(rows[1] as HTMLElement).getByRole('cell', { name: '需求名称' })).toBeVisible();
    expect(within(rows[2] as HTMLElement).getByText('toolcall')).toHaveClass(
      'markdown-inline-code',
    );
  });

  it('renders GFM tables whose delimiter cells use single or double hyphens such as :-:', () => {
    render(
      <RestrictedMarkdown
        text={[
          '以下是当前全部 **39** 个可用 Skills 的表格汇总：',
          '',
          '| 序号 | 分类 | Skill 名称 | 简介 |',
          '| :-: | :--- | :- | -: |',
          '| 1 | 飞书 - 文档与知识库 | `lark-doc` | 飞书云文档操作 |',
          '| 2 | 飞书 - 文档与知识库 | `lark-drive` | 飞书云空间管理 |',
        ].join('\r\n')}
      />,
    );

    const table = screen.getByRole('table');
    const headers = within(table).getAllByRole('columnheader');
    const rows = within(table).getAllByRole('row');

    expect(headers.map((header) => header.textContent)).toEqual([
      '序号',
      '分类',
      'Skill 名称',
      '简介',
    ]);
    expect(headers[0]).toHaveStyle({ textAlign: 'center' });
    expect(headers[1]).toHaveStyle({ textAlign: 'left' });
    expect(headers[2]).toHaveStyle({ textAlign: 'left' });
    expect(headers[3]).toHaveStyle({ textAlign: 'right' });
    expect(rows).toHaveLength(3);
    expect(within(rows[1] as HTMLElement).getByText('lark-doc')).toHaveClass(
      'markdown-inline-code',
    );
  });

  it('renders common safe Markdown blocks and distinguishes fenced from inline code', () => {
    const { container } = render(
      <RestrictedMarkdown
        text={[
          '## 示例',
          '',
          '**代码描述：**',
          '',
          '- 主包使用 `package main`',
          '- 输出一行文本',
          '',
          '> 只展示安全文本',
          '',
          '```go',
          'package main',
          '',
          'func main() {',
          '  fmt.Println("Hello")',
          '}',
          '```',
        ].join('\n')}
      />,
    );

    expect(screen.getByRole('heading', { level: 2, name: '示例' })).toBeVisible();
    expect(screen.getByText('代码描述：').tagName).toBe('STRONG');
    const list = screen.getByRole('list');
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByText('只展示安全文本').closest('blockquote')).not.toBeNull();
    expect(screen.getByText('package main', { selector: 'code' })).toHaveClass(
      'markdown-inline-code',
    );
    const fencedCode = container.querySelector('pre.markdown-code-block code');
    expect(fencedCode).toHaveTextContent('package main');
    expect(fencedCode?.closest('pre')).toHaveAttribute('data-language', 'go');
    expect(within(fencedCode as HTMLElement).getByText('package')).toHaveClass('syntax-keyword');
    expect(within(fencedCode as HTMLElement).getByText('func')).toHaveClass('syntax-keyword');
    expect(within(fencedCode as HTMLElement).getByText('"Hello"')).toHaveClass('syntax-string');
  });

  it('preserves ordered markers when explanatory paragraphs separate list items', () => {
    render(
      <RestrictedMarkdown
        text={[
          '1. **第一项**',
          '',
          '   第一项说明',
          '',
          '2. **第二项**',
          '',
          '   第二项说明',
          '',
          '3. **第三项**',
        ].join('\n')}
      />,
    );

    const lists = screen.getAllByRole('list') as HTMLOListElement[];
    expect(lists.map(({ start }) => start)).toEqual([1, 2, 3]);
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '第一项',
      '第二项',
      '第三项',
    ]);
  });

  it('highlights lightweight Rust syntax in a rust fence', () => {
    const { container } = render(
      <RestrictedMarkdown
        text={['```rust', '// start', 'fn main() {', '  let count = 2;', '}', '```'].join('\n')}
      />,
    );

    const code = container.querySelector('pre.markdown-code-block code') as HTMLElement;
    expect(within(code).getByText('// start')).toHaveClass('syntax-comment');
    expect(within(code).getByText('fn')).toHaveClass('syntax-keyword');
    expect(within(code).getByText('let')).toHaveClass('syntax-keyword');
    expect(within(code).getByText('2')).toHaveClass('syntax-number');
  });

  it('highlights Bash built-ins and variables in a bash fence', () => {
    const { container } = render(
      <RestrictedMarkdown text={['```bash', 'echo $TARGET', '```'].join('\n')} />,
    );

    const code = container.querySelector('pre.markdown-code-block code') as HTMLElement;
    expect(within(code).getByText('echo')).toHaveClass('syntax-builtin');
    expect(within(code).getByText('$TARGET')).toHaveClass('syntax-variable');
  });

  it('highlights lightweight C syntax in a c fence', () => {
    const { container } = render(
      <RestrictedMarkdown
        text={['```c', 'const int count = 2;', 'return count;', '```'].join('\n')}
      />,
    );

    const code = container.querySelector('pre.markdown-code-block code') as HTMLElement;
    expect(within(code).getByText('const')).toHaveClass('syntax-keyword');
    expect(within(code).getByText('int')).toHaveClass('syntax-keyword');
    expect(within(code).getByText('return')).toHaveClass('syntax-keyword');
    expect(within(code).getByText('2')).toHaveClass('syntax-number');
  });

  it('highlights lightweight C++ syntax in a c++ fence', () => {
    const { container } = render(
      <RestrictedMarkdown
        text={['```c++', 'template <typename T>', 'class Box {', 'public:', '};', '```'].join('\n')}
      />,
    );

    const code = container.querySelector('pre.markdown-code-block code') as HTMLElement;
    expect(within(code).getByText('template')).toHaveClass('syntax-keyword');
    expect(within(code).getByText('typename')).toHaveClass('syntax-keyword');
    expect(within(code).getByText('class')).toHaveClass('syntax-keyword');
    expect(within(code).getByText('public')).toHaveClass('syntax-keyword');
  });

  it.each(['constructor', '__proto__', 'toString'])(
    'renders code fences whose language matches Object.prototype.%s without crashing',
    (language) => {
      const { container } = render(
        <RestrictedMarkdown text={[`\`\`\`${language}`, 'const x = 1;', '```'].join('\n')} />,
      );

      const code = container.querySelector('pre.markdown-code-block code');
      expect(code).toHaveTextContent('const x = 1;');
    },
  );

  it.each(['`', '``', '**', '***', '****', '__', '___', '____'])(
    'preserves standalone short literal delimiter %s without erasing it',
    (delimiter) => {
      const text = `Keep ${delimiter} intact`;
      const { container } = render(<RestrictedMarkdown text={text} />);

      expect(container.textContent).toBe(text);
      expect(container.querySelector('code')).toBeNull();
      expect(container.querySelector('strong')).toBeNull();
    },
  );

  it('strips trailing sentence punctuation and unmatched closing parens from bare URLs while preserving balanced parens', () => {
    const { container } = render(
      <RestrictedMarkdown
        text={
          'See https://example.com/path. Also (https://en.wikipedia.org/wiki/Foo_(bar)), and https://example.com/end!'
        }
      />,
    );

    const links = [...container.querySelectorAll('a')];
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      'https://example.com/path',
      'https://en.wikipedia.org/wiki/Foo_(bar)',
      'https://example.com/end',
    ]);
    expect(container.textContent).toBe(
      'See https://example.com/path. Also (https://en.wikipedia.org/wiki/Foo_(bar)), and https://example.com/end!',
    );
  });
});
