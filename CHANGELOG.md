# Changelog

## 0.2.1 - 2027-01-01
- **`audit_seo` reads the sitemap**, and has seven more checks: pages in the sitemap that robots.txt or noindex hides, sitemap addresses that are gone, pages that no link leads to, structured data that cannot be read, dead hreflang and canonical addresses. Redirects say where they end.
- Pages closed by robots.txt are counted, and the first 50 are named. `readBlockedPages` reads them too, for a site you look after.
- The answer says what the call cost when the whole run could be counted: `cost`, for example "about $0.043: 11 page(s) audited at $0.003, and $0.01 for the call". Asked for the price of a call, an assistant could not know it.
- `sinceLastRun.newIssues` names what is new. In a long list of old faults the new ones were not shown.
- `audit_seo` takes 80 pages at most, it was 100: from the 84th page the run met its spending limit. `check_shop_prices` reads 400 variants per call for the same reason, shared between the stores.
- "example.com" and "www.example.com" count as one domain.

## 0.2.0 - 2027-01-01
- **Two new tools.** `check_redirects` follows a list of addresses, a redirect map or a sitemap, and says which old addresses do not reach the right page. `audit_domain_email` reads SPF, DKIM, DMARC, certificate and expiry of up to 100 domains, worst first.
- **`audit_seo` says how much it read.** For a site without faults the answer was an empty list: nobody could tell 2 pages from 100. Now it starts with the Actor's message and a summary: what to repair, one line per cause, what could not be read, and what is new since the previous call.
- `audit_seo` lists 60 single rows unless you ask for more with `maxFindings`, and says how many there are. Before, rows after the 300th were left out without a word.
- **Sources that failed are named.** With three feeds of which two did not answer, `read_news_feeds` gave the articles of the third and no word on the others. The same for shops, job boards and pages to crawl.
- A call that fails also gives the summary of the run and the addresses that were left out.
- The server tells the client what each check is for, what a call can cost, and which words mean "not checked".

## 0.1 - 2026-12-30
- Answers are always valid JSON: long texts are shortened instead of cut mid-way.
- If you disconnect or cancel, the Actor run started for you is stopped, so it does not keep spending.
- After 4 minutes a run is stopped and what it collected so far is returned, marked `partial`, without the gateway fee.
- Results are never lost when the gateway fee cannot be charged. Requests over 1 MB are refused.
- Calls with no results are not charged.

## 0.1.0 — 2026-11-23
- First release: MCP server on Apify Standby with six tools (crawl_to_markdown, audit_seo, detect_tech_stack, check_shop_prices, read_news_feeds, search_company_jobs).
- Per-call spending cap ($0.25 for the inner Actor run, plus $0.01 gateway fee = up to $0.26 total), capped inputs, compact answers truncated to 60,000 characters.
- Read-only tool annotations; charge only on calls that return results.
