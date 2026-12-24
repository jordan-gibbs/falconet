/**
 * Concurrent Wide Fan-Out Orchestrator (`src/search/fanout.mjs`).
 *
 * Timeline design (overlapping RTTs for lightspeed latency + smart COGS optimization):
 *   t = 0ms:   Start concurrently (unless evergreen textbook pre-check defers web):
 *                (1) Decision Gate 1 (`liquid/d1.3-ultra` / `subq-snap-1.3`, ~180-250ms)
 *                (2) Trueground L1 verified cartridges (<5ms, $0.000)
 *                (3) Parallel `/v1/search` (`fast` mode, 5 orthogonal queries, $0.001)
 *                (4) Keenable web search: immediate in `dual`/`cheapest`/`deep`/no-Parallel/keyless,
 *                    or smartly deferred to t~220ms when Parallel + L1/adapters already cover the query.
 *   t ~ 220ms: Decision Gate 1 & L1 return!
 *                -> Evergreen textbook confirmed: short-circuit at zero web billing cost ($0.0004 total).
 *                -> Otherwise launch winning zero-key structured adapters (and smart Keenable if pure
 *                   blind recency-critical web query with zero L1 and zero structured adapters).
 *   t ~ 900ms: Everything converges -> canonical URL dedup -> authority-sorted candidate pool!
 */
import { routeQueryWithDecisions } from "../core/decisions.mjs";
import { defaultBreakers } from "../core/telemetry.mjs";
import { BENCHMARK_EXCLUDE_DOMAINS, canonicalUrlKey, isBenchmarkLeakItem, scoreSourceAuthority, todayUtcIso } from "../core/utils.mjs";
import { searchCustomSources } from "../adapters/custom_sources.mjs";
import { runSelectedAdapters, selectAdaptersForQuery } from "../adapters/index.mjs";
import { searchLocalDocs } from "../adapters/local_docs.mjs";
import { searchTruegroundL1 } from "../adapters/trueground_l1.mjs";
import { keenableSearch } from "./keenable.mjs";
import { parallelSearch } from "./parallel.mjs";
import { parseSearchProvidersList, runExtraSearchProviders } from "./providers.mjs";

const EVERGREEN_DISQUALIFY_YEAR_RE = /\b(?:19\d{2}|20\d{2}|fy\s*\d{2,4}|q[1-4]\s*20\d{2})\b/i;

const EVERGREEN_DISQUALIFY_CUES_RE =
  /\b(?:latest|today|current|currently|right\s+now|recent|recently|newest|upcoming|this\s+year|last\s+year|as\s+of|still\s+(?:supported|maintained|active|free|available|alive|recommended|valid|required|works?)|anymore|breaking\s+changes?|pricing\s+changes?|api\s+changes?|policy\s+changes?|recent\s+changes?|updated?|updates|release[ds]?|roadmap|status|sunset|deprecat\w*|shutdown|shut\s+down|discontinu\w*|migrat\w*|replac\w*|pricing|prices?|priced|per\s+million|per\s+request|dollars?|usd|monthly\s+cost|cloud\s+cost|api\s+cost|hosting\s+cost|token\s+cost|fees?|billing|tiers?|quotas?|rate\s+limits?|quota\s+limits?|token\s+limits?|size\s+limits?|storage\s+limits?|usage\s+limits?|api\s+limits?|free\s+tier|plans?|subscription|revenue|earnings|income|eps|10-k|10-q|8-k|sec|edgar|filing|stock|market\s+cap|acquir\w*|acquisition|merger|ipo|valuation|law|laws|statute|regulation|final\s+rule|proposed\s+rule|agency\s+rule|federal\s+rule|sec\s+rule|ftc\s+rule|effective\s+date|deadline|cfr|court|lawsuit|ruling|compliant|compliance|hipaa|gdpr|soc\s*2|fda|clinical\s+trial|nct\d+|drug|recall|gdp|inflation|cpi|debt|treasury|apis?|sdks?|clis?|endpoints?|versions?|v\d+(?:\.\d+)*|cve-\d+|ghsa-|pysec-|rustsec-|vulnerabilit\w*|advisory|npm|pypi|crates(?:\.io)?|cargo|pip|github|repo|repository|packages?|libraries|frameworks?|benchmarks?|leaderboard|sota|ai\s+models?|llm\s+models?|foundation\s+models?|language\s+models?|embedding\s+models?|frontier\s+models?|llms?|open-weight|weights|checkpoints?|context\s+window|new\s+(?:release|version|feature|api|model|pricing|rule|law|standard|policy|update|framework|library|tool)|should\s+we|we're|we\s+are\s+(?:building|planning|choosing|migrating|launching|starting)|our\s+(?:app|stack|team|company|startup|production)|production\s+stack|best\s+tool|vendors?|providers?|saas|startup|company|companies)\b/i;

const EVERGREEN_DISQUALIFY_TECH_IDENT_RE =
  /`[^`]+`|\b[a-z]+_[a-z0-9_]{2,}\b|@[a-z0-9._-]+\/[a-z0-9._-]+|https?:\/\/|\b[a-z0-9-]+\.(?:com|io|ai|dev|org|gov|edu|net|co|app|cloud|gg|xyz|js|ts|py|rs)\b|\$\d/i;

const EVERGREEN_DISQUALIFY_VENDORS_RE =
  /\b(?:openai|anthropic|claude|gpt|chatgpt|gemini|google|deepmind|meta|llama|mistral|deepseek|qwen|cohere|xai|grok|perplexity|nvidia|amd|intel|arm|apple|microsoft|azure|aws|amazon|cloudflare|vercel|netlify|render|heroku|fly\.io|supabase|firebase|neon|planetscale|turso|upstash|cockroachdb|mongodb|redis|valkey|postgres(?:ql)?|mysql|mariadb|sqlite|oracle|snowflake|databricks|clickhouse|duckdb|rocksdb|innodb|leveldb|wiredtiger|cassandra|dynamodb|scylladb|bigtable|spanner|foundationdb|etcd|consul|zookeeper|tikv|pebble|lmdb|kafka|rabbitmq|nats|stripe|lemon\s+squeezy|paddle|clerk|auth0|okta|workos|twilio|livekit|cartesia|elevenlabs|deepgram|assemblyai|hugging\s*face|langchain|llamaindex|cursor|windsurf|replit|gitlab|bitbucket|docker|kubernetes|k8s|terraform|react|next\.?js|vue|svelte|angular|tailwind|prisma|drizzle|bun|deno|node\.?js|python|rust|golang|typescript|swift|kotlin|pytorch|tensorflow|jax|vllm|sglang|ollama|modernbert|bert|keenable|parallel|openrouter|trueground|salesforce|shopify|uber|airbnb|netflix|tesla|boeing|pfizer|linux|windows|macos|android|ios)\b/i;

const EVERGREEN_CAMEL_ALLOWED_RE =
  /^(?:QuickSort|MergeSort|HeapSort|TimSort|SkipList|HashMap|HashSet|TreeMap|LinkedList|ArrayList|MapReduce|BigO|NPComplete|NPHard|BTree|BPlusTree|LSMTree|TwoPhase|ReadCommitted|RepeatableRead|SnapshotIsolation|WriteAhead)$/i;

const EVERGREEN_TEXTBOOK_PROMPT_RE =
  /\b(?:explain|compare|contrast|derive|prove|define|describe|what\s+is|what\s+are|how\s+does|how\s+do|why\s+does|why\s+do|difference\s+between|tradeoffs?|trade-offs?|vs\.?|versus|walk\s+through|time\s+complexity|space\s+complexity|asymptotic\s+complexity|complexity\s+of|big-?o)\b/i;

const EVERGREEN_TEXTBOOK_TOPICS_RE =
  /\b(?:b-?trees?|b\+-?trees?|lsm-?trees?|log-structured\s+merge|red-black\s+trees?|avl\s+trees?|skip\s+lists?|bloom\s+filters?|merkle\s+trees?|tries?|radix\s+trees?|hash\s+tables?|consistent\s+hashing|open\s+addressing|separate\s+chaining|cuckoo\s+hashing|disjoint\s+set|union-find|segment\s+trees?|fenwick\s+trees?|binary\s+indexed\s+trees?|suffix\s+(?:trees?|arrays?)|priority\s+queues?|binary\s+heaps?|fibonacci\s+heaps?|linked\s+lists?|ring\s+buffers?|write-ahead\s+log(?:ging)?|dijkstra(?:'s)?|bellman-?ford|floyd-?warshall|a\*\s+search|kruskal(?:'s)?|prim(?:'s)?\s+algorithm|topological\s+sort|tarjan(?:'s)?|kosaraju(?:'s)?|quicksort|quick\s+sort|mergesort|merge\s+sort|heapsort|heap\s+sort|radix\s+sort|counting\s+sort|timsort|binary\s+search|kmp|knuth-morris-pratt|rabin-karp|boyer-moore|aho-corasick|huffman\s+coding|dynamic\s+programming|memoization|tabulation|greedy\s+algorithms?|divide\s+and\s+conquer|backtracking|branch\s+and\s+bound|amortized\s+(?:analysis|complexity|cost)|master\s+theorem|big-?o\b|asymptotic\s+complexity|np-complete|np-hard|p\s+vs\.?\s+np|halting\s+problem|turing\s+machine|context-free\s+grammar|finite\s+automaton|dfa\s+vs\.?\s+nfa|bfs\s+vs\.?\s+dfs|breadth-first|depth-first|minimum\s+spanning\s+tree|shortest\s+path|max\s+flow|min\s+cut|ford-fulkerson|tcp\s+(?:3-way|three-way)?\s*handshake|tcp\s+congestion|tcp\s+vs\.?\s+udp|sliding\s+window|cap\s+theorem|pacelc|acid\s+(?:isolation|properties|transactions?)|isolation\s+levels?|serializab(?:ility|le)|snapshot\s+isolation|phantom\s+reads?|mvcc|two-phase\s+(?:commit|locking)|2pc|2pl|raft\s+(?:vs\.?\s+paxos|consensus)|paxos|byzantine\s+fault|vector\s+clocks?|lamport\s+(?:clocks?|timestamps?)|virtual\s+memory|page\s+tables?|cache\s+coherenc\w*|mesi\s+protocol|deadlocks?|mutex(?:es)?\s+vs\.?\s+semaphores?|spinlocks?|lock-free|wait-free|compare-and-swap|memory\s+barriers?|branch\s+prediction|garbage\s+collection|mark-and-sweep|bayes(?:'s|')?\s+theorem|central\s+limit\s+theorem|law\s+of\s+large\s+numbers|markov\s+chains?|eigenvalues?|eigenvectors?|singular\s+value\s+decomposition|fourier\s+transform|laplace\s+transform|gradient\s+descent|lagrange\s+multipliers?|cauchy-schwarz|jensen(?:'s)?\s+inequality|shannon\s+entropy|kl\s+divergence|cross-entropy|pigeonhole\s+principle|mathematical\s+induction|modular\s+arithmetic|euclidean\s+algorithm|chinese\s+remainder|fermat(?:'s)?\s+little|diffie-hellman)\b/i;

/**
 * Ultra-fast (<1ms) pre-check heuristic for obvious timeless CS/math textbook prompts.
 * Returns true ONLY when the prompt asks about classic timeless CS/math theory and
 * contains zero years, zero recency/pricing/version/API/CVE/legal cues, and zero commercial vendors.
 */
export function isLikelyEvergreenTextbook(question) {
  const s = String(question || "").replace(/\s+/g, " ").trim();
  if (s.length < 8 || s.length > 320) return false;
  if (EVERGREEN_DISQUALIFY_YEAR_RE.test(s)) return false;
  if (EVERGREEN_DISQUALIFY_CUES_RE.test(s)) return false;
  if (EVERGREEN_DISQUALIFY_TECH_IDENT_RE.test(s)) return false;
  if (EVERGREEN_DISQUALIFY_VENDORS_RE.test(s)) return false;
  for (const m of s.matchAll(/\b([A-Za-z]*[a-z][A-Z][A-Za-z0-9]*)\b/g)) {
    if (!EVERGREEN_CAMEL_ALLOWED_RE.test(m[1])) return false;
  }
  return EVERGREEN_TEXTBOOK_PROMPT_RE.test(s) && EVERGREEN_TEXTBOOK_TOPICS_RE.test(s);
}

/**
 * Extracts distinct named products, APIs, identifiers, or proper-noun clauses from a compound prompt
 * so multi-entity questions (e.g. "Lemon Squeezy or Clerk Billing", "LiveKit, Cartesia, ElevenLabs",
 * "computer_20251124 and OpenAI Operator") get dedicated sub-queries in Hop 1.
 */
function extractEntityClauses(raw) {
  const s = String(raw || "");
  const entities = [];
  const seen = new Set();
  const push = (val) => {
    const clean = String(val || "").replace(/^[\s"'`(]+|[\s"'`),.:;!?]+$/g, "").trim();
    if (!clean || clean.length < 3 || clean.length > 52) return;
    if (/^(?:We|Our|The|This|That|These|Those|How|What|When|Where|Which|Who|Why|Should|Would|Could|Does|Are|Is|Was|Were|In|On|For|With|From|Note|Yes|No|Good|Also|First|Second)$/i.test(clean)) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    entities.push(clean);
  };

  // 1. Backticked / snake_case / scoped technical identifiers (`computer_20251124`, `@clerk/clerk-react`)
  for (const m of s.matchAll(/`([^`]{3,50})`|\b([a-z]+_[a-z0-9_]{3,40})\b|(@[a-z0-9._-]+\/[a-z0-9._-]+)/gi)) {
    push(m[1] || m[2] || m[3]);
  }
  // 2. Proper-noun multi-word or CamelCase brand/product names (e.g. "Lemon Squeezy", "Clerk Billing", "Cloudflare D1", "OpenAI Operator", "LiveKit", "ElevenLabs", "PostgreSQL 14")
  for (const m of s.matchAll(/\b([A-Z][a-zA-Z0-9.+-]*(?:\s+(?:[A-Z][a-zA-Z0-9.+-]*|\d+(?:\.\d+)?|v\d+)){0,2})\b/g)) {
    const cand = m[1].trim();
    if (cand.length >= 4 && !/^(?:United States|Should|Does|Will|Good)$/i.test(cand)) {
      push(cand);
    }
  }
  return entities.slice(0, 5);
}

/**
 * Generates up to 5 compact orthogonal keyword queries for Parallel's multi-query array
 * (zero LLM cost, <1ms; all 5 ride inside ONE $0.001 Parallel call!) and 2-3 focused
 * queries for concurrent Keenable fan-out.
 */
export function buildWideWebQueries(question, todayIso = todayUtcIso()) {
  const raw = String(question || "").replace(/\s+/g, " ").trim();
  if (!raw) return [];
  const year = todayIso.slice(0, 4);

  const stripped = raw
    .replace(/\b(what|when|where|which|who|how|why|does|do|did|is|are|was|were|should|would|could|can|we|our|my|i|you|please|tell|me|explain|compare|between|about|currently|today|right|now|need|want|to|know|the|a|an|of|in|on|for|with|and|or|if|that|this|we're|planning|starting|building|designing|launching|choosing|debating|whether|good|plan|solid|long-term|bet)\b/gi, " ")
    .replace(/[?!.,;:"'()[\]{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const entities = extractEntityClauses(raw);
  const queries = [];
  const addQ = (q) => {
    const clean = String(q || "").replace(/\s+/g, " ").trim().slice(0, 190);
    if (clean.length >= 6 && !queries.some((x) => x.toLowerCase() === clean.toLowerCase())) {
      queries.push(clean);
    }
  };

  // Q1: Concise high-signal stripped query with current year (much sharper than raw 50-word paragraph!)
  if (stripped.length >= 12) {
    const hasYear = /\b20[23]\d\b/.test(stripped);
    addQ(hasYear ? stripped : `${stripped.slice(0, 155)} ${year}`);
  }
  // Q2: Exact raw question (truncated cleanly)
  addQ(raw.slice(0, 190));

  // Q3-Q4: Per-entity status / pricing / deprecation / update sub-queries when 2+ entities exist
  const hasChangeHint = /\b(pricing|price|cost|limit|quota|deprecat|sunset|shut|acquir|rule|effective|deadline|statute|version|release|cve|api|billing|fallback|turn|context|tier|standard|independent|compliant|migration|modernbert|pdf|video|token)\b/i.test(raw);
  if (entities.length >= 2) {
    const suffix = hasChangeHint ? `changes pricing deprecation status ${year}` : `${year}`;
    addQ(`${entities[0]} ${entities[1]} ${suffix}`);
    if (entities.length >= 3) {
      addQ(`${entities[2]} ${entities[3] || ""} ${suffix}`);
    } else {
      addQ(`${entities[1]} ${hasChangeHint ? "pricing limits status" : ""} ${year}`);
    }
  } else if (entities.length === 1 && hasChangeHint) {
    addQ(`${entities[0]} deprecated shutdown pricing limits changes ${year}`);
  }

  // Q5: Paradigm / replacement / benchmark check for technical architecture questions
  if (/\b(classify|classification|calibrated|probabilit|gating|routing|triage|sub-\d+ms|should\s+we\s+.*\s+or\s+)\b/i.test(raw) && stripped.length >= 10) {
    addQ(`${stripped.slice(0, 120)} new model API alternative ${year}`);
  } else if (hasChangeHint && stripped.length >= 10) {
    addQ(`${stripped.slice(0, 125)} latest replacement alternatives ${year}`);
  }

  return queries.slice(0, 5);
}

/**
 * Deduplicate and merge results from Keenable, Parallel, and structured adapters.
 * When both Keenable and Parallel hit the same canonical URL, keep the richer text
 * and note dual-index corroboration!
 */
function resolveDedupKey(item) {
  if (!item?.url) return "";
  if (item.origin === "local_docs" && String(item.url).startsWith("local://")) {
    return String(item.url).toLowerCase();
  }
  if (item.allowPrivateUrl === true && /^https?:\/\//i.test(String(item.url))) {
    try {
      const u = new URL(String(item.url));
      return `${u.origin}${u.pathname.replace(/\/+$/, "") || "/"}${u.search}`.toLowerCase();
    } catch {
      return "";
    }
  }
  return canonicalUrlKey(item.url);
}

export function mergeAndDedupResults(rawItems) {
  const byKey = new Map();
  const ordered = [];

  for (const item of rawItems || []) {
    if (!item?.url || !item?.text) continue;
    const key = resolveDedupKey(item);
    if (!key) continue;

    if (byKey.has(key)) {
      const existing = byKey.get(key);
      // Prefer structured over web, or longer richer snippet; record dual corroboration
      if (item.origin === "structured" && existing.origin !== "structured") {
        existing.origin = "structured";
        existing.authority = Math.max(existing.authority || 0, item.authority || 4.5);
      }
      if (String(item.text).length > String(existing.text).length * 1.15) {
        existing.text = item.text;
      }
      if (!existing.published_at && item.published_at) {
        existing.published_at = item.published_at;
      }
      const provs = new Set([...(existing.providers || [existing.provider]), item.provider].filter(Boolean));
      existing.providers = [...provs];
      existing.corroborated = provs.size >= 2;
      continue;
    }

    const normalized = {
      ...item,
      authority: Number(item.authority || scoreSourceAuthority(item)),
      providers: [item.provider].filter(Boolean),
      corroborated: false,
    };
    byKey.set(key, normalized);
    ordered.push(normalized);
  }

  // Sort structured primary & corroborated authoritative sources first
  ordered.sort((a, b) => {
    const scoreA = (a.authority || 2) + (a.corroborated ? 0.5 : 0);
    const scoreB = (b.authority || 2) + (b.corroborated ? 0.5 : 0);
    return scoreB - scoreA;
  });

  return ordered;
}

export async function wideFanOut({
  question,
  keys,
  mode = "auto",
  includeWeb = true,
  useL1 = true,
  explicitAdapters = [],
  useDecisions = true,
  webStrategy = "",
  keenableMode = "realtime",
  parallelMode = "fast",
  webMaxResults = 9,
  timeoutMs = 5500,
  env = null,
  fetchImpl = fetch,
}) {
  const t0 = performance.now();
  const todayIso = todayUtcIso();
  const wideQueries = buildWideWebQueries(question, todayIso);
  const rawStrategy = String(webStrategy || keys.webStrategy || "smart").toLowerCase();
  const effectiveStrategy = ["smart", "dual", "cheapest"].includes(rawStrategy) ? rawStrategy : "smart";
  const explicitProviders = parseSearchProvidersList(keys?.searchProviders);
  const hasExplicitProviders = explicitProviders.length > 0;
  const allowParallel = !hasExplicitProviders || explicitProviders.includes("parallel");
  const allowKeenable = !hasExplicitProviders || explicitProviders.includes("keenable");

  // Instant <5ms Trueground L1 cartridge check (zero network in Node, edge-cached in Workers, $0.000)
  const l1Promise = useL1
    ? searchTruegroundL1({ query: question, maxCards: 6, env, fetchImpl })
    : Promise.resolve({ ok: true, adapter: "trueground_l1", results: [], elapsed_ms: 0 });

  // Local Markdown/Docs folder search (when FALCONET_LOCAL_DOCS_DIR is set; cleanly no-ops when unset or on Workers)
  const explicitSet = new Set((explicitAdapters || []).map((s) => String(s || "").trim().toLowerCase()));
  const shouldRunLocalDocs =
    Boolean(keys.localDocsDir) && (explicitSet.size === 0 || explicitSet.has("local_docs"));
  const localDocsPromise = shouldRunLocalDocs
    ? searchLocalDocs({ query: question, dirs: keys.localDocsDir, maxResults: 5, env })
    : Promise.resolve({ ok: true, adapter: "local_docs", results: [], elapsed_ms: 0, skipped: "not_configured" });

  // Declarative custom HTTP/JSON sources (FALCONET_CUSTOM_SOURCES / falconet.sources.json)
  const customSourcesPromise = searchCustomSources({
    query: question,
    explicitSlugs: explicitAdapters,
    env,
    timeoutMs: Math.min(timeoutMs, 3500),
    fetchImpl,
  });

  // Decision Gate 1 (~180-250ms via System-1 Decision Models, optional LLM mode, or <1ms local heuristic)
  const decisionPromise =
    useDecisions && explicitAdapters.length === 0
      ? routeQueryWithDecisions({
          question,
          todayIso,
          keys,
          timeoutMs: 1600,
          fetchImpl,
        })
      : Promise.resolve({
          ok: false,
          needs_web: true,
          recency_critical: true,
          depth: mode === "instant" ? "instant" : "standard",
          lanes: [],
          elapsed_ms: 0,
          cost_usd: 0,
        });

  const launchParallel = (
    pMode = parallelMode,
    pMax = Math.max(10, webMaxResults),
    pTimeout = Math.min(timeoutMs, 4800)
  ) => {
    if (!includeWeb) {
      return Promise.resolve({ ok: false, provider: "parallel", results: [], elapsed_ms: 0, cost_usd: 0, skipped: true });
    }
    if (!allowParallel) {
      return Promise.resolve({
        ok: false,
        provider: "parallel",
        results: [],
        elapsed_ms: 0,
        cost_usd: 0,
        skipped: "excluded_by_provider_list",
      });
    }
    if (!keys.parallelKey) {
      return Promise.resolve({ ok: false, provider: "parallel", results: [], elapsed_ms: 0, cost_usd: 0, skipped: true });
    }
    if (!defaultBreakers.canCall("parallel")) {
      return Promise.resolve({
        ok: false,
        provider: "parallel",
        results: [],
        elapsed_ms: 0,
        cost_usd: 0,
        skipped: "circuit_open",
        error: "circuit_open",
      });
    }
    const excludeDomains = keys.blockBenchmarkLeaks ? BENCHMARK_EXCLUDE_DOMAINS : null;
    return parallelSearch({
      queries: wideQueries,
      objective: String(question || "").slice(0, 480),
      apiKey: keys.parallelKey,
      mode: pMode,
      maxResults: pMax,
      maxCharsPerResult: 2400,
      excludeDomains,
      timeoutMs: pTimeout,
      fetchImpl,
    }).then((res) => {
      if (res.ok) defaultBreakers.recordSuccess("parallel");
      else defaultBreakers.recordFailure("parallel", res.error || `http_${res.status || "err"}`);
      return res;
    });
  };

  const launchKeenable = ({ forceKeyless = false, preferKeyless = false } = {}) => {
    if (!includeWeb) {
      return Promise.resolve({ ok: true, provider: "keenable", results: [], elapsed_ms: 0, cost_usd: 0, skipped: true });
    }
    if (!allowKeenable) {
      return Promise.resolve({
        ok: false,
        provider: "keenable",
        results: [],
        elapsed_ms: 0,
        cost_usd: 0,
        skipped: "excluded_by_provider_list",
      });
    }
    if (!defaultBreakers.canCall("keenable")) {
      return Promise.resolve({
        ok: false,
        provider: "keenable",
        results: [],
        elapsed_ms: 0,
        cost_usd: 0,
        skipped: "circuit_open",
        error: "circuit_open",
      });
    }
    const apiKeyToUse = forceKeyless ? "" : (keys.keenableKey || "");
    const keenableQueries =
      (mode === "deep" || !allowParallel || !keys.parallelKey) && wideQueries.length >= 3
        ? [wideQueries[0], wideQueries[2]]
        : [wideQueries[0] || question];

    const excludeDomains = keys.blockBenchmarkLeaks ? BENCHMARK_EXCLUDE_DOMAINS : null;
    return Promise.all(
      keenableQueries.map((kq) =>
        keenableSearch({
          query: kq,
          apiKey: apiKeyToUse,
          preferKeyless,
          mode: keenableMode,
          maxResults: Math.max(6, Math.min(10, webMaxResults)),
          snippetMaxLength: 1900,
          excludeDomains,
          timeoutMs: Math.min(timeoutMs, 3800),
          fetchImpl,
        })
      )
    ).then((runs) => {
      const ok = runs.some((r) => r.ok);
      if (ok) defaultBreakers.recordSuccess("keenable");
      else defaultBreakers.recordFailure("keenable", runs[0]?.error || "keenable_failed");
      return {
        ok,
        provider: "keenable",
        keyless: runs.every((r) => r.keyless),
        results: runs.flatMap((r) => r.results || []),
        elapsed_ms: Math.max(...runs.map((r) => r.elapsed_ms || 0), 0),
        cost_usd: runs.reduce((a, r) => a + Number(r.cost_usd || 0), 0),
        ...(ok ? {} : { error: runs[0]?.error }),
      };
    });
  };

  const launchExtraProviders = () => {
    if (!includeWeb) {
      return Promise.resolve({ results: [], stats: [], cost_usd: 0 });
    }
    const excludeDomains = keys.blockBenchmarkLeaks ? BENCHMARK_EXCLUDE_DOMAINS : null;
    return runExtraSearchProviders({
      queries: wideQueries.length ? wideQueries : [question],
      objective: String(question || "").slice(0, 480),
      keys,
      mode,
      maxResults: Math.max(6, Math.min(10, webMaxResults)),
      excludeDomains,
      timeoutMs: Math.min(timeoutMs, 4800),
      fetchImpl,
    });
  };

  // Evergreen textbook pre-check: wait for Gate 1 (~220ms or <1ms heuristic) before firing web search so timeless
  // CS/math prompts incur zero wasted web billing!
  const deferWebForEvergreen =
    includeWeb &&
    useDecisions &&
    explicitAdapters.length === 0 &&
    isLikelyEvergreenTextbook(question);

  const parallelAvailable = Boolean(includeWeb && allowParallel && keys.parallelKey && defaultBreakers.canCall("parallel"));
  const hasAuthKeenable = Boolean(keys.keenableKey);

  let parallelPromise = null;
  let keenablePromise = null;
  let extraProvidersPromise = null;

  if (!deferWebForEvergreen) {
    parallelPromise = launchParallel();
    if (!includeWeb) {
      keenablePromise = Promise.resolve({ ok: true, provider: "keenable", results: [], elapsed_ms: 0, cost_usd: 0, skipped: true });
    } else if (!allowKeenable) {
      keenablePromise = Promise.resolve({
        ok: false,
        provider: "keenable",
        results: [],
        elapsed_ms: 0,
        cost_usd: 0,
        skipped: "excluded_by_provider_list",
      });
    } else if (effectiveStrategy === "dual") {
      keenablePromise = launchKeenable({ forceKeyless: false });
    } else if (effectiveStrategy === "cheapest") {
      keenablePromise = launchKeenable({ forceKeyless: true });
    } else {
      // "smart" strategy: fire dual-index concurrently at t=0ms! Prefer free keyless /public ($0) with
      // automatic paid auth failover on 429; only force paid directly if Parallel is unavailable.
      const usePaidDirectly = !parallelAvailable;
      keenablePromise = launchKeenable({ forceKeyless: false, preferKeyless: !usePaidDirectly });
    }
    extraProvidersPromise = launchExtraProviders();
  }

  // Wait for Decision Gate 1 (~220-450ms), L1 (<5ms), and Local Docs first!
  const [route, l1Res, localDocsRes] = await Promise.all([decisionPromise, l1Promise, localDocsPromise]);
  const rawAdapters = selectAdaptersForQuery(question, route.lanes, explicitAdapters);
  const selectedAdapters = keys.blockBenchmarkLeaks
    ? rawAdapters.filter((s) => s !== "huggingface")
    : rawAdapters;

  // Instant evergreen short-circuit: do NOT wait for web searches on settled CS/math textbook queries!
  const hasLocalDocsHits = (localDocsRes?.results || []).length > 0;
  const isEvergreenDirect =
    route?.ok &&
    route.probs?.needs_web < 0.30 &&
    route.probs?.recency_critical < 0.30 &&
    selectedAdapters.length === 0 &&
    explicitAdapters.length === 0 &&
    !hasLocalDocsHits;

  if (isEvergreenDirect) {
    // Let any speculative in-flight promises settle cleanly in background without unhandled rejections
    if (keenablePromise) keenablePromise.catch(() => {});
    if (parallelPromise) parallelPromise.catch(() => {});
    if (extraProvidersPromise) extraProvidersPromise.catch(() => {});
    if (customSourcesPromise) customSourcesPromise.catch(() => {});
    return {
      todayIso,
      route,
      evergreenDirect: true,
      selectedAdapters: [],
      results: [],
      telemetry: {
        elapsed_ms: Math.round(performance.now() - t0),
        decision_gate1_ms: route.elapsed_ms || 0,
        decision_gate1_model: route.model || null,
        web_strategy: effectiveStrategy,
        evergreen_deferred_web: deferWebForEvergreen,
        keenable: {
          ok: true,
          hits: 0,
          ms: 0,
          skipped: deferWebForEvergreen ? "evergreen_precheck" : "evergreen_short_circuit",
          cost_usd: 0,
        },
        parallel: {
          ok: true,
          hits: 0,
          ms: 0,
          skipped: deferWebForEvergreen ? "evergreen_precheck" : "evergreen_short_circuit",
          cost_usd: 0,
        },
        search_providers: [],
        adapters: [],
        l1_hits: 0,
        raw_total_hits: 0,
        deduped_hits: 0,
        cost_usd: Number((route.cost_usd || 0).toFixed(6)),
      },
    };
  }

  // If evergreen pre-check deferred web search and Gate 1 disagreed, launch web search immediately
  if (!parallelPromise) {
    parallelPromise = launchParallel();
  }
  if (!keenablePromise) {
    if (!includeWeb) {
      keenablePromise = Promise.resolve({ ok: true, provider: "keenable", results: [], elapsed_ms: 0, cost_usd: 0, skipped: true });
    } else if (!allowKeenable) {
      keenablePromise = Promise.resolve({
        ok: false,
        provider: "keenable",
        results: [],
        elapsed_ms: 0,
        cost_usd: 0,
        skipped: "excluded_by_provider_list",
      });
    } else if (effectiveStrategy === "dual") {
      keenablePromise = launchKeenable({ forceKeyless: false });
    } else if (effectiveStrategy === "cheapest") {
      keenablePromise = launchKeenable({ forceKeyless: true });
    } else {
      const usePaidDirectly = !parallelAvailable;
      keenablePromise = launchKeenable({ forceKeyless: false, preferKeyless: !usePaidDirectly });
    }
  }
  if (!extraProvidersPromise) {
    extraProvidersPromise = launchExtraProviders();
  }

  // Launch winning structured adapters immediately at t~220-450ms with tight deadline
  const maxLaneProb = Math.max(
    0,
    ...(route.lanes || []).map((l) => Number(route.probs?.[l] || 0))
  );
  const adapterTimeout = explicitAdapters.length > 0 || maxLaneProb >= 0.72 ? 2600 : 1500;
  const adaptersPromise = selectedAdapters.length
    ? runSelectedAdapters({
        query: question,
        slugs: selectedAdapters,
        keys,
        timeoutMs: adapterTimeout,
        fetchImpl,
      })
    : Promise.resolve({ results: [], stats: [] });

  let [keenRes, parRes, adaptRes, extraRes, customRes] = await Promise.all([
    keenablePromise,
    parallelPromise,
    adaptersPromise,
    extraProvidersPromise,
    customSourcesPromise,
  ]);

  // Automatic smart fallback: if Keenable was skipped in "smart" mode and Parallel failed or returned <4 hits, fire Keenable now
  if (
    includeWeb &&
    allowKeenable &&
    effectiveStrategy === "smart" &&
    keenRes.skipped === "smart_deferred_sufficient" &&
    (!parRes.ok || (parRes.results || []).length < 4)
  ) {
    keenRes = await launchKeenable({ forceKeyless: !hasAuthKeenable });
  }

  // Resilient failover: if Keenable failed completely and Parallel was skipped/failed, retry Parallel `fast`
  if (
    includeWeb &&
    allowParallel &&
    !keenRes.ok &&
    (!parRes.ok || (parRes.results || []).length === 0) &&
    keys.parallelKey &&
    (parRes.skipped || parallelMode !== "fast" || parRes.error === "timeout")
  ) {
    parRes = await launchParallel("fast", 10, 5000);
  }

  const l1Items = l1Res.results || [];
  const localDocsItems = localDocsRes?.results || [];
  const customItems = customRes?.results || [];
  const extraItems = extraRes?.results || [];
  const rawPool = [
    ...localDocsItems,
    ...l1Items,
    ...customItems,
    ...(adaptRes.results || []),
    ...(parRes.results || []),
    ...(keenRes.results || []),
    ...extraItems,
  ];
  let leaksBlocked = 0;
  const cleanPool = keys.blockBenchmarkLeaks
    ? rawPool.filter((item) => {
        if (isBenchmarkLeakItem(item)) {
          leaksBlocked++;
          return false;
        }
        return true;
      })
    : rawPool;
  const merged = mergeAndDedupResults(cleanPool);

  const retrievalCostUsd =
    Number(route.cost_usd || 0) +
    Number(keenRes.cost_usd || 0) +
    Number(parRes.cost_usd || 0) +
    Number(extraRes?.cost_usd || 0);

  return {
    todayIso,
    route,
    evergreenDirect: false,
    selectedAdapters: [
      ...(localDocsItems.length ? ["local_docs"] : []),
      ...(l1Items.length ? ["trueground_l1"] : []),
      ...(customRes?.stats || []).filter((s) => s.hits > 0).map((s) => s.adapter),
      ...selectedAdapters,
    ],
    results: merged,
    telemetry: {
      elapsed_ms: Math.round(performance.now() - t0),
      decision_gate1_ms: route.elapsed_ms || 0,
      decision_gate1_model: route.model || null,
      web_strategy: effectiveStrategy,
      keenable: {
        ok: keenRes.ok,
        hits: (keenRes.results || []).length,
        ms: keenRes.elapsed_ms || 0,
        keyless: Boolean(keenRes.keyless),
        cost_usd: keenRes.cost_usd || 0,
        ...(keenRes.skipped ? { skipped: keenRes.skipped } : {}),
        ...(keenRes.error ? { error: keenRes.error } : {}),
      },
      parallel: {
        ok: parRes.ok,
        hits: (parRes.results || []).length,
        ms: parRes.elapsed_ms || 0,
        cost_usd: parRes.cost_usd || 0,
        ...(parRes.skipped ? { skipped: parRes.skipped } : {}),
        ...(parRes.error ? { error: parRes.error } : {}),
      },
      search_providers: extraRes?.stats || [],
      adapters: [
        ...(localDocsItems.length ? [{ adapter: "local_docs", ok: true, hits: localDocsItems.length, elapsed_ms: localDocsRes.elapsed_ms || 0 }] : []),
        ...(l1Items.length ? [{ adapter: "trueground_l1", ok: true, hits: l1Items.length, elapsed_ms: l1Res.elapsed_ms || 0, leaves: l1Res.leaves }] : []),
        ...(customRes?.stats || []),
        ...(adaptRes.stats || []),
      ],
      l1_hits: l1Items.length,
      local_docs_hits: localDocsItems.length,
      custom_sources_hits: customItems.length,
      leaks_blocked: leaksBlocked,
      raw_total_hits:
        localDocsItems.length +
        l1Items.length +
        customItems.length +
        (adaptRes.results || []).length +
        (parRes.results || []).length +
        (keenRes.results || []).length +
        extraItems.length,
      deduped_hits: merged.length,
      cost_usd: Number(retrievalCostUsd.toFixed(6)),
    },
  };
}
