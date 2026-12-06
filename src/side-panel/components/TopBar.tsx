import {
  ArrowLeft,
  History,
  Settings,
  SlidersHorizontal,
  SquarePen,
  SquareTerminal,
  X,
} from 'lucide-react';
import type { RequestHeadersSummary } from '../../headers/header-types';
import type { Translator } from '../../shared/i18n/i18n';
import type { PanelTabContext } from '../../shared/protocol/panel-types';
import { BrandMark } from './BrandMark';
import { ClearConversationButton } from './ClearConversationButton';
import { IconButton } from './IconButton';
import { PageContext } from './PageContext';

export type PanelView = 'conversation' | 'history' | 'settings' | 'headers';
export type SandboxConsoleStatus = 'hidden' | 'checking' | 'connected' | 'unavailable';

export interface TopBarProps {
  readonly view: PanelView;
  readonly connection: 'loading' | 'ready' | 'error';
  readonly tab: PanelTabContext | null;
  readonly t: Translator;
  readonly onNewTask: () => void;
  readonly sandboxConsoleStatus: SandboxConsoleStatus;
  readonly onOpenSandboxConsole: () => Promise<void>;
  readonly canClearConversation: boolean;
  readonly activeConversationId?: string | null | undefined;
  readonly conversationRevision?: number | undefined;
  readonly onClearConversation: (conversationId?: string) => Promise<void>;
  readonly onViewChange: (view: PanelView) => void;
  readonly headersSummary?: RequestHeadersSummary | undefined;
}

/** Renders the compact product navigation and background connection indicator. */
export function TopBar({
  view,
  connection,
  tab,
  t,
  onNewTask,
  sandboxConsoleStatus,
  onOpenSandboxConsole,
  canClearConversation,
  activeConversationId = null,
  conversationRevision,
  onClearConversation,
  onViewChange,
  headersSummary,
}: TopBarProps) {
  const activeHeaderCount = headersSummary?.activeHeaderCount ?? 0;
  const headersPaused = headersSummary?.paused === true;
  const subviewTitleKey =
    view === 'history' ? 'historyTitle' : view === 'headers' ? 'headersTitle' : 'settingsTitle';
  return (
    <header className="top-bar" aria-label={t('brand')}>
      {view === 'conversation' ? (
        tab === null ? (
          <span className="brand-mark" aria-hidden="true">
            <BrandMark size={24} />
          </span>
        ) : (
          <PageContext tab={tab} t={t} />
        )
      ) : (
        <div className="top-bar-subview">
          <IconButton label={t('back')} onClick={() => onViewChange('conversation')}>
            <ArrowLeft size={16} strokeWidth={1.75} />
          </IconButton>
          <span className="top-bar-subview-title">{t(subviewTitleKey)}</span>
        </div>
      )}
      <div className="top-bar-actions">
        {view === 'conversation' &&
        (sandboxConsoleStatus === 'connected' || sandboxConsoleStatus === 'unavailable') ? (
          <IconButton
            className={`sandbox-console-button is-${sandboxConsoleStatus}`}
            label={t('sandboxConsole')}
            disabled={sandboxConsoleStatus === 'unavailable'}
            onClick={() => void onOpenSandboxConsole()}
          >
            <span className="sandbox-console-icon" aria-hidden="true">
              <SquareTerminal size={16} strokeWidth={1.75} />
              {sandboxConsoleStatus === 'unavailable' ? (
                <X className="sandbox-console-error-mark" size={9} strokeWidth={3} />
              ) : null}
            </span>
          </IconButton>
        ) : null}
        {view === 'conversation' ? (
          <>
            {canClearConversation ? (
              <ClearConversationButton
                t={t}
                conversationId={activeConversationId}
                conversationRevision={conversationRevision}
                onClear={onClearConversation}
              />
            ) : null}
            <IconButton label={t('headersTitle')} onClick={() => onViewChange('headers')}>
              <span className="headers-entry-icon" aria-hidden="true">
                <SlidersHorizontal size={16} strokeWidth={1.75} />
                {activeHeaderCount > 0 ? (
                  headersPaused ? (
                    <span className="headers-entry-badge is-paused">Ⅱ</span>
                  ) : (
                    <span className="headers-entry-badge is-active">
                      {activeHeaderCount > 99 ? '99+' : String(activeHeaderCount)}
                    </span>
                  )
                ) : null}
              </span>
            </IconButton>
            <IconButton label={t('newTask')} onClick={onNewTask}>
              <SquarePen size={16} strokeWidth={1.75} />
            </IconButton>
            <IconButton label={t('history')} onClick={() => onViewChange('history')}>
              <History size={16} strokeWidth={1.75} />
            </IconButton>
            <IconButton label={t('settings')} onClick={() => onViewChange('settings')}>
              <Settings size={16} strokeWidth={1.75} />
            </IconButton>
          </>
        ) : null}
        <span
          className={`connection-dot is-${connection}`}
          role="status"
          aria-label={
            connection === 'ready'
              ? t('connected')
              : connection === 'loading'
                ? t('connecting')
                : t('unavailable')
          }
          title={
            connection === 'ready'
              ? t('connected')
              : connection === 'loading'
                ? t('connecting')
                : t('unavailable')
          }
        />
      </div>
    </header>
  );
}
