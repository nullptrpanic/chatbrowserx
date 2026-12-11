import { describe, expect, it, vi } from 'vitest';
import type { AgentInputItem, ModelRequest } from '@openai/agents-core';
import { ArkProvider, type FetchPort } from '../../../src/providers/ark/provider';
import {
  ARK_API_BASE_URL,
  buildArkReasoningParam,
  isChatCapableArkModel,
  reasoningProfileForArkModel,
} from '../../../src/providers/ark/ark-constants';
import { decodeArkOutputItem, encodeArkRequest } from '../../../src/providers/ark/tool-namespace';
import { createProviders } from '../../../src/providers/discover';
import { isProviderError } from '../../../src/providers/provider-error';
import { DEFAULT_APP_SETTINGS } from '../../../src/persistence/settings-store';
import type {
  ResponseCreateParamsStreaming,
  ResponseOutputItem,
} from 'openai/resources/responses/responses';

const baseRequest: ModelRequest = {
  systemInstructions: 'Be concise.',
  input: 'Hello Ark',
  tools: [],
  handoffs: [],
  outputType: 'text',
  modelSettings: { store: false, preserveRawUsage: true },
  tracing: false,
};

function sseResponse(events: object[]): Response {
  return new Response(
    events
      .map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`)
      .join(''),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
}

function completedTextResponse(
  text = '你好',
  options?: {
    items?: object[];
    terminalOutput?: object[];
    extraEvents?: object[];
    usage?: object;
  },
): Response {
  const initial = {
    id: 'resp_03175698000123456789abcdef',
    object: 'response',
    created_at: 0,
    status: 'in_progress',
    output: [],
    error: null,
    incomplete_details: null,
  };
  const items = options?.items ?? [
    {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }],
    },
  ];
  return sseResponse([
    { type: 'response.created', response: initial },
    ...(options?.extraEvents ?? []),
    ...items.flatMap((item, output_index) => [
      { type: 'response.output_item.added', item, output_index },
      { type: 'response.output_item.done', item, output_index },
    ]),
    {
      type: 'response.completed',
      response: {
        ...initial,
        status: 'completed',
        output: options?.terminalOutput ?? items,
        usage: options?.usage ?? {
          input_tokens: 40,
          output_tokens: 15,
          total_tokens: 55,
          input_tokens_details: { cached_tokens: 10 },
          output_tokens_details: { reasoning_tokens: 6 },
        },
      },
    },
  ]);
}

describe('Ark provider discovery and capabilities', () => {
  it('registers ark via provider discovery with api_key credentials and endpoint input mode', async () => {
    const registry = createProviders({
      settings: { get: async () => ({ ...DEFAULT_APP_SETTINGS, providerId: 'ark' }) },
      credentials: {
        getProviderToken: async (key) => (key === 'arkApiKey' ? 'ark-key-123' : undefined),
        setProviderToken: async () => undefined,
      },
      sandbox: {
        configurationKey: async () => null,
        readCredential: async () => {
          throw new Error('Sandbox not used');
        },
      },
    });

    const config = await registry.configuration('ark');
    expect(config.providerId).toBe('ark');
    expect(config.hasAccessToken).toBe(true);
    expect(config.credentialSource).toBe('manual');
    const arkDescriptor = config.providers.find((provider) => provider.id === 'ark');
    expect(arkDescriptor).toEqual({
      id: 'ark',
      name: 'Volcengine Ark',
      supportsSandboxSync: false,
      credentialKind: 'api_key',
      modelInputKind: 'endpoint',
      defaults: {
        model: '',
        reasoningEffort: 'medium',
        authPath: '',
      },
    });
  });

  it('computes Ark reasoning params safely without emitting conflicting thinking fields', () => {
    const seedMeta = {
      id: 'doubao-seed-2-0-pro-260215',
      contextWindow: 256_000,
      defaultReasoningEffort: 'medium',
      reasoningEfforts: ['minimal', 'low', 'medium', 'high'],
      supportsReasoning: true,
    };
    expect(buildArkReasoningParam(seedMeta.id, 'low', seedMeta)).toEqual({ effort: 'low' });
    expect(buildArkReasoningParam(seedMeta.id, 'none', seedMeta)).toEqual({ effort: 'minimal' });
    expect(buildArkReasoningParam(seedMeta.id, 'xhigh', seedMeta)).toEqual({ effort: 'high' });

    const nonThinkingMeta = {
      id: 'doubao-1-5-pro-32k',
      contextWindow: 32_768,
      defaultReasoningEffort: 'none',
      reasoningEfforts: ['none'],
      supportsReasoning: false,
    };
    expect(buildArkReasoningParam(nonThinkingMeta.id, 'high', nonThinkingMeta)).toBeUndefined();

    // Custom endpoint IDs without catalog metadata pass supported effort levels through directly.
    expect(buildArkReasoningParam('ep-20260512195705-abcde', 'medium')).toEqual({
      effort: 'medium',
    });
    expect(buildArkReasoningParam('ep-20260512195705-abcde', 'none')).toBeUndefined();
    expect(buildArkReasoningParam('ep-20260512195705-abcde', 'xhigh')).toEqual({
      effort: 'xhigh',
    });
    expect(buildArkReasoningParam('ep-20260512195705-abcde', 'max')).toEqual({
      effort: 'max',
    });
    expect(buildArkReasoningParam('doubao-1-5-pro-32k-250115', 'medium')).toBeUndefined();
  });

  it('filters chat-capable models and infers reasoning profiles from catalog metadata', () => {
    expect(
      isChatCapableArkModel({
        id: 'doubao-seed-2-0-pro-260215',
        status: 'Published',
        domain: 'LLM',
        modalities: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
        api_supported: { responses: true },
      }),
    ).toBe(true);
    expect(
      isChatCapableArkModel({
        id: 'doubao-seedream-3-0',
        status: 'Published',
        domain: 'ImageGeneration',
      }),
    ).toBe(false);
    expect(
      isChatCapableArkModel({
        id: 'legacy-chat-only',
        status: 'Published',
        domain: 'LLM',
        api_supported: { responses: false, chat_completions: true },
      }),
    ).toBe(false);
    expect(
      isChatCapableArkModel({
        id: 'old-model',
        status: 'Deprecated',
        domain: 'LLM',
      }),
    ).toBe(false);

    expect(
      reasoningProfileForArkModel({
        id: 'custom-model',
        effort: {
          supported_levels: ['low', 'high', 'max', 'minimal'],
          default_level: 'max',
        },
      }),
    ).toEqual({
      defaultEffort: 'max',
      efforts: ['minimal', 'low', 'high', 'max'],
      supportsReasoning: true,
    });
    expect(
      reasoningProfileForArkModel({
        id: 'plain-llm',
        features: { thinking: { types: ['disabled'] } },
      }),
    ).toEqual({
      defaultEffort: 'none',
      efforts: ['none'],
      supportsReasoning: false,
    });
  });
});

describe('Ark tool flattening and output normalization', () => {
  it('flattens namespace tools, rewrites history/tool_choice, and decodes calls back', () => {
    const body = {
      model: 'ep-20260512-abcde',
      stream: true as const,
      tools: [
        {
          type: 'namespace',
          name: 'browser',
          description: 'Browser tools',
          tools: [
            {
              type: 'function',
              name: 'click',
              description: 'Click an element',
              parameters: { type: 'object', properties: {} },
              strict: true,
              defer_loading: false,
            },
          ],
        },
        {
          type: 'function',
          name: 'ping',
          description: 'Ping',
          parameters: { type: 'object', properties: {} },
        },
      ],
      tool_choice: { type: 'function', name: 'browser.click' },
      input: [
        { type: 'reasoning', id: 'rs_empty', summary: [] },
        {
          type: 'reasoning',
          id: 'rs_enc',
          summary: [],
          encrypted_content: 'enc_blob',
        },
        {
          type: 'function_call',
          call_id: 'call_1',
          namespace: 'browser',
          name: 'click',
          arguments: '   ',
        },
      ],
    } as unknown as ResponseCreateParamsStreaming;

    const codec = encodeArkRequest(body);
    expect(body.tools).toEqual([
      {
        type: 'function',
        name: 'browser__click',
        description: 'Browser tools: Click an element',
        parameters: { type: 'object', properties: {} },
        strict: true,
      },
      {
        type: 'function',
        name: 'ping',
        description: 'Ping',
        parameters: { type: 'object', properties: {} },
      },
    ]);
    expect(body.tool_choice).toEqual({ type: 'function', name: 'browser__click' });
    expect(body.input).toEqual([
      {
        type: 'reasoning',
        id: 'rs_enc',
        summary: [],
        encrypted_content: 'enc_blob',
      },
      {
        type: 'function_call',
        call_id: 'call_1',
        name: 'browser__click',
        arguments: '{}',
      },
    ]);

    const decodedCall = decodeArkOutputItem(
      {
        type: 'function_call',
        id: 'fc_1',
        call_id: 'call_2',
        name: 'browser__click',
        arguments: '{"selector":"#go"}',
      } as ResponseOutputItem,
      codec,
    );
    expect(decodedCall).toMatchObject({
      type: 'function_call',
      namespace: 'browser',
      name: 'click',
    });

    // Reasoning items omitting `summary` are normalized to carry an array so SDK conversion is safe.
    const decodedReasoning = decodeArkOutputItem(
      {
        type: 'reasoning',
        id: 'rs_1',
        content: [{ type: 'reasoning_text', text: 'Step 1' }],
      } as unknown as ResponseOutputItem,
      codec,
    );
    expect(decodedReasoning).toMatchObject({
      type: 'reasoning',
      id: 'rs_1',
      summary: [{ type: 'summary_text', text: 'Step 1' }],
    });
  });
});

describe('ArkProvider transport, streaming, catalog, and compaction', () => {
  it('streams responses to the fixed Ark endpoint with endpoint IDs, tool decoding, reasoning events, and usage', async () => {
    const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    const fetchPort: FetchPort = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({
        url,
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return completedTextResponse('已完成', {
        extraEvents: [
          {
            type: 'response.reasoning_summary_text.delta',
            item_id: 'rs_1',
            output_index: 0,
            summary_index: 0,
            delta: '思考中',
          },
          {
            type: 'response.reasoning_text.delta',
            item_id: 'rs_1',
            output_index: 0,
            content_index: 0,
            delta: '细节推理',
          },
        ],
        items: [
          {
            id: 'rs_1',
            type: 'reasoning',
            content: [{ type: 'reasoning_text', text: '细节推理' }],
            encrypted_content: 'enc_123',
          },
          {
            id: 'fc_1',
            type: 'function_call',
            call_id: 'call_1',
            name: 'browser__click',
            arguments: '{"x":1}',
            status: 'completed',
          },
        ],
        terminalOutput: [],
      });
    };

    const provider = new ArkProvider({ getApiKey: async () => 'ark-secret-key' }, fetchPort);
    const model = await provider.getModel({
      model: 'ep-20260512195705-abcde',
      reasoningEffort: 'medium',
    });

    const events = [];
    for await (const event of model.getStreamedResponse({
      ...baseRequest,
      tools: [
        {
          type: 'function',
          name: 'click',
          namespace: 'browser',
          namespaceDescription: 'Browser',
          description: 'Click element',
          parameters: {
            type: 'object',
            properties: { x: { type: 'number' } },
            required: ['x'],
            additionalProperties: false,
          },
          strict: true,
        },
      ],
      modelSettings: {
        ...baseRequest.modelSettings,
        providerData: { thinking: { type: 'enabled' } },
      },
    })) {
      events.push(event);
    }

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(`${ARK_API_BASE_URL}/responses`);
    expect(requests[0]?.headers.get('Authorization')).toBe('Bearer ark-secret-key');
    expect(requests[0]?.headers.get('ChatGPT-Account-ID')).toBeNull();
    expect(requests[0]?.body).toMatchObject({
      model: 'ep-20260512195705-abcde',
      store: false,
      stream: true,
      reasoning: { effort: 'medium' },
      include: ['reasoning.encrypted_content'],
      tools: [expect.objectContaining({ type: 'function', name: 'browser__click' })],
    });
    expect(requests[0]?.body.thinking).toBeUndefined();

    const activities = events.filter((event) => event.type === 'model').map((event) => event.event);
    expect(activities).toContainEqual({
      type: 'reasoning_summary_delta',
      key: 'rs_1:0',
      delta: '思考中',
    });
    expect(activities).toContainEqual({
      type: 'reasoning_summary_delta',
      key: 'rs_1:content:0',
      delta: '细节推理',
    });

    const done = events.find((event) => event.type === 'response_done');
    expect(done?.type).toBe('response_done');
    if (done?.type === 'response_done') {
      expect(done.response.rawUsage).toEqual({
        inputTokens: 40,
        outputTokens: 15,
        totalTokens: 55,
        cachedInputTokens: 10,
        reasoningOutputTokens: 6,
      });
      expect(done.response.output).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'function_call',
            namespace: 'browser',
            name: 'click',
          }),
        ]),
      );
    }
  });

  it('rejects empty model/endpoint IDs fail-closed before sending a request', async () => {
    const fetchPort = vi.fn<FetchPort>();
    const provider = new ArkProvider({ getApiKey: async () => 'ark-key' }, fetchPort);
    await expect(
      provider.getModel({ model: '   ', reasoningEffort: 'medium' }),
    ).rejects.toMatchObject({
      name: 'ProviderError',
      code: 'INVALID_RESPONSE',
      invalidResponseStage: 'request_contract',
    });
    expect(fetchPort).not.toHaveBeenCalled();
  });

  it('discovers models from GET /api/v3/models, caches per key, and adapts reasoning for non-thinking models', async () => {
    const urls: string[] = [];
    const sentBodies: Record<string, unknown>[] = [];
    const fetchPort: FetchPort = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      urls.push(url);
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [
              {
                id: 'doubao-seedream-3-0',
                status: 'Published',
                domain: 'ImageGeneration',
              },
              {
                id: 'doubao-1-5-pro-32k',
                name: 'Doubao 1.5 Pro 32K',
                status: 'Published',
                domain: 'LLM',
                token_limits: { context_window: 32768 },
                features: { thinking: { status: 'disabled' } },
              },
              {
                id: 'doubao-seed-2-0-pro-260215',
                name: 'Doubao Seed 2.0 Pro',
                status: 'Published',
                domain: 'VLM',
                token_limits: { context_window: 262144 },
                effort: {
                  supported_levels: ['minimal', 'low', 'medium', 'high'],
                  default_level: 'medium',
                },
                modalities: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
                api_supported: { responses: true },
              },
            ],
          }),
          { headers: { 'Content-Type': 'application/json' } },
        );
      }
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return completedTextResponse('ok');
    };

    const provider = new ArkProvider({ getApiKey: async () => 'ark-key' }, fetchPort);
    const models = await provider.listModels(new AbortController().signal);
    expect(models).toEqual([
      {
        id: 'doubao-seed-2-0-pro-260215',
        name: 'Doubao Seed 2.0 Pro',
        defaultReasoningEffort: 'medium',
        reasoningEfforts: ['minimal', 'low', 'medium', 'high'],
        contextWindow: 262144,
      },
      {
        id: 'doubao-1-5-pro-32k',
        name: 'Doubao 1.5 Pro 32K',
        defaultReasoningEffort: 'none',
        reasoningEfforts: ['none'],
        contextWindow: 32768,
      },
    ]);

    // Second call hits cache.
    await provider.listModels(new AbortController().signal);
    expect(urls.filter((u) => u.endsWith('/models'))).toHaveLength(1);

    // Non-thinking model discovered from catalog omits `reasoning` and `include`.
    const plainModel = await provider.getModel({
      model: 'doubao-1-5-pro-32k',
      reasoningEffort: 'high',
    });
    for await (const event of plainModel.getStreamedResponse(baseRequest)) {
      expect(event).toBeDefined();
    }
    expect(sentBodies[0]?.reasoning).toBeUndefined();
    expect(sentBodies[0]?.include).toBeUndefined();
  });

  it.each([
    [401, { error: { code: 'AuthenticationError', message: 'invalid api key sk-secret' } }, 'AUTH'],
    [403, { error: { code: 'AccessDenied', message: 'forbidden' } }, 'FORBIDDEN'],
    [429, { error: { code: 'RateLimitExceeded', message: 'slow down' } }, 'RATE_LIMIT'],
    [
      400,
      { error: { code: 'InvalidParameter.InputTokensExceedLimit', message: 'too many tokens' } },
      'CONTEXT_LIMIT',
    ],
    [503, { error: { code: 'ServiceUnavailable', message: 'busy' } }, 'TRANSIENT'],
  ] as const)(
    'normalizes HTTP %i errors safely without leaking raw bodies',
    async (status, payload, expectedCode) => {
      const provider = new ArkProvider(
        { getApiKey: async () => 'ark-key' },
        async () =>
          new Response(JSON.stringify(payload), {
            status,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '120' },
          }),
      );
      const model = await provider.getModel({ model: 'ep-test-1', reasoningEffort: 'low' });
      let caught: unknown;
      try {
        for await (const event of model.getStreamedResponse(baseRequest)) {
          expect(event).toBeDefined();
        }
      } catch (error) {
        caught = error;
      }
      expect(isProviderError(caught)).toBe(true);
      if (isProviderError(caught)) {
        expect(caught.code).toBe(expectedCode);
        expect(caught.message).not.toContain('sk-secret');
        if (status === 429) expect(caught.retryAfterMs).toBe(60_000);
      }
    },
  );

  it('compacts long histories using summary compaction and retries on context limit', async () => {
    let calls = 0;
    const provider = new ArkProvider({ getApiKey: async () => 'ark-key' }, async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            error: {
              code: 'context_length_exceeded',
              message: 'Input exceeds maximum context length',
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return completedTextResponse('Compacted brief with key facts.');
    });

    const history: AgentInputItem[] = [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Goal: test Ark' }] },
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'A'.repeat(4000) }],
      },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Follow up' }] },
    ];

    const compacted = await provider.compact(
      { model: 'ep-20260512-abcde', reasoningEffort: 'low' },
      { ...baseRequest, input: history },
    );
    expect(calls).toBe(2);
    expect(compacted.usage).toEqual({
      inputTokens: 40,
      outputTokens: 15,
      totalTokens: 55,
      cachedInputTokens: 10,
      reasoningOutputTokens: 6,
    });
    expect(compacted.items[0]).toMatchObject({
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: '[Context Summary]\n\nCompacted brief with key facts.' },
      ],
    });
  });
});
