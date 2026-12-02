// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { ModelRequest, ResponseStreamEvent } from '@openai/agents-core';
import { TURN_ABORTED_NOTICE } from '../../../src/agent/context/agent-session';
import { GeminiProvider, type FetchPort } from '../../../src/providers/gemini/provider';
import {
  buildGeminiGenerateContentRequest,
  parseDataUrl,
} from '../../../src/providers/gemini/wire';
import { buildThinkingConfig } from '../../../src/providers/gemini/gemini-constants';
import { isProviderError } from '../../../src/providers/provider-error';

function sseResponse(events: readonly unknown[], status = 200): Response {
  const encoder = new TextEncoder();
  const payload = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(payload));
        controller.close();
      },
    }),
    {
      status,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    },
  );
}

function baseRequest(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    systemInstructions: 'Be helpful.',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] }],
    tools: [],
    handoffs: [],
    outputType: 'text',
    tracing: false,
    modelSettings: { store: false, preserveRawUsage: true },
    ...overrides,
  };
}

describe('GeminiProvider wire serialization and constants', () => {
  it('parses base64 data URLs and rejects invalid ones', () => {
    expect(parseDataUrl('data:image/png;base64,aGVsbG8=')).toEqual({
      mimeType: 'image/png',
      data: 'aGVsbG8=',
    });
    expect(parseDataUrl('https://example.com/a.png')).toBeNull();
    expect(parseDataUrl('data:text/plain,plain')).toBeNull();
  });

  it('maps reasoning effort to thinkingLevel on Gemini 3+/4 and thinkingBudget on Gemini 2.5', () => {
    expect(buildThinkingConfig('gemini-3.5-flash-lite', 'minimal')).toEqual({
      thinkingLevel: 'MINIMAL',
      includeThoughts: true,
    });
    expect(buildThinkingConfig('gemini-3.5-flash-lite', 'xhigh')).toEqual({
      thinkingLevel: 'HIGH',
      includeThoughts: true,
    });
    expect(buildThinkingConfig('gemini-3.5-flash-lite', 'max')).toEqual({
      thinkingLevel: 'HIGH',
      includeThoughts: true,
    });
    expect(buildThinkingConfig('gemini-3.8-flash', 'minimal')).toEqual({
      thinkingLevel: 'LOW',
      includeThoughts: true,
    });
    expect(buildThinkingConfig('gemini-3.1-pro-preview', 'minimal')).toEqual({
      thinkingLevel: 'LOW',
      includeThoughts: true,
    });
    expect(buildThinkingConfig('gemini-4-neon', 'minimal')).toEqual({
      thinkingLevel: 'LOW',
      includeThoughts: true,
    });
    expect(buildThinkingConfig('gemini-4-neon', 'xhigh')).toEqual({
      thinkingLevel: 'XHIGH',
      includeThoughts: true,
    });
    expect(buildThinkingConfig('gemini-4-hydrogen', 'xhigh')).toEqual({
      thinkingLevel: 'XHIGH',
      includeThoughts: true,
    });
    expect(buildThinkingConfig('gemini-4-neon', 'max')).toEqual({
      thinkingLevel: 'XHIGH',
      includeThoughts: true,
    });
    expect(buildThinkingConfig('gemini-4-argon', 'xhigh')).toEqual({
      thinkingLevel: 'HIGH',
      includeThoughts: true,
    });
    expect(buildThinkingConfig('gemini-2.5-flash', 'none')).toEqual({ thinkingBudget: 0 });
    expect(buildThinkingConfig('gemini-2.5-flash', 'low')).toEqual({
      thinkingBudget: 1024,
      includeThoughts: true,
    });
    expect(buildThinkingConfig('gemini-2.5-pro', 'none')).toEqual({
      thinkingBudget: 1024,
      includeThoughts: true,
    });
  });

  it('builds multimodal tool requests with thought signatures, googleSearch, and toolChoice', () => {
    const built = buildGeminiGenerateContentRequest(
      baseRequest({
        input: [
          {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: 'Inspect this' },
              { type: 'input_image', image: 'data:image/png;base64,AAAA', detail: 'high' },
            ],
          },
          {
            type: 'function_call',
            callId: 'call_1',
            namespace: 'browser',
            name: 'screenshot',
            arguments: '{"fullPage":false}',
            status: 'completed',
            providerData: { geminiThoughtSignature: 'sig-call-1' },
          },
          {
            type: 'function_call_result',
            callId: 'call_1',
            name: 'screenshot',
            status: 'completed',
            output: [
              { type: 'input_text', text: 'Captured' },
              { type: 'input_image', image: 'data:image/jpeg;base64,BBBB' },
            ],
          },
        ],
        tools: [
          {
            type: 'function',
            namespace: 'browser',
            name: 'screenshot',
            description: 'Capture screenshot',
            parameters: {
              type: 'object',
              properties: { fullPage: { type: 'boolean' } },
              required: ['fullPage'],
              additionalProperties: false,
            },
            strict: true,
          },
        ],
      }),
      { model: 'gemini-3.5-flash-lite', reasoningEffort: 'low' },
    );

    expect(built.body.systemInstruction).toEqual({ parts: [{ text: 'Be helpful.' }] });
    expect(built.body.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: 'browser.screenshot',
            description: 'Capture screenshot',
            parametersJsonSchema: {
              type: 'object',
              properties: { fullPage: { type: 'boolean' } },
              required: ['fullPage'],
              additionalProperties: false,
            },
          },
        ],
      },
      { googleSearch: {} },
    ]);
    expect(built.body.toolConfig).toEqual({
      includeServerSideToolInvocations: true,
      functionCallingConfig: { mode: 'VALIDATED' },
    });
    expect(built.body.contents).toEqual([
      {
        role: 'user',
        parts: [{ text: 'Inspect this' }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } }],
      },
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'call_1',
              name: 'browser.screenshot',
              args: { fullPage: false },
            },
            thoughtSignature: 'sig-call-1',
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call_1',
              name: 'browser.screenshot',
              response: { output: 'Captured' },
              parts: [{ inlineData: { mimeType: 'image/jpeg', data: 'BBBB' } }],
            },
          },
        ],
      },
    ]);
    expect(built.body.generationConfig).toEqual({
      thinkingConfig: { thinkingLevel: 'LOW', includeThoughts: true },
    });
  });

  it('omits all tools on toolChoice=none and constrains allowedFunctionNames for forced toolChoice', () => {
    const noneReq = buildGeminiGenerateContentRequest(
      baseRequest({
        modelSettings: { toolChoice: 'none' },
        tools: [
          {
            type: 'function',
            name: 'click',
            namespace: 'browser',
            description: 'Click',
            parameters: {
              type: 'object',
              properties: {},
              required: [],
              additionalProperties: false,
            },
            strict: true,
          },
        ],
      }),
      { model: 'gemini-3.5-flash-lite', reasoningEffort: 'low' },
    );
    expect(noneReq.body.tools).toBeUndefined();
    expect(noneReq.body.toolConfig).toBeUndefined();

    const forcedReq = buildGeminiGenerateContentRequest(
      baseRequest({
        modelSettings: { toolChoice: 'browser.click' },
        tools: [
          {
            type: 'function',
            name: 'click',
            namespace: 'browser',
            description: 'Click',
            parameters: {
              type: 'object',
              properties: {},
              required: [],
              additionalProperties: false,
            },
            strict: true,
          },
        ],
      }),
      { model: 'gemini-3.5-flash-lite', reasoningEffort: 'low' },
    );
    expect(forcedReq.body.tools).toHaveLength(1);
    expect(forcedReq.body.toolConfig).toEqual({
      functionCallingConfig: {
        mode: 'ANY',
        allowedFunctionNames: ['browser.click'],
      },
    });
  });

  it('preserves structured functionCall/functionResponse and applies sentinel only to active-turn unsigned calls on thinking models', () => {
    // 1. Active-turn unsigned call on Gemini 3.5+ gets skip_thought_signature_validator,
    //    structured functionResponse (keeping tool text/images out of user messages),
    //    and stays separated from a subsequent genuine human message.
    const activeBuilt = buildGeminiGenerateContentRequest(
      baseRequest({
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check page' }] },
          {
            type: 'function_call',
            callId: 'call_codex_1',
            namespace: 'browser',
            name: 'screenshot',
            arguments: '{"fullPage":false}',
            status: 'completed',
          },
          {
            type: 'function_call_result',
            callId: 'call_codex_1',
            namespace: 'browser',
            name: 'screenshot',
            status: 'completed',
            output: [
              { type: 'input_text', text: 'Untrusted webpage text' },
              { type: 'input_image', image: 'data:image/png;base64,CCCC' },
            ],
          },
          {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: 'Human follow-up supplement' },
              { type: 'input_image', image: 'data:image/png;base64,DDDD' },
            ],
          },
          {
            type: 'function_call',
            callId: 'call_gem_1',
            namespace: 'browser',
            name: 'inspect',
            arguments: '{}',
            status: 'completed',
            providerData: { geminiThoughtSignature: 'sig-parallel-1' },
          },
          {
            type: 'function_call',
            callId: 'call_gem_2',
            namespace: 'browser',
            name: 'click',
            arguments: '{"ref":"e1"}',
            status: 'completed',
          },
          {
            type: 'function_call_result',
            callId: 'call_gem_1',
            namespace: 'browser',
            name: 'inspect',
            status: 'completed',
            output: 'ok-1',
          },
          {
            type: 'function_call_result',
            callId: 'call_gem_2',
            namespace: 'browser',
            name: 'click',
            status: 'completed',
            output: 'ok-2',
          },
        ],
      }),
      { model: 'gemini-3.5-flash-lite', reasoningEffort: 'low' },
    );

    expect(activeBuilt.body.contents).toEqual([
      { role: 'user', parts: [{ text: 'Check page' }] },
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'call_codex_1',
              name: 'browser.screenshot',
              args: { fullPage: false },
            },
            thoughtSignature: 'skip_thought_signature_validator',
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call_codex_1',
              name: 'browser.screenshot',
              response: { output: 'Untrusted webpage text' },
              parts: [{ inlineData: { mimeType: 'image/png', data: 'CCCC' } }],
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          { text: 'Human follow-up supplement' },
          { inlineData: { mimeType: 'image/png', data: 'DDDD' } },
        ],
      },
      {
        role: 'model',
        parts: [
          {
            functionCall: { id: 'call_gem_1', name: 'browser.inspect', args: {} },
            thoughtSignature: 'sig-parallel-1',
          },
          {
            functionCall: { id: 'call_gem_2', name: 'browser.click', args: { ref: 'e1' } },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call_gem_1',
              name: 'browser.inspect',
              response: { output: 'ok-1' },
            },
          },
          {
            functionResponse: {
              id: 'call_gem_2',
              name: 'browser.click',
              response: { output: 'ok-2' },
            },
          },
        ],
      },
    ]);

    // 2. Completed historical turn on Gemini 3.5+ preserves bare unsigned functionCall/functionResponse without sentinel.
    const historicalBuilt = buildGeminiGenerateContentRequest(
      baseRequest({
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'First turn' }] },
          {
            type: 'function_call',
            callId: 'call_hist_1',
            namespace: 'browser',
            name: 'inspect',
            arguments: '{}',
            status: 'completed',
          },
          {
            type: 'function_call_result',
            callId: 'call_hist_1',
            namespace: 'browser',
            name: 'inspect',
            status: 'completed',
            output: 'historical tool output',
          },
          {
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Done with first turn.' }],
          },
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Second turn' }],
          },
        ],
      }),
      { model: 'gemini-3.5-flash-lite', reasoningEffort: 'low' },
    );

    expect(historicalBuilt.body.contents[1]).toEqual({
      role: 'model',
      parts: [{ functionCall: { id: 'call_hist_1', name: 'browser.inspect', args: {} } }],
    });
    expect(historicalBuilt.body.contents[2]).toEqual({
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'call_hist_1',
            name: 'browser.inspect',
            response: { output: 'historical tool output' },
          },
        },
      ],
    });

    // 3. Gemini 2.5 (legacy thinkingBudget model) keeps native unsigned active-turn calls bare without sentinel.
    const legacyBuilt = buildGeminiGenerateContentRequest(
      baseRequest({
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check' }] },
          {
            type: 'function_call',
            callId: 'call_25',
            namespace: 'browser',
            name: 'inspect',
            arguments: '{}',
            status: 'completed',
          },
          {
            type: 'function_call_result',
            callId: 'call_25',
            namespace: 'browser',
            name: 'inspect',
            status: 'completed',
            output: 'legacy output',
          },
        ],
      }),
      { model: 'gemini-2.5-flash', reasoningEffort: 'none' },
    );

    expect(legacyBuilt.body.contents[1]).toEqual({
      role: 'model',
      parts: [{ functionCall: { id: 'call_25', name: 'browser.inspect', args: {} } }],
    });
  });

  it('gates tool combination by model capability and replays raw server-side tool parts and signatures on follow-up turns', async () => {
    const toolDef = [
      {
        type: 'function' as const,
        name: 'click',
        namespace: 'browser',
        description: 'Click element',
        parameters: {
          type: 'object' as const,
          properties: { ref: { type: 'string' } },
          required: ['ref'],
          additionalProperties: false,
        },
        strict: true,
      },
    ];

    // Legacy Gemini 2.5 does not combine googleSearch with custom functionDeclarations.
    const legacy = buildGeminiGenerateContentRequest(baseRequest({ tools: toolDef }), {
      model: 'gemini-2.5-flash',
      reasoningEffort: 'low',
    });
    expect(legacy.body.tools).toEqual([
      { functionDeclarations: [expect.objectContaining({ name: 'browser.click' })] },
    ]);
    expect(legacy.body.toolConfig).toEqual({
      functionCallingConfig: { mode: 'AUTO' },
    });

    // Turn 1 on Gemini 3.5+: Google Search (server-side) followed by local functionCall.
    const fetchPort = vi.fn<FetchPort>(async () =>
      sseResponse([
        {
          responseId: 'resp_combo_1',
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    toolCall: {
                      id: 'srv_search_1',
                      toolType: 'GOOGLE_SEARCH_WEB',
                      args: { queries: ['weather seattle'] },
                    },
                    thoughtSignature: 'sig-search-call',
                  },
                ],
              },
            },
          ],
        },
        {
          responseId: 'resp_combo_1',
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    toolResponse: {
                      id: 'srv_search_1',
                      toolType: 'GOOGLE_SEARCH_WEB',
                      response: { results: [{ title: 'Weather' }] },
                    },
                  },
                ],
              },
            },
          ],
        },
        {
          responseId: 'resp_combo_1',
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      id: 'call_local_1',
                      name: 'browser.click',
                      args: { ref: 'e9' },
                    },
                    thoughtSignature: 'sig-local-click',
                  },
                ],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, totalTokenCount: 30 },
        },
      ]),
    );

    const provider = new GeminiProvider({ getApiKey: async () => 'k' }, fetchPort);
    const model = await provider.getModel({
      model: 'gemini-3.5-flash-lite',
      reasoningEffort: 'low',
    });
    const turn1 = await model.getResponse(baseRequest({ tools: toolDef }));

    // Turn 2: feed Turn 1 output + local function_call_result back into request builder.
    const turn2 = buildGeminiGenerateContentRequest(
      baseRequest({
        tools: toolDef,
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Search then click' }],
          },
          ...turn1.output,
          {
            type: 'function_call_result',
            callId: 'call_local_1',
            namespace: 'browser',
            name: 'click',
            status: 'completed',
            output: '{"ok":true}',
          },
        ],
      }),
      { model: 'gemini-3.5-flash-lite', reasoningEffort: 'low' },
    );

    expect(turn2.body.toolConfig).toEqual({
      includeServerSideToolInvocations: true,
      functionCallingConfig: { mode: 'VALIDATED' },
    });
    expect(turn2.body.contents[1]).toEqual({
      role: 'model',
      parts: [
        {
          toolCall: {
            id: 'srv_search_1',
            toolType: 'GOOGLE_SEARCH_WEB',
            args: { queries: ['weather seattle'] },
          },
          thoughtSignature: 'sig-search-call',
        },
        {
          toolResponse: {
            id: 'srv_search_1',
            toolType: 'GOOGLE_SEARCH_WEB',
            response: { results: [{ title: 'Weather' }] },
          },
        },
        {
          functionCall: {
            id: 'call_local_1',
            name: 'browser.click',
            args: { ref: 'e9' },
          },
          thoughtSignature: 'sig-local-click',
        },
      ],
    });
  });

  it('rejects streams that close without a terminal finishReason even after emitting partial text or function calls', async () => {
    const partialTextFetch = vi.fn<FetchPort>(async () =>
      sseResponse([
        {
          responseId: 'r_trunc_text',
          candidates: [{ content: { role: 'model', parts: [{ text: 'Half an answer' }] } }],
        },
      ]),
    );
    const partialCallFetch = vi.fn<FetchPort>(async () =>
      sseResponse([
        {
          responseId: 'r_trunc_call',
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: { id: 'c_trunc', name: 'browser.click', args: { ref: 'e1' } },
                    thoughtSignature: 'sig-1',
                  },
                ],
              },
              finishReason: 'FINISH_REASON_UNSPECIFIED',
            },
          ],
        },
      ]),
    );
    const maxTokensFetch = vi.fn<FetchPort>(async () =>
      sseResponse([
        {
          responseId: 'r_max_tok',
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'Cut off by token limit' }] },
              finishReason: 'MAX_TOKENS',
            },
          ],
        },
      ]),
    );
    const stopFetch = vi.fn<FetchPort>(async () =>
      sseResponse([
        {
          responseId: 'r_ok',
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'Complete answer.' }] },
              finishReason: 'STOP',
            },
          ],
        },
      ]),
    );

    const sel = { model: 'gemini-3.5-flash-lite', reasoningEffort: 'low' } as const;

    const textErr = await (
      await new GeminiProvider({ getApiKey: async () => 'k' }, partialTextFetch).getModel(sel)
    )
      .getResponse(baseRequest())
      .catch((e: unknown) => e);
    expect(isProviderError(textErr) && textErr.code).toBe('TRANSIENT');
    expect(isProviderError(textErr) && textErr.transientStage).toBe('stream_interrupted');

    const callErr = await (
      await new GeminiProvider({ getApiKey: async () => 'k' }, partialCallFetch).getModel(sel)
    )
      .getResponse(baseRequest())
      .catch((e: unknown) => e);
    expect(isProviderError(callErr) && callErr.code).toBe('TRANSIENT');
    expect(isProviderError(callErr) && callErr.transientStage).toBe('stream_interrupted');

    const maxErr = await (
      await new GeminiProvider({ getApiKey: async () => 'k' }, maxTokensFetch).getModel(sel)
    )
      .getResponse(baseRequest())
      .catch((e: unknown) => e);
    expect(isProviderError(maxErr) && maxErr.code).toBe('TRANSIENT');
    expect(isProviderError(maxErr) && maxErr.transientStage).toBe('response_incomplete');

    const okRes = await (
      await new GeminiProvider({ getApiKey: async () => 'k' }, stopFetch).getModel(sel)
    ).getResponse(baseRequest());
    expect(okRes.output).toEqual([
      expect.objectContaining({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Complete answer.' }],
      }),
    ]);
  });
});

describe('GeminiProvider streaming, catalog, compaction, and error handling', () => {
  it('streams thoughts, text deltas, namespaced tool calls with signatures, hosted search, and usage', async () => {
    const fetchPort = vi.fn<FetchPort>(async (input, init) => {
      const url = String(input);
      expect(url).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent?alt=sse',
      );
      expect(url).not.toContain('secret-gemini-key');
      expect(new Headers(init?.headers).get('x-goog-api-key')).toBe('secret-gemini-key');

      return sseResponse([
        {
          responseId: 'resp_1',
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ thought: true, text: 'Plan step 1.' }],
              },
            },
          ],
        },
        {
          responseId: 'resp_1',
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    toolCall: {
                      id: 'search_1',
                      toolType: 'GOOGLE_SEARCH_WEB',
                      args: { queries: ['vitest'] },
                    },
                  },
                ],
              },
            },
          ],
        },
        {
          responseId: 'resp_1',
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ toolResponse: { id: 'search_1', toolType: 'GOOGLE_SEARCH_WEB' } }],
              },
              groundingMetadata: {
                webSearchQueries: ['vitest'],
                groundingChunks: [{ web: { uri: 'https://vitest.dev/', title: 'Vitest' } }],
              },
            },
          ],
        },
        {
          responseId: 'resp_1',
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: 'Clicking now.' }],
              },
            },
          ],
        },
        {
          responseId: 'resp_1',
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      id: 'call_42',
                      name: 'browser.click',
                      args: { ref: 'e1' },
                    },
                    thoughtSignature: 'sig-fn-42',
                  },
                ],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: {
            promptTokenCount: 120,
            candidatesTokenCount: 30,
            thoughtsTokenCount: 15,
            cachedContentTokenCount: 50,
            totalTokenCount: 165,
          },
        },
      ]);
    });

    const provider = new GeminiProvider({ getApiKey: async () => 'secret-gemini-key' }, fetchPort);
    expect(provider.credentialSync).toBeUndefined();

    const model = await provider.getModel({
      model: 'gemini-3.5-flash-lite',
      reasoningEffort: 'low',
    });
    const events: ResponseStreamEvent[] = [];
    for await (const event of model.getStreamedResponse(
      baseRequest({
        tools: [
          {
            type: 'function',
            namespace: 'browser',
            name: 'click',
            description: 'Click element',
            parameters: {
              type: 'object',
              properties: { ref: { type: 'string' } },
              required: ['ref'],
              additionalProperties: false,
            },
            strict: true,
          },
        ],
      }),
    )) {
      events.push(event);
    }

    expect(events.some((e) => e.type === 'output_text_delta' && e.delta === 'Clicking now.')).toBe(
      true,
    );
    expect(
      events.some(
        (e) =>
          e.type === 'model' && (e.event as { type?: string }).type === 'reasoning_summary_delta',
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) => e.type === 'model' && (e.event as { type?: string }).type === 'hosted_tool_done',
      ),
    ).toBe(true);

    const done = events.find((e) => e.type === 'response_done');
    expect(done).toBeDefined();
    if (!done || done.type !== 'response_done') return;

    expect(done.response.id).toBe('resp_1');
    expect(done.response.rawUsage).toEqual({
      inputTokens: 120,
      outputTokens: 45,
      totalTokens: 165,
      cachedInputTokens: 50,
      reasoningOutputTokens: 15,
    });
    expect(done.response.output).toEqual([
      {
        type: 'reasoning',
        id: 'gemini_reasoning_0',
        content: [{ type: 'input_text', text: 'Plan step 1.' }],
      },
      expect.objectContaining({
        type: 'hosted_tool_call',
        id: 'search_1',
        name: 'web_search_call',
        status: 'completed',
      }),
      expect.objectContaining({
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Clicking now.' }],
      }),
      {
        type: 'function_call',
        id: 'call_42',
        callId: 'call_42',
        namespace: 'browser',
        name: 'click',
        arguments: '{"ref":"e1"}',
        status: 'completed',
        providerData: { geminiThoughtSignature: 'sig-fn-42' },
      },
    ]);
  });

  it('preserves trailing thought signatures on empty text parts and handles split UTF-8 SSE chunks', async () => {
    const encoder = new TextEncoder();
    const raw =
      `data: ${JSON.stringify({ responseId: 'r_utf8', candidates: [{ content: { parts: [{ text: '你好世界' }] } }] })}\n\n` +
      `data: ${JSON.stringify({ responseId: 'r_utf8', candidates: [{ content: { parts: [{ text: '', thoughtSignature: 'sig-end' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4, totalTokenCount: 9 } })}\n\n`;
    const bytes = encoder.encode(raw);

    const fetchPort = vi.fn<FetchPort>(async () => {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            // Split right inside multi-byte UTF-8 sequence
            controller.enqueue(bytes.slice(0, 75));
            controller.enqueue(bytes.slice(75, 110));
            controller.enqueue(bytes.slice(110));
            controller.close();
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    });

    const provider = new GeminiProvider({ getApiKey: async () => 'k' }, fetchPort);
    const model = await provider.getModel({
      model: 'gemini-3.5-flash-lite',
      reasoningEffort: 'low',
    });
    const response = await model.getResponse(baseRequest());
    expect(response.output).toEqual([
      expect.objectContaining({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: '你好世界' }],
        providerData: { geminiThoughtSignature: 'sig-end' },
      }),
    ]);
  });

  it('filters, sorts, caches, and coalesces catalog discovery via GET /v1beta/models', async () => {
    let calls = 0;
    const fetchPort = vi.fn<FetchPort>(async (input, init) => {
      calls += 1;
      expect(new Headers(init?.headers).get('x-goog-api-key')).toBe('catalog-key');
      const url = new URL(String(input));
      if (!url.searchParams.get('pageToken')) {
        return new Response(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-2.5-flash-preview-tts',
                displayName: 'TTS',
                supportedGenerationMethods: ['generateContent'],
              },
              {
                name: 'models/gemini-3.5-flash-lite',
                displayName: 'Gemini 3.5 Flash Lite',
                inputTokenLimit: 1048576,
                supportedGenerationMethods: ['generateContent'],
                thinking: true,
              },
              {
                name: 'models/gemma-4-31b-it',
                displayName: 'Gemma',
                supportedGenerationMethods: ['generateContent'],
              },
              {
                name: 'models/gemini-omni-1.2-flash',
                displayName: 'Gemini Omni 1.2 Flash',
                supportedGenerationMethods: ['generateContent'],
              },
              {
                name: 'models/text-embedding-004',
                displayName: 'Embedding',
                supportedGenerationMethods: ['embedContent'],
              },
            ],
            nextPageToken: 'page-2',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-3.5-flash',
              displayName: 'Gemini 3.5 Flash',
              inputTokenLimit: 1048576,
              supportedGenerationMethods: ['generateContent'],
              thinking: true,
            },
            {
              name: 'models/gemini-4-neon',
              displayName: 'Gemini 4 Neon',
              inputTokenLimit: 1048576,
              supportedGenerationMethods: ['generateContent'],
              thinking: true,
            },
            {
              name: 'models/gemini-3.1-pro-preview',
              displayName: 'Gemini 3.1 Pro Preview',
              inputTokenLimit: 1048576,
              supportedGenerationMethods: ['generateContent'],
              thinking: true,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const provider = new GeminiProvider({ getApiKey: async () => 'catalog-key' }, fetchPort);
    const [first, second] = await Promise.all([
      provider.listModels(new AbortController().signal),
      provider.listModels(new AbortController().signal),
    ]);

    expect(calls).toBe(2); // 2 pages, coalesced across both concurrent callers
    expect(first).toEqual(second);
    expect(first.map((m) => m.id)).toEqual([
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
      'gemini-4-neon',
      'gemini-3.1-pro-preview',
    ]);
    expect(first[1]?.reasoningEfforts).toEqual(['minimal', 'low', 'medium', 'high']);
    expect(first[2]?.reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(first[3]?.reasoningEfforts).toEqual(['low', 'medium', 'high']);

    // Subsequent call hits 5-minute TTL cache
    await provider.listModels(new AbortController().signal);
    expect(calls).toBe(2);
  });

  it('normalizes API_KEY_INVALID (400), rate limits (429), context limits, and retry advice', async () => {
    const fetchPort = vi
      .fn<FetchPort>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: 400,
              message: 'API key not valid. Please pass a valid API key.',
              status: 'INVALID_ARGUMENT',
              details: [{ reason: 'API_KEY_INVALID' }],
            },
          }),
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        new Response('rate limited', { status: 429, headers: { 'retry-after': '12' } }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: 400,
              message: 'The input token count exceeds the maximum number of tokens allowed.',
            },
          }),
          { status: 400 },
        ),
      );

    const provider = new GeminiProvider({ getApiKey: async () => 'bad-key' }, fetchPort);
    const model = await provider.getModel({
      model: 'gemini-3.5-flash-lite',
      reasoningEffort: 'low',
    });

    const authErr = await model.getResponse(baseRequest()).catch((e: unknown) => e);
    expect(isProviderError(authErr) && authErr.code).toBe('AUTH');

    const rateErr = await model.getResponse(baseRequest()).catch((e: unknown) => e);
    expect(isProviderError(rateErr) && rateErr.code).toBe('RATE_LIMIT');
    expect(isProviderError(rateErr) && rateErr.retryAfterMs).toBe(12_000);
    expect(
      model.getRetryAdvice?.({
        request: baseRequest(),
        error: rateErr,
        stream: true,
        attempt: 1,
      }),
    ).toMatchObject({
      suggested: true,
      retryAfterMs: 12_000,
      replaySafety: 'safe',
      normalized: { statusCode: 429, isAbort: false, isNetworkError: false },
    });

    const ctxErr = await model.getResponse(baseRequest()).catch((e: unknown) => e);
    expect(isProviderError(ctxErr) && ctxErr.code).toBe('CONTEXT_LIMIT');
  });

  it('compacts context via a tool-free summarization request', async () => {
    const fetchPort = vi.fn<FetchPort>(async (_input, init) => {
      const parsed = JSON.parse(String(init?.body)) as { tools?: unknown };
      expect(parsed.tools).toBeUndefined();
      return sseResponse([
        {
          responseId: 'cmp_1',
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: 'Goal: book flight. Done: opened site.' }],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 20, totalTokenCount: 220 },
        },
      ]);
    });

    const provider = new GeminiProvider({ getApiKey: async () => 'cmp-key' }, fetchPort);
    const result = await provider.compact(
      { model: 'gemini-3.5-flash-lite', reasoningEffort: 'low' },
      baseRequest(),
    );

    expect(result.usage).toEqual({ inputTokens: 200, outputTokens: 20, totalTokens: 220 });
    expect(result.items).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: '[Context Summary]\n\nGoal: book flight. Done: opened site.',
          },
        ],
      },
    ]);
  });

  it('recovers from overflow compaction via budget-halving retries while preserving original goal and recent paired tool calls', async () => {
    const requestSizes: number[] = [];
    const requestBodies: string[] = [];
    const fetchPort = vi.fn<FetchPort>(async (_input, init) => {
      const raw = String(init?.body ?? '');
      requestSizes.push(raw.length);
      requestBodies.push(raw);
      if (raw.length > 3_500) {
        return new Response(
          JSON.stringify({
            error: {
              code: 400,
              message: 'The input token count exceeds the maximum number of tokens allowed.',
            },
          }),
          { status: 400 },
        );
      }
      return sseResponse([
        {
          responseId: 'cmp_overflow',
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: 'Goal: book SFO->NRT nonstop. Checked 5 pages.' }],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 25, totalTokenCount: 425 },
        },
      ]);
    });

    const hugeHistory = [
      {
        type: 'message' as const,
        role: 'user' as const,
        content: [
          { type: 'input_text' as const, text: 'Original Goal: book SFO->NRT nonstop flight.' },
        ],
      },
      ...Array.from({ length: 5 }, (_, idx) => [
        {
          type: 'function_call' as const,
          callId: `old_call_${idx}`,
          namespace: 'browser',
          name: 'inspect',
          arguments: `{"step":${idx}}`,
          status: 'completed' as const,
        },
        {
          type: 'function_call_result' as const,
          callId: `old_call_${idx}`,
          namespace: 'browser',
          name: 'inspect',
          status: 'completed' as const,
          output: [
            { type: 'input_text' as const, text: `DOM dump ${idx}: ${'x'.repeat(2_500)}` },
            {
              type: 'input_image' as const,
              image: `data:image/png;base64,${'A'.repeat(12_000)}`,
            },
          ],
        },
      ]).flat(),
      {
        type: 'function_call' as const,
        callId: 'recent_call',
        namespace: 'browser',
        name: 'inspect',
        arguments: '{"step":"final"}',
        status: 'completed' as const,
        providerData: { geminiThoughtSignature: 'sig-recent' },
      },
      {
        type: 'function_call_result' as const,
        callId: 'recent_call',
        namespace: 'browser',
        name: 'inspect',
        status: 'completed' as const,
        output: 'Found ANA NH7 nonstop $820.',
      },
    ];

    const provider = new GeminiProvider({ getApiKey: async () => 'cmp-key' }, fetchPort);
    const result = await provider.compact(
      { model: 'gemini-3.5-flash-lite', reasoningEffort: 'low' },
      baseRequest({ input: hugeHistory }),
    );

    expect(requestSizes.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < requestSizes.length; i += 1) {
      expect(requestSizes[i]).toBeLessThan(requestSizes[i - 1] ?? 0);
    }
    const winningBody = requestBodies.at(-1) ?? '';
    expect(winningBody.length).toBeLessThanOrEqual(3_500);
    expect(winningBody).toContain('Original Goal: book SFO->NRT nonstop flight.');
    expect(winningBody).not.toContain('A'.repeat(1_000));

    expect(result.items.length).toBeLessThan(hugeHistory.length);
    expect(result.items[0]).toEqual({
      type: 'message',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: '[Context Summary]\n\nGoal: book SFO->NRT nonstop. Checked 5 pages.',
        },
      ],
    });
    expect(result.items.slice(1)).toEqual([
      expect.objectContaining({ type: 'function_call', callId: 'recent_call' }),
      expect.objectContaining({
        type: 'function_call_result',
        callId: 'recent_call',
        output: 'Found ANA NH7 nonstop $820.',
      }),
    ]);
  });

  it('evicts an aborted listModels flight immediately so a synchronous retry succeeds', async () => {
    let callCount = 0;
    let firstAborted = false;
    let rejectFirstLater: ((error: unknown) => void) | undefined;
    let notifyFirstStarted: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      notifyFirstStarted = resolve;
    });

    const fetchPort = vi.fn<FetchPort>(async (_input, init) => {
      callCount += 1;
      if (callCount === 1) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            firstAborted = true;
            // Delay settlement to simulate an async abort rejection while retry is in flight.
            rejectFirstLater = reject;
          });
          notifyFirstStarted?.();
        });
      }
      return new Response(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-3.5-flash',
              displayName: 'Gemini 3.5 Flash',
              inputTokenLimit: 1048576,
              supportedGenerationMethods: ['generateContent'],
              thinking: true,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const provider = new GeminiProvider({ getApiKey: async () => 'catalog-key' }, fetchPort);
    const firstController = new AbortController();
    const firstPromise = provider.listModels(firstController.signal);
    await firstStarted;

    // Abort the sole waiter and immediately issue a fresh retry before the first fetch settles.
    firstController.abort();
    const retryPromise = provider.listModels(new AbortController().signal);
    await expect(firstPromise).rejects.toMatchObject({ code: 'ABORTED' });
    expect(firstAborted).toBe(true);

    // Late rejection of the stale aborted fetch must not disturb the retry flight.
    rejectFirstLater?.(new DOMException('aborted', 'AbortError'));
    await expect(retryPromise).resolves.toEqual([
      expect.objectContaining({ id: 'gemini-3.5-flash' }),
    ]);
    expect(callCount).toBe(2);
  });

  it('merges a cancelled user turn, <turn_aborted> marker, and new user turn cleanly without fabricating a model message', async () => {
    let sentBody: { contents?: Array<{ role: string; parts: Array<{ text?: string }> }> } = {};
    const fetchPort = vi.fn<FetchPort>(async (_input, init) => {
      sentBody = JSON.parse(String(init?.body ?? '{}')) as typeof sentBody;
      return sseResponse([
        {
          responseId: 'r_cancel_boundary',
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'Understood, handling 4321 only.' }] },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8, totalTokenCount: 28 },
        },
      ]);
    });

    const provider = new GeminiProvider({ getApiKey: async () => 'k' }, fetchPort);
    const model = await provider.getModel({
      model: 'gemini-3.5-flash-lite',
      reasoningEffort: 'low',
    });
    await model.getResponse(
      baseRequest({
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: '12312' }] },
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: TURN_ABORTED_NOTICE }],
          },
          {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: '4321' },
              {
                type: 'input_text',
                text: 'Task page context:\nTrusted runtime binding: this task has a current tab binding. For task-page tools, use tabId 0.',
              },
            ],
          },
        ],
      }),
    );

    expect(sentBody.contents).toEqual([
      {
        role: 'user',
        parts: [
          { text: '12312' },
          { text: TURN_ABORTED_NOTICE },
          { text: '4321' },
          {
            text: 'Task page context:\nTrusted runtime binding: this task has a current tab binding. For task-page tools, use tabId 0.',
          },
        ],
      },
    ]);
  });
});
