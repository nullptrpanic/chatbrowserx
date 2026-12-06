import {
  AlertCircle,
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  Filter,
  Pause,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { evaluateRequestHeadersForUrl } from '../../headers/dnr-compiler';
import {
  isSensitiveHeaderName,
  isValidHeaderName,
  MAX_FILTERS_PER_PROFILE,
  MAX_HEADER_PROFILES,
  MAX_HEADERS_PER_PROFILE,
  MAX_HEADER_NAME_LENGTH,
  MAX_HEADER_VALUE_LENGTH,
  MAX_PROFILE_NAME_LENGTH,
  MAX_URL_PATTERN_LENGTH,
  type HeaderProfile,
  type RequestHeaderOperation,
  type UrlFilterMode,
} from '../../headers/header-types';
import { compileUrlPattern, urlPatternForPageUrl } from '../../headers/url-pattern';
import type { Translator } from '../../shared/i18n/i18n';
import { SelectMenu, type SelectMenuOption } from '../components/SelectMenu';
import type { RequestHeadersController } from './use-request-headers';

export interface RequestHeadersViewProps {
  readonly controller: RequestHeadersController;
  readonly currentPageUrl: string | null;
  readonly t: Translator;
}

function isPatternValid(pattern: string): boolean {
  const trimmed = pattern.trim();
  if (trimmed.length === 0) return true;
  try {
    compileUrlPattern(trimmed);
    return true;
  } catch {
    return false;
  }
}

function countActiveHeaders(profile: HeaderProfile): number {
  return profile.headers.filter((header) => header.enabled && isValidHeaderName(header.name))
    .length;
}

function countActiveFilters(profile: HeaderProfile): number {
  return profile.filters.filter(
    (filter) =>
      filter.enabled && filter.pattern.trim().length > 0 && isPatternValid(filter.pattern),
  ).length;
}

function defaultTestUrl(pageUrl: string | null): string {
  if (pageUrl === null) return '';
  try {
    const parsed = new URL(pageUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? pageUrl : '';
  } catch {
    return '';
  }
}

interface GroupCheckboxProps {
  readonly checked: boolean;
  readonly indeterminate: boolean;
  readonly disabled: boolean;
  readonly label: string;
  readonly onChange: (checked: boolean) => void;
}

function GroupCheckbox({ checked, indeterminate, disabled, label, onChange }: GroupCheckboxProps) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current !== null) {
      ref.current.indeterminate = indeterminate;
    }
  }, [indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      className="headers-checkbox"
      checked={checked}
      disabled={disabled}
      aria-label={label}
      onChange={(event) => onChange(event.target.checked)}
    />
  );
}

/** Renders the Request Headers management view in the native Graphite settings style. */
export function RequestHeadersView({ controller, currentPageUrl, t }: RequestHeadersViewProps) {
  const { state, selectedProfileId, loading, loadFailed, saveError, saveStatus } = controller;
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmClearId, setConfirmClearId] = useState<string | null>(null);
  const [revealedIds, setRevealedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [testUrl, setTestUrl] = useState(() => defaultTestUrl(currentPageUrl));
  const [testUrlTouched, setTestUrlTouched] = useState(false);

  const renameInputRef = useRef<HTMLInputElement>(null);
  const deleteConfirmRef = useRef<HTMLDivElement>(null);
  const clearConfirmRef = useRef<HTMLDivElement>(null);

  const selectedProfile = useMemo(() => {
    if (state === null || state.profiles.length === 0) return null;
    return (
      state.profiles.find((profile) => profile.id === selectedProfileId) ??
      state.profiles[0] ??
      null
    );
  }, [selectedProfileId, state]);

  const currentSitePattern = useMemo(
    () => (currentPageUrl === null ? null : urlPatternForPageUrl(currentPageUrl)),
    [currentPageUrl],
  );

  // Sync live test URL with active browser tab until the user types a custom URL.
  useEffect(() => {
    if (testUrlTouched) return;
    setTestUrl(defaultTestUrl(currentPageUrl));
  }, [currentPageUrl, testUrlTouched]);

  // Reset transient profile-scoped UI state when switching profiles.
  useEffect(() => {
    setEditingName(false);
    setConfirmDeleteId(null);
    setConfirmClearId(null);
    setRevealedIds(new Set());
  }, [selectedProfile?.id]);

  // Focus inline rename input when opened.
  useEffect(() => {
    if (editingName) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [editingName]);

  // Dismiss 2-step delete / clear confirmations on Escape or outside click.
  useEffect(() => {
    if (confirmDeleteId === null && confirmClearId === null) return;
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        setConfirmDeleteId(null);
        setConfirmClearId(null);
      }
    }
    function handlePointerDown(event: PointerEvent): void {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (confirmDeleteId !== null && !deleteConfirmRef.current?.contains(target)) {
        setConfirmDeleteId(null);
      }
      if (confirmClearId !== null && !clearConfirmRef.current?.contains(target)) {
        setConfirmClearId(null);
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('pointerdown', handlePointerDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [confirmClearId, confirmDeleteId]);

  const evaluation = useMemo(
    () =>
      state === null
        ? { paused: false, validUrl: false, matchedHeaders: [] }
        : evaluateRequestHeadersForUrl(state, testUrl),
    [state, testUrl],
  );

  if (loading && state === null) {
    return (
      <div className="panel-loading" role="status">
        <span className="loading-spinner" aria-hidden="true" />
        {t('connecting')}
      </div>
    );
  }

  if (loadFailed && state === null) {
    return (
      <section className="headers-load-error" role="alert">
        <AlertCircle size={20} strokeWidth={1.75} />
        <p>{t('headersLoadFailed')}</p>
        <button type="button" className="secondary-button" onClick={controller.reload}>
          <RotateCcw size={14} strokeWidth={1.75} /> {t('retryConnection')}
        </button>
      </section>
    );
  }

  if (state === null) return null;

  const profiles = state.profiles;
  const selectedProfileIndex =
    selectedProfile === null
      ? -1
      : profiles.findIndex((profile) => profile.id === selectedProfile.id);
  const activeHeaders = selectedProfile === null ? 0 : countActiveHeaders(selectedProfile);
  const activeFilters = selectedProfile === null ? 0 : countActiveFilters(selectedProfile);
  const allHeadersChecked =
    selectedProfile !== null &&
    selectedProfile.headers.length > 0 &&
    selectedProfile.headers.every((header) => header.enabled);
  const someHeadersChecked =
    selectedProfile !== null &&
    !allHeadersChecked &&
    selectedProfile.headers.some((header) => header.enabled);
  const allFiltersChecked =
    selectedProfile !== null &&
    selectedProfile.filters.length > 0 &&
    selectedProfile.filters.every((filter) => filter.enabled);
  const someFiltersChecked =
    selectedProfile !== null &&
    !allFiltersChecked &&
    selectedProfile.filters.some((filter) => filter.enabled);

  const headerOperationOptions: readonly SelectMenuOption<RequestHeaderOperation>[] = [
    { value: 'set', label: t('headersOpSet') },
    { value: 'remove', label: t('headersOpRemove'), tone: 'danger' },
  ];
  const filterModeOptions: readonly SelectMenuOption<UrlFilterMode>[] = [
    { value: 'include', label: t('headersFilterInclude') },
    { value: 'exclude', label: t('headersFilterExclude'), tone: 'danger' },
  ];

  function startRename(profile: HeaderProfile): void {
    setDraftName(profile.name);
    setEditingName(true);
    setConfirmDeleteId(null);
  }

  function commitRename(profile: HeaderProfile): void {
    setEditingName(false);
    const trimmed = draftName.trim();
    if (trimmed.length > 0 && trimmed !== profile.name) {
      controller.renameProfile(profile.id, trimmed);
    }
  }

  function toggleReveal(headerId: string): void {
    setRevealedIds((current) => {
      const next = new Set(current);
      if (next.has(headerId)) next.delete(headerId);
      else next.add(headerId);
      return next;
    });
  }

  const previewText = evaluation.matchedHeaders
    .map((header) =>
      header.operation === 'remove'
        ? `-${header.name}`
        : `${header.name}: ${isSensitiveHeaderName(header.name) ? '[REDACTED]' : header.value}`,
    )
    .join(' | ');

  return (
    <section className="headers-view" aria-labelledby="headers-title">
      <div className="headers-scroll">
        {/* Native View Heading (matches SettingsView & HistoryView) */}
        <div className="view-heading">
          <div>
            <span className="eyebrow">
              {t('brand')}
              {saveStatus === 'saving' || saveStatus === 'saved' ? (
                <span className={`headers-sync-status is-${saveStatus}`} role="status">
                  {' · '}
                  {t(saveStatus === 'saving' ? 'headersSaving' : 'headersSaved')}
                </span>
              ) : null}
            </span>
            <h1 id="headers-title">{t('headersTitle')}</h1>
          </div>
          <div className="headers-heading-actions">
            <button
              type="button"
              className={`secondary-button headers-pause-button${state.paused ? ' is-paused' : ''}`}
              aria-pressed={state.paused}
              aria-label={t(state.paused ? 'headersResumeAll' : 'headersPauseAll')}
              title={t(state.paused ? 'headersResumeAll' : 'headersPauseAll')}
              onClick={controller.toggleGlobalPaused}
            >
              {state.paused ? (
                <Play size={12} strokeWidth={2} />
              ) : (
                <Pause size={12} strokeWidth={2} />
              )}
              <span>{t(state.paused ? 'headersPaused' : 'headersRunning')}</span>
            </button>
            <button
              type="button"
              className="secondary-button headers-add-profile-button"
              aria-label={t('headersAddProfile')}
              title={t('headersAddProfile')}
              disabled={profiles.length >= MAX_HEADER_PROFILES}
              onClick={controller.addProfile}
            >
              <Plus size={15} strokeWidth={1.75} />
            </button>
          </div>
        </div>

        {/* Horizontal Profile Pills inside native segmented track (matches .settings-tabs) */}
        {profiles.length === 0 ? (
          <div className="view-empty">
            <p>{t('headersEmptyProfiles')}</p>
            <button type="button" className="primary-button" onClick={controller.addProfile}>
              <Plus size={14} strokeWidth={1.75} /> {t('headersAddProfile')}
            </button>
          </div>
        ) : (
          <div className="headers-body">
            <div className="headers-profile-tabs" role="tablist" aria-label={t('headersTitle')}>
              {profiles.map((profile, index) => {
                const isSelected = selectedProfile?.id === profile.id;
                const profileActiveCount = countActiveHeaders(profile);
                const showStatusDot = profile.enabled && profileActiveCount > 0;
                return (
                  <button
                    key={profile.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className={`headers-profile-tab${isSelected ? ' is-active' : ''}${profile.enabled ? '' : ' is-disabled'}`}
                    onClick={() => controller.selectProfile(profile.id)}
                  >
                    <span className="headers-profile-index" aria-hidden="true">
                      {index + 1}
                    </span>
                    <span className="headers-profile-name">{profile.name}</span>
                    {showStatusDot ? (
                      <span
                        className={`headers-profile-dot${state.paused ? ' is-paused' : ' is-running'}`}
                        aria-hidden="true"
                      />
                    ) : null}
                  </button>
                );
              })}
            </div>

            {/* Selected Profile Action Row */}
            {selectedProfile !== null ? (
              <div className="headers-profile-bar">
                <div className="headers-profile-bar-left">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={selectedProfile.enabled}
                    aria-label={t('headersToggleProfile')}
                    title={t('headersToggleProfile')}
                    className="headers-switch"
                    onClick={() => controller.toggleProfileEnabled(selectedProfile.id)}
                  />
                  {editingName ? (
                    <input
                      ref={renameInputRef}
                      type="text"
                      className="headers-rename-input"
                      value={draftName}
                      maxLength={MAX_PROFILE_NAME_LENGTH}
                      aria-label={t('headersRenameProfile')}
                      onChange={(event) => setDraftName(event.target.value)}
                      onBlur={() => commitRename(selectedProfile)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          commitRename(selectedProfile);
                        } else if (event.key === 'Escape') {
                          event.preventDefault();
                          setEditingName(false);
                        }
                      }}
                    />
                  ) : (
                    <button
                      type="button"
                      className="headers-profile-title-btn"
                      title={t('headersRenameProfile')}
                      onClick={() => startRename(selectedProfile)}
                    >
                      <span className="headers-profile-title-text">{selectedProfile.name}</span>
                      <Pencil size={12} strokeWidth={1.75} aria-hidden="true" />
                    </button>
                  )}
                  <span
                    className={`headers-status-label${selectedProfile.enabled ? ' is-enabled' : ' is-disabled'}`}
                  >
                    {t(
                      selectedProfile.enabled ? 'headersProfileEnabled' : 'headersProfileDisabled',
                    )}
                  </span>
                </div>
                <div className="headers-profile-bar-actions" ref={deleteConfirmRef}>
                  {confirmDeleteId === selectedProfile.id ? (
                    <>
                      <button
                        type="button"
                        className="history-cancel-confirm"
                        aria-label={t('cancelAction')}
                        title={t('cancelAction')}
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        <X size={13} strokeWidth={1.75} />
                      </button>
                      <button
                        type="button"
                        className="history-delete is-confirming"
                        onClick={() => {
                          const idToDelete = selectedProfile.id;
                          setConfirmDeleteId(null);
                          controller.deleteProfile(idToDelete);
                        }}
                      >
                        {t('deleteConfirm')}
                      </button>
                    </>
                  ) : (
                    <>
                      {profiles.length > 1 ? (
                        <>
                          <button
                            type="button"
                            className="icon-button"
                            aria-label={t('headersMoveLeft')}
                            title={t('headersMoveLeft')}
                            disabled={selectedProfileIndex <= 0}
                            onClick={() => controller.moveProfile(selectedProfile.id, -1)}
                          >
                            <ChevronLeft size={14} strokeWidth={1.75} />
                          </button>
                          <button
                            type="button"
                            className="icon-button"
                            aria-label={t('headersMoveRight')}
                            title={t('headersMoveRight')}
                            disabled={
                              selectedProfileIndex < 0 ||
                              selectedProfileIndex >= profiles.length - 1
                            }
                            onClick={() => controller.moveProfile(selectedProfile.id, 1)}
                          >
                            <ChevronRight size={14} strokeWidth={1.75} />
                          </button>
                        </>
                      ) : null}
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={t('headersDuplicateProfile')}
                        title={t('headersDuplicateProfile')}
                        disabled={profiles.length >= MAX_HEADER_PROFILES}
                        onClick={() => controller.duplicateProfile(selectedProfile.id)}
                      >
                        <Copy size={14} strokeWidth={1.75} />
                      </button>
                      <button
                        type="button"
                        className="history-delete"
                        aria-label={t('headersDeleteProfile')}
                        title={t('headersDeleteProfile')}
                        onClick={() => {
                          setConfirmClearId(null);
                          setConfirmDeleteId(selectedProfile.id);
                        }}
                      >
                        <Trash2 size={14} strokeWidth={1.75} />
                      </button>
                    </>
                  )}
                </div>
              </div>
            ) : null}

            {/* Inline Save Error */}
            {saveError !== null ? (
              <p className="headers-save-error" role="alert" title={saveError}>
                <AlertCircle size={13} strokeWidth={1.75} aria-hidden="true" />
                <span>{t('headersSaveFailed')}</span>
              </p>
            ) : null}

            {selectedProfile !== null ? (
              <>
                {/* Request Headers Section */}
                <fieldset
                  className={`headers-section${selectedProfile.enabled ? '' : ' is-profile-disabled'}`}
                >
                  <div className="headers-section-header">
                    <div className="headers-section-title-group">
                      <GroupCheckbox
                        checked={allHeadersChecked}
                        indeterminate={someHeadersChecked}
                        disabled={selectedProfile.headers.length === 0}
                        label={t('headersRequestHeaders')}
                        onChange={(checked) =>
                          controller.toggleAllHeaders(selectedProfile.id, checked)
                        }
                      />
                      <span className="headers-section-title">{t('headersRequestHeaders')}</span>
                      <span className="headers-count-badge">{activeHeaders}</span>
                    </div>
                    <button
                      type="button"
                      className="icon-button headers-section-add"
                      aria-label={t('headersAddHeader')}
                      title={t('headersAddHeader')}
                      disabled={selectedProfile.headers.length >= MAX_HEADERS_PER_PROFILE}
                      onClick={() => controller.addHeader(selectedProfile.id, 'set')}
                    >
                      <Plus size={14} strokeWidth={1.75} />
                    </button>
                  </div>

                  <div className="headers-section-body">
                    {selectedProfile.headers.length === 0 ? (
                      <button
                        type="button"
                        className="headers-empty-row-btn"
                        onClick={() => controller.addHeader(selectedProfile.id, 'set')}
                      >
                        {t('headersEmptyHeaders')}
                      </button>
                    ) : (
                      <div className="headers-rows">
                        {selectedProfile.headers.map((header) => {
                          const trimmedName = header.name.trim();
                          const nameInvalid =
                            trimmedName.length > 0 && !isValidHeaderName(trimmedName);
                          const isRemove = header.operation === 'remove';
                          const sensitive = !isRemove && isSensitiveHeaderName(header.name);
                          const revealed = revealedIds.has(header.id);
                          return (
                            <div
                              key={header.id}
                              className={`headers-row headers-row-header${isRemove ? ' is-remove' : ''}${header.enabled ? '' : ' is-disabled'}`}
                            >
                              <input
                                type="checkbox"
                                className="headers-checkbox"
                                checked={header.enabled}
                                aria-label={
                                  trimmedName.length > 0
                                    ? trimmedName
                                    : t('headersHeaderNamePlaceholder')
                                }
                                onChange={(event) =>
                                  controller.updateHeader(
                                    selectedProfile.id,
                                    header.id,
                                    { enabled: event.target.checked },
                                    true,
                                  )
                                }
                              />
                              <SelectMenu
                                value={header.operation}
                                options={headerOperationOptions}
                                label={t('headersHeaderOperation')}
                                onChange={(operation) =>
                                  controller.updateHeader(
                                    selectedProfile.id,
                                    header.id,
                                    { operation },
                                    true,
                                  )
                                }
                              />
                              <input
                                type="text"
                                className={`headers-input is-mono${nameInvalid ? ' is-invalid' : ''}`}
                                value={header.name}
                                maxLength={MAX_HEADER_NAME_LENGTH}
                                placeholder={
                                  isRemove
                                    ? t('headersRemoveHeaderPlaceholder')
                                    : t('headersHeaderNamePlaceholder')
                                }
                                aria-label={t('headersHeaderNamePlaceholder')}
                                aria-invalid={nameInvalid}
                                spellCheck={false}
                                autoComplete="off"
                                onChange={(event) =>
                                  controller.updateHeader(selectedProfile.id, header.id, {
                                    name: event.target.value,
                                  })
                                }
                              />
                              {isRemove ? null : (
                                <div className="headers-value-wrap">
                                  <input
                                    type={sensitive && !revealed ? 'password' : 'text'}
                                    className={`headers-input is-mono${sensitive ? ' has-reveal' : ''}`}
                                    value={header.value}
                                    maxLength={MAX_HEADER_VALUE_LENGTH}
                                    placeholder={t('headersHeaderValuePlaceholder')}
                                    aria-label={t('headersHeaderValuePlaceholder')}
                                    spellCheck={false}
                                    autoComplete="off"
                                    onChange={(event) =>
                                      controller.updateHeader(selectedProfile.id, header.id, {
                                        value: event.target.value,
                                      })
                                    }
                                  />
                                  {sensitive ? (
                                    <button
                                      type="button"
                                      className="headers-reveal-btn"
                                      aria-label={t(
                                        revealed ? 'headersHideValue' : 'headersShowValue',
                                      )}
                                      title={t(revealed ? 'headersHideValue' : 'headersShowValue')}
                                      onClick={() => toggleReveal(header.id)}
                                    >
                                      {revealed ? (
                                        <EyeOff size={13} strokeWidth={1.75} />
                                      ) : (
                                        <Eye size={13} strokeWidth={1.75} />
                                      )}
                                    </button>
                                  ) : null}
                                </div>
                              )}
                              <button
                                type="button"
                                className="headers-row-delete"
                                aria-label={t('headersDeleteRow')}
                                title={t('headersDeleteRow')}
                                onClick={() =>
                                  controller.removeHeader(selectedProfile.id, header.id)
                                }
                              >
                                <X size={13} strokeWidth={1.75} />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </fieldset>

                {/* URL Filters Section */}
                <fieldset
                  className={`headers-section${selectedProfile.enabled ? '' : ' is-profile-disabled'}`}
                >
                  <div className="headers-section-header">
                    <div className="headers-section-title-group">
                      <GroupCheckbox
                        checked={allFiltersChecked}
                        indeterminate={someFiltersChecked}
                        disabled={selectedProfile.filters.length === 0}
                        label={t('headersUrlFilters')}
                        onChange={(checked) =>
                          controller.toggleAllFilters(selectedProfile.id, checked)
                        }
                      />
                      <span className="headers-section-title">{t('headersUrlFilters')}</span>
                      <span className="headers-count-badge">{activeFilters}</span>
                    </div>
                    <div className="headers-section-actions">
                      {currentSitePattern !== null ? (
                        <button
                          type="button"
                          className="headers-site-pill-btn"
                          title={currentSitePattern}
                          disabled={selectedProfile.filters.length >= MAX_FILTERS_PER_PROFILE}
                          onClick={() =>
                            controller.addFilter(selectedProfile.id, {
                              mode: 'include',
                              pattern: currentSitePattern,
                            })
                          }
                        >
                          {t('headersAddCurrentSite')}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="icon-button headers-section-add"
                        aria-label={t('headersAddFilter')}
                        title={t('headersAddFilter')}
                        disabled={selectedProfile.filters.length >= MAX_FILTERS_PER_PROFILE}
                        onClick={() => controller.addFilter(selectedProfile.id)}
                      >
                        <Plus size={14} strokeWidth={1.75} />
                      </button>
                    </div>
                  </div>

                  <div className="headers-section-body">
                    {selectedProfile.filters.length > 0 ? (
                      <div className="headers-rows">
                        {selectedProfile.filters.map((filter) => {
                          const patternInvalid = !isPatternValid(filter.pattern);
                          return (
                            <div
                              key={filter.id}
                              className={`headers-row headers-row-filter${filter.enabled ? '' : ' is-disabled'}`}
                            >
                              <input
                                type="checkbox"
                                className="headers-checkbox"
                                checked={filter.enabled}
                                aria-label={
                                  filter.pattern.trim().length > 0
                                    ? filter.pattern
                                    : t('headersUrlPatternPlaceholder')
                                }
                                onChange={(event) =>
                                  controller.updateFilter(
                                    selectedProfile.id,
                                    filter.id,
                                    { enabled: event.target.checked },
                                    true,
                                  )
                                }
                              />
                              <SelectMenu
                                value={filter.mode}
                                options={filterModeOptions}
                                label={t('headersUrlFilters')}
                                onChange={(mode) =>
                                  controller.updateFilter(
                                    selectedProfile.id,
                                    filter.id,
                                    { mode },
                                    true,
                                  )
                                }
                              />
                              <input
                                type="text"
                                className={`headers-input is-mono${patternInvalid ? ' is-invalid' : ''}`}
                                value={filter.pattern}
                                maxLength={MAX_URL_PATTERN_LENGTH}
                                placeholder={t('headersUrlPatternPlaceholder')}
                                aria-label={t('headersUrlPatternPlaceholder')}
                                aria-invalid={patternInvalid}
                                spellCheck={false}
                                autoComplete="off"
                                onChange={(event) =>
                                  controller.updateFilter(selectedProfile.id, filter.id, {
                                    pattern: event.target.value,
                                  })
                                }
                              />
                              <button
                                type="button"
                                className="headers-row-delete"
                                aria-label={t('headersDeleteRow')}
                                title={t('headersDeleteRow')}
                                onClick={() =>
                                  controller.removeFilter(selectedProfile.id, filter.id)
                                }
                              >
                                <X size={13} strokeWidth={1.75} />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                    {activeFilters === 0 ? (
                      <div className="headers-warning">
                        <AlertTriangle size={13} strokeWidth={1.75} aria-hidden="true" />
                        <span>{t('headersAllSitesWarning')}</span>
                      </div>
                    ) : null}
                  </div>
                </fieldset>

                {/* Native Action Row (reuses .primary-button / .secondary-button) */}
                <div className="headers-quick-actions">
                  <button
                    type="button"
                    className="primary-button"
                    disabled={selectedProfile.headers.length >= MAX_HEADERS_PER_PROFILE}
                    onClick={() => controller.addHeader(selectedProfile.id)}
                  >
                    <Plus size={14} strokeWidth={1.75} /> {t('headersAddHeader')}
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={selectedProfile.filters.length >= MAX_FILTERS_PER_PROFILE}
                    onClick={() => controller.addFilter(selectedProfile.id)}
                  >
                    <Filter size={13} strokeWidth={1.75} /> {t('headersAddFilter')}
                  </button>
                  <div className="headers-clear-confirm" ref={clearConfirmRef}>
                    {confirmClearId === selectedProfile.id ? (
                      <>
                        <button
                          type="button"
                          className="history-cancel-confirm"
                          aria-label={t('cancelAction')}
                          title={t('cancelAction')}
                          onClick={() => setConfirmClearId(null)}
                        >
                          <X size={13} strokeWidth={1.75} />
                        </button>
                        <button
                          type="button"
                          className="history-delete is-confirming"
                          onClick={() => {
                            const idToClear = selectedProfile.id;
                            setConfirmClearId(null);
                            controller.clearProfileRules(idToClear);
                          }}
                        >
                          {t('confirmClearConversation')}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="headers-quick-clear"
                        disabled={
                          selectedProfile.headers.length === 0 &&
                          selectedProfile.filters.length === 0
                        }
                        onClick={() => {
                          setConfirmDeleteId(null);
                          setConfirmClearId(selectedProfile.id);
                        }}
                      >
                        {t('headersClearRules')}
                      </button>
                    )}
                  </div>
                </div>
              </>
            ) : null}
          </div>
        )}
      </div>

      {/* Bottom Live URL Match Test Footer (matches native .composer footer border & surface) */}
      <footer className="headers-test-footer">
        <div className="headers-test-header">
          <span className="headers-test-title">{t('headersTestTitle')}</span>
          <span
            className={`headers-test-badge${
              state.paused
                ? ' is-paused'
                : evaluation.matchedHeaders.length > 0
                  ? ' is-matched'
                  : ' is-unmatched'
            }`}
          >
            {state.paused
              ? t('headersPaused')
              : evaluation.matchedHeaders.length > 0
                ? t('headersTestMatched', { count: String(evaluation.matchedHeaders.length) })
                : t('headersTestUnmatched')}
          </span>
        </div>
        <input
          type="text"
          className="headers-input is-mono headers-test-input"
          value={testUrl}
          placeholder={t('headersTestPlaceholder')}
          aria-label={t('headersTestTitle')}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => {
            setTestUrlTouched(true);
            setTestUrl(event.target.value);
          }}
        />
        <p
          className="headers-test-preview"
          title={!state.paused && evaluation.matchedHeaders.length > 0 ? previewText : undefined}
        >
          {state.paused
            ? t('headersTestPausedHint')
            : evaluation.matchedHeaders.length > 0
              ? t('headersTestInjectPreview', { preview: previewText })
              : t('headersTestNoneHint')}
        </p>
      </footer>
    </section>
  );
}
