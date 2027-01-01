// Core request handling and tool execution logic for the Web Data Tools MCP gateway.
// Split from src/index.ts so every path can be tested offline with fakes.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { TOOLS, about, fit, formatResult, type Item, type ToolDef } from './tools.ts';

export const VERSION = '0.2.1';
export const MAX_INNER_RUN_CHARGE_USD = 0.25; // spending cap passed to the inner actor run only; excludes the gateway fee
export const TOOL_CALL_FEE_USD = 0.01; // gateway pay-per-event fee for tool-call
export const MAX_TOTAL_CALL_COST_USD = MAX_INNER_RUN_CHARGE_USD + TOOL_CALL_FEE_USD;
export const WAIT_SECS = 240;
export const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

// Matches @apify/consts ACTOR_JOB_TERMINAL_STATUSES.
const TERMINAL_STATUSES = new Set(['SUCCEEDED', 'FAILED', 'TIMED-OUT', 'ABORTED']);

// Read by the client before it picks a tool.
export const INSTRUCTIONS = `Website checks and web data. Every tool runs an Actor in the user's own Apify account and costs money: at most $${MAX_TOTAL_CALL_COST_USD.toFixed(2)} per call, $0.10 for a site audit of 30 pages. Say so before many calls or large ones.
- audit_seo: what is broken on one site. check_redirects: do old addresses lead to the right pages, for example after a migration. audit_domain_email: SPF, DKIM, DMARC, expiry and certificate for a list of domains.
- Start from "message" and "summary"; "results" holds the single rows. An empty "results" means that nothing was found in what was read: "summary" says how much that was, and which sources failed.
- "cost" is what the call cost, when the whole run could be counted.
- Some parts of an answer name what nobody looked at: "coverage", "failed", "invalid", "invalidUrls", "partial", "stoppedAtLimit", "truncated", "mapLinesLeftOut", "badRedirectMapLines", "sitemapNotes", "summaryNote", "notAddresses", "notRead", "notChecked", "notAudited", "notRechecked", and "error" on a source, a shop or a website. Report it as not checked, never as fine. The "error" count under "verdicts" is different: those are faults that were found.
- "sinceLastRun", in audit_seo and audit_domain_email, compares with the previous call of the same tool on the same site or domain. Scheduled runs of those two Actors keep a history of their own.`;

export const INFO = `Cardine Labs Website Checks ${VERSION}. MCP endpoint: POST /mcp (Streamable HTTP). Tools: ${TOOLS.map((t) => t.name).join(', ')}.`;

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };
const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) });

export interface RunLike {
  id: string;
  status: string;
  statusMessage?: string;
  defaultDatasetId: string;
  defaultKeyValueStoreId?: string;
  pricingInfo?: unknown;
}

export interface ChargeResultLike {
  eventChargeLimitReached: boolean;
  chargedCount: number;
}

export interface GatewayDeps {
  startRun: (actor: string, input: Record<string, unknown>, options: { maxTotalChargeUsd: number }) => Promise<RunLike>;
  waitForFinish: (runId: string, options: { waitSecs: number }) => Promise<RunLike>;
  getRun: (runId: string) => Promise<RunLike | undefined>;
  abortRun: (runId: string) => Promise<RunLike>;
  listItems: (datasetId: string, options: { limit: number; clean: true }) => Promise<{ items: unknown[]; total?: number }>;
  getSummary?: (storeId: string, key: string) => Promise<unknown>;
  charge: (options: { eventName: string; idempotencyKey: string; requestId?: string }) => Promise<ChargeResultLike>;
  logWarn?: (message: string) => void;
  waitMs?: number; // hard deadline, shortened in tests
  retryMs?: number;
}

export interface RunCallContext {
  signal?: AbortSignal;
  requestId?: string;
}

export class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Request body exceeds ${maxBytes} bytes limit.`);
    this.name = 'PayloadTooLargeError';
  }
}

export async function readJson(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  const rawLength = req.headers['content-length'];
  const headerVal = Array.isArray(rawLength) ? rawLength[0] : rawLength;
  if (headerVal !== undefined && headerVal !== '') {
    const declaredLength = Number(headerVal);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
  }

  const chunks: Buffer[] = [];
  let received = 0;
  // Leaving the default iterator early destroys the socket before the 413 can be sent.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    received += buf.byteLength;
    if (received > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
    chunks.push(buf);
  }
  if (received === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function sendJsonRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  closeConnection = false,
): void {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (closeConnection) headers.connection = 'close';
  res.writeHead(status, headers).end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
}

function rejectPayloadTooLarge(req: IncomingMessage, res: ServerResponse, message: string): void {
  req.pause();
  sendJsonRpcError(res, 413, -32000, message, true);
  res.once('finish', () => {
    setImmediate(() => {
      if (!req.complete && !req.destroyed) req.destroy();
    });
  });
}

const usd = (n: number) => `$${n.toFixed(2)}`;
const NO_FEE = `The gateway did not charge its ${usd(TOOL_CALL_FEE_USD)} fee.`;
const INNER_COST = `Work the inner Actor already did is still billed to your Apify account (capped at ${usd(MAX_INNER_RUN_CHARGE_USD)} for the run).`;

/** What the call cost, from the price list the run carries. Counted by us: Apify's own counter is still at zero in the seconds after a run. */
export function cost(tool: ToolDef, run: RunLike, summary: unknown, rows: Item[], args: unknown, fee: boolean | 'unsure'): Item {
  const list = run.pricingInfo as { pricingPerEvent?: { actorChargeEvents?: Record<string, { eventPriceUsd?: number } | undefined> } } | undefined;
  const price = list?.pricingPerEvent?.actorChargeEvents?.[tool.billed.event]?.eventPriceUsd, n = tool.billed.count(summary, rows, args);
  if (typeof price !== 'number' || typeof n !== 'number' || !Number.isFinite(n)) return {};
  const inner = Math.min(n * price, MAX_INNER_RUN_CHARGE_USD), money = (x: number) => `$${Number(x.toFixed(4))}`;
  return { cost: `about ${money(inner + (fee ? TOOL_CALL_FEE_USD : 0))}: ${n} ${tool.billed.what} at ${money(price)}${n * price > MAX_INNER_RUN_CHARGE_USD ? `, capped at ${usd(MAX_INNER_RUN_CHARGE_USD)}` : ''}, ${fee === 'unsure' ? `and perhaps ${usd(TOOL_CALL_FEE_USD)} for the call` : fee ? `and ${usd(TOOL_CALL_FEE_USD)} for the call` : 'and no fee for the call'}` };
}

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

// Stops a run we no longer wait for. The state we know may be old, so it is read again first:
// a finished run is returned as it is and never aborted. If the state cannot be read we still
// try to abort, because an unattended run keeps spending the caller's money.
async function stopRun(run: RunLike, deps: GatewayDeps): Promise<{ run: RunLike; confirmed: boolean }> {
  let problem = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep((deps.retryMs ?? 1000) * attempt);
    try {
      run = (await deps.getRun(run.id)) ?? run;
      if (TERMINAL_STATUSES.has(run.status)) return { run, confirmed: true };
    } catch (e) { problem = (e as Error).message; }
    try {
      return { run: await deps.abortRun(run.id), confirmed: true };
    } catch (e) { problem = (e as Error).message; }
  }
  deps.logWarn?.(`Could not stop run ${run.id}: ${problem}`);
  return { run, confirmed: false };
}

export async function runTool(
  tool: ToolDef,
  args: unknown,
  deps: GatewayDeps,
  ctx: RunCallContext = {},
): Promise<ToolResult> {
  const signal = ctx.signal ?? new AbortController().signal;
  if (signal.aborted) return text(`${tool.actor} was cancelled before starting. ${NO_FEE}`, true);

  const wrong = tool.check?.(args);
  if (wrong) return text(`${wrong} Nothing was started or charged.`, true);

  // A disconnect does not interrupt the start: the run id is needed to stop the run.
  let run = await deps.startRun(tool.actor, tool.buildInput(args), { maxTotalChargeUsd: MAX_INNER_RUN_CHARGE_USD });
  const runUrl = `https://console.apify.com/view/runs/${run.id}`;
  let stoppedBecause = '';
  let confirmed = true;

  if (!TERMINAL_STATUSES.has(run.status)) {
    let wake!: () => void;
    const cancelled = new Promise<void>((resolve) => { wake = () => resolve(); });
    signal.addEventListener('abort', wake, { once: true });
    if (signal.aborted) wake();
    // The API client checks its time limit only between requests, so a stuck request could exceed it.
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => { timer = setTimeout(resolve, deps.waitMs ?? (WAIT_SECS + 5) * 1000); });
    const waiting = signal.aborted ? new Promise<never>(() => {}) : deps.waitForFinish(run.id, { waitSecs: WAIT_SECS });
    waiting.catch(() => {}); // may still fail after we stopped listening
    try {
      run = (await Promise.race([waiting, cancelled, deadline])) ?? run;
    } catch (e) {
      deps.logWarn?.(`Lost contact with run ${run.id}: ${(e as Error).message}`);
      stoppedBecause = 'the gateway lost contact with the run';
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', wake);
    }
    if (!TERMINAL_STATUSES.has(run.status)) {
      stoppedBecause ||= `it did not finish within ${WAIT_SECS / 60} minutes`;
      ({ run, confirmed } = await stopRun(run, deps));
      if (TERMINAL_STATUSES.has(run.status) && run.status !== 'ABORTED') stoppedBecause = ''; // it had finished in the meantime
    } else stoppedBecause = '';
  }

  const cancelledAnswer = () => text(`${tool.actor} was cancelled. ${confirmed ? '' : 'The run could not be stopped and may still add charges. '}${NO_FEE} ${INNER_COST} ${runUrl}`, true);
  if (signal.aborted) return cancelledAnswer();

  let stopNote = '';
  if (stoppedBecause && confirmed) {
    stopNote = `The run was stopped because ${stoppedBecause}. ${NO_FEE} ${INNER_COST} Ask for fewer pages or sites, or run the Actor directly for larger jobs.`;
  } else if (stoppedBecause) {
    stopNote = `The gateway tried to stop the run because ${stoppedBecause}, but could not confirm it. The run may still add charges, up to ${usd(MAX_INNER_RUN_CHARGE_USD)}: check it at ${runUrl}. ${NO_FEE}`;
  }

  let items: Item[];
  let total: number;
  try {
    const page = await deps.listItems(run.defaultDatasetId, { limit: tool.maxItems(args), clean: true });
    items = page.items as Item[]; total = Math.max(page.total ?? 0, items.length);
  } catch (e) {
    return text(`The results of ${tool.actor} could not be read: ${(e as Error).message}. ${stopNote || `${NO_FEE} They are saved in the run.`} Details: ${runUrl}`, true);
  }
  // The summary helps to read the rows, but the rows are worth having without it.
  let summary: unknown = null;
  let summaryNote: Item = {};
  if (tool.summary && deps.getSummary && run.defaultKeyValueStoreId) {
    try { summary = await deps.getSummary(run.defaultKeyValueStoreId, tool.summaryKey ?? 'SUMMARY'); }
    catch (e) { deps.logWarn?.(`Summary of run ${run.id} not read: ${(e as Error).message}`); }
    if (!summary) summaryNote = { summaryNote: 'The summary of this run could not be read: what was not checked is not listed here. Open the run.' };
  }
  const told = { ...about(tool, run.statusMessage, summary, args), ...summaryNote };
  if (signal.aborted) return cancelledAnswer();

  if (run.status !== 'SUCCEEDED') {
    if (items.length === 0) {
      const { message, summaryNote: lost, ...rest } = told as Item; // nothing was read: the reason says it all
      if (lost && /"summary"/.test(String(message))) rest.summaryNote = lost; // the reason points to a summary that is not here
      return text(`The ${tool.actor} run ended with status ${run.status} and returned no results.${message ? ` Reason: ${message}` : ''}${stopNote ? ` ${stopNote}` : ''} Details: ${runUrl}${Object.keys(rest).length ? `\n${JSON.stringify(fit(rest, 8_000))}` : ''}`, true);
    }
    // The caller already paid the inner Actor for these items: hand them over, without the gateway fee.
    return text(formatResult(tool, items, runUrl, { partial: true, runStatus: run.status, notice: stopNote || `The run did not succeed: results may be partial. ${NO_FEE}`, ...told }, args, total));
  }

  // Formatted before charging: a formatting error must never cost money.
  const say = (fee: boolean | 'unsure', note = '') => formatResult(tool, items, runUrl, { ...(note ? { notice: note } : {}), ...told, ...cost(tool, run, summary, items, args, fee) }, args, total);
  const answer = say(true);
  if ((JSON.parse(answer) as { results: unknown[] }).results.length === 0) return text(say(false)); // nothing to show, nothing to pay
  let notice = '';
  let paid: boolean | 'unsure' = true;
  try {
    // One attempt only: the SDK updates its own counters before the request, so a retry could charge twice.
    const bill = await deps.charge({ eventName: 'tool-call', idempotencyKey: `tool-call-${run.id}`, ...(ctx.requestId ? { requestId: ctx.requestId } : {}) });
    paid = bill.chargedCount > 0;
    if (bill.eventChargeLimitReached) notice = bill.chargedCount ? 'The spending limit of the gateway is now reached.' : `The spending limit of the gateway is reached. ${NO_FEE}`;
  } catch (e) {
    deps.logWarn?.(`Charge not confirmed for run ${run.id}: ${(e as Error).message}`);
    notice = `The ${usd(TOOL_CALL_FEE_USD)} gateway fee could not be confirmed and will not be tried again.`; paid = 'unsure';
  }
  return text(notice || paid !== true ? say(paid, notice) : answer);
}

export function buildServer(deps: GatewayDeps, ctx: RunCallContext = {}): McpServer {
  const server = new McpServer({ name: 'cardine-labs-web-tools', version: VERSION }, { instructions: INSTRUCTIONS });
  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      { title: tool.title, description: tool.description, inputSchema: tool.shape, annotations: { title: tool.title, readOnlyHint: true, destructiveHint: false, openWorldHint: true } },
      async (args: unknown, extra) => {
        const signal = ctx.signal && extra.signal
          ? AbortSignal.any([ctx.signal, extra.signal])
          : (ctx.signal ?? extra.signal);
        try { return await runTool(tool, args, deps, { signal, requestId: ctx.requestId }); }
        catch (e) { return text(`Error running ${tool.actor}: ${(e as Error).message}`, true); }
      },
    );
  }
  return server;
}

export function createRequestHandler(deps: GatewayDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.headers['x-apify-container-server-readiness-probe']) { res.end('ok'); return; }
    const path = (req.url ?? '/').split('?')[0].replace(/(.)\/+$/, '$1'); // "/mcp/" works too
    if (path !== '/mcp') { res.writeHead(path === '/' ? 200 : 404, { 'content-type': 'text/plain' }).end(INFO); return; }
    if (req.method !== 'POST') {
      sendJsonRpcError(res, 405, -32000, 'Method not allowed: use POST.');
      return;
    }
    try {
      const body = await readJson(req, MAX_BODY_BYTES);
      if (res.destroyed) return; // the client left while sending
      const rawRequestId = req.headers['x-actor-request-id'];
      const requestId = typeof rawRequestId === 'string' && rawRequestId.trim() ? rawRequestId.trim() : undefined;
      const disconnectController = new AbortController();
      const server = buildServer(deps, { signal: disconnectController.signal, requestId });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        maxRequestBodySize: MAX_BODY_BYTES,
      });
      res.on('close', () => {
        if (!res.writableEnded) {
          disconnectController.abort(new Error('Client disconnected'));
        }
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (res.headersSent) return;
      if (e instanceof PayloadTooLargeError) {
        rejectPayloadTooLarge(req, res, e.message);
        return;
      }
      sendJsonRpcError(res, 400, -32700, (e as Error).message);
    }
  };
}
