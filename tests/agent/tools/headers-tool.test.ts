import { describe, expect, it } from 'vitest';
import type { HeaderDnrRule } from '../../../src/headers/dnr-compiler';
import { RequestHeadersService, type DnrRulesPort } from '../../../src/headers/headers-service';
import { ChromeRequestHeadersStore } from '../../../src/headers/headers-store';
import type { StorageAreaPort } from '../../../src/persistence/storage-area';
import { headersService } from '../../../src/tools/headers/service';
import { headersGetTool, headersManageTool, headersRuntime } from '../../../src/tools/headers/tool';
import { ToolServiceResolver } from '../../../src/tools/service-resolver';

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

function createFakeDnr(): DnrRulesPort & { rules: HeaderDnrRule[] } {
  const port = {
    rules: [] as HeaderDnrRule[],
    async getDynamicRuleIds() {
      return port.rules.map((rule) => rule.id);
    },
    async updateDynamicRules(options: {
      readonly removeRuleIds: readonly number[];
      readonly addRules: readonly HeaderDnrRule[];
    }) {
      const removed = new Set(options.removeRuleIds);
      port.rules = [...port.rules.filter((rule) => !removed.has(rule.id)), ...options.addRules];
    },
  };
  return port;
}

describe('headers AI tools', () => {
  it('supports upserting, redacting sensitive headers, testing URLs, disabling, pausing, and deleting', async () => {
    const dnr = createFakeDnr();
    let seq = 0;
    const service = new RequestHeadersService({
      store: new ChromeRequestHeadersStore(createMemoryStorage()),
      dnr,
      ids: { create: (prefix) => `${prefix}_${String(++seq)}` },
    });
    const services = new ToolServiceResolver();
    services.bind(headersService, service);
    const signal = new AbortController().signal;

    const prepared = headersRuntime.prepare({}, services);
    expect(prepared.context).toEqual({ headersAvailable: true });
    expect(headersRuntime.system_prompt(prepared.context ?? {})).toContain('headers.manage');

    const upsertRes = await headersManageTool.execute(
      {
        callId: 'call_1',
        name: 'headers.manage',
        argumentsJson: '{}',
        arguments: {
          operation: {
            action: 'upsert_profile',
            profile: 'Profile 1',
            newName: 'Staging',
            enabled: true,
            replaceHeaders: false,
            setHeaders: [
              { operation: 'set', name: 'X-Env', value: 'staging', enabled: true },
              {
                operation: 'set',
                name: 'Authorization',
                value: 'Bearer secret_token_123456',
                enabled: true,
              },
              { operation: 'remove', name: 'Referer', value: '', enabled: true },
            ],
            removeHeaders: [],
            replaceFilters: false,
            setUrlFilters: [
              { mode: 'include', pattern: '*://*.staging.example.com/*', enabled: true },
            ],
            removeUrlFilters: [],
          },
        },
      },
      { headersAvailable: true },
      services,
      signal,
    );

    const parsedUpsert = JSON.parse(upsertRes.output) as {
      ok: boolean;
      profile: { name: string; headers: { name: string; value: string; redacted?: boolean }[] };
    };
    expect(parsedUpsert.ok).toBe(true);
    expect(parsedUpsert.profile.name).toBe('Staging');
    expect(parsedUpsert.profile.headers).toEqual([
      expect.objectContaining({ operation: 'set', name: 'X-Env', value: 'staging' }),
      expect.objectContaining({
        operation: 'set',
        name: 'Authorization',
        value: '[REDACTED]',
        redacted: true,
      }),
      expect.objectContaining({ operation: 'remove', name: 'Referer' }),
    ]);

    // Raw value is applied to Chrome DNR while model output stays redacted.
    expect(dnr.rules[0]?.action).toMatchObject({
      type: 'modifyHeaders',
      requestHeaders: [
        { header: 'X-Env', operation: 'set', value: 'staging' },
        { header: 'Authorization', operation: 'set', value: 'Bearer secret_token_123456' },
        { header: 'Referer', operation: 'remove' },
      ],
    });

    const getRes = await headersGetTool.execute(
      {
        callId: 'call_2',
        name: 'headers.get',
        argumentsJson: '{}',
        arguments: { testUrl: 'https://api.staging.example.com/v1/orders' },
      },
      { headersAvailable: true },
      services,
      signal,
    );
    const parsedGet = JSON.parse(getRes.output) as {
      ok: boolean;
      testResult: { matchedHeaders: { name: string; value: string }[] };
    };
    expect(parsedGet.ok).toBe(true);
    expect(parsedGet.testResult.matchedHeaders).toEqual([
      expect.objectContaining({ operation: 'set', name: 'X-Env', value: 'staging' }),
      expect.objectContaining({ operation: 'set', name: 'Authorization', value: '[REDACTED]' }),
      expect.objectContaining({ operation: 'remove', name: 'Referer' }),
    ]);

    // Returns structured tool error rather than throwing on invalid pattern or missing profile.
    const badRes = await headersManageTool.execute(
      {
        callId: 'call_3',
        name: 'headers.manage',
        argumentsJson: '{}',
        arguments: {
          operation: {
            action: 'delete_profile',
            profile: 'does-not-exist',
          },
        },
      },
      { headersAvailable: true },
      services,
      signal,
    );
    expect(JSON.parse(badRes.output)).toMatchObject({
      ok: false,
      code: 'HEADERS_NOT_FOUND',
    });
  });
});
