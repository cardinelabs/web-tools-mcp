# Changelog

## 0.1 - 2026-12-30
- Answers are always valid JSON: long texts are shortened instead of cut mid-way.
- Calls with no results are not charged. A run still working after the wait is explained, with its link.

## 0.1.0 — 2026-11-23
- First release: MCP server on Apify Standby with six tools (crawl_to_markdown, audit_seo, detect_tech_stack, check_shop_prices, read_news_feeds, search_company_jobs).
- Per-call spending cap ($0.25), capped inputs, compact answers truncated to 60,000 characters.
- Read-only tool annotations; charge only on calls that return results.
