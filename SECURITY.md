# Security policy

Web Data Tools MCP Server runs Cardine Labs Actors in your own Apify account with your token and a spending cap per call, so we treat any way to leak that token, exceed the cap or make a tool reach places it should not as a security bug.

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x (latest) | yes |

## Reporting a vulnerability

Please report privately, not in a public issue:

- **Email:** daledomail@gmail.com (put "Security" in the subject).

Include the version, the MCP client you used, the tool and arguments that show the problem, and what you expected to happen.

What to expect:

- an acknowledgement within 3 working days;
- a first assessment within 7 days;
- a fix and a new release as soon as it is ready, normally within 30 days for confirmed issues;
- credit in the changelog, under the name you prefer, unless you ask to stay anonymous.

Please give us a reasonable time to release a fix before disclosing details publicly. We will not take action against good-faith research that respects this policy and avoids other people's data and accounts.

## Scope

In scope: anything that exposes the Apify token passed to the server, lets a single tool call spend more than its per-call cap, makes a tool fetch private or internal network addresses, or lets one client see another client's runs or results.

Out of scope: the content of public websites the tools read, rate limits and politeness settings of those websites, and issues in Apify's own platform (report those to Apify).
