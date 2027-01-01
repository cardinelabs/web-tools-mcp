import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import {
  MAX_BODY_BYTES,
  MAX_INNER_RUN_CHARGE_USD,
  MAX_TOTAL_CALL_COST_USD,
  TOOL_CALL_FEE_USD,
  WAIT_SECS,
  createRequestHandler,
  readJson,
  runTool,
  PayloadTooLargeError,
  type GatewayDeps,
  type RunLike,
} from '../src/gateway.ts';
import { TOOLS } from '../src/tools.ts';

const TECH_TOOL = TOOLS.find((t) => t.name === 'detect_tech_stack')!;
const TECH_ARGS = { urls: ['https://example.com'] };

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeDeps(overrides: Partial<GatewayDeps> = {}) {
  const calls = {
    started: [] as { actor: string; input: Record<string, unknown>; options: { maxTotalChargeUsd: number } }[],
    waited: [] as { runId: string; options: { waitSecs: number } }[],
    aborted: [] as string[],
    listed: [] as string[],
    charged: [] as { eventName: string; idempotencyKey: string; requestId?: string }[],
    warnings: [] as string[],
  };
  const deps: GatewayDeps = {
    async startRun(actor, input, options) {
      calls.started.push({ actor, input, options });
      return { id: 'run-1', status: 'RUNNING', defaultDatasetId: 'ds-1' };
    },
    async waitForFinish(runId, options) {
      calls.waited.push({ runId, options });
      return { id: runId, status: 'SUCCEEDED', defaultDatasetId: 'ds-1' };
    },
    retryMs: 0,
    async getRun(runId) {
      return { id: runId, status: 'RUNNING', defaultDatasetId: 'ds-1' };
    },
    async abortRun(runId) {
      calls.aborted.push(runId);
      return { id: runId, status: 'ABORTED', defaultDatasetId: 'ds-1' };
    },
    async listItems(datasetId) {
      calls.listed.push(datasetId);
      return { items: [{ url: 'https://example.com', domain: 'example.com', technologies: [], categories: [] }] };
    },
    async charge(options) {
      calls.charged.push(options);
      return { eventChargeLimitReached: false, chargedCount: 1 };
    },
    logWarn(message) {
      calls.warnings.push(message);
    },
    ...overrides,
  };
  return { deps, calls };
}

async function withServer(deps: GatewayDeps, fn: (baseUrl: string, port: number) => Promise<void>) {
  const server = http.createServer(createRequestHandler(deps));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    await fn(`http://127.0.0.1:${address.port}`, address.port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function makeFakeIncomingMessage(chunks: Buffer[], headers: Record<string, string> = {}): http.IncomingMessage {
  const stream = Readable.from(chunks) as unknown as http.IncomingMessage;
  stream.headers = headers;
  return stream;
}

// --- Item 1: Request body size limit (1 MiB) ---

test('readJson rejects declared Content-Length over 1 MiB without reading the stream', async () => {
  let read = false;
  const stream = new Readable({
    read() {
      read = true;
      this.push(null);
    },
  }) as unknown as http.IncomingMessage;
  stream.headers = { 'content-length': String(MAX_BODY_BYTES + 1) };

  await assert.rejects(() => readJson(stream), PayloadTooLargeError);
  assert.equal(read, false);
});

test('readJson stops reading immediately when streamed body exceeds 1 MiB', async () => {
  const chunkSize = 256 * 1024;
  let emittedChunks = 0;
  const stream = new Readable({
    read() {
      if (emittedChunks >= 20) {
        this.push(null);
        return;
      }
      emittedChunks++;
      this.push(Buffer.alloc(chunkSize, 'a'));
    },
  }) as unknown as http.IncomingMessage;
  stream.headers = {};

  await assert.rejects(() => readJson(stream), PayloadTooLargeError);
  // Should stop as soon as total exceeds 1 MiB (5th chunk), well before emitting all 20 chunks.
  assert.ok(emittedChunks <= 6, `expected early stop, emitted ${emittedChunks} chunks`);
});

test('readJson accepts a valid multi-byte UTF-8 JSON body exactly at the 1 MiB boundary', async () => {
  const prefix = '{"data":"';
  const suffix = '"}';
  const padBytes = MAX_BODY_BYTES - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
  const chars = 'é'.repeat(Math.floor(padBytes / 2)) + (padBytes % 2 === 1 ? 'a' : '');
  const exactBody = Buffer.from(`${prefix}${chars}${suffix}`, 'utf8');
  assert.equal(exactBody.byteLength, MAX_BODY_BYTES);
  // Split at an odd offset so a 2-byte UTF-8 character spans two chunks.
  const splitAt = 100;
  const parsed = (await readJson(makeFakeIncomingMessage([exactBody.subarray(0, splitAt), exactBody.subarray(splitAt)]))) as { data: string };
  assert.equal(parsed.data, chars);
});

test('HTTP POST /mcp returns 413 JSON-RPC error for oversized Content-Length', async () => {
  const { deps } = makeFakeDeps();
  await withServer(deps, async (_baseUrl, port) => {
    const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'content-length': String(MAX_BODY_BYTES + 1),
        },
      }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString('utf8') }));
      });
      req.on('error', reject);
      // Do not send the excess bytes; server must answer 413 immediately from Content-Length.
      req.write('{}');
    });
    assert.equal(result.status, 413);
    const json = JSON.parse(result.body);
    assert.equal(json.jsonrpc, '2.0');
    assert.equal(json.id, null);
    assert.equal(typeof json.error.code, 'number');
    assert.match(json.error.message, /1048576/);
  });
});

test('HTTP POST /mcp returns 413 JSON-RPC error for chunked body over 1 MiB without buffering excess', async () => {
  const { deps } = makeFakeDeps();
  await withServer(deps, async (_baseUrl, port) => {
    const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      let settled = false;
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'transfer-encoding': 'chunked',
        },
      }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => {
          settled = true;
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString('utf8') });
        });
      });
      req.on('error', (err) => {
        if (!settled) reject(err);
      });
      req.write(Buffer.alloc(700 * 1024, 'x'));
      req.write(Buffer.alloc(700 * 1024, 'x'));
      req.end();
    });
    assert.equal(result.status, 413);
    const json = JSON.parse(result.body);
    assert.equal(json.jsonrpc, '2.0');
    assert.equal(json.id, null);
    assert.match(json.error.message, /1048576/);
  });
});

test('HTTP POST /mcp returns 400 -32700 for invalid JSON under 1 MiB', async () => {
  const { deps } = makeFakeDeps();
  await withServer(deps, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: '{invalid json',
    });
    assert.equal(res.status, 400);
    const json = (await res.json()) as { jsonrpc: string; error: { code: number }; id: null };
    assert.equal(json.jsonrpc, '2.0');
    assert.equal(json.error.code, -32700);
    assert.equal(json.id, null);
  });
});

// --- Item 2: Disconnect / cancellation ---

test('already-aborted call does not start, abort, or charge', async () => {
  const { deps, calls } = makeFakeDeps();
  const controller = new AbortController();
  controller.abort();

  const res = await runTool(TECH_TOOL, TECH_ARGS, deps, { signal: controller.signal });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /cancelled before starting/i);
  assert.equal(calls.started.length, 0);
  assert.equal(calls.aborted.length, 0);
  assert.equal(calls.charged.length, 0);
});

test('disconnect while startRun is in flight aborts the started run and never charges', async () => {
  const startDeferred = makeDeferred<RunLike>();
  const { deps, calls } = makeFakeDeps({
    startRun: async (actor, input, options) => {
      calls.started.push({ actor, input, options });
      return startDeferred.promise;
    },
  });
  const controller = new AbortController();

  const toolPromise = runTool(TECH_TOOL, TECH_ARGS, deps, { signal: controller.signal });
  // Disconnect before startRun resolves.
  controller.abort();
  startDeferred.resolve({ id: 'run-late', status: 'RUNNING', defaultDatasetId: 'ds-late' });

  const res = await toolPromise;
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /cancelled/i);
  assert.deepEqual(calls.aborted, ['run-late']);
  assert.equal(calls.waited.length, 0);
  assert.equal(calls.listed.length, 0);
  assert.equal(calls.charged.length, 0);
});

test('disconnect while startRun is in flight never aborts a run that already finished', async () => {
  const startDeferred = makeDeferred<RunLike>();
  const { deps, calls } = makeFakeDeps({
    startRun: async () => startDeferred.promise,
  });
  const controller = new AbortController();

  const toolPromise = runTool(TECH_TOOL, TECH_ARGS, deps, { signal: controller.signal });
  controller.abort();
  startDeferred.resolve({ id: 'run-done', status: 'SUCCEEDED', defaultDatasetId: 'ds-done' });

  const res = await toolPromise;
  assert.equal(res.isError, true);
  assert.deepEqual(calls.aborted, []);
  assert.equal(calls.charged.length, 0);
});

test('disconnect while waiting aborts run once, never charges, and returns promptly', async () => {
  const waitDeferred = makeDeferred<RunLike>();
  const { deps, calls } = makeFakeDeps({
    waitForFinish: async (runId, options) => {
      calls.waited.push({ runId, options });
      return waitDeferred.promise;
    },
  });
  const controller = new AbortController();

  const toolPromise = runTool(TECH_TOOL, TECH_ARGS, deps, { signal: controller.signal });
  await new Promise((r) => setTimeout(r, 20));
  controller.abort();

  const res = await toolPromise;
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /did not charge its \$0\.01/i);
  assert.deepEqual(calls.aborted, ['run-1']);
  assert.equal(calls.listed.length, 0);
  assert.equal(calls.charged.length, 0);

  // Even if the abandoned wait rejects later, no unhandled rejection should occur.
  waitDeferred.reject(new Error('network reset'));
  await new Promise((r) => setTimeout(r, 20));
});

test('abort failure on disconnect logs warning, reports failure, and never charges', async () => {
  const waitDeferred = makeDeferred<RunLike>();
  const { deps, calls } = makeFakeDeps({
    waitForFinish: async () => waitDeferred.promise,
    abortRun: async () => { throw new Error('API 503'); },
  });
  const controller = new AbortController();

  const toolPromise = runTool(TECH_TOOL, TECH_ARGS, deps, { signal: controller.signal });
  await new Promise((r) => setTimeout(r, 20));
  controller.abort();

  const res = await toolPromise;
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /could not be stopped and may still add charges/i);
  assert.match(res.content[0].text, /did not charge/i);
  assert.equal(calls.warnings.length, 1);
  assert.equal(calls.charged.length, 0);
});

test('disconnect after run already succeeded (during listItems) never aborts and never charges', async () => {
  const controller = new AbortController();
  const { deps, calls } = makeFakeDeps({
    listItems: async (datasetId) => {
      calls.listed.push(datasetId);
      controller.abort();
      return { items: [{ url: 'https://example.com', domain: 'example.com' }] };
    },
  });

  const res = await runTool(TECH_TOOL, TECH_ARGS, deps, { signal: controller.signal });
  assert.equal(res.isError, true);
  assert.deepEqual(calls.aborted, []);
  assert.equal(calls.charged.length, 0);
});

test('externally ABORTED run with partial items returns items and never charges', async () => {
  const { deps, calls } = makeFakeDeps({
    waitForFinish: async (runId) => ({ id: runId, status: 'ABORTED', defaultDatasetId: 'ds-1' }),
  });

  const res = await runTool(TECH_TOOL, TECH_ARGS, deps);
  assert.equal(res.isError, undefined);
  assert.match(res.content[0].text, /example\.com/);
  assert.match(res.content[0].text, /ABORTED.*did not charge/i);
  assert.equal(calls.aborted.length, 0);
  assert.equal(calls.charged.length, 0);
});

test('HTTP client disconnect mid-tool-call triggers abort and skips charge', async () => {
  const waitDeferred = makeDeferred<RunLike>();
  const abortedDeferred = makeDeferred<void>();
  const { deps, calls } = makeFakeDeps({
    waitForFinish: async (runId, options) => {
      calls.waited.push({ runId, options });
      return waitDeferred.promise;
    },
    abortRun: async (runId) => {
      calls.aborted.push(runId);
      abortedDeferred.resolve();
      return { id: runId, status: 'ABORTED', defaultDatasetId: 'ds-1' };
    },
  });

  await withServer(deps, async (_baseUrl, port) => {
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'detect_tech_stack', arguments: TECH_ARGS },
    });
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/mcp',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'content-length': Buffer.byteLength(payload),
      },
    });
    req.on('error', () => {});
    req.write(payload);
    req.end();

    // Wait until the inner run has started and waitForFinish is active.
    const startCheck = Date.now();
    while (calls.waited.length === 0 && Date.now() - startCheck < 2000) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(calls.started.length, 1);

    req.destroy();
    await Promise.race([
      abortedDeferred.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('abortRun not called after disconnect')), 2000)),
    ]);
    assert.deepEqual(calls.aborted, ['run-1']);
    assert.equal(calls.charged.length, 0);
  });
});

test('normal HTTP tool call passes X-Actor-Request-ID and does not abort on response close', async () => {
  const { deps, calls } = makeFakeDeps();
  await withServer(deps, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-actor-request-id': 'req-abc-123',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'detect_tech_stack', arguments: TECH_ARGS },
      }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    assert.equal(json.result.isError, undefined);
    assert.match(json.result.content[0].text, /example\.com/);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(calls.aborted, []);
    assert.deepEqual(calls.charged, [{ eventName: 'tool-call', idempotencyKey: 'tool-call-run-1', requestId: 'req-abc-123' }]);
  });
});

// --- Item 3: 240 s wait timeout ---

test('run still RUNNING after 240 s wait is aborted with exact cost explanation and no gateway fee', async () => {
  const { deps, calls } = makeFakeDeps({
    waitForFinish: async (runId, options) => {
      calls.waited.push({ runId, options });
      return { id: runId, status: 'RUNNING', defaultDatasetId: 'ds-1' };
    },
  });

  const res = await runTool(TECH_TOOL, TECH_ARGS, deps);
  assert.equal(calls.waited[0].options.waitSecs, WAIT_SECS);
  assert.equal(WAIT_SECS, 240);
  assert.deepEqual(calls.aborted, ['run-1']);
  assert.equal(calls.charged.length, 0);
  assert.equal(res.isError, undefined);
  const msg = res.content[0].text;
  assert.equal(JSON.parse(msg).partial, true);
  assert.equal(JSON.parse(msg).results.length, 1); // already paid for: never thrown away
  assert.match(msg, /stopped because it did not finish within 4 minutes/);
  assert.match(msg, /did not charge its \$0\.01/i);
  assert.match(msg, /\$0\.25/);
  assert.match(msg, /console\.apify\.com\/view\/runs\/run-1/);
});

test('run still RUNNING after 240 s wait when abort fails warns caller accurately', async () => {
  const { deps, calls } = makeFakeDeps({
    waitForFinish: async (runId) => ({ id: runId, status: 'RUNNING', defaultDatasetId: 'ds-1' }),
    abortRun: async () => { throw new Error('timeout abort failed'); },
  });

  const res = await runTool(TECH_TOOL, TECH_ARGS, deps);
  assert.equal(calls.charged.length, 0);
  assert.equal(calls.warnings.length, 1);
  const msg = res.content[0].text;
  assert.match(msg, /could not confirm it/i);
  assert.match(msg, /may still add charges/i);
  assert.match(msg, /did not charge its \$0\.01/i);
  assert.match(msg, /\$0\.25/);
});

// --- Item 4: Actor.charge result handling ---

test('charge limit reached after charging keeps results and notes limit without double charging', async () => {
  const { deps, calls } = makeFakeDeps({
    charge: async (options) => {
      calls.charged.push(options);
      return { eventChargeLimitReached: true, chargedCount: 1 };
    },
  });

  const res = await runTool(TECH_TOOL, TECH_ARGS, deps, { requestId: 'req-1' });
  assert.equal(res.isError, undefined);
  assert.match(res.content[0].text, /example\.com/);
  assert.match(res.content[0].text, /spending limit of the gateway is now reached/i);
  assert.equal(calls.charged.length, 1);
  assert.deepEqual(calls.charged[0], { eventName: 'tool-call', idempotencyKey: 'tool-call-run-1', requestId: 'req-1' });
});

test('charge limit already reached (chargedCount 0) keeps results and notes call was not charged', async () => {
  const { deps, calls } = makeFakeDeps({
    charge: async (options) => {
      calls.charged.push(options);
      return { eventChargeLimitReached: true, chargedCount: 0 };
    },
  });

  const res = await runTool(TECH_TOOL, TECH_ARGS, deps);
  assert.equal(res.isError, undefined);
  assert.match(res.content[0].text, /example\.com/);
  assert.match(res.content[0].text, /did not charge its \$0\.01 fee/i);
  assert.equal(calls.charged.length, 1);
});

test('non-PPE charge result (chargedCount 0, limit not reached) keeps results cleanly', async () => {
  const { deps, calls } = makeFakeDeps({
    charge: async (options) => {
      calls.charged.push(options);
      return { eventChargeLimitReached: false, chargedCount: 0 };
    },
  });

  const res = await runTool(TECH_TOOL, TECH_ARGS, deps);
  assert.equal(res.isError, undefined);
  assert.match(res.content[0].text, /example\.com/);
  assert.doesNotMatch(res.content[0].text, /notice/i);
  assert.equal(calls.charged.length, 1);
});

test('failed charge keeps results already paid for, logs warning, and never retries (no double charge)', async () => {
  const { deps, calls } = makeFakeDeps({
    charge: async (options) => {
      calls.charged.push(options);
      throw new Error('500 charge endpoint error');
    },
  });

  const res = await runTool(TECH_TOOL, TECH_ARGS, deps);
  assert.equal(res.isError, undefined);
  assert.match(res.content[0].text, /example\.com/);
  assert.match(res.content[0].text, /could not be confirmed/i);
  assert.equal(calls.charged.length, 1);
  assert.equal(calls.warnings.length, 1);
});

test('zero-item run is never charged', async () => {
  const { deps, calls } = makeFakeDeps({
    listItems: async () => ({ items: [] }),
  });

  const res = await runTool(TECH_TOOL, TECH_ARGS, deps);
  assert.equal(res.isError, undefined);
  assert.equal(calls.charged.length, 0);
});

test('distinct runs use distinct idempotency keys', async () => {
  let seq = 0;
  const { deps, calls } = makeFakeDeps({
    startRun: async () => ({ id: `run-${++seq}`, status: 'SUCCEEDED', defaultDatasetId: `ds-${seq}` }),
  });

  await runTool(TECH_TOOL, TECH_ARGS, deps);
  await runTool(TECH_TOOL, TECH_ARGS, deps);
  assert.equal(calls.charged.length, 2);
  assert.notEqual(calls.charged[0].idempotencyKey, calls.charged[1].idempotencyKey);
});

// --- Item 5: Accurate $0.25 inner cap + $0.01 fee = $0.26 total ---

test('cost constants and startRun cap distinguish inner run cap ($0.25) from gateway fee ($0.01)', async () => {
  assert.equal(MAX_INNER_RUN_CHARGE_USD, 0.25);
  assert.equal(TOOL_CALL_FEE_USD, 0.01);
  assert.equal(MAX_TOTAL_CALL_COST_USD, 0.26);

  const { deps, calls } = makeFakeDeps();
  await runTool(TECH_TOOL, TECH_ARGS, deps);
  assert.equal(calls.started[0].options.maxTotalChargeUsd, 0.25);
});

// --- Cases found in the cross review ---

const RUNNING = (id = 'run-1'): RunLike => ({ id, status: 'RUNNING', defaultDatasetId: 'ds-1' });

test('losing contact while waiting stops the run instead of leaving it spending', async () => {
  const { deps, calls } = makeFakeDeps({ waitForFinish: async () => { throw new Error('socket hang up'); } });
  const answer = JSON.parse((await runTool(TECH_TOOL, TECH_ARGS, deps)).content[0].text);
  assert.deepEqual(calls.aborted, ['run-1']);
  assert.equal(calls.charged.length, 0);
  assert.equal(answer.partial, true);
  assert.match(answer.notice, /lost contact/);
});

test('a run that finished in the meantime is not aborted and is a normal paid call', async () => {
  const { deps, calls } = makeFakeDeps({
    waitForFinish: async () => { throw new Error('socket hang up'); },
    getRun: async () => ({ ...RUNNING(), status: 'SUCCEEDED' }),
  });
  const answer = JSON.parse((await runTool(TECH_TOOL, TECH_ARGS, deps)).content[0].text);
  assert.deepEqual(calls.aborted, []);
  assert.equal(calls.charged.length, 1);
  assert.equal(answer.partial, undefined);
});

test('the deadline holds even when the API client never answers', async () => {
  const { deps, calls } = makeFakeDeps({ waitForFinish: () => new Promise(() => {}), waitMs: 20 });
  const answer = JSON.parse((await runTool(TECH_TOOL, TECH_ARGS, deps)).content[0].text);
  assert.deepEqual(calls.aborted, ['run-1']);
  assert.match(answer.notice, /4 minutes/);
});

test('if the state cannot be read the run is aborted anyway, and a failed abort is tried again', async () => {
  let tries = 0;
  const { deps, calls } = makeFakeDeps({
    waitForFinish: async () => RUNNING(),
    getRun: async () => { throw new Error('503'); },
    abortRun: async () => { if (++tries < 3) throw new Error('503'); return { ...RUNNING(), status: 'ABORTING' }; },
  });
  await runTool(TECH_TOOL, TECH_ARGS, deps);
  assert.equal(tries, 3);
  assert.equal(calls.warnings.length, 0);
});

test('a failed run with partial results hands them over without the gateway fee', async () => {
  const { deps, calls } = makeFakeDeps({ waitForFinish: async () => ({ ...RUNNING(), status: 'FAILED' }) });
  const answer = JSON.parse((await runTool(TECH_TOOL, TECH_ARGS, deps)).content[0].text);
  assert.equal(answer.runStatus, 'FAILED');
  assert.equal(answer.results.length, 1);
  assert.equal(calls.charged.length, 0);
});

test('a formatting error happens before the charge', async () => {
  const { deps, calls } = makeFakeDeps();
  await assert.rejects(runTool({ ...TECH_TOOL, pick: () => { throw new Error('bad item'); } }, TECH_ARGS, deps));
  assert.equal(calls.charged.length, 0);
});

test('unreadable results are not charged and point to the run', async () => {
  const { deps, calls } = makeFakeDeps({ listItems: async () => { throw new Error('502'); } });
  const res = await runTool(TECH_TOOL, TECH_ARGS, deps);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /saved in the run.*run-1/);
  assert.equal(calls.charged.length, 0);
});
