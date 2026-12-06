import {
  isValidHeaderName,
  isValidHeaderValue,
  MAX_HEADER_DNR_RULES,
  RequestHeadersError,
  type RequestHeaderOperation,
  type RequestHeadersState,
} from './header-types';
import { compileUrlPattern, extractDomainWideExclude, matchesCompiledRegex } from './url-pattern';

export const HEADER_DNR_RULE_ID_BASE = 10_000;
export const HEADER_DNR_RULE_ID_LIMIT = 19_999;

export type HeaderDnrResourceType =
  | 'main_frame'
  | 'sub_frame'
  | 'stylesheet'
  | 'script'
  | 'image'
  | 'font'
  | 'object'
  | 'xmlhttprequest'
  | 'ping'
  | 'csp_report'
  | 'media'
  | 'websocket'
  | 'webtransport'
  | 'webbundle'
  | 'other';

export const HEADER_DNR_RESOURCE_TYPES: readonly HeaderDnrResourceType[] = [
  'main_frame',
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'csp_report',
  'media',
  'websocket',
  'webtransport',
  'webbundle',
  'other',
];

export type HeaderDnrModifyHeaderInfo =
  | {
      readonly header: string;
      readonly operation: 'set';
      readonly value: string;
    }
  | {
      readonly header: string;
      readonly operation: 'remove';
    };

export interface HeaderDnrCondition {
  readonly regexFilter: string;
  readonly isUrlFilterCaseSensitive: false;
  readonly resourceTypes: readonly HeaderDnrResourceType[];
  readonly excludedRequestDomains?: readonly string[] | undefined;
  readonly excludedInitiatorDomains?: readonly string[] | undefined;
}

export type HeaderDnrAction =
  | {
      readonly type: 'modifyHeaders';
      readonly requestHeaders: readonly HeaderDnrModifyHeaderInfo[];
    }
  | {
      readonly type: 'allow';
    };

export interface HeaderDnrRule {
  readonly id: number;
  readonly priority: number;
  readonly action: HeaderDnrAction;
  readonly condition: HeaderDnrCondition;
}

const ANY_WEB_URL_REGEX = '^https?://.*$';

export interface CompileDnrOptions {
  readonly excludedInitiatorDomains?: readonly string[] | undefined;
}

export interface CompiledProfileRuleInfo {
  readonly rule: HeaderDnrRule;
  readonly profileId: string;
  readonly profileName: string;
}

export interface EvaluatedHeaderMatch {
  readonly name: string;
  readonly operation: RequestHeaderOperation;
  readonly value: string;
  readonly profileId: string;
  readonly profileName: string;
}

export interface UrlEvaluationResult {
  readonly paused: boolean;
  readonly validUrl: boolean;
  readonly matchedHeaders: readonly EvaluatedHeaderMatch[];
}

/**
 * Compiles all enabled request-header profiles into deterministic Chrome DNR dynamic rules.
 *
 * Precedence & isolation semantics:
 * - When `state.paused` is true, zero rules are emitted.
 * - Enabled profiles run concurrently; later profiles receive strictly higher DNR priorities
 *   so same-name headers follow predictable left-to-right override order.
 * - For a profile with active `include` filters, one `modifyHeaders` rule is emitted per include.
 * - For a profile with active `exclude` filters, an `allow` rule at `priority + 1` suppresses
 *   matching lower-or-equal priority `modifyHeaders` rules (matching Chrome MV3 DNR evaluation).
 * - `excludedInitiatorDomains` isolates the extension's own background/provider fetch calls so
 *   broad wildcard rules never corrupt model or sandbox requests.
 */
export function compileHeaderDnrRulesDetailed(
  state: RequestHeadersState,
  options: CompileDnrOptions = {},
): readonly CompiledProfileRuleInfo[] {
  if (state.paused) return [];

  const excludedInitiators = (options.excludedInitiatorDomains ?? [])
    .map((domain) => domain.trim())
    .filter((domain) => domain.length > 0);
  const compiled: CompiledProfileRuleInfo[] = [];
  let nextRuleId = HEADER_DNR_RULE_ID_BASE;

  const pushRule = (profileId: string, profileName: string, rule: HeaderDnrRule): void => {
    if (compiled.length >= MAX_HEADER_DNR_RULES || rule.id > HEADER_DNR_RULE_ID_LIMIT) {
      throw new RequestHeadersError(
        'HEADERS_LIMIT_EXCEEDED',
        `Compiled rules exceed the maximum limit of ${String(MAX_HEADER_DNR_RULES)} rules.`,
      );
    }
    compiled.push({ rule, profileId, profileName });
  };

  for (const [profileIndex, profile] of state.profiles.entries()) {
    if (!profile.enabled) continue;

    // Deduplicate same-name headers within a profile (last enabled entry wins).
    const dedupedHeaders = new Map<
      string,
      { name: string; operation: RequestHeaderOperation; value: string }
    >();
    for (const header of profile.headers) {
      if (!header.enabled) continue;
      const trimmedName = header.name.trim();
      if (trimmedName.length === 0) continue;
      const operation: RequestHeaderOperation = header.operation === 'remove' ? 'remove' : 'set';
      if (
        !isValidHeaderName(trimmedName) ||
        (operation === 'set' && !isValidHeaderValue(header.value))
      ) {
        throw new RequestHeadersError(
          'HEADERS_INVALID',
          `Invalid request header "${trimmedName}" in profile "${profile.name}".`,
        );
      }
      dedupedHeaders.set(trimmedName.toLowerCase(), {
        name: trimmedName,
        operation,
        value: operation === 'remove' ? '' : header.value,
      });
    }
    if (dedupedHeaders.size === 0) continue;

    const requestHeaders: HeaderDnrModifyHeaderInfo[] = [...dedupedHeaders.values()].map(
      ({ name, operation, value }) =>
        operation === 'remove'
          ? {
              header: name,
              operation: 'remove',
            }
          : {
              header: name,
              operation: 'set',
              value,
            },
    );

    const includeRegexes: string[] = [];
    const excludeRegexes: string[] = [];
    const excludedDomainSet = new Set<string>();
    for (const filter of profile.filters) {
      if (!filter.enabled) continue;
      if (filter.pattern.trim().length === 0) continue;
      if (filter.mode === 'include') {
        includeRegexes.push(compileUrlPattern(filter.pattern).regexFilter);
      } else {
        const domainWide = extractDomainWideExclude(filter.pattern);
        if (domainWide !== null) excludedDomainSet.add(domainWide);
        else excludeRegexes.push(compileUrlPattern(filter.pattern).regexFilter);
      }
    }

    const basePriority = (profileIndex + 1) * 10;
    const matchRegexes = includeRegexes.length > 0 ? includeRegexes : [ANY_WEB_URL_REGEX];
    const excludedRequestDomains = [...excludedDomainSet];

    const baseCondition = {
      isUrlFilterCaseSensitive: false as const,
      resourceTypes: [...HEADER_DNR_RESOURCE_TYPES],
      ...(excludedInitiators.length > 0 ? { excludedInitiatorDomains: excludedInitiators } : {}),
    };

    for (const regexFilter of matchRegexes) {
      pushRule(profile.id, profile.name, {
        id: nextRuleId++,
        priority: basePriority,
        action: {
          type: 'modifyHeaders',
          requestHeaders,
        },
        condition: {
          ...baseCondition,
          regexFilter,
          ...(excludedRequestDomains.length > 0 ? { excludedRequestDomains } : {}),
        },
      });
    }

    for (const regexFilter of excludeRegexes) {
      pushRule(profile.id, profile.name, {
        id: nextRuleId++,
        priority: basePriority + 1,
        action: {
          type: 'allow',
        },
        condition: {
          ...baseCondition,
          regexFilter,
        },
      });
    }
  }

  return compiled;
}

export function compileHeaderDnrRules(
  state: RequestHeadersState,
  options: CompileDnrOptions = {},
): readonly HeaderDnrRule[] {
  return compileHeaderDnrRulesDetailed(state, options).map((entry) => entry.rule);
}

function matchesExcludedRequestDomains(
  domains: readonly string[] | undefined,
  hostname: string,
): boolean {
  if (domains === undefined || domains.length === 0) return false;
  const lower = hostname.toLowerCase();
  return domains.some((domain) => {
    const target = domain.toLowerCase();
    return lower === target || lower.endsWith(`.${target}`);
  });
}

/**
 * Evaluates which request headers Chrome DNR will inject for a concrete HTTP(S) URL,
 * using the exact compiled rule precedence (including `excludedRequestDomains` and `allow`).
 */
export function evaluateRequestHeadersForUrl(
  state: RequestHeadersState,
  url: string,
): UrlEvaluationResult {
  const trimmedUrl = url.trim();
  let validUrl: boolean;
  let hostname = '';
  try {
    const parsed = new URL(trimmedUrl);
    validUrl = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    hostname = parsed.hostname;
  } catch {
    validUrl = false;
  }
  if (!validUrl) {
    return { paused: state.paused, validUrl: false, matchedHeaders: [] };
  }
  if (state.paused) {
    return { paused: true, validUrl: true, matchedHeaders: [] };
  }

  let compiled: readonly CompiledProfileRuleInfo[];
  try {
    compiled = compileHeaderDnrRulesDetailed(state);
  } catch {
    return { paused: false, validUrl: true, matchedHeaders: [] };
  }

  let highestMatchingAllowPriority = 0;
  for (const entry of compiled) {
    if (entry.rule.action.type !== 'allow') continue;
    if (matchesCompiledRegex(entry.rule.condition.regexFilter, trimmedUrl)) {
      highestMatchingAllowPriority = Math.max(highestMatchingAllowPriority, entry.rule.priority);
    }
  }

  // Apply matching modifyHeaders rules in ascending priority order (higher priority overrides).
  const matchingModifyRules = compiled
    .filter(
      (entry) =>
        entry.rule.action.type === 'modifyHeaders' &&
        entry.rule.priority > highestMatchingAllowPriority &&
        !matchesExcludedRequestDomains(entry.rule.condition.excludedRequestDomains, hostname) &&
        matchesCompiledRegex(entry.rule.condition.regexFilter, trimmedUrl),
    )
    .sort((left, right) => left.rule.priority - right.rule.priority);

  const merged = new Map<string, EvaluatedHeaderMatch>();
  for (const entry of matchingModifyRules) {
    if (entry.rule.action.type !== 'modifyHeaders') continue;
    for (const header of entry.rule.action.requestHeaders) {
      merged.set(header.header.toLowerCase(), {
        name: header.header,
        operation: header.operation,
        value: header.operation === 'set' ? header.value : '',
        profileId: entry.profileId,
        profileName: entry.profileName,
      });
    }
  }

  return {
    paused: false,
    validUrl: true,
    matchedHeaders: [...merged.values()],
  };
}
