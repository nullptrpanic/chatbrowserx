import { describe, expect, it, vi } from "vitest";
import type { SandboxToolCall } from "../../src/tools/sandbox/contract";
import {
  SandboxClientError,
  type SandboxClientPort,
  type SandboxExecResponse,
  type SandboxExecutionReceipt,
} from "../../src/sandbox/sandbox-client";
import { SandboxToolExecutor } from "../../src/sandbox/sandbox-tool-executor";

const SIGNAL = new AbortController().signal;

function readCall(
  overrides: Partial<
    Extract<SandboxToolCall, { operation: "read" }>["arguments"]
  > = {},
) {
  const arguments_ = {
    path: "/home/test/.codex/skills/example/SKILL.md",
    startLine: 1,
    maxLines: 2,
    ...overrides,
  };
  return {
    operation: "read",
    callId: "call_read",
    name: "sandbox.read",
    argumentsJson: JSON.stringify(arguments_),
    arguments: arguments_,
  } as const satisfies SandboxToolCall;
}

function execCall(cwd: string | null = "/home/test/.codex/skills/example") {
  const arguments_ = { command: "bash scripts/run.sh", cwd };
  return {
    operation: "exec",
    callId: "call_exec",
    name: "sandbox.exec",
    argumentsJson: JSON.stringify(arguments_),
    arguments: arguments_,
  } as const satisfies SandboxToolCall;
}

function fixture(
  response: SandboxExecResponse,
  receipt: SandboxExecutionReceipt = {
    status: "not_found",
    executionId: "sandboxExecution_1",
  },
) {
  const execute = vi.fn<SandboxClientPort["execute"]>(async () => response);
  const getExecution = vi.fn<SandboxClientPort["getExecution"]>(
    async () => receipt,
  );
  const client: SandboxClientPort = {
    async configurationKey() {
      return this;
    },
    isConfigured: vi.fn(async () => true),
    listSkills: vi.fn(),
    execute,
    getExecution,
  };
  return { execute, getExecution, executor: new SandboxToolExecutor(client) };
}

function finishedResponse(
  code: number,
  stdout: string,
  stderr: string,
): SandboxExecResponse {
  return {
    status: code === 0 ? "succeeded" : "failed",
    code,
    stdout,
    stderr,
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

describe("SandboxToolExecutor sandbox_read", () => {
  it("uses one fixed command and passes read values only through internal environment", async () => {
    const first = fixture(finishedResponse(0, "line one\nline two\n", ""));

    const output = JSON.parse(await first.executor.execute(readCall(), SIGNAL));

    expect(output).toEqual({
      code: 0,
      path: "/home/test/.codex/skills/example/SKILL.md",
      startLine: 1,
      endLine: 2,
      truncated: false,
      content: "line one\nline two\n",
    });
    const request = first.execute.mock.calls[0]?.[0];
    expect(request).toMatchObject({
      command: expect.any(String),
      env: {
        CHATBROWSERX_READ_PATH: "/home/test/.codex/skills/example/SKILL.md",
        CHATBROWSERX_READ_START: "1",
        CHATBROWSERX_READ_LIMIT: "3",
      },
    });
    expect(request?.command).not.toContain(
      "/home/test/.codex/skills/example/SKILL.md",
    );

    const second = fixture(finishedResponse(0, "", ""));
    await second.executor.execute(
      readCall({ path: "/different path/file.txt" }),
      SIGNAL,
    );
    expect(second.execute.mock.calls[0]?.[0].command).toBe(request?.command);
  });

  it("detects an extra line and caps content at 64 KiB", async () => {
    const lineLimited = fixture(finishedResponse(0, "one\ntwo\nthree\n", ""));
    const byteLimited = fixture(
      finishedResponse(0, `${"x".repeat(70 * 1024)}\n`, ""),
    );

    await expect(
      lineLimited.executor.execute(readCall(), SIGNAL),
    ).resolves.toContain('"truncated":true');
    const lineResult = JSON.parse(
      await lineLimited.executor.execute(readCall(), SIGNAL),
    );
    expect(lineResult).toMatchObject({
      endLine: 2,
      content: "one\ntwo\n",
      truncated: true,
    });

    const byteResult = JSON.parse(
      await byteLimited.executor.execute(readCall({ maxLines: 10 }), SIGNAL),
    );
    expect(new TextEncoder().encode(byteResult.content).byteLength).toBe(
      64 * 1024,
    );
    expect(byteResult.truncated).toBe(true);
  });

  it("returns bounded non-zero read diagnostics as a normal tool result", async () => {
    const current = fixture(finishedResponse(3, "", "e".repeat(70 * 1024)));

    const output = JSON.parse(
      await current.executor.execute(readCall(), SIGNAL),
    );

    expect(output).toMatchObject({
      code: 3,
      path: "/home/test/.codex/skills/example/SKILL.md",
      startLine: 1,
      endLine: 0,
      truncated: true,
      content: "",
    });
    expect(new TextEncoder().encode(output.error).byteLength).toBe(64 * 1024);
  });

  it("reports only complete delivered lines so a byte-limited next page cannot skip content", async () => {
    const lines = Array.from(
      { length: 10 },
      (_, index) => `${index + 1}:` + "x".repeat(10_000),
    );
    const current = fixture(finishedResponse(0, lines.join("\n") + "\n", ""));
    const output = JSON.parse(
      await current.executor.execute(readCall({ maxLines: 10 }), SIGNAL),
    );
    expect(output).toMatchObject({ startLine: 1, endLine: 6, truncated: true });
    expect(output.content).toBe(lines.slice(0, 6).join("\n") + "\n");
  });

  it("does not advance past an oversized first line and explains how to read it", async () => {
    const current = fixture(
      finishedResponse(0, "x".repeat(70 * 1024) + "\n", ""),
    );
    const output = JSON.parse(
      await current.executor.execute(readCall({ startLine: 7 }), SIGNAL),
    );
    expect(output).toMatchObject({ startLine: 7, endLine: 6, truncated: true });
    expect(output.error).toContain("sandbox.exec");
  });

  it("propagates sanitized client failures", async () => {
    const client: SandboxClientPort = {
      async configurationKey() {
        return this;
      },
      isConfigured: vi.fn(async () => true),
      listSkills: vi.fn(),
      execute: vi.fn(async () => {
        throw new SandboxClientError("AUTH", "definitely_not_dispatched");
      }),
      getExecution: vi.fn(),
    };

    await expect(
      new SandboxToolExecutor(client).execute(readCall(), SIGNAL),
    ).rejects.toMatchObject({
      code: "AUTH",
      dispatchState: "definitely_not_dispatched",
    });
  });
});

describe("SandboxToolExecutor sandbox_exec", () => {
  it("forwards the stable execution ID and maps an exact terminal receipt", async () => {
    const current = fixture(finishedResponse(0, "fresh", ""), {
      status: "finished",
      executionId: "sandboxExecution_1",
      outcome: "succeeded",
      exitCode: 0,
      stdout: "recovered",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
    });

    await current.executor.execute(execCall(), SIGNAL, {
      executionId: "sandboxExecution_1",
    });
    const recovery = await current.executor.recover(
      "sandboxExecution_1",
      SIGNAL,
    );

    expect(current.execute.mock.calls[0]?.[0]).toMatchObject({
      command: "bash scripts/run.sh",
      executionId: "sandboxExecution_1",
    });
    expect(current.getExecution).toHaveBeenCalledWith(
      "sandboxExecution_1",
      SIGNAL,
    );
    expect(recovery).toEqual({
      status: "finished",
      output: JSON.stringify({
        code: 0,
        stdout: "recovered",
        stderr: "",
        truncated: false,
      }),
    });
  });

  it("maps command and cwd directly without exposing an environment map", async () => {
    const current = fixture(finishedResponse(7, "partial", "failed"));

    const output = JSON.parse(
      await current.executor.execute(execCall(), SIGNAL),
    );

    expect(current.execute.mock.calls[0]?.[0]).toEqual({
      command: "bash scripts/run.sh",
      cwd: "/home/test/.codex/skills/example",
    });
    expect(output).toEqual({
      code: 7,
      stdout: "partial",
      stderr: "failed",
      truncated: false,
    });
  });

  it("omits null cwd and independently caps stdout and stderr", async () => {
    const current = fixture(
      finishedResponse(0, "o".repeat(70 * 1024), "e".repeat(70 * 1024)),
    );

    const output = JSON.parse(
      await current.executor.execute(execCall(null), SIGNAL),
    );

    expect(current.execute.mock.calls[0]?.[0]).toEqual({
      command: "bash scripts/run.sh",
    });
    expect(new TextEncoder().encode(output.stdout).byteLength).toBe(64 * 1024);
    expect(new TextEncoder().encode(output.stderr).byteLength).toBe(64 * 1024);
    expect(output.truncated).toBe(true);
  });

  it("replaces an oversized command stream with one bounded head-tail result", async () => {
    const tail = "CHATBROWSERX_TAIL_DIAGNOSTIC_9471";
    const current = fixture(
      finishedResponse(7, `HEAD\n${"x".repeat(70 * 1024)}\n${tail}\n`, ""),
    );

    const result = await current.executor.execute(execCall(null), SIGNAL);

    const output = JSON.parse(result);
    expect(output.stdout).toContain("HEAD");
    expect(output.stdout).toContain(
      "[... middle output omitted; tail follows ...]",
    );
    expect(output.stdout).toContain(tail);
    expect(
      new TextEncoder().encode(output.stdout).byteLength,
    ).toBeLessThanOrEqual(64 * 1024);
  });

  it("treats a running exec response as an unavailable dispatch needing recovery", async () => {
    const current = fixture({
      executionId: "sandboxExecution_running",
      status: "running",
    });

    await expect(
      current.executor.execute(execCall(null), SIGNAL),
    ).rejects.toMatchObject({
      code: "UNAVAILABLE",
      dispatchState: "may_have_dispatched",
    });
  });

  it("preserves non-exit terminal statuses with null exit codes", async () => {
    const current = fixture({
      executionId: "sandboxExecution_timeout",
      status: "timed_out",
      code: null,
      stdout: "partial",
      stderr: "killed",
      stdoutTruncated: false,
      stderrTruncated: false,
    });

    const output = JSON.parse(
      await current.executor.execute(execCall(null), SIGNAL),
    );

    expect(output).toEqual({
      code: null,
      executionStatus: "timed_out",
      stdout: "partial",
      stderr: "killed",
      truncated: false,
    });
  });

  it("applies the same head-tail projection when recovering a finished command", async () => {
    const tail = "RECOVERED_TAIL_DIAGNOSTIC";
    const current = fixture(finishedResponse(0, "", ""), {
      status: "finished",
      executionId: "sandboxExecution_1",
      outcome: "failed",
      exitCode: 9,
      stdout: `HEAD\n${"x".repeat(70 * 1024)}\n${tail}\n`,
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
    });

    const recovery = await current.executor.recover(
      "sandboxExecution_1",
      SIGNAL,
    );

    expect(recovery.status).toBe("finished");
    if (recovery.status !== "finished")
      throw new Error("Expected finished recovery.");
    expect(JSON.parse(recovery.output).stdout).toContain(
      "[... middle output omitted; tail follows ...]",
    );
    expect(JSON.parse(recovery.output).stdout).toContain(tail);
  });
});
