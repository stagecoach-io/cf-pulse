# cf-pulse

Zero-token, multi-site Cloudflare telemetry collector built for teams running customer-facing sites, APIs, and Workers in production.

## Why Customers Use This

Shipping a Cloudflare Workers application or PoC is fast. Finding silent post-launch regressions is usually slow:

- Automatic Web Analytics RUM injection can stop firing behind custom-domain Worker `ASSETS` routing, leaving dashboards blank until someone checks weeks later.
- AI search bots (`GPTBot`, `ClaudeBot`, `Applebot`, `OAI-SearchBot`) and `Googlebot` can hit broken routes or missing sitemaps without triggering `5xx` error pages.
- Trailing-slash mismatches or stale hashed assets create redirect chains and verified-bot `404`s buried under background `.env` vulnerability scanner noise.

`cf-pulse` auto-discovers every active zone and Web Analytics RUM site in your Cloudflare account using `cf` CLI (`cf sql query`), runs in ~2 seconds with zero LLM tokens, and surfaces only real operational signal.

## What It Measures

1. **Human Traffic & Referrers (RUM):** Human vs. bot pageloads, direct vs. internal navigation, external `refererHost` domains, top paths, and real-user Core Web Vitals (`LCP`, `TTFB`, `CLS` from `events.rumWebvitalsEvents`).
2. **Search & AI Crawler Visibility (Edge HTTP):** `eyeball` HTTP traffic broken down by `verifiedBotCategory` and bot family (`Googlebot`, `Bingbot`, `GPTBot`, `OAI-SearchBot`, `ClaudeBot`, `Applebot`, `AhrefsBot`), plus status-code rollups (`530`/`5xx`).
3. **Sitemap Crawl Coverage Diff:** Fetches `sitemap-index.xml` / `sitemap.xml` and diffs canonical routes against verified HTTP `200` bot fetches to spot uncrawled pages.
4. **Noise-Filtered Anomalies:** Filters routine probe `404`s (`/ads.txt`, `/security.txt`, `/sitemap.txt`, `/apple-touch-icon*`) and vulnerability scanners (`/.env*`), alerting only on real verified-bot `404`s, `5xx`/`530` responses, external referrer spikes, and CWV regressions.
5. **Optional WAL-Safe R2 Snapshot Backup:** When passed `--backup-bucket <bucket>`, uploads append-only `history.jsonl` and (when `--db <path>` is passed) a read-only `VACUUM INTO` hot snapshot of a live SQLite database to private R2.

## Quick Start

Prerequisites: [Bun](https://bun.sh) and authenticated [Cloudflare `cf` CLI](https://developers.cloudflare.com/) (`cf v1.1.0+`).

```bash
git clone https://github.com/stagecoach-io/cf-pulse.git
cd cf-pulse
bun install

# Print a 4-day multi-zone pulse to stdout without writing files
bun run pulse -- --days 4 --no-write

# Write Markdown digest (./reports/cf-pulse-YYYY-MM-DD.md) and append JSONL history (./state/history.jsonl)
bun run pulse -- --days 1

# Filter to one zone and upload telemetry + a live SQLite hot backup to private R2
bun run pulse -- --days 1 --zone stagecoach.io --backup-bucket my-private-bucket --db ./data/app.db
```

## CLI Flags

| Flag | Default | Description |
| :--- | :--- | :--- |
| `--days <n>` | `1` | Lookback window in days (`>= 1`). |
| `--zone <domain>` | All active zones | Filter report to one Cloudflare zone name. |
| `--out <path>` | `./reports/cf-pulse-YYYY-MM-DD.md` | Output path for the daily Markdown digest. |
| `--history <path>` | `./state/history.jsonl` | Append-only JSONL history path. |
| `--backup-bucket <name>` | None | Upload JSONL history (and DB snapshot if `--db` is set) to a private R2 bucket. |
| `--db <path>` | None | Optional SQLite database path for read-only `VACUUM INTO` hot backup to R2. |
| `--no-write` | `false` | Print Markdown digest to stdout without writing local files or uploading to R2. |

## Sample Digest Output

```markdown
# Cloudflare Pulse (2026-12-15)

- Window: Last 1 day(s) (`2026-12-14T13:00:08Z` -> `2026-12-15T13:00:08Z`)
- Active Zones: `stagecoach.io`

## Alerts & Highlights
- [INFO] `stagecoach.io` (EXTERNAL_REFERRER): External referrers: news.ycombinator.com (14)

## stagecoach.io

### Human Traffic (RUM)
- Pageloads: 28 human / 1 bot (RUM)
- Navigation / Entry: 11 direct / 3 internal / 1 external referrer host(s)
- Core Web Vitals (22 human samples): LCP 480ms / TTFB 140ms / CLS 0.0010

### Crawlers & Edge HTTP
- Eyeball HTTP Requests: 2,671 (5.18 MB)
- Sitemap Crawl Coverage: 14/14 URLs (100%) via `https://stagecoach.io/sitemap-index.xml`
```

## Boundaries & Cloudflare Free-Plan Limits

Automated edge telemetry catches delivery regressions fast, and still has explicit limits:

- **Visits vs. unique IPs:** Cloudflare Web Analytics RUM is cookieless, so entry counts reflect direct vs. referred visits rather than unique IPs. `events.httpRequests` on Free-plan zones does not expose raw client IPs.
- **Edge referrers on Free plan:** Querying `clientRefererHost` on `events.httpRequests` returns `HTTP 403` on Cloudflare Free plans, so referrer tracking relies on `events.rumPageloadEvents` (requiring browsers to load the RUM beacon).
- **Cloudflare SQL rules:** Cloudflare's `/analytics/sql` endpoint enforces `LIMIT` on any `ORDER BY` query and does not support `countDistinct()`, so bot-path coverage uses a bounded `LIMIT 500` sample per zone.
- **No synthetic health claim:** An edge `200` proves HTTP delivery, not UI correctness or form conversion. Pair `cf-pulse` with build-time contract tests and end-to-end intake smoke tests.

## Development

```bash
bun run typecheck
bun test
```

License: [MIT](LICENSE)
