import {
  PROTOCOL_VERSION,
  type ExtensionResponse,
  type PageCommand,
} from "../../shared/protocol/message-types";
import type {
  ContentScriptInstallation,
  ContentScriptInstaller,
} from "./content-script-installer";

export interface TabMessagePort {
  sendMessage(
    tabId: number,
    message: PageCommand,
    options: { readonly frameId: number },
  ): Promise<unknown>;
}

export interface TabInfoPort extends TabMessagePort {
  get(tabId: number): Promise<{ readonly url?: string | undefined }>;
}

export const DEFAULT_PAGE_COMMAND_TIMEOUT_MS = 10_000;

/**
 * Validates the versioned protocol response envelope for both ok and error replies.
 */
export function isMatchingExtensionResponse(
  value: unknown,
  requestId: string,
): value is ExtensionResponse {
  if (typeof value !== "object" || value === null) return false;
  return (
    "version" in value &&
    value.version === PROTOCOL_VERSION &&
    "requestId" in value &&
    value.requestId === requestId &&
    "ok" in value &&
    typeof value.ok === "boolean" &&
    (value.ok ? "data" in value : "error" in value)
  );
}

/**
 * Validates that a response matches the versioned success envelope for the exact requestId.
 */
export function isSuccessfulExtensionResponse(
  value: unknown,
  requestId: string,
): value is Extract<ExtensionResponse, { readonly ok: true }> {
  return isMatchingExtensionResponse(value, requestId) && value.ok === true;
}

/**
 * Sends a page command to one frame with an optional bounded timeout that always cleans up its timer.
 */
export async function sendTabMessageWithTimeout(
  tabs: TabMessagePort,
  tabId: number,
  message: PageCommand,
  options: {
    readonly frameId?: number;
    readonly timeoutMs?: number;
    readonly timeoutMessage?: string;
  } = {},
): Promise<unknown> {
  const frameId = options.frameId ?? 0;
  const timeoutMs = options.timeoutMs;
  if (timeoutMs === undefined) {
    return tabs.sendMessage(tabId, message, { frameId });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      tabs.sendMessage(tabId, message, { frameId }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(options.timeoutMessage ?? "Page command timed out."),
            ),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Ensures the isolated page bundle is installed on the tab's current URL.
 */
export async function ensureTabContentScript(
  tabs: TabInfoPort,
  installer: Pick<ContentScriptInstaller, "ensureInstalled">,
  tabId: number,
  options: {
    readonly frameId?: number;
    readonly replaceExisting?: boolean;
  } = {},
): Promise<ContentScriptInstallation> {
  const tab = await tabs.get(tabId);
  if (options.replaceExisting !== undefined || options.frameId !== undefined) {
    return installer.ensureInstalled(
      tabId,
      tab.url ?? "",
      options.replaceExisting ?? false,
      options.frameId ?? 0,
    );
  }
  return installer.ensureInstalled(tabId, tab.url ?? "");
}
