<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/cardinelabs/web-tools-mcp/main/assets/firma-arancio-su-scuro.png">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/cardinelabs/web-tools-mcp/main/assets/firma-arancio-su-chiaro.png">
  <img src="https://raw.githubusercontent.com/cardinelabs/web-tools-mcp/main/assets/firma-arancio-su-chiaro.png" alt="Cardine Labs" width="360">
</picture>

# Website Checks MCP Server: SEO Audit, Redirects, SPF & DMARC

Ask your assistant what is broken on a website, and get a list of what to repair. One URL gives Claude, Cursor, VS Code or any other MCP client **three checks** for people who look after websites, and **five tools** that read web data. Each call runs a Cardine Labs Actor in your own Apify account. An audit of 30 pages costs $0.10, and no call costs more than **$0.26**.

[![cardinelabs/web-tools-mcp MCP server](https://glama.ai/mcp/servers/cardinelabs/web-tools-mcp/badges/score.svg)](https://glama.ai/mcp/servers/cardinelabs/web-tools-mcp)

**Contents:** [Connect it](#connect-it) · [What to ask](#what-to-ask) · [Tools](#tools-and-limits) · [An answer](#what-an-answer-looks-like) · [Cost](#how-much-does-it-cost) · [Limits](#what-this-server-does-not-do) · [Troubleshooting](#troubleshooting) · [FAQ](#faq)

## Connect it

1. Create a free Apify account and copy the **API token** from Console, Settings, Integrations.
2. Add the server to your client.

**Claude Code:**

```bash
claude mcp add --transport http cardine-web-tools https://cardine-labs--web-tools-mcp.apify.actor/mcp --header "Authorization: Bearer YOUR_APIFY_TOKEN"
```

**Cursor** and other clients that read `mcpServers`:

```json
{
  "mcpServers": {
    "cardine-web-tools": {
      "url": "https://cardine-labs--web-tools-mcp.apify.actor/mcp",
      "headers": { "Authorization": "Bearer YOUR_APIFY_TOKEN" }
    }
  }
}
```

**VS Code**, in `.vscode/mcp.json`:

```json
{
  "servers": {
    "cardine-web-tools": {
      "type": "http",
      "url": "https://cardine-labs--web-tools-mcp.apify.actor/mcp",
      "headers": { "Authorization": "Bearer YOUR_APIFY_TOKEN" }
    }
  }
}
```

Clients that start only local servers can reach it through `npx mcp-remote`.

3. Reload the client. Eight tools appear, `audit_seo` first.

The server speaks MCP over Streamable HTTP and runs on Apify in **Standby mode**. There is nothing to start from Console: a normal run only lists the tools, and is free.

## What to ask

- "Audit https://www.example.com and tell me what to repair first."
- "We moved the shop last night. Here is the redirects CSV. Does every old address reach its new page?"
- "Check SPF, DKIM and DMARC on these 40 client domains. Which ones need work this week?"
- "Audit the same site again. What is new since last time?"
- "Crawl https://docs.example.com and explain how authentication works."

## Tools and limits

**The three checks**

| Tool | What it answers | Main inputs | Actor behind it |
|---|---|---|---|
| `audit_seo` | What is broken on this site: broken links, redirect chains, sitemap, robots.txt, noindex, canonical, hreflang, titles, descriptions, structured data, H1, alt text. One line per cause | `startUrl`, `maxPages` 1-80 (default 30), `readBlockedPages`, `maxFindings` 1-300 (default 60) | [SEO Site Audit & Broken Link Checker](https://apify.com/cardine-labs/seo-site-auditor) |
| `check_redirects` | Do old addresses reach the right page: dead pages, loops, chains, wrong target, noindex or robots.txt on the final page | `urls`, `redirectMap`, `sitemapUrl`, `siteUrl`, `maxUrls` 1-200 (default 100), `onlyProblems` | [URL Status Checker & Redirect Checker](https://apify.com/cardine-labs/url-status-redirect-checker) |
| `audit_domain_email` | SPF, DKIM, DMARC, MX, certificate and expiry of a list of domains, worst first. Important findings come with the fix, minor ones by code | `domains` (1-100), `dkimSelectors` | [SPF, DKIM & DMARC Checker](https://apify.com/cardine-labs/domain-email-dns-audit) |

`redirectMap` takes lines such as `/old -> /new`, or the lines of a CSV exported by Shopify, BigCommerce or the WordPress plugins Redirection, Rank Math and Yoast. Keep the header line.

`audit_seo` and `audit_domain_email` remember the previous call on the same site or domain. The second time, `sinceLastRun` says what changed: `audit_seo` names what is new and what is resolved. The memory is kept in your own Apify storage, apart from the one of your scheduled runs.

On a [test shop with 16 planted SEO faults](https://github.com/zhuyansen/agent-skills-hub/blob/main/ops/seo-runs/RESULTS.md), built by others, `audit_seo` finds 12 as a visitor and 16 with `readBlockedPages`: robots.txt closes the two pages with the other four, and the answer says so. We counted them ourselves on 1 January 2027.

**Web data**

| Tool | What it returns | Main inputs | Actor behind it |
|---|---|---|---|
| `crawl_to_markdown` | Pages as clean Markdown | `startUrls` (up to 10), `maxPages` 1-50 (default 10), `maxDepth` 0-3 | [Website to Markdown Crawler](https://apify.com/cardine-labs/md-crawler-rag) |
| `detect_tech_stack` | CMS, shop platform, analytics, CDN, hosting, with the evidence | `urls` (up to 10) | [Tech Stack Detector](https://apify.com/cardine-labs/tech-stack-detector) |
| `check_shop_prices` | Price, compare-at price, SKU and stock of Shopify and WooCommerce stores | `shops` (up to 10), `maxProductsPerShop` 1-250 (default 50), 400 variants in all | [Shopify & WooCommerce Price Tracker](https://apify.com/cardine-labs/shop-price-monitor) |
| `read_news_feeds` | Latest articles of RSS and Atom feeds, duplicates merged | `feeds` (up to 10), `include`, `exclude`, `maxArticles` 1-100 (default 30) | [RSS & Atom Feed Monitor](https://apify.com/cardine-labs/news-feed-monitor) |
| `search_company_jobs` | Open roles on Greenhouse, Lever and Ashby | `companies` such as `greenhouse:stripe` (1-20), `keywords`, `locations`, `remoteOnly`, `maxJobs` 1-200 (default 50) | [Greenhouse, Lever & Ashby Jobs Scraper](https://apify.com/cardine-labs/jobs-aggregator-eu) |

## What an answer looks like

This is `check_redirects` on three lines of a Shopify export, checked on our own [test site](https://cardinelabs.github.io/faulty-site/) on 1 January 2027. One rule was never published:

```json
{
  "tool": "check_redirects",
  "items": 3,
  "message": "Checked 3 URL(s): 2 fine, 1 thing(s) to correct.",
  "summary": {
    "checked": 3,
    "verdicts": { "ok": 0, "redirect_ok": 2, "warning": 0, "error": 1 },
    "expectedTargets": 3,
    "expectedMismatches": 1,
    "toDo": [
      { "priority": "high",
        "what": "No redirect: the old address is dead",
        "do": "Add the rule, or check that it was published.",
        "addresses": 1,
        "examples": [{ "url": "https://cardinelabs.github.io/faulty-site/team.html",
                       "expectedUrl": "https://cardinelabs.github.io/faulty-site/contact.html" }] }
    ]
  },
  "results": [
    { "url": "https://cardinelabs.github.io/faulty-site/team.html", "verdict": "error", "finalStatus": 404,
      "issues": ["error: The address answers 404 and has no redirect."] }
  ]
}
```

(Shortened: the full answer also has the rows of the two good addresses, more fields in each row, and the link to the run.)

- `message` and `summary` come first. `results` holds the single rows, most urgent first.
- In the three checks, what nobody looked at is named: `notChecked`, `notRead`, `coverage`, `mapLinesLeftOut`, and `failed` or `error` for a source that did not answer. With a limit of 200, a large sitemap gave "Not checked: 529 address(es) of the sitemap, 5 sitemap file(s)".
- An answer stops at 60,000 characters. When rows are left out, `truncated` says how many are shown and how many there are.

## How much does it cost?

- **$0.01 per tool call** for this server. This fee is not taken when the answer has no rows, or only partial ones because the run failed or was stopped.
- **Plus the Actor behind the tool**, at its Store price: $3 per 1,000 pages audited, $1 per 1,000 addresses checked, $1.50 per 1,000 domains, $0.80 per 1,000 pages crawled, $1.50 per 1,000 sites analyzed, $0.60 per 1,000 product variants, $0.50 per 1,000 articles, $1 per 1,000 jobs.
  The three checks charge for what was read, also when nothing is wrong: 30 pages without a fault cost $0.09. With `onlyProblems`, fine addresses are free. Feeds and job boards charge for what they return.
- **Each Actor run is capped at $0.25**, so a call never costs more than **$0.26**.

| Call | Cost |
|---|---|
| Audit a site, 30 pages | $0.01 + 30 × $0.003 = $0.10 |
| Check 100 redirects | $0.01 + 100 × $0.001 = $0.11 |
| Audit 40 domains | $0.01 + 40 × $0.0015 = $0.07 |
| Crawl 20 pages | $0.01 + 20 × $0.0008 = $0.03 |

The answer says what the call cost, for example `"cost": "about $0.043: 11 page(s) audited at $0.003, and $0.01 for the call"`. A partial answer has no `cost`: the run behind the link shows it. Apify's free plan includes $5 of credit a month.

## What this server does not do

- **No logins, private pages, paywalls or CAPTCHAs.** It does not use residential proxies.
- **No writes.** It never changes anything on the sites it visits.
- **No JavaScript rendering.** Crawler, SEO audit and tech detection read the HTML the server sends.
- **No long jobs.** Each call waits up to 4 minutes. If a run is still going after that, the server aborts it and returns the rows saved so far, marked `partial`, without its $0.01 fee. `audit_seo` saves its rows at the end, so a stopped audit returns none: ask for fewer pages. If you disconnect, the run is stopped too. Work already done by the Actor is still billed, up to $0.25. For bigger jobs or a weekly schedule, run the Actors directly.

The tools read public data only: public pages, with robots.txt respected by the crawler and the SEO audit (the start page is always read, and `readBlockedPages` lifts the rule for your own site), public DNS and registry data, public shop endpoints, feeds and public job boards. If what you collect contains personal data, you need a legal basis for it. This is general information, not legal advice.

## Troubleshooting

- **No tools appear.** The URL must end with `/mcp` and the header must be `Authorization: Bearer <token>`. Then restart the client.
- **401.** The token is missing or wrong.
- **"host name does not resolve", "No page could be audited".** The site could not be reached or refuses automatic visits. The reason is in the answer, and the log is behind the run link.
- **`notAddresses`.** Those entries of `urls` are not web addresses. Paths such as `/old` need `siteUrl`.
- **A call is slow.** Lower `maxPages` or `maxUrls`. Sites that do not answer take the longest.

## FAQ

**How is this different from the Apify MCP server?** [mcp.apify.com](https://mcp.apify.com) can run any Actor of the Store. This server has eight tools with short inputs, fixed limits, a spending cap per call and answers cut to what a model can use. You can connect both.

**Do you see my data?** Runs and results stay in your Apify account. The server passes your request to the Actor and the result to your client, and keeps no copy.

**Can an agent use it without an Apify account?** Apify sells [prepaid tokens](https://docs.apify.com/agents/payments.md) to agents, from $1, paid in stablecoins or with a US card. They last 14 days, and Apify calls the feature experimental. Its documentation says that they run every Actor with limited permissions. On 1 January 2027 this server and its eight Actors were all set that way. We have not tried one ourselves.

**Can it watch a site every week?** Not by itself: it answers when you ask. Schedule the Actors in Apify for that.

**Who makes it?** [Cardine Labs](https://cardinelabs.github.io/), which also makes the eight Actors. The [source of this server](https://github.com/cardinelabs/web-tools-mcp) is public, under the MIT licence.

A question, or a tool you miss? Open an issue on the Issues tab.
