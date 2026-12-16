#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { parseArgs } from "node:util";

export interface CfZone {
  id: string;
  name: string;
  status: string;
  account: {
    id: string;
    name?: string;
  };
}

export interface CfRumSite {
  site_tag: string;
  ruleset?: {
    zone_tag?: string;
    zone_name?: string;
    enabled?: boolean;
  };
}

export interface SqlResponse<T> {
  data: T[];
  rows?: number;
}

export interface Anomaly {
  level: "WARN" | "INFO";
  zone: string;
  code: string;
  message: string;
}

export interface RumSummary {
  siteTag: string;
  humanPageviews: number;
  botPageviews: number;
  directVisits: number;
  internalNavs: number;
  externalReferrers: Array<{ host: string; pageviews: number }>;
  topHumanPaths: Array<{ path: string; pageviews: number }>;
  cwv: {
    samples: number;
    avgLcpMs: number | null;
    avgTtfbMs: number | null;
    avgCls: number | null;
  };
}

export interface SitemapCoverage {
  sitemapUrl: string;
  sitemapCount: number;
  crawledSitemapCount: number;
  coveragePct: number;
  uncrawledSample: string[];
}

export interface ZoneReport {
  zoneId: string;
  domain: string;
  accountId: string;
  rum: RumSummary | null;
  http: {
    totalRequests: number;
    totalBytes: number;
    statusCodes: Array<{ status: number; requests: number; bytes: number }>;
    byCategory: Array<{ category: string; requests: number }>;
    byBotFamily: Array<{ family: string; requests: number }>;
    verifiedBot404s: Array<{ category: string; path: string; requests: number }>;
    crawled200PathCount: number;
  };
  sitemap: SitemapCoverage | null;
  anomalies: Anomaly[];
}

export interface PulseReport {
  generatedAt: string;
  window: {
    days: number;
    since: string;
    until: string;
  };
  zones: ZoneReport[];
}

const NOISE_404_EXACT = new Set([
  "/ads.txt",
  "/humans.txt",
  "/security.txt",
  "/.well-known/security.txt",
  "/.well-known/ucp",
  "/favicon.ico",
  "/robots.txt",
  "/sitemap.txt",
  "/sitemap.xml.gz",
  "/sitemap_index.xml",
]);

/**
 * Extracts and parses the JSON object or array payload from `cf` CLI output,
 * stripping any leading spinner characters (`[0s]`), ANSI codes, or log preamble.
 */
export function extractJsonPayload<T>(raw: string): T {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Empty output received from cf CLI");
  }

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch !== "{" && ch !== "[") continue;

    // Fast path: most cf responses have pure JSON from `i` to end of string
    const tail = trimmed.slice(i);
    if (i === 0 || trimmed[i - 1] === "\n" || trimmed[i - 1] === "\r") {
      try {
        return JSON.parse(tail) as T;
      } catch {
        // Fall through to balanced scan
      }
    }

    // Balanced bracket scan (string-aware) handles preamble like `Loading [0s]` and trailing output
    const end = findBalancedJsonEnd(trimmed, i);
    if (end !== -1) {
      try {
        return JSON.parse(trimmed.slice(i, end + 1)) as T;
      } catch {
        // Not valid JSON at this index; continue scanning
      }
    }
  }

  throw new Error(`No valid JSON object or array found in output: ${trimmed.slice(0, 200)}`);
}

function findBalancedJsonEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (c === "\\") {
        escaped = true;
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }

    if (c === '"') {
      inString = true;
    } else if (c === "{" || c === "[") {
      depth++;
    } else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0) return i;
      if (depth < 0) return -1;
    }
  }

  return -1;
}

/**
 * Maps a raw User-Agent string from a verified bot into a concise bot family name.
 */
export function classifyBot(userAgent: string): string {
  const ua = userAgent.toLowerCase();
  if (ua.includes("googlebot")) return "Googlebot";
  if (ua.includes("googleother")) return "GoogleOther";
  if (ua.includes("bingbot")) return "Bingbot";
  if (ua.includes("claudebot") || ua.includes("claude-searchbot")) return "ClaudeBot";
  if (ua.includes("oai-searchbot")) return "OAI-SearchBot";
  if (ua.includes("chatgpt-user")) return "ChatGPT-User";
  if (ua.includes("gptbot")) return "GPTBot";
  if (ua.includes("perplexity")) return "PerplexityBot";
  if (ua.includes("applebot")) return "Applebot";
  if (ua.includes("ahrefsbot")) return "AhrefsBot";
  if (ua.includes("cloudflare-ai-search")) return "Cloudflare-AI-Search";
  if (
    ua.includes("facebookexternalhit") ||
    ua.includes("meta-webindexer") ||
    ua.includes("meta-externalagent")
  ) {
    return "Meta/FB";
  }
  if (ua.includes("archive.org_bot")) return "Archive.org";
  return "Other Verified";
}

/**
 * Normalizes a URL path by removing trailing slashes (except root "/").
 */
export function normalizePath(rawPath: string): string {
  const withoutQuery = rawPath.split(/[?#]/)[0] || "/";
  const prefixed = withoutQuery.startsWith("/") ? withoutQuery : `/${withoutQuery}`;
  if (prefixed.length > 1 && prefixed.endsWith("/")) {
    return prefixed.slice(0, -1);
  }
  return prefixed;
}

/**
 * Extracts normalized URL paths from `<urlset>` XML `<loc>` entries.
 */
export function extractSitemapPaths(xml: string): string[] {
  const paths = new Set<string>();
  const locRegex = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;
  let match: RegExpExecArray | null;

  while ((match = locRegex.exec(xml)) !== null) {
    const loc = decodeXmlEntities(match[1].trim());
    try {
      const parsed = new URL(loc);
      paths.add(normalizePath(parsed.pathname));
    } catch {
      if (loc.startsWith("/")) {
        paths.add(normalizePath(loc));
      }
    }
  }

  return [...paths];
}

function decodeXmlEntities(value: string): string {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&apos;", "'")
    .replaceAll("&quot;", '"');
}

function extractSitemapIndexLocs(xml: string): string[] {
  const locs: string[] = [];
  const locRegex = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;
  let match: RegExpExecArray | null;
  while ((match = locRegex.exec(xml)) !== null) {
    locs.push(decodeXmlEntities(match[1].trim()));
  }
  return locs;
}

/**
 * Checks whether a 404 path is standard automated probe noise vs. a real broken route.
 */
export function isNoise404Path(path: string): boolean {
  const normalized = normalizePath(path).toLowerCase();
  return NOISE_404_EXACT.has(normalized) || normalized.includes("apple-touch-icon");
}

/**
 * Evaluates a zone report and returns noise-filtered alerts and highlights.
 */
export function detectAnomalies(report: Pick<ZoneReport, "domain" | "rum" | "http">): Anomaly[] {
  const anomalies: Anomaly[] = [];

  for (const item of report.http.verifiedBot404s) {
    if (isNoise404Path(item.path)) continue;
    anomalies.push({
      level: "WARN",
      zone: report.domain,
      code: "VERIFIED_BOT_404",
      message: `${item.category} hit 404 on ${item.path} (${item.requests} reqs)`,
    });
  }

  for (const statusRow of report.http.statusCodes) {
    if (statusRow.status === 530 || (statusRow.status >= 500 && statusRow.status <= 599)) {
      anomalies.push({
        level: "WARN",
        zone: report.domain,
        code: `HTTP_${statusRow.status}`,
        message: `HTTP ${statusRow.status} responses observed (${statusRow.requests} reqs)`,
      });
    }
  }

  if (report.rum && report.rum.externalReferrers.length > 0) {
    const refSummary = report.rum.externalReferrers
      .map((r) => `${r.host} (${r.pageviews})`)
      .join(", ");
    anomalies.push({
      level: "INFO",
      zone: report.domain,
      code: "EXTERNAL_REFERRER",
      message: `External referrers: ${refSummary}`,
    });
  }

  if (report.rum && report.rum.cwv.samples >= 5) {
    const { avgLcpMs, avgCls, samples } = report.rum.cwv;
    const breaches: string[] = [];
    if (avgLcpMs !== null && avgLcpMs > 2500) {
      breaches.push(`avg LCP ${avgLcpMs.toFixed(0)}ms > 2500ms`);
    }
    if (avgCls !== null && avgCls > 0.1) {
      breaches.push(`avg CLS ${avgCls.toFixed(4)} > 0.1`);
    }
    if (breaches.length > 0) {
      anomalies.push({
        level: "WARN",
        zone: report.domain,
        code: "CWV_REGRESSION",
        message: `Core Web Vitals threshold breach across ${samples} samples: ${breaches.join(", ")}`,
      });
    }
  }

  return anomalies;
}

const TRANSIENT_CF_ERROR_RE =
  /unexpected end of json input|no json payload found|econnreset|etimedout|socket hang up|fetch failed|http 502|http 503|http 504/i;
const DETERMINISTIC_CF_ERROR_RE = /\b(400|401|403|404)\b|forbidden|unauthorized/i;

/**
 * Returns true when a `cf` CLI error represents a transient transport or empty-JSON glitch.
 */
export function isTransientCfError(detail: string): boolean {
  if (DETERMINISTIC_CF_ERROR_RE.test(detail)) return false;
  return TRANSIENT_CF_ERROR_RE.test(detail);
}

/**
 * Executes a `cf` CLI command and parses its JSON output, retrying transient errors once.
 */
export async function runCfJson<T>(
  args: string[],
  opts?: {
    retries?: number;
    retryDelayMs?: number;
    exec?: (args: string[]) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
  },
): Promise<T> {
  const retries = opts?.retries ?? 1;
  const retryDelayMs = opts?.retryDelayMs ?? 750;
  const exec =
    opts?.exec ??
    (async (cmdArgs: string[]) => {
      const proc = Bun.spawn(["cf", ...cmdArgs], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, stderr, exitCode };
    });

  for (let attempt = 0; ; attempt++) {
    try {
      const { stdout, stderr, exitCode } = await exec(args);

      if (exitCode !== 0) {
        const detail = (stderr || stdout).trim().slice(0, 400);
        throw new Error(`cf ${args.slice(0, 3).join(" ")} failed (exit ${exitCode}): ${detail}`);
      }

      try {
        return extractJsonPayload<T>(stdout);
      } catch (err) {
        const combined = `${stdout}\n${stderr}`;
        if (stderr.trim()) {
          return extractJsonPayload<T>(combined);
        }
        throw err;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (attempt < retries && isTransientCfError(message)) {
        if (retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        }
        continue;
      }
      throw err;
    }
  }
}

async function querySql<T>(
  sql: string,
  scope: { accountId?: string; zoneId?: string },
  since: string,
  until: string,
): Promise<T[]> {
  const args = [
    "sql",
    "query",
    sql,
    "--time-since",
    since,
    "--time-until",
    until,
    "-q",
  ];
  if (scope.accountId) {
    args.push("--scope-account", scope.accountId);
  } else if (scope.zoneId) {
    args.push("--scope-zone", scope.zoneId);
  } else {
    throw new Error("querySql requires either accountId or zoneId");
  }

  const res = await runCfJson<SqlResponse<T>>(args);
  return res.data ?? [];
}

async function fetchTextWithTimeout(url: string, timeoutMs = 8000): Promise<string | null> {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "User-Agent": "cf-pulse/1.0 (+https://stagecoach.io)" },
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

async function computeSitemapCoverage(
  domain: string,
  crawled200Paths: string[],
): Promise<SitemapCoverage | null> {
  const candidates = [`https://${domain}/sitemap-index.xml`, `https://${domain}/sitemap.xml`];
  let rootUrl: string | null = null;
  let rootXml: string | null = null;

  for (const url of candidates) {
    const text = await fetchTextWithTimeout(url);
    if (text && (text.includes("<urlset") || text.includes("<sitemapindex"))) {
      rootUrl = url;
      rootXml = text;
      break;
    }
  }

  if (!rootUrl || !rootXml) {
    return null;
  }

  const allSitemapPaths = new Set<string>();
  if (rootXml.includes("<sitemapindex")) {
    const childLocs = extractSitemapIndexLocs(rootXml).slice(0, 5);
    const childXmls = await Promise.all(childLocs.map((loc) => fetchTextWithTimeout(loc)));
    for (const childXml of childXmls) {
      if (!childXml) continue;
      for (const path of extractSitemapPaths(childXml)) {
        allSitemapPaths.add(path);
      }
    }
  } else {
    for (const path of extractSitemapPaths(rootXml)) {
      allSitemapPaths.add(path);
    }
  }

  if (allSitemapPaths.size === 0) {
    return null;
  }

  const crawledSet = new Set(crawled200Paths.map((p) => normalizePath(p)));
  const uncrawled: string[] = [];
  let crawledSitemapCount = 0;

  for (const path of allSitemapPaths) {
    if (crawledSet.has(path)) {
      crawledSitemapCount++;
    } else {
      uncrawled.push(path);
    }
  }

  const sitemapCount = allSitemapPaths.size;
  const coveragePct = Number(((crawledSitemapCount / sitemapCount) * 100).toFixed(1));

  return {
    sitemapUrl: rootUrl,
    sitemapCount,
    crawledSitemapCount,
    coveragePct,
    uncrawledSample: uncrawled.slice(0, 10),
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Renders the multi-zone pulse report into a concise Markdown digest.
 */
export function renderMarkdown(report: PulseReport): string {
  const lines: string[] = [];
  const allAnomalies = report.zones.flatMap((z) => z.anomalies);

  lines.push(`# Cloudflare Pulse — ${report.generatedAt.slice(0, 10)}`);
  lines.push("");
  lines.push(
    `- **Window:** Last ${report.window.days} day(s) (\`${report.window.since}\` → \`${report.window.until}\`)`,
  );
  lines.push(`- **Active Zones:** ${report.zones.map((z) => `\`${z.domain}\``).join(", ") || "none"}`);
  lines.push("");

  lines.push("## Alerts & Highlights");
  if (allAnomalies.length === 0) {
    lines.push("- No warnings or external referrer events detected in this window.");
  } else {
    for (const a of allAnomalies) {
      lines.push(`- **[${a.level}] \`${a.zone}\` (${a.code}):** ${a.message}`);
    }
  }
  lines.push("");

  for (const zone of report.zones) {
    lines.push(`## ${zone.domain}`);
    lines.push("");

    lines.push("### Human Traffic (RUM)");
    if (!zone.rum) {
      lines.push("- RUM Web Analytics is not enabled for this zone.");
    } else {
      lines.push(
        `- **Pageloads:** ${zone.rum.humanPageviews} human · ${zone.rum.botPageviews} bot (RUM)`,
      );
      lines.push(
        `- **Navigation / Entry:** ${zone.rum.directVisits} direct · ${zone.rum.internalNavs} internal · ${zone.rum.externalReferrers.length} external referrer host(s)`,
      );
      if (zone.rum.externalReferrers.length > 0) {
        lines.push(
          `- **External Referrers:** ${zone.rum.externalReferrers
            .map((r) => `\`${r.host}\` (${r.pageviews})`)
            .join(", ")}`,
        );
      }
      if (zone.rum.cwv.samples > 0) {
        const lcp = zone.rum.cwv.avgLcpMs !== null ? `${zone.rum.cwv.avgLcpMs.toFixed(0)}ms` : "n/a";
        const ttfb = zone.rum.cwv.avgTtfbMs !== null ? `${zone.rum.cwv.avgTtfbMs.toFixed(0)}ms` : "n/a";
        const cls = zone.rum.cwv.avgCls !== null ? zone.rum.cwv.avgCls.toFixed(4) : "n/a";
        lines.push(
          `- **Core Web Vitals (${zone.rum.cwv.samples} human samples):** LCP ${lcp} · TTFB ${ttfb} · CLS ${cls}`,
        );
      } else {
        lines.push("- **Core Web Vitals:** 0 human samples in window");
      }

      if (zone.rum.topHumanPaths.length > 0) {
        lines.push("");
        lines.push("| Top Human Path | Pageviews |");
        lines.push("| --- | ---: |");
        for (const row of zone.rum.topHumanPaths) {
          lines.push(`| \`${row.path}\` | ${row.pageviews} |`);
        }
      }
    }
    lines.push("");

    lines.push("### Crawlers & Edge HTTP");
    lines.push(
      `- **Eyeball HTTP Requests:** ${zone.http.totalRequests.toLocaleString("en-US")} (${formatBytes(zone.http.totalBytes)})`,
    );
    if (zone.http.statusCodes.length > 0) {
      const statusSummary = zone.http.statusCodes
        .slice(0, 8)
        .map((s) => `\`${s.status}\`: ${s.requests}`)
        .join(" · ");
      lines.push(`- **Status Codes:** ${statusSummary}`);
    }

    if (zone.sitemap) {
      lines.push(
        `- **Sitemap Crawl Coverage:** ${zone.sitemap.crawledSitemapCount}/${zone.sitemap.sitemapCount} URLs (${zone.sitemap.coveragePct}%) via \`${zone.sitemap.sitemapUrl}\``,
      );
      if (zone.sitemap.uncrawledSample.length > 0) {
        lines.push(
          `- **Uncrawled Sample (${zone.sitemap.uncrawledSample.length}):** ${zone.sitemap.uncrawledSample
            .map((p) => `\`${p}\``)
            .join(", ")}`,
        );
      }
    } else {
      lines.push("- **Sitemap Crawl Coverage:** unavailable (no sitemap found or unreadable)");
    }

    if (zone.http.byBotFamily.length > 0) {
      lines.push("");
      lines.push("| Bot Family | Verified Requests |");
      lines.push("| --- | ---: |");
      for (const bot of zone.http.byBotFamily) {
        lines.push(`| ${bot.family} | ${bot.requests} |`);
      }
    }

    if (zone.http.byCategory.length > 0) {
      lines.push("");
      lines.push("| Verified Bot Category | Requests |");
      lines.push("| --- | ---: |");
      for (const cat of zone.http.byCategory) {
        lines.push(`| ${cat.category} | ${cat.requests} |`);
      }
    }

    const real404s = zone.http.verifiedBot404s.filter((r) => !isNoise404Path(r.path));
    if (real404s.length > 0) {
      lines.push("");
      lines.push("| Verified Bot 404 Path | Category | Requests |");
      lines.push("| --- | --- | ---: |");
      for (const r of real404s) {
        lines.push(`| \`${r.path}\` | ${r.category} | ${r.requests} |`);
      }
    }

    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

async function collectZoneReport(
  zone: CfZone,
  siteTag: string | undefined,
  since: string,
  until: string,
): Promise<ZoneReport> {
  const accountId = zone.account.id;
  const domain = zone.name;

  const rumPromise = siteTag
    ? Promise.all([
        querySql<{ bot: number; pageviews: string | number }>(
          `SELECT bot, SUM(sampleInterval) AS pageviews FROM events.rumPageloadEvents WHERE siteTag = '${siteTag}' GROUP BY bot ORDER BY bot LIMIT 10 FORMAT JSON`,
          { accountId },
          since,
          until,
        ),
        querySql<{ refererHost: string; pageviews: string | number }>(
          `SELECT refererHost, SUM(sampleInterval) AS pageviews FROM events.rumPageloadEvents WHERE siteTag = '${siteTag}' GROUP BY refererHost ORDER BY pageviews DESC LIMIT 30 FORMAT JSON`,
          { accountId },
          since,
          until,
        ),
        querySql<{ requestPath: string; pageviews: string | number }>(
          `SELECT requestPath, SUM(sampleInterval) AS pageviews FROM events.rumPageloadEvents WHERE siteTag = '${siteTag}' AND bot = 0 GROUP BY requestPath ORDER BY pageviews DESC LIMIT 10 FORMAT JSON`,
          { accountId },
          since,
          until,
        ),
        querySql<{
          avg_lcp_us: number | null;
          avg_ttfb_us: number | null;
          avg_cls: number | null;
          samples: string | number;
        }>(
          `SELECT AVG(largestContentfulPaintUs) AS avg_lcp_us, AVG(timeToFirstByteUs) AS avg_ttfb_us, AVG(cumulativeLayoutShift) AS avg_cls, COUNT() AS samples FROM events.rumWebvitalsEvents WHERE siteTag = '${siteTag}' AND bot = 0 AND largestContentfulPaintUs > 0 FORMAT JSON`,
          { accountId },
          since,
          until,
        ),
      ])
    : Promise.resolve(null);

  const httpPromise = Promise.all([
    querySql<{
      edgeResponseStatus: string | number;
      reqs: string | number;
      bytes: string | number;
    }>(
      `SELECT edgeResponseStatus, SUM(sampleInterval) AS reqs, SUM(edgeResponseBytes) AS bytes FROM events.httpRequests WHERE requestSource = 'eyeball' GROUP BY edgeResponseStatus ORDER BY reqs DESC LIMIT 30 FORMAT JSON`,
      { zoneId: zone.id },
      since,
      until,
    ),
    querySql<{
      verifiedBotCategory: string;
      userAgent: string;
      reqs: string | number;
    }>(
      `SELECT verifiedBotCategory, userAgent, SUM(sampleInterval) AS reqs FROM events.httpRequests WHERE requestSource = 'eyeball' AND verifiedBotCategory != '' GROUP BY verifiedBotCategory, userAgent ORDER BY reqs DESC LIMIT 60 FORMAT JSON`,
      { zoneId: zone.id },
      since,
      until,
    ),
    querySql<{
      verifiedBotCategory: string;
      clientRequestPath: string;
      reqs: string | number;
    }>(
      `SELECT verifiedBotCategory, clientRequestPath, SUM(sampleInterval) AS reqs FROM events.httpRequests WHERE requestSource = 'eyeball' AND verifiedBotCategory != '' AND edgeResponseStatus = 404 GROUP BY verifiedBotCategory, clientRequestPath ORDER BY reqs DESC LIMIT 30 FORMAT JSON`,
      { zoneId: zone.id },
      since,
      until,
    ),
    querySql<{ clientRequestPath: string; reqs: string | number }>(
      `SELECT clientRequestPath, SUM(sampleInterval) AS reqs FROM events.httpRequests WHERE requestSource = 'eyeball' AND edgeResponseStatus = 200 AND verifiedBotCategory IN ('Search Engine Crawler', 'AI Crawler', 'AI Search') GROUP BY clientRequestPath ORDER BY reqs DESC LIMIT 500 FORMAT JSON`,
      { zoneId: zone.id },
      since,
      until,
    ),
  ]);

  const [rumResults, httpResults] = await Promise.all([rumPromise, httpPromise]);

  let rum: RumSummary | null = null;
  if (rumResults && siteTag) {
    const [botRows, refRows, topPathRows, cwvRows] = rumResults;
    let humanPageviews = 0;
    let botPageviews = 0;
    for (const r of botRows) {
      const count = Number(r.pageviews ?? 0);
      if (Number(r.bot) === 0) humanPageviews += count;
      else botPageviews += count;
    }

    let directVisits = 0;
    let internalNavs = 0;
    const externalReferrers: Array<{ host: string; pageviews: number }> = [];
    for (const r of refRows) {
      const host = (r.refererHost ?? "").trim();
      const count = Number(r.pageviews ?? 0);
      if (host === "") {
        directVisits += count;
      } else if (host === domain || host === `www.${domain}`) {
        internalNavs += count;
      } else {
        externalReferrers.push({ host, pageviews: count });
      }
    }

    const topHumanPaths = topPathRows.map((r) => ({
      path: r.requestPath,
      pageviews: Number(r.pageviews ?? 0),
    }));

    const cwvRow = cwvRows[0];
    const samples = Number(cwvRow?.samples ?? 0);
    const cwv = {
      samples,
      avgLcpMs:
        samples > 0 && cwvRow?.avg_lcp_us != null ? Number(cwvRow.avg_lcp_us) / 1000 : null,
      avgTtfbMs:
        samples > 0 && cwvRow?.avg_ttfb_us != null ? Number(cwvRow.avg_ttfb_us) / 1000 : null,
      avgCls: samples > 0 && cwvRow?.avg_cls != null ? Number(cwvRow.avg_cls) : null,
    };

    rum = {
      siteTag,
      humanPageviews,
      botPageviews,
      directVisits,
      internalNavs,
      externalReferrers,
      topHumanPaths,
      cwv,
    };
  }

  const [statusRows, botRows, bot404Rows, crawledPathRows] = httpResults;
  const statusCodes = statusRows.map((r) => ({
    status: Number(r.edgeResponseStatus),
    requests: Number(r.reqs ?? 0),
    bytes: Number(r.bytes ?? 0),
  }));
  const totalRequests = statusCodes.reduce((sum, row) => sum + row.requests, 0);
  const totalBytes = statusCodes.reduce((sum, row) => sum + row.bytes, 0);

  const categoryTotals = new Map<string, number>();
  const familyTotals = new Map<string, number>();
  for (const r of botRows) {
    const count = Number(r.reqs ?? 0);
    const cat = r.verifiedBotCategory || "Unknown";
    categoryTotals.set(cat, (categoryTotals.get(cat) ?? 0) + count);
    const family = classifyBot(r.userAgent || "");
    familyTotals.set(family, (familyTotals.get(family) ?? 0) + count);
  }

  const byCategory = [...categoryTotals.entries()]
    .map(([category, requests]) => ({ category, requests }))
    .sort((a, b) => b.requests - a.requests);

  const byBotFamily = [...familyTotals.entries()]
    .map(([family, requests]) => ({ family, requests }))
    .sort((a, b) => b.requests - a.requests);

  const verifiedBot404s = bot404Rows.map((r) => ({
    category: r.verifiedBotCategory,
    path: r.clientRequestPath,
    requests: Number(r.reqs ?? 0),
  }));

  const crawled200Paths = crawledPathRows.map((r) => r.clientRequestPath);
  const sitemap = await computeSitemapCoverage(domain, crawled200Paths);

  const partialZone: Pick<ZoneReport, "domain" | "rum" | "http"> = {
    domain,
    rum,
    http: {
      totalRequests,
      totalBytes,
      statusCodes,
      byCategory,
      byBotFamily,
      verifiedBot404s,
      crawled200PathCount: crawled200Paths.length,
    },
  };

  return {
    zoneId: zone.id,
    domain,
    accountId,
    rum,
    http: partialZone.http,
    sitemap,
    anomalies: detectAnomalies(partialZone),
  };
}

/**
 * Creates a consistent, WAL-free hot snapshot of a SQLite database using VACUUM INTO.
 */
export function createSqliteSnapshot(sourceDbPath: string, destPath: string): number {
  const absSource = resolve(sourceDbPath);
  if (!existsSync(absSource)) {
    throw new Error(`SQLite database not found at ${absSource}`);
  }
  const absDest = resolve(destPath);
  const escapedDest = absDest.replaceAll("'", "''");
  const srcDb = new Database(absSource, { readonly: true });
  try {
    srcDb.exec(`VACUUM INTO '${escapedDest}'`);
  } finally {
    srcDb.close();
  }
  return statSync(absDest).size;
}

async function runCfCommand(args: string[]): Promise<void> {
  const proc = Bun.spawn(["cf", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdoutText, stderrText, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    const detail = (stderrText || stdoutText).trim().slice(0, 400);
    throw new Error(`cf ${args.slice(0, 4).join(" ")} failed (exit ${exitCode}): ${detail}`);
  }
}

/**
 * Optionally snapshots a SQLite database with VACUUM INTO and uploads telemetry
 * history (and DB snapshot if `--db` is provided) to a private Cloudflare R2 bucket.
 */
export async function backupStateToR2(opts: {
  bucketName: string;
  dbPath?: string | null;
  historyPath?: string;
  utcDate: string;
  runCf?: (args: string[]) => Promise<void>;
}): Promise<{ dbBytes: number; keys: string[] }> {
  const runCf = opts.runCf ?? runCfCommand;
  const tmpDir = mkdtempSync(join(tmpdir(), "cf-pulse-r2-"));
  const snapshotPath = join(tmpDir, "state.db");

  try {
    let dbBytes = 0;
    const uploads: Array<{ key: string; filePath: string; contentType: string }> = [];

    if (opts.dbPath) {
      dbBytes = createSqliteSnapshot(opts.dbPath, snapshotPath);
      uploads.push(
        {
          key: `db/snapshot-${opts.utcDate}.db`,
          filePath: snapshotPath,
          contentType: "application/vnd.sqlite3",
        },
        {
          key: "db/snapshot-latest.db",
          filePath: snapshotPath,
          contentType: "application/vnd.sqlite3",
        },
      );
    }

    if (opts.historyPath && existsSync(opts.historyPath)) {
      uploads.push({
        key: "telemetry/history.jsonl",
        filePath: opts.historyPath,
        contentType: "application/x-ndjson",
      });
    }

    for (const item of uploads) {
      await runCf([
        "r2",
        "objects",
        "put",
        item.key,
        "--bucket-name",
        opts.bucketName,
        "--file",
        item.filePath,
        "--content-type",
        item.contentType,
        "-q",
      ]);
    }

    return {
      dbBytes,
      keys: uploads.map((u) => u.key),
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      days: { type: "string", default: "1" },
      zone: { type: "string" },
      out: { type: "string" },
      history: { type: "string" },
      "backup-bucket": { type: "string" },
      db: { type: "string" },
      "no-write": { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  const days = Number.parseInt(values.days ?? "1", 10);
  if (!Number.isInteger(days) || days < 1) {
    throw new Error(`--days must be an integer >= 1 (received "${values.days}")`);
  }

  const now = new Date();
  const utcDate = now.toISOString().slice(0, 10);
  const until = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  const since = new Date(now.getTime() - days * 86_400_000)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");

  const defaultOut = resolve(process.cwd(), "reports", `cf-pulse-${utcDate}.md`);
  const defaultHistory = resolve(process.cwd(), "state", "history.jsonl");

  return {
    days,
    zoneFilter: values.zone?.trim() || null,
    outPath: values.out ? resolve(values.out) : defaultOut,
    historyPath: values.history ? resolve(values.history) : defaultHistory,
    backupBucket: values["backup-bucket"]?.trim() || null,
    dbPath: values.db ? resolve(values.db) : null,
    noWrite: Boolean(values["no-write"]),
    utcDate,
    since,
    until,
    generatedAt: until,
  };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));

  const [allZones, rumSites] = await Promise.all([
    runCfJson<CfZone[]>(["zones", "list", "-q"]),
    runCfJson<CfRumSite[]>(["rum", "site-info", "list", "-q"]),
  ]);

  let activeZones = allZones.filter((z) => z.status === "active");
  if (opts.zoneFilter) {
    activeZones = activeZones.filter((z) => z.name === opts.zoneFilter);
    if (activeZones.length === 0) {
      throw new Error(`No active zone matched --zone "${opts.zoneFilter}"`);
    }
  }

  const siteTagByZone = new Map<string, string>();
  for (const site of rumSites) {
    const zoneTag = site.ruleset?.zone_tag;
    if (zoneTag && site.site_tag) {
      siteTagByZone.set(zoneTag, site.site_tag);
    }
  }

  const zoneReports = await Promise.all(
    activeZones.map((zone) =>
      collectZoneReport(zone, siteTagByZone.get(zone.id), opts.since, opts.until),
    ),
  );

  const report: PulseReport = {
    generatedAt: opts.generatedAt,
    window: {
      days: opts.days,
      since: opts.since,
      until: opts.until,
    },
    zones: zoneReports,
  };

  const markdown = renderMarkdown(report);

  if (opts.noWrite) {
    process.stdout.write(markdown);
    return;
  }

  await mkdir(dirname(opts.outPath), { recursive: true });
  await mkdir(dirname(opts.historyPath), { recursive: true });
  await writeFile(opts.outPath, markdown, "utf8");
  await appendFile(opts.historyPath, `${JSON.stringify(report)}\n`, "utf8");

  console.log(`cf-pulse wrote digest: ${opts.outPath}`);
  console.log(`cf-pulse appended JSONL: ${opts.historyPath}`);
  for (const z of report.zones) {
    const rumPart = z.rum
      ? `RUM ${z.rum.humanPageviews} human / ${z.rum.botPageviews} bot`
      : "RUM n/a";
    const sitemapPart = z.sitemap
      ? `sitemap ${z.sitemap.crawledSitemapCount}/${z.sitemap.sitemapCount} (${z.sitemap.coveragePct}%)`
      : "sitemap n/a";
    console.log(
      `  - ${z.domain}: ${rumPart} | HTTP ${z.http.totalRequests} reqs | ${sitemapPart} | ${z.anomalies.length} alert(s)`,
    );
  }

  if (opts.backupBucket) {
    const backup = await backupStateToR2({
      bucketName: opts.backupBucket,
      dbPath: opts.dbPath,
      historyPath: opts.historyPath,
      utcDate: opts.utcDate,
    });
    const dbSummary = backup.dbBytes > 0 ? ` (${formatBytes(backup.dbBytes)} DB)` : "";
    console.log(
      `cf-pulse backed up to R2 bucket '${opts.backupBucket}'${dbSummary}: ${backup.keys.join(", ")}`,
    );
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`cf-pulse error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
