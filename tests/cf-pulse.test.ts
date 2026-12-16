import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  backupStateToR2,
  classifyBot,
  createSqliteSnapshot,
  detectAnomalies,
  extractJsonPayload,
  extractSitemapPaths,
  renderMarkdown,
  runCfJson,
  type PulseReport,
} from "../src/cf-pulse.ts";

describe("cf-pulse helpers", () => {
  test("extractJsonPayload strips spinner prefix for object and array payloads", () => {
    const objRaw = `│\n⠋  Loading [0s]⠙  Loading [0s]◇  Loading [0s]\n{"data":[{"ok":1}]}\n`;
    expect(extractJsonPayload<{ data: Array<{ ok: number }> }>(objRaw)).toEqual({
      data: [{ ok: 1 }],
    });

    const arrRaw = `⠋  Loading [0s]\n[{"id":"z1","name":"acme-edge.dev"}]\n`;
    expect(extractJsonPayload<Array<{ id: string; name: string }>>(arrRaw)).toEqual([
      { id: "z1", name: "acme-edge.dev" },
    ]);

    expect(() => extractJsonPayload("no json here")).toThrow();
  });

  test("classifyBot identifies major crawlers and falls back cleanly", () => {
    expect(classifyBot("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)")).toBe(
      "Googlebot",
    );
    expect(classifyBot("Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)")).toBe(
      "Bingbot",
    );
    expect(classifyBot("Mozilla/5.0 (compatible; GoogleOther)")).toBe("GoogleOther");
    expect(classifyBot("Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)")).toBe(
      "ClaudeBot",
    );
    expect(classifyBot("Mozilla/5.0 (compatible; GPTBot/1.4; +https://openai.com/gptbot)")).toBe(
      "GPTBot",
    );
    expect(classifyBot("Mozilla/5.0 (compatible; OAI-SearchBot/1.4)")).toBe("OAI-SearchBot");
    expect(classifyBot("Mozilla/5.0 (compatible; ChatGPT-User/1.0)")).toBe("ChatGPT-User");
    expect(classifyBot("PerplexityBot/1.0")).toBe("PerplexityBot");
    expect(classifyBot("Mozilla/5.0 (Applebot/0.1; +http://www.apple.com/go/applebot)")).toBe(
      "Applebot",
    );
    expect(classifyBot("Mozilla/5.0 (compatible; AhrefsBot/7.0)")).toBe("AhrefsBot");
    expect(classifyBot("Cloudflare-AI-Search-External")).toBe("Cloudflare-AI-Search");
    expect(classifyBot("facebookexternalhit/1.1")).toBe("Meta/FB");
    expect(classifyBot("Mozilla/5.0 (compatible; archive.org_bot)")).toBe("Archive.org");
    expect(classifyBot("SomeRandomVerifiedBot/2.0")).toBe("Other Verified");
  });

  test("extractSitemapPaths parses urlset XML and normalizes trailing slashes", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
        <url><loc>https://acme-edge.dev/</loc></url>
        <url><loc>https://acme-edge.dev/docs/</loc></url>
        <url><loc>https://acme-edge.dev/blog/workers-routing-checklist</loc></url>
        <url><loc>https://acme-edge.dev/docs</loc></url>
      </urlset>`;
    expect(extractSitemapPaths(xml)).toEqual([
      "/",
      "/docs",
      "/blog/workers-routing-checklist",
    ]);
  });

  test("detectAnomalies filters probe 404 noise and flags real issues + external referrers", () => {
    const anomalies = detectAnomalies({
      domain: "acme-edge.dev",
      rum: {
        siteTag: "site-1",
        humanPageviews: 15,
        botPageviews: 2,
        directVisits: 10,
        internalNavs: 3,
        externalReferrers: [{ host: "google.com", pageviews: 2 }],
        topHumanPaths: [{ path: "/", pageviews: 10 }],
        cwv: {
          samples: 6,
          avgLcpMs: 2800,
          avgTtfbMs: 120,
          avgCls: 0.02,
        },
      },
      http: {
        totalRequests: 500,
        totalBytes: 123456,
        statusCodes: [
          { status: 200, requests: 480, bytes: 120000 },
          { status: 530, requests: 3, bytes: 1000 },
        ],
        byCategory: [{ category: "Search Engine Crawler", requests: 120 }],
        byBotFamily: [{ family: "Googlebot", requests: 120 }],
        verifiedBot404s: [
          { category: "Search Engine Crawler", path: "/ads.txt", requests: 2 },
          { category: "Search Engine Crawler", path: "/security.txt", requests: 1 },
          { category: "Search Engine Crawler", path: "/sitemap.txt", requests: 2 },
          { category: "Search Engine Crawler", path: "/sitemap.xml.gz", requests: 2 },
          { category: "Search Engine Crawler", path: "/sitemap_index.xml", requests: 2 },
          { category: "Search Engine Crawler", path: "/apple-touch-icon-precomposed.png", requests: 1 },
          { category: "AI Crawler", path: "/docs/missing-page", requests: 4 },
        ],
        crawled200PathCount: 25,
      },
    });

    const codes = anomalies.map((a) => a.code);
    expect(codes).toContain("VERIFIED_BOT_404");
    expect(codes).toContain("HTTP_530");
    expect(codes).toContain("EXTERNAL_REFERRER");
    expect(codes).toContain("CWV_REGRESSION");
    expect(anomalies.filter((a) => a.code === "VERIFIED_BOT_404")).toHaveLength(1);
    expect(anomalies.find((a) => a.code === "VERIFIED_BOT_404")?.message).toContain(
      "/docs/missing-page",
    );
  });

  test("renderMarkdown includes alerts, RUM, crawlers, and sitemap coverage", () => {
    const report: PulseReport = {
      generatedAt: "2026-12-15T06:35:00Z",
      window: {
        days: 4,
        since: "2026-12-11T06:35:00Z",
        until: "2026-12-15T06:35:00Z",
      },
      zones: [
        {
          zoneId: "z1",
          domain: "acme-edge.dev",
          accountId: "a1",
          rum: {
            siteTag: "s1",
            humanPageviews: 46,
            botPageviews: 23,
            directVisits: 43,
            internalNavs: 26,
            externalReferrers: [{ host: "perplexity.ai", pageviews: 3 }],
            topHumanPaths: [{ path: "/", pageviews: 26 }],
            cwv: { samples: 35, avgLcpMs: 416, avgTtfbMs: 152, avgCls: 0.0002 },
          },
          http: {
            totalRequests: 26633,
            totalBytes: 190514621,
            statusCodes: [{ status: 200, requests: 13559, bytes: 100000 }],
            byCategory: [{ category: "Search Engine Crawler", requests: 416 }],
            byBotFamily: [{ family: "Googlebot", requests: 344 }],
            verifiedBot404s: [],
            crawled200PathCount: 80,
          },
          sitemap: {
            sitemapUrl: "https://acme-edge.dev/sitemap-index.xml",
            sitemapCount: 90,
            crawledSitemapCount: 45,
            coveragePct: 50,
            uncrawledSample: ["/docs/limits"],
          },
          anomalies: [
            {
              level: "INFO",
              zone: "acme-edge.dev",
              code: "EXTERNAL_REFERRER",
              message: "External referrers: perplexity.ai (3)",
            },
          ],
        },
      ],
    };

    const md = renderMarkdown(report);
    expect(md).toContain("## acme-edge.dev");
    expect(md).toContain("## Alerts & Highlights");
    expect(md).toContain("perplexity.ai");
    expect(md).toContain("### Human Traffic (RUM)");
    expect(md).toContain("### Crawlers & Edge HTTP");
    expect(md).toContain("45/90 URLs (50%)");
    expect(md).toContain("| Googlebot | 344 |");
  });

  test("createSqliteSnapshot and backupStateToR2 snapshot WAL DB and upload expected R2 objects", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-pulse-backup-test-"));
    const srcDbPath = path.join(tmpDir, "app.db");
    const snapPath = path.join(tmpDir, "snap.db");
    const historyPath = path.join(tmpDir, "history.jsonl");

    try {
      const db = new Database(srcDbPath, { create: true });
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);");
      db.query("INSERT INTO items (name) VALUES (?)").run("acme-edge");
      db.close();

      fs.writeFileSync(historyPath, '{"ok":true}\n', "utf8");

      const snapBytes = createSqliteSnapshot(srcDbPath, snapPath);
      expect(snapBytes).toBeGreaterThan(0);

      const snapDb = new Database(snapPath, { readonly: true });
      const row = snapDb.query<{ name: string }, []>("SELECT name FROM items").get();
      snapDb.close();
      expect(row?.name).toBe("acme-edge");

      const calls: string[][] = [];
      let uploadedTempDir = "";
      const res = await backupStateToR2({
        bucketName: "telemetry-backups",
        dbPath: srcDbPath,
        historyPath,
        utcDate: "2026-12-15",
        runCf: async (args) => {
          calls.push(args);
          const fileIdx = args.indexOf("--file");
          if (fileIdx >= 0 && args[2]?.startsWith("db/")) {
            uploadedTempDir = path.dirname(args[fileIdx + 1]!);
            expect(fs.existsSync(args[fileIdx + 1]!)).toBe(true);
          }
        },
      });

      expect(res.dbBytes).toBeGreaterThan(0);
      expect(res.keys).toEqual([
        "db/snapshot-2026-12-15.db",
        "db/snapshot-latest.db",
        "telemetry/history.jsonl",
      ]);
      expect(calls).toHaveLength(3);
      expect(calls[0]).toContain("--bucket-name");
      expect(calls[0]).toContain("telemetry-backups");
      expect(fs.existsSync(uploadedTempDir)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("runCfJson retries once on transient empty JSON error and never retries HTTP 403", async () => {
    let transientCalls = 0;
    const okResult = await runCfJson<Array<{ name: string }>>(["zones", "list", "-q"], {
      retryDelayMs: 0,
      exec: async () => {
        transientCalls++;
        if (transientCalls === 1) {
          return { stdout: "", stderr: "Unexpected end of JSON input", exitCode: 1 };
        }
        return { stdout: '[{"name":"acme-edge.dev"}]', stderr: "", exitCode: 0 };
      },
    });
    expect(transientCalls).toBe(2);
    expect(okResult).toEqual([{ name: "acme-edge.dev" }]);

    let authCalls = 0;
    await expect(
      runCfJson(["sql", "query", "SELECT 1"], {
        retryDelayMs: 0,
        exec: async () => {
          authCalls++;
          return { stdout: "", stderr: "HTTP 403 Forbidden", exitCode: 1 };
        },
      }),
    ).rejects.toThrow("HTTP 403");
    expect(authCalls).toBe(1);
  });
});
