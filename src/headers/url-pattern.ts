import { MAX_URL_PATTERN_LENGTH, RequestHeadersError } from './header-types';

const FORBIDDEN_WHITESPACE_OR_CTRL = /[\s\r\n\0]/;
const EXPLICIT_SCHEME_PATTERN = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//;
const NON_HTTP_COLON_SCHEME = /^(?:javascript|data|blob|file|about|chrome|chrome-extension|edge):/i;
const REGEX_META_CHARS = /[.+^${}()|[\]\\]/g;

export interface NormalizedUrlPattern {
  readonly normalized: string;
  readonly regexFilter: string;
}

/**
 * Validates and normalizes a ModHeader-style URL wildcard pattern into a bounded RE2 regex.
 * Supports full wildcard URLs (`*://*.staging.example.com/*`, `https://api.example.com/v1/*`)
 * and host/path shorthands (`*.staging.example.com/*`, `api.example.com`).
 */
export function compileUrlPattern(rawPattern: string): NormalizedUrlPattern {
  const trimmed = rawPattern.trim();
  if (trimmed.length === 0) {
    throw new RequestHeadersError('HEADERS_INVALID', 'URL pattern cannot be empty.');
  }
  if (trimmed.length > MAX_URL_PATTERN_LENGTH) {
    throw new RequestHeadersError('HEADERS_INVALID', 'URL pattern is too long.');
  }
  if (FORBIDDEN_WHITESPACE_OR_CTRL.test(trimmed)) {
    throw new RequestHeadersError('HEADERS_INVALID', 'URL pattern cannot contain whitespace.');
  }
  if (NON_HTTP_COLON_SCHEME.test(trimmed)) {
    throw new RequestHeadersError(
      'HEADERS_INVALID',
      'Only HTTP and HTTPS URL patterns are supported.',
    );
  }

  let normalized: string;
  if (trimmed.startsWith('*://')) {
    normalized = trimmed;
  } else {
    const schemeMatch = EXPLICIT_SCHEME_PATTERN.exec(trimmed);
    if (schemeMatch !== null) {
      const scheme = (schemeMatch[1] ?? '').toLowerCase();
      if (scheme !== 'http' && scheme !== 'https') {
        throw new RequestHeadersError(
          'HEADERS_INVALID',
          'Only HTTP and HTTPS URL patterns are supported.',
        );
      }
      normalized = `${scheme}://${trimmed.slice(schemeMatch[0].length)}`;
    } else if (trimmed.includes('://')) {
      throw new RequestHeadersError('HEADERS_INVALID', 'Invalid URL pattern scheme.');
    } else {
      normalized = trimmed.includes('/') ? `*://${trimmed}` : `*://${trimmed}/*`;
    }
  }

  let schemeRegex: string;
  let remainder: string;
  if (normalized.startsWith('*://')) {
    schemeRegex = 'https?://';
    remainder = normalized.slice(4);
  } else if (normalized.startsWith('https://')) {
    schemeRegex = 'https://';
    remainder = normalized.slice(8);
  } else {
    schemeRegex = 'http://';
    remainder = normalized.slice(7);
  }

  if (remainder.length === 0) {
    throw new RequestHeadersError(
      'HEADERS_INVALID',
      'URL pattern must include a host or wildcard.',
    );
  }

  const bodyRegex = remainder
    .replace(REGEX_META_CHARS, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  const regexFilter = `^${schemeRegex}${bodyRegex}$`;

  if (regexFilter.length > 2_048) {
    throw new RequestHeadersError('HEADERS_INVALID', 'Compiled URL pattern exceeds regex limit.');
  }

  return { normalized, regexFilter };
}

/**
 * Extracts a bare lowercase hostname when a URL pattern represents a scheme-agnostic,
 * port-free, host-wide rule (`*://example.com/*` or `example.com`), suitable for
 * Chrome DNR `excludedRequestDomains` without affecting other profiles.
 */
const PLAIN_DOMAIN_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

export function extractDomainWideExclude(rawPattern: string): string | null {
  const { normalized } = compileUrlPattern(rawPattern);
  if (!normalized.startsWith('*://') || !normalized.endsWith('/*')) return null;
  const host = normalized.slice(4, -2).toLowerCase();
  if (host.length === 0 || host.includes('/') || !PLAIN_DOMAIN_PATTERN.test(host)) {
    return null;
  }
  return host;
}

/** Tests whether a concrete HTTP(S) URL matches a compiled RE2 regexFilter case-insensitively. */
export function matchesCompiledRegex(regexFilter: string, url: string): boolean {
  try {
    return new RegExp(regexFilter, 'i').test(url);
  } catch {
    return false;
  }
}

/** Formats a web page URL into a convenient host-scoped wildcard filter (`*://host/*`). */
export function urlPatternForPageUrl(pageUrl: string): string | null {
  try {
    const parsed = new URL(pageUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return `*://${parsed.host}/*`;
  } catch {
    return null;
  }
}
