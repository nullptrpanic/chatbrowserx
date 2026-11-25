import { handlePageCommand } from '../page/browser-command-handler';
import { PROTOCOL_VERSION } from '../shared/protocol/message-types';
import { destroyVirtualPointer } from '../page/browser/mount-virtual-pointer';
import { closePageImagePreview } from '../page/image-preview/mount-image-preview';
import { closeScreenshotOverlay } from '../page/screenshot/mount-screenshot-overlay';
import { closeTranslationLens } from '../page/translation/mount-translation-lens';
import { closeSelectionTranslation } from '../page/translation/mount-selection-translation';

interface PageContentGlobal {
  __chatBrowserXPageCommandsV1__?:
    | boolean
    | {
        readonly listener: Parameters<typeof chrome.runtime.onMessage.addListener>[0];
        readonly disposeAll?: (() => void) | undefined;
        readonly disposeSelection?: (() => void) | undefined;
        readonly disposeTranslation?: (() => void) | undefined;
      };
}

function isPageCommandMessage(message: unknown): boolean {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    typeof message.type === 'string' &&
    message.type.startsWith('page.')
  );
}

function safeRequestId(message: unknown): string {
  if (typeof message !== 'object' || message === null || !('requestId' in message)) {
    return 'invalid';
  }
  const { requestId } = message;
  return typeof requestId === 'string' &&
    requestId.length > 0 &&
    requestId.length <= 128 &&
    /^[A-Za-z0-9._:-]+$/.test(requestId)
    ? requestId
    : 'invalid';
}

const pageGlobal = globalThis as PageContentGlobal;
const previous = pageGlobal.__chatBrowserXPageCommandsV1__;

if (typeof previous === 'object') {
  try {
    chrome.runtime.onMessage.removeListener(previous.listener);
  } catch {
    // A listener from the previous extension context may already be detached.
  }
  try {
    if (previous.disposeAll) {
      previous.disposeAll();
    } else {
      previous.disposeSelection?.();
      previous.disposeTranslation?.();
    }
  } catch {
    // Reinstallation must continue even if the previous context can no longer clean itself up.
  }
}

for (const overlay of document.querySelectorAll('[data-chatbrowserx-overlay]')) {
  overlay.remove();
}

const listener: Parameters<typeof chrome.runtime.onMessage.addListener>[0] = (
  message,
  _sender,
  sendResponse,
) => {
  if (!isPageCommandMessage(message)) return false;
  void handlePageCommand(message)
    .then(sendResponse)
    .catch(() => {
      sendResponse({
        version: PROTOCOL_VERSION,
        requestId: safeRequestId(message),
        ok: false,
        error: {
          code: 'PAGE_COMMAND_FAILED',
          message: 'Page command could not be completed.',
        },
      });
    });
  return true;
};
chrome.runtime.onMessage.addListener(listener);
pageGlobal.__chatBrowserXPageCommandsV1__ = {
  listener,
  disposeAll: () => {
    closeSelectionTranslation();
    closeTranslationLens();
    closeScreenshotOverlay();
    closePageImagePreview();
    destroyVirtualPointer();
  },
};
