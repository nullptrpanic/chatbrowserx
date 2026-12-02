const SENSITIVE_URL_PARAM_NAME =
  /(?:^|[-_])(?:authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|token|secret|password|passwd|api[-_]?key|credential|session)(?:$|[-_])/i;

/** Returns whether a header, query parameter, or JSON key name carries credential material. */
export function isSensitiveFieldName(name: string): boolean {
  const normalized = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .replace(/[^a-z0-9]+/gi, '_');
  return (
    SENSITIVE_URL_PARAM_NAME.test(normalized) ||
    /(?:access|refresh|id)[-_]?token/i.test(name) ||
    /(?:authorization|cookie|token|secret|password|passwd|apikey|credential|session(?:id)?)$/i.test(
      name,
    )
  );
}

/**
 * Removes URL credentials, fragments (such as OAuth or Sandbox viewer tokens), and sensitive
 * query values before a URL enters model-visible tool outputs.
 */
export function sanitizeModelVisibleUrl(
  rawUrl: string | null | undefined,
  maxLength = 4_096,
): string | null {
  if (rawUrl === null || rawUrl === undefined || rawUrl.length === 0) return null;
  try {
    const parsed = new URL(rawUrl);
    let mutated = false;
    if (parsed.username.length > 0) {
      parsed.username = '';
      mutated = true;
    }
    if (parsed.password.length > 0) {
      parsed.password = '';
      mutated = true;
    }
    if (parsed.hash.length > 0 || rawUrl.includes('#')) {
      parsed.hash = '';
      mutated = true;
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (isSensitiveFieldName(key)) {
        parsed.searchParams.set(key, '[redacted]');
        mutated = true;
      }
    }
    return (mutated ? parsed.toString() : rawUrl).slice(0, maxLength);
  } catch {
    const withoutFragment = rawUrl.split('#', 1)[0] ?? '';
    const withoutUserInfo = withoutFragment.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1');
    return withoutUserInfo.slice(0, maxLength);
  }
}

/** Recursively sanitizes `url` string fields inside bounded browser tool output payloads. */
export function sanitizeBrowserOutputUrls<T>(value: T, depth = 0): T {
  if (depth > 12 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeBrowserOutputUrls(item, depth + 1)) as unknown as T;
  }
  const source = value as Record<string, unknown>;
  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(source)) {
    if (key === 'url' && typeof entry === 'string') {
      sanitized[key] = sanitizeModelVisibleUrl(entry) ?? '';
    } else if (entry !== null && typeof entry === 'object') {
      sanitized[key] = sanitizeBrowserOutputUrls(entry, depth + 1);
    } else {
      sanitized[key] = entry;
    }
  }
  return sanitized as T;
}
