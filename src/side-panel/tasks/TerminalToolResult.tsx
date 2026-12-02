import { ChevronDown, ChevronUp, Terminal } from 'lucide-react';
import { memo, useMemo, useState } from 'react';
import type { Translator } from '../../shared/i18n/i18n';
import type { PanelToolResult } from '../../shared/protocol/panel-types';
import { toolDisplayName } from './browser-tool-label';
import { ToolCopyButton } from './ToolCopyButton';

const terminalToolNames = new Set([
  'bash',
  'shell',
  'terminal',
  'exec_command',
  'sandbox_exec',
  'sandbox.exec',
]);

export interface TerminalToolResultProps {
  readonly result: PanelToolResult;
  readonly t: Translator;
}

/** Returns whether a persisted tool result represents a terminal-style command. */
export function isTerminalToolName(toolName: string): boolean {
  return terminalToolNames.has(toolName.trim().toLowerCase());
}

interface TerminalInvocation {
  readonly command: string;
  readonly cwd: string | null;
}

interface TerminalOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
  readonly truncated: boolean;
}

/** Extracts terminal invocation fields while retaining malformed or unfamiliar arguments. */
function readTerminalInvocation(argumentsJson: string): TerminalInvocation {
  try {
    const parsed: unknown = JSON.parse(argumentsJson);
    if (typeof parsed === 'object' && parsed !== null) {
      for (const key of ['cmd', 'command', 'script'] as const) {
        const value = Reflect.get(parsed, key);
        if (typeof value === 'string' && value.length > 0) {
          const cwd = Reflect.get(parsed, 'cwd');
          return { command: value, cwd: typeof cwd === 'string' ? cwd : null };
        }
      }
    }
  } catch {
    // The persisted raw arguments remain the safest useful fallback.
  }
  return { command: argumentsJson, cwd: null };
}

/** Parses only the bounded Sandbox result fields and otherwise preserves the raw output. */
function readTerminalOutput(result: PanelToolResult): TerminalOutput {
  if (!['sandbox.exec', 'sandbox_exec'].includes(result.toolName.trim().toLowerCase())) {
    return { stdout: result.output, stderr: '', code: null, truncated: false };
  }
  try {
    const parsed: unknown = JSON.parse(result.output);
    if (typeof parsed !== 'object' || parsed === null) throw new Error('Invalid result.');
    const code = Reflect.get(parsed, 'code');
    const stdout = Reflect.get(parsed, 'stdout');
    const stderr = Reflect.get(parsed, 'stderr');
    const truncated = Reflect.get(parsed, 'truncated');
    if (
      typeof code !== 'number' ||
      !Number.isSafeInteger(code) ||
      typeof stdout !== 'string' ||
      typeof stderr !== 'string' ||
      typeof truncated !== 'boolean'
    ) {
      throw new Error('Invalid result.');
    }
    return { code, stdout, stderr, truncated };
  } catch {
    return { stdout: result.output, stderr: '', code: null, truncated: false };
  }
}

/** Returns exactly the terminal streams shown to the user, separated when needed. */
function terminalOutputClipboardText(output: TerminalOutput): string {
  if (output.stderr.length === 0) return output.stdout;
  if (output.stdout.length === 0 || output.stdout.endsWith('\n')) {
    return `${output.stdout}${output.stderr}`;
  }
  return `${output.stdout}\n${output.stderr}`;
}

/** Renders persisted command execution as a compact, independently collapsible terminal. */
export const TerminalToolResult = memo(function TerminalToolResult({
  result,
  t,
}: TerminalToolResultProps) {
  const [expanded, setExpanded] = useState(false);
  const invocation = useMemo(
    () => (expanded ? readTerminalInvocation(result.argumentsJson) : null),
    [expanded, result.argumentsJson],
  );
  const output = useMemo(() => (expanded ? readTerminalOutput(result) : null), [expanded, result]);
  const displayName = toolDisplayName(result.toolName, t);
  return (
    <section className="terminal-result" aria-label={`${displayName}: ${t('toolCompleted')}`}>
      <div className="terminal-titlebar">
        <span className="terminal-title">
          <Terminal size={13} strokeWidth={1.75} />
          <span>{displayName}</span>
          {displayName === result.toolName ? null : (
            <>
              <span className="terminal-tool-separator" aria-hidden="true">
                ·
              </span>
              <span className="terminal-tool-name">{result.toolName}</span>
            </>
          )}
          <span className="terminal-state">{t('toolCompleted')}</span>
        </span>
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={t(expanded ? 'collapseTerminalOutput' : 'expandTerminalOutput')}
          title={t(expanded ? 'collapseTerminalOutput' : 'expandTerminalOutput')}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? (
            <ChevronUp size={14} strokeWidth={1.75} />
          ) : (
            <ChevronDown size={14} strokeWidth={1.75} />
          )}
        </button>
      </div>
      {expanded && invocation !== null && output !== null ? (
        <div className="terminal-content">
          <section className="terminal-payload">
            <header className="terminal-payload-header">
              <span>{t('terminalCommand')}</span>
              <ToolCopyButton
                label={t('copyTerminalCommand')}
                copiedLabel={t('terminalCommandCopied')}
                onCopy={() => navigator.clipboard.writeText(invocation.command)}
              />
            </header>
            {invocation.cwd === null ? null : (
              <p className="terminal-cwd">
                <span>{t('terminalWorkingDirectory')}</span>
                <code>{invocation.cwd}</code>
              </p>
            )}
            <div className="terminal-command">
              <span aria-hidden="true">$</span>
              <code>{invocation.command}</code>
            </div>
          </section>
          {result.output.length > 0 ? (
            <section className="terminal-payload">
              <header className="terminal-payload-header">
                <span className="terminal-output-heading">
                  <span>{t('terminalOutput')}</span>
                  {output.code === null ? null : (
                    <span>{t('terminalExitCode', { code: output.code })}</span>
                  )}
                  {output.truncated ? <span>{t('terminalOutputTruncated')}</span> : null}
                </span>
                <ToolCopyButton
                  label={t('copyTerminalOutput')}
                  copiedLabel={t('terminalOutputCopied')}
                  onCopy={() => navigator.clipboard.writeText(terminalOutputClipboardText(output))}
                />
              </header>
              {output.stdout.length === 0 ? null : (
                <div className="terminal-stream">
                  {output.stderr.length === 0 ? null : (
                    <span className="terminal-stream-label">{t('terminalStdout')}</span>
                  )}
                  <pre className="terminal-output">
                    <code>{output.stdout}</code>
                  </pre>
                </div>
              )}
              {output.stderr.length === 0 ? null : (
                <div className="terminal-stream is-stderr">
                  <span className="terminal-stream-label">{t('terminalStderr')}</span>
                  <pre className="terminal-output">
                    <code>{output.stderr}</code>
                  </pre>
                </div>
              )}
            </section>
          ) : null}
        </div>
      ) : null}
    </section>
  );
});
