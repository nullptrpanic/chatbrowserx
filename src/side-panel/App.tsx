import { AlertCircle, KeyRound, RotateCcw } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RequestHeadersState } from '../headers/header-types';
import { ChromeRuntimePort, type RuntimePort } from '../platform/chrome/runtime-port';
import { createTranslator, resolveLanguage } from '../shared/i18n/i18n';
import type { PanelMessage, PanelMessageSourcePage } from '../shared/protocol/panel-types';
import { ChatComposer, type ChatComposerHandle } from './chat/ChatComposer';
import { ConversationView } from './chat/ConversationView';
import {
  createSidePanelAttachmentClient,
  type AttachmentDraftClient,
} from './chat/use-image-draft';
import { AppShell } from './components/AppShell';
import type { PanelView } from './components/TopBar';
import { RequestHeadersView } from './headers/RequestHeadersView';
import { useRequestHeaders } from './headers/use-request-headers';
import { HistoryView } from './history/HistoryView';
import { SettingsView } from './settings/SettingsView';
import {
  createChromePanelEnvironment,
  PanelClient,
  type PanelEnvironment,
} from './state/panel-client';
import { usePanelStore } from './state/use-panel-store';

export interface AppProps {
  readonly runtimePort?: RuntimePort;
  readonly environment?: PanelEnvironment;
  readonly panelClient?: PanelClient;
  readonly attachmentClient?: AttachmentDraftClient;
}

const runningStatuses = new Set(['queued', 'planning']);
const terminalStatuses = new Set(['completed', 'failed', 'cancelled']);

/** Renders the complete conversation-first Side Panel over one durable background client. */
export function App({ runtimePort, environment, panelClient, attachmentClient }: AppProps) {
  const client = useMemo(
    () =>
      panelClient ??
      new PanelClient(
        runtimePort ?? new ChromeRuntimePort(),
        environment ?? createChromePanelEnvironment(),
      ),
    [environment, panelClient, runtimePort],
  );
  const attachments = useMemo(
    () => attachmentClient ?? createSidePanelAttachmentClient(),
    [attachmentClient],
  );
  const state = usePanelStore(client);
  const [view, setView] = useState<PanelView>('conversation');
  const composerRef = useRef<ChatComposerHandle | null>(null);
  const draftTextRef = useRef('');
  const [replyTarget, setReplyTarget] = useState<PanelMessage | null>(null);
  const snapshot = state.snapshot;
  const language = resolveLanguage(snapshot?.settings.language ?? 'system', navigator.language);
  const t = useMemo(() => createTranslator(language), [language]);
  const running =
    snapshot?.task !== null &&
    snapshot?.task !== undefined &&
    runningStatuses.has(snapshot.task.status);
  const taskLocked =
    (snapshot?.task !== null &&
      snapshot?.task !== undefined &&
      !terminalStatuses.has(snapshot.task.status)) ||
    (snapshot?.conversations.some(
      (conversation) =>
        conversation.taskStatus !== null && !terminalStatuses.has(conversation.taskStatus),
    ) ??
      false);
  const loadSettings = useCallback(
    (providerId?: string) => client.getSettings(providerId),
    [client],
  );
  const loadRequestHeaders = useCallback(() => client.getRequestHeaders(), [client]);
  const saveRequestHeaders = useCallback(
    (next: RequestHeadersState) => client.saveRequestHeaders(next),
    [client],
  );
  const headersController = useRequestHeaders({
    active: view === 'headers' && snapshot !== null,
    stateVersion: snapshot?.stateVersion,
    onLoad: loadRequestHeaders,
    onSave: saveRequestHeaders,
  });
  const handleDraftTextChange = useCallback((value: string) => {
    draftTextRef.current = value;
  }, []);
  const handleSuggestion = useCallback((value: string) => {
    draftTextRef.current = value;
    composerRef.current?.setText(value);
  }, []);
  const handleOpenImagePreview = useCallback(
    (attachmentId: string) => client.openImagePreview(attachmentId),
    [client],
  );
  const handleOpenSourcePage = useCallback(
    (source: PanelMessageSourcePage) => client.openSourcePage(source),
    [client],
  );
  const handleLoadTaskDetails = useCallback(
    (taskId: string) => client.loadTaskDetails(taskId),
    [client],
  );
  const handlePauseTask = useCallback(() => void client.pauseTask(), [client]);
  const handleResumeTask = useCallback(() => void client.resumeTask(), [client]);
  const handleRetryTask = useCallback(() => void client.retryTask(), [client]);
  const handleCancelTask = useCallback(() => void client.cancelTask(), [client]);
  const handleClearTaskContext = useCallback(
    (taskId: string) => client.clearTaskContext(taskId),
    [client],
  );
  const handleCancelReply = useCallback(() => setReplyTarget(null), []);
  const handleOpenSettings = useCallback(() => setView('settings'), []);
  const sandboxConfigured = (snapshot?.settings.sandboxServer?.trim().length ?? 0) > 0;
  const activeProvider = snapshot?.settings.providers?.find(
    (provider) => provider.id === snapshot.settings.providerId,
  );
  const activeSupportsSandboxSync = activeProvider?.supportsSandboxSync ?? true;
  const activeCredentialKind = activeProvider?.credentialKind ?? 'access_token';
  const authenticationConfigured =
    activeSupportsSandboxSync && snapshot?.settings.credentialSource === 'sandbox'
      ? sandboxConfigured && snapshot.settings.hasSandboxToken === true
      : snapshot?.settings.hasAccessToken === true;

  useEffect(() => {
    if (taskLocked) setReplyTarget(null);
  }, [taskLocked]);

  useLayoutEffect(() => {
    draftTextRef.current = '';
    setReplyTarget(null);
  }, [state.conversationRevision]);

  /** Starts a clean local conversation draft and returns to the main conversation view. */
  function newTask(): void {
    client.newConversation();
    setView('conversation');
  }

  return (
    <AppShell
      view={view}
      connection={
        state.status === 'ready' ? 'ready' : state.status === 'error' ? 'error' : 'loading'
      }
      tab={snapshot?.tab ?? null}
      t={t}
      onNewTask={newTask}
      sandboxConsoleStatus={sandboxConfigured ? state.sandboxConsoleStatus : 'hidden'}
      onOpenSandboxConsole={() => client.openSandboxConsole()}
      canClearConversation={snapshot?.conversation !== null && snapshot?.conversation !== undefined}
      activeConversationId={snapshot?.conversation?.id ?? null}
      conversationRevision={state.conversationRevision}
      onClearConversation={(conversationId) => {
        setReplyTarget(null);
        return client.clearActiveConversation(conversationId);
      }}
      onViewChange={setView}
      headersSummary={snapshot?.headers}
    >
      {state.status === 'loading' && snapshot === null ? (
        <div className="panel-loading" role="status">
          <span className="loading-spinner" aria-hidden="true" />
          {t('connecting')}
        </div>
      ) : null}
      {state.status === 'error' && snapshot === null ? (
        <section className="connection-error" role="alert">
          <AlertCircle size={22} />
          <h1>{t('unavailable')}</h1>
          <button type="button" className="secondary-button" onClick={() => void client.refresh()}>
            <RotateCcw size={14} /> {t('retryConnection')}
          </button>
        </section>
      ) : null}
      {snapshot !== null && view === 'conversation' ? (
        <div className="conversation-layout">
          <div className="conversation-content">
            {!snapshot.tab.supported ? (
              <section className="unsupported-card">
                <AlertCircle size={18} />
                <p>{t('pageUnsupported')}</p>
              </section>
            ) : null}
            {!authenticationConfigured ? (
              <section className="auth-card">
                <KeyRound size={18} />
                <div>
                  <p>
                    {t(activeCredentialKind === 'api_key' ? 'apiKeyMissing' : 'accessTokenMissing')}
                  </p>
                  <button type="button" onClick={() => setView('settings')}>
                    {t('openSettings')}
                  </button>
                </div>
              </section>
            ) : null}
            <ConversationView
              messages={snapshot.messages}
              tasks={snapshot.tasks}
              task={snapshot.task}
              attachments={attachments}
              t={t}
              onSuggestion={handleSuggestion}
              onOpenImagePreview={handleOpenImagePreview}
              onOpenSourcePage={handleOpenSourcePage}
              onLoadTaskDetails={handleLoadTaskDetails}
              onPause={handlePauseTask}
              onResume={handleResumeTask}
              onRetry={handleRetryTask}
              onCancel={handleCancelTask}
              onClearTaskContext={handleClearTaskContext}
              onReply={taskLocked ? undefined : setReplyTarget}
              replyTargetId={replyTarget?.id ?? null}
            />
          </div>
          <ChatComposer
            key={state.conversationRevision}
            composerRef={composerRef}
            initialText={draftTextRef.current}
            onTextChange={handleDraftTextChange}
            client={client}
            attachments={attachments}
            running={running}
            taskLocked={taskLocked}
            hasToken={authenticationConfigured}
            regionTranslationActive={state.regionTranslationActive}
            t={t}
            onDraftSent={() => {
              if (client.getSnapshot().conversationRevision !== state.conversationRevision) return;
              draftTextRef.current = '';
              setReplyTarget((current) => (current?.id === replyTarget?.id ? null : current));
            }}
            replyTarget={replyTarget}
            onCancelReply={handleCancelReply}
            onOpenSettings={handleOpenSettings}
          />
        </div>
      ) : null}
      {snapshot !== null && view === 'history' ? (
        <HistoryView
          conversations={snapshot.conversations}
          activeId={snapshot.conversation?.id ?? null}
          conversationRevision={state.conversationRevision}
          t={t}
          onSelect={(id) => {
            setReplyTarget(null);
            void client.selectConversation(id).then(() => setView('conversation'));
          }}
          onNew={newTask}
          onClear={(conversationId) => {
            setReplyTarget(null);
            return client.clearActiveConversation(conversationId);
          }}
          onDelete={(id) => client.deleteConversation(id)}
        />
      ) : null}
      {snapshot !== null && view === 'settings' ? (
        <SettingsView
          settings={snapshot.settings}
          t={t}
          onLoad={loadSettings}
          onSave={(input) => client.saveSettings(input)}
          onSyncToken={(selection) => client.syncProviderToken(selection)}
        />
      ) : null}
      {snapshot !== null && view === 'headers' ? (
        <RequestHeadersView
          controller={headersController}
          currentPageUrl={snapshot.tab.url}
          t={t}
        />
      ) : null}
    </AppShell>
  );
}
