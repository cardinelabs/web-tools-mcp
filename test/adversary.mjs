import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(__dirname, '..');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * Local fake Apify v2 API server supporting:
 * - GET /v2/actor-runs/:runId (gateway run metadata + child run status polling with waitForFinish)
 * - GET /v2/acts/:actorId (gateway actor metadata for multi-tenant standby init)
 * - POST /v2/acts/:actorId/runs (child actor run start, optional delay)
 * - POST /v2/actor-runs/:runId/abort (child run abort)
 * - PUT /v2/actor-runs/:runId (status message updates)
 * - GET /v2/datasets/:datasetId/items & GET /v2/actor-runs/:runId/dataset/items
 * - POST /v2/actor-runs/:runId/charge (Pay-per-event charging + error/transient injection)
 */
class FakeApifyServer {
  constructor() {
    this.gatewayRunId = 'gateway-run-1';
    this.gatewayActorId = 'cardine-labs~web-tools-mcp';
    this.maxTotalChargeUsd = 100;
    this.chargedEventCounts = {};
    this.runSeq = 0;
    this.runs = new Map();
    this.datasets = new Map();
    this.charges = [];
    this.abortedRunIds = [];
    this.startedRuns = [];
    this.nextStartBehavior = null;
    this.nextChargeBehavior = null;
    this.chargeAttemptSeq = 0;
    this.waiters = new Set();
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  async start() {
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const addr = this.server.address();
    this.port = typeof addr === 'object' && addr ? addr.port : 0;
    this.baseUrl = `http://127.0.0.1:${this.port}`;
  }

  async stop() {
    for (const w of this.waiters) w.wake();
    this.waiters.clear();
    this.server.closeAllConnections?.();
    await new Promise((resolve) => this.server.close(() => resolve()));
  }

  resetRunTracking() {
    this.charges = [];
    this.abortedRunIds = [];
    this.startedRuns = [];
    this.nextStartBehavior = null;
    this.nextChargeBehavior = null;
    this.chargeAttemptSeq = 0;
  }

  notifyRunChange(runId) {
    for (const w of this.waiters) {
      if (w.runId === runId) w.wake();
    }
  }

  async waitForCondition(predicate, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await delay(20);
    }
    return predicate();
  }

  json(res, status, body, extraHeaders = {}) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(payload),
      ...extraHeaders,
    });
    res.end(payload);
  }

  async handleRequest(req, res) {
    const url = new URL(req.url ?? '/', this.baseUrl);
    const pathname = url.pathname;
    const rawBody = await readRawBody(req);
    const bodyText = rawBody.toString('utf8');
    let parsedBody;
    try {
      parsedBody = bodyText ? JSON.parse(bodyText) : undefined;
    } catch {
      parsedBody = bodyText;
    }

    // 1. Actor metadata (gateway + child actors for getStreamedLog)
    const actorMetaMatch = pathname.match(/^\/v2\/(?:actors|acts)\/([^/]+)$/);
    if (req.method === 'GET' && actorMetaMatch) {
      const actorId = decodeURIComponent(actorMetaMatch[1]);
      return this.json(res, 200, {
        data: {
          id: actorId,
          name: actorId.split('~').pop(),
          pricingInfos: [
            {
              startedAt: '2025-01-01T00:00:00.000Z',
              pricingModel: 'PAY_PER_EVENT',
              pricingPerEvent: {
                actorChargeEvents: {
                  'tool-call': { eventTitle: 'Tool call', eventPriceUsd: 0.01 },
                },
              },
            },
          ],
        },
      });
    }

    // 2. Gateway run metadata
    if (req.method === 'GET' && pathname === `/v2/actor-runs/${this.gatewayRunId}`) {
      return this.json(res, 200, {
        data: {
          id: this.gatewayRunId,
          actId: this.gatewayActorId,
          status: 'RUNNING',
          options: { maxTotalChargeUsd: this.maxTotalChargeUsd },
          pricingInfo: {
            pricingModel: 'PAY_PER_EVENT',
            pricingPerEvent: {
              actorChargeEvents: {
                'tool-call': { eventTitle: 'Tool call', eventPriceUsd: 0.01 },
              },
            },
          },
          chargedEventCounts: this.chargedEventCounts,
        },
      });
    }

    // 3. Charge endpoint
    if (req.method === 'POST' && pathname === `/v2/actor-runs/${this.gatewayRunId}/charge`) {
      this.chargeAttemptSeq += 1;
      const idempotencyKey = req.headers['idempotency-key'] ?? null;
      const entry = {
        attempt: this.chargeAttemptSeq,
        idempotencyKey,
        body: parsedBody,
        at: Date.now(),
      };
      this.charges.push(entry);

      if (typeof this.nextChargeBehavior === 'function') {
        const result = this.nextChargeBehavior(entry, this.charges.length);
        if (result) {
          return this.json(res, result.status, result.body);
        }
      }
      return this.json(res, 200, {});
    }

    // 4. Start child actor run: POST /v2/actors/:actorId/runs (or /v2/acts/:actorId/runs)
    const startMatch = pathname.match(/^\/v2\/(?:actors|acts)\/([^/]+)\/runs$/);
    if (req.method === 'POST' && startMatch) {
      const actorId = decodeURIComponent(startMatch[1]).replace('~', '/');
      this.runSeq += 1;
      const runId = `child-run-${this.runSeq}`;
      const datasetId = `dataset-${this.runSeq}`;
      const behavior = typeof this.nextStartBehavior === 'function'
        ? this.nextStartBehavior({ actorId, input: parsedBody, query: url.searchParams, runId, datasetId })
        : {};

      const run = {
        id: behavior.id ?? runId,
        actId: actorId,
        status: behavior.initialStatus ?? 'RUNNING',
        statusMessage: behavior.statusMessage,
        defaultDatasetId: datasetId,
        defaultKeyValueStoreId: `kvs-${this.runSeq}`,
        createdAt: new Date().toISOString(),
        startedAt: new Date().toISOString(),
        pollCount: 0,
        maxTotalChargeUsdParam: url.searchParams.get('maxTotalChargeUsd'),
      };
      this.runs.set(run.id, run);
      this.datasets.set(datasetId, behavior.items ?? []);
      this.startedRuns.push({
        id: run.id,
        actorId,
        input: parsedBody,
        maxTotalChargeUsdParam: run.maxTotalChargeUsdParam,
      });

      if (behavior.onStart) behavior.onStart(run);

      if (behavior.finishAfterMs != null && !['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT'].includes(run.status)) {
        setTimeout(() => {
          if (run.status === 'RUNNING' || run.status === 'READY') {
            run.status = behavior.finalStatus ?? 'SUCCEEDED';
            if (behavior.finalStatusMessage) run.statusMessage = behavior.finalStatusMessage;
            this.notifyRunChange(run.id);
          }
        }, behavior.finishAfterMs).unref();
      }

      if (behavior.startDelayMs) {
        await delay(behavior.startDelayMs);
      }

      return this.json(res, 201, { data: this.serializeRun(run) });
    }

    // 5. Get child run status: GET /v2/actor-runs/:runId
    const getRunMatch = pathname.match(/^\/v2\/actor-runs\/([^/]+)$/);
    if (req.method === 'GET' && getRunMatch) {
      const runId = decodeURIComponent(getRunMatch[1]);
      const run = this.runs.get(runId);
      if (!run) {
        return this.json(res, 404, { error: { type: 'record-not-found', message: `Run ${runId} not found` } });
      }
      run.pollCount += 1;
      const waitSecs = Number(url.searchParams.get('waitForFinish') ?? 0);
      if (waitSecs > 0 && (run.status === 'RUNNING' || run.status === 'READY')) {
        const waitMs = Math.min(waitSecs * 1000, 250);
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            this.waiters.delete(waiter);
            resolve();
          }, waitMs);
          timer.unref();
          const waiter = {
            runId,
            wake: () => {
              clearTimeout(timer);
              this.waiters.delete(waiter);
              resolve();
            },
          };
          this.waiters.add(waiter);
        });
      }
      return this.json(res, 200, { data: this.serializeRun(run) });
    }

    // 6. Abort child run: POST /v2/actor-runs/:runId/abort
    const abortRunMatch = pathname.match(/^\/v2\/actor-runs\/([^/]+)\/abort$/);
    if (req.method === 'POST' && abortRunMatch) {
      const runId = decodeURIComponent(abortRunMatch[1]);
      const run = this.runs.get(runId);
      if (!run) {
        return this.json(res, 404, { error: { type: 'record-not-found', message: `Run ${runId} not found` } });
      }
      run.status = 'ABORTED';
      if (!this.abortedRunIds.includes(runId)) this.abortedRunIds.push(runId);
      this.notifyRunChange(runId);
      return this.json(res, 200, { data: this.serializeRun(run) });
    }

    // 7. Update run (statusMessage etc.): PUT /v2/actor-runs/:runId
    if (req.method === 'PUT' && getRunMatch) {
      const runId = decodeURIComponent(getRunMatch[1]);
      const run = this.runs.get(runId);
      if (!run) return this.json(res, 404, { error: { type: 'record-not-found' } });
      return this.json(res, 200, { data: this.serializeRun(run) });
    }

    // 8. Dataset items: GET /v2/datasets/:datasetId/items or /v2/actor-runs/:runId/dataset/items
    const dsMatch = pathname.match(/^\/v2\/datasets\/([^/]+)\/items$/);
    const runDsMatch = pathname.match(/^\/v2\/actor-runs\/([^/]+)\/dataset\/items$/);
    if (req.method === 'GET' && (dsMatch || runDsMatch)) {
      let datasetId;
      if (dsMatch) {
        datasetId = decodeURIComponent(dsMatch[1]);
      } else {
        const run = this.runs.get(decodeURIComponent(runDsMatch[1]));
        datasetId = run?.defaultDatasetId;
      }
      const items = (datasetId && this.datasets.get(datasetId)) || [];
      const limit = Number(url.searchParams.get('limit') ?? items.length);
      const sliced = Number.isFinite(limit) && limit >= 0 ? items.slice(0, limit) : items;
      return this.json(res, 200, sliced, {
        'x-apify-pagination-total': String(items.length),
        'x-apify-pagination-offset': '0',
        'x-apify-pagination-limit': String(limit || 999999),
        'x-apify-pagination-desc': 'false',
      });
    }

    // 9. Run logs (used by Actor.call default streamedLog)
    const logMatch = pathname.match(/^\/v2\/logs\/([^/]+)$/);
    if (req.method === 'GET' && logMatch) {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('');
      return;
    }

    return this.json(res, 404, { error: { type: 'record-not-found', message: `Unhandled fake API route ${req.method} ${pathname}` } });
  }

  serializeRun(run) {
    return {
      id: run.id,
      actId: run.actId,
      status: run.status,
      statusMessage: run.statusMessage,
      defaultDatasetId: run.defaultDatasetId,
      defaultKeyValueStoreId: run.defaultKeyValueStoreId,
      createdAt: run.createdAt,
      startedAt: run.startedAt,
    };
  }
}

async function startGateway(fakeApi, overrides = {}) {
  const mcpPort = await getFreePort();
  const env = {
    ...process.env,
    APIFY_META_ORIGIN: 'STANDBY',
    APIFY_IS_AT_HOME: '1',
    APIFY_API_BASE_URL: fakeApi.baseUrl,
    APIFY_API_PUBLIC_BASE_URL: fakeApi.baseUrl,
    APIFY_TOKEN: 'adversary-test-token',
    ACTOR_ID: fakeApi.gatewayActorId,
    ACTOR_RUN_ID: fakeApi.gatewayRunId,
    ACTOR_WEB_SERVER_PORT: String(mcpPort),
    APIFY_CONTAINER_PORT: String(mcpPort),
    APIFY_PURGE_ON_START: '0',
    ...overrides,
  };
  delete env.ACTOR_EVENTS_WEBSOCKET_URL;
  delete env.APIFY_ACTOR_EVENTS_WS_URL;

  const logs = [];
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: PROJECT_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => logs.push(d.toString('utf8')));
  child.stderr.on('data', (d) => logs.push(d.toString('utf8')));

  // Wait until readiness probe succeeds
  const deadline = Date.now() + 15_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early with code ${child.exitCode}. Logs:\n${logs.join('')}`);
    }
    try {
      const res = await httpRequest(mcpPort, {
        method: 'GET',
        path: '/',
        headers: { 'x-apify-container-server-readiness-probe': '1' },
      });
      if (res.statusCode === 200) {
        ready = true;
        break;
      }
    } catch {
      // Not listening yet
    }
    await delay(50);
  }
  if (!ready) {
    child.kill();
    throw new Error(`Server failed to become ready on port ${mcpPort}. Logs:\n${logs.join('')}`);
  }

  return {
    port: mcpPort,
    child,
    logs,
    async stop() {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        let timer;
        const exitWait = await Promise.race([
          new Promise((resolve) => child.once('exit', () => resolve(true))),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(false), 2000);
            timer.unref();
          }),
        ]).finally(() => clearTimeout(timer));
        if (!exitWait && child.exitCode === null) {
          child.kill('SIGKILL');
        }
      }
    },
  };
}

function httpRequest(port, { method = 'POST', path: reqPath = '/mcp', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        agent: false,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function parseMcpResponse(res) {
  const ct = String(res.headers['content-type'] ?? '');
  if (ct.includes('text/event-stream')) {
    const messages = [];
    for (const line of res.body.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        const data = line.slice(5).trim();
        if (data) messages.push(JSON.parse(data));
      }
    }
    return messages[messages.length - 1];
  }
  return res.body ? JSON.parse(res.body) : undefined;
}

let rpcSeq = 1;
function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
      timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

async function callMcp(port, method, params, { timeoutMs = 10_000 } = {}) {
  const id = rpcSeq++;
  const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
  const res = await withTimeout(
    httpRequest(port, {
      method: 'POST',
      path: '/mcp',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer adversary-test-token',
        'x-actor-request-id': `req-${id}`,
        'content-length': String(Buffer.byteLength(payload)),
      },
      body: payload,
    }),
    timeoutMs,
    `MCP ${method} timed out after ${timeoutMs}ms`,
  );
  return { statusCode: res.statusCode, raw: res.body, json: parseMcpResponse(res) };
}

function startAbortableToolCall(port, toolName, args) {
  const id = rpcSeq++;
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: toolName, arguments: args },
  });
  let reqRef;
  const responsePromise = new Promise((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/mcp',
        agent: false,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: 'Bearer adversary-test-token',
          'x-actor-request-id': `req-${id}`,
          'content-length': String(Buffer.byteLength(payload)),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', (err) => resolve({ error: err.message }));
      },
    );
    reqRef = req;
    req.on('error', (err) => resolve({ error: err.message }));
    req.write(payload);
    req.end();
  });
  return {
    destroy() {
      reqRef?.destroy();
    },
    responsePromise,
  };
}

async function runCase(name, fn, results) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    const dt = Date.now() - t0;
    const msg = `PASS ${name} (${dt}ms)${detail ? ` - ${detail}` : ''}`;
    console.log(msg);
    results.push({ name, pass: true, dt, detail });
  } catch (err) {
    const dt = Date.now() - t0;
    const rawReason = err instanceof Error ? err.message : String(err);
    const reason = rawReason.replace(/\s+/g, ' ').trim();
    const msg = `FAIL ${name} (${dt}ms) - ${reason}`;
    console.log(msg);
    results.push({ name, pass: false, dt, reason });
  }
}

async function main() {
  const suiteStart = Date.now();
  const results = [];
  const fakeApi = new FakeApifyServer();
  await fakeApi.start();
  let gw = null;

  try {
    gw = await startGateway(fakeApi);

    await runCase('readiness_and_tools_list', async () => {
      const probe = await httpRequest(gw.port, {
        method: 'GET',
        path: '/',
        headers: { 'x-apify-container-server-readiness-probe': '1' },
      });
      assert.equal(probe.statusCode, 200, `expected 200 readiness, got ${probe.statusCode}`);
      const list = await callMcp(gw.port, 'tools/list', {});
      assert.equal(list.statusCode, 200, `expected 200 tools/list, got ${list.statusCode}`);
      const names = (list.json?.result?.tools ?? []).map((t) => t.name);
      assert.equal(names.length, 6, `expected 6 tools, got ${names.length}`);
      return `6 tools listed`;
    }, results);

    await runCase('body_over_1mb_with_content_length', async () => {
      fakeApi.resetRunTracking();
      const pad = 'x'.repeat(1_500_000);
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id: rpcSeq++,
        method: 'tools/list',
        params: { pad },
      });
      const res = await httpRequest(gw.port, {
        method: 'POST',
        path: '/mcp',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'content-length': String(Buffer.byteLength(payload)),
        },
        body: payload,
      });
      assert.equal(res.statusCode, 413, `expected HTTP 413 for >1MB Content-Length body, got ${res.statusCode}`);
      assert.equal(fakeApi.startedRuns.length, 0, 'no actor run should start');
      return `HTTP 413 returned`;
    }, results);

    await runCase('body_over_1mb_without_content_length', async () => {
      fakeApi.resetRunTracking();
      const res = await new Promise((resolve) => {
        let settled = false;
        const finish = (val) => {
          if (!settled) {
            settled = true;
            resolve(val);
          }
        };
        const req = http.request(
          {
            host: '127.0.0.1',
            port: gw.port,
            method: 'POST',
            path: '/mcp',
            agent: false,
            headers: {
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
              'transfer-encoding': 'chunked',
            },
          },
          (r) => {
            const chunks = [];
            r.on('data', (c) => chunks.push(c));
            r.on('end', () => finish({ statusCode: r.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
          },
        );
        req.on('error', (err) => {
          // Wait briefly in case response already arrived before socket reset
          setTimeout(() => finish({ error: err.message }), 50);
        });
        // Stream 1.5 MB across chunks without Content-Length
        const prefix = `{"jsonrpc":"2.0","id":${rpcSeq++},"method":"tools/list","params":{"pad":"`;
        req.write(prefix);
        const chunk = 'a'.repeat(65_536);
        let written = Buffer.byteLength(prefix);
        const writeNext = () => {
          if (settled || req.destroyed) return;
          if (written < 1_500_000) {
            req.write(chunk);
            written += chunk.length;
            setImmediate(writeNext);
          } else {
            req.end('"}}');
          }
        };
        setImmediate(writeNext);
      });
      assert.equal(res.statusCode, 413, `expected HTTP 413 for chunked >1MB body, got ${res.statusCode ?? res.error}`);
      assert.equal(fakeApi.startedRuns.length, 0, 'no actor run should start');
      return `HTTP 413 returned on chunked stream`;
    }, results);

    await runCase('malformed_json', async () => {
      fakeApi.resetRunTracking();
      const bad = '{not valid json';
      const res = await httpRequest(gw.port, {
        method: 'POST',
        path: '/mcp',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'content-length': String(Buffer.byteLength(bad)),
        },
        body: bad,
      });
      assert.equal(res.statusCode, 400, `expected HTTP 400 for malformed JSON, got ${res.statusCode}`);
      assert.equal(fakeApi.startedRuns.length, 0, 'no actor run should start');
      return `HTTP 400 returned`;
    }, results);

    await runCase('disconnect_during_run_start', async () => {
      fakeApi.resetRunTracking();
      let startSeen = false;
      let startedId = null;
      fakeApi.nextStartBehavior = () => ({
        startDelayMs: 350,
        finishAfterMs: 1500,
        items: [{ url: 'https://disc-start.example', domain: 'disc-start.example', technologies: [{ tech: 'Test' }] }],
        onStart(run) {
          startSeen = true;
          startedId = run.id;
        },
      });
      const call = startAbortableToolCall(gw.port, 'detect_tech_stack', { urls: ['https://disc-start.example'] });
      const sawStart = await fakeApi.waitForCondition(() => startSeen, 1500);
      assert.ok(sawStart, 'fake Apify API never received run start');
      await delay(50);
      call.destroy();

      const aborted = await fakeApi.waitForCondition(() => fakeApi.abortedRunIds.includes(startedId), 1500);
      assert.ok(aborted, `started run ${startedId} was NOT aborted after client disconnected during start`);
      await delay(100);
      assert.equal(fakeApi.charges.length, 0, `expected 0 charges on disconnected call, got ${fakeApi.charges.length}`);
      return `run ${startedId} aborted, 0 charges`;
    }, results);

    await runCase('disconnect_during_run_wait', async () => {
      fakeApi.resetRunTracking();
      let startedId = null;
      fakeApi.nextStartBehavior = () => ({
        finishAfterMs: 2500,
        items: [{ url: 'https://disc-wait.example', domain: 'disc-wait.example', technologies: [{ tech: 'Test' }] }],
        onStart(run) {
          startedId = run.id;
        },
      });
      const call = startAbortableToolCall(gw.port, 'detect_tech_stack', { urls: ['https://disc-wait.example'] });
      const polling = await fakeApi.waitForCondition(() => {
        const run = startedId ? fakeApi.runs.get(startedId) : null;
        return Boolean(run && run.pollCount >= 1);
      }, 1500);
      assert.ok(polling, 'server never began polling run status');
      await delay(50);
      call.destroy();

      const aborted = await fakeApi.waitForCondition(() => fakeApi.abortedRunIds.includes(startedId), 1500);
      assert.ok(aborted, `running run ${startedId} was NOT aborted after client disconnected during wait`);
      await delay(100);
      assert.equal(fakeApi.charges.length, 0, `expected 0 charges on disconnected call, got ${fakeApi.charges.length}`);
      return `run ${startedId} aborted, 0 charges`;
    }, results);

    await runCase('run_succeeds_zero_items', async () => {
      fakeApi.resetRunTracking();
      fakeApi.nextStartBehavior = () => ({
        finishAfterMs: 50,
        finalStatus: 'SUCCEEDED',
        items: [],
      });
      const res = await callMcp(gw.port, 'tools/call', {
        name: 'detect_tech_stack',
        arguments: { urls: ['https://empty.example'] },
      });
      assert.equal(res.statusCode, 200, `expected 200, got ${res.statusCode}`);
      assert.ok(!res.json?.error, `unexpected JSON-RPC error: ${JSON.stringify(res.json?.error)}`);
      assert.ok(!res.json?.result?.isError, `unexpected tool isError on zero-item SUCCEEDED run`);
      assert.equal(Number(fakeApi.startedRuns[0]?.maxTotalChargeUsdParam), 0.25, 'expected maxTotalChargeUsd=0.25');
      assert.equal(fakeApi.charges.length, 0, `expected 0 charges for zero-item run, got ${fakeApi.charges.length}`);
      return `0 charges, maxTotalChargeUsd=0.25`;
    }, results);

    await runCase('failed_run_partial_items', async () => {
      fakeApi.resetRunTracking();
      fakeApi.nextStartBehavior = () => ({
        finishAfterMs: 50,
        finalStatus: 'FAILED',
        finalStatusMessage: 'Target timeout',
        items: [
          { url: 'https://partial1.example', title: 'Partial 1', markdown: '# P1' },
          { url: 'https://partial2.example', title: 'Partial 2', markdown: '# P2' },
        ],
      });
      const res = await callMcp(gw.port, 'tools/call', {
        name: 'crawl_to_markdown',
        arguments: { startUrls: ['https://partial1.example'] },
      });
      assert.equal(res.statusCode, 200, `expected 200, got ${res.statusCode}`);
      const txt = res.json?.result?.content?.map((c) => c.text).join('\n') ?? '';
      assert.ok(txt.includes('partial1.example'), 'partial item missing from tool output');
      assert.ok(/FAILED|partial/i.test(txt), 'output should mention FAILED or partial status');
      assert.equal(JSON.parse(txt).partial, true);
      assert.equal(fakeApi.charges.length, 0, `partial results are free, got ${fakeApi.charges.length} charges`);
      return `partial items returned with FAILED note, 0 charges`;
    }, results);

    await runCase('charge_limit_reached', async () => {
      const limitApi = new FakeApifyServer();
      limitApi.maxTotalChargeUsd = 0.01;
      limitApi.chargedEventCounts = { 'tool-call': 2 }; // Already exceeded limit -> Actor.charge returns chargedCount: 0, eventChargeLimitReached: true
      await limitApi.start();
      let limitGw = null;
      try {
        limitGw = await startGateway(limitApi);
        limitApi.nextStartBehavior = () => ({
          finishAfterMs: 50,
          finalStatus: 'SUCCEEDED',
          items: [{ url: 'https://unpaid.example', domain: 'unpaid.example', technologies: [{ tech: 'Secret' }] }],
        });
        const res = await callMcp(limitGw.port, 'tools/call', {
          name: 'detect_tech_stack',
          arguments: { urls: ['https://unpaid.example'] },
        });
        assert.equal(limitApi.startedRuns.length, 1, 'expected child actor run to start');
        const isErr = Boolean(res.json?.error || res.json?.result?.isError);
        const txt = res.json?.result?.content?.map((c) => c.text).join('\n') ?? '';
        // Policy: the caller already paid the inner Actor, so the results are never withheld.
        assert.ok(!isErr && JSON.parse(txt).results.length === 1, 'results must be kept');
        assert.match(JSON.parse(txt).notice, /limit/);
        assert.equal(limitApi.charges.length, 0);
        return `results kept with a notice, 0 charges`;
      } finally {
        if (limitGw) await limitGw.stop();
        await limitApi.stop();
      }
    }, results);

    await runCase('charge_api_error', async () => {
      fakeApi.resetRunTracking();
      fakeApi.nextStartBehavior = () => ({
        finishAfterMs: 50,
        finalStatus: 'SUCCEEDED',
        items: [{ url: 'https://errcharge.example', domain: 'errcharge.example', technologies: [{ tech: 'Secret' }] }],
      });
      fakeApi.nextChargeBehavior = () => ({
        status: 402,
        body: { error: { type: 'insufficient-funds', message: 'Spending limit exceeded' } },
      });
      const res = await callMcp(gw.port, 'tools/call', {
        name: 'detect_tech_stack',
        arguments: { urls: ['https://errcharge.example'] },
      });
      assert.ok(fakeApi.charges.length >= 1, 'expected /charge to be attempted');
      const isErr = Boolean(res.json?.error || res.json?.result?.isError);
      assert.ok(!isErr, 'results already paid for must be kept');
      const txt = res.json?.result?.content?.map((c) => c.text).join('\n') ?? '';
      assert.equal(JSON.parse(txt).results.length, 1);
      assert.match(JSON.parse(txt).notice, /could not be confirmed/);
      // Verify server survived
      const alive = await callMcp(gw.port, 'tools/list', {});
      assert.equal(alive.statusCode, 200, 'server must remain healthy after charge error');
      return `results kept, fee reported as not confirmed`;
    }, results);

    await runCase('parallel_clients_one_disconnects', async () => {
      fakeApi.resetRunTracking();
      let runA = null;
      let runB = null;
      fakeApi.nextStartBehavior = ({ input }) => {
        const firstUrl = input?.urls?.[0]?.url ?? '';
        if (firstUrl.includes('slow-a')) {
          return {
            finishAfterMs: 3000,
            items: [{ url: 'https://slow-a.example', domain: 'slow-a.example', technologies: [{ tech: 'A' }] }],
            onStart(run) { runA = run.id; },
          };
        }
        return {
          finishAfterMs: 350,
          finalStatus: 'SUCCEEDED',
          items: [{ url: 'https://fast-b.example', domain: 'fast-b.example', technologies: [{ tech: 'Nginx' }] }],
          onStart(run) { runB = run.id; },
        };
      };

      const callA = startAbortableToolCall(gw.port, 'detect_tech_stack', { urls: ['https://slow-a.example'] });
      const callBPromise = callMcp(gw.port, 'tools/call', {
        name: 'detect_tech_stack',
        arguments: { urls: ['https://fast-b.example'] },
      });

      const bothStarted = await fakeApi.waitForCondition(() => Boolean(runA && runB), 1500);
      assert.ok(bothStarted, 'both parallel runs did not start in time');
      await delay(50);
      callA.destroy();

      const [resB, abortedA] = await Promise.all([
        callBPromise,
        fakeApi.waitForCondition(() => fakeApi.abortedRunIds.includes(runA), 1500),
      ]);
      assert.ok(abortedA, `disconnected client A's run ${runA} was not aborted`);
      assert.ok(!fakeApi.abortedRunIds.includes(runB), `surviving client B's run ${runB} must not be aborted`);
      assert.equal(resB.statusCode, 200, `client B expected 200, got ${resB.statusCode}`);
      assert.ok(!resB.json?.result?.isError, `client B failed: ${JSON.stringify(resB.json?.result)}`);
      const txtB = resB.json?.result?.content?.map((c) => c.text).join('\n') ?? '';
      assert.ok(txtB.includes('fast-b.example') && txtB.includes('Nginx'), 'client B missing expected output');
      await delay(100);
      assert.equal(fakeApi.charges.length, 1, `expected 1 charge (client B only), got ${fakeApi.charges.length}`);
      return `client A aborted, client B succeeded with 1 charge`;
    }, results);

    await runCase('double_charge_guard', async () => {
      fakeApi.resetRunTracking();
      fakeApi.nextStartBehavior = () => ({
        finishAfterMs: 50,
        finalStatus: 'SUCCEEDED',
        items: Array.from({ length: 5 }, (_, i) => ({
          url: `https://multi-${i}.example`,
          title: `Page ${i}`,
          markdown: `# Page ${i}`,
        })),
      });
      // Inject one transient 503 on first /charge attempt to verify idempotency-key reuse and no second Actor.charge
      let first = true;
      fakeApi.nextChargeBehavior = () => {
        if (first) {
          first = false;
          return { status: 503, body: { error: { type: 'unavailable', message: 'Retry me' } } };
        }
        return null;
      };
      const res = await callMcp(gw.port, 'tools/call', {
        name: 'crawl_to_markdown',
        arguments: { startUrls: ['https://multi-0.example'], maxPages: 5 },
      });
      assert.equal(res.statusCode, 200, `expected 200, got ${res.statusCode}`);
      assert.ok(!res.json?.result?.isError, `unexpected tool error: ${JSON.stringify(res.json?.result)}`);
      assert.ok(fakeApi.charges.length >= 1, 'expected charge call');
      for (const c of fakeApi.charges) {
        assert.equal(c.body?.count, 1, `expected count=1 per tool call, got ${c.body?.count}`);
        assert.equal(c.body?.eventName, 'tool-call', `expected eventName=tool-call, got ${c.body?.eventName}`);
      }
      const uniqueKeys = new Set(fakeApi.charges.map((c) => c.idempotencyKey));
      assert.equal(uniqueKeys.size, 1, `expected 1 unique idempotency-key (single charge), got ${uniqueKeys.size}`);
      return `5 items -> 1 logical charge (idempotencyKey reused across retry)`;
    }, results);
  } finally {
    if (gw) await gw.stop();
    await fakeApi.stop();
  }

  const passed = results.filter((r) => r.pass).length;
  const failed = results.length - passed;
  const totalMs = Date.now() - suiteStart;
  console.log(`Summary: ${passed}/${results.length} passed, ${failed} failed in ${totalMs}ms`);
  process.exitCode = failed > 0 ? 1 : 0;
}

main().catch((err) => {
  console.error('Harness fatal error:', err);
  process.exit(1);
});
