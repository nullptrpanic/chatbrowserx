import { useCallback, useEffect, useRef, useState } from 'react';
import {
  MAX_FILTERS_PER_PROFILE,
  MAX_HEADER_PROFILES,
  MAX_HEADERS_PER_PROFILE,
  MAX_PROFILE_NAME_LENGTH,
  type HeaderProfile,
  type RequestHeaderEntry,
  type RequestHeaderOperation,
  type RequestHeadersState,
  type UrlFilterEntry,
  type UrlFilterMode,
} from '../../headers/header-types';

const SAVE_DEBOUNCE_MS = 250;
const SAVED_BADGE_DURATION_MS = 2_000;

function nextId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function nextProfileName(profiles: readonly HeaderProfile[]): string {
  const used = new Set(profiles.map((profile) => profile.name.trim().toLowerCase()));
  for (let index = 1; index <= MAX_HEADER_PROFILES + 10; index += 1) {
    const candidate = `Profile ${String(index)}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return `Profile ${String(profiles.length + 1)}`;
}

function duplicateProfileName(baseName: string, profiles: readonly HeaderProfile[]): string {
  const used = new Set(profiles.map((profile) => profile.name.trim().toLowerCase()));
  const suffix = ' Copy';
  const maxBase = Math.max(1, MAX_PROFILE_NAME_LENGTH - suffix.length);
  const firstCandidate = `${baseName.trim().slice(0, maxBase)}${suffix}`;
  if (!used.has(firstCandidate.toLowerCase())) return firstCandidate;
  for (let index = 2; index <= MAX_HEADER_PROFILES + 10; index += 1) {
    const numberedSuffix = ` Copy ${String(index)}`;
    const numberedMaxBase = Math.max(1, MAX_PROFILE_NAME_LENGTH - numberedSuffix.length);
    const candidate = `${baseName.trim().slice(0, numberedMaxBase)}${numberedSuffix}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return firstCandidate;
}

export interface UseRequestHeadersOptions {
  readonly active: boolean;
  readonly stateVersion: number | undefined;
  readonly onLoad: () => Promise<RequestHeadersState>;
  readonly onSave: (state: RequestHeadersState) => Promise<RequestHeadersState>;
}

export interface RequestHeadersController {
  readonly state: RequestHeadersState | null;
  readonly selectedProfileId: string | null;
  readonly loading: boolean;
  readonly loadFailed: boolean;
  readonly saveError: string | null;
  readonly saving: boolean;
  readonly saveStatus: 'idle' | 'saving' | 'saved' | 'error';
  readonly reload: () => void;
  readonly selectProfile: (profileId: string) => void;
  readonly toggleGlobalPaused: () => void;
  readonly addProfile: () => void;
  readonly moveProfile: (profileId: string, direction: -1 | 1) => void;
  readonly toggleProfileEnabled: (profileId: string) => void;
  readonly renameProfile: (profileId: string, name: string) => void;
  readonly duplicateProfile: (profileId: string) => void;
  readonly deleteProfile: (profileId: string) => void;
  readonly addHeader: (profileId: string, operation?: RequestHeaderOperation) => void;
  readonly updateHeader: (
    profileId: string,
    headerId: string,
    patch: Partial<Pick<RequestHeaderEntry, 'enabled' | 'operation' | 'name' | 'value'>>,
    immediate?: boolean,
  ) => void;
  readonly removeHeader: (profileId: string, headerId: string) => void;
  readonly toggleAllHeaders: (
    profileId: string,
    enabled: boolean,
    operation?: RequestHeaderOperation,
  ) => void;
  readonly addFilter: (
    profileId: string,
    initial?: { readonly mode?: UrlFilterMode; readonly pattern?: string },
  ) => void;
  readonly updateFilter: (
    profileId: string,
    filterId: string,
    patch: Partial<Pick<UrlFilterEntry, 'enabled' | 'mode' | 'pattern'>>,
    immediate?: boolean,
  ) => void;
  readonly removeFilter: (profileId: string, filterId: string) => void;
  readonly toggleAllFilters: (profileId: string, enabled: boolean) => void;
  readonly clearProfileRules: (profileId: string) => void;
}

/**
 * Manages editable request-header state for the Side Panel subview.
 * Loads on demand when active, auto-saves edits with debounce, flushes pending edits on leave,
 * and live-syncs background AI tool mutations without clobbering active typing.
 */
export function useRequestHeaders({
  active,
  stateVersion,
  onLoad,
  onSave,
}: UseRequestHeadersOptions): RequestHeadersController {
  const [state, setState] = useState<RequestHeadersState | null>(null);
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');

  const mountedRef = useRef(true);
  const latestStateRef = useRef<RequestHeadersState | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedBadgeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dirtyRef = useRef(false);
  const inFlightSaveCountRef = useRef(0);
  const hasSaveErrorRef = useRef(false);
  const saveSeqRef = useRef(0);
  const loadSeqRef = useRef(0);
  const lastLoadedVersionRef = useRef<number | undefined>(undefined);
  const onLoadRef = useRef(onLoad);
  const onSaveRef = useRef(onSave);
  onLoadRef.current = onLoad;
  onSaveRef.current = onSave;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (savedBadgeTimerRef.current !== null) {
        clearTimeout(savedBadgeTimerRef.current);
        savedBadgeTimerRef.current = null;
      }
    };
  }, []);

  const syncSelectedProfile = useCallback((nextState: RequestHeadersState) => {
    setSelectedProfileId((current) => {
      if (current !== null && nextState.profiles.some((profile) => profile.id === current)) {
        return current;
      }
      return nextState.profiles[0]?.id ?? null;
    });
  }, []);

  const runLoad = useCallback(
    (showSpinner: boolean) => {
      const seq = ++loadSeqRef.current;
      if (showSpinner) setLoading(true);
      setLoadFailed(false);
      void onLoadRef
        .current()
        .then((loaded) => {
          if (!mountedRef.current || seq !== loadSeqRef.current) return;
          if (dirtyRef.current || inFlightSaveCountRef.current > 0) return;
          latestStateRef.current = loaded;
          hasSaveErrorRef.current = false;
          setState(loaded);
          syncSelectedProfile(loaded);
          setSaveError(null);
          setLoading(false);
        })
        .catch(() => {
          if (!mountedRef.current || seq !== loadSeqRef.current) return;
          setLoadFailed(true);
          setLoading(false);
        });
    },
    [syncSelectedProfile],
  );

  const persistState = useCallback(
    (target: RequestHeadersState) => {
      const seq = ++saveSeqRef.current;
      dirtyRef.current = false;
      inFlightSaveCountRef.current += 1;
      if (mountedRef.current) {
        if (savedBadgeTimerRef.current !== null) {
          clearTimeout(savedBadgeTimerRef.current);
          savedBadgeTimerRef.current = null;
        }
        setSaving(true);
        setSaveStatus('saving');
        setSaveError(null);
      }
      void onSaveRef
        .current(target)
        .then((saved) => {
          inFlightSaveCountRef.current = Math.max(0, inFlightSaveCountRef.current - 1);
          if (!mountedRef.current) return;
          if (seq === saveSeqRef.current && !dirtyRef.current) {
            latestStateRef.current = saved;
            hasSaveErrorRef.current = false;
            setState(saved);
            syncSelectedProfile(saved);
            setSaveError(null);
            setSaveStatus('saved');
            if (savedBadgeTimerRef.current !== null) clearTimeout(savedBadgeTimerRef.current);
            savedBadgeTimerRef.current = setTimeout(() => {
              savedBadgeTimerRef.current = null;
              if (mountedRef.current) {
                setSaveStatus((current) => (current === 'saved' ? 'idle' : current));
              }
            }, SAVED_BADGE_DURATION_MS);
          }
          if (inFlightSaveCountRef.current === 0) setSaving(false);
        })
        .catch((error: unknown) => {
          inFlightSaveCountRef.current = Math.max(0, inFlightSaveCountRef.current - 1);
          if (!mountedRef.current) return;
          if (seq === saveSeqRef.current) {
            hasSaveErrorRef.current = true;
            setSaveError(
              error instanceof Error ? error.message : 'Failed to save request headers.',
            );
            setSaveStatus('error');
          }
          if (inFlightSaveCountRef.current === 0) setSaving(false);
        });
    },
    [syncSelectedProfile],
  );

  const flushPendingSave = useCallback(() => {
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
      if (latestStateRef.current !== null) {
        persistState(latestStateRef.current);
      }
    }
  }, [persistState]);

  const commitState = useCallback(
    (nextState: RequestHeadersState, immediate: boolean) => {
      latestStateRef.current = nextState;
      setState(nextState);
      syncSelectedProfile(nextState);
      setSaveError(null);
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (immediate) {
        persistState(nextState);
        return;
      }
      dirtyRef.current = true;
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        if (latestStateRef.current !== null) {
          persistState(latestStateRef.current);
        }
      }, SAVE_DEBOUNCE_MS);
    },
    [persistState, syncSelectedProfile],
  );

  // Load on open; flush pending debounced edit when leaving or unmounting.
  useEffect(() => {
    if (!active) {
      flushPendingSave();
      return;
    }
    lastLoadedVersionRef.current = stateVersion;
    runLoad(latestStateRef.current === null);
    return () => {
      flushPendingSave();
    };
  }, [active, flushPendingSave, runLoad]);

  // Live-sync background changes (e.g. AI calling headers.manage) when no local edit is in progress.
  useEffect(() => {
    if (!active) return;
    if (stateVersion === undefined || stateVersion === lastLoadedVersionRef.current) return;
    lastLoadedVersionRef.current = stateVersion;
    if (dirtyRef.current || inFlightSaveCountRef.current > 0 || hasSaveErrorRef.current) return;
    runLoad(false);
  }, [active, stateVersion, runLoad]);

  const mutateProfile = useCallback(
    (profileId: string, updater: (profile: HeaderProfile) => HeaderProfile, immediate: boolean) => {
      const current = latestStateRef.current;
      if (current === null) return;
      let changed = false;
      const profiles = current.profiles.map((profile) => {
        if (profile.id !== profileId) return profile;
        changed = true;
        return updater(profile);
      });
      if (!changed) return;
      commitState({ ...current, profiles }, immediate);
    },
    [commitState],
  );

  const reload = useCallback(() => {
    runLoad(true);
  }, [runLoad]);

  const selectProfile = useCallback((profileId: string) => {
    setSelectedProfileId(profileId);
  }, []);

  const toggleGlobalPaused = useCallback(() => {
    const current = latestStateRef.current;
    if (current === null) return;
    commitState({ ...current, paused: !current.paused }, true);
  }, [commitState]);

  const addProfile = useCallback(() => {
    const current = latestStateRef.current;
    if (current === null || current.profiles.length >= MAX_HEADER_PROFILES) return;
    const created: HeaderProfile = {
      id: nextId('profile'),
      name: nextProfileName(current.profiles),
      enabled: true,
      headers: [],
      filters: [],
    };
    setSelectedProfileId(created.id);
    commitState({ ...current, profiles: [...current.profiles, created] }, true);
  }, [commitState]);

  const moveProfile = useCallback(
    (profileId: string, direction: -1 | 1) => {
      const current = latestStateRef.current;
      if (current === null) return;
      const index = current.profiles.findIndex((profile) => profile.id === profileId);
      const targetIndex = index + direction;
      if (index < 0 || targetIndex < 0 || targetIndex >= current.profiles.length) return;
      const profiles = [...current.profiles];
      const moved = profiles[index];
      const swapped = profiles[targetIndex];
      if (moved === undefined || swapped === undefined) return;
      profiles[index] = swapped;
      profiles[targetIndex] = moved;
      commitState({ ...current, profiles }, true);
    },
    [commitState],
  );

  const toggleProfileEnabled = useCallback(
    (profileId: string) => {
      mutateProfile(profileId, (profile) => ({ ...profile, enabled: !profile.enabled }), true);
    },
    [mutateProfile],
  );

  const renameProfile = useCallback(
    (profileId: string, name: string) => {
      const trimmed = name.trim().slice(0, MAX_PROFILE_NAME_LENGTH);
      if (trimmed.length === 0) return;
      mutateProfile(
        profileId,
        (profile) => (profile.name === trimmed ? profile : { ...profile, name: trimmed }),
        true,
      );
    },
    [mutateProfile],
  );

  const duplicateProfile = useCallback(
    (profileId: string) => {
      const current = latestStateRef.current;
      if (current === null || current.profiles.length >= MAX_HEADER_PROFILES) return;
      const sourceIndex = current.profiles.findIndex((profile) => profile.id === profileId);
      const source = sourceIndex >= 0 ? current.profiles[sourceIndex] : undefined;
      if (source === undefined) return;
      const cloned: HeaderProfile = {
        id: nextId('profile'),
        name: duplicateProfileName(source.name, current.profiles),
        enabled: source.enabled,
        headers: source.headers.map((header) => ({ ...header, id: nextId('hdr') })),
        filters: source.filters.map((filter) => ({ ...filter, id: nextId('flt') })),
      };
      const profiles = [
        ...current.profiles.slice(0, sourceIndex + 1),
        cloned,
        ...current.profiles.slice(sourceIndex + 1),
      ];
      setSelectedProfileId(cloned.id);
      commitState({ ...current, profiles }, true);
    },
    [commitState],
  );

  const deleteProfile = useCallback(
    (profileId: string) => {
      const current = latestStateRef.current;
      if (current === null) return;
      const index = current.profiles.findIndex((profile) => profile.id === profileId);
      if (index < 0) return;
      const profiles = current.profiles.filter((profile) => profile.id !== profileId);
      const fallback = profiles[Math.min(index, profiles.length - 1)]?.id ?? null;
      setSelectedProfileId(fallback);
      commitState({ ...current, profiles }, true);
    },
    [commitState],
  );

  const addHeader = useCallback(
    (profileId: string, operation: RequestHeaderOperation = 'set') => {
      mutateProfile(
        profileId,
        (profile) => {
          if (profile.headers.length >= MAX_HEADERS_PER_PROFILE) return profile;
          return {
            ...profile,
            headers: [
              ...profile.headers,
              { id: nextId('hdr'), enabled: true, operation, name: '', value: '' },
            ],
          };
        },
        true,
      );
    },
    [mutateProfile],
  );

  const updateHeader = useCallback(
    (
      profileId: string,
      headerId: string,
      patch: Partial<Pick<RequestHeaderEntry, 'enabled' | 'operation' | 'name' | 'value'>>,
      immediate = false,
    ) => {
      mutateProfile(
        profileId,
        (profile) => ({
          ...profile,
          headers: profile.headers.map((header) =>
            header.id === headerId ? { ...header, ...patch } : header,
          ),
        }),
        immediate,
      );
    },
    [mutateProfile],
  );

  const removeHeader = useCallback(
    (profileId: string, headerId: string) => {
      mutateProfile(
        profileId,
        (profile) => ({
          ...profile,
          headers: profile.headers.filter((header) => header.id !== headerId),
        }),
        true,
      );
    },
    [mutateProfile],
  );

  const toggleAllHeaders = useCallback(
    (profileId: string, enabled: boolean, operation?: RequestHeaderOperation) => {
      mutateProfile(
        profileId,
        (profile) => ({
          ...profile,
          headers: profile.headers.map((header) =>
            operation === undefined || header.operation === operation
              ? { ...header, enabled }
              : header,
          ),
        }),
        true,
      );
    },
    [mutateProfile],
  );

  const addFilter = useCallback(
    (profileId: string, initial?: { readonly mode?: UrlFilterMode; readonly pattern?: string }) => {
      mutateProfile(
        profileId,
        (profile) => {
          if (profile.filters.length >= MAX_FILTERS_PER_PROFILE) return profile;
          const mode = initial?.mode ?? 'include';
          const pattern = initial?.pattern ?? '';
          if (
            pattern.length > 0 &&
            profile.filters.some(
              (existing) =>
                existing.mode === mode &&
                existing.pattern.trim().toLowerCase() === pattern.trim().toLowerCase(),
            )
          ) {
            return {
              ...profile,
              filters: profile.filters.map((existing) =>
                existing.mode === mode &&
                existing.pattern.trim().toLowerCase() === pattern.trim().toLowerCase()
                  ? { ...existing, enabled: true }
                  : existing,
              ),
            };
          }
          return {
            ...profile,
            filters: [...profile.filters, { id: nextId('flt'), enabled: true, mode, pattern }],
          };
        },
        true,
      );
    },
    [mutateProfile],
  );

  const updateFilter = useCallback(
    (
      profileId: string,
      filterId: string,
      patch: Partial<Pick<UrlFilterEntry, 'enabled' | 'mode' | 'pattern'>>,
      immediate = false,
    ) => {
      mutateProfile(
        profileId,
        (profile) => ({
          ...profile,
          filters: profile.filters.map((filter) =>
            filter.id === filterId ? { ...filter, ...patch } : filter,
          ),
        }),
        immediate,
      );
    },
    [mutateProfile],
  );

  const removeFilter = useCallback(
    (profileId: string, filterId: string) => {
      mutateProfile(
        profileId,
        (profile) => ({
          ...profile,
          filters: profile.filters.filter((filter) => filter.id !== filterId),
        }),
        true,
      );
    },
    [mutateProfile],
  );

  const toggleAllFilters = useCallback(
    (profileId: string, enabled: boolean) => {
      mutateProfile(
        profileId,
        (profile) => ({
          ...profile,
          filters: profile.filters.map((filter) => ({ ...filter, enabled })),
        }),
        true,
      );
    },
    [mutateProfile],
  );

  const clearProfileRules = useCallback(
    (profileId: string) => {
      mutateProfile(
        profileId,
        (profile) =>
          profile.headers.length === 0 && profile.filters.length === 0
            ? profile
            : { ...profile, headers: [], filters: [] },
        true,
      );
    },
    [mutateProfile],
  );

  return {
    state,
    selectedProfileId,
    loading,
    loadFailed,
    saveError,
    saving,
    saveStatus,
    reload,
    selectProfile,
    toggleGlobalPaused,
    addProfile,
    moveProfile,
    toggleProfileEnabled,
    renameProfile,
    duplicateProfile,
    deleteProfile,
    addHeader,
    updateHeader,
    removeHeader,
    toggleAllHeaders,
    addFilter,
    updateFilter,
    removeFilter,
    toggleAllFilters,
    clearProfileRules,
  };
}
