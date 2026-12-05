import type { ReactNode } from 'react';
import type { RequestHeadersSummary } from '../../headers/header-types';
import type { Translator } from '../../shared/i18n/i18n';
import type { PanelTabContext } from '../../shared/protocol/panel-types';
import { TopBar, type PanelView, type SandboxConsoleStatus } from './TopBar';

export interface AppShellProps {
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
  readonly children: ReactNode;
}

/** Composes the fixed Side Panel chrome around one replaceable main content view. */
export function AppShell({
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
  children,
}: AppShellProps) {
  return (
    <main className="app-shell">
      <TopBar
        view={view}
        connection={connection}
        tab={tab}
        t={t}
        onNewTask={onNewTask}
        sandboxConsoleStatus={sandboxConsoleStatus}
        onOpenSandboxConsole={onOpenSandboxConsole}
        canClearConversation={canClearConversation}
        activeConversationId={activeConversationId}
        conversationRevision={conversationRevision}
        onClearConversation={onClearConversation}
        onViewChange={onViewChange}
        headersSummary={headersSummary}
      />
      <div className={`panel-view panel-view-${view}`}>{children}</div>
    </main>
  );
}
