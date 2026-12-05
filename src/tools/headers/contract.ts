import { z } from 'zod';
import {
  MAX_FILTERS_PER_PROFILE,
  MAX_HEADER_NAME_LENGTH,
  MAX_HEADER_VALUE_LENGTH,
  MAX_HEADERS_PER_PROFILE,
  MAX_PROFILE_NAME_LENGTH,
  MAX_URL_PATTERN_LENGTH,
} from '../../headers/header-types';
import { strictFunctionTool, strictObjectSchema } from '../model-tool';

const nullableString = (maxLength: number) => ({
  anyOf: [{ type: 'string', minLength: 1, maxLength }, { type: 'null' }],
});

const nullableBoolean = {
  anyOf: [{ type: 'boolean' }, { type: 'null' }],
} as const;

export const headersGetSchema = z
  .object({
    testUrl: z.string().trim().min(1).max(4_096).nullable(),
  })
  .strict();

export type HeadersGetInput = z.infer<typeof headersGetSchema>;

export const headersGetDefinition = strictFunctionTool(
  'headers.get',
  'Inspect current HTTP request-header modification profiles, global pause state, and optionally test which headers match a concrete HTTP(S) URL. Sensitive header values (such as Authorization or Cookie) are redacted in output. Pass testUrl=null when only listing profiles.',
  {
    testUrl: nullableString(4_096),
  },
);

const headerRuleInputSchema = z
  .object({
    operation: z.enum(['set', 'remove']),
    name: z.string().trim().min(1).max(MAX_HEADER_NAME_LENGTH),
    value: z.string().max(MAX_HEADER_VALUE_LENGTH),
    enabled: z.boolean(),
  })
  .strict();

const urlFilterInputSchema = z
  .object({
    mode: z.enum(['include', 'exclude']),
    pattern: z.string().trim().min(1).max(MAX_URL_PATTERN_LENGTH),
    enabled: z.boolean(),
  })
  .strict();

const upsertProfileOperationSchema = z
  .object({
    action: z.literal('upsert_profile'),
    profile: z.string().trim().min(1).max(128).nullable(),
    newName: z.string().trim().min(1).max(MAX_PROFILE_NAME_LENGTH).nullable(),
    enabled: z.boolean().nullable(),
    replaceHeaders: z.boolean(),
    setHeaders: z.array(headerRuleInputSchema).max(MAX_HEADERS_PER_PROFILE),
    removeHeaders: z
      .array(z.string().trim().min(1).max(MAX_HEADER_NAME_LENGTH))
      .max(MAX_HEADERS_PER_PROFILE),
    replaceFilters: z.boolean(),
    setUrlFilters: z.array(urlFilterInputSchema).max(MAX_FILTERS_PER_PROFILE),
    removeUrlFilters: z
      .array(z.string().trim().min(1).max(MAX_URL_PATTERN_LENGTH))
      .max(MAX_FILTERS_PER_PROFILE),
  })
  .strict();

const setProfileEnabledOperationSchema = z
  .object({
    action: z.literal('set_profile_enabled'),
    profile: z.string().trim().min(1).max(128),
    enabled: z.boolean(),
  })
  .strict();

const deleteProfileOperationSchema = z
  .object({
    action: z.literal('delete_profile'),
    profile: z.string().trim().min(1).max(128),
  })
  .strict();

const setPausedOperationSchema = z
  .object({
    action: z.literal('set_paused'),
    paused: z.boolean(),
  })
  .strict();

export const headersManageSchema = z
  .object({
    operation: z.discriminatedUnion('action', [
      upsertProfileOperationSchema,
      setProfileEnabledOperationSchema,
      deleteProfileOperationSchema,
      setPausedOperationSchema,
    ]),
  })
  .strict();

export type HeadersManageInput = z.infer<typeof headersManageSchema>;

export const headersManageDefinition = strictFunctionTool(
  'headers.manage',
  'Create, update, enable/disable, delete, or globally pause HTTP request-header modification profiles (Request Headers + URL Pattern filters only). All enabled profiles apply concurrently; later profiles override earlier ones for the same header name. In `upsert_profile`, each item in `setHeaders` specifies `operation: "set"` (set/replace outgoing header with `value`) or `operation: "remove"` (strip outgoing header from HTTP requests; pass `value: ""`), while `removeHeaders` removes rule entries from the profile itself. Pass an existing profile ID or name in `profile` to update it, or `null` (or a new name) to create a new profile. Scope rules with URL patterns (e.g. `*://*.staging.example.com/*`) whenever the user specifies target domains or paths.',
  {
    operation: {
      anyOf: [
        strictObjectSchema({
          action: { type: 'string', enum: ['upsert_profile'] },
          profile: nullableString(128),
          newName: nullableString(MAX_PROFILE_NAME_LENGTH),
          enabled: nullableBoolean,
          replaceHeaders: { type: 'boolean' },
          setHeaders: {
            type: 'array',
            maxItems: MAX_HEADERS_PER_PROFILE,
            items: strictObjectSchema({
              operation: { type: 'string', enum: ['set', 'remove'] },
              name: { type: 'string', minLength: 1, maxLength: MAX_HEADER_NAME_LENGTH },
              value: { type: 'string', maxLength: MAX_HEADER_VALUE_LENGTH },
              enabled: { type: 'boolean' },
            }),
          },
          removeHeaders: {
            type: 'array',
            maxItems: MAX_HEADERS_PER_PROFILE,
            items: { type: 'string', minLength: 1, maxLength: MAX_HEADER_NAME_LENGTH },
          },
          replaceFilters: { type: 'boolean' },
          setUrlFilters: {
            type: 'array',
            maxItems: MAX_FILTERS_PER_PROFILE,
            items: strictObjectSchema({
              mode: { type: 'string', enum: ['include', 'exclude'] },
              pattern: { type: 'string', minLength: 1, maxLength: MAX_URL_PATTERN_LENGTH },
              enabled: { type: 'boolean' },
            }),
          },
          removeUrlFilters: {
            type: 'array',
            maxItems: MAX_FILTERS_PER_PROFILE,
            items: { type: 'string', minLength: 1, maxLength: MAX_URL_PATTERN_LENGTH },
          },
        }),
        strictObjectSchema({
          action: { type: 'string', enum: ['set_profile_enabled'] },
          profile: { type: 'string', minLength: 1, maxLength: 128 },
          enabled: { type: 'boolean' },
        }),
        strictObjectSchema({
          action: { type: 'string', enum: ['delete_profile'] },
          profile: { type: 'string', minLength: 1, maxLength: 128 },
        }),
        strictObjectSchema({
          action: { type: 'string', enum: ['set_paused'] },
          paused: { type: 'boolean' },
        }),
      ],
    },
  },
);
