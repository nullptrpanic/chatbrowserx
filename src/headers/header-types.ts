import { z } from 'zod';

export const MAX_HEADER_PROFILES = 30;
export const MAX_HEADERS_PER_PROFILE = 50;
export const MAX_FILTERS_PER_PROFILE = 30;
export const MAX_PROFILE_NAME_LENGTH = 64;
export const MAX_HEADER_NAME_LENGTH = 256;
export const MAX_HEADER_VALUE_LENGTH = 8_192;
export const MAX_URL_PATTERN_LENGTH = 1_024;
export const MAX_HEADER_DNR_RULES = 200;

export const RFC7230_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_HEADER_VALUE_PATTERN = /[\r\n\0]/;
const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'x-auth-token',
]);

export type UrlFilterMode = 'include' | 'exclude';
export type RequestHeaderOperation = 'set' | 'remove';

export interface RequestHeaderEntry {
  readonly id: string;
  readonly enabled: boolean;
  readonly operation: RequestHeaderOperation;
  readonly name: string;
  readonly value: string;
}

export interface UrlFilterEntry {
  readonly id: string;
  readonly enabled: boolean;
  readonly mode: UrlFilterMode;
  readonly pattern: string;
}

export interface HeaderProfile {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly headers: readonly RequestHeaderEntry[];
  readonly filters: readonly UrlFilterEntry[];
}

export interface RequestHeadersState {
  readonly paused: boolean;
  readonly profiles: readonly HeaderProfile[];
}

export interface RequestHeadersSummary {
  readonly paused: boolean;
  readonly activeProfileCount: number;
  readonly activeHeaderCount: number;
}

export type RequestHeadersErrorCode =
  'HEADERS_INVALID' | 'HEADERS_NOT_FOUND' | 'HEADERS_LIMIT_EXCEEDED' | 'HEADERS_SYNC_FAILED';

/** Public, secret-free error surfaced across UI and AI tool boundaries. */
export class RequestHeadersError extends Error {
  readonly code: RequestHeadersErrorCode;

  constructor(code: RequestHeadersErrorCode, message: string) {
    super(message);
    this.name = 'RequestHeadersError';
    this.code = code;
  }
}

export function isValidHeaderName(name: string): boolean {
  const trimmed = name.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= MAX_HEADER_NAME_LENGTH &&
    RFC7230_HEADER_NAME_PATTERN.test(trimmed)
  );
}

export function isValidHeaderValue(value: string): boolean {
  return value.length <= MAX_HEADER_VALUE_LENGTH && !CONTROL_HEADER_VALUE_PATTERN.test(value);
}

export function isSensitiveHeaderName(name: string): boolean {
  return SENSITIVE_HEADER_NAMES.has(name.trim().toLowerCase());
}

const identifierSchema = z.string().trim().min(1).max(128);

export const requestHeaderEntrySchema = z
  .object({
    id: identifierSchema,
    enabled: z.boolean(),
    operation: z.enum(['set', 'remove']).default('set'),
    name: z
      .string()
      .max(MAX_HEADER_NAME_LENGTH)
      .refine((value) => value.trim().length === 0 || isValidHeaderName(value), {
        message: 'Invalid HTTP header name.',
      }),
    value: z.string().max(MAX_HEADER_VALUE_LENGTH).refine(isValidHeaderValue, {
      message: 'Header value cannot contain CR, LF, or NUL characters.',
    }),
  })
  .strict();

export const urlFilterEntrySchema: z.ZodType<UrlFilterEntry> = z
  .object({
    id: identifierSchema,
    enabled: z.boolean(),
    mode: z.enum(['include', 'exclude']),
    pattern: z.string().max(MAX_URL_PATTERN_LENGTH),
  })
  .strict();

export const headerProfileSchema = z
  .object({
    id: identifierSchema,
    name: z.string().trim().min(1).max(MAX_PROFILE_NAME_LENGTH),
    enabled: z.boolean(),
    headers: z.array(requestHeaderEntrySchema).max(MAX_HEADERS_PER_PROFILE),
    filters: z.array(urlFilterEntrySchema).max(MAX_FILTERS_PER_PROFILE),
  })
  .strict();

export const requestHeadersStateSchema = z
  .object({
    paused: z.boolean(),
    profiles: z
      .array(headerProfileSchema)
      .max(MAX_HEADER_PROFILES)
      .refine(
        (profiles) => new Set(profiles.map((profile) => profile.id)).size === profiles.length,
        {
          message: 'Profile IDs must be unique.',
        },
      ),
  })
  .strict();

export const requestHeadersSummarySchema: z.ZodType<RequestHeadersSummary> = z
  .object({
    paused: z.boolean(),
    activeProfileCount: z.number().int().nonnegative(),
    activeHeaderCount: z.number().int().nonnegative(),
  })
  .strict();

export const DEFAULT_REQUEST_HEADERS_STATE: RequestHeadersState = Object.freeze({
  paused: false,
  profiles: [
    {
      id: 'profile_default',
      name: 'Profile 1',
      enabled: true,
      headers: [],
      filters: [],
    },
  ],
});

export function summarizeRequestHeaders(state: RequestHeadersState): RequestHeadersSummary {
  let activeProfileCount = 0;
  let activeHeaderCount = 0;
  for (const profile of state.profiles) {
    if (!profile.enabled) continue;
    const enabledHeaders = profile.headers.filter(
      (header) => header.enabled && isValidHeaderName(header.name),
    ).length;
    if (enabledHeaders > 0) {
      activeProfileCount += 1;
      activeHeaderCount += enabledHeaders;
    }
  }
  return {
    paused: state.paused,
    activeProfileCount,
    activeHeaderCount,
  };
}
