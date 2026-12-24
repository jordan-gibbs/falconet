/**
 * Zero-Dependency Local Markdown / Docs Folder Adapter (`src/adapters/local_docs.mjs`).
 *
 * Configured via `FALCONET_LOCAL_DOCS_DIR` (supports one or multiple directories).
 * Builds an in-memory section-level BM25 index over `.md`, `.mdx`, `.txt`, and `.rst`
 * files (plus `.json` only when `FALCONET_LOCAL_DOCS_JSON=1`) so agents can search a
 * local docs repo, runbooks folder, or Obsidian vault alongside live web search in
 * Node >= 20 (cleanly no-ops in Cloudflare Workers).
 */
import { getEnv, isCloudflareWorkerRuntime } from "../core/env.mjs";
import { clipText } from "../core/utils.mjs";

const DEFAULT_ALLOWED_EXTS = new Set([".md", ".mdx", ".txt", ".rst"]);
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", ".nuxt", ".wrangler", ".cache", ".venv", "venv"]);
const SENSITIVE_FILE_RE = /secret|cred|token|key|password|private|auth|id_rsa|\.pem|recovery|backup/i;
const MAX_DEPTH = 8;
const MAX_FILES = 2000;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_CHUNKS = 8000;
const MAX_CACHE_ENTRIES = 8;

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "being", "by", "can", "could",
  "did", "do", "does", "for", "from", "had", "has", "have", "how", "i", "if", "in",
  "into", "is", "it", "its", "may", "might", "more", "most", "my", "no", "not", "now",
  "of", "on", "only", "or", "our", "out", "over", "should", "so", "some", "such", "than",
  "that", "the", "their", "them", "then", "there", "these", "they", "this", "those", "to",
  "too", "up", "us", "very", "was", "we", "were", "what", "when", "where", "which", "who",
  "why", "will", "with", "would", "you", "your", "about", "all", "also", "any", "but",
]);

const localIndexCache = new Map();

function putLocalIndexCache(cacheKey, idx) {
  if (localIndexCache.has(cacheKey)) {
    localIndexCache.delete(cacheKey);
  }
  localIndexCache.set(cacheKey, idx);
  while (localIndexCache.size > MAX_CACHE_ENTRIES) {
    const oldest = localIndexCache.keys().next().value;
    localIndexCache.delete(oldest);
  }
}

export function clearLocalDocsCache() {
  localIndexCache.clear();
}

function stem(tok) {
  const t = String(tok || "").toLowerCase().trim();
  if (t.length <= 3) return t;
  if (t.endsWith("ies") && t.length >= 5) return t.slice(0, -3) + "y";
  if (t.endsWith("ing") && t.length >= 6) return t.slice(0, -3);
  if (t.endsWith("ed") && t.length >= 5) return t.slice(0, -2);
  if (t.endsWith("s") && !t.endsWith("ss") && !t.endsWith("us") && !t.endsWith("is")) return t.slice(0, -1);
  return t;
}

function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}._/@-]+/gu, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^[._/@-]+|[._/@-]+$/g, ""))
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t))
    .map(stem);
}

function slugifyHeading(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/**
 * Splits `FALCONET_LOCAL_DOCS_DIR` into clean directory paths across Windows (`;`) and POSIX (`:` / `;`).
 * Never splits on `,` so paths containing commas stay intact.
 */
export function parseLocalDocsDirs(raw, platform = typeof process !== "undefined" ? process.platform : "linux") {
  if (Array.isArray(raw)) {
    return raw.map((s) => String(s || "").trim()).filter(Boolean);
  }
  const str = String(raw || "").trim();
  if (!str) return [];
  const parts =
    platform === "win32"
      ? str.split(/;+/)
      : str.split(/[:;]+/);
  return parts.map((s) => s.trim()).filter(Boolean);
}

function splitMarkdownSections(content, relPath) {
  const lines = String(content || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  const sections = [];
  let heading = relPath;
  let buf = [];

  const flush = () => {
    const body = buf.join("\n").trim();
    if (body.length >= 20) {
      sections.push({ heading, body: body.slice(0, 2200) });
    }
    buf = [];
  };

  for (const line of lines) {
    const m = line.match(/^(#{1,3})\s+(.+)$/);
    if (m) {
      flush();
      heading = m[2].trim();
    } else {
      buf.push(line);
      if (buf.length >= 45) {
        flush();
      }
    }
  }
  flush();

  if (!sections.length && content.trim()) {
    sections.push({ heading: relPath, body: content.trim().slice(0, 2200) });
  }
  return sections;
}

function buildLocalBm25Index(chunks, signature) {
  const df = new Map();
  const docs = chunks.map((ch) => {
    const headToks = tokenize(`${ch.relPath} ${ch.heading}`);
    const bodyToks = tokenize(ch.body);
    const tf = new Map();
    for (const t of headToks) tf.set(t, (tf.get(t) || 0) + 2.5);
    for (const t of bodyToks) tf.set(t, (tf.get(t) || 0) + 1.0);
    for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1);
    return { chunk: ch, tf, len: Math.max(1, headToks.length * 2.5 + bodyToks.length) };
  });

  const N = Math.max(1, docs.length);
  const avgdl = docs.reduce((acc, d) => acc + d.len, 0) / N;
  const idf = new Map();
  for (const [tok, count] of df.entries()) {
    idf.set(tok, Math.max(1.0, Math.log(1 + (N - count + 0.5) / (count + 0.5))));
  }

  return { docs, idf, avgdl, signature, chunkCount: docs.length };
}

function isWithinRoot(realTarget, realRoot, pathMod) {
  const rel = pathMod.relative(realRoot, realTarget);
  return rel !== "" && !rel.startsWith("..") && !pathMod.isAbsolute(rel);
}

async function loadOrBuildLocalIndex(dirs, { allowJson = false } = {}) {
  const fs = await import("node:fs");
  const path = await import("node:path");

  const allowedExts = allowJson ? new Set([...DEFAULT_ALLOWED_EXTS, ".json"]) : DEFAULT_ALLOWED_EXTS;

  const resolvedDirs = [];
  for (const d of dirs) {
    try {
      const full = path.resolve(d);
      if (!fs.existsSync(full)) continue;
      const realRoot = fs.realpathSync(full);
      if (fs.statSync(realRoot).isDirectory()) {
        resolvedDirs.push(realRoot);
      }
    } catch {}
  }
  if (!resolvedDirs.length) return null;

  const cacheKey = `${resolvedDirs.join("|")}::json=${allowJson ? 1 : 0}`;
  const fileList = [];
  const sigParts = [];
  let totalBytes = 0;

  const walk = (rootDir, rootAlias, curDir, depth) => {
    if (depth > MAX_DEPTH || fileList.length >= MAX_FILES || totalBytes >= MAX_TOTAL_BYTES) return;
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (fileList.length >= MAX_FILES || totalBytes >= MAX_TOTAL_BYTES) break;
      if (ent.name.startsWith(".")) continue;
      if (typeof ent.isSymbolicLink === "function" && ent.isSymbolicLink()) continue;

      const full = path.join(curDir, ent.name);
      let lst;
      try {
        lst = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;

      if (lst.isDirectory()) {
        if (SKIP_DIRS.has(ent.name) || depth + 1 > MAX_DEPTH) continue;
        try {
          const realSub = fs.realpathSync(full);
          if (!isWithinRoot(realSub, rootDir, path)) continue;
          walk(rootDir, rootAlias, realSub, depth + 1);
        } catch {}
      } else if (lst.isFile()) {
        if (SENSITIVE_FILE_RE.test(ent.name)) continue;
        const ext = path.extname(ent.name).toLowerCase();
        if (!allowedExts.has(ext)) continue;
        if (lst.size === 0 || lst.size > MAX_FILE_BYTES) continue;
        if (totalBytes + lst.size > MAX_TOTAL_BYTES) continue;
        try {
          const realFile = fs.realpathSync(full);
          if (!isWithinRoot(realFile, rootDir, path)) continue;
          const relPath = path.relative(rootDir, realFile).replace(/\\/g, "/");
          totalBytes += lst.size;
          fileList.push({ full: realFile, rootDir, rootAlias, relPath, mtimeMs: lst.mtimeMs, size: lst.size });
          sigParts.push(`${relPath}:${Math.round(lst.mtimeMs)}:${lst.size}`);
        } catch {}
      }
    }
  };

  resolvedDirs.forEach((dir, idx) => {
    const base =
      path
        .basename(dir)
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "") || `docs${idx + 1}`;
    walk(dir, resolvedDirs.length > 1 ? `${base}-${idx + 1}` : base, dir, 0);
  });

  const signature = `${fileList.length}|${sigParts.join(";")}`;
  const cached = localIndexCache.get(cacheKey);
  if (cached && cached.signature === signature) {
    putLocalIndexCache(cacheKey, cached);
    return cached;
  }

  const chunks = [];
  for (const f of fileList) {
    if (chunks.length >= MAX_CHUNKS) break;
    let raw = "";
    try {
      const lst = fs.lstatSync(f.full);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_FILE_BYTES) continue;
      const realCheck = fs.realpathSync(f.full);
      if (!isWithinRoot(realCheck, f.rootDir, path)) continue;
      raw = fs.readFileSync(realCheck, "utf8");
    } catch {
      continue;
    }
    const publishedAt = f.mtimeMs > 0 ? new Date(f.mtimeMs).toISOString().slice(0, 10) : "";
    const sections = splitMarkdownSections(raw, f.relPath);
    for (const sec of sections) {
      if (chunks.length >= MAX_CHUNKS) break;
      const slug = slugifyHeading(sec.heading);
      const url = `local://${f.rootAlias}/${f.relPath}${slug && sec.heading !== f.relPath ? `#${slug}` : ""}`;
      chunks.push({
        url,
        relPath: f.relPath,
        heading: sec.heading,
        body: sec.body,
        publishedAt,
      });
    }
  }

  const idx = buildLocalBm25Index(chunks, signature);
  putLocalIndexCache(cacheKey, idx);
  return idx;
}

/**
 * Searches configured local docs directories via cached in-memory BM25.
 * Cleanly no-ops in Cloudflare Workers or when `FALCONET_LOCAL_DOCS_DIR` is unset.
 */
export async function searchLocalDocs({ query, dirs = "", maxResults = 5, env = null } = {}) {
  const t0 = performance.now();
  if (isCloudflareWorkerRuntime() || typeof process === "undefined" || !process.versions?.node) {
    return { ok: true, adapter: "local_docs", results: [], elapsed_ms: 0, skipped: "non_node_runtime" };
  }

  const rawDirs = dirs || getEnv("FALCONET_LOCAL_DOCS_DIR", env, "");
  const dirList = parseLocalDocsDirs(rawDirs);
  if (!dirList.length) {
    return { ok: true, adapter: "local_docs", results: [], elapsed_ms: 0, skipped: "not_configured" };
  }

  const qToks = [...new Set(tokenize(query))];
  if (!qToks.length) {
    return { ok: true, adapter: "local_docs", results: [], elapsed_ms: 0 };
  }

  const allowJsonVal = getEnv("FALCONET_LOCAL_DOCS_JSON", env, "").toLowerCase();
  const allowJson = allowJsonVal === "1" || allowJsonVal === "true";

  try {
    const idx = await loadOrBuildLocalIndex(dirList, { allowJson });
    if (!idx || !idx.docs.length) {
      return { ok: true, adapter: "local_docs", results: [], elapsed_ms: Math.round(performance.now() - t0) };
    }

    const k1 = 1.2;
    const b = 0.75;
    const minHits = qToks.length >= 2 ? 2 : 1;
    const minScore = idx.docs.length <= 3 ? 0.9 : 2.2;
    const scored = [];

    for (const d of idx.docs) {
      let score = 0;
      let hits = 0;
      for (const qt of qToks) {
        const f = d.tf.get(qt) || 0;
        if (!f) continue;
        hits++;
        const idf = idx.idf.get(qt) || 1.0;
        score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (d.len / idx.avgdl))));
      }
      if (hits >= minHits && score >= minScore) {
        scored.push({ chunk: d.chunk, score, hits });
      }
    }

    scored.sort((a, b2) => b2.score - a.score);
    const limit = Math.min(8, Math.max(1, Number(maxResults || 5)));
    const results = scored.slice(0, limit).map(({ chunk }) => ({
      url: chunk.url,
      host: "local-docs",
      title: clipText(`${chunk.heading} (${chunk.relPath})`, 140),
      text: clipText(chunk.body, 1100),
      published_at: chunk.publishedAt,
      provider: "local_docs",
      origin: "local_docs",
      authority: 4.4,
    }));

    return {
      ok: true,
      adapter: "local_docs",
      results,
      elapsed_ms: Math.round(performance.now() - t0),
      chunks_indexed: idx.chunkCount,
    };
  } catch {
    return {
      ok: false,
      adapter: "local_docs",
      results: [],
      elapsed_ms: Math.round(performance.now() - t0),
      error: "local_docs_read_failed",
    };
  }
}
