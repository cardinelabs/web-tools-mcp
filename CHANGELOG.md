# Changelog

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
