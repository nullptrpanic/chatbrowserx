import { describe, expect, it, vi } from 'vitest';
import type {
  DebuggerDetachListener,
  DebuggerEventListener,
  DebuggerSession,
  DebuggerTransport,
} from '../../../src/browser/debugger/debugger-transport';
import type { BrowserSessionSnapshot } from '../../../src/browser/debugger/target-session-registry';
import { NetworkCaptureRegistry } from '../../../src/browser/network/network-capture-registry';

function transport() {
  const eventListeners = new Set<DebuggerEventListener>();
  const detachListeners = new Set<DebuggerDetachListener>();
  const send = vi.fn<
    (
      session: DebuggerSession,
      method: string,
      params?: Readonly<Record<string, unknown>>,
    ) => Promise<Record<string, unknown>>
  >(async (_session, method) => {
    if (method === 'Network.getRequestPostData') {
      return {
        postData: JSON.stringify({
          password: 'secret',
          value: 'request-visible',
        }),
        base64Encoded: false,
      };
    }
    if (method === 'Network.getResponseBody') {
      return {
        body: JSON.stringify({ accessToken: 'secret', value: 'visible' }),
        base64Encoded: false,
      };
    }
    return {};
  });
  return {
    api: {
      attach: vi.fn(async () => undefined),
      detach: vi.fn(async () => undefined),
      send: send as unknown as DebuggerTransport['send'],
      onEvent(listener: DebuggerEventListener) {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
      onDetach(listener: DebuggerDetachListener) {
        detachListeners.add(listener);
        return () => detachListeners.delete(listener);
      },
    } satisfies DebuggerTransport,
    send,
    event(session: DebuggerSession, method: string, params: Readonly<Record<string, unknown>>) {
      for (const listener of eventListeners) listener(session, method, params);
    },
    detach(session: DebuggerSession) {
      for (const listener of detachListeners) listener(session, 'target_closed');
    },
  };
}

function snapshot(): BrowserSessionSnapshot {
  return {
    tabId: 7,
    generation: 3,
    root: { tabId: 7 },
    children: new Map([
      [
        'frame_1',
        {
          targetId: 'frame_1',
          type: 'iframe',
          url: 'https://frame.test/',
          parentSessionId: null,
          session: { tabId: 7, sessionId: 'session_frame_1' },
        },
      ],
    ]),
  };
}

function registry(
  debuggerTransport: ReturnType<typeof transport>,
  create?: (prefix: string) => string,
) {
  let id = 0;
  let now = 1_000;
  return new NetworkCaptureRegistry({
    sessions: { ensure: vi.fn(async () => snapshot()) },
    transport: debuggerTransport.api,
    ids: {
      create: create ?? ((prefix: string) => `${prefix}_${String(++id)}`),
    },
    clock: { now: () => ++now },
  });
}

function request(
  debuggerTransport: ReturnType<typeof transport>,
  requestId: string,
  url: string,
  extra: Readonly<Record<string, unknown>> = {},
  requestExtra: Readonly<Record<string, unknown>> = {},
) {
  const extraHeaders =
    typeof requestExtra.headers === 'object' && requestExtra.headers !== null
      ? (requestExtra.headers as Readonly<Record<string, unknown>>)
      : {};
  debuggerTransport.event({ tabId: 7 }, 'Network.requestWillBeSent', {
    requestId,
    timestamp: 1,
    type: 'Fetch',
    request: {
      url,
      method: 'GET',
      ...requestExtra,
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer secret-request-token',
        Cookie: 'session=secret',
        ...extraHeaders,
      },
    },
    ...extra,
  });
}

function response(debuggerTransport: ReturnType<typeof transport>, requestId: string) {
  debuggerTransport.event({ tabId: 7 }, 'Network.responseReceived', {
    requestId,
    timestamp: 1.25,
    type: 'Fetch',
    response: {
      url: 'https://api.test/items?access_token=secret&view=compact',
      status: 200,
      statusText: 'OK',
      mimeType: 'application/json',
      protocol: 'h2',
      fromDiskCache: false,
      fromServiceWorker: false,
      headers: {
        'Content-Type': 'application/json',
        'Set-Cookie': 'secret=response',
        'X-Trace': 'trace_1',
      },
    },
  });
  debuggerTransport.event({ tabId: 7 }, 'Network.loadingFinished', {
    requestId,
    timestamp: 1.5,
    encodedDataLength: 321,
  });
}

function finish(debuggerTransport: ReturnType<typeof transport>, requestId: string) {
  debuggerTransport.event({ tabId: 7 }, 'Network.loadingFinished', {
    requestId,
    timestamp: 1.5,
    encodedDataLength: 321,
  });
}

describe('NetworkCaptureRegistry', () => {
  it('reads only IDs disclosed by a list from the current frozen capture', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);
    await capture.start(7, new AbortController().signal);
    request(debuggerTransport, 'cdp_1', 'https://api.test/one');
    await capture.stop(7);
    const input = {
      requestId: 'networkRequest_1',
      includeRequestBody: false,
      includeResponseBody: false,
    };

    await expect(capture.get(7, [input])).resolves.toEqual([
      expect.objectContaining({ ok: false, code: 'NETWORK_REQUEST_NOT_FOUND' }),
    ]);
    const listed = await capture.list(7, '', 10, 'recent', '');
    expect(listed.requests[0]?.requestId).toBe('networkRequest_1');
    await expect(capture.get(7, [input])).resolves.toEqual([
      expect.objectContaining({ ok: true, requestId: 'networkRequest_1' }),
    ]);
    await expect(capture.get(8, [input])).rejects.toMatchObject({
      code: 'NETWORK_CAPTURE_LOST',
    });
  });

  it('uses compact references with exact legacy lookup and never repairs a mistyped ID', async () => {
    const raw = 'networkRequest_3d63fed4-abb5-4519-85a8-00d51f8870f8';
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport, () => raw);
    await capture.start(7, new AbortController().signal);
    request(debuggerTransport, 'cdp_1', 'https://api.test/one');
    await capture.stop(7);
    const input = (requestId: string) => ({
      requestId,
      includeRequestBody: false,
      includeResponseBody: false,
    });
    await expect(capture.get(7, [input(raw)])).resolves.toMatchObject([{ ok: false }]);
    const page = await capture.list(7, '', 10, 'recent', '');
    const ref = page.requests[0]?.requestId;
    if (!ref) throw new Error('Expected a listed request.');
    expect(ref.length).toBeLessThanOrEqual(16);
    expect(ref).not.toBe(raw);
    await expect(capture.get(7, [input(ref), input(raw)])).resolves.toMatchObject([
      {
        ok: true,
        requestId: ref,
        request: { requestId: ref, url: 'https://api.test/one' },
      },
    ]);
    await expect(capture.get(7, [input(raw)])).resolves.toMatchObject([
      { ok: true, requestId: raw, request: { requestId: raw } },
    ]);
    await expect(
      capture.get(7, [input(raw.replace('4519', '451f')), input(ref + 'x')]),
    ).resolves.toMatchObject([{ ok: false }, { ok: false }]);
    await expect(capture.get(8, [input(ref)])).rejects.toMatchObject({
      code: 'NETWORK_CAPTURE_LOST',
    });
  });

  it('keeps compact references distinct across paginated captures and evicts both aliases', async () => {
    let sequence = 0;
    const rawIds: string[] = [];
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport, (prefix) => {
      const id = `${prefix}_00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;
      if (prefix === 'networkRequest') rawIds.push(id);
      return id;
    });
    const input = (requestId: string) => ({
      requestId,
      includeRequestBody: false,
      includeResponseBody: false,
    });
    await capture.start(7, new AbortController().signal);
    for (let i = 0; i < 501; i++) request(debuggerTransport, `cdp_${i}`, `https://api.test/${i}`);
    await capture.stop(7);
    let page = await capture.list(7, '', 100, 'recent', '');
    const refs: string[] = [];
    for (;;) {
      refs.push(...page.requests.map((item) => item.requestId));
      const ref = page.requests[0]?.requestId;
      if (!ref) throw new Error('Expected a listed request.');
      await expect(capture.get(7, [input(ref)])).resolves.toMatchObject([{ ok: true }]);
      if (!page.nextCursor) break;
      page = await capture.list(7, '', 100, 'recent', page.nextCursor);
    }
    expect(refs).toHaveLength(500);
    expect(new Set(refs).size).toBe(500);
    expect(refs.every((ref) => ref.length <= 16)).toBe(true);
    const [evicted, retained] = rawIds;
    const firstRef = refs[0];
    const previousRaw = rawIds[500];
    if (!evicted || !retained || !firstRef || !previousRaw) throw new Error('Missing request IDs.');
    await expect(capture.get(7, [input(evicted)])).resolves.toMatchObject([{ ok: false }]);
    await expect(capture.get(7, [input(retained)])).resolves.toMatchObject([{ ok: true }]);
    await capture.start(7, new AbortController().signal);
    request(debuggerTransport, 'new_cdp', 'https://api.test/new');
    await capture.stop(7);
    const next = await capture.list(7, '', 100, 'recent', '');
    expect(refs).not.toContain(next.requests[0]?.requestId);
    await expect(capture.get(7, [input(firstRef), input(previousRaw)])).resolves.toMatchObject([
      { ok: false },
      { ok: false },
    ]);
  });

  it('does not advertise frozen readers when no capture is available to stop', async () => {
    const capture = registry(transport());

    const stopped = await capture.stop(7);

    expect(stopped).toMatchObject({
      stopped: true,
      alreadyStopped: true,
      startedAt: null,
    });
    expect(stopped.message).not.toContain('available now');
  });

  it('requires an active capture to be frozen before requests can be read', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);
    await capture.start(7, new AbortController().signal);
    request(debuggerTransport, 'cdp_1', 'https://api.test/one');

    await expect(capture.list(7, '', 10, 'recent', '')).rejects.toMatchObject({
      code: 'NETWORK_CAPTURE_ACTIVE',
      retryable: true,
    });
    await expect(
      capture.get(7, [
        {
          requestId: 'networkRequest_1',
          includeRequestBody: false,
          includeResponseBody: false,
        },
      ]),
    ).rejects.toMatchObject({
      code: 'NETWORK_CAPTURE_ACTIVE',
      retryable: true,
    });

    await capture.stop(7);
    await expect(capture.list(7, '', 10, 'recent', '')).resolves.toMatchObject({
      returnedCount: 1,
    });
  });

  it('starts future-only capture idempotently on root, current, and future child sessions', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);

    const first = await capture.start(7, new AbortController().signal);
    const second = await capture.start(7, new AbortController().signal);

    expect(first).toMatchObject({
      tabId: 7,
      alreadyActive: false,
      generation: 3,
    });
    expect(first.message).toContain('Earlier traffic is unavailable');
    expect(first.message).toContain('network.capture with action=stop');
    expect(first.message).toContain('network.list to discover request IDs');
    expect(second).toMatchObject({ alreadyActive: true });
    expect(debuggerTransport.send).toHaveBeenCalledWith(
      { tabId: 7 },
      'Network.enable',
      {
        maxTotalBufferSize: 10_485_760,
        maxResourceBufferSize: 1_048_576,
        maxPostDataSize: 0,
      },
      expect.any(AbortSignal),
    );
    expect(debuggerTransport.send).toHaveBeenCalledWith(
      { tabId: 7, sessionId: 'session_frame_1' },
      'Network.enable',
      expect.any(Object),
      expect.any(AbortSignal),
    );
    expect(
      debuggerTransport.send.mock.calls.filter(([, method]) => method === 'Network.enable'),
    ).toHaveLength(2);

    debuggerTransport.event({ tabId: 7 }, 'Target.attachedToTarget', {
      sessionId: 'session_future',
      targetInfo: {
        targetId: 'frame_future',
        type: 'iframe',
        url: 'https://future.test/',
      },
    });
    await vi.waitFor(() =>
      expect(debuggerTransport.send).toHaveBeenCalledWith(
        { tabId: 7, sessionId: 'session_future' },
        'Network.enable',
        expect.any(Object),
      ),
    );
  });

  it('records redirects as separate opaque entries and returns newest filtered summaries', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);
    await capture.start(7, new AbortController().signal);

    request(debuggerTransport, 'cdp_1', 'https://api.test/old?token=secret', {
      redirectResponse: {
        url: 'https://api.test/previous?api_key=secret',
        status: 302,
        statusText: 'Found',
        mimeType: 'text/html',
        protocol: 'h2',
        headers: { Location: 'https://api.test/old', 'Set-Cookie': 'secret' },
      },
    });
    response(debuggerTransport, 'cdp_1');
    request(debuggerTransport, 'cdp_2', 'data:text/plain,private');
    await capture.stop(7);

    const { requests: entries } = await capture.list(7, 'api.test', 10, 'recent', '');

    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      status: 200,
      completed: true,
      redirected: false,
    });
    expect(entries[1]).toMatchObject({
      status: 302,
      completed: true,
      redirected: true,
    });
    expect(entries[0]?.requestId).not.toBe('cdp_1');
    expect(entries[0]?.url).toContain('access_token=%5Bredacted%5D');
    expect(JSON.stringify(entries)).not.toContain('secret');
    expect(JSON.stringify(entries)).not.toContain('data:text');
  });

  it('keeps only 500 entries and caps list results at the requested maximum', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);
    await capture.start(7, new AbortController().signal);
    for (let index = 0; index < 502; index += 1) {
      request(debuggerTransport, `cdp_${String(index)}`, `https://api.test/${String(index)}`);
    }
    await capture.stop(7);

    const { requests: entries } = await capture.list(7, '', 100, 'recent', '');

    expect(entries).toHaveLength(100);
    expect(entries[0]?.url).toBe('https://api.test/501');
    expect(entries.at(-1)?.url).toBe('https://api.test/402');
  });

  it('samples the newest concrete request per stable endpoint signature', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);
    await capture.start(7, new AbortController().signal);
    request(debuggerTransport, 'cdp_1', 'https://api.test/items?page=1&sort=asc');
    request(debuggerTransport, 'cdp_2', 'https://api.test/items?sort=desc&page=2');
    request(debuggerTransport, 'cdp_3', 'https://api.test/items?page=3', {}, { method: 'POST' });
    request(debuggerTransport, 'cdp_4', 'https://api.test/items?page=4&filter=open');
    await capture.stop(7);

    const { requests: entries } = await capture.list(7, '', 10, 'endpoint_sample', '');

    expect(entries).toHaveLength(3);
    expect(entries.map(({ method, occurrenceCount }) => [method, occurrenceCount])).toEqual([
      ['GET', 1],
      ['POST', 1],
      ['GET', 2],
    ]);
    expect(entries[2]).toMatchObject({
      requestId: 'networkRequest_2',
      url: 'https://api.test/items?sort=desc&page=2',
    });
  });

  it('paginates one stable frozen snapshot while later request events arrive', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);
    await capture.start(7, new AbortController().signal);
    request(debuggerTransport, 'cdp_1', 'https://api.test/one');
    finish(debuggerTransport, 'cdp_1');
    request(debuggerTransport, 'cdp_2', 'https://api.test/two');
    finish(debuggerTransport, 'cdp_2');
    request(debuggerTransport, 'cdp_3', 'https://api.test/three');
    finish(debuggerTransport, 'cdp_3');
    await capture.stop(7);

    const first = await capture.list(7, '', 2, 'recent', '');
    expect(first).toMatchObject({
      mode: 'recent',
      requests: [
        { requestId: 'networkRequest_3', url: 'https://api.test/three' },
        { requestId: 'networkRequest_2', url: 'https://api.test/two' },
      ],
      hasMore: true,
      matchedRequestCount: 3,
      resultCount: 3,
      coverage: {
        totalCaptured: 3,
        retainedCount: 3,
        droppedCount: 0,
        inFlightCount: 0,
        bufferLossless: true,
      },
    });
    expect(first.nextCursor).toEqual(expect.stringMatching(/^networkCursor_/));

    request(debuggerTransport, 'cdp_4', 'https://api.test/four');
    finish(debuggerTransport, 'cdp_4');
    const second = await capture.list(7, '', 2, 'recent', first.nextCursor ?? '');

    expect(second).toMatchObject({
      mode: 'recent',
      requests: [{ requestId: 'networkRequest_1', url: 'https://api.test/one' }],
      nextCursor: null,
      hasMore: false,
      matchedRequestCount: 3,
      resultCount: 3,
      coverage: first.coverage,
    });
    expect(second.requests.some(({ url }) => url === 'https://api.test/four')).toBe(false);
  });

  it('rejects a list cursor when its original filter or mode changes', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);
    await capture.start(7, new AbortController().signal);
    request(debuggerTransport, 'cdp_1', 'https://api.test/one');
    request(debuggerTransport, 'cdp_2', 'https://api.test/two');
    await capture.stop(7);
    const first = await capture.list(7, 'api.test', 1, 'recent', '');
    if (!first.nextCursor) throw new Error('Expected a second network-list page.');

    await expect(
      capture.list(7, 'other.test', 1, 'recent', first.nextCursor),
    ).rejects.toMatchObject({
      code: 'NETWORK_LIST_CURSOR_INVALID',
      retryable: true,
    });
  });

  it('reports buffer loss and active requests instead of implying a complete capture', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);
    const started = await capture.start(7, new AbortController().signal);
    for (let index = 0; index < 502; index += 1) {
      request(debuggerTransport, `cdp_${String(index)}`, `https://api.test/${String(index)}`);
    }
    const stopped = await capture.stop(7);

    const page = await capture.list(7, '', 100, 'recent', '');

    expect(started).toMatchObject({
      startedAt: expect.any(Number),
      capacity: 500,
    });
    expect(page).toMatchObject({
      hasMore: true,
      matchedRequestCount: 500,
      resultCount: 500,
      coverage: {
        totalCaptured: 502,
        retainedCount: 500,
        droppedCount: 2,
        inFlightCount: 502,
        bufferLossless: false,
      },
    });
    expect(page.requests).toHaveLength(100);

    expect(stopped).toMatchObject({
      stopped: true,
      alreadyStopped: false,
      stoppedAt: expect.any(Number),
      totalCaptured: 502,
      retainedCount: 500,
      droppedCount: 2,
      inFlightCount: 502,
      bufferLossless: false,
    });
    await expect(capture.stop(7)).resolves.toMatchObject({
      stopped: true,
      alreadyStopped: true,
    });
  });

  it('reports an observed request as dropped when no opaque request ID can be allocated', async () => {
    const debuggerTransport = transport();
    const capture = new NetworkCaptureRegistry({
      sessions: { ensure: vi.fn(async () => snapshot()) },
      transport: debuggerTransport.api,
      ids: { create: () => '' },
      clock: { now: () => 1_000 },
    });
    await capture.start(7, new AbortController().signal);

    request(debuggerTransport, 'cdp_1', 'https://api.test/one');
    await capture.stop(7);
    const page = await capture.list(7, '', 100, 'recent', '');

    expect(page).toMatchObject({
      requests: [],
      matchedRequestCount: 0,
      resultCount: 0,
      coverage: {
        totalCaptured: 1,
        retainedCount: 0,
        droppedCount: 1,
        bufferLossless: false,
      },
    });
  });

  it('preserves first-seen input order, deduplicates IDs, and isolates missing batch items', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);
    await capture.start(7, new AbortController().signal);
    request(debuggerTransport, 'cdp_1', 'https://api.test/one');
    request(debuggerTransport, 'cdp_2', 'https://api.test/two');
    await capture.stop(7);
    const { requests: entries } = await capture.list(7, '', 10, 'recent', '');
    const newest = entries[0];
    const oldest = entries[1];
    if (!newest || !oldest) throw new Error('Expected two captured requests.');

    const results = await capture.get(7, [
      {
        requestId: newest.requestId,
        includeRequestBody: false,
        includeResponseBody: false,
      },
      {
        requestId: 'missing_request',
        includeRequestBody: false,
        includeResponseBody: true,
      },
      {
        requestId: oldest.requestId,
        includeRequestBody: false,
        includeResponseBody: false,
      },
      {
        requestId: newest.requestId,
        includeRequestBody: true,
        includeResponseBody: true,
      },
    ]);

    expect(results.map(({ requestId }) => requestId)).toEqual([
      newest.requestId,
      'missing_request',
      oldest.requestId,
    ]);
    expect(results[0]).toMatchObject({
      ok: true,
      request: {
        requestBody: { included: false },
        responseBody: { included: false },
      },
    });
    expect(results[1]).toEqual({
      ok: false,
      requestId: 'missing_request',
      code: 'NETWORK_REQUEST_NOT_FOUND',
      message: 'The captured network request is no longer available.',
    });
    expect(results[2]).toMatchObject({ ok: true, requestId: oldest.requestId });
    expect(debuggerTransport.send).not.toHaveBeenCalledWith(
      expect.anything(),
      'Network.getRequestPostData',
      expect.anything(),
    );
    expect(debuggerTransport.send).not.toHaveBeenCalledWith(
      expect.anything(),
      'Network.getResponseBody',
      expect.anything(),
    );
  });

  it('fetches bodies only on demand and redacts headers, query values, and JSON secrets', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);
    await capture.start(7, new AbortController().signal);
    request(
      debuggerTransport,
      'cdp_body',
      'https://api.test/items?access_token=secret&view=compact',
      {},
      {
        method: 'POST',
        hasPostData: true,
        headers: { 'Content-Type': 'application/json' },
      },
    );
    response(debuggerTransport, 'cdp_body');
    await capture.stop(7);
    const { requests: entries } = await capture.list(7, '', 10, 'recent', '');
    const [summary] = entries;
    if (!summary) throw new Error('Expected captured request.');

    const [metadataResult] = await capture.get(7, [
      {
        requestId: summary.requestId,
        includeRequestBody: false,
        includeResponseBody: false,
      },
    ]);
    if (!metadataResult?.ok) throw new Error('Expected captured request details.');
    const metadata = metadataResult.request;
    expect(debuggerTransport.send).not.toHaveBeenCalledWith(
      expect.anything(),
      'Network.getRequestPostData',
      expect.anything(),
    );
    expect(debuggerTransport.send).not.toHaveBeenCalledWith(
      expect.anything(),
      'Network.getResponseBody',
      expect.anything(),
    );
    expect(metadata).toMatchObject({
      requestBody: { included: false, available: true },
      responseBody: { included: false, available: true },
    });

    const [detailsResult] = await capture.get(7, [
      {
        requestId: summary.requestId,
        includeRequestBody: true,
        includeResponseBody: true,
      },
    ]);
    if (!detailsResult?.ok) throw new Error('Expected captured request details.');
    const details = detailsResult.request;
    expect(debuggerTransport.send).toHaveBeenCalledWith(
      { tabId: 7 },
      'Network.getRequestPostData',
      {
        requestId: 'cdp_body',
      },
    );
    expect(debuggerTransport.send).toHaveBeenCalledWith({ tabId: 7 }, 'Network.getResponseBody', {
      requestId: 'cdp_body',
    });
    expect(details.requestHeaders).toEqual({
      Accept: 'application/json',
      'Content-Type': 'application/json',
    });
    expect(details.responseHeaders).toEqual({
      'Content-Type': 'application/json',
      'X-Trace': 'trace_1',
    });
    expect(details.requestBody).toMatchObject({
      included: true,
      available: true,
      encoding: 'utf8',
      truncated: false,
    });
    expect(details.requestBody.text).toContain('"password":"[redacted]"');
    expect(details.requestBody.text).toContain('"value":"request-visible"');
    expect(details.responseBody).toMatchObject({
      included: true,
      available: true,
      encoding: 'utf8',
      truncated: false,
    });
    expect(details.responseBody.text).toContain('"accessToken":"[redacted]"');
    expect(details.responseBody.text).toContain('"value":"visible"');
    expect(JSON.stringify(details)).not.toContain('secret');
    expect(JSON.stringify(details).length).toBeLessThanOrEqual(100 * 1_024);
  });

  it('redacts camelCase and acronym secrets across URLs, headers, previews and bodies', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);
    const fields = {
      clientSecret: 'canary-client',
      sessionId: 'canary-session',
      csrfToken: 'canary-csrf',
      XSRFToken: 'canary-xsrf',
      APIKey: 'canary-api',
      'auth[password]': 'canary-password',
      description: 'ordinary',
      tokenizer: 'ordinary',
    };
    const form = new URLSearchParams(fields).toString();
    await capture.start(7, new AbortController().signal);
    request(
      debuggerTransport,
      'camel_json',
      `https://api.test/items?${form}`,
      {},
      {
        method: 'POST',
        hasPostData: true,
        postData: JSON.stringify({ nested: [fields] }),
        headers: { ...fields, 'Content-Type': 'application/json' },
      },
    );
    response(debuggerTransport, 'camel_json');
    request(
      debuggerTransport,
      'camel_form',
      `https://api.test/form?${form}`,
      {},
      {
        method: 'POST',
        hasPostData: true,
        postData: form,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      },
    );
    await capture.stop(7);
    debuggerTransport.send.mockImplementation(async (_session, method, params) => {
      if (method === 'Network.getRequestPostData') {
        return {
          postData:
            params?.requestId === 'camel_json' ? JSON.stringify({ nested: [fields] }) : form,
        };
      }
      if (method === 'Network.getResponseBody') {
        return {
          body: JSON.stringify({ nested: [fields] }),
          base64Encoded: false,
        };
      }
      return {};
    });
    const listed = await capture.list(7, '', 10, 'recent', '');
    const results = await capture.get(
      7,
      listed.requests.map(({ requestId }) => ({
        requestId,
        includeRequestBody: true,
        includeResponseBody: true,
      })),
    );
    const output = JSON.stringify({ listed, results });
    expect(output).not.toContain('canary-');
    const jsonResult = results.find((result) => result.ok && result.request.url.includes('/items'));
    if (!jsonResult?.ok) throw new Error('Expected JSON response.');
    expect(JSON.parse(jsonResult.request.responseBody.text ?? '')).toEqual({
      nested: [
        {
          clientSecret: '[redacted]',
          sessionId: '[redacted]',
          csrfToken: '[redacted]',
          XSRFToken: '[redacted]',
          APIKey: '[redacted]',
          'auth[password]': '[redacted]',
          description: 'ordinary',
          tokenizer: 'ordinary',
        },
      ],
    });
    expect(jsonResult.request.requestBody.text).toBe(jsonResult.request.responseBody.text);
    const formResult = results.find((result) => result.ok && result.request.url.includes('/form'));
    if (!formResult?.ok) throw new Error('Expected form request.');
    expect(new URLSearchParams(formResult.request.requestBody.text ?? '').get('clientSecret')).toBe(
      '[redacted]',
    );
    expect(new URLSearchParams(formResult.request.requestBody.text ?? '').get('description')).toBe(
      'ordinary',
    );
    expect(jsonResult.request.requestHeaders).toMatchObject({
      description: 'ordinary',
      tokenizer: 'ordinary',
    });
  });

  it('marks binary and unavailable bodies without leaking payloads', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);
    await capture.start(7, new AbortController().signal);
    request(debuggerTransport, 'cdp_binary', 'https://api.test/image');
    response(debuggerTransport, 'cdp_binary');
    await capture.stop(7);
    const { requests: entries } = await capture.list(7, '', 10, 'recent', '');
    const [summary] = entries;
    if (!summary) throw new Error('Expected captured request.');
    debuggerTransport.send.mockResolvedValueOnce({
      body: 'private-binary',
      base64Encoded: true,
    });

    await expect(
      capture.get(7, [
        {
          requestId: summary.requestId,
          includeRequestBody: false,
          includeResponseBody: true,
        },
      ]),
    ).resolves.toMatchObject({
      0: {
        ok: true,
        request: {
          responseBody: { included: true, available: false, reason: 'binary' },
        },
      },
    });
    debuggerTransport.send.mockRejectedValueOnce(new Error('private CDP failure'));
    await expect(
      capture.get(7, [
        {
          requestId: summary.requestId,
          includeRequestBody: false,
          includeResponseBody: true,
        },
      ]),
    ).resolves.toMatchObject({
      0: {
        ok: true,
        request: {
          responseBody: {
            included: true,
            available: false,
            reason: 'unavailable',
          },
        },
      },
    });
  });

  it('redacts sensitive URL-encoded request fields fetched on demand', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);
    await capture.start(7, new AbortController().signal);
    request(
      debuggerTransport,
      'cdp_form',
      'https://api.test/form',
      {},
      {
        method: 'POST',
        hasPostData: true,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      },
    );
    await capture.stop(7);
    const { requests: entries } = await capture.list(7, '', 10, 'recent', '');
    const [summary] = entries;
    if (!summary) throw new Error('Expected captured request.');
    debuggerTransport.send.mockResolvedValueOnce({
      postData: 'password=secret&view=compact',
      base64Encoded: false,
    });

    const [result] = await capture.get(7, [
      {
        requestId: summary.requestId,
        includeRequestBody: true,
        includeResponseBody: false,
      },
    ]);

    expect(result).toMatchObject({
      ok: true,
      request: {
        requestBody: {
          included: true,
          available: true,
          text: 'password=%5Bredacted%5D&view=compact',
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('bounds aggregate body output when five requests fetch both body sides', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);
    await capture.start(7, new AbortController().signal);
    debuggerTransport.send.mockImplementation(async (_session: DebuggerSession, method: string) => {
      if (method === 'Network.getRequestPostData') {
        return { postData: 'q'.repeat(100_000), base64Encoded: false };
      }
      if (method === 'Network.getResponseBody') {
        return {
          body: JSON.stringify({ value: 'r'.repeat(100_000) }),
          base64Encoded: false,
        };
      }
      return {};
    });
    const largeHeaders = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [
        `X-${'n'.repeat(90)}-${String(index)}`,
        'v'.repeat(400),
      ]),
    );
    for (let index = 0; index < 5; index += 1) {
      const requestId = `cdp_large_${String(index)}`;
      const url = `https://api.test/large/${String(index)}/${'p'.repeat(5_000)}`;
      request(
        debuggerTransport,
        requestId,
        url,
        {},
        {
          method: 'POST',
          hasPostData: true,
          headers: { 'Content-Type': 'text/plain', ...largeHeaders },
        },
      );
      debuggerTransport.event({ tabId: 7 }, 'Network.responseReceived', {
        requestId,
        timestamp: 1.25,
        type: 'Fetch',
        response: {
          url,
          status: 200,
          statusText: 'OK',
          mimeType: 'application/json',
          protocol: 'h2',
          headers: { 'Content-Type': 'application/json', ...largeHeaders },
        },
      });
      debuggerTransport.event({ tabId: 7 }, 'Network.loadingFinished', {
        requestId,
        timestamp: 1.5,
        encodedDataLength: 100_000,
      });
    }
    await capture.stop(7);
    const { requests: entries } = await capture.list(7, '', 5, 'recent', '');

    const results = await capture.get(
      7,
      entries.map(({ requestId }) => ({
        requestId,
        includeRequestBody: true,
        includeResponseBody: true,
      })),
    );
    const browserEnvelope = {
      ok: true,
      tabId: 7,
      url: null,
      data: { results },
      observation: null,
    };

    expect(results).toHaveLength(5);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(
      results.some(
        (result) =>
          result.ok &&
          (result.request.requestBody.truncated || result.request.responseBody.truncated),
      ),
    ).toBe(true);
    expect(JSON.stringify(results).length).toBeLessThanOrEqual(80 * 1_024);
    expect(JSON.stringify(browserEnvelope).length).toBeLessThanOrEqual(100 * 1_024);
  });

  it('stops new capture without discarding frozen metadata or bodies', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);
    await capture.start(7, new AbortController().signal);
    request(
      debuggerTransport,
      'cdp_1',
      'https://api.test/one',
      {},
      {
        method: 'POST',
        hasPostData: true,
        headers: { 'Content-Type': 'application/json' },
      },
    );
    response(debuggerTransport, 'cdp_1');

    const stopped = await capture.stop(7);
    expect(stopped).toMatchObject({
      stopped: true,
      alreadyStopped: false,
      totalCaptured: 1,
      retainedCount: 1,
      droppedCount: 0,
      bufferLossless: true,
    });
    expect(stopped.message).toContain('network.list');
    expect(debuggerTransport.send).not.toHaveBeenCalledWith({ tabId: 7 }, 'Network.disable');

    request(debuggerTransport, 'cdp_2', 'https://api.test/after-stop');
    const page = await capture.list(7, '', 10, 'recent', '');
    expect(page).toMatchObject({
      resultCount: 1,
      coverage: { snapshotAt: stopped.stoppedAt, totalCaptured: 1 },
    });
    const [summary] = page.requests;
    if (!summary) throw new Error('Expected the frozen request.');
    await expect(
      capture.get(7, [
        {
          requestId: summary.requestId,
          includeRequestBody: true,
          includeResponseBody: true,
        },
      ]),
    ).resolves.toEqual([
      expect.objectContaining({
        ok: true,
        request: expect.objectContaining({
          requestBody: expect.objectContaining({
            included: true,
            available: true,
          }),
          responseBody: expect.objectContaining({
            included: true,
            available: true,
          }),
        }),
      }),
    ]);
    await expect(capture.stop(7)).resolves.toMatchObject({
      stopped: true,
      alreadyStopped: true,
      stoppedAt: stopped.stoppedAt,
      totalCaptured: 1,
    });
  });

  it('reports page counts and includes only bounded sanitized request body previews', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);
    await capture.start(7, new AbortController().signal);
    request(
      debuggerTransport,
      'cdp_small_body',
      'https://api.test/small',
      {},
      {
        method: 'POST',
        hasPostData: true,
        postData: JSON.stringify({ password: 'secret', value: 'visible' }),
        headers: { 'Content-Type': 'application/json' },
      },
    );
    finish(debuggerTransport, 'cdp_small_body');
    request(
      debuggerTransport,
      'cdp_large_body',
      'https://api.test/large',
      {},
      {
        method: 'POST',
        hasPostData: true,
        postData: JSON.stringify({ value: 'x'.repeat(3_000) }),
        headers: { 'Content-Type': 'application/json' },
      },
    );
    finish(debuggerTransport, 'cdp_large_body');
    await capture.stop(7);

    const page = await capture.list(7, '', 10, 'recent', '');

    expect(page).toMatchObject({
      matchedRequestCount: 2,
      resultCount: 2,
      returnedCount: 2,
      hasMore: false,
    });
    expect(page.message).toContain('network.get is available now');
    expect(page.requests[0]).not.toHaveProperty('requestBodyPreview');
    expect(page.requests[1]).toMatchObject({
      requestBodyPreview: {
        encoding: 'utf8',
        text: '{"password":"[redacted]","value":"visible"}',
        byteLength: 43,
      },
    });
    expect(JSON.stringify(page)).not.toContain('secret');
    expect(debuggerTransport.send).not.toHaveBeenCalledWith(
      expect.anything(),
      'Network.getRequestPostData',
      expect.anything(),
    );
  });

  it('bounds the aggregate request body previews returned by one list page', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);
    await capture.start(7, new AbortController().signal);
    for (let index = 0; index < 5; index += 1) {
      const requestId = `cdp_preview_${String(index)}`;
      request(
        debuggerTransport,
        requestId,
        `https://api.test/preview/${String(index)}`,
        {},
        {
          method: 'POST',
          hasPostData: true,
          postData: JSON.stringify({ value: 'x'.repeat(1_900) }),
          headers: { 'Content-Type': 'application/json' },
        },
      );
      finish(debuggerTransport, requestId);
    }
    await capture.stop(7);

    const page = await capture.list(7, '', 10, 'recent', '');
    const previews = page.requests.flatMap(({ requestBodyPreview }) =>
      requestBodyPreview === undefined ? [] : [requestBodyPreview],
    );

    expect(page.returnedCount).toBe(5);
    expect(previews).toHaveLength(1);
    expect(previews.reduce((total, preview) => total + preview.byteLength, 0)).toBeLessThanOrEqual(
      2 * 1024,
    );
  });

  it('invalidates a frozen capture only when a new capture starts or the debugger detaches', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);
    await capture.start(7, new AbortController().signal);
    request(debuggerTransport, 'cdp_1', 'https://api.test/one');
    await capture.stop(7);
    const { requests: entries } = await capture.list(7, '', 10, 'recent', '');
    const [summary] = entries;
    if (!summary) throw new Error('Expected captured request.');
    await capture.get(7, [
      {
        requestId: summary.requestId,
        includeRequestBody: false,
        includeResponseBody: false,
      },
    ]);

    await expect(capture.list(7, '', 10, 'recent', '')).resolves.toMatchObject({
      resultCount: 1,
    });
    await expect(
      capture.get(7, [
        {
          requestId: summary.requestId,
          includeRequestBody: false,
          includeResponseBody: false,
        },
      ]),
    ).resolves.toEqual([expect.objectContaining({ ok: true, requestId: summary.requestId })]);

    await capture.start(7, new AbortController().signal);
    await capture.stop(7);
    await expect(
      capture.get(7, [
        {
          requestId: summary.requestId,
          includeRequestBody: false,
          includeResponseBody: false,
        },
      ]),
    ).resolves.toEqual([
      expect.objectContaining({
        ok: false,
        requestId: summary.requestId,
        code: 'NETWORK_REQUEST_NOT_FOUND',
      }),
    ]);
    await expect(capture.list(7, '', 10, 'recent', '')).resolves.toMatchObject({
      resultCount: 0,
    });

    debuggerTransport.detach({ tabId: 7 });
    await expect(capture.list(7, '', 10, 'recent', '')).rejects.toMatchObject({
      code: 'NETWORK_CAPTURE_LOST',
    });
  });

  it('truncates multi-byte UTF-8 safely, marks clipped JSON as truncated, and reports active state', async () => {
    const debuggerTransport = transport();
    const capture = registry(debuggerTransport);
    expect(capture.isActive(7)).toBe(false);
    await capture.start(7, new AbortController().signal);
    expect(capture.isActive(7)).toBe(true);

    const emojiBody = `a${'🚀'.repeat(17_000)}`;
    let nested: unknown = { leaf: 1 };
    for (let depth = 0; depth < 25; depth += 1) {
      nested = { child: nested };
    }
    const deepJson = JSON.stringify(nested);
    debuggerTransport.send.mockImplementation(
      async (
        _session: DebuggerSession,
        method: string,
        params?: Readonly<Record<string, unknown>>,
      ) => {
        if (method === 'Network.getResponseBody' && params?.requestId === 'cdp_utf8') {
          return { body: emojiBody, base64Encoded: false };
        }
        if (method === 'Network.getResponseBody' && params?.requestId === 'cdp_deep') {
          return { body: deepJson, base64Encoded: false };
        }
        return {};
      },
    );

    request(debuggerTransport, 'cdp_utf8', 'https://api.test/emoji');
    debuggerTransport.event({ tabId: 7 }, 'Network.responseReceived', {
      requestId: 'cdp_utf8',
      timestamp: 1.1,
      type: 'Fetch',
      response: {
        url: 'https://api.test/emoji',
        status: 200,
        statusText: 'OK',
        mimeType: 'text/plain',
        headers: {},
      },
    });
    debuggerTransport.event({ tabId: 7 }, 'Network.loadingFinished', {
      requestId: 'cdp_utf8',
      timestamp: 1.2,
      encodedDataLength: 16_000,
    });

    request(debuggerTransport, 'cdp_deep', 'https://api.test/deep');
    debuggerTransport.event({ tabId: 7 }, 'Network.responseReceived', {
      requestId: 'cdp_deep',
      timestamp: 1.3,
      type: 'Fetch',
      response: {
        url: 'https://api.test/deep',
        status: 200,
        statusText: 'OK',
        mimeType: 'application/json',
        headers: {},
      },
    });
    debuggerTransport.event({ tabId: 7 }, 'Network.loadingFinished', {
      requestId: 'cdp_deep',
      timestamp: 1.4,
      encodedDataLength: deepJson.length,
    });

    await capture.stop(7);
    expect(capture.isActive(7)).toBe(false);

    const listed = await capture.list(7, '', 10, 'recent', '');
    const utf8Id = listed.requests.find((entry) => entry.url.endsWith('/emoji'))?.requestId;
    const deepId = listed.requests.find((entry) => entry.url.endsWith('/deep'))?.requestId;
    expect(utf8Id).toBeDefined();
    expect(deepId).toBeDefined();

    const [utf8Result, deepResult] = await capture.get(7, [
      {
        requestId: utf8Id as string,
        includeRequestBody: false,
        includeResponseBody: true,
      },
      {
        requestId: deepId as string,
        includeRequestBody: false,
        includeResponseBody: true,
      },
    ]);
    expect(utf8Result).toMatchObject({
      ok: true,
      request: {
        responseBody: { available: true, truncated: true },
      },
    });
    if (utf8Result?.ok && utf8Result.request.responseBody?.text) {
      expect(utf8Result.request.responseBody.text).not.toContain('\uFFFD');
    }
    expect(deepResult).toMatchObject({
      ok: true,
      request: {
        responseBody: { available: true, truncated: true },
      },
    });
  });
});
