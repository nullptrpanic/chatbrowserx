import { describe, expect, it, vi } from "vitest";
import { DEFAULT_APP_SETTINGS } from "../../src/persistence/settings-store";
import {
  SandboxClient,
  type SandboxFetchPort,
} from "../../src/sandbox/sandbox-client";

const SIGNAL = new AbortController().signal;

function jsonResponse(value: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(value), {
    ...init,
    headers: { "Content-Type": "application/json", ...init.headers },
  });
}

function createClient(
  fetch: SandboxFetchPort,
  server = "https://sandbox.example.com/root",
  token: string | null = "sandbox-token",
): SandboxClient {
  return new SandboxClient(
    {
      get: vi.fn(async () => ({
        ...DEFAULT_APP_SETTINGS,
        sandboxServer: server,
      })),
    },
    { getSandboxToken: vi.fn(async () => token ?? undefined) },
    fetch,
  );
}

describe("SandboxClient Skill catalog", () => {
  const catalog = {
    entries: [
      {
        name: "pdf",
        description: "读取 PDF。",
        path: "/home/demo/.agents/skills/pdf/SKILL.md",
      },
    ],
    truncated: false,
  };

  it("gets the authenticated catalog in a single GET", async () => {
    const fetch = vi.fn<SandboxFetchPort>(async () => jsonResponse(catalog));
    await expect(createClient(fetch).listSkills(SIGNAL)).resolves.toEqual(
      catalog,
    );
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "https://sandbox.example.com/root/skills",
      expect.objectContaining({
        method: "GET",
        signal: expect.any(AbortSignal),
        cache: "no-store",
        headers: expect.objectContaining({
          Authorization: "Bearer sandbox-token",
        }),
      }),
    );
  });

  it("rejects an incomplete catalog", async () => {
    await expect(
      createClient(async () => jsonResponse({ entries: [] })).listSkills(
        SIGNAL,
      ),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });
});

describe("SandboxClient configuration", () => {
  it("uses the private credential endpoint rather than auditable exec and exposes only the access token", async () => {
    const fetch = vi.fn<SandboxFetchPort>(async () =>
      jsonResponse({ value: "private-access-token" }),
    );
    const client = createClient(fetch);
    await expect(
      client.readCredential(
        "~/provider/auth.json",
        ["tokens", "access_token"],
        SIGNAL,
      ),
    ).resolves.toBe("private-access-token");
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "https://sandbox.example.com/root/credentials/read",
      expect.objectContaining({
        method: "POST",
        cache: "no-store",
        body: '{"path":"~/provider/auth.json","fieldPath":["tokens","access_token"]}',
        headers: expect.objectContaining({
          Authorization: "Bearer sandbox-token",
        }),
      }),
    );
  });

  it("does not leak failed credential responses to callers", async () => {
    const client = createClient(
      vi.fn(async () => new Response("private file content", { status: 422 })),
    );
    await expect(
      client.readCredential("/missing", ["token"], SIGNAL),
    ).rejects.toMatchObject({
      code: "AUTH",
      dispatchState: "definitely_not_dispatched",
    });
  });

  it.each([
    ["", "sandbox-token"],
    ["https://sandbox.example.com", null],
    ["https://sandbox.example.com", "   "],
  ])(
    "is disabled unless both server and token exist",
    async (server, token) => {
      const client = createClient(vi.fn(), server, token);

      await expect(client.isConfigured()).resolves.toBe(false);
    },
  );

  it("is enabled when both server and token exist", async () => {
    await expect(createClient(vi.fn()).isConfigured()).resolves.toBe(true);
  });
});

describe("SandboxClient console discovery", () => {
  it("loads the authenticated console URL from the configured Sandbox", async () => {
    const fetch = vi.fn<SandboxFetchPort>(async () =>
      jsonResponse({
        code: 0,
        url: "http://127.0.0.1:43130/#token=viewer-token",
      }),
    );
    const client = createClient(fetch);

    await expect(client.getConsoleUrl(SIGNAL)).resolves.toBe(
      "http://127.0.0.1:43130/#token=viewer-token",
    );

    expect(fetch).toHaveBeenCalledWith(
      "https://sandbox.example.com/root/console",
      {
        method: "GET",
        headers: {
          Authorization: "Bearer sandbox-token",
          Accept: "application/json",
        },
        cache: "no-store",
        signal: expect.any(AbortSignal),
      },
    );
  });

  it.each([
    [{ code: 1, url: "http://127.0.0.1:43130/#token=viewer-token" }],
    [{ code: 0, url: "javascript:alert(1)" }],
    [{ code: 0, url: "" }],
  ])("rejects an unsafe or malformed console response %#", async (body) => {
    const client = createClient(vi.fn(async () => jsonResponse(body)));

    await expect(client.getConsoleUrl(SIGNAL)).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
      dispatchState: "definitely_not_dispatched",
    });
  });
});

describe("SandboxClient execution", () => {
  it("reads fresh configuration and posts the generic exec contract", async () => {
    const settings = {
      get: vi
        .fn()
        .mockResolvedValueOnce({
          ...DEFAULT_APP_SETTINGS,
          sandboxServer: "https://old.invalid",
        })
        .mockResolvedValueOnce({
          ...DEFAULT_APP_SETTINGS,
          sandboxServer: "https://sandbox.example.com/root",
        }),
    };
    const credentials = {
      getSandboxToken: vi
        .fn()
        .mockResolvedValueOnce("old-token")
        .mockResolvedValueOnce("fresh-token"),
    };
    const fetch = vi.fn<SandboxFetchPort>(async () =>
      jsonResponse({
        status: "succeeded",
        code: 0,
        stdout: "done\n",
        stderr: "",
        stdout_truncated: false,
        stderr_truncated: false,
      }),
    );
    const client = new SandboxClient(settings, credentials, fetch);

    await expect(client.isConfigured()).resolves.toBe(true);
    await expect(
      client.execute(
        {
          command: "printf done",
          cwd: "/workspace",
          env: { INTERNAL_VALUE: "allowed-for-direct-callers" },
        },
        SIGNAL,
      ),
    ).resolves.toEqual({
      status: "succeeded",
      code: 0,
      stdout: "done\n",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
    });

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe("https://sandbox.example.com/root/exec");
    expect(init).toMatchObject({
      method: "POST",
      headers: {
        Authorization: "Bearer fresh-token",
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      signal: expect.any(AbortSignal),
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      command: "printf done",
      cwd: "/workspace",
      env: { INTERNAL_VALUE: "allowed-for-direct-callers" },
    });
    expect(String(init?.body)).not.toContain("fresh-token");
  });

  it("omits optional request fields instead of inventing defaults", async () => {
    const fetch = vi.fn<SandboxFetchPort>(async () =>
      jsonResponse({
        status: "failed",
        code: 7,
        stdout: "",
        stderr: "failed",
        stdout_truncated: false,
        stderr_truncated: false,
      }),
    );
    const client = createClient(fetch);

    await expect(
      client.execute({ command: "exit 7" }, SIGNAL),
    ).resolves.toEqual({
      status: "failed",
      code: 7,
      stdout: "",
      stderr: "failed",
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      command: "exit 7",
    });
  });

  it("sends a stable internal execution ID only when the caller supplies one", async () => {
    const fetch = vi.fn<SandboxFetchPort>(async () =>
      jsonResponse({
        status: "succeeded",
        execution_id: "sandboxExecution_stable-1",
        code: 0,
        stdout: "done",
        stderr: "",
        stdout_truncated: false,
        stderr_truncated: false,
      }),
    );
    const client = createClient(fetch);

    await client.execute(
      { command: "printf done", executionId: "sandboxExecution_stable-1" },
      SIGNAL,
    );

    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      command: "printf done",
      execution_id: "sandboxExecution_stable-1",
    });
  });

  it("parses duplicate running (202) and non-exit terminal POST /exec responses cleanly", async () => {
    const runningClient = createClient(
      vi.fn(async () =>
        jsonResponse(
          { status: "running", execution_id: "sandboxExecution_dup" },
          { status: 202 },
        ),
      ),
    );
    await expect(
      runningClient.execute(
        { command: "sleep 5", executionId: "sandboxExecution_dup" },
        SIGNAL,
      ),
    ).resolves.toEqual({
      status: "running",
      executionId: "sandboxExecution_dup",
    });

    const timedOutClient = createClient(
      vi.fn(async () =>
        jsonResponse({
          status: "timed_out",
          execution_id: "sandboxExecution_dup",
          code: null,
          stdout: "partial",
          stderr: "",
          stdout_truncated: false,
          stderr_truncated: false,
        }),
      ),
    );
    await expect(
      timedOutClient.execute(
        { command: "sleep 5", executionId: "sandboxExecution_dup" },
        SIGNAL,
      ),
    ).resolves.toEqual({
      status: "timed_out",
      executionId: "sandboxExecution_dup",
      code: null,
      stdout: "partial",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
    });
  });

  it.each([
    [
      { execution_id: "sandboxExecution_1", status: "not_found" },
      { status: "not_found", executionId: "sandboxExecution_1" },
    ],
    [
      { execution_id: "sandboxExecution_1", status: "running" },
      { status: "running", executionId: "sandboxExecution_1" },
    ],
    [
      {
        execution_id: "sandboxExecution_1",
        status: "succeeded",
        code: 0,
        stdout: "done",
        stderr: "",
        stdout_truncated: false,
        stderr_truncated: false,
      },
      {
        status: "finished",
        executionId: "sandboxExecution_1",
        outcome: "succeeded",
        exitCode: 0,
        stdout: "done",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      },
    ],
  ] as const)(
    "reads one authenticated execution receipt %#",
    async (body, expected) => {
      const fetch = vi.fn<SandboxFetchPort>(async () => jsonResponse(body));
      const client = createClient(fetch);

      await expect(
        client.getExecution("sandboxExecution_1", SIGNAL),
      ).resolves.toEqual(expected);
      expect(fetch).toHaveBeenCalledWith(
        "https://sandbox.example.com/root/exec/sandboxExecution_1",
        expect.objectContaining({
          method: "GET",
          headers: {
            Authorization: "Bearer sandbox-token",
            Accept: "application/json",
          },
          cache: "no-store",
          signal: expect.any(AbortSignal),
        }),
      );
    },
  );

  it.each([
    [new Response("not json", { headers: { "Content-Type": "text/plain" } })],
    [
      new Response("{broken", {
        headers: { "Content-Type": "application/json" },
      }),
    ],
    [jsonResponse({ code: "0", stdout: "", stderr: "" })],
    [
      new Response("x".repeat(8 * 1024 * 1024 + 1), {
        headers: { "Content-Type": "application/json" },
      }),
    ],
  ])("rejects malformed or oversized success responses", async (response) => {
    const client = createClient(vi.fn(async () => response));

    await expect(
      client.execute({ command: "true" }, SIGNAL),
    ).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
      dispatchState: "may_have_dispatched",
    });
  });

  it.each([
    [401, "AUTH", "definitely_not_dispatched"],
    [403, "AUTH", "definitely_not_dispatched"],
    [400, "INVALID_RESPONSE", "definitely_not_dispatched"],
    [429, "UNAVAILABLE", "may_have_dispatched"],
    [500, "UNAVAILABLE", "may_have_dispatched"],
    [504, "UNAVAILABLE", "may_have_dispatched"],
  ] as const)(
    "maps HTTP %s without exposing response bodies",
    async (status, code, dispatchState) => {
      const secret = "unsafe-response-secret";
      const client = createClient(
        vi.fn(async () => jsonResponse({ message: secret }, { status })),
      );

      try {
        await client.execute({ command: "true" }, SIGNAL);
        throw new Error("Expected Sandbox request to fail.");
      } catch (error) {
        expect(error).toMatchObject({ code, dispatchState });
        expect(String(error)).not.toContain(secret);
      }
    },
  );

  it("does not dispatch when configuration is missing", async () => {
    const fetch = vi.fn<SandboxFetchPort>();
    const client = createClient(fetch, "", null);

    await expect(
      client.execute({ command: "true" }, SIGNAL),
    ).rejects.toMatchObject({
      code: "UNAVAILABLE",
      dispatchState: "definitely_not_dispatched",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("redacts transport errors and treats them as ambiguous dispatch", async () => {
    const secret = "unsafe-transport-secret";
    const client = createClient(
      vi.fn(async () => {
        throw new Error(secret);
      }),
    );

    try {
      await client.execute({ command: "true" }, SIGNAL);
      throw new Error("Expected Sandbox request to fail.");
    } catch (error) {
      expect(error).toMatchObject({
        code: "UNAVAILABLE",
        dispatchState: "may_have_dispatched",
      });
      expect(String(error)).not.toContain(secret);
    }
  });

  it("does not dispatch an already aborted request", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetch = vi.fn<SandboxFetchPort>();
    const client = createClient(fetch);

    await expect(
      client.execute({ command: "true" }, controller.signal),
    ).rejects.toMatchObject({
      code: "ABORTED",
      dispatchState: "definitely_not_dispatched",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("cancels the response stream reader when aborted mid-body and maps timeout failures to UNAVAILABLE", async () => {
    const controller = new AbortController();
    const cancel = vi.fn(async () => undefined);
    const body = new ReadableStream<Uint8Array>({
      pull(streamController) {
        controller.abort();
        streamController.enqueue(new TextEncoder().encode('{"status":'));
      },
      cancel,
    });
    const client = createClient(
      vi.fn(
        async () =>
          new Response(body, {
            headers: { "Content-Type": "application/json" },
          }),
      ),
    );

    await expect(
      client.execute({ command: "true" }, controller.signal),
    ).rejects.toMatchObject({
      code: "ABORTED",
      dispatchState: "may_have_dispatched",
    });
    expect(cancel).toHaveBeenCalled();

    const timeoutClient = createClient(
      vi.fn(async () => {
        throw new DOMException("Timed out", "TimeoutError");
      }),
    );
    await expect(timeoutClient.listSkills(SIGNAL)).rejects.toMatchObject({
      code: "UNAVAILABLE",
      dispatchState: "definitely_not_dispatched",
    });
  });
});
