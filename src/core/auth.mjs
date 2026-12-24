/**
 * Pure Web-standard Authentication, BYOK Header Extraction, Rate Limiting, and Payload Validation (`src/core/auth.mjs`).
 *
 * Compatible with Node >= 20 and Cloudflare Workers (zero npm deps).
 * Never logs or exposes raw API keys or secret tokens.
 */
import { getEnv } from "./env.mjs";

const MAX_QUESTION_CHARS = 2500;
const MAX_BATCH_QUESTIONS = 5;

const rateBuckets = new Map();
let rateCheckCount = 0;

function readHeader(request, name) {
  try {
    const val = request?.headers?.get?.(name);
    return val ? String(val).trim() : "";
  } catch {
    return "";
  }
}

function extractClientIp(request) {
  const cfIp = readHeader(request, "cf-connecting-ip");
  if (cfIp) return cfIp;
  const xff = readHeader(request, "x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = readHeader(request, "x-real-ip");
  if (realIp) return realIp;
  return "local";
}

function extractBearerOrApiKey(request) {
  const auth = readHeader(request, "authorization");
  if (auth) {
    const m = auth.match(/^bearer\s+(.+)$/i);
    if (m && m[1]?.trim()) return m[1].trim();
  }
  const xApiKey = readHeader(request, "x-api-key");
  if (xApiKey) return xApiKey;
  return "";
}

function timingSafeStringEqual(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  const len = Math.max(sa.length, sb.length);
  let diff = sa.length ^ sb.length;
  for (let i = 0; i < len; i++) {
    diff |= (sa.charCodeAt(i) || 0) ^ (sb.charCodeAt(i) || 0);
  }
  return diff === 0 && sa.length > 0;
}

async function hashPrefix(raw, prefix = "key_") {
  const s = String(raw || "");
  if (!s) return `${prefix}anon`;
  try {
    if (typeof crypto !== "undefined" && crypto.subtle && typeof TextEncoder !== "undefined") {
      const bytes = new TextEncoder().encode(s);
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const hex = Array.from(new Uint8Array(digest).slice(0, 6))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      return `${prefix}${hex}`;
    }
  } catch {}
  // Lightweight FNV-1a fallback if subtle crypto is unavailable
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${prefix}${(h >>> 0).toString(16).padStart(8, "0")}`;
}

function parseConfiguredKeys(rawKeys) {
  const entries = [];
  for (const part of String(rawKeys || "").split(",")) {
    const item = part.trim();
    if (!item) continue;
    const colonIdx = item.lastIndexOf(":");
    if (colonIdx > 0) {
      const maybeTier = item.slice(colonIdx + 1).trim().toLowerCase();
      if (/^[a-z0-9_-]{2,24}$/.test(maybeTier)) {
        const tok = item.slice(0, colonIdx).trim();
        if (tok) {
          entries.push({ token: tok, tier: maybeTier });
          continue;
        }
      }
    }
    entries.push({ token: item, tier: "standard" });
  }
  return entries;
}

/**
 * Authenticates an incoming HTTP Request and extracts optional BYOK headers.
 *
 * Returns:
 *   { ok, keyId, tier, isDemo, byokKeys, status?, error? }
 */
export async function authenticateRequest(request, env = null) {
  const byokKeys = {
    openrouterKey: readHeader(request, "x-openrouter-key"),
    parallelKey: readHeader(request, "x-parallel-key"),
    keenableKey: readHeader(request, "x-keenable-key"),
  };

  const token = extractBearerOrApiKey(request);
  const configuredKeys = parseConfiguredKeys(getEnv("FALCONET_API_KEYS", env, ""));
  const hasConfiguredKeys = configuredKeys.length > 0;
  const allowDemoRaw = getEnv("FALCONET_ALLOW_DEMO", env, "1").toLowerCase();
  const allowDemo = allowDemoRaw !== "0" && allowDemoRaw !== "false";

  // 1. Validate against configured FALCONET_API_KEYS env var
  if (token && hasConfiguredKeys) {
    for (const entry of configuredKeys) {
      if (timingSafeStringEqual(token, entry.token)) {
        return {
          ok: true,
          keyId: await hashPrefix(token, "key_"),
          tier: entry.tier,
          isDemo: false,
          byokKeys,
        };
      }
    }
  }

  // 2. Validate against optional Cloudflare KV FALCONET_KEYS (or legacy LS_KEYS) binding
  const keysKv = env && typeof env === "object" ? (env.FALCONET_KEYS || env.LS_KEYS) : null;
  if (token && keysKv && typeof keysKv.get === "function") {
    try {
      const kvRec = await keysKv.get(`key:${token}`, "json");
      if (kvRec && typeof kvRec === "object" && kvRec.revoked !== true && kvRec.active !== false) {
        const tier = String(kvRec.tier || "standard").trim().toLowerCase() || "standard";
        const keyId = kvRec.keyId ? String(kvRec.keyId) : await hashPrefix(token, "kv_");
        return {
          ok: true,
          keyId,
          tier,
          isDemo: false,
          byokKeys,
        };
      }
    } catch {}
  }

  // 3. Full BYOK access (caller provides own OpenRouter + search provider key)
  const hasFullByok = Boolean(byokKeys.openrouterKey && (byokKeys.parallelKey || byokKeys.keenableKey));
  if (hasFullByok) {
    return {
      ok: true,
      keyId: await hashPrefix(byokKeys.openrouterKey, "byok_"),
      tier: "byok",
      isDemo: false,
      byokKeys,
    };
  }

  // 4. Demo / local access when no LS_API_KEYS are configured and demo mode is allowed
  if (!hasConfiguredKeys && allowDemo) {
    const clientIp = extractClientIp(request);
    return {
      ok: true,
      keyId: `demo:${clientIp}`,
      tier: "demo",
      isDemo: true,
      byokKeys,
    };
  }

  // 5. Reject unauthorized requests
  return {
    ok: false,
    keyId: "",
    tier: "none",
    isDemo: false,
    status: 401,
    error: "unauthorized",
    byokKeys,
  };
}

/**
 * In-memory sliding-window rate limiter (safe on both Node and Cloudflare Workers).
 * Periodically prunes expired buckets to bound memory usage.
 */
export function checkRateLimit(keyId, { limitPerMin = 30, windowMs = 60_000, nowMs = Date.now() } = {}) {
  const bucketKey = String(keyId || "anon");
  const limit = Math.max(1, Number(limitPerMin || 30));
  const win = Math.max(1000, Number(windowMs || 60_000));
  const cutoff = nowMs - win;

  rateCheckCount++;
  if (rateCheckCount % 128 === 0 || rateBuckets.size > 1000) {
    for (const [k, timestamps] of rateBuckets.entries()) {
      const last = timestamps[timestamps.length - 1] || 0;
      if (last <= cutoff) rateBuckets.delete(k);
    }
  }

  const prev = rateBuckets.get(bucketKey) || [];
  const active = prev.filter((ts) => ts > cutoff);

  if (active.length >= limit) {
    rateBuckets.set(bucketKey, active);
    const oldest = active[0] || nowMs;
    const resetMs = Math.max(1, oldest + win - nowMs);
    return { ok: false, remaining: 0, resetMs, limit };
  }

  active.push(nowMs);
  rateBuckets.set(bucketKey, active);
  const oldest = active[0] || nowMs;
  const resetMs = Math.max(1, oldest + win - nowMs);
  return {
    ok: true,
    remaining: Math.max(0, limit - active.length),
    resetMs,
    limit,
  };
}

export function resetRateLimits() {
  rateBuckets.clear();
  rateCheckCount = 0;
}

/**
 * Validates `/v1/ask` and MCP `fast_verified_answer` payloads:
 *   - Requires non-empty `question`, `query`, or `questions[]`
 *   - Enforces max 2,500 characters per question
 *   - Enforces max 5 items in `questions[]`
 */
export function validateAskPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "request body must be a JSON object" };
  }

  if (body.questions !== undefined) {
    if (!Array.isArray(body.questions)) {
      return { ok: false, error: "questions must be an array of strings" };
    }
    if (body.questions.length === 0) {
      return { ok: false, error: "questions array must not be empty" };
    }
    if (body.questions.length > MAX_BATCH_QUESTIONS) {
      return { ok: false, error: `questions array supports at most ${MAX_BATCH_QUESTIONS} items` };
    }
    for (let i = 0; i < body.questions.length; i++) {
      const item = body.questions[i];
      if (typeof item !== "string" || !item.trim()) {
        return { ok: false, error: `questions[${i}] must be a non-empty string` };
      }
      if (item.trim().length > MAX_QUESTION_CHARS) {
        return { ok: false, error: `questions[${i}] exceeds maximum length of ${MAX_QUESTION_CHARS} characters` };
      }
    }
    return { ok: true };
  }

  const rawQuestion = body.question !== undefined ? body.question : body.query;
  if (typeof rawQuestion !== "string" || !rawQuestion.trim()) {
    return { ok: false, error: "question is required" };
  }
  if (rawQuestion.trim().length > MAX_QUESTION_CHARS) {
    return { ok: false, error: `question exceeds maximum length of ${MAX_QUESTION_CHARS} characters` };
  }

  return { ok: true };
}
