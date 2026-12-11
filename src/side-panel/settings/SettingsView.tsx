import { Save } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { CredentialSyncSelection, CredentialSyncStatus } from '../../providers/provider';
import type { Translator } from '../../shared/i18n/i18n';
import type {
  PanelEditableSettings,
  PanelSettingsSnapshot,
} from '../../shared/protocol/panel-types';
import type { SavePanelSettingsInput } from '../../tasks/panel-service';
import { SelectMenu } from '../components/SelectMenu';
import { SecretField } from './SecretField';

export interface SettingsViewProps {
  readonly settings: PanelSettingsSnapshot;
  readonly t: Translator;
  readonly onLoad: (providerId?: string) => Promise<PanelEditableSettings>;
  readonly onSave: (input: SavePanelSettingsInput) => Promise<unknown>;
  readonly onSyncToken: (selection: CredentialSyncSelection) => Promise<CredentialSyncStatus>;
}

const EFFORT_SORT_ORDER: Readonly<Record<string, number>> = Object.freeze({
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
});

function discoveredEffortsForEndpoint(
  models: NonNullable<PanelEditableSettings['models']>,
): string[] | undefined {
  const unique = new Set<string>();
  for (const item of models) {
    for (const effort of item.reasoningEfforts) {
      const normalized = effort.trim();
      if (normalized) unique.add(normalized);
    }
  }
  if (unique.size === 0) return undefined;
  return [...unique].sort((left, right) => {
    const rankDiff =
      (EFFORT_SORT_ORDER[left.toLowerCase()] ?? 99) -
      (EFFORT_SORT_ORDER[right.toLowerCase()] ?? 99);
    return rankDiff !== 0 ? rankDiff : left.localeCompare(right);
  });
}

function isValidSandboxServerUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Renders registered provider settings plus the optional Sandbox connection. */
export function SettingsView({ settings, t, onLoad, onSave, onSyncToken }: SettingsViewProps) {
  const [providerId, setProviderId] = useState(settings.providerId ?? '');
  const providers = settings.providers ?? [];
  const [activeTab, setActiveTab] = useState<'general' | 'sandbox'>('general');
  const [model, setModel] = useState(settings.model);
  const [editingCustomModel, setEditingCustomModel] = useState(false);
  const [reasoningEffort, setReasoningEffort] = useState(settings.reasoningEffort);
  const [systemPrompt, setSystemPrompt] = useState(settings.systemPrompt);
  const [language, setLanguage] = useState(settings.language);
  const [accessToken, setAccessToken] = useState('');
  const [hasStoredToken, setHasStoredToken] = useState(settings.hasAccessToken);
  const [credentialSource, setCredentialSource] = useState(settings.credentialSource ?? 'manual');
  const [authPath, setAuthPath] = useState(settings.authPath ?? '');
  const [models, setModels] = useState<NonNullable<PanelEditableSettings['models']>>([]);
  const [modelDiscoveryFailed, setModelDiscoveryFailed] = useState(false);
  const [sandboxServer, setSandboxServer] = useState(settings.sandboxServer ?? '');
  const [sandboxToken, setSandboxToken] = useState('');
  const [hasStoredSandboxToken, setHasStoredSandboxToken] = useState(
    settings.hasSandboxToken ?? false,
  );
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [loadFailed, setLoadFailed] = useState(false);
  const [syncResult, setSyncResult] = useState<{
    readonly status: CredentialSyncStatus | 'syncing';
    readonly snapshot?: PanelSettingsSnapshot;
  } | null>(null);
  const syncRequest = useRef(0);
  const loadRequest = useRef(0);
  const accessTokenDirty = useRef(false);
  const sandboxTokenDirty = useRef(false);
  const pendingOwnSaveProvider = useRef<string | null>(null);
  const prevSettingsProviderId = useRef(settings.providerId ?? '');
  const prevSettingsSandboxServer = useRef(settings.sandboxServer ?? '');
  const mountedRef = useRef(true);
  const selectedProvider = providers.find((provider) => provider.id === providerId);
  const supportsSandboxSync = selectedProvider?.supportsSandboxSync ?? true;
  const credentialKind = selectedProvider?.credentialKind ?? 'access_token';
  const modelInputKind = selectedProvider?.modelInputKind ?? 'select';
  const effectiveCredentialSource = supportsSandboxSync ? credentialSource : 'manual';
  const visibleModelIds = [
    ...new Set(models.filter((item) => !item.hidden).map((item) => item.id)),
  ];
  const customModel =
    modelInputKind === 'endpoint' || editingCustomModel || !visibleModelIds.includes(model);
  const supportedEfforts =
    models.find((item) => item.id === model)?.reasoningEfforts ??
    (modelInputKind === 'endpoint' ? discoveredEffortsForEndpoint(models) : undefined);
  const savedCredential =
    supportsSandboxSync &&
    settings.credentialSource === 'sandbox' &&
    providerId === (settings.providerId ?? '') &&
    authPath.trim() === (settings.authPath ?? '');
  const localSyncStatus =
    !syncResult?.snapshot || syncResult.snapshot === settings ? syncResult?.status : undefined;
  const syncStatus =
    localSyncStatus ?? (savedCredential ? settings.credentialSyncStatus : undefined) ?? 'idle';

  useEffect(() => {
    const nextProviderId = settings.providerId ?? '';
    const nextSandboxServer = settings.sandboxServer ?? '';
    const providerChanged = nextProviderId !== prevSettingsProviderId.current;
    const sandboxServerChanged = nextSandboxServer !== prevSettingsSandboxServer.current;
    prevSettingsProviderId.current = nextProviderId;
    prevSettingsSandboxServer.current = nextSandboxServer;

    setProviderId(nextProviderId);
    setModel(settings.model);
    setEditingCustomModel(false);
    setReasoningEffort(settings.reasoningEffort);
    setSystemPrompt(settings.systemPrompt);
    setLanguage(settings.language);
    setCredentialSource(settings.credentialSource ?? 'manual');
    setAuthPath(settings.authPath ?? '');
    setSandboxServer(nextSandboxServer);
    setHasStoredToken(settings.hasAccessToken);
    setHasStoredSandboxToken(settings.hasSandboxToken ?? false);

    if (sandboxServerChanged) {
      sandboxTokenDirty.current = false;
      setSandboxToken('');
    }
    if (providerChanged) {
      const isOwnSave = pendingOwnSaveProvider.current === nextProviderId;
      if (isOwnSave) {
        pendingOwnSaveProvider.current = null;
      } else {
        accessTokenDirty.current = false;
        setAccessToken('');
        setModels([]);
        setModelDiscoveryFailed(false);
        syncRequest.current++;
        setSyncResult(null);
        const request = ++loadRequest.current;
        void onLoad(nextProviderId || undefined)
          .then((loaded) => {
            if (!mountedRef.current || request !== loadRequest.current) return;
            if (nextProviderId && loaded.providerId && loaded.providerId !== nextProviderId) return;
            setLoadFailed(false);
            if (!accessTokenDirty.current) setAccessToken(loaded.accessToken);
            if (loaded.hasAccessToken !== undefined) setHasStoredToken(loaded.hasAccessToken);
            setModels(loaded.models ?? []);
            setModelDiscoveryFailed(loaded.modelDiscoveryFailed ?? false);
            if (!sandboxTokenDirty.current) setSandboxToken(loaded.sandboxToken ?? '');
          })
          .catch(() => {
            if (mountedRef.current && request === loadRequest.current) setLoadFailed(true);
          });
      }
    }
  }, [
    onLoad,
    settings.providerId,
    settings.credentialSource,
    settings.authPath,
    settings.hasAccessToken,
    settings.hasSandboxToken,
    settings.language,
    settings.model,
    settings.reasoningEffort,
    settings.sandboxServer,
    settings.systemPrompt,
  ]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    const request = ++loadRequest.current;
    void onLoad()
      .then((loaded) => {
        if (!active || request !== loadRequest.current) return;
        setLoadFailed(false);
        if (!accessTokenDirty.current) setAccessToken(loaded.accessToken);
        if (loaded.hasAccessToken !== undefined) setHasStoredToken(loaded.hasAccessToken);
        setModels(loaded.models ?? []);
        setModelDiscoveryFailed(loaded.modelDiscoveryFailed ?? false);
        if (!sandboxTokenDirty.current) setSandboxToken(loaded.sandboxToken ?? '');
      })
      .catch(() => {
        if (active && request === loadRequest.current) setLoadFailed(true);
      });
    return () => {
      active = false;
    };
  }, [onLoad]);

  function clearSyncResult(): void {
    syncRequest.current++;
    setSyncResult(null);
  }

  function selectModel(value: string): void {
    setModel(value);
    const selected = models.find((item) => item.id === value);
    if (selected) setReasoningEffort(selected.defaultReasoningEffort);
  }

  async function syncToken(): Promise<void> {
    const request = ++syncRequest.current;
    setSyncResult({ status: 'syncing' });
    const result = await onSyncToken({
      ...(providerId ? { providerId } : {}),
      authPath: authPath.trim(),
    }).catch(() => 'failed' as const);
    if (request === syncRequest.current) {
      // For saved settings, subsequent settings snapshots own the latest status.
      setSyncResult({ status: result, ...(savedCredential ? { snapshot: settings } : {}) });
    }
  }

  /** Validates fields across all tabs, persists changes, and refreshes model metadata separately. */
  async function save(): Promise<void> {
    const trimmedModel = model.trim();
    const trimmedReasoningEffort = reasoningEffort.trim();
    const trimmedAuthPath = supportsSandboxSync ? authPath.trim() : '';
    const trimmedSandboxServer = sandboxServer.trim();

    if (
      trimmedModel.length === 0 ||
      trimmedReasoningEffort.length === 0 ||
      (effectiveCredentialSource === 'sandbox' && trimmedAuthPath.length === 0)
    ) {
      setActiveTab('general');
      setStatus('error');
      return;
    }
    if (trimmedSandboxServer.length > 0 && !isValidSandboxServerUrl(trimmedSandboxServer)) {
      setActiveTab('sandbox');
      setStatus('error');
      return;
    }

    setLoadFailed(false);
    setStatus('saving');
    const trimmedAccessToken = accessToken.trim();
    const trimmedSandboxToken = sandboxToken.trim();
    const input: SavePanelSettingsInput = {
      ...(providerId ? { providerId } : {}),
      model: trimmedModel,
      reasoningEffort: trimmedReasoningEffort,
      systemPrompt,
      language,
      credentialSource: effectiveCredentialSource,
      authPath: trimmedAuthPath,
      sandboxServer: trimmedSandboxServer,
      ...(effectiveCredentialSource === 'manual' &&
      accessTokenDirty.current &&
      trimmedAccessToken.length > 0
        ? { accessToken: trimmedAccessToken }
        : {}),
      ...(sandboxTokenDirty.current && trimmedSandboxToken.length > 0
        ? { sandboxToken: trimmedSandboxToken }
        : sandboxTokenDirty.current &&
            trimmedSandboxToken.length === 0 &&
            (settings.hasSandboxToken === true || hasStoredSandboxToken)
          ? { clearSandboxToken: true }
          : {}),
    };
    pendingOwnSaveProvider.current = providerId || prevSettingsProviderId.current;
    try {
      await onSave(input);
    } catch {
      pendingOwnSaveProvider.current = null;
      if (mountedRef.current) setStatus('error');
      return;
    }
    if (!mountedRef.current) return;
    accessTokenDirty.current = false;
    sandboxTokenDirty.current = false;
    clearSyncResult();
    setStatus('saved');
    const request = ++loadRequest.current;
    try {
      const loaded = await onLoad(providerId || undefined);
      if (!mountedRef.current || request !== loadRequest.current) return;
      if (!accessTokenDirty.current && loaded.accessToken.length > 0) {
        setAccessToken(loaded.accessToken);
      }
      if (loaded.hasAccessToken !== undefined) setHasStoredToken(loaded.hasAccessToken);
      if (loaded.sandboxToken !== undefined) {
        if (!sandboxTokenDirty.current && loaded.sandboxToken.length > 0) {
          setSandboxToken(loaded.sandboxToken);
        }
        setHasStoredSandboxToken(loaded.sandboxToken.trim().length > 0);
      }
      setModels(loaded.models ?? []);
      setModelDiscoveryFailed(loaded.modelDiscoveryFailed ?? false);
    } catch {
      if (mountedRef.current && request === loadRequest.current) setModelDiscoveryFailed(true);
    }
  }

  return (
    <section className="settings-view" aria-labelledby="settings-title">
      <div className="view-heading">
        <div>
          <span className="eyebrow">ChatBrowserX</span>
          <h1 id="settings-title">{t('settingsTitle')}</h1>
        </div>
      </div>
      <form
        className="settings-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="settings-tabs" role="tablist" aria-label={t('settingsTitle')}>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'general'}
            aria-controls="general-settings-panel"
            className={activeTab === 'general' ? 'is-active' : undefined}
            onClick={() => setActiveTab('general')}
          >
            {t('settingsGeneralTab')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'sandbox'}
            aria-controls="sandbox-settings-panel"
            className={activeTab === 'sandbox' ? 'is-active' : undefined}
            onClick={() => setActiveTab('sandbox')}
          >
            {t('settingsSandboxTab')}
          </button>
        </div>
        {activeTab === 'general' ? (
          <div id="general-settings-panel" className="settings-tab-panel" role="tabpanel">
            {providers.length > 1 ? (
              <div className="form-field">
                <label id="model-provider-label" htmlFor="model-provider">
                  {t('modelProvider')}
                </label>
                <SelectMenu
                  id="model-provider"
                  variant="field"
                  labelledBy="model-provider-label"
                  value={providerId}
                  options={providers.map((provider) => ({
                    value: provider.id,
                    label: provider.name,
                  }))}
                  onChange={(nextProviderId) => {
                    const selected = providers.find((provider) => provider.id === nextProviderId);
                    if (!selected) return;
                    const targetSupportsSandbox = selected.supportsSandboxSync ?? true;
                    const matchesSaved = selected.id === (settings.providerId ?? '');
                    setProviderId(selected.id);
                    setModel(matchesSaved ? settings.model : selected.defaults.model);
                    setEditingCustomModel(false);
                    setReasoningEffort(
                      matchesSaved ? settings.reasoningEffort : selected.defaults.reasoningEffort,
                    );
                    setAuthPath(
                      targetSupportsSandbox
                        ? matchesSaved
                          ? (settings.authPath ?? selected.defaults.authPath)
                          : selected.defaults.authPath
                        : '',
                    );
                    setCredentialSource(
                      targetSupportsSandbox && matchesSaved
                        ? (settings.credentialSource ?? 'manual')
                        : 'manual',
                    );
                    accessTokenDirty.current = false;
                    setAccessToken('');
                    setHasStoredToken(matchesSaved ? settings.hasAccessToken : false);
                    setModels([]);
                    setModelDiscoveryFailed(false);
                    clearSyncResult();

                    const request = ++loadRequest.current;
                    void onLoad(selected.id)
                      .then((loaded) => {
                        if (!mountedRef.current || request !== loadRequest.current) return;
                        if (loaded.providerId !== selected.id) return;
                        setLoadFailed(false);
                        if (!accessTokenDirty.current) setAccessToken(loaded.accessToken);
                        if (loaded.hasAccessToken !== undefined) {
                          setHasStoredToken(loaded.hasAccessToken);
                        }
                        setModels(loaded.models ?? []);
                        const hasCredential =
                          loaded.hasAccessToken === true || loaded.credentialSource === 'sandbox';
                        setModelDiscoveryFailed(
                          Boolean(loaded.modelDiscoveryFailed) && hasCredential,
                        );
                      })
                      .catch(() => {
                        if (mountedRef.current && request === loadRequest.current) {
                          setModelDiscoveryFailed(false);
                        }
                      });
                  }}
                />
              </div>
            ) : null}
            {supportsSandboxSync ? (
              <fieldset className="form-field credential-source">
                <legend>{t('credentialSource')}</legend>
                <label>
                  <input
                    type="radio"
                    name="credential-source"
                    checked={effectiveCredentialSource === 'sandbox'}
                    onChange={() => {
                      setCredentialSource('sandbox');
                      clearSyncResult();
                    }}
                  />
                  {t('credentialSandbox')}
                </label>
                <label>
                  <input
                    type="radio"
                    name="credential-source"
                    checked={effectiveCredentialSource === 'manual'}
                    onChange={() => {
                      setCredentialSource('manual');
                      clearSyncResult();
                    }}
                  />
                  {t('credentialManual')}
                </label>
              </fieldset>
            ) : null}
            {effectiveCredentialSource === 'sandbox' ? (
              <div className="form-field">
                <label className="form-field" htmlFor="provider-auth-path">
                  <span>{t('credentialPath')}</span>
                  <input
                    id="provider-auth-path"
                    aria-label={t('credentialPath')}
                    value={authPath}
                    required
                    maxLength={4096}
                    spellCheck={false}
                    onChange={(event) => {
                      setAuthPath(event.target.value);
                      clearSyncResult();
                    }}
                  />
                  <small>{t('credentialSandboxHint')}</small>
                </label>
                <div className="credential-sync-actions">
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={syncStatus === 'syncing' || status === 'saving'}
                    onClick={() => void syncToken()}
                  >
                    {t('credentialSyncToken')}
                  </button>
                  <small className={`credential-sync-status is-${syncStatus}`} role="status">
                    {syncStatus === 'syncing'
                      ? t('credentialSyncing')
                      : syncStatus === 'synced'
                        ? t('credentialSynced')
                        : syncStatus === 'failed'
                          ? t('credentialSyncFailed')
                          : ''}
                  </small>
                </div>
              </div>
            ) : (
              <SecretField
                id="provider-access-token"
                label={t(credentialKind === 'api_key' ? 'providerApiKey' : 'providerToken')}
                hint={
                  hasStoredToken
                    ? t('tokenStored')
                    : t(credentialKind === 'api_key' ? 'providerApiKeyHint' : 'providerToken')
                }
                value={accessToken}
                onChange={(value) => {
                  accessTokenDirty.current = true;
                  setAccessToken(value);
                }}
                t={t}
              />
            )}
            {modelInputKind === 'endpoint' ? (
              <div className="form-field">
                <label htmlFor="custom-model">{t('modelEndpoint')}</label>
                <input
                  id="custom-model"
                  value={model}
                  required
                  maxLength={256}
                  spellCheck={false}
                  placeholder={t('modelEndpointPlaceholder')}
                  list={visibleModelIds.length > 0 ? 'provider-model-suggestions' : undefined}
                  onChange={(event) => {
                    setEditingCustomModel(true);
                    selectModel(event.target.value);
                  }}
                />
                {visibleModelIds.length > 0 ? (
                  <datalist id="provider-model-suggestions">
                    {visibleModelIds.map((id) => (
                      <option key={id} value={id} />
                    ))}
                  </datalist>
                ) : null}
              </div>
            ) : (
              <>
                {visibleModelIds.length > 0 ? (
                  <div className="form-field">
                    <label id="model-label" htmlFor="model">
                      {t('model')}
                    </label>
                    <SelectMenu
                      id="model"
                      variant="field"
                      labelledBy="model-label"
                      value={customModel ? '' : model}
                      options={[
                        ...visibleModelIds.map((id) => ({ value: id, label: id })),
                        { value: '', label: t('customModelOption') },
                      ]}
                      onChange={(value) => {
                        setEditingCustomModel(value === '');
                        if (value) selectModel(value);
                      }}
                    />
                  </div>
                ) : null}
                {visibleModelIds.length === 0 || customModel ? (
                  <label className="form-field" htmlFor="custom-model">
                    <span>{t(visibleModelIds.length === 0 ? 'model' : 'customModel')}</span>
                    <input
                      id="custom-model"
                      value={model}
                      required
                      maxLength={256}
                      spellCheck={false}
                      onChange={(event) => {
                        setEditingCustomModel(true);
                        selectModel(event.target.value);
                      }}
                    />
                  </label>
                ) : null}
              </>
            )}
            {modelDiscoveryFailed ? (
              <div className="form-field">
                <small role="status">{t('modelDiscoveryFailed')}</small>
              </div>
            ) : null}
            <div className="form-field">
              <label id="reasoning-effort-label" htmlFor="reasoning-effort">
                {t('reasoningEffort')}
              </label>
              {supportedEfforts?.length ? (
                <SelectMenu
                  id="reasoning-effort"
                  variant="field"
                  labelledBy="reasoning-effort-label"
                  value={reasoningEffort}
                  options={[...new Set([...supportedEfforts, reasoningEffort])].map((effort) => ({
                    value: effort,
                    label: effort,
                  }))}
                  onChange={(value) => setReasoningEffort(value)}
                />
              ) : (
                <input
                  id="reasoning-effort"
                  value={reasoningEffort}
                  required
                  maxLength={64}
                  spellCheck={false}
                  onChange={(event) => setReasoningEffort(event.target.value)}
                />
              )}
            </div>
            <label className="form-field" htmlFor="system-prompt">
              <span>{t('systemPrompt')}</span>
              <textarea
                id="system-prompt"
                value={systemPrompt}
                maxLength={20_000}
                rows={5}
                onChange={(event) => setSystemPrompt(event.target.value)}
              />
            </label>
            <div className="form-field">
              <label id="language-label" htmlFor="language">
                {t('language')}
              </label>
              <SelectMenu
                id="language"
                variant="field"
                labelledBy="language-label"
                value={language}
                options={[
                  { value: 'system', label: t('languageSystem') },
                  { value: 'zh-CN', label: t('languageChinese') },
                  { value: 'en', label: t('languageEnglish') },
                  { value: 'ja', label: t('languageJapanese') },
                ]}
                onChange={(value) => setLanguage(value as PanelSettingsSnapshot['language'])}
              />
            </div>
          </div>
        ) : (
          <div id="sandbox-settings-panel" className="settings-tab-panel" role="tabpanel">
            <label className="form-field" htmlFor="sandbox-server">
              <span>{t('sandboxServer')}</span>
              <input
                id="sandbox-server"
                aria-label={t('sandboxServer')}
                type="url"
                maxLength={2_048}
                value={sandboxServer}
                placeholder="https://sandbox.example.com"
                spellCheck={false}
                onChange={(event) => {
                  const nextServer = event.target.value;
                  setSandboxServer(nextServer);
                  if (
                    nextServer.trim() !== (settings.sandboxServer ?? '').trim() &&
                    !sandboxTokenDirty.current
                  ) {
                    setSandboxToken('');
                    setHasStoredSandboxToken(false);
                  }
                }}
              />
              <small>{t('sandboxServerHint')}</small>
            </label>
            <SecretField
              id="sandbox-token"
              label={t('sandboxToken')}
              hint={hasStoredSandboxToken ? t('tokenStored') : t('sandboxToken')}
              value={sandboxToken}
              onChange={(value) => {
                sandboxTokenDirty.current = true;
                setSandboxToken(value);
              }}
              t={t}
            />
          </div>
        )}
        <div className="settings-actions">
          <span
            className={`settings-save-status is-${loadFailed ? 'error' : status}`}
            role="status"
          >
            {loadFailed
              ? t('settingsLoadFailed')
              : status === 'saved'
                ? t('settingsSaved')
                : status === 'error'
                  ? t('settingsSaveFailed')
                  : ''}
          </span>
          <button type="submit" className="primary-button" disabled={status === 'saving'}>
            <Save size={15} /> {t('saveSettings')}
          </button>
        </div>
      </form>
    </section>
  );
}
