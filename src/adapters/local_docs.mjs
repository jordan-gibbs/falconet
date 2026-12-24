/**
 * Zero-Dependency Local Markdown / Docs Folder Adapter (`src/adapters/local_docs.mjs`).
 *
 * Configured via `FALCONET_LOCAL_DOCS_DIR` (supports one or multiple directories).
 * Builds an in-memory section-level BM25 index over `.md`, `.mdx`, `.txt`, `.rst`, and `.json`
 * files so agents can search a local docs repo, runbooks folder, or Obsidian vault alongside
 * live web search in Node >= 20 (cleanly no-ops in Cloudflare Workers).
 */
import { getEnv } from "../core/env.mjs";
import { clipText } from "../core/utils.mjs";

const ALLOWED_EXTS = new Set([".md", ".mdx", ".txt", ".rst", ".json"]);
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", ".nuxt", ".wrangler", ".cache", ".venv", "venv"]);
const MAX_FILES = 2000;
const MAX_FILE_BYTES = 512 * 1024;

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
    .replace(/[^a-z0-9._/@-]+/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^[._/-]+|[._/-]+$/g, ""))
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
 * Splits `FALCONET_LOCAL_DOCS_DIR` into clean directory paths across Windows (`;` / `,`) and POSIX (`:` / `;` / `,`).
 */
export function parseLocalDocsDirs(raw, platform = typeof process !== "undefined" ? process.platform : "linux") {
  if (Array.isArray(raw)) {
    return raw.map((s) => String(s || "").trim()).filter(Boolean);
  }
  const str = String(raw || "").trim();
  if (!str) return [];
  const parts =
    platform === "win32"
      ? str.split(/[;,]+/)
      : str.split(/[:;,]+/);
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
    idf.set(tok, Math.log(1 + (N - count + 0.5) / (count + 0.5)));
  }

  return { docs, idf, avgdl, signature, chunkCount: docs.length };
}

async function loadOrBuildLocalIndex(dirs) {
  const fs = await import("node:fs");
  const path = await import("node:path");

  const resolvedDirs = [];
  for (const d of dirs) {
    try {
      const full = path.resolve(d);
      if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
        resolvedDirs.push(full);
      }
    } catch {}
  }
  if (!resolvedDirs.length) return null;

  const cacheKey = resolvedDirs.join("|");
  const fileList = [];
  let sigParts = [];

  const walk = (rootDir, rootAlias, curDir) => {
    if (fileList.length >= MAX_FILES) return;
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (fileList.length >= MAX_FILES) break;
      if (ent.name.startsWith(".") && ent.name !== ".env.example") continue;
      const full = path.join(curDir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        walk(rootDir, rootAlias, full);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (!ALLOWED_EXTS.has(ext)) continue;
        try {
          const st = fs.statSync(full);
          if (st.size === 0 || st.size > MAX_FILE_BYTES) continue;
          const relPath = path.relative(rootDir, full).replace(/\\/g, "/");
          fileList.push({ full, rootAlias, relPath, mtimeMs: st.mtimeMs, size: st.size });
          sigParts.push(`${relPath}:${Math.round(st.mtimeMs)}:${st.size}`);
        } catch {}
      }
    }
  };

  resolvedDirs.forEach((dir, idx) => {
    const base = path.basename(dir).toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || `docs${idx + 1}`;
    walk(dir, resolvedDirs.length > 1 ? `${base}-${idx + 1}` : base, dir);
  });

  const signature = `${fileList.length}|${sigParts.join(";")}`;
  const cached = localIndexCache.get(cacheKey);
  if (cached && cached.signature === signature) {
    return cached;
  }

  const chunks = [];
  for (const f of fileList) {
    let raw = "";
    try {
      raw = fs.readFileSync(f.full, "utf8");
    } catch {
      continue;
    }
    const publishedAt = f.mtimeMs > 0 ? new Date(f.mtimeMs).toISOString().slice(0, 10) : "";
    const sections = splitMarkdownSections(raw, f.relPath);
    for (const sec of sections) {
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
  localIndexCache.set(cacheKey, idx);
  return idx;
}

/**
 * Searches configured local docs directories via cached in-memory BM25.
 * Cleanly no-ops in Cloudflare Workers or when `FALCONET_LOCAL_DOCS_DIR` is unset.
 */
export async function searchLocalDocs({ query, dirs = "", maxResults = 5, env = null } = {}) {
  const t0 = performance.now();
  if (typeof process === "undefined" || !process.versions?.node) {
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

  try {
    const idx = await loadOrBuildLocalIndex(dirList);
    if (!idx || !idx.docs.length) {
      return { ok: true, adapter: "local_docs", results: [], elapsed_ms: Math.round(performance.now() - t0) };
    }

    const k1 = 1.2;
    const b = 0.75;
    const minHits = qToks.length >= 2 ? 2 : 1;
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
      if (hits >= minHits && score >= 2.2) {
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
  } catch (err) {
    return {
      ok: false,
      adapter: "local_docs",
      results: [],
      elapsed_ms: Math.round(performance.now() - t0),
      error: String(err?.message || err),
    };
  }
}
