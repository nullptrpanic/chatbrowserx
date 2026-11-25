import type { SandboxToolCall } from '../tools/sandbox/contract';
import {
  SandboxClientError,
  type SandboxClientPort,
  type SandboxSkillCatalog,
} from './sandbox-client';

const MAX_STREAM_BYTES = 64 * 1024;
const SERVER_READ_BYTE_CAP = MAX_STREAM_BYTES + 1;
const OMITTED_OUTPUT_MARKER = '\n[... middle output omitted; tail follows ...]\n';
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();
const omittedMarkerBytes = utf8Encoder.encode(OMITTED_OUTPUT_MARKER);

const READ_COMMAND = `set -euo pipefail
path="\${CHATBROWSERX_READ_PATH:?}"
start="\${CHATBROWSERX_READ_START:?}"
limit="\${CHATBROWSERX_READ_LIMIT:?}"
case "$start" in ''|*[!0-9]*) printf 'invalid start line\\n' >&2; exit 2;; esac
case "$limit" in ''|*[!0-9]*) printf 'invalid line limit\\n' >&2; exit 2;; esac
[ -f "$path" ] || { printf 'file does not exist or is not regular\\n' >&2; exit 3; }
[ -r "$path" ] || { printf 'file is not readable\\n' >&2; exit 4; }
if [ -s "$path" ] && ! LC_ALL=C grep -Iq '' -- "$path"; then
  printf 'binary files are not supported\\n' >&2
  exit 5
fi
LC_ALL=C awk -v start="$start" -v limit="$limit" -v max_bytes="${SERVER_READ_BYTE_CAP}" '
  NR < start { next }
  NR >= start + limit { exit }
  {
    if (bytes >= max_bytes) exit
    remaining = max_bytes - bytes
    if (length($0) + 1 > remaining) {
      print substr($0, 1, remaining)
      exit
    }
    print
    bytes += length($0) + 1
  }
' "$path"`;

export interface SandboxExecutionPort {
  configurationKey(): Promise<object | null>;
  listSkills(signal: AbortSignal): Promise<SandboxSkillCatalog>;
  execute(
    call: SandboxToolCall,
    signal: AbortSignal,
    context?: { readonly executionId?: string },
  ): Promise<string>;
  recover(executionId: string, signal: AbortSignal): Promise<SandboxExecutionRecovery>;
}

export type SandboxExecutionRecovery =
  | { readonly status: 'not_found' }
  | { readonly status: 'running' }
  | { readonly status: 'finished'; readonly output: string };

interface BoundedText {
  readonly text: string;
  readonly truncated: boolean;
}

function boundUtf8(value: string): BoundedText {
  const encoded = utf8Encoder.encode(value);
  if (encoded.byteLength <= MAX_STREAM_BYTES) return { text: value, truncated: false };

  let end = MAX_STREAM_BYTES;
  while (end > 0 && ((encoded[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return {
    text: utf8Decoder.decode(encoded.subarray(0, end)),
    truncated: true,
  };
}

function boundUtf8HeadTail(value: string): BoundedText {
  const encoded = utf8Encoder.encode(value);
  if (encoded.byteLength <= MAX_STREAM_BYTES) return { text: value, truncated: false };

  const retainedBytes = MAX_STREAM_BYTES - omittedMarkerBytes.byteLength;
  let headEnd = Math.floor((retainedBytes * 7) / 8);
  while (headEnd > 0 && ((encoded[headEnd] ?? 0) & 0xc0) === 0x80) headEnd -= 1;
  let tailStart = encoded.byteLength - (retainedBytes - headEnd);
  while (tailStart < encoded.byteLength && ((encoded[tailStart] ?? 0) & 0xc0) === 0x80) {
    tailStart += 1;
  }
  return {
    text: `${utf8Decoder.decode(encoded.subarray(0, headEnd))}${OMITTED_OUTPUT_MARKER}${utf8Decoder.decode(
      encoded.subarray(tailStart),
    )}`,
    truncated: true,
  };
}

function commandOutput(
  code: number | null,
  rawStdout: string,
  rawStderr: string,
  transportTruncated: boolean,
  executionStatus: Readonly<Record<string, string>> = {},
): string {
  const stdout = boundUtf8HeadTail(rawStdout);
  const stderr = boundUtf8HeadTail(rawStderr);
  const truncated = transportTruncated || stdout.truncated || stderr.truncated;
  return JSON.stringify({
    code,
    stdout: stdout.text,
    stderr: stderr.text,
    truncated,
    ...executionStatus,
  });
}

export class SandboxToolExecutor implements SandboxExecutionPort {
  readonly #client: SandboxClientPort;

  constructor(client: SandboxClientPort) {
    this.#client = client;
  }

  configurationKey(): Promise<object | null> {
    return this.#client.configurationKey();
  }

  listSkills(signal: AbortSignal): Promise<SandboxSkillCatalog> {
    return this.#client.listSkills(signal);
  }

  async execute(
    call: SandboxToolCall,
    signal: AbortSignal,
    context: { readonly executionId?: string } = {},
  ): Promise<string> {
    if (call.operation === 'exec') {
      return this.#executeCommand(call, signal, context.executionId);
    }
    return this.#readFile(call, signal);
  }

  async recover(executionId: string, signal: AbortSignal): Promise<SandboxExecutionRecovery> {
    const receipt = await this.#client.getExecution(executionId, signal);
    if (receipt.status !== 'finished') return { status: receipt.status };

    const executionStatus =
      receipt.exitCode === null || !['succeeded', 'failed'].includes(receipt.outcome)
        ? { executionStatus: receipt.outcome }
        : {};
    return {
      status: 'finished',
      output: commandOutput(
        receipt.exitCode,
        receipt.stdout,
        receipt.stderr,
        receipt.stdoutTruncated || receipt.stderrTruncated,
        executionStatus,
      ),
    };
  }

  async #readFile(
    call: Extract<SandboxToolCall, { readonly operation: 'read' }>,
    signal: AbortSignal,
  ): Promise<string> {
    const { path, startLine, maxLines } = call.arguments;
    const result = await this.#client.execute(
      {
        command: READ_COMMAND,
        env: {
          CHATBROWSERX_READ_PATH: path,
          CHATBROWSERX_READ_START: String(startLine),
          CHATBROWSERX_READ_LIMIT: String(maxLines + 1),
        },
      },
      signal,
    );

    if (result.status === 'running') {
      throw new SandboxClientError('UNAVAILABLE', 'may_have_dispatched');
    }
    const exitCode = result.code ?? 1;
    if (exitCode !== 0 || result.status !== 'succeeded') {
      const error = boundUtf8(result.stderr);
      return JSON.stringify({
        code: exitCode,
        path,
        startLine,
        endLine: startLine - 1,
        truncated: result.stderrTruncated || error.truncated,
        content: '',
        error: error.text,
      });
    }

    const lines = result.stdout.length === 0 ? [] : result.stdout.split('\n');
    if (lines.at(-1) === '') lines.pop();
    const selected = lines.slice(0, maxLines);
    const content = selected.length === 0 ? '' : `${selected.join('\n')}\n`;
    const bounded = boundUtf8(content);
    const completeContent = bounded.truncated
      ? bounded.text.slice(0, bounded.text.lastIndexOf('\n') + 1)
      : bounded.text;
    const deliveredLines =
      completeContent.length === 0 ? 0 : completeContent.split('\n').length - 1;
    const oversizedLine = bounded.truncated && deliveredLines === 0;
    return JSON.stringify({
      code: 0,
      path,
      startLine,
      endLine: startLine + deliveredLines - 1,
      truncated: lines.length > maxLines || bounded.truncated,
      content: oversizedLine ? bounded.text : completeContent,
      ...(oversizedLine
        ? {
            error: `Line ${startLine} exceeds the read byte limit; only a prefix is shown. Use sandbox.exec to read bounded byte ranges of this line.`,
          }
        : {}),
    });
  }

  async #executeCommand(
    call: Extract<SandboxToolCall, { readonly operation: 'exec' }>,
    signal: AbortSignal,
    executionId: string | undefined,
  ): Promise<string> {
    const result = await this.#client.execute(
      {
        command: call.arguments.command,
        ...(call.arguments.cwd === null ? {} : { cwd: call.arguments.cwd }),
        ...(executionId === undefined ? {} : { executionId }),
      },
      signal,
    );
    if (result.status === 'running') {
      throw new SandboxClientError('UNAVAILABLE', 'may_have_dispatched');
    }
    const executionStatus =
      result.code === null || !['succeeded', 'failed'].includes(result.status)
        ? { executionStatus: result.status }
        : {};
    return commandOutput(
      result.code,
      result.stdout,
      result.stderr,
      result.stdoutTruncated || result.stderrTruncated,
      executionStatus,
    );
  }
}
