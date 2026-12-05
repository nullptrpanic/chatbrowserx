import type { IdGenerator } from '../shared/ids';
import {
  compileHeaderDnrRules,
  evaluateRequestHeadersForUrl,
  HEADER_DNR_RULE_ID_BASE,
  HEADER_DNR_RULE_ID_LIMIT,
  type HeaderDnrRule,
  type UrlEvaluationResult,
} from './dnr-compiler';
import {
  isValidHeaderName,
  isValidHeaderValue,
  MAX_FILTERS_PER_PROFILE,
  MAX_HEADER_PROFILES,
  MAX_HEADERS_PER_PROFILE,
  MAX_PROFILE_NAME_LENGTH,
  RequestHeadersError,
  requestHeadersStateSchema,
  summarizeRequestHeaders,
  type HeaderProfile,
  type RequestHeaderEntry,
  type RequestHeaderOperation,
  type RequestHeadersState,
  type RequestHeadersSummary,
  type UrlFilterEntry,
  type UrlFilterMode,
} from './header-types';
import type { RequestHeadersStore } from './headers-store';
import { compileUrlPattern } from './url-pattern';

export interface DnrRulesPort {
  getDynamicRuleIds(): Promise<readonly number[]>;
  updateDynamicRules(options: {
    readonly removeRuleIds: readonly number[];
    readonly addRules: readonly HeaderDnrRule[];
  }): Promise<void>;
}

/** Real Chrome MV3 dynamic-rule adapter scoped strictly to our reserved rule-ID range. */
export class ChromeDnrRulesPort implements DnrRulesPort {
  async getDynamicRuleIds(): Promise<readonly number[]> {
    const rules = await chrome.declarativeNetRequest.getDynamicRules();
    return rules
      .map((rule) => rule.id)
      .filter((id) => id >= HEADER_DNR_RULE_ID_BASE && id <= HEADER_DNR_RULE_ID_LIMIT);
  }

  async updateDynamicRules(options: {
    readonly removeRuleIds: readonly number[];
    readonly addRules: readonly HeaderDnrRule[];
  }): Promise<void> {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [...options.removeRuleIds],
      addRules: options.addRules as unknown as chrome.declarativeNetRequest.Rule[],
    });
  }
}

export interface UpsertHeaderRuleInput {
  readonly operation?: RequestHeaderOperation | null | undefined;
  readonly name: string;
  readonly value?: string | null | undefined;
  readonly enabled?: boolean | undefined;
}

export interface UpsertUrlFilterInput {
  readonly mode: UrlFilterMode;
  readonly pattern: string;
  readonly enabled?: boolean | undefined;
}

export interface UpsertProfileInput {
  /** Existing profile ID or exact case-insensitive name. Null creates a new profile (or targets Profile 1 if empty). */
  readonly profile?: string | null | undefined;
  readonly newName?: string | null | undefined;
  readonly enabled?: boolean | null | undefined;
  readonly replaceHeaders?: boolean | undefined;
  readonly setHeaders?: readonly UpsertHeaderRuleInput[] | undefined;
  readonly removeHeaders?: readonly string[] | undefined;
  readonly replaceFilters?: boolean | undefined;
  readonly setUrlFilters?: readonly UpsertUrlFilterInput[] | undefined;
  readonly removeUrlFilters?: readonly string[] | undefined;
}

export interface RequestHeadersServiceDependencies {
  readonly store: RequestHeadersStore;
  readonly dnr: DnrRulesPort;
  readonly ids: IdGenerator;
  readonly excludedInitiatorDomains?: readonly string[] | undefined;
  readonly onChanged?: (() => void) | undefined;
}

function findProfileIndex(profiles: readonly HeaderProfile[], selector: string): number {
  const trimmed = selector.trim();
  if (trimmed.length === 0) return -1;
  const byId = profiles.findIndex((profile) => profile.id === trimmed);
  if (byId >= 0) return byId;
  const lower = trimmed.toLowerCase();
  return profiles.findIndex((profile) => profile.name.trim().toLowerCase() === lower);
}

/**
 * Owns validated request-header persistence, serialized Chrome DNR synchronization,
 * and atomic mutations shared by the Side Panel UI and AI agent tools.
 */
export class RequestHeadersService {
  readonly #dependencies: RequestHeadersServiceDependencies;
  #queue: Promise<void> = Promise.resolve();

  constructor(dependencies: RequestHeadersServiceDependencies) {
    this.#dependencies = dependencies;
  }

  async getState(): Promise<RequestHeadersState> {
    return this.#dependencies.store.get();
  }

  async getSummary(): Promise<RequestHeadersSummary> {
    return summarizeRequestHeaders(await this.#dependencies.store.get());
  }

  async evaluateUrl(url: string): Promise<UrlEvaluationResult> {
    return evaluateRequestHeadersForUrl(await this.#dependencies.store.get(), url);
  }

  /** Re-applies stored rules to Chrome DNR idempotently on background startup. */
  syncDnr(): Promise<void> {
    return this.#serialized(async () => {
      const state = await this.#dependencies.store.get();
      await this.#applyDnr(state);
    });
  }

  /** Validates, compiles to DNR, persists, and notifies subscribers atomically. */
  saveState(next: RequestHeadersState): Promise<RequestHeadersState> {
    return this.#serialized(async () => {
      const validated = this.#validateState(next);
      await this.#commit(validated);
      return validated;
    });
  }

  setGlobalPaused(paused: boolean): Promise<RequestHeadersState> {
    return this.#serialized(async () => {
      const current = await this.#dependencies.store.get();
      if (current.paused === paused) return current;
      const next: RequestHeadersState = { ...current, paused };
      await this.#commit(next);
      return next;
    });
  }

  setProfileEnabled(
    profileSelector: string,
    enabled: boolean,
  ): Promise<{ readonly state: RequestHeadersState; readonly profile: HeaderProfile }> {
    return this.#serialized(async () => {
      const current = await this.#dependencies.store.get();
      const index = findProfileIndex(current.profiles, profileSelector);
      const existing = index >= 0 ? current.profiles[index] : undefined;
      if (existing === undefined) {
        throw new RequestHeadersError(
          'HEADERS_NOT_FOUND',
          `Profile "${profileSelector}" was not found.`,
        );
      }
      const updated: HeaderProfile = { ...existing, enabled };
      const profiles = current.profiles.map((item, idx) => (idx === index ? updated : item));
      const next: RequestHeadersState = { ...current, profiles };
      await this.#commit(next);
      return { state: next, profile: updated };
    });
  }

  deleteProfile(
    profileSelector: string,
  ): Promise<{ readonly state: RequestHeadersState; readonly deletedId: string }> {
    return this.#serialized(async () => {
      const current = await this.#dependencies.store.get();
      const index = findProfileIndex(current.profiles, profileSelector);
      const existing = index >= 0 ? current.profiles[index] : undefined;
      if (existing === undefined) {
        throw new RequestHeadersError(
          'HEADERS_NOT_FOUND',
          `Profile "${profileSelector}" was not found.`,
        );
      }
      const deletedId = existing.id;
      const profiles = current.profiles.filter((_, idx) => idx !== index);
      const next: RequestHeadersState = { ...current, profiles };
      await this.#commit(next);
      return { state: next, deletedId };
    });
  }

  upsertProfile(input: UpsertProfileInput): Promise<{
    readonly state: RequestHeadersState;
    readonly profile: HeaderProfile;
    readonly created: boolean;
  }> {
    return this.#serialized(async () => {
      const current = await this.#dependencies.store.get();
      const selector = input.profile?.trim() ?? '';
      let index = selector.length > 0 ? findProfileIndex(current.profiles, selector) : -1;
      const created = index < 0;

      if (created && current.profiles.length >= MAX_HEADER_PROFILES) {
        throw new RequestHeadersError(
          'HEADERS_LIMIT_EXCEEDED',
          `Cannot create more than ${String(MAX_HEADER_PROFILES)} profiles.`,
        );
      }

      const defaultName =
        input.newName?.trim() ||
        (created && selector.length > 0 && !selector.startsWith('profile_')
          ? selector
          : `Profile ${String(current.profiles.length + 1)}`);
      if (defaultName.length === 0 || defaultName.length > MAX_PROFILE_NAME_LENGTH) {
        throw new RequestHeadersError('HEADERS_INVALID', 'Profile name is invalid.');
      }

      const existingProfile = index >= 0 ? current.profiles[index] : undefined;
      const base: HeaderProfile = existingProfile ?? {
        id: this.#dependencies.ids.create('profile'),
        name: defaultName,
        enabled: input.enabled ?? true,
        headers: [],
        filters: [],
      };

      const nextName = input.newName?.trim() ? input.newName.trim() : base.name;
      if (nextName.length > MAX_PROFILE_NAME_LENGTH) {
        throw new RequestHeadersError('HEADERS_INVALID', 'Profile name is too long.');
      }

      const nextEnabled =
        input.enabled === null || input.enabled === undefined ? base.enabled : input.enabled;

      // Update headers
      let headers: RequestHeaderEntry[] = input.replaceHeaders ? [] : [...base.headers];
      if (input.removeHeaders && input.removeHeaders.length > 0) {
        const removeSet = new Set(input.removeHeaders.map((name) => name.trim().toLowerCase()));
        headers = headers.filter((item) => !removeSet.has(item.name.trim().toLowerCase()));
      }
      for (const item of input.setHeaders ?? []) {
        const trimmedName = item.name.trim();
        const operation: RequestHeaderOperation = item.operation === 'remove' ? 'remove' : 'set';
        const value = operation === 'remove' ? '' : (item.value ?? '');
        if (
          !isValidHeaderName(trimmedName) ||
          (operation === 'set' && !isValidHeaderValue(value))
        ) {
          throw new RequestHeadersError(
            'HEADERS_INVALID',
            `Invalid request header "${trimmedName}".`,
          );
        }
        const existingIndex = headers.findIndex(
          (entry) => entry.name.trim().toLowerCase() === trimmedName.toLowerCase(),
        );
        const existingEntry = existingIndex >= 0 ? headers[existingIndex] : undefined;
        const nextEntry: RequestHeaderEntry = {
          id: existingEntry !== undefined ? existingEntry.id : this.#dependencies.ids.create('hdr'),
          enabled: item.enabled ?? true,
          operation,
          name: trimmedName,
          value,
        };
        if (existingIndex >= 0) headers[existingIndex] = nextEntry;
        else headers.push(nextEntry);
      }
      if (headers.length > MAX_HEADERS_PER_PROFILE) {
        throw new RequestHeadersError(
          'HEADERS_LIMIT_EXCEEDED',
          `A profile cannot exceed ${String(MAX_HEADERS_PER_PROFILE)} request headers.`,
        );
      }

      // Update URL filters
      let filters: UrlFilterEntry[] = input.replaceFilters ? [] : [...base.filters];
      if (input.removeUrlFilters && input.removeUrlFilters.length > 0) {
        const removeNormalized = new Set(
          input.removeUrlFilters.map((pattern) => {
            try {
              return compileUrlPattern(pattern).normalized.toLowerCase();
            } catch {
              return pattern.trim().toLowerCase();
            }
          }),
        );
        filters = filters.filter((entry) => {
          const rawLower = entry.pattern.trim().toLowerCase();
          if (removeNormalized.has(rawLower)) return false;
          try {
            return !removeNormalized.has(compileUrlPattern(entry.pattern).normalized.toLowerCase());
          } catch {
            return true;
          }
        });
      }
      for (const item of input.setUrlFilters ?? []) {
        const { normalized } = compileUrlPattern(item.pattern);
        const existingIndex = filters.findIndex((entry) => {
          if (entry.mode !== item.mode) return false;
          try {
            return (
              compileUrlPattern(entry.pattern).normalized.toLowerCase() === normalized.toLowerCase()
            );
          } catch {
            return entry.pattern.trim().toLowerCase() === normalized.toLowerCase();
          }
        });
        const existingFilter = existingIndex >= 0 ? filters[existingIndex] : undefined;
        const nextFilter: UrlFilterEntry = {
          id:
            existingFilter !== undefined ? existingFilter.id : this.#dependencies.ids.create('flt'),
          enabled: item.enabled ?? true,
          mode: item.mode,
          pattern: normalized,
        };
        if (existingIndex >= 0) filters[existingIndex] = nextFilter;
        else filters.push(nextFilter);
      }
      if (filters.length > MAX_FILTERS_PER_PROFILE) {
        throw new RequestHeadersError(
          'HEADERS_LIMIT_EXCEEDED',
          `A profile cannot exceed ${String(MAX_FILTERS_PER_PROFILE)} URL filters.`,
        );
      }

      const updatedProfile: HeaderProfile = {
        id: base.id,
        name: nextName,
        enabled: nextEnabled,
        headers,
        filters,
      };

      const profiles =
        index >= 0
          ? current.profiles.map((item, idx) => (idx === index ? updatedProfile : item))
          : [...current.profiles, updatedProfile];
      if (index < 0) index = profiles.length - 1;

      const next: RequestHeadersState = { ...current, profiles };
      await this.#commit(next);
      return { state: next, profile: updatedProfile, created };
    });
  }

  #validateState(state: RequestHeadersState): RequestHeadersState {
    const parsed = requestHeadersStateSchema.safeParse(state);
    if (!parsed.success) {
      throw new RequestHeadersError('HEADERS_INVALID', 'Request header rules are invalid.');
    }
    // Validate every enabled non-empty URL pattern eagerly so invalid rules fail closed.
    for (const profile of parsed.data.profiles) {
      for (const filter of profile.filters) {
        if (filter.enabled && filter.pattern.trim().length > 0) {
          compileUrlPattern(filter.pattern);
        }
      }
    }
    return parsed.data;
  }

  async #commit(state: RequestHeadersState): Promise<void> {
    await this.#applyDnr(state);
    await this.#dependencies.store.save(state);
    this.#dependencies.onChanged?.();
  }

  async #applyDnr(state: RequestHeadersState): Promise<void> {
    const addRules = compileHeaderDnrRules(state, {
      excludedInitiatorDomains: this.#dependencies.excludedInitiatorDomains,
    });
    try {
      const removeRuleIds = await this.#dependencies.dnr.getDynamicRuleIds();
      await this.#dependencies.dnr.updateDynamicRules({ removeRuleIds, addRules });
    } catch (error) {
      if (error instanceof RequestHeadersError) throw error;
      throw new RequestHeadersError(
        'HEADERS_SYNC_FAILED',
        'Failed to apply Chrome declarativeNetRequest rules.',
      );
    }
  }

  #serialized<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(operation, operation);
    this.#queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
