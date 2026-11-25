import pageContentScript from "../../entries/page-content.iife.ts?script";
import {
  PROTOCOL_VERSION,
  type PageCommand,
} from "../../shared/protocol/message-types";
import {
  isSuccessfulExtensionResponse,
  sendTabMessageWithTimeout,
} from "./page-command-client";

const PING_TIMEOUT_MS = 2_000;

export interface ContentScriptInstallerDependencies {
  readonly permissions: {
    contains(permissions: {
      readonly origins: readonly string[];
    }): Promise<boolean>;
  };
  readonly tabs: {
    sendMessage(
      tabId: number,
      message: PageCommand,
      options?: { readonly frameId: number },
    ): Promise<unknown>;
  };
  readonly scripting: {
    executeScript(options: {
      readonly target:
        | { readonly tabId: number; readonly allFrames: false }
        | { readonly tabId: number; readonly frameIds: readonly number[] };
      readonly files: readonly string[];
    }): Promise<unknown>;
  };
  readonly scriptFile: string;
}

export type ContentScriptInstallation =
  | {
      readonly status:
        "installed" | "already_installed" | "permission_required";
      readonly originPattern: string;
    }
  | { readonly status: "unsupported_origin"; readonly originPattern: null };

/**
 * Normalizes a web URL to the host-permission pattern accepted by Chrome.
 */
function toOriginPattern(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return `${url.origin}/*`;
  } catch {
    return null;
  }
}

/**
 * Checks whether a tab response proves the page command listener is already active.
 */
function isInstalledResponse(value: unknown, requestId: string): boolean {
  if (!isSuccessfulExtensionResponse(value, requestId)) return false;
  return (
    typeof value.data === "object" &&
    value.data !== null &&
    "installed" in value.data &&
    value.data.installed === true
  );
}

export class ContentScriptInstaller {
  readonly #dependencies: ContentScriptInstallerDependencies;
  readonly #installations = new Map<
    string,
    Promise<ContentScriptInstallation>
  >();

  /**
   * Creates an on-demand installer over injected ports or the real Chrome extension APIs.
   */
  constructor(dependencies?: ContentScriptInstallerDependencies) {
    this.#dependencies =
      dependencies ??
      ({
        permissions: chrome.permissions,
        tabs: chrome.tabs,
        scripting: chrome.scripting,
        scriptFile: pageContentScript,
      } as ContentScriptInstallerDependencies);
  }

  /**
   * Reuses or injects the isolated page bundle after checking host access. Replacement is explicit.
   */
  ensureInstalled(
    tabId: number,
    origin: string,
    replaceExisting = false,
    frameId = 0,
  ): Promise<ContentScriptInstallation> {
    const originPattern = toOriginPattern(origin);
    if (originPattern === null) {
      return Promise.resolve({
        status: "unsupported_origin",
        originPattern: null,
      });
    }
    const key = `${tabId}:${frameId}:${originPattern}:${replaceExisting}`;
    const pending = this.#installations.get(key);
    if (pending) return pending;
    const operation = this.#install(
      tabId,
      originPattern,
      replaceExisting,
      frameId,
    ).finally(() => this.#installations.delete(key));
    this.#installations.set(key, operation);
    return operation;
  }

  async #install(
    tabId: number,
    originPattern: string,
    replaceExisting: boolean,
    frameId: number,
  ): Promise<ContentScriptInstallation> {
    const hasPermission = await this.#dependencies.permissions.contains({
      origins: [originPattern],
    });
    if (!hasPermission) {
      return { status: "permission_required", originPattern };
    }

    if (!replaceExisting) {
      const requestId = `page_ping_${crypto.randomUUID()}`;
      const ping: PageCommand = {
        version: PROTOCOL_VERSION,
        requestId,
        type: "page.ping",
        payload: {},
      };
      try {
        const response = await sendTabMessageWithTimeout(
          this.#dependencies.tabs,
          tabId,
          ping,
          {
            frameId,
            timeoutMs: PING_TIMEOUT_MS,
            timeoutMessage: "Page ping timed out.",
          },
        );
        if (isInstalledResponse(response, requestId)) {
          return { status: "already_installed", originPattern };
        }
      } catch {
        // An absent or wedged receiver is the expected signal to install the bundle.
      }
    }

    await this.#dependencies.scripting.executeScript({
      target:
        frameId === 0
          ? { tabId, allFrames: false }
          : { tabId, frameIds: [frameId] },
      files: [this.#dependencies.scriptFile],
    });
    return {
      status: "installed",
      originPattern,
    };
  }
}
