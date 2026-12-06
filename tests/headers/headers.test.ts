import { describe, expect, it, vi } from 'vitest';
import type { StorageAreaPort } from '../../src/persistence/storage-area';
import {
  compileHeaderDnrRules,
  evaluateRequestHeadersForUrl,
  HEADER_DNR_RULE_ID_BASE,
  type HeaderDnrRule,
} from '../../src/headers/dnr-compiler';
import {
  DEFAULT_REQUEST_HEADERS_STATE,
  isSensitiveHeaderName,
  RequestHeadersError,
  summarizeRequestHeaders,
  type RequestHeadersState,
} from '../../src/headers/header-types';
import { RequestHeadersService, type DnrRulesPort } from '../../src/headers/headers-service';
import { ChromeRequestHeadersStore } from '../../src/headers/headers-store';
import { compileUrlPattern, urlPatternForPageUrl } from '../../src/headers/url-pattern';

function createMemoryStorage(): StorageAreaPort {
  const data = new Map<string, unknown>();
  return {
    async get(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const key of list) {
        if (data.has(key)) out[key] = data.get(key);
      }
      return out;
    },
    async set(items) {
      for (const [key, value] of Object.entries(items)) {
        data.set(key, structuredClone(value));
      }
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        data.delete(key);
      }
    },
  };
}

function createFakeDnr(): DnrRulesPort & { rules: HeaderDnrRule[]; failNext: boolean } {
  const port = {
    rules: [] as HeaderDnrRule[],
    failNext: false,
    async getDynamicRuleIds() {
      return port.rules.map((rule) => rule.id);
    },
    async updateDynamicRules(options: {
      readonly removeRuleIds: readonly number[];
      readonly addRules: readonly HeaderDnrRule[];
    }) {
      if (port.failNext) {
        port.failNext = false;
        throw new Error('DNR update rejected');
      }
      const removed = new Set(options.removeRuleIds);
      port.rules = [...port.rules.filter((rule) => !removed.has(rule.id)), ...options.addRules];
    },
  };
  return port;
}

describe('url-pattern', () => {
  it('normalizes wildcard patterns and shorthands into RE2 regexes', () => {
    expect(compileUrlPattern('*://*.staging.example.com/*')).toEqual({
      normalized: '*://*.staging.example.com/*',
      regexFilter: '^https?://.*\\.staging\\.example\\.com/.*$',
    });
    expect(compileUrlPattern('api.example.com')).toEqual({
      normalized: '*://api.example.com/*',
      regexFilter: '^https?://api\\.example\\.com/.*$',
    });
    expect(compileUrlPattern('*.example.com/v1/*')).toEqual({
      normalized: '*://*.example.com/v1/*',
      regexFilter: '^https?://.*\\.example\\.com/v1/.*$',
    });
    expect(compileUrlPattern('https://localhost:3000/api?v=1')).toEqual({
      normalized: 'https://localhost:3000/api?v=1',
      regexFilter: '^https://localhost:3000/api.v=1$',
    });
  });

  it('rejects non-http(s) schemes and whitespace', () => {
    expect(() => compileUrlPattern('chrome://extensions/*')).toThrow(RequestHeadersError);
    expect(() => compileUrlPattern('chrome-extension://abc/*')).toThrow(RequestHeadersError);
    expect(() => compileUrlPattern('file:///etc/passwd')).toThrow(RequestHeadersError);
    expect(() => compileUrlPattern('javascript:alert(1)')).toThrow(RequestHeadersError);
    expect(() => compileUrlPattern('https://example.com /bad')).toThrow(RequestHeadersError);
  });

  it('formats page URLs into host-scoped patterns', () => {
    expect(urlPatternForPageUrl('https://api.staging.example.com:8443/v1/orders')).toBe(
      '*://api.staging.example.com:8443/*',
    );
    expect(urlPatternForPageUrl('chrome://extensions')).toBeNull();
  });
});

describe('dnr-compiler and URL evaluator', () => {
  const multiProfileState: RequestHeadersState = {
    paused: false,
    profiles: [
      {
        id: 'p1',
        name: 'Profile 1',
        enabled: true,
        headers: [
          { id: 'h1', enabled: true, operation: 'set', name: 'X-Env', value: 'base' },
          { id: 'h2', enabled: true, operation: 'set', name: 'X-Trace', value: '1' },
          { id: 'h3', enabled: false, operation: 'set', name: 'X-Disabled', value: 'no' },
        ],
        filters: [
          { id: 'f1', enabled: true, mode: 'include', pattern: '*://*.staging.example.com/*' },
        ],
      },
      {
        id: 'p2',
        name: 'Profile 2',
        enabled: true,
        headers: [
          { id: 'h4', enabled: true, operation: 'set', name: 'X-Env', value: 'override' },
          { id: 'h5', enabled: true, operation: 'set', name: 'X-Canary', value: 'v2' },
          { id: 'h7', enabled: true, operation: 'remove', name: 'Referer', value: '' },
        ],
        filters: [
          { id: 'f2', enabled: true, mode: 'include', pattern: '*://api.staging.example.com/*' },
          {
            id: 'f3',
            enabled: true,
            mode: 'exclude',
            pattern: '*://api.staging.example.com/health*',
          },
        ],
      },
      {
        id: 'p3',
        name: 'Disabled Profile',
        enabled: false,
        headers: [{ id: 'h6', enabled: true, operation: 'set', name: 'X-Off', value: 'off' }],
        filters: [],
      },
    ],
  };

  it('compiles concurrent enabled profiles with ascending priority and initiator exclusion', () => {
    const rules = compileHeaderDnrRules(multiProfileState, {
      excludedInitiatorDomains: ['ext-id-123'],
    });
    expect(rules).toHaveLength(3);
    expect(rules[0]).toMatchObject({
      id: HEADER_DNR_RULE_ID_BASE,
      priority: 10,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'X-Env', operation: 'set', value: 'base' },
          { header: 'X-Trace', operation: 'set', value: '1' },
        ],
      },
      condition: {
        regexFilter: '^https?://.*\\.staging\\.example\\.com/.*$',
        isUrlFilterCaseSensitive: false,
        excludedInitiatorDomains: ['ext-id-123'],
      },
    });
    expect(rules[1]).toMatchObject({
      id: HEADER_DNR_RULE_ID_BASE + 1,
      priority: 20,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'X-Env', operation: 'set', value: 'override' },
          { header: 'X-Canary', operation: 'set', value: 'v2' },
          { header: 'Referer', operation: 'remove' },
        ],
      },
    });
    expect(
      rules[1]?.action.type === 'modifyHeaders' ? rules[1].action.requestHeaders[2] : undefined,
    ).not.toHaveProperty('value');
    expect(rules[2]).toMatchObject({
      id: HEADER_DNR_RULE_ID_BASE + 2,
      priority: 21,
      action: { type: 'allow' },
      condition: {
        regexFilter: '^https?://api\\.staging\\.example\\.com/health.*$',
      },
    });
  });

  it('emits zero rules when globally paused', () => {
    expect(compileHeaderDnrRules({ ...multiProfileState, paused: true })).toEqual([]);
    const evalPaused = evaluateRequestHeadersForUrl(
      { ...multiProfileState, paused: true },
      'https://api.staging.example.com/v1/orders',
    );
    expect(evalPaused).toEqual({ paused: true, validUrl: true, matchedHeaders: [] });
  });

  it('merges headers across matching profiles and honors exclude allow rules', () => {
    const orders = evaluateRequestHeadersForUrl(
      multiProfileState,
      'https://api.staging.example.com/v1/orders',
    );
    expect(orders.matchedHeaders).toEqual([
      {
        name: 'X-Env',
        operation: 'set',
        value: 'override',
        profileId: 'p2',
        profileName: 'Profile 2',
      },
      { name: 'X-Trace', operation: 'set', value: '1', profileId: 'p1', profileName: 'Profile 1' },
      {
        name: 'X-Canary',
        operation: 'set',
        value: 'v2',
        profileId: 'p2',
        profileName: 'Profile 2',
      },
      {
        name: 'Referer',
        operation: 'remove',
        value: '',
        profileId: 'p2',
        profileName: 'Profile 2',
      },
    ]);

    const otherSubdomain = evaluateRequestHeadersForUrl(
      multiProfileState,
      'https://web.staging.example.com/home',
    );
    expect(otherSubdomain.matchedHeaders).toEqual([
      { name: 'X-Env', operation: 'set', value: 'base', profileId: 'p1', profileName: 'Profile 1' },
      { name: 'X-Trace', operation: 'set', value: '1', profileId: 'p1', profileName: 'Profile 1' },
    ]);

    const excludedHealth = evaluateRequestHeadersForUrl(
      multiProfileState,
      'https://api.staging.example.com/healthz',
    );
    expect(excludedHealth.matchedHeaders).toEqual([]);
  });

  it('isolates domain-wide excludes to excludedRequestDomains without suppressing earlier profiles', () => {
    const state: RequestHeadersState = {
      paused: false,
      profiles: [
        {
          id: 'p1',
          name: 'Base',
          enabled: true,
          headers: [{ id: 'h1', enabled: true, operation: 'set', name: 'X-Base', value: '1' }],
          filters: [{ id: 'f1', enabled: true, mode: 'include', pattern: '*://*.example.com/*' }],
        },
        {
          id: 'p2',
          name: 'Extra',
          enabled: true,
          headers: [{ id: 'h2', enabled: true, operation: 'set', name: 'X-Extra', value: '2' }],
          filters: [
            { id: 'f2', enabled: true, mode: 'include', pattern: '*://*.example.com/*' },
            { id: 'f3', enabled: true, mode: 'exclude', pattern: '*://health.example.com/*' },
          ],
        },
      ],
    };

    const rules = compileHeaderDnrRules(state);
    expect(rules).toHaveLength(2);
    expect(rules.every((rule) => rule.action.type === 'modifyHeaders')).toBe(true);
    expect(rules[0]?.condition.excludedRequestDomains).toBeUndefined();
    expect(rules[1]?.condition.excludedRequestDomains).toEqual(['health.example.com']);

    const onHealth = evaluateRequestHeadersForUrl(state, 'https://health.example.com/status');
    expect(onHealth.matchedHeaders).toEqual([
      { name: 'X-Base', operation: 'set', value: '1', profileId: 'p1', profileName: 'Base' },
    ]);

    const onApi = evaluateRequestHeadersForUrl(state, 'https://api.example.com/v1');
    expect(onApi.matchedHeaders).toEqual([
      { name: 'X-Base', operation: 'set', value: '1', profileId: 'p1', profileName: 'Base' },
      { name: 'X-Extra', operation: 'set', value: '2', profileId: 'p2', profileName: 'Extra' },
    ]);
  });

  it('detects sensitive headers and summarizes active profiles', () => {
    expect(isSensitiveHeaderName('Authorization')).toBe(true);
    expect(isSensitiveHeaderName('x-api-key')).toBe(true);
    expect(isSensitiveHeaderName('X-Env')).toBe(false);
    expect(summarizeRequestHeaders(multiProfileState)).toEqual({
      paused: false,
      activeProfileCount: 2,
      activeHeaderCount: 5,
    });
  });
});

describe('RequestHeadersService and ChromeRequestHeadersStore', () => {
  it('creates, updates, toggles, pauses, and deletes profiles while syncing DNR', async () => {
    const store = new ChromeRequestHeadersStore(createMemoryStorage());
    const dnr = createFakeDnr();
    const onChanged = vi.fn();
    let seq = 0;
    const service = new RequestHeadersService({
      store,
      dnr,
      ids: { create: (prefix) => `${prefix}_${String(++seq)}` },
      excludedInitiatorDomains: ['cbx-ext'],
      onChanged,
    });

    expect(await service.getState()).toEqual(DEFAULT_REQUEST_HEADERS_STATE);

    const first = await service.upsertProfile({
      profile: 'Profile 1',
      setHeaders: [
        { name: 'X-Env', value: 'staging' },
        { name: 'X-Debug', value: '1' },
      ],
      setUrlFilters: [{ mode: 'include', pattern: '*.staging.example.com/*' }],
    });
    expect(first.created).toBe(false);
    expect(first.profile.headers).toHaveLength(2);
    expect(first.profile.filters[0]?.pattern).toBe('*://*.staging.example.com/*');
    expect(dnr.rules).toHaveLength(1);
    expect(onChanged).toHaveBeenCalledTimes(1);

    const second = await service.upsertProfile({
      profile: 'Prod Check',
      setHeaders: [{ name: 'X-Read-Only', value: 'true' }],
      setUrlFilters: [{ mode: 'include', pattern: 'api.example.com' }],
    });
    expect(second.created).toBe(true);
    expect(dnr.rules).toHaveLength(2);

    await service.setProfileEnabled('Prod Check', false);
    expect(dnr.rules).toHaveLength(1);

    await service.setGlobalPaused(true);
    expect(dnr.rules).toHaveLength(0);

    await service.setGlobalPaused(false);
    expect(dnr.rules).toHaveLength(1);

    await service.deleteProfile(second.profile.id);
    expect((await service.getState()).profiles).toHaveLength(1);
  });

  it('does not persist state if Chrome DNR sync fails', async () => {
    const store = new ChromeRequestHeadersStore(createMemoryStorage());
    const dnr = createFakeDnr();
    const onChanged = vi.fn();
    const service = new RequestHeadersService({
      store,
      dnr,
      ids: { create: (prefix) => `${prefix}_1` },
      onChanged,
    });

    dnr.failNext = true;
    await expect(
      service.upsertProfile({
        profile: 'Profile 1',
        setHeaders: [{ name: 'X-Env', value: 'staging' }],
      }),
    ).rejects.toMatchObject({ code: 'HEADERS_SYNC_FAILED' });

    expect((await store.get()).profiles[0]?.headers).toEqual([]);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('rejects CRLF injection in header values and invalid header names', async () => {
    const store = new ChromeRequestHeadersStore(createMemoryStorage());
    const dnr = createFakeDnr();
    const service = new RequestHeadersService({
      store,
      dnr,
      ids: { create: (prefix) => `${prefix}_1` },
    });

    await expect(
      service.upsertProfile({
        profile: 'Profile 1',
        setHeaders: [{ name: 'X-Test', value: 'ok\r\nX-Injected: evil' }],
      }),
    ).rejects.toMatchObject({ code: 'HEADERS_INVALID' });

    await expect(
      service.upsertProfile({
        profile: 'Profile 1',
        setHeaders: [{ name: ':authority', value: 'evil.com' }],
      }),
    ).rejects.toMatchObject({ code: 'HEADERS_INVALID' });
  });

  it('defaults legacy stored header entries without operation to set', async () => {
    const rawStorage = createMemoryStorage();
    await rawStorage.set({
      'headers.profiles.v1': {
        paused: false,
        profiles: [
          {
            id: 'legacy_1',
            name: 'Legacy',
            enabled: true,
            headers: [{ id: 'h1', enabled: true, name: 'X-Legacy', value: 'ok' }],
            filters: [],
          },
        ],
      },
    });
    const store = new ChromeRequestHeadersStore(rawStorage);
    const loaded = await store.get();
    expect(loaded.profiles[0]?.headers[0]).toEqual({
      id: 'h1',
      enabled: true,
      operation: 'set',
      name: 'X-Legacy',
      value: 'ok',
    });
  });
});
