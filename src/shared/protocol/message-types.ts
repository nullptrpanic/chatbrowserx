import type {
  TranslationTexts,
  TranslationLensOptions,
} from '../../translation/region-translation';
import type { ReasoningEffort } from '../reasoning-effort';
import type { SelectionTranslationPageOptions } from '../../translation/selection-translation';
import type { CredentialSyncSelection } from '../../providers/provider';
import type { RequestHeadersState } from '../../headers/header-types';

export const PROTOCOL_VERSION = 1 as const;

export interface Message<TType extends string, TPayload> {
  version: typeof PROTOCOL_VERSION;
  requestId: string;
  type: TType;
  payload: TPayload;
}

export type ExtensionMessage =
  | Message<'system.ping', Record<string, never>>
  | Message<'panel.getStateVersion', Record<string, never>>
  | Message<'panel.getSnapshot', { tabId: number; conversationId?: string | undefined }>
  | Message<'panel.getTaskDetails', { taskId: string }>
  | Message<
      'chat.submit',
      {
        tabId: number;
        conversationId?: string | undefined;
        text: string;
        attachmentIds: readonly string[];
        replyTo?: { readonly messageId: string; readonly taskId: string } | undefined;
      }
    >
  | Message<'chat.supplement', { taskId: string; text: string; attachmentIds: readonly string[] }>
  | Message<'conversation.clear', { conversationId: string }>
  | Message<'sandbox.getConsole', Record<string, never>>
  | Message<'settings.get', { providerId?: string | undefined }>
  | Message<'settings.syncProviderToken', CredentialSyncSelection>
  | Message<
      'settings.save',
      {
        providerId?: string | undefined;
        model?: string | undefined;
        reasoningEffort: ReasoningEffort;
        credentialSource?: 'manual' | 'sandbox' | undefined;
        authPath?: string | undefined;
        systemPrompt: string;
        language: 'system' | 'zh-CN' | 'en' | 'ja';
        accessToken?: string | undefined;
        sandboxServer?: string | undefined;
        sandboxToken?: string | undefined;
        clearSandboxToken?: boolean | undefined;
      }
    >
  | Message<'task.getSnapshot', { taskId: string }>
  | Message<'task.pause', { taskId: string }>
  | Message<'task.resume', { taskId: string }>
  | Message<'task.retry', { taskId: string }>
  | Message<'task.cancel', { taskId: string }>
  | Message<'task.clearContext', { taskId: string }>
  | Message<'screenshot.capture', { tabId: number; mode: 'viewport' | 'region' }>
  | Message<'image.preview.open', { tabId: number; attachmentId: string }>
  | Message<'page.features.ensure', { tabId: number }>
  | Message<'translation.toggle', { tabId: number }>
  | Message<'translation.getState', { tabId: number } | { sessionId: string }>
  | Message<'translation.read', TranslationTexts>
  | Message<'translation.cancel', { sessionId: string }>
  | Message<'headers.get', Record<string, never>>
  | Message<'headers.save', RequestHeadersState>;

export interface PanelStateChangedNotification {
  readonly version: typeof PROTOCOL_VERSION;
  readonly type: 'panel.stateChanged';
  readonly stateVersion: number;
}

export interface PanelStreamDraftNotification {
  readonly version: typeof PROTOCOL_VERSION;
  readonly type: 'panel.streamDraft';
  readonly conversationId: string;
  readonly taskId: string;
  readonly runId: string;
  readonly messageId?: string | undefined;
  readonly text?: string | undefined;
  readonly reasoningSummary?: string | undefined;
  readonly done?: boolean | undefined;
}

export interface TranslationStateChangedNotification {
  readonly version: typeof PROTOCOL_VERSION;
  readonly type: 'translation.stateChanged';
  readonly tabId: number;
}

export type PageCommand =
  | Message<'page.ping', Record<string, never>>
  | Message<'page.content.read', Record<string, never>>
  | Message<
      'page.action.perform',
      { action: 'scroll'; target: 'viewport'; deltaX: number; deltaY: number }
    >
  | Message<
      'page.pointer.show',
      {
        x: number;
        y: number;
        fromX: number;
        fromY: number;
        effect: 'move' | 'click' | 'double_click' | 'drag';
      }
    >
  | Message<'page.screenshot.select', Record<string, never>>
  | Message<'page.overlays.setHidden', { hidden: boolean }>
  | Message<
      'page.imagePreview.open',
      { src: string; alt: string; language?: 'zh-CN' | 'en' | 'ja' | undefined }
    >
  | Message<'page.translation.toggle', TranslationLensOptions>
  | Message<'page.translation.selection.open', SelectionTranslationPageOptions>
  | Message<'page.translation.getState', Record<string, never>>
  | Message<'page.translation.close', Record<string, never>>;

export interface ExtensionError {
  code: string;
  message: string;
}

export type ExtensionResponse<TData = unknown> =
  | {
      version: typeof PROTOCOL_VERSION;
      requestId: string;
      ok: true;
      data: TData;
    }
  | {
      version: typeof PROTOCOL_VERSION;
      requestId: string;
      ok: false;
      error: ExtensionError;
    };
