// The three checks: what the answer says when nothing is wrong, when something was not read, and when it does not fit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { INSTRUCTIONS, VERSION, cost, runTool, type GatewayDeps } from '../src/gateway.ts';
import { AUDIT_LIMIT, SHOP_LIMIT, DOMAIN_LIMIT, MAX_RESPONSE_CHARS, MAX_SUMMARY_CHARS, TOOLS, fit, type Item } from '../src/tools.ts';

const tool = (n: string) => TOOLS.find((t) => t.name === n)!;
function world(o: { items?: Item[]; summary?: unknown; message?: string; status?: string; total?: number } = {}) {
  const seen = { started: [] as Item[], charged: 0 };
  const run = { id: 'r1', status: o.status ?? 'SUCCEEDED', statusMessage: o.message, defaultDatasetId: 'd', defaultKeyValueStoreId: 'k' };
  const deps: GatewayDeps = {
    startRun: async (_a, input) => { seen.started.push(input); return run; }, waitForFinish: async () => run, getRun: async () => run, abortRun: async () => run,
    listItems: async (_d, { limit }) => ({ items: (o.items ?? []).slice(0, limit), total: o.total ?? o.items?.length ?? 0 }),
    getSummary: async () => { if (o.summary instanceof Error) throw o.summary; return o.summary ?? null; },
    charge: async () => { seen.charged++; return { eventChargeLimitReached: false, chargedCount: 1 }; }, logWarn: () => {}, retryMs: 0,
  };
  const call = async (n: string, args: unknown) => { const r = await runTool(tool(n), args, deps); const text = r.content[0].text; return { error: Boolean(r.isError), text, json: text.startsWith('{') ? JSON.parse(text) : null }; };
  return { seen, call };
}

test('a site without problems: the answer says how much was read, and the gateway fee is not taken', async () => {
  const w = world({ message: '2 page(s) read, 0 thing(s) to look at.', summary: { site: 'x.com', pagesCrawled: 2, maxPages: 2, toDo: [], coverage: { linksNotOpened: 14, pageLimitReached: true }, score: 100 } });
  const { json } = await w.call('audit_seo', { startUrl: 'https://x.com/', maxPages: 2 });
  assert.equal(json.message, '2 page(s) read, 0 thing(s) to look at.'); assert.deepEqual(json.summary.coverage, { linksNotOpened: 14, pageLimitReached: true }); assert.equal(json.summary.pagesCrawled, 2);
  assert.deepEqual(json.results, []); assert.equal(w.seen.charged, 0); assert.equal('score' in json.summary, false); // one dead page in a hundred still scores 100
});

test('the urgent rows come first even when the Actor wrote them last, and the cut is declared with the real total', async () => {
  const items = [...Array.from({ length: 400 }, (_, i) => ({ priority: 'low', id: 'S02', title: 'Long title', url: `https://x.com/${i}`, isNew: false })), { priority: 'high', id: 'S18', title: 'Broken link', url: 'https://x.com/a', isNew: false }, { priority: 'low', id: 'S13', title: 'New one', url: 'https://x.com/b', isNew: true }]; // an old serious fault comes before a new small one
  const { json } = await world({ items, summary: { toDo: [] } }).call('audit_seo', { startUrl: 'https://x.com/' });
  assert.deepEqual(json.results.slice(0, 2).map((r: Item) => r.title), ['Broken link', 'New one']); assert.equal(json.results.length, 60); assert.equal(json.items, 402); assert.match(json.truncated, /showing 60 of 402, most urgent first/);
  const more = await world({ items, summary: { toDo: [] }, total: 5000 }).call('audit_seo', { startUrl: 'https://x.com/', maxFindings: 300 }); assert.equal(more.json.results.length, 300); assert.match(more.json.truncated, /of 5000/);
});

const row = (url: string, verdict: string, more: Item = {}) => ({ url, verdict, finalUrl: url, finalStatus: 200, redirectCount: 0, chainSummary: '200', expectedUrl: null, matchesExpected: null, issues: [], chain: [{ url, latencyMs: 5 }], checkedAt: 'now', ...more });
test('redirects: problems first, fine rows short, and what nobody looked at is named only when there is some', async () => {
  const items = [row('https://x.com/ok', 'ok'), row('https://x.com/old', 'error', { finalUrl: 'https://x.com/', redirectCount: 1, chainSummary: '301 -> 200', expectedUrl: 'https://x.com/new', matchesExpected: false, issues: [{ code: 'wrong_target', severity: 'error', message: 'Ends elsewhere.' }] })];
  const quiet = { checked: 2, verdicts: { ok: 1, error: 1 }, expectedTargets: 1, expectedMismatches: 1, toDo: [{ what: 'x' }], notRead: { count: 0, examples: [] }, notChecked: { sitemapAddresses: 0, sitemapFiles: 0, overMaxUrls: 0 }, mapLinesLeftOut: [], invalidUrls: [] };
  const a = await world({ items, summary: quiet }).call('check_redirects', { redirectMap: ['/old,/new'], siteUrl: 'https://x.com' });
  assert.deepEqual(a.json.results, [{ url: 'https://x.com/old', verdict: 'error', finalStatus: 200, finalUrl: 'https://x.com/', chain: '301 -> 200', expectedUrl: 'https://x.com/new', matchesExpected: false, issues: ['error: Ends elsewhere.'] }, { url: 'https://x.com/ok', verdict: 'ok', finalStatus: 200 }]);
  assert.deepEqual(Object.keys(a.json.summary), ['checked', 'verdicts', 'expectedTargets', 'expectedMismatches', 'toDo']);
  const b = await world({ items, summary: { ...quiet, notRead: { count: 3, examples: [] }, notChecked: { sitemapAddresses: 7, sitemapFiles: 0, overMaxUrls: 0 }, mapLinesLeftOut: [{ line: 4, why: 'a pattern' }] } }).call('check_redirects', { urls: ['https://x.com/ok'] });
  assert.equal(b.json.summary.notRead.count, 3); assert.equal(b.json.summary.notChecked.sitemapAddresses, 7); assert.equal(b.json.summary.mapLinesLeftOut.length, 1);
});

test('redirects: with nothing to check, nothing starts', async () => {
  for (const args of [{}, { urls: [] }, { siteUrl: 'https://x.com' }]) { const w = world(); const r = await w.call('check_redirects', args); assert.equal(r.error, true); assert.match(r.text, /Nothing was started or charged/); assert.equal(w.seen.started.length, 0); }
});

test('redirects: the limit of the call is also the limit of the sitemap and of the cost', async () => {
  const w = world(); await w.call('check_redirects', { sitemapUrl: 'https://x.com/sitemap.xml', maxUrls: 900 }); await w.call('check_redirects', { urls: ['x.com'] });
  assert.deepEqual(w.seen.started.map((i) => [i.maxUrls, i.maxSitemapUrls, i.onlyProblems]), [[200, 200, false], [100, 100, false]]); assert.deepEqual(w.seen.started[1].urls, [{ url: 'https://x.com/' }]);
});

test('a chat does not share its history with the scheduled runs of the same Actor', async () => {
  const w = world(); await w.call('audit_seo', { startUrl: 'https://www.x.com/blog' }); await w.call('audit_domain_email', { domains: ['x.com'] });
  assert.deepEqual(w.seen.started.map((i) => i.stateKey), ['mcp-www-x-com', 'mcp']);
});

test('a summary that cannot be read is said, and does not lose the rows', async () => {
  for (const summary of [null, new Error('503')]) { const w = world({ items: [row('https://x.com/', 'ok')], summary }); const { json } = await w.call('check_redirects', { urls: ['https://x.com/'] }); assert.match(json.summaryNote, /could not be read/); assert.equal(json.results.length, 1); assert.equal(w.seen.charged, 1); }
});

const domain = (i: number, score: number | null): Item => ({
  domain: `client-${i}.example`, grade: score === null ? '?' : 'D', score, notRead: score === null ? ['spf'] : [], notChecked: [], dkimSelectorsFound: ['google', 'selector1'], expiresAt: '2027-08-13T04:00:00Z', tlsDaysToExpiry: 60,
  findings: [{ severity: 'high', area: 'spf', code: 'spf_too_many', message: 'SPF needs 14 DNS lookups, and mail servers stop at 10. Senders after include:spf.example.net are not read.', fix: 'Remove the includes you no longer use, or move a sender to a subdomain with its own SPF.' }, { severity: 'medium', area: 'dmarc', code: 'dmarc_none', message: 'DMARC policy is none: messages that fail are still delivered.', fix: 'After reading the reports for some weeks, move to quarantine.' }, { severity: 'low', area: 'dns', code: 'no_caa', message: 'No CAA', fix: 'x' }, { severity: 'info', area: 'bimi', code: 'bimi_missing', message: 'm', fix: 'f' }],
  email: { spf: { record: `v=spf1 ${Array.from({ length: 6 }, (_, k) => `include:spf${k}.example.net`).join(' ')} -all`, includes: [1, 2] }, dmarc: { record: 'v=DMARC1; p=none; rua=mailto:dmarc@example.com' } }, dns: { txt: ['x'.repeat(900)] },
});
test('domains: worst first, unread ones on top, fixes kept, and a full list fits or is cut out loud', async () => {
  const items = Array.from({ length: DOMAIN_LIMIT }, (_, i) => domain(i, i === 50 ? null : 90 - (i % 80)));
  const { json, text } = await world({ items, summary: { audited: DOMAIN_LIMIT, grades: { D: 99, '?': 1 }, failed: [], invalid: ['??'] } }).call('audit_domain_email', { domains: items.map((i) => i.domain) });
  assert.equal(json.results[0].domain, 'client-50.example'); assert.deepEqual(json.results[0].notRead, ['spf']); assert.ok(json.results[1].score <= json.results.at(-1).score);
  assert.deepEqual(json.results[1].findings.map((f: Item) => f.code), ['spf_too_many', 'dmarc_none']); assert.ok(json.results[1].findings[0].fix); assert.deepEqual(json.results[1].minor, ['no_caa']); assert.match(json.results[1].spf, /^v=spf1 /);
  assert.ok(text.length <= MAX_RESPONSE_CHARS); assert.ok(json.results.length >= 50, `${json.results.length} domains shown`); assert.match(json.truncated, new RegExp(`showing ${json.results.length} of ${DOMAIN_LIMIT}`)); assert.deepEqual(json.summary.invalid, ['??']); assert.equal('failed' in json.summary, false);
});

test('fit never drops anything in silence', () => {
  const small = { a: [1, 2, 3], b: 'x' }; assert.equal(fit(small), small);
  for (const n of [100, 400, 5000]) { const out = fit({ toDo: Array.from({ length: n }, (_, i) => ({ what: `thing ${i}`, examples: Array.from({ length: 5 }, () => 'https://www.example.com/a/rather/long/address/of/a/page') })) }); const l = out.toDo as unknown[]; assert.ok(JSON.stringify(out).length <= MAX_SUMMARY_CHARS); assert.equal(l.at(-1), `[${n - (l.length - 1)} more]`); }
  // One long pasted line is shortened, and the rest of the summary stays.
  const out = fit({ toDo: [{ what: 'a' }], badRedirectMapLines: ['x'.repeat(30_000)], notRead: { count: 3 } }); assert.deepEqual(out.notRead, { count: 3 }); assert.equal((out.toDo as unknown[]).length, 1); assert.match(JSON.stringify(out), /cut: 29600 more characters/);
});

test('a stopped run keeps its rows and says it is partial', async () => {
  const { json } = await world({ items: [row('https://x.com/', 'ok')], status: 'TIMED-OUT', summary: null }).call('check_redirects', { urls: ['https://x.com/', 'https://x.com/2'] });
  assert.equal(json.partial, true); assert.match(json.summaryNote, /not checked/); assert.equal(json.results.length, 1);
});

test('the instructions name every check and the words that mean "not looked at"', () => {
  for (const w of ['audit_seo', 'check_redirects', 'audit_domain_email', 'coverage', 'notChecked', 'notRead', 'notAudited', 'notAddresses', 'notRechecked', 'The "error" count under "verdicts" is different', 'failed', 'invalid', 'stoppedAtLimit', 'summaryNote', 'truncated', 'partial', '$0.26']) assert.ok(INSTRUCTIONS.includes(w), w);
  for (const t of TOOLS) assert.ok(t.description.length < 720, `${t.name}: ${t.description.length}`);
});

test('one address written wrong does not stop the others, and is named', async () => {
  const w = world({ items: [row('https://x.com/', 'ok')], summary: {} });
  const { json } = await w.call('check_redirects', { urls: ['x.com', ' https://x.com/a b', 'not a url', '/old', 'ftp://x.com/', 'http://[::1', 'mailto:me@x.com', 'localhost', 'HTTPS://X.com/Ä?q=1#top'] });
  assert.deepEqual(w.seen.started[0].urls, [{ url: 'https://x.com/' }, { url: 'https://x.com/%C3%84?q=1#top' }]);
  assert.deepEqual(json.notAddresses, [' https://x.com/a b', 'not a url', '/old', 'ftp://x.com/', 'http://[::1', 'mailto:me@x.com', 'localhost']);
  const site = world({ summary: {} }); await site.call('check_redirects', { urls: ['/old', '?id=3', 'x.com/b'], siteUrl: 'x.com' });
  assert.deepEqual(site.seen.started[0].urls, [{ url: 'https://x.com/old' }, { url: 'https://x.com/?id=3' }, { url: 'https://x.com/b' }]);
  const none = world(); const r = await none.call('check_redirects', { urls: ['/old', '/new'] }); assert.match(r.text, /need "siteUrl"\. Nothing was started/); assert.equal(none.seen.started.length, 0);
});

test('the messages speak of the arguments of the tool, not of the form of the Actor', async () => {
  const said = 'Checked 3 URL(s): 3 fine, 0 thing(s) to correct. Not checked: 7 address(es) of the sitemap. Raise "Max URLs from the sitemap" to check them.';
  const { json } = await world({ items: [row('https://x.com/', 'ok')], summary: {}, message: said }).call('check_redirects', { sitemapUrl: 'https://x.com/s.xml' }); assert.match(json.message, /Raise "maxUrls" \(200 at most: run the Actor itself for more\)/);
  const bad = await world({ status: 'FAILED', message: '1 line(s) hold only a path. Fill in "Site address" to check them.' }).call('check_redirects', { redirectMap: ['/a,/b'] }); assert.match(bad.text, /Fill in "siteUrl"/);
});

test('README, listing and registry entry agree with the code', () => {
  const at = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), readme = at('README.md');
  for (const t of TOOLS) { assert.ok(readme.includes(`\`${t.name}\``), t.name); assert.ok(readme.includes(`https://apify.com/${t.actor})`), t.actor); for (const k of Object.keys(t.shape)) assert.ok(readme.includes(`\`${k}\``), `${t.name}.${k}`); }
  assert.match(readme, /Eight tools appear/); assert.equal(TOOLS.length, 8); assert.ok(readme.includes(`\`domains\` (1-${DOMAIN_LIMIT})`));
  const v = JSON.parse(at('package.json')).version; assert.equal(v, VERSION); assert.equal(JSON.parse(at('server.json')).version, v); assert.ok(JSON.parse(at('server.json')).description.length <= 100); assert.match(at('CHANGELOG.md'), new RegExp(`^## ${v.replaceAll('.', '\\.')} `, 'm'));
});

test('the other tools name the sources that failed', async () => {
  const feeds = await world({ items: [], summary: { feeds: 3, failed: ['https://a.com/feed: HTTP 404', 'https://b.com/feed: timeout'], fetched: 20, afterFilters: 0, duplicatesRemoved: 0, delivered: 0 } }).call('read_news_feeds', { feeds: ['https://a.com/feed', 'https://b.com/feed', 'https://c.com/feed'], include: ['x'] });
  assert.equal(feeds.json.summary.failed.length, 2); assert.equal(feeds.json.summary.fetched, 20);
  const shops = await world({ items: [{ shop: 'https://a.com', title: 'T' }], summary: [{ shop: 'https://a.com', platform: 'shopify', products: 1, partial: true, firstRun: true }, { shop: 'https://b.com', platform: 'unknown', products: 0, error: 'HTTP 403' }] }).call('check_shop_prices', { shops: ['https://a.com', 'https://b.com'] });
  assert.deepEqual(shops.json.summary.shops, [{ shop: 'https://a.com', platform: 'shopify', products: 1, partial: true }, { shop: 'https://b.com', platform: 'unknown', products: 0, error: 'HTTP 403' }]);
  const jobs = await world({ items: [{ title: 'J' }], summary: { sources: [{ source: 'greenhouse:a', jobs: 1 }, { source: 'lever:b', jobs: 0, error: 'HTTP 404' }], fetched: 1 } }).call('search_company_jobs', { companies: ['greenhouse:a', 'lever:b'] }); assert.equal(jobs.json.summary.sources[1].error, 'HTTP 404');
  const keys: string[] = []; const pages = world({ items: [{ url: 'u' }] }); const run = { id: 'r', status: 'SUCCEEDED', defaultDatasetId: 'd', defaultKeyValueStoreId: 'k' };
  const r = await runTool(tool('crawl_to_markdown'), { startUrls: ['https://a.com'] }, { startRun: async () => run, waitForFinish: async () => run, getRun: async () => run, abortRun: async () => run, listItems: async () => ({ items: [{ url: 'u', markdown: 'm' }] }), charge: async () => ({ eventChargeLimitReached: false, chargedCount: 1 }), getSummary: async (_s, k) => { keys.push(k); return { pages: 10, failed: 2, empty: 0, blockedByRobots: 0, truncated: true }; } });
  assert.deepEqual(keys, ['RUN_REPORT']); assert.deepEqual(JSON.parse(r.content[0].text).summary, { pages: 10, failed: 2, stoppedAtLimit: true }); assert.ok(pages);
});

test('a failed call says what was wrong with the input, in words of the tool', async () => {
  const r = await world({ status: 'FAILED', message: 'No valid URL to check. Add URLs in "urls", lines in "redirectMap" or a "sitemapUrl" (see the SUMMARY record for details).', summary: { error: 'No valid URL to check.', invalid: [], sitemapNotes: ['https://x.com/sitemap.xml answered HTTP 404.'] } }).call('check_redirects', { sitemapUrl: 'https://x.com/sitemap.xml', urls: ['not a url'] });
  assert.equal(r.error, true); assert.match(r.text, /answered HTTP 404/); assert.match(r.text, /"notAddresses":\["not a url"\]/); assert.match(r.text, /see "summary" for details/);
  const d = await world({ status: 'FAILED', message: 'No domain could be audited (2 failed). See the SUMMARY record for the errors.', summary: { failed: [{ domain: 'a.com', error: 'ESERVFAIL' }], audited: 0 } }).call('audit_domain_email', { domains: ['a.com', 'b.com'] }); assert.match(d.text, /ESERVFAIL/); assert.match(d.text, /See "summary" for the errors/);
});

test('a failed call without a summary gives the reason and nothing else', async () => {
  const r = await world({ status: 'FAILED', message: 'The website cannot be audited.', summary: null }).call('audit_seo', { startUrl: 'https://x.com/' }); assert.match(r.text, /Reason: The website cannot be audited\. Details: https:\S+$/);
});

test('whatever is left out is counted, and the answer never grows past its limit', async () => {
  const many = Array.from({ length: 200 }, (_, i) => `not a url ${i} ${'x'.repeat(1200)}`); const a = await world({ items: [row('https://x.com/', 'ok')], summary: {} }).call('check_redirects', { urls: ['x.com', ...many.slice(1)] });
  const l = a.json.notAddresses; assert.equal(l.at(-1), `[${199 - (l.length - 1)} more]`); assert.ok(a.text.length <= MAX_RESPONSE_CHARS);
  const list = Array.from({ length: 120 }, (_, i) => `d${i}.com`).join('\n'); const w = world(); const d = await w.call('audit_domain_email', { domains: [list] }); assert.match(d.text, /These are 120 domains, and a call takes 100\. Split the list\. Nothing was started/); assert.equal(w.seen.started.length, 0);
  const ok = world({ summary: {} }); await ok.call('audit_domain_email', { domains: ['a.com, b.com', 'a.com'] }); assert.deepEqual(ok.seen.started[0].domains, ['a.com', 'b.com']);
});

test('a robots.txt that did not answer is not a page open to Google', async () => {
  const { json } = await world({ items: [row('https://x.com/', 'ok', { blockedByRobots: null }), row('https://y.com/', 'ok', { blockedByRobots: false }), row('https://z.com/', 'error', { finalStatus: 404, blockedByRobots: null })], summary: {} }).call('check_redirects', { urls: ['x.com', 'y.com', 'z.com'] });
  assert.deepEqual(json.results.map((r: Item) => r.robotsTxt), [undefined, 'not read', undefined]);
});

test('a site address that is not one is named as such', async () => {
  const r = await world().call('check_redirects', { urls: ['/old'], siteUrl: 'my shop' }); assert.match(r.text, /^"siteUrl" is not a web address/);
});

test('the cost is counted from what was read, with the prices of the run', () => {
  const prices = { pricingInfo: { pricingPerEvent: { actorChargeEvents: { 'page-audited': { eventPriceUsd: 0.003 }, 'url-checked': { eventPriceUsd: 0.001 }, 'domain-audited': { eventPriceUsd: 0.0015 }, 'product-checked': { eventPriceUsd: 0.0006 } } } } }; const run = { id: 'r', status: 'SUCCEEDED', defaultDatasetId: 'd', ...prices };
  const say = (n: string, s: unknown, rows: Item[] = [], args: unknown = {}, fee: boolean | 'unsure' = true) => cost(tool(n), run, s, rows, args, fee).cost;
  assert.equal(say('audit_seo', { pagesCrawled: 11 }), 'about $0.043: 11 page(s) audited at $0.003, and $0.01 for the call'); assert.equal(say('audit_seo', { pagesCrawled: 30 }, [], {}, false), 'about $0.09: 30 page(s) audited at $0.003, and no fee for the call');
  assert.equal(say('audit_seo', { pagesCrawled: 100 }), 'about $0.26: 100 page(s) audited at $0.003, capped at $0.25, and $0.01 for the call');
  assert.equal(say('audit_seo', { pagesCrawled: 10 }, [], {}, 'unsure'), 'about $0.04: 10 page(s) audited at $0.003, and perhaps $0.01 for the call');
  const s = { checked: 10, verdicts: { ok: 5, redirect_ok: 1, warning: 1, error: 3 }, notRead: { count: 2 } }; assert.match(String(say('check_redirects', s)), /^about \$0\.018: 8 address/); assert.match(String(say('check_redirects', s, [], { onlyProblems: true })), /^about \$0\.012: 2 address/);
  assert.match(String(say('audit_domain_email', {}, [{ score: 0 }, { score: null }, { score: 80 }])), /^about \$0\.013: 2 domain/); assert.match(String(say('check_shop_prices', [{ products: 3 }, { products: 0, error: 'x' }])), /^about \$0\.0118: 3 product/);
  assert.equal(say('audit_seo', null), undefined); assert.equal(cost(tool('audit_seo'), { ...run, pricingInfo: undefined }, { pagesCrawled: 3 }, [], {}, true).cost, undefined); // not known is not said
  for (const t of TOOLS) assert.ok(t.billed.event, t.name);
});

test('the fee is said as it went: taken, not taken, not confirmed', async () => {
  const prices = { pricingInfo: { pricingPerEvent: { actorChargeEvents: { 'page-audited': { eventPriceUsd: 0.003 } } } } }, run = { id: 'r', status: 'SUCCEEDED', defaultDatasetId: 'd', defaultKeyValueStoreId: 'k', ...prices };
  const go = async (charge: GatewayDeps['charge'], items: Item[] = [{ id: 'S01', priority: 'high', url: 'https://a.com/', title: 'Missing title' }]) => JSON.parse((await runTool(tool('audit_seo'), { startUrl: 'https://a.com' }, { startRun: async () => run, waitForFinish: async () => run, getRun: async () => run, abortRun: async () => run, listItems: async () => ({ items }), getSummary: async () => ({ pagesCrawled: 2 }), charge })).content[0].text);
  const yes = async () => ({ eventChargeLimitReached: false, chargedCount: 1 });
  assert.match((await go(yes)).cost, /and \$0\.01 for the call$/);
  assert.match((await go(async () => ({ eventChargeLimitReached: false, chargedCount: 0 }))).cost, /no fee for the call$/);
  const lost = await go(async () => { throw new Error('network'); }); assert.match(lost.cost, /perhaps \$0\.01 for the call$/); assert.match(lost.notice, /could not be confirmed/);
  assert.match((await go(yes, [])).cost, /no fee for the call$/);
  const huge = await go(yes, [{ id: 'S01', priority: 'high', url: 'x', list: 'y', title: 'z', detail: Array.from({ length: 9000 }, (_, i) => `long detail ${i}`) }]); assert.equal(huge.results.length, 0); assert.match(huge.cost, /no fee for the call$/);
});

test('no call is large enough to meet its own spending limit', async () => {
  const w = world({ summary: {} }); await w.call('audit_seo', { startUrl: 'https://a.com', maxPages: AUDIT_LIMIT }); assert.equal(w.seen.started[0].maxPages, AUDIT_LIMIT); assert.ok(AUDIT_LIMIT * 0.003 < 0.25); assert.equal(w.seen.started[0].readBlockedPages, false);
  await w.call('check_shop_prices', { shops: ['https://a.com', 'https://b.com', 'https://c.com'], maxProductsPerShop: 250 }); assert.equal(w.seen.started[1].maxProductsPerShop, 133); assert.ok(SHOP_LIMIT * 0.0006 < 0.25);
});

test('one domain written in several ways is one domain', async () => {
  const w = world({ summary: {} }); await w.call('audit_domain_email', { domains: Array.from({ length: 60 }, (_, i) => `d${i}.com www.D${i}.com https://www.d${i}.com/x me@d${i}.com`) }); assert.equal((w.seen.started[0].domains as string[]).length, 60); assert.equal((w.seen.started[0].domains as string[])[0], 'd0.com');
});
