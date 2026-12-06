import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { IMAGE_POLICY } from '../../attachments/attachment-policy';
import { ImagePreviewOverlay } from '../../page/image-preview/ImagePreviewOverlay';
import { IndexedDbAttachmentRepository } from '../../persistence/attachment-repository';
import { openChatBrowserDatabase } from '../../persistence/open-database';
import { ChromeSettingsStore, DEFAULT_APP_SETTINGS } from '../../persistence/settings-store';
import { createTranslator, resolveLanguage, type ResolvedLanguage } from '../../shared/i18n/i18n';

const acceptedMimeTypes = new Set<string>(IMAGE_POLICY.acceptedMimeTypes);

function readAttachmentIdFromHash(hash: string): string | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (raw.length === 0 || raw.length > 512) return null;
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded.length > 0 && decoded.length <= 256 ? decoded : null;
  } catch {
    return null;
  }
}

function closePreviewTab(): void {
  if (typeof chrome !== 'undefined' && typeof chrome.tabs?.getCurrent === 'function') {
    void chrome.tabs
      .getCurrent()
      .then((tab) => {
        if (tab?.id !== undefined) return chrome.tabs.remove(tab.id);
        window.close();
      })
      .catch(() => {
        window.close();
      });
    return;
  }
  window.close();
}

function ImagePreviewTabApp() {
  const [language, setLanguage] = useState<ResolvedLanguage>(() =>
    resolveLanguage('system', window.navigator.language),
  );
  const [image, setImage] = useState<{ readonly src: string; readonly alt: string } | null>(null);
  const [missing, setMissing] = useState(false);
  const t = useMemo(() => createTranslator(language), [language]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') closePreviewTab();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, []);

  useEffect(() => {
    let active = true;
    void new ChromeSettingsStore()
      .get()
      .catch(() => DEFAULT_APP_SETTINGS)
      .then((settings) => {
        if (!active) return;
        setLanguage(resolveLanguage(settings.language, window.navigator.language));
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const attachmentId = readAttachmentIdFromHash(window.location.hash);
    if (attachmentId === null) {
      setMissing(true);
      return;
    }
    let active = true;
    let objectUrl: string | null = null;
    void openChatBrowserDatabase()
      .then(async (database) => {
        try {
          return await new IndexedDbAttachmentRepository(database).get(attachmentId);
        } finally {
          database.close();
        }
      })
      .then((record) => {
        if (!active) return;
        const mimeType = record?.mimeType.toLowerCase() ?? '';
        const blobType = record?.blob.type.toLowerCase() ?? '';
        if (
          record === undefined ||
          !acceptedMimeTypes.has(mimeType) ||
          record.byteSize <= 0 ||
          record.byteSize > IMAGE_POLICY.maxBytesPerImage ||
          record.byteSize !== record.blob.size ||
          (blobType.length > 0 && blobType !== mimeType)
        ) {
          setMissing(true);
          return;
        }
        objectUrl = URL.createObjectURL(record.blob);
        const alt = (record.fileName ?? '').trim().slice(0, 500);
        setImage({ src: objectUrl, alt });
      })
      .catch(() => {
        if (active) setMissing(true);
      });
    return () => {
      active = false;
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl);
    };
  }, []);

  useEffect(() => {
    document.title = image !== null && image.alt.length > 0 ? image.alt : t('imagePreviewDialog');
  }, [image, t]);

  if (image !== null) {
    return (
      <ImagePreviewOverlay
        src={image.src}
        alt={image.alt.length > 0 ? image.alt : t('imagePreviewDialog')}
        language={language}
        view={window}
        onClose={closePreviewTab}
      />
    );
  }

  if (missing) {
    return (
      <main
        style={{
          display: 'grid',
          height: '100vh',
          placeItems: 'center',
          color: '#cbd5e1',
          font: '13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        }}
      >
        <p>{t('imagePreviewUnavailable')}</p>
      </main>
    );
  }

  return null;
}

const root = document.getElementById('root');
if (root !== null) {
  createRoot(root).render(<ImagePreviewTabApp />);
}
