// Tool catalog: each tool runs one Cardine Labs actor with a small, capped input
// and returns a compact result that fits in an AI client's context.
import { z } from 'zod';

export type Item = Record<string, unknown>;

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  actor: string; // username/actor-name on the Apify Store
  shape: z.ZodRawShape;
  buildInput: (args: any) => Record<string, unknown>;
  maxItems: (args: any) => number;
  pick: (item: Item) => Item; // fields returned to the client
  order?: (a: Item, b: Item) => number; // most urgent first: a long answer is cut at the end
  show?: (args: any) => number; // rows in the answer, when fewer than maxItems
  summary?: (summary: any) => Item; // parts of the Actor's SUMMARY record the answer starts with
  summaryKey?: string; // where the Actor writes it, when not under SUMMARY
  billed: { event: string; what: string; count: (summary: any, rows: Item[], args: any) => number | undefined }; // what the Actor charges for
  check?: (args: any) => string | undefined; // what is wrong with the arguments, said before a paid run starts
  unused?: (args: any) => string[]; // arguments left out of the run: one bad address must not stop the others, nor vanish
  words?: [string, string][]; // the Actor's messages name the fields of its form; the caller only knows the arguments of the tool
}

export const URL_LIMIT = 10;
const urls = (list: string[]) => list.slice(0, URL_LIMIT).map((url) => ({ url }));
const keep = (item: Item, keys: string[]): Item =>
  Object.fromEntries(keys.filter((k) => item[k] !== undefined && item[k] !== null && item[k] !== '').map((k) => [k, item[k]]));
const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const PRIORITY = ['high', 'medium', 'low'], VERDICT = ['error', 'warning', 'redirect_ok', 'ok'];
const rank = (order: string[], v: unknown): number => (order.indexOf(String(v)) + 1 || order.length + 1);
/** The address to check, or null when it is not one. "/path" belongs to the site, "example.com" gets https://. */
export function address(raw: string, site?: string): string | null {
  const s = raw.trim(), full = (x: string) => (/^[a-z][a-z0-9+.-]*:\/\//i.test(x) ? x : `https://${x}`);
  try {
    if (/^[/?]/.test(s)) return site?.trim() ? new URL(s, full(site.trim())).href : null;
    const u = new URL(full(s));
    return /^https?:$/.test(u.protocol) && !u.username && !/\s/.test(s) && (u.hostname.includes('.') || u.hostname.includes(':')) ? u.href : null;
  } catch { return null; }
}
export const DOMAIN_LIMIT = 100;
/** At $0.003 a page, more than 83 pages reach the spending limit of a call, and Apify may stop the run before it writes its summary. */
export const AUDIT_LIMIT = 80;
/** The same for shops: 400 variants at $0.0006, shared between the stores of one call. */
export const SHOP_LIMIT = 400;
const bare = (d: string): string => d.toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^[^/]*@/, '').replace(/[/?#:].*$/, '').replace(/^www\./, '').replace(/\.$/, '');
/** One string can hold a whole pasted list. The Actor audits "example.com" and "www.example.com" once, so they count once. */
const names = (domains: string[]): string[] => { const met = new Set<string>(); return domains.flatMap((d) => d.split(/[\s,;]+/)).filter((d) => { const k = bare(d) || d; return d && !met.has(k) && met.add(k); }); };
/** Only the parts that are not empty: they say what went wrong. */
const some = (s: any, keys: string[]): Item => Object.fromEntries(keys.filter((k) => (Array.isArray(s?.[k]) ? s[k].length : s?.[k])).map((k) => [k, s[k]]));
export const cap = (n: number | undefined, def: number, max: number) => Math.max(1, Math.min(n ?? def, max));

const urlList = (what: string) => z.array(z.string().url()).min(1).max(URL_LIMIT).describe(`${what} (1-${URL_LIMIT} URLs, including https://)`);

export const TOOLS: ToolDef[] = [
  {
    name: 'audit_seo',
    title: 'Technical SEO audit',
    description: 'Crawl one website, its sitemap included, and return what to repair, grouped by cause and most urgent first: broken internal links, chains of redirects, robots.txt or noindex on pages the sitemap lists, missing or duplicate titles and meta descriptions, canonical, hreflang, structured data that cannot be read, pages no link leads to, H1 and image alt text. Called again on the same site, it also says what is new and what is resolved since the previous call. "coverage" lists what could not be read, pages closed by robots.txt among them.',
    actor: 'cardine-labs/seo-site-auditor',
    billed: { event: 'page-audited', what: 'page(s) audited', count: (s) => s?.pagesCrawled },
    shape: {
      startUrl: z.string().url().describe('Home page or section to audit, including https://'),
      maxPages: z.number().int().min(1).max(AUDIT_LIMIT).optional().describe(`Pages to crawl, 1-${AUDIT_LIMIT} (default 30)`),
      readBlockedPages: z.boolean().optional().describe('Also read the pages that robots.txt closes. Only for a site the user looks after: ask when it is not clear (default false)'),
      maxFindings: z.number().int().min(1).max(300).optional().describe('Single findings, one per page, to list after the grouped ones, 1-300 (default 60)'),
    },
    // A state key of its own: a question in a chat must not use up the news of a scheduled audit of the same site.
    buildInput: (a) => ({ startUrls: [{ url: a.startUrl }], maxPages: cap(a.maxPages, 30, AUDIT_LIMIT), readBlockedPages: a.readBlockedPages ?? false, stateKey: `mcp-${new URL(a.startUrl).host.replace(/[^a-z0-9]/gi, '-')}` }),
    maxItems: () => 2000,
    show: (a) => cap(a.maxFindings, 60, 300),
    order: (x, y) => rank(PRIORITY, x.priority) - rank(PRIORITY, y.priority) || Number(y.isNew === true) - Number(x.isNew === true),
    words: [['turn on "Read blocked pages"', 'set "readBlockedPages" to true']],
    pick: (i) => keep(i, ['priority', 'id', 'title', 'url', 'detail', 'leadsTo', 'hops', 'isNew']),
    summary: (s) => keep(s, ['site', 'pagesCrawled', 'maxPages', 'issues', 'sinceLastRun', 'toDoTotal', 'toDo', 'coverage']),
  },
  {
    name: 'check_redirects',
    title: 'Check redirects and URL status',
    description: 'Check that addresses answer and that old addresses lead to the right new page, for example after a site migration or a redesign. Follows every redirect and returns what to repair, grouped by cause: dead pages, loops, chains, wrong destination, temporary redirects, final pages with noindex or closed by robots.txt. Give "urls", a "redirectMap" or a "sitemapUrl".',
    actor: 'cardine-labs/url-status-redirect-checker',
    // What nobody could read is not charged; with onlyProblems, fine addresses are not either.
    billed: { event: 'url-checked', what: 'address(es) checked', count: (s, _r, a) => s?.verdicts && (a.onlyProblems ? s.verdicts.warning + s.verdicts.error : s.checked) - (s.notRead?.count ?? 0) },
    shape: {
      urls: z.array(z.string().min(1)).max(200).optional().describe('Addresses to check (up to 200)'),
      redirectMap: z.array(z.string().min(1)).max(250).optional().describe('Expected redirects, one line each: "old URL -> new URL". Lines of a CSV exported by Shopify, BigCommerce or the WordPress plugins Redirection, Rank Math and Yoast are read as they are: keep the header line'),
      siteUrl: z.string().optional().describe('Site address, needed when the lines hold only paths such as /old,/new. Write it as visitors see it, with www. if the site uses it'),
      sitemapUrl: z.string().url().optional().describe('XML sitemap whose addresses are checked too'),
      maxUrls: z.number().int().min(1).max(200).optional().describe('Addresses to check, 1-200 (default 100). Each costs $0.001, plus $0.01 for the call'),
      onlyProblems: z.boolean().optional().describe('Return only addresses with a problem; the others are counted and not charged (default false)'),
    },
    check: (a) => {
      if (a.siteUrl?.trim() && !address(a.siteUrl)) return '"siteUrl" is not a web address. Write it like https://www.example.com.';
      if (a.redirectMap?.length || a.sitemapUrl || (a.urls ?? []).some((u: string) => address(u, a.siteUrl))) return undefined;
      if (!a.urls?.length) return 'Nothing to check: give "urls", a "redirectMap" or a "sitemapUrl".';
      return `None of the "urls" is a web address${a.urls.some((u: string) => /^[/?]/.test(u.trim())) ? '. Paths such as "/old" need "siteUrl"' : ''}.`;
    },
    unused: (a) => (a.urls ?? []).filter((u: string) => !address(u, a.siteUrl)),
    words: [['"Max URLs from the sitemap"', '"maxUrls" (200 at most: run the Actor itself for more)'], ['"Max URLs per run"', '"maxUrls" (200 at most: run the Actor itself for more)'], ['See SUMMARY.sitemapNotes', 'See "summary"'], ['"Site address"', '"siteUrl"'], ['All of them are in the SUMMARY record', 'The first ones are in "summary"']],
    buildInput: (a) => {
      const max = cap(a.maxUrls, 100, 200);
      return { urls: (a.urls ?? []).flatMap((u: string) => { const url = address(u, a.siteUrl); return url ? [{ url }] : []; }), redirectMap: a.redirectMap, siteUrl: a.siteUrl, sitemapUrl: a.sitemapUrl, maxSitemapUrls: max, maxUrls: max, onlyProblems: a.onlyProblems ?? false, perHostDelayMs: 250, maxConcurrency: 10, timeoutSecs: 10 };
    },
    maxItems: () => 200,
    order: (x, y) => rank(VERDICT, x.verdict) - rank(VERDICT, y.verdict),
    pick: (i) => ({
      ...keep(i, ['url', 'verdict', 'finalStatus']), ...(i.finalUrl !== i.url ? { finalUrl: i.finalUrl } : {}), ...(i.redirectCount ? { chain: i.chainSummary } : {}),
      ...keep(i, ['expectedUrl', 'matchesExpected']), ...(Number(i.finalStatus) >= 200 && Number(i.finalStatus) < 300 && i.blockedByRobots === null ? { robotsTxt: 'not read' } : {}), ...(list(i.issues).length ? { issues: list(i.issues).map((x) => `${x.severity}: ${x.message}`) } : {}),
    }),
    summary: (s) => ({
      ...keep(s, ['checked', 'verdicts']), ...(s.expectedTargets ? keep(s, ['expectedTargets', 'expectedMismatches']) : {}), ...keep(s, ['toDo']),
      // Shown only when there is something in them: they say what nobody looked at.
      ...some(s, ['mapConflicts', 'mapLinesLeftOut', 'badRedirectMapLines', 'invalidUrls', 'invalid', 'sitemapNotes', 'stoppedByChargeLimit']),
      ...((s.notRead as Item | undefined)?.count ? { notRead: s.notRead } : {}), ...(Object.values(s.notChecked ?? {}).some(Boolean) ? { notChecked: s.notChecked } : {}),
    }),
  },
  {
    name: 'audit_domain_email',
    title: 'Audit SPF, DKIM, DMARC and domain expiry',
    description: 'Audit the DNS and email settings of a list of domains, for example all the sites of your clients: SPF (lookup limit, broken or unregistered includes), DKIM, DMARC, MX, MTA-STS, CAA, domain expiry and TLS certificate, each important finding with its fix, the minor ones by code. Worst domains first. Called again, it also says what changed since the previous call.',
    actor: 'cardine-labs/domain-email-dns-audit',
    billed: { event: 'domain-audited', what: 'domain(s) audited', count: (_s, rows) => rows.filter((r) => r.score !== null && r.score !== undefined).length },
    shape: {
      domains: z.array(z.string().min(1)).min(1).max(DOMAIN_LIMIT).describe(`Domains such as "example.com" (1-${DOMAIN_LIMIT}). Web and email addresses are accepted`),
      dkimSelectors: z.array(z.string()).max(10).optional().describe('Your own DKIM selectors, for example "s1". 18 common ones are always tried'),
    },
    check: (a) => { const n = names(a.domains).length; return n > DOMAIN_LIMIT ? `These are ${n} domains, and a call takes ${DOMAIN_LIMIT}. Split the list.` : undefined; },
    buildInput: (a) => ({ domains: names(a.domains), dkimSelectors: a.dkimSelectors, maxDomains: DOMAIN_LIMIT, maxConcurrency: 8, stateKey: 'mcp' }),
    maxItems: () => DOMAIN_LIMIT,
    order: (x, y) => Number(x.score ?? -1) - Number(y.score ?? -1),
    pick: (i) => {
      const f = list(i.findings), email = (i.email ?? {}) as Record<string, Item | undefined>, minor = f.filter((x) => x.severity === 'low').map((x) => x.code);
      return {
        ...keep(i, ['domain', 'grade', 'score']), findings: f.filter((x) => x.severity !== 'low' && x.severity !== 'info').map((x) => keep(x, ['severity', 'code', 'message', 'fix'])), ...(minor.length ? { minor } : {}),
        ...(email.spf?.record ? { spf: email.spf.record } : {}), ...(email.dmarc?.record ? { dmarc: email.dmarc.record } : {}), ...keep(i, ['dkimSelectorsFound', 'expiresAt', 'tlsDaysToExpiry']),
        ...(list(i.notRead).length ? { notRead: i.notRead } : {}), ...(list(i.notChecked).length ? { notChecked: i.notChecked } : {}),
      };
    },
    summary: (s) => ({
      ...keep(s, ['audited', 'grades', 'registrationExpiringWithin', 'tlsExpiringWithin14Days', 'sinceLastRun']),
      ...some(s, ['failed', 'invalid', 'stoppedByChargeLimit']), ...(Object.values(s.notAudited ?? {}).some(Boolean) ? { notAudited: s.notAudited } : {}),
    }),
  },
  {
    name: 'crawl_to_markdown',
    title: 'Crawl website to Markdown',
    description: 'Crawl a docs site or website and return each page as clean Markdown with its URL and title, ready for RAG or for answering questions about the site. Stays on the same domain.',
    actor: 'cardine-labs/md-crawler-rag',
    billed: { event: 'page-processed', what: 'page(s) crawled', count: (s) => s?.pages },
    shape: {
      startUrls: urlList('Pages to start crawling from'),
      maxPages: z.number().int().min(1).max(50).optional().describe('Pages to crawl, 1-50 (default 10)'),
      maxDepth: z.number().int().min(0).max(3).optional().describe('Link depth from the start pages, 0-3 (default 1)'),
    },
    buildInput: (a) => ({ startUrls: urls(a.startUrls), maxItems: cap(a.maxPages, 10, 50), maxDepth: a.maxDepth ?? 1, sameDomainOnly: true, incremental: false }),
    maxItems: (a) => cap(a.maxPages, 10, 50),
    pick: (i) => keep(i, ['url', 'title', 'markdown']),
    summaryKey: 'RUN_REPORT',
    summary: (s) => ({ ...keep(s, ['pages']), ...some(s, ['failed', 'empty', 'blockedByRobots', 'invalidStartUrls']), ...(s.truncated ? { stoppedAtLimit: true } : {}) }),
  },
  {
    name: 'detect_tech_stack',
    title: 'Detect tech stack',
    description: 'Find what websites run: CMS, ecommerce platform, analytics, tag managers, frameworks, CDN, hosting, cookie consent and payments, with the evidence and confidence for each detection.',
    actor: 'cardine-labs/tech-stack-detector',
    billed: { event: 'site-analyzed', what: 'site(s) analyzed', count: (_s, rows) => rows.filter((r) => !r.error).length },
    shape: { urls: urlList('Websites to analyze') },
    buildInput: (a) => ({ urls: urls(a.urls), maxSites: URL_LIMIT, onlyChanges: false }),
    maxItems: () => URL_LIMIT,
    pick: (i) => keep(i, ['url', 'domain', 'technologies', 'categories', 'error']),
  },
  {
    name: 'check_shop_prices',
    title: 'Check Shopify or WooCommerce prices',
    description: 'Read the product variants of public Shopify or WooCommerce stores: price, compare-at price, SKU and stock. Useful to compare competitor prices or check availability.',
    actor: 'cardine-labs/shop-price-monitor',
    billed: { event: 'product-checked', what: 'product variant(s)', count: (s) => (Array.isArray(s) ? s.reduce((n: number, x: any) => n + (x.products ?? 0), 0) : undefined) },
    shape: {
      shops: urlList('Store home pages'),
      maxProductsPerShop: z.number().int().min(1).max(250).optional().describe(`Product variants per store, 1-250 (default 50). One call reads ${SHOP_LIMIT} at most, shared between the stores`),
    },
    buildInput: (a) => ({ shops: urls(a.shops), maxProductsPerShop: Math.min(cap(a.maxProductsPerShop, 50, 250), Math.floor(SHOP_LIMIT / Math.min(a.shops.length, URL_LIMIT))), onlyChanges: false }),
    maxItems: () => 1000,
    pick: (i) => keep(i, ['shop', 'title', 'variant', 'sku', 'price', 'compareAt', 'currency', 'available', 'url']),
    summary: (s) => ({ shops: list(s).map((x) => ({ ...keep(x, ['shop', 'platform', 'products', 'error']), ...(x.partial ? { partial: true } : {}) })) }),
  },
  {
    name: 'read_news_feeds',
    title: 'Read RSS and Atom feeds',
    description: 'Read RSS and Atom feeds and return the latest articles, with the same story from different outlets merged. Optional keyword include and exclude filters.',
    actor: 'cardine-labs/news-feed-monitor',
    billed: { event: 'article-delivered', what: 'article(s)', count: (s) => s?.delivered },
    shape: {
      feeds: urlList('Feed URLs'),
      include: z.array(z.string()).max(20).optional().describe('Keep only articles containing any of these words'),
      exclude: z.array(z.string()).max(20).optional().describe('Drop articles containing any of these words'),
      maxArticles: z.number().int().min(1).max(100).optional().describe('Articles to return, 1-100 (default 30)'),
    },
    buildInput: (a) => ({ feeds: urls(a.feeds), include: a.include, exclude: a.exclude, onlyNew: false, maxArticles: cap(a.maxArticles, 30, 100) }),
    maxItems: (a) => cap(a.maxArticles, 30, 100),
    pick: (i) => keep(i, ['title', 'url', 'source', 'published', 'summary', 'duplicatesMerged']),
    summary: (s) => ({ ...keep(s, ['feeds', 'fetched', 'afterFilters', 'duplicatesRemoved']), ...some(s, ['failed']) }),
  },
  {
    name: 'search_company_jobs',
    title: 'Search company job openings',
    description: 'List open roles from company career pages on Greenhouse, Lever and Ashby: title, location, remote, department, seniority, salary when listed and apply URL. Companies are given as "greenhouse:stripe", "lever:netflix" or "ashby:ramp".',
    actor: 'cardine-labs/jobs-aggregator-eu',
    billed: { event: 'job-delivered', what: 'job(s)', count: (s) => s?.delivered },
    shape: {
      companies: z.array(z.string().regex(/^(greenhouse|lever|ashby):[A-Za-z0-9_.-]+$/)).min(1).max(20).describe('Companies as "<ats>:<board>", e.g. "greenhouse:stripe" (1-20)'),
      keywords: z.array(z.string()).max(10).optional().describe('Keep only roles with any of these words in the title, department or description'),
      locations: z.array(z.string()).max(10).optional().describe('Keep only roles in these locations (remote roles are always kept)'),
      remoteOnly: z.boolean().optional().describe('Only remote roles'),
      maxJobs: z.number().int().min(1).max(200).optional().describe('Jobs to return, 1-200 (default 50)'),
    },
    buildInput: (a) => ({ companies: a.companies, keywords: a.keywords, locations: a.locations, remoteOnly: a.remoteOnly ?? false, onlyNew: false, includeArbeitnow: false, maxJobs: cap(a.maxJobs, 50, 200) }),
    maxItems: (a) => cap(a.maxJobs, 50, 200),
    pick: (i) => keep(i, ['company', 'title', 'location', 'remote', 'department', 'seniority', 'employmentType', 'salary', 'url', 'postedAt', 'source']),
    summary: (s) => keep(s, ['sources', 'fetched', 'afterDedupeAndFilters']),
  },
];

// Keeps the answer inside a typical client's context window.
export const MAX_RESPONSE_CHARS = 60_000;
export const MAX_SUMMARY_CHARS = 24_000;

const clip = (s: string, n = 400): string => (s.length > n ? `${s.slice(0, n)}[cut: ${s.length - n} more characters]` : s);

/** Shortens the lists inside a summary, never in silence: what was dropped is counted in the list itself. */
export function fit(value: Item, max = MAX_SUMMARY_CHARS): Item {
  const cut = (v: unknown, n: number): unknown => (typeof v === 'string' ? clip(v) : Array.isArray(v) ? [...v.slice(0, n).map((x) => cut(x, n)), ...(v.length > n ? [`[${v.length - n} more]`] : [])]
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cut(x, n)])) : v);
  let out = value;
  for (const n of [50, 30, 20, 12, 8, 5, 3, 1]) { if (JSON.stringify(out).length <= max) return out; out = cut(value, n) as Item; }
  return JSON.stringify(out).length <= max ? out : { note: 'The summary is too large to show here; open the run.' };
}

/** The Actor's message in the caller's words. */
export const reword = (tool: ToolDef, message = ''): string => [...(tool.words ?? []), ['the SUMMARY record', '"summary"'] as const].reduce((m, [form, arg]) => m.replaceAll(form, arg), message);

/** What the answer says about the run itself: the Actor's last message and its summary. An empty list of findings means nothing without them. */
export function about(tool: ToolDef, message: string | undefined, summary: unknown, args: unknown = {}): Item {
  const unused = tool.unused?.(args) ?? [], told = { ...(unused.length ? { notAddresses: unused } : {}), ...(tool.summary && summary ? { summary: tool.summary(summary) } : {}) };
  return { ...(message ? { message: clip(reword(tool, message), 2000) } : {}), ...fit(told) };
}

export function formatResult(tool: ToolDef, items: Item[], runUrl: string, extra: Item = {}, args: unknown = {}, total = items.length): string {
  const all = tool.order ? [...items].sort(tool.order) : items;
  let picked = (tool.show ? all.slice(0, tool.show(args)) : all).map(tool.pick);
  const header = { tool: tool.name, actor: tool.actor, items: total, run: runUrl, ...extra };
  const room = MAX_RESPONSE_CHARS - 1000 - JSON.stringify(header).length;
  // One very long page must not push the others out: long texts are shortened first, then items are dropped.
  for (const max of [30_000, 15_000, 8_000, 5_000]) {
    if (JSON.stringify(picked).length <= room) break;
    picked = picked.map((i) => Object.fromEntries(Object.entries(i).map(([k, v]) => [k, typeof v === 'string' && v.length > max ? `${v.slice(0, max)}\n[cut: ${v.length - max} more characters in the run]` : v])));
  }
  const build = (n: number) => JSON.stringify({ ...header, ...(n < total ? { truncated: `showing ${n} of ${total}${tool.order ? ', most urgent first' : ''}; open the run for the full dataset` } : {}), results: picked.slice(0, n) });
  let n = picked.length;
  let out = build(n);
  while (out.length > MAX_RESPONSE_CHARS && n > 1) { n = Math.max(1, Math.floor(n * 0.8)); out = build(n); }
  if (out.length <= MAX_RESPONSE_CHARS) return out;
  return JSON.stringify({ ...header, truncated: 'the result is too large to show here; open the run for the full dataset', results: [] });
}
