import { z } from "zod";
import type { TranslationLensOptions } from "../../translation/region-translation";
import {
  PROTOCOL_VERSION,
  type PageCommand,
} from "../../shared/protocol/message-types";
import type { ScreenshotPagePortDependencies } from "./screenshot-page-port";
import { TranslationStateError } from "../../translation/translation-state-error";
import type { SelectionTranslationPageOptions } from "../../translation/selection-translation";
import {
  isSuccessfulExtensionResponse,
  sendTabMessageWithTimeout,
} from "./page-command-client";

const TRANSLATION_PAGE_TIMEOUT_MS = 3_000;

interface TranslationPagePortDependencies {
  readonly installer: ScreenshotPagePortDependencies["installer"];
  readonly ids: ScreenshotPagePortDependencies["ids"];
  readonly tabs: {
    get(
      tabId: number,
    ): Promise<{ readonly url?: string | undefined; readonly active: boolean }>;
    sendMessage: ScreenshotPagePortDependencies["tabs"]["sendMessage"];
  };
}

const sessionSchema = z.object({
  sessionId: z.string().min(1).max(128).nullable(),
});
const activeSchema = z.object({ active: z.boolean() });
const selectionSchema = z.object({ opened: z.boolean() });
const unsupportedSchema = z.object({
  ok: z.literal(false),
  error: z.object({ code: z.literal("INVALID_PAGE_COMMAND") }),
});

/** Sends bounded translation commands to the document that owns the lens or selection. */
export class ChromeTranslationPagePort {
  constructor(readonly dependencies: TranslationPagePortDependencies) {}

  async getSession(tabId: number): Promise<string | null> {
    // This query is read-only. Retry once, never replay a toggle or infer closure from a
    // missing reply. Each attempt rechecks the active tab and the page-owned session.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (!(await this.dependencies.tabs.get(tabId)).active) return null;
        const reply = await this.#send(tabId, {
          type: "page.translation.getState",
          payload: {},
        });
        return sessionSchema.parse(reply).sessionId;
      } catch (error) {
        // A fresh document has no on-demand receiver yet. This is distinct from a
        // receiver that accepted a message but lost its reply or timed out.
        if (
          error instanceof Error &&
          error.message ===
            "Could not establish connection. Receiving end does not exist."
        )
          return null;
        // An unavailable reply is not evidence that the user closed the lens.
      }
    }
    throw new TranslationStateError("TRANSLATION_PAGE_UNAVAILABLE");
  }

  async toggle(
    tabId: number,
    options: TranslationLensOptions,
  ): Promise<boolean> {
    const { tabs, installer } = this.dependencies;
    const tab = await tabs.get(tabId);
    const installation = await installer.ensureInstalled(tabId, tab.url ?? "");
    if (!["installed", "already_installed"].includes(installation.status))
      throw new Error("Page unavailable.");
    try {
      return activeSchema.parse(
        await this.#send(
          tabId,
          {
            type: "page.translation.toggle",
            payload: options,
          },
          tab.url ?? "",
        ),
      ).active;
    } catch (error) {
      // A lost acknowledgement does not prove the action failed. Reconcile the exact new
      // session, but never replay an ambiguous toggle (which could close the working lens).
      if (
        (await this.getSession(tabId).catch(() => null)) === options.sessionId
      )
        return true;
      throw error;
    }
  }

  async close(tabId: number): Promise<void> {
    try {
      await this.#send(tabId, { type: "page.translation.close", payload: {} });
    } catch {
      // Tab may already be unloaded, closed, or without a mounted lens.
    }
  }

  async openSelection(
    tabId: number,
    frameId: number,
    options: SelectionTranslationPageOptions,
  ): Promise<boolean> {
    const { tabs, installer } = this.dependencies;
    if (!(await tabs.get(tabId)).active) return false;
    const installation = await installer.ensureInstalled(
      tabId,
      options.url,
      false,
      frameId,
    );
    if (!["installed", "already_installed"].includes(installation.status))
      return false;
    const reply = await this.#send(
      tabId,
      { type: "page.translation.selection.open", payload: options },
      options.url,
      frameId,
    );
    return selectionSchema.parse(reply).opened;
  }

  async #send(
    tabId: number,
    command:
      | { type: "page.translation.getState"; payload: Record<string, never> }
      | { type: "page.translation.close"; payload: Record<string, never> }
      | { type: "page.translation.toggle"; payload: TranslationLensOptions }
      | {
          type: "page.translation.selection.open";
          payload: SelectionTranslationPageOptions;
        },
    reinstallUrl?: string,
    frameId = 0,
  ): Promise<unknown> {
    const requestId = this.dependencies.ids.create("translation");
    const message: PageCommand = {
      version: PROTOCOL_VERSION,
      requestId,
      ...command,
    };
    const reply = await sendTabMessageWithTimeout(
      this.dependencies.tabs,
      tabId,
      message,
      {
        frameId,
        timeoutMs: TRANSLATION_PAGE_TIMEOUT_MS,
        timeoutMessage: "Translation page timed out.",
      },
    );
    // An unsupported command did not toggle anything. Never retry a timeout or ambiguous reply.
    if (
      reinstallUrl !== undefined &&
      unsupportedSchema.safeParse(reply).success
    ) {
      await this.dependencies.installer.ensureInstalled(
        tabId,
        reinstallUrl,
        true,
        frameId,
      );
      return this.#send(tabId, command, undefined, frameId);
    }
    if (!isSuccessfulExtensionResponse(reply, requestId)) {
      throw new Error("Translation response mismatch.");
    }
    return reply.data;
  }
}
