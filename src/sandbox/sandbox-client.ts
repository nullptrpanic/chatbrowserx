import { z } from "zod";
import type { CredentialStore } from "../persistence/credential-store";
import type { SettingsStore } from "../persistence/settings-store";
import { isAbortFailure } from "../shared/net/http-failure";

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const CONTROL_REQUEST_TIMEOUT_MS = 30_000;
const EXEC_REQUEST_TIMEOUT_MS = 600_000;

export type SandboxFetchPort = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;
export type SandboxClientErrorCode =
  "AUTH" | "UNAVAILABLE" | "INVALID_RESPONSE" | "ABORTED";
export type SandboxDispatchState =
  "definitely_not_dispatched" | "may_have_dispatched";

export interface SandboxExecRequest {
  readonly command: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly executionId?: string;
}

export type SandboxExecTerminalStatus =
  "succeeded" | "failed" | "timed_out" | "output_limit" | "interrupted";

export type SandboxExecResponse =
  | { readonly status: "running"; readonly executionId: string }
  | {
      readonly status: SandboxExecTerminalStatus;
      readonly executionId?: string;
      readonly code: number | null;
      readonly stdout: string;
      readonly stderr: string;
      readonly stdoutTruncated: boolean;
      readonly stderrTruncated: boolean;
    };

export type SandboxExecutionReceipt =
  | { readonly status: "not_found"; readonly executionId: string }
  | { readonly status: "running"; readonly executionId: string }
  | {
      readonly status: "finished";
      readonly executionId: string;
      readonly outcome: SandboxExecTerminalStatus;
      readonly exitCode: number | null;
      readonly stdout: string;
      readonly stderr: string;
      readonly stdoutTruncated: boolean;
      readonly stderrTruncated: boolean;
    };

export interface SandboxClientPort {
  isConfigured(): Promise<boolean>;
  configurationKey(): Promise<object | null>;
  listSkills(signal: AbortSignal): Promise<SandboxSkillCatalog>;
  execute(
    request: SandboxExecRequest,
    signal: AbortSignal,
  ): Promise<SandboxExecResponse>;
  getExecution(
    executionId: string,
    signal: AbortSignal,
  ): Promise<SandboxExecutionReceipt>;
}

export interface SandboxConsoleClientPort {
  getConsoleUrl(signal: AbortSignal): Promise<string>;
}

const skillCatalogSchema = z.strictObject({
  entries: z
    .array(
      z.strictObject({
        name: z
          .string()
          .max(64)
          .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
        description: z
          .string()
          .min(1)
          .refine((value) => [...value].length <= 1_024),
        path: z.string().max(4_096).startsWith("/").endsWith("/SKILL.md"),
      }),
    )
    .max(256),
  truncated: z.boolean(),
});
export type SandboxSkillCatalog = z.infer<typeof skillCatalogSchema>;

const terminalStatusSchema = z.enum([
  "succeeded",
  "failed",
  "timed_out",
  "output_limit",
  "interrupted",
]);

const execResponseSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("running"),
      execution_id: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      status: terminalStatusSchema,
      execution_id: z.string().min(1).max(256).optional(),
      code: z.number().int().nullable(),
      stdout: z.string(),
      stderr: z.string(),
      stdout_truncated: z.boolean(),
      stderr_truncated: z.boolean(),
    })
    .strict(),
]);

const executionReceiptSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("not_found"),
      execution_id: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      status: z.literal("running"),
      execution_id: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      status: terminalStatusSchema,
      execution_id: z.string().min(1).max(256),
      code: z.number().int().nullable(),
      stdout: z.string(),
      stderr: z.string(),
      stdout_truncated: z.boolean(),
      stderr_truncated: z.boolean(),
    })
    .strict(),
]);

const consoleResponseSchema = z
  .object({
    code: z.literal(0),
    url: z
      .string()
      .min(1)
      .max(2_048)
      .refine((value) => {
        try {
          const protocol = new URL(value).protocol;
          return protocol === "http:" || protocol === "https:";
        } catch {
          return false;
        }
      }),
  })
  .strict();

const ERROR_MESSAGES: Readonly<Record<SandboxClientErrorCode, string>> = {
  AUTH: "Sandbox authentication is required.",
  UNAVAILABLE: "Sandbox is unavailable.",
  INVALID_RESPONSE: "Sandbox returned an invalid response.",
  ABORTED: "Sandbox request was aborted.",
};
const validExecutionIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/;

export class SandboxClientError extends Error {
  readonly code: SandboxClientErrorCode;
  readonly dispatchState: SandboxDispatchState;

  constructor(
    code: SandboxClientErrorCode,
    dispatchState: SandboxDispatchState,
  ) {
    super(ERROR_MESSAGES[code]);
    this.name = "SandboxClientError";
    this.code = code;
    this.dispatchState = dispatchState;
  }
}

function clientError(
  code: SandboxClientErrorCode,
  dispatchState: SandboxDispatchState,
): SandboxClientError {
  return new SandboxClientError(code, dispatchState);
}

function isTimeoutFailure(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === "TimeoutError"
    : typeof error === "object" &&
        error !== null &&
        "name" in error &&
        error.name === "TimeoutError";
}

function withRequestTimeout(
  callerSignal: AbortSignal,
  timeoutMs: number,
): { readonly signal: AbortSignal; readonly timedOut: () => boolean } {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return {
    signal: AbortSignal.any([callerSignal, timeoutSignal]),
    timedOut: () => !callerSignal.aborted && timeoutSignal.aborted,
  };
}

async function discardResponse(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

async function assertOkResponse(
  response: Response,
  unavailableDispatchState: SandboxDispatchState,
): Promise<void> {
  if (response.ok) return;
  await discardResponse(response);
  if (response.status === 401 || response.status === 403) {
    throw clientError("AUTH", "definitely_not_dispatched");
  }
  if (response.status >= 400 && response.status < 429) {
    throw clientError("INVALID_RESPONSE", "definitely_not_dispatched");
  }
  throw clientError("UNAVAILABLE", unavailableDispatchState);
}

async function readBoundedJson(
  response: Response,
  callerSignal: AbortSignal,
  requestSignal: AbortSignal,
  timedOut: () => boolean,
  dispatchState: SandboxDispatchState,
): Promise<unknown> {
  const contentType = response.headers.get("Content-Type")?.toLowerCase() ?? "";
  if (!contentType.includes("application/json") || response.body === null) {
    await discardResponse(response);
    throw clientError("INVALID_RESPONSE", dispatchState);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  let done = false;
  try {
    while (true) {
      if (callerSignal.aborted) {
        await reader.cancel().catch(() => undefined);
        throw clientError("ABORTED", dispatchState);
      }
      if (timedOut() || requestSignal.aborted) {
        await reader.cancel().catch(() => undefined);
        throw clientError(
          timedOut() ? "UNAVAILABLE" : "ABORTED",
          dispatchState,
        );
      }
      const next = await reader.read();
      if (next.done) {
        done = true;
        break;
      }
      bytes += next.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw clientError("INVALID_RESPONSE", dispatchState);
      }
      text += decoder.decode(next.value, { stream: true });
    }
    text += decoder.decode();
  } catch (error) {
    if (!done) await reader.cancel().catch(() => undefined);
    if (error instanceof SandboxClientError) throw error;
    if (timedOut() || isTimeoutFailure(error)) {
      throw clientError("UNAVAILABLE", dispatchState);
    }
    if (callerSignal.aborted || isAbortFailure(error)) {
      throw clientError("ABORTED", dispatchState);
    }
    throw clientError("UNAVAILABLE", dispatchState);
  } finally {
    reader.releaseLock();
  }

  try {
    return JSON.parse(text);
  } catch {
    throw clientError("INVALID_RESPONSE", dispatchState);
  }
}

export class SandboxClient
  implements SandboxClientPort, SandboxConsoleClientPort
{
  readonly #settings: Pick<SettingsStore, "get">;
  readonly #credentials: Pick<CredentialStore, "getSandboxToken">;
  readonly #fetch: SandboxFetchPort;
  #configuration: {
    readonly server: string;
    readonly token: string;
    readonly key: object;
  } | null = null;

  constructor(
    settings: Pick<SettingsStore, "get">,
    credentials: Pick<CredentialStore, "getSandboxToken">,
    fetchPort: SandboxFetchPort = globalThis.fetch,
  ) {
    this.#settings = settings;
    this.#credentials = credentials;
    this.#fetch = (input, init) => fetchPort(input, init);
  }

  async isConfigured(): Promise<boolean> {
    return (await this.configurationKey()) !== null;
  }

  /** Opaque cache identity: credentials never leave the client through this method. */
  async configurationKey(): Promise<object | null> {
    try {
      const { server, token } = await this.#getConnection();
      if (
        this.#configuration?.server !== server ||
        this.#configuration.token !== token
      ) {
        this.#configuration = { server, token, key: {} };
      }
      return this.#configuration.key;
    } catch {
      this.#configuration = null;
      return null;
    }
  }

  async getConsoleUrl(signal: AbortSignal): Promise<string> {
    const parsed = consoleResponseSchema.safeParse(
      await this.#getJson("/console", signal),
    );
    if (!parsed.success)
      throw clientError("INVALID_RESPONSE", "definitely_not_dispatched");
    return parsed.data.url;
  }

  async listSkills(signal: AbortSignal): Promise<SandboxSkillCatalog> {
    const parsed = skillCatalogSchema.safeParse(
      await this.#getJson("/skills", signal),
    );
    if (!parsed.success)
      throw clientError("INVALID_RESPONSE", "definitely_not_dispatched");
    return parsed.data;
  }

  async #getJson(path: string, signal: AbortSignal): Promise<unknown> {
    if (signal.aborted)
      throw clientError("ABORTED", "definitely_not_dispatched");
    const { server, token } = await this.#getConnection();
    const bounded = withRequestTimeout(signal, CONTROL_REQUEST_TIMEOUT_MS);

    let response: Response;
    try {
      response = await this.#fetch(`${server.replace(/\/+$/, "")}${path}`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
        cache: "no-store",
        signal: bounded.signal,
      });
    } catch (error) {
      if (bounded.timedOut() || isTimeoutFailure(error)) {
        throw clientError("UNAVAILABLE", "definitely_not_dispatched");
      }
      if (signal.aborted || isAbortFailure(error)) {
        throw clientError("ABORTED", "definitely_not_dispatched");
      }
      throw clientError("UNAVAILABLE", "definitely_not_dispatched");
    }

    await assertOkResponse(response, "definitely_not_dispatched");

    return readBoundedJson(
      response,
      signal,
      bounded.signal,
      bounded.timedOut,
      "definitely_not_dispatched",
    );
  }

  /** Trusted settings/backend path; never exposed through Sandbox tool execution or receipts. */
  async readCredential(
    path: string,
    fieldPath: readonly string[],
    signal: AbortSignal,
  ): Promise<string> {
    if (signal.aborted)
      throw clientError("ABORTED", "definitely_not_dispatched");
    const { server, token } = await this.#getConnection();
    const bounded = withRequestTimeout(signal, CONTROL_REQUEST_TIMEOUT_MS);
    try {
      const response = await this.#fetch(
        `${server.replace(/\/+$/, "")}/credentials/read`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ path, fieldPath }),
          cache: "no-store",
          signal: bounded.signal,
        },
      );
      if (!response.ok) {
        await discardResponse(response);
        throw clientError("AUTH", "definitely_not_dispatched");
      }
      const parsed = z
        .object({ value: z.string().trim().min(1).max(20_000) })
        .strict()
        .safeParse(
          await readBoundedJson(
            response,
            signal,
            bounded.signal,
            bounded.timedOut,
            "definitely_not_dispatched",
          ),
        );
      if (!parsed.success)
        throw clientError("AUTH", "definitely_not_dispatched");
      return parsed.data.value;
    } catch {
      throw clientError(
        signal.aborted ? "ABORTED" : "AUTH",
        "definitely_not_dispatched",
      );
    }
  }

  async execute(
    request: SandboxExecRequest,
    signal: AbortSignal,
  ): Promise<SandboxExecResponse> {
    if (signal.aborted)
      throw clientError("ABORTED", "definitely_not_dispatched");
    const { server, token } = await this.#getConnection();
    const bounded = withRequestTimeout(signal, EXEC_REQUEST_TIMEOUT_MS);

    let response: Response;
    try {
      response = await this.#fetch(`${server.replace(/\/+$/, "")}/exec`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          command: request.command,
          ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
          ...(request.env === undefined ? {} : { env: request.env }),
          ...(request.executionId === undefined
            ? {}
            : { execution_id: request.executionId }),
        }),
        signal: bounded.signal,
      });
    } catch (error) {
      if (bounded.timedOut() || isTimeoutFailure(error)) {
        throw clientError("UNAVAILABLE", "may_have_dispatched");
      }
      if (signal.aborted || isAbortFailure(error)) {
        throw clientError("ABORTED", "may_have_dispatched");
      }
      throw clientError("UNAVAILABLE", "may_have_dispatched");
    }

    await assertOkResponse(response, "may_have_dispatched");
    if (signal.aborted) {
      await discardResponse(response);
      throw clientError("ABORTED", "may_have_dispatched");
    }

    const parsed = execResponseSchema.safeParse(
      await readBoundedJson(
        response,
        signal,
        bounded.signal,
        bounded.timedOut,
        "may_have_dispatched",
      ),
    );
    if (!parsed.success)
      throw clientError("INVALID_RESPONSE", "may_have_dispatched");
    if (parsed.data.status === "running") {
      return { status: "running", executionId: parsed.data.execution_id };
    }
    return {
      status: parsed.data.status,
      ...(parsed.data.execution_id === undefined
        ? {}
        : { executionId: parsed.data.execution_id }),
      code: parsed.data.code,
      stdout: parsed.data.stdout,
      stderr: parsed.data.stderr,
      stdoutTruncated: parsed.data.stdout_truncated,
      stderrTruncated: parsed.data.stderr_truncated,
    };
  }

  async getExecution(
    executionId: string,
    signal: AbortSignal,
  ): Promise<SandboxExecutionReceipt> {
    if (signal.aborted)
      throw clientError("ABORTED", "definitely_not_dispatched");
    if (!validExecutionIdPattern.test(executionId)) {
      throw clientError("INVALID_RESPONSE", "definitely_not_dispatched");
    }
    const { server, token } = await this.#getConnection();
    const bounded = withRequestTimeout(signal, CONTROL_REQUEST_TIMEOUT_MS);

    let response: Response;
    try {
      response = await this.#fetch(
        `${server.replace(/\/+$/, "")}/exec/${encodeURIComponent(executionId)}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
          },
          cache: "no-store",
          signal: bounded.signal,
        },
      );
    } catch (error) {
      if (bounded.timedOut() || isTimeoutFailure(error)) {
        throw clientError("UNAVAILABLE", "definitely_not_dispatched");
      }
      if (signal.aborted || isAbortFailure(error)) {
        throw clientError("ABORTED", "definitely_not_dispatched");
      }
      throw clientError("UNAVAILABLE", "definitely_not_dispatched");
    }

    await assertOkResponse(response, "definitely_not_dispatched");

    const parsed = executionReceiptSchema.safeParse(
      await readBoundedJson(
        response,
        signal,
        bounded.signal,
        bounded.timedOut,
        "definitely_not_dispatched",
      ),
    );
    if (!parsed.success || parsed.data.execution_id !== executionId) {
      throw clientError("INVALID_RESPONSE", "definitely_not_dispatched");
    }
    if (
      parsed.data.status === "not_found" ||
      parsed.data.status === "running"
    ) {
      return {
        status: parsed.data.status,
        executionId: parsed.data.execution_id,
      };
    }
    return {
      status: "finished",
      executionId: parsed.data.execution_id,
      outcome: parsed.data.status,
      exitCode: parsed.data.code,
      stdout: parsed.data.stdout,
      stderr: parsed.data.stderr,
      stdoutTruncated: parsed.data.stdout_truncated,
      stderrTruncated: parsed.data.stderr_truncated,
    };
  }

  async #getConnection(): Promise<{
    readonly server: string;
    readonly token: string;
  }> {
    let server: string;
    try {
      server = (await this.#settings.get()).sandboxServer ?? "";
    } catch {
      throw clientError("UNAVAILABLE", "definitely_not_dispatched");
    }
    if (server.length === 0)
      throw clientError("UNAVAILABLE", "definitely_not_dispatched");

    let token: string | undefined;
    try {
      token = await this.#credentials.getSandboxToken();
    } catch {
      throw clientError("AUTH", "definitely_not_dispatched");
    }
    const normalizedToken = token?.trim();
    if (!normalizedToken)
      throw clientError("AUTH", "definitely_not_dispatched");
    return { server, token: normalizedToken };
  }
}
