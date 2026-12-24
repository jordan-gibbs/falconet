import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { searchHackerNews, searchStackExchange } from "../src/adapters/community.mjs";
import { inspectCustomSources, searchCustomSources } from "../src/adapters/custom_sources.mjs";
import { selectAdaptersForQuery } from "../src/adapters/index.mjs";
import { clearLocalDocsCache, parseLocalDocsDirs, searchLocalDocs } from "../src/adapters/local_docs.mjs";
import { ask } from "../src/engine/pipeline.mjs";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("searchHackerNews and searchStackExchange parse results, sanitize HTML, and redact keys", async () => {
  const hnRes = await searchHackerNews({
    query: "Show HN SQLite WAL performance",
    fetchImpl: async (url) => {
      assert.ok(String(url).startsWith("https://hn.algolia.com/api/v1/search?"));
      return jsonResponse({
        hits: [
          {
            objectID: "420001",
            title: "Show HN: Fast &amp; Reliable SQLite WAL Benchmarks",
            url: "https://sqlite.example.org/wal-bench?utm_source=hn",
            points: 342,
            num_comments: 95,
            author: "db_eng",
            created_at: "2026-08-14T12:00:00Z",
          },
          {
            objectID: "420002",
            title: "Ask HN: Best WAL checkpoint settings?",
            url: "",
            points: 88,
            num_comments: 41,
            author: "ops_dev",
            created_at: "2026-08-10T09:00:00Z",
            story_text: "<p>Looking for <b>practical</b> production settings.</p>",
          },
        ],
      });
    },
  });

  assert.equal(hnRes.ok, true);
  assert.equal(hnRes.adapter, "hackernews");
  assert.equal(hnRes.results.length, 2);
  assert.equal(hnRes.results[0].url, "https://sqlite.example.org/wal-bench");
  assert.ok(hnRes.results[0].text.includes("342 points"));
  assert.equal(hnRes.results[1].url, "https://news.ycombinator.com/item?id=420002");
  assert.ok(hnRes.results[1].text.includes("practical production settings"));

  let seUrl = "";
  const seRes = await searchStackExchange({
    query: "Node.js TypeError fetch failed ECONNREFUSED",
    stackexchangeKey: "se-secret-999",
    fetchImpl: async (url) => {
      seUrl = String(url);
      return jsonResponse({
        items: [
          {
            title: "Fix Node.js &quot;TypeError: fetch failed&quot; ECONNREFUSED",
            link: "https://stackoverflow.com/questions/77777/fix-node-fetch-failed",
            score: 124,
            answer_count: 4,
            is_answered: true,
            accepted_answer_id: 88888,
            tags: ["node.js", "fetch"],
            last_activity_date: 1780000000,
          },
        ],
      });
    },
  });

  assert.equal(seRes.ok, true);
  assert.equal(seRes.adapter, "stackexchange");
  assert.ok(seUrl.includes("api.stackexchange.com/2.3/search/advanced"));
  assert.ok(seUrl.includes("key=se-secret-999"));
  assert.equal(seRes.results.length, 1);
  assert.ok(seRes.results[0].title.includes('"TypeError: fetch failed"'));
  assert.ok(seRes.results[0].text.includes("accepted_answer=yes"));

  // Ensure STACKEXCHANGE_KEY is redacted on thrown network errors
  const seErr = await searchStackExchange({
    query: "Node error",
    stackexchangeKey: "se-secret-999",
    fetchImpl: async () => {
      throw new Error("request failed for key=se-secret-999");
    },
  });
  assert.equal(seErr.ok, false);
  assert.ok(!seErr.error.includes("se-secret-999"));

  // Adapter selection triggers
  assert.ok(selectAdaptersForQuery("What did Hacker News say about SQLite WAL?", []).includes("hackernews"));
  assert.ok(selectAdaptersForQuery("How to fix Node.js TypeError ECONNREFUSED on Stack Overflow?", []).includes("stackexchange"));
});

test("searchCustomSources supports inline & file config, GET/POST, env headers, SSRF guards, and redaction", async () => {
  const seen = [];
  const customJson = JSON.stringify([
    {
      slug: "fred_macro",
      label: "FRED Series Search",
      url: "https://api.stlouisfed.org/fred/series/search?search_text={{query}}",
      headers: { "X-API-Key": "${FRED_TOKEN}" },
      resultsPath: "seriess",
      fields: { title: "title", url: "url", text: "notes", date: "last_updated" },
      matchKeywords: ["fred", "treasury"],
    },
    {
      slug: "blocked_internal",
      label: "Blocked SSRF Source",
      url: "http://127.0.0.1:9000/search?q={{query}}",
      alwaysRun: true,
      allowPrivateHost: false,
    },
    {
      slug: "internal_wiki",
      label: "Allowed Internal Wiki",
      url: "http://127.0.0.1:9000/api/search",
      method: "POST",
      headers: { Authorization: "Bearer ${WIKI_TOKEN}" },
      body: { q: "{{query}}", limit: 3 },
      resultsPath: "data.items",
      fields: { title: "name", url: "href", text: "excerpt", date: "updated" },
      matchKeywords: ["runbook", "oncall"],
      allowPrivateHost: true,
    },
    {
      slug: "missing_auth",
      label: "Missing Credential Source",
      url: "https://api.example.org/search?q={{query}}",
      headers: { Authorization: "Bearer ${UNSET_CUSTOM_SECRET}" },
      alwaysRun: true,
    },
  ]);

  const env = {
    FALCONET_CUSTOM_SOURCES: customJson,
    FRED_TOKEN: "fred-secret-123",
    WIKI_TOKEN: "wiki-secret-456",
  };

  // Redacted inspection must never contain secret values
  const inspected = await inspectCustomSources({ env });
  assert.equal(inspected.sources.length, 4);
  const inspectedStr = JSON.stringify(inspected);
  assert.ok(!inspectedStr.includes("fred-secret-123"));
  assert.ok(!inspectedStr.includes("wiki-secret-456"));

  const run = await searchCustomSources({
    query: "Check our oncall runbook and FRED treasury series",
    env,
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), method: init.method, headers: init.headers, body: init.body });
      if (String(url).includes("stlouisfed.org")) {
        return jsonResponse({
          seriess: [
            {
              title: "10-Year Treasury Constant Maturity Rate",
              url: "https://fred.stlouisfed.org/series/DGS10",
              notes: "Market Yield on U.S. Treasury Securities at 10-Year Constant Maturity.",
              last_updated: "2026-12-20",
            },
          ],
        });
      }
      if (String(url).includes("127.0.0.1:9000/api/search")) {
        return jsonResponse({
          data: {
            items: [
              {
                name: "Primary Oncall Runbook",
                href: "http://127.0.0.1:9000/docs/oncall",
                excerpt: "Escalate P1 database incidents to the storage lead within 15 minutes.",
                updated: "2026-12-18",
              },
            ],
          },
        });
      }
      return jsonResponse({});
    },
  });

  assert.equal(run.ok, true);
  // Only fred_macro and internal_wiki should actually invoke fetch; blocked_internal and missing_auth are blocked before fetch
  assert.equal(seen.length, 2);
  assert.equal(seen.find((c) => c.url.includes("stlouisfed.org")).headers["X-API-Key"], "fred-secret-123");
  const wikiCall = seen.find((c) => c.url.includes("127.0.0.1:9000/api/search"));
  assert.equal(wikiCall.method, "POST");
  assert.equal(wikiCall.headers.Authorization, "Bearer wiki-secret-456");
  assert.ok(JSON.parse(wikiCall.body).q.includes("oncall runbook"));

  assert.equal(run.results.length, 2);
  assert.ok(run.results.some((r) => r.provider === "custom:fred_macro" && r.url === "https://fred.stlouisfed.org/series/DGS10"));
  assert.ok(run.results.some((r) => r.provider === "custom:internal_wiki" && r.allowPrivateUrl === true));
  assert.ok(run.stats.some((s) => s.adapter === "custom:blocked_internal" && s.error?.startsWith("blocked_target:")));
  assert.ok(run.stats.some((s) => s.adapter === "custom:missing_auth" && s.error === "missing_env:UNSET_CUSTOM_SECRET"));

  // File-based loading via FALCONET_SOURCES_FILE
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "falconet-src-file-"));
  try {
    const srcFile = path.join(tmpDir, "falconet.sources.json");
    fs.writeFileSync(
      srcFile,
      JSON.stringify({
        sources: [
          {
            slug: "file_api",
            label: "File Defined API",
            url: "https://api.example.org/v1/query?q={{query}}",
            alwaysRun: true,
          },
        ],
      }),
      "utf8"
    );
    const fileInspect = await inspectCustomSources({ env: { FALCONET_SOURCES_FILE: srcFile } });
    assert.equal(fileInspect.sources.length, 1);
    assert.equal(fileInspect.sources[0].slug, "file_api");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("searchLocalDocs indexes nested markdown sections, filters noise, and integrates end-to-end in ask()", async () => {
  assert.deepEqual(parseLocalDocsDirs("C:\\docs\\a;D:\\notes\\b", "win32"), ["C:\\docs\\a", "D:\\notes\\b"]);
  assert.deepEqual(parseLocalDocsDirs("/srv/docs:/home/me/notes", "linux"), ["/srv/docs", "/home/me/notes"]);

  clearLocalDocsCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "falconet-local-docs-"));
  try {
    const runbooksDir = path.join(tmpDir, "runbooks");
    fs.mkdirSync(runbooksDir, { recursive: true });
    fs.writeFileSync(
      path.join(runbooksDir, "postgres-failover.md"),
      [
        "# Database Operations",
        "",
        "## Primary Failover Thresholds",
        "Automated Patroni failover triggers after 30 seconds of missed leader heartbeat.",
        "Always confirm replication lag is under 50 MB before promoting standby node pg-east-2.",
        "",
        "## Backup Retention",
        "Nightly pgBackRest snapshots are retained for 45 days in encrypted object storage.",
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpDir, "office-snacks.md"),
      "# Kitchen Inventory\n\nRestock sparkling water and espresso beans every Tuesday morning.\n",
      "utf8"
    );

    // 1. Direct local docs search returns matching section with local:// URL
    const hit = await searchLocalDocs({
      query: "Patroni failover leader heartbeat threshold pg-east-2",
      dirs: tmpDir,
    });
    assert.equal(hit.ok, true);
    assert.ok(hit.results.length >= 1);
    assert.equal(hit.results[0].origin, "local_docs");
    assert.ok(hit.results[0].url.startsWith("local://"));
    assert.ok(hit.results[0].url.includes("runbooks/postgres-failover.md"));
    assert.ok(hit.results[0].text.includes("30 seconds of missed leader heartbeat"));

    // 2. Irrelevant query returns zero local noise
    const miss = await searchLocalDocs({
      query: "Jupiter orbital eccentricity NASA planetary fact sheet",
      dirs: tmpDir,
    });
    assert.equal(miss.ok, true);
    assert.equal(miss.results.length, 0);

    // 3. Full ask() end-to-end with local_docs + custom HTTP source passes mergeAndDedupResults & quote verification
    const prevOr = process.env.OPENROUTER_API_KEY;
    const prevPar = process.env.PARALLEL_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.PARALLEL_API_KEY;
    try {
      const askRes = await ask({
        question: "What is our Patroni failover heartbeat threshold and standby node name?",
        mode: "instant",
        useL1: false,
        bypassCache: true,
        env: {
          OPENAI_API_KEY: "sk-oai-local-test",
          FALCONET_LLM_PROVIDER: "openai",
          FALCONET_SEARCH_PROVIDERS: "exa",
          FALCONET_LOCAL_DOCS_DIR: tmpDir,
        },
        fetchImpl: async (url) => {
          if (String(url).includes("api.openai.com/v1/chat/completions")) {
            return jsonResponse({
              model: "gpt-5.4-mini",
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      status: "answered",
                      direct_answer: "Automated Patroni failover triggers after 30 seconds of missed leader heartbeat; confirm lag is under 50 MB before promoting pg-east-2.",
                      key_facts: [
                        {
                          fact: "Patroni failover triggers after 30 seconds of missed leader heartbeat.",
                          source_id: "S1",
                          date: "2026-12-24",
                          verbatim_quote: "Automated Patroni failover triggers after 30 seconds of missed leader heartbeat.",
                        },
                      ],
                      warnings_or_obsolete: [],
                      follow_up: null,
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 300, completion_tokens: 80, total_tokens: 380 },
            });
          }
          return jsonResponse({ results: [] });
        },
      });

      assert.equal(askRes.ok, true);
      assert.equal(askRes.verified.status, "answered");
      assert.equal(askRes.verified.verification.quotes_verified, 1);
      assert.equal(askRes.verified.verification.grounded, true);
      assert.ok(askRes.telemetry.adapters_used.includes("local_docs"));
      assert.ok(askRes.verified.citations[0].url.startsWith("local://"));
    } finally {
      if (prevOr !== undefined) process.env.OPENROUTER_API_KEY = prevOr;
      if (prevPar !== undefined) process.env.PARALLEL_API_KEY = prevPar;
    }
  } finally {
    clearLocalDocsCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
