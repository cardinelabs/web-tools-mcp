# Changelog

## 0.2.0 - 2027-01-01
- **Two new tools.** `check_redirects` follows a list of addresses, a redirect map or a sitemap, and says which old addresses do not reach the right page. `audit_domain_email` reads SPF, DKIM, DMARC, certificate and expiry of up to 100 domains, worst first.
- **`audit_seo` says how much it read.** For a site without faults the answer was an empty list: nobody could tell 2 pages from 100. Now it starts with the Actor's message and a summary: what to repair, one line per cause, what could not be read, and what is new since the previous call.
- `audit_seo` lists 60 single rows unless you ask for more with `maxFindings`, and says how many there are. Before, rows after the 300th were left out without a word.
- **Sources that failed are named.** With three feeds of which two did not answer, `read_news_feeds` gave the articles of the third and no word on the others. The same for shops, job boards and pages to crawl.
- A call that fails says what was wrong with the input, not only that the run failed.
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
