/**
 * Cross-OS Agent Onboarding & MCP Client Setup (`src/mcp/setup.mjs`).
 *
 * Pure Node >= 20 built-ins only (`node:fs`, `node:os`, `node:path`, `node:url`).
 * Registers the `falconet` MCP server (stdio or Streamable HTTP) and
 * upserts the primary-search-with-built-in-backup routing rule into CLAUDE.md / AGENTS.md.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SERVER_SLUG = "falconet";
export const RULE_START_MARKER = "<!-- falconet:start -->";
export const RULE_END_MARKER = "<!-- falconet:end -->";
export const SUPPORTED_CLIENTS = ["claude", "codex", "cursor", "windsurf", "gemini"];

const CLIENT_ALIASES = {
  claude: "claude",
  "claude-code": "claude",
  claudecode: "claude",
  codex: "codex",
  "codex-cli": "codex",
  codexcli: "codex",
  cursor: "cursor",
  windsurf: "windsurf",
  codeium: "windsurf",
  gemini: "gemini",
  "gemini-cli": "gemini",
  geminicli: "gemini",
};

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_STDIO_ENTRY = path.resolve(HERE, "stdio.mjs").replace(/\\/g, "/");

function normalizeNewlines(text) {
  return String(text || "").replace(/\r\n/g, "\n");
}

function stripBom(text) {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

function detectEol(rawText) {
  return rawText.includes("\r\n") ? "\r\n" : "\n";
}

function applyEol(lfText, eol) {
  return eol === "\r\n" ? lfText.replace(/\n/g, "\r\n") : lfText;
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object") {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function normalizeScope(scope) {
  const s = String(scope || "global").trim().toLowerCase();
  if (s !== "global" && s !== "local") {
    throw new Error(`Invalid scope "${scope}". Expected "global" or "local".`);
  }
  return s;
}

export function normalizeClients(clients) {
  const rawList = Array.isArray(clients)
    ? clients
    : String(clients || "claude,codex").split(",");
  const tokens = rawList
    .flatMap((item) => String(item || "").split(","))
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

  if (tokens.length === 0) {
    return ["claude", "codex"];
  }

  const out = [];
  const seen = new Set();
  for (const token of tokens) {
    if (token === "all") {
      for (const c of SUPPORTED_CLIENTS) {
        if (!seen.has(c)) {
          seen.add(c);
          out.push(c);
        }
      }
      continue;
    }
    const mapped = CLIENT_ALIASES[token];
    if (!mapped) {
      throw new Error(
        `Unsupported client "${token}". Supported values: ${SUPPORTED_CLIENTS.join(", ")}, all.`
      );
    }
    if (!seen.has(mapped)) {
      seen.add(mapped);
      out.push(mapped);
    }
  }
  return out;
}

function validateHttpUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    throw new Error("HTTP mode requires a valid http:// or https:// URL.");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid HTTP MCP URL: "${trimmed}". Expected http:// or https:// URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}". Expected http: or https:.`);
  }
  return trimmed;
}

function safeDisplayUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    parsed.username = "";
    parsed.password = "";
    const sensitiveParam = /^(key|api[_-]?key|token|secret|auth|password|bearer)$/i;
    for (const paramKey of [...parsed.searchParams.keys()]) {
      if (sensitiveParam.test(paramKey)) {
        parsed.searchParams.set(paramKey, "[REDACTED]");
      }
    }
    return parsed.toString();
  } catch {
    return "[invalid-url]";
  }
}

function resolveStdioPath(stdioEntry) {
  const raw = String(stdioEntry || "").trim();
  if (!raw) return DEFAULT_STDIO_ENTRY;
  return path.resolve(raw).replace(/\\/g, "/");
}

function normalizeEntry(entry, { uninstall = false } = {}) {
  const serverName = String(entry?.serverName || SERVER_SLUG).trim() || SERVER_SLUG;
  if (uninstall && !entry) {
    return { serverName, transport: "stdio", command: "node", args: [DEFAULT_STDIO_ENTRY] };
  }

  const raw = isPlainObject(entry) ? entry : {};
  const explicitTransport = String(raw.transport || "").trim().toLowerCase();
  const hasUrl = Boolean(String(raw.url || "").trim());
  const transport = explicitTransport || (hasUrl ? "http" : "stdio");

  if (transport === "http") {
    const url = uninstall && !hasUrl ? "" : validateHttpUrl(raw.url);
    const headers = {};
    if (isPlainObject(raw.headers)) {
      for (const [k, v] of Object.entries(raw.headers)) {
        if (k && v !== undefined && v !== null && String(v) !== "") {
          headers[k] = String(v);
        }
      }
    }
    const token = String(raw.bearerToken || "").trim();
    if (token && !Object.keys(headers).some((k) => k.toLowerCase() === "authorization")) {
      headers.Authorization = `Bearer ${token}`;
    }
    return {
      serverName,
      transport: "http",
      url,
      headers: Object.keys(headers).length > 0 ? headers : null,
    };
  }

  if (transport !== "stdio") {
    throw new Error(`Invalid MCP transport "${transport}". Expected "stdio" or "http".`);
  }

  const command = String(raw.command || "node").trim() || "node";
  const args = Array.isArray(raw.args)
    ? raw.args.map((a) => String(a))
    : [resolveStdioPath(raw.stdioEntry)];

  let env = null;
  if (isPlainObject(raw.env)) {
    const cleaned = {};
    for (const [k, v] of Object.entries(raw.env)) {
      if (k && v !== undefined && v !== null) {
        cleaned[k] = String(v);
      }
    }
    if (Object.keys(cleaned).length > 0) env = cleaned;
  }

  return {
    serverName,
    transport: "stdio",
    command,
    args,
    env,
  };
}

function writeTextFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function upsertJsonMcpConfig({
  client,
  filePath,
  scope,
  entry,
  serverPayload,
  dryRun = false,
  uninstall = false,
}) {
  const slug = entry.serverName;
  const exists = fs.existsSync(filePath);

  if (uninstall) {
    if (!exists) {
      return {
        client,
        filePath,
        format: "json",
        scope,
        transport: entry.transport,
        serverName: slug,
        action: "skipped",
        dryRun: Boolean(dryRun),
      };
    }
    const raw = stripBom(fs.readFileSync(filePath, "utf8"));
    if (!raw.trim()) {
      return {
        client,
        filePath,
        format: "json",
        scope,
        transport: entry.transport,
        serverName: slug,
        action: "skipped",
        dryRun: Boolean(dryRun),
      };
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Cannot parse existing JSON config at ${filePath}: ${err.message}`);
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`Expected top-level JSON object in ${filePath}.`);
    }
    if (!isPlainObject(parsed.mcpServers) || !Object.prototype.hasOwnProperty.call(parsed.mcpServers, slug)) {
      return {
        client,
        filePath,
        format: "json",
        scope,
        transport: entry.transport,
        serverName: slug,
        action: "skipped",
        dryRun: Boolean(dryRun),
      };
    }
    delete parsed.mcpServers[slug];
    if (!dryRun) {
      writeTextFile(filePath, JSON.stringify(parsed, null, 2) + "\n");
    }
    return {
      client,
      filePath,
      format: "json",
      scope,
      transport: entry.transport,
      serverName: slug,
      action: "removed",
      dryRun: Boolean(dryRun),
    };
  }

  let parsed = {};
  if (exists) {
    const raw = stripBom(fs.readFileSync(filePath, "utf8"));
    if (raw.trim()) {
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new Error(`Cannot parse existing JSON config at ${filePath}: ${err.message}`);
      }
      if (!isPlainObject(parsed)) {
        throw new Error(`Expected top-level JSON object in ${filePath}.`);
      }
    }
  }

  if (parsed.mcpServers !== undefined && !isPlainObject(parsed.mcpServers)) {
    throw new Error(`Expected "mcpServers" to be a JSON object in ${filePath}.`);
  }

  const existingServers = isPlainObject(parsed.mcpServers) ? parsed.mcpServers : {};
  if (
    exists &&
    Object.prototype.hasOwnProperty.call(existingServers, slug) &&
    deepEqual(existingServers[slug], serverPayload)
  ) {
    return {
      client,
      filePath,
      format: "json",
      scope,
      transport: entry.transport,
      serverName: slug,
      action: "unchanged",
      dryRun: Boolean(dryRun),
    };
  }

  const next = {
    ...parsed,
    mcpServers: {
      ...existingServers,
      [slug]: serverPayload,
    },
  };

  if (!dryRun) {
    writeTextFile(filePath, JSON.stringify(next, null, 2) + "\n");
  }

  return {
    client,
    filePath,
    format: "json",
    scope,
    transport: entry.transport,
    serverName: slug,
    action: exists ? "updated" : "created",
    dryRun: Boolean(dryRun),
  };
}

function tomlEscapeString(value) {
  const s = String(value);
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const code = s.charCodeAt(i);
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\b") out += "\\b";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\f") out += "\\f";
    else if (ch === "\r") out += "\\r";
    else if (code < 0x20 || code === 0x7f) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += ch;
    }
  }
  return out + '"';
}

function formatTomlKey(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlEscapeString(key);
}

function formatTomlInlineTable(obj) {
  const pairs = Object.entries(obj).map(
    ([k, v]) => `${formatTomlKey(k)} = ${tomlEscapeString(v)}`
  );
  return `{ ${pairs.join(", ")} }`;
}

function renderCodexTomlBlock(entry) {
  const lines = [`[mcp_servers.${formatTomlKey(entry.serverName)}]`];
  if (entry.transport === "http") {
    lines.push(`url = ${tomlEscapeString(entry.url)}`);
    if (entry.headers) {
      lines.push(`http_headers = ${formatTomlInlineTable(entry.headers)}`);
    }
  } else {
    lines.push(`command = ${tomlEscapeString(entry.command)}`);
    const renderedArgs = entry.args.map((a) => tomlEscapeString(a)).join(", ");
    lines.push(`args = [${renderedArgs}]`);
    if (entry.env) {
      lines.push(`env = ${formatTomlInlineTable(entry.env)}`);
    }
  }
  return lines.join("\n");
}

function parseTomlHeaderLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[")) return null;

  const isArrayTable = trimmed.startsWith("[[");
  let idx = isArrayTable ? 2 : 1;
  const segments = [];

  while (idx < trimmed.length) {
    while (idx < trimmed.length && (trimmed[idx] === " " || trimmed[idx] === "\t")) idx++;
    if (idx >= trimmed.length) return null;

    if (trimmed[idx] === '"') {
      idx++;
      let val = "";
      let closed = false;
      while (idx < trimmed.length) {
        const ch = trimmed[idx];
        if (ch === "\\") {
          if (idx + 1 >= trimmed.length) return null;
          const next = trimmed[idx + 1];
          if (next === "n") val += "\n";
          else if (next === "r") val += "\r";
          else if (next === "t") val += "\t";
          else if (next === "b") val += "\b";
          else if (next === "f") val += "\f";
          else val += next;
          idx += 2;
          continue;
        }
        if (ch === '"') {
          idx++;
          closed = true;
          break;
        }
        val += ch;
        idx++;
      }
      if (!closed) return null;
      segments.push(val);
    } else if (trimmed[idx] === "'") {
      idx++;
      const endQuote = trimmed.indexOf("'", idx);
      if (endQuote === -1) return null;
      segments.push(trimmed.slice(idx, endQuote));
      idx = endQuote + 1;
    } else {
      const start = idx;
      while (idx < trimmed.length && /[A-Za-z0-9_-]/.test(trimmed[idx])) idx++;
      if (idx === start) return null;
      segments.push(trimmed.slice(start, idx));
    }

    while (idx < trimmed.length && (trimmed[idx] === " " || trimmed[idx] === "\t")) idx++;
    if (trimmed[idx] === ".") {
      idx++;
      continue;
    }
    const closeToken = isArrayTable ? "]]" : "]";
    if (!trimmed.startsWith(closeToken, idx)) return null;
    idx += closeToken.length;
    const rest = trimmed.slice(idx).trim();
    if (rest && !rest.startsWith("#")) return null;
    return segments.length > 0 ? { isArrayTable, segments } : null;
  }
  return null;
}

function advanceTomlMultilineState(line, state) {
  let { inMultiBasic, inMultiLiteral } = state;
  let i = 0;
  while (i < line.length) {
    if (inMultiBasic) {
      if (line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line.startsWith('"""', i)) {
        inMultiBasic = false;
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    if (inMultiLiteral) {
      if (line.startsWith("'''", i)) {
        inMultiLiteral = false;
        i += 3;
        continue;
      }
      i++;
      continue;
    }

    const ch = line[i];
    if (ch === "#") break;
    if (line.startsWith('"""', i)) {
      inMultiBasic = true;
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      inMultiLiteral = true;
      i += 3;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < line.length) {
        if (line[i] === "\\") {
          i += 2;
          continue;
        }
        if (line[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    i++;
  }
  return { inMultiBasic, inMultiLiteral };
}

function findTomlSections(lines) {
  const headers = [];
  let state = { inMultiBasic: false, inMultiLiteral: false };
  for (let i = 0; i < lines.length; i++) {
    if (!state.inMultiBasic && !state.inMultiLiteral) {
      const parsed = parseTomlHeaderLine(lines[i]);
      if (parsed) {
        headers.push({ lineIndex: i, ...parsed });
      }
    }
    state = advanceTomlMultilineState(lines[i], state);
  }
  return headers.map((h, idx) => ({
    ...h,
    start: h.lineIndex,
    end: idx + 1 < headers.length ? headers[idx + 1].lineIndex : lines.length,
  }));
}

function findSectionContentEnd(lines, start, end) {
  let contentEnd = end;
  while (contentEnd > start + 1) {
    const candidate = lines[contentEnd - 1];
    if (/^\s*(#.*)?$/.test(candidate)) {
      contentEnd--;
    } else {
      break;
    }
  }
  return contentEnd;
}

function isExactServerSection(sec, slug) {
  return !sec.isArrayTable && sec.segments.length === 2 && sec.segments[0] === "mcp_servers" && sec.segments[1] === slug;
}

function isAnyServerSection(sec, slug) {
  return !sec.isArrayTable && sec.segments.length >= 2 && sec.segments[0] === "mcp_servers" && sec.segments[1] === slug;
}

function removeTomlServerSections(normalized, slug) {
  const hadTrailingNewline = normalized.endsWith("\n");
  const core = hadTrailingNewline ? normalized.slice(0, -1) : normalized;
  const lines = core.length > 0 ? core.split("\n") : [];
  const sections = findTomlSections(lines);
  const targets = sections.filter((s) => isAnyServerSection(s, slug));

  if (targets.length === 0) {
    return { changed: false, content: normalized };
  }

  const removeRanges = targets.map((sec) => ({
    start: sec.start,
    end: findSectionContentEnd(lines, sec.start, sec.end),
  }));

  const kept = [];
  let cursor = 0;
  for (const range of removeRanges) {
    while (cursor < range.start) {
      kept.push(lines[cursor++]);
    }
    // Trim extra blank lines immediately preceding the removed section if followed by blank lines or EOF.
    while (kept.length > 0 && kept[kept.length - 1].trim() === "") {
      kept.pop();
    }
    cursor = range.end;
    // Skip leading blank lines right after the removed section when splicing at top of file.
    if (kept.length === 0) {
      while (cursor < lines.length && lines[cursor].trim() === "") {
        cursor++;
      }
    } else if (cursor < lines.length && lines[cursor].trim() !== "") {
      kept.push("");
    }
  }
  while (cursor < lines.length) {
    kept.push(lines[cursor++]);
  }

  while (kept.length > 0 && kept[kept.length - 1].trim() === "") {
    kept.pop();
  }

  const next = kept.length === 0 ? "" : kept.join("\n") + "\n";
  return { changed: next !== normalized, content: next };
}

function upsertTomlServerSection(normalized, slug, renderedBlock) {
  const hadTrailingNewline = normalized.endsWith("\n");
  const core = hadTrailingNewline ? normalized.slice(0, -1) : normalized;
  const lines = core.length > 0 ? core.split("\n") : [];
  const sections = findTomlSections(lines);
  const exactTargets = sections.filter((s) => isExactServerSection(s, slug));
  const blockLines = renderedBlock.split("\n");

  if (exactTargets.length === 0) {
    const trimmedEnd = normalized.replace(/\n*$/, "");
    const next = trimmedEnd.trim().length === 0
      ? renderedBlock + "\n"
      : `${trimmedEnd}\n\n${renderedBlock}\n`;
    return { changed: next !== normalized, content: next };
  }

  const first = exactTargets[0];
  const firstContentEnd = findSectionContentEnd(lines, first.start, first.end);

  // Deduplicate if multiple exact [mcp_servers.<slug>] tables existed.
  const duplicateRanges = exactTargets.slice(1).map((sec) => ({
    start: sec.start,
    end: findSectionContentEnd(lines, sec.start, sec.end),
  }));

  const out = [];
  let cursor = 0;
  while (cursor < first.start) {
    out.push(lines[cursor++]);
  }
  out.push(...blockLines);
  cursor = firstContentEnd;

  for (const dup of duplicateRanges) {
    while (cursor < dup.start) {
      out.push(lines[cursor++]);
    }
    while (out.length > 0 && out[out.length - 1].trim() === "") {
      out.pop();
    }
    cursor = dup.end;
    if (cursor < lines.length && lines[cursor].trim() !== "") {
      out.push("");
    }
  }

  while (cursor < lines.length) {
    out.push(lines[cursor++]);
  }

  const next = out.join("\n") + (hadTrailingNewline || normalized.length === 0 ? "\n" : "");
  return { changed: next !== normalized, content: next };
}

/**
 * Builds the fenced Markdown agent routing rule for CLAUDE.md / AGENTS.md.
 */
export function buildAgentRoutingRule({ serverName = SERVER_SLUG } = {}) {
  const slug = String(serverName || SERVER_SLUG).trim() || SERVER_SLUG;
  return [
    RULE_START_MARKER,
    `## Web & Primary-Data Search Routing (${slug})`,
    "",
    `- **Primary Search Tool (\`fast_verified_answer\` via \`${slug}\` MCP):** Use \`fast_verified_answer\` FIRST for all live web facts, 2025-2026+ docs/pricing/versions/releases, CVEs, SEC EDGAR filings, federal regulations, FDA/clinical trials, scholarly papers, and macro statistics (returns a ~600-token verified payload; cut integrated agent tokens by 41.1% vs raw web loops in benchmarks).`,
    "- **Built-in WebSearch / WebFetch as Backup Only:** Keep built-in web tools enabled as fallback ONLY when `fast_verified_answer` returns `status=partial` or `not_found`, errors/times out, or you explicitly need raw HTML or interactive page DOM.",
    "- **No-Tool Evergreen Fast Path:** Answer timeless textbook CS, algorithm, syntax, and math questions directly without calling any search tool.",
    "- **Query Framing Rule:** Pass a cohesive technical, architecture, or comparison question as ONE `question` string with full problem context (so obsolete premises and paradigm shifts get caught); use batched `questions: [...]` (2-5 items) strictly for genuinely independent lookups.",
    RULE_END_MARKER,
  ].join("\n");
}

/**
 * Idempotently inserts, updates, or removes a marker-fenced rule block in a Markdown file.
 * Preserves 100% of the user's surrounding content outside the markers.
 */
export function upsertFencedRuleFile(filePath, block, { dryRun = false, uninstall = false } = {}) {
  const exists = fs.existsSync(filePath);
  const rawBlock = normalizeNewlines(String(block || "")).trim();
  const fencedBlock =
    rawBlock.includes(RULE_START_MARKER) && rawBlock.includes(RULE_END_MARKER)
      ? rawBlock
      : `${RULE_START_MARKER}\n${rawBlock}\n${RULE_END_MARKER}`;

  if (uninstall) {
    if (!exists) {
      return { filePath, action: "skipped" };
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const eol = detectEol(raw);
    const normalized = normalizeNewlines(stripBom(raw));
    const startIdx = normalized.indexOf(RULE_START_MARKER);
    if (startIdx === -1) {
      return { filePath, action: "skipped" };
    }
    const endIdx = normalized.indexOf(RULE_END_MARKER, startIdx + RULE_START_MARKER.length);
    if (endIdx === -1) {
      throw new Error(`Malformed rule fence in ${filePath}: found start marker without end marker.`);
    }

    const before = normalized.slice(0, startIdx);
    const after = normalized.slice(endIdx + RULE_END_MARKER.length);
    const trimmedBefore = before.replace(/[ \t]*\n+$/, "");
    const trimmedAfter = after.replace(/^\n+/, "");

    let next;
    if (trimmedBefore && trimmedAfter) {
      next = `${trimmedBefore}\n\n${trimmedAfter}`;
    } else if (trimmedBefore) {
      next = `${trimmedBefore}\n`;
    } else if (trimmedAfter) {
      next = trimmedAfter.endsWith("\n") ? trimmedAfter : `${trimmedAfter}\n`;
    } else {
      next = "";
    }

    if (!dryRun) {
      writeTextFile(filePath, applyEol(next, eol));
    }
    return { filePath, action: "removed" };
  }

  if (!exists) {
    const next = `${fencedBlock}\n`;
    if (!dryRun) {
      writeTextFile(filePath, next);
    }
    return { filePath, action: "created" };
  }

  const raw = fs.readFileSync(filePath, "utf8");
  const eol = detectEol(raw);
  const normalized = normalizeNewlines(stripBom(raw));
  const startIdx = normalized.indexOf(RULE_START_MARKER);

  let next;
  if (startIdx !== -1) {
    const endIdx = normalized.indexOf(RULE_END_MARKER, startIdx + RULE_START_MARKER.length);
    if (endIdx === -1) {
      throw new Error(`Malformed rule fence in ${filePath}: found start marker without end marker.`);
    }
    next = normalized.slice(0, startIdx) + fencedBlock + normalized.slice(endIdx + RULE_END_MARKER.length);
  } else if (normalized.trim().length === 0) {
    next = `${fencedBlock}\n`;
  } else {
    next = `${normalized.replace(/\n*$/, "")}\n\n${fencedBlock}\n`;
  }

  if (next === normalized) {
    return { filePath, action: "unchanged" };
  }

  if (!dryRun) {
    writeTextFile(filePath, applyEol(next, eol));
  }
  return { filePath, action: "updated" };
}

/**
 * Configures Claude Code MCP server in `~/.claude.json` (global) or `<cwd>/.mcp.json` (local).
 */
export function configureClaudeCode({
  scope = "global",
  cwd = process.cwd(),
  homeDir = os.homedir(),
  entry,
  dryRun = false,
  uninstall = false,
} = {}) {
  const normalizedScope = normalizeScope(scope);
  const normalizedEntry = normalizeEntry(entry, { uninstall });
  const filePath =
    normalizedScope === "local"
      ? path.join(cwd, ".mcp.json")
      : path.join(homeDir, ".claude.json");

  const serverPayload =
    normalizedEntry.transport === "http"
      ? {
          type: "http",
          url: normalizedEntry.url,
          ...(normalizedEntry.headers ? { headers: normalizedEntry.headers } : {}),
        }
      : {
          type: "stdio",
          command: normalizedEntry.command,
          args: normalizedEntry.args,
          ...(normalizedEntry.env ? { env: normalizedEntry.env } : {}),
        };

  return upsertJsonMcpConfig({
    client: "claude",
    filePath,
    scope: normalizedScope,
    entry: normalizedEntry,
    serverPayload,
    dryRun,
    uninstall,
  });
}

/**
 * Configures OpenAI Codex CLI MCP server in `~/.codex/config.toml` (global) or `<cwd>/.codex/config.toml` (local).
 */
export function configureCodexCli({
  scope = "global",
  cwd = process.cwd(),
  homeDir = os.homedir(),
  entry,
  dryRun = false,
  uninstall = false,
} = {}) {
  const normalizedScope = normalizeScope(scope);
  const normalizedEntry = normalizeEntry(entry, { uninstall });
  const slug = normalizedEntry.serverName;
  const filePath =
    normalizedScope === "local"
      ? path.join(cwd, ".codex", "config.toml")
      : path.join(homeDir, ".codex", "config.toml");

  const exists = fs.existsSync(filePath);

  if (uninstall) {
    if (!exists) {
      return {
        client: "codex",
        filePath,
        format: "toml",
        scope: normalizedScope,
        transport: normalizedEntry.transport,
        serverName: slug,
        action: "skipped",
        dryRun: Boolean(dryRun),
      };
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const eol = detectEol(raw);
    const normalized = normalizeNewlines(stripBom(raw));
    const { changed, content } = removeTomlServerSections(normalized, slug);
    if (!changed) {
      return {
        client: "codex",
        filePath,
        format: "toml",
        scope: normalizedScope,
        transport: normalizedEntry.transport,
        serverName: slug,
        action: "skipped",
        dryRun: Boolean(dryRun),
      };
    }
    if (!dryRun) {
      writeTextFile(filePath, applyEol(content, eol));
    }
    return {
      client: "codex",
      filePath,
      format: "toml",
      scope: normalizedScope,
      transport: normalizedEntry.transport,
      serverName: slug,
      action: "removed",
      dryRun: Boolean(dryRun),
    };
  }

  const renderedBlock = renderCodexTomlBlock(normalizedEntry);
  if (!exists) {
    if (!dryRun) {
      writeTextFile(filePath, renderedBlock + "\n");
    }
    return {
      client: "codex",
      filePath,
      format: "toml",
      scope: normalizedScope,
      transport: normalizedEntry.transport,
      serverName: slug,
      action: "created",
      dryRun: Boolean(dryRun),
    };
  }

  const raw = fs.readFileSync(filePath, "utf8");
  const eol = detectEol(raw);
  const normalized = normalizeNewlines(stripBom(raw));
  const { changed, content } = upsertTomlServerSection(normalized, slug, renderedBlock);

  if (!changed) {
    return {
      client: "codex",
      filePath,
      format: "toml",
      scope: normalizedScope,
      transport: normalizedEntry.transport,
      serverName: slug,
      action: "unchanged",
      dryRun: Boolean(dryRun),
    };
  }

  if (!dryRun) {
    writeTextFile(filePath, applyEol(content, eol));
  }
  return {
    client: "codex",
    filePath,
    format: "toml",
    scope: normalizedScope,
    transport: normalizedEntry.transport,
    serverName: slug,
    action: "updated",
    dryRun: Boolean(dryRun),
  };
}

/**
 * Configures Cursor MCP server in `~/.cursor/mcp.json` (global) or `<cwd>/.cursor/mcp.json` (local).
 */
export function configureCursor({
  scope = "global",
  cwd = process.cwd(),
  homeDir = os.homedir(),
  entry,
  dryRun = false,
  uninstall = false,
} = {}) {
  const normalizedScope = normalizeScope(scope);
  const normalizedEntry = normalizeEntry(entry, { uninstall });
  const filePath =
    normalizedScope === "local"
      ? path.join(cwd, ".cursor", "mcp.json")
      : path.join(homeDir, ".cursor", "mcp.json");

  const serverPayload =
    normalizedEntry.transport === "http"
      ? {
          url: normalizedEntry.url,
          ...(normalizedEntry.headers ? { headers: normalizedEntry.headers } : {}),
        }
      : {
          command: normalizedEntry.command,
          args: normalizedEntry.args,
          ...(normalizedEntry.env ? { env: normalizedEntry.env } : {}),
        };

  return upsertJsonMcpConfig({
    client: "cursor",
    filePath,
    scope: normalizedScope,
    entry: normalizedEntry,
    serverPayload,
    dryRun,
    uninstall,
  });
}

/**
 * Configures Windsurf MCP server in `~/.codeium/windsurf/mcp_config.json` (global)
 * or `<cwd>/.windsurf/mcp.json` (local).
 */
export function configureWindsurf({
  scope = "global",
  cwd = process.cwd(),
  homeDir = os.homedir(),
  entry,
  dryRun = false,
  uninstall = false,
} = {}) {
  const normalizedScope = normalizeScope(scope);
  const normalizedEntry = normalizeEntry(entry, { uninstall });
  const filePath =
    normalizedScope === "local"
      ? path.join(cwd, ".windsurf", "mcp.json")
      : path.join(homeDir, ".codeium", "windsurf", "mcp_config.json");

  const serverPayload =
    normalizedEntry.transport === "http"
      ? {
          serverUrl: normalizedEntry.url,
          ...(normalizedEntry.headers ? { headers: normalizedEntry.headers } : {}),
        }
      : {
          command: normalizedEntry.command,
          args: normalizedEntry.args,
          ...(normalizedEntry.env ? { env: normalizedEntry.env } : {}),
        };

  return upsertJsonMcpConfig({
    client: "windsurf",
    filePath,
    scope: normalizedScope,
    entry: normalizedEntry,
    serverPayload,
    dryRun,
    uninstall,
  });
}

/**
 * Configures Gemini CLI MCP server in `~/.gemini/settings.json` (global) or `<cwd>/.gemini/settings.json` (local).
 */
export function configureGeminiCli({
  scope = "global",
  cwd = process.cwd(),
  homeDir = os.homedir(),
  entry,
  dryRun = false,
  uninstall = false,
} = {}) {
  const normalizedScope = normalizeScope(scope);
  const normalizedEntry = normalizeEntry(entry, { uninstall });
  const filePath =
    normalizedScope === "local"
      ? path.join(cwd, ".gemini", "settings.json")
      : path.join(homeDir, ".gemini", "settings.json");

  const serverPayload =
    normalizedEntry.transport === "http"
      ? {
          httpUrl: normalizedEntry.url,
          ...(normalizedEntry.headers ? { headers: normalizedEntry.headers } : {}),
        }
      : {
          command: normalizedEntry.command,
          args: normalizedEntry.args,
          ...(normalizedEntry.env ? { env: normalizedEntry.env } : {}),
        };

  return upsertJsonMcpConfig({
    client: "gemini",
    filePath,
    scope: normalizedScope,
    entry: normalizedEntry,
    serverPayload,
    dryRun,
    uninstall,
  });
}

/**
 * Updates CLAUDE.md and/or AGENTS.md routing rules for the requested clients and scope.
 */
export function configureRuleFiles({
  clients = ["claude", "codex"],
  scope = "global",
  cwd = process.cwd(),
  homeDir = os.homedir(),
  dryRun = false,
  uninstall = false,
  serverName = SERVER_SLUG,
} = {}) {
  const normalizedScope = normalizeScope(scope);
  const resolvedClients = normalizeClients(clients);
  const ruleBlock = buildAgentRoutingRule({ serverName });
  const targets = [];

  if (resolvedClients.includes("claude")) {
    targets.push({
      filePath:
        normalizedScope === "local"
          ? path.join(cwd, "CLAUDE.md")
          : path.join(homeDir, ".claude", "CLAUDE.md"),
      clients: ["claude"],
    });
  }

  const agentsMdClients = resolvedClients.filter((c) => c !== "claude");
  if (agentsMdClients.length > 0) {
    if (normalizedScope === "local") {
      targets.push({
        filePath: path.join(cwd, "AGENTS.md"),
        clients: agentsMdClients,
      });
    } else if (resolvedClients.includes("codex")) {
      targets.push({
        filePath: path.join(homeDir, ".codex", "AGENTS.md"),
        clients: ["codex"],
      });
    }
  }

  const seenPaths = new Set();
  const results = [];
  for (const target of targets) {
    const dedupKey = path.resolve(target.filePath);
    if (seenPaths.has(dedupKey)) continue;
    seenPaths.add(dedupKey);
    const res = upsertFencedRuleFile(target.filePath, ruleBlock, { dryRun, uninstall });
    results.push({
      ...res,
      scope: normalizedScope,
      clients: target.clients,
      dryRun: Boolean(dryRun),
    });
  }
  return results;
}

const CLIENT_CONFIGURATORS = {
  claude: configureClaudeCode,
  codex: configureCodexCli,
  cursor: configureCursor,
  windsurf: configureWindsurf,
  gemini: configureGeminiCli,
};

/**
 * Orchestrates 1-command MCP server registration and agent routing rule injection/removal.
 */
export function runSetup({
  clients = ["claude", "codex"],
  scope = "global",
  mode = "stdio",
  httpUrl = "",
  bearerToken = "",
  useNpx = false,
  includeRules = true,
  dryRun = false,
  uninstall = false,
  cwd = process.cwd(),
  homeDir = os.homedir(),
  stdioEntry = "",
} = {}) {
  const normalizedScope = normalizeScope(scope);
  const resolvedClients = normalizeClients(clients);
  const trimmedHttpUrl = String(httpUrl || "").trim();
  const normalizedMode = String(mode || "stdio").trim().toLowerCase();
  const transport = trimmedHttpUrl || normalizedMode === "http" ? "http" : "stdio";

  if (transport !== "http" && normalizedMode !== "stdio") {
    throw new Error(`Invalid mode "${mode}". Expected "stdio" or "http".`);
  }

  let entry;
  let targetSummary;
  if (transport === "http") {
    const validUrl = uninstall && !trimmedHttpUrl ? "" : validateHttpUrl(trimmedHttpUrl);
    entry = {
      serverName: SERVER_SLUG,
      transport: "http",
      url: validUrl,
      bearerToken: String(bearerToken || "").trim(),
    };
    targetSummary = {
      url: safeDisplayUrl(validUrl),
      authConfigured: Boolean(entry.bearerToken),
    };
  } else if (useNpx) {
    entry = {
      serverName: SERVER_SLUG,
      transport: "stdio",
      command: "npx",
      args: ["-y", SERVER_SLUG, "mcp"],
    };
    targetSummary = {
      command: entry.command,
      args: entry.args,
    };
  } else {
    const resolvedEntry = resolveStdioPath(stdioEntry);
    entry = {
      serverName: SERVER_SLUG,
      transport: "stdio",
      command: "node",
      args: [resolvedEntry],
    };
    targetSummary = {
      command: entry.command,
      args: entry.args,
    };
  }

  const changes = resolvedClients.map((client) =>
    CLIENT_CONFIGURATORS[client]({
      scope: normalizedScope,
      cwd,
      homeDir,
      entry,
      dryRun,
      uninstall,
    })
  );

  const ruleChanges = includeRules
    ? configureRuleFiles({
        clients: resolvedClients,
        scope: normalizedScope,
        cwd,
        homeDir,
        dryRun,
        uninstall,
        serverName: SERVER_SLUG,
      })
    : [];

  const nextSteps = [];
  if (dryRun) {
    nextSteps.push("Dry run only: no files were modified. Re-run without --dry-run to apply changes.");
  } else if (uninstall) {
    nextSteps.push("Restart your AI coding client(s) so the removed MCP server and routing rules take effect.");
  } else {
    nextSteps.push(`Restart your AI coding client(s) (or reload MCP servers) to activate ${SERVER_SLUG}.`);
    if (transport === "stdio") {
      nextSteps.push("Run `falconet doctor` to verify your LLM backend, search providers, and 20 zero-key adapters.");
    } else {
      nextSteps.push("Verify your Streamable HTTP MCP endpoint is reachable before calling fast_verified_answer.");
    }
    const nonCodexAgentsClients = resolvedClients.filter(
      (c) => c === "cursor" || c === "windsurf" || c === "gemini"
    );
    if (includeRules && normalizedScope === "global" && nonCodexAgentsClients.length > 0 && !resolvedClients.includes("codex")) {
      nextSteps.push(
        `Run \`falconet setup --scope local --client ${nonCodexAgentsClients.join(",")}\` inside a project directory to also add the routing rule to ./AGENTS.md.`
      );
    }
  }

  return {
    ok: true,
    dryRun: Boolean(dryRun),
    uninstall: Boolean(uninstall),
    scope: normalizedScope,
    transport,
    clients: resolvedClients,
    serverName: SERVER_SLUG,
    target: targetSummary,
    changes,
    ruleChanges,
    nextSteps,
  };
}
