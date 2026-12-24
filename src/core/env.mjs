/**
 * Runtime-safe environment loader (Node >= 20 + Cloudflare Workers compatible).
 * In Workers, pass `env` explicitly; in Node, loads cross-OS `.env` locations
 * without ever overwriting existing `process.env` values.
 */

export const APP_SLUG = "falconet";

const ALLOWED_DOTENV_KEYS = new Set([
  "OPENROUTER_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "OLLAMA_HOST",
  "OLLAMA_API_KEY",
  "PARALLEL_API_KEY",
  "KEENABLE_API_KEY",
  "EXA_API_KEY",
  "TAVILY_API_KEY",
  "BRAVE_API_KEY",
  "LINKUP_API_KEY",
  "PERPLEXITY_API_KEY",
  "SERPER_API_KEY",
  "SEARXNG_URL",
  "GITHUB_TOKEN",
  "COURTLISTENER_API_TOKEN",
  "STACKEXCHANGE_KEY",
  "CONTACT_EMAIL",
  "TRUEGROUND_CARTRIDGES_DIR",
  "TRUEGROUND_L1_BASE_URL",
]);

let nodeEnvLoaded = false;

export function isCloudflareWorkerRuntime() {
  return Boolean(typeof globalThis !== "undefined" && globalThis.navigator?.userAgent === "Cloudflare-Workers");
}

function isAllowedDotEnvKey(key) {
  if (typeof key !== "string" || !key) return false;
  if (!/^[A-Z][A-Z0-9_]*$/.test(key)) return false;
  if (key.startsWith("FALCONET_") || key.startsWith("LS_")) return true;
  return ALLOWED_DOTENV_KEYS.has(key);
}

function joinForPlatform(platform, ...parts) {
  const isWin = platform === "win32";
  const sep = isWin ? "\\" : "/";
  const cleaned = [];
  for (const raw of parts) {
    if (raw === undefined || raw === null) continue;
    let s = String(raw).trim();
    if (!s) continue;
    if (isWin) s = s.replace(/\//g, "\\");
    if (cleaned.length === 0) {
      const trimmedEnd = s.replace(isWin ? /\\+$/ : /\/+$/, "");
      cleaned.push(trimmedEnd || sep);
    } else {
      const stripped = s.replace(isWin ? /^\\+|\\+$/g : /^\/+|\/+$/, "");
      if (stripped) cleaned.push(stripped);
    }
  }
  if (cleaned.length === 0) return "";
  if (cleaned.length === 1) return cleaned[0];
  const first = cleaned[0];
  const rest = cleaned.slice(1).join(sep);
  if (first === sep) return `${sep}${rest}`;
  return `${first}${sep}${rest}`;
}

function resolveDefaultHome(plat, envObj) {
  const procEnv = typeof process !== "undefined" && process.env ? process.env : {};
  if (plat === "win32") {
    const fromEnv =
      envObj?.USERPROFILE ||
      (envObj?.HOMEDRIVE && envObj?.HOMEPATH ? `${envObj.HOMEDRIVE}${envObj.HOMEPATH}` : "") ||
      envObj?.HOME ||
      "";
    if (fromEnv) return String(fromEnv);
  } else if (envObj?.HOME) {
    return String(envObj.HOME);
  }
  if (typeof process !== "undefined" && typeof process.getBuiltinModule === "function") {
    try {
      const osMod = process.getBuiltinModule("node:os");
      if (osMod?.homedir) return osMod.homedir();
    } catch {
      // Ignore in restricted runtimes
    }
  }
  if (plat === "win32") {
    return String(
      procEnv.USERPROFILE ||
        (procEnv.HOMEDRIVE && procEnv.HOMEPATH ? `${procEnv.HOMEDRIVE}${procEnv.HOMEPATH}` : "") ||
        procEnv.HOME ||
        ""
    );
  }
  return String(procEnv.HOME || procEnv.USERPROFILE || "");
}

export function getAppConfigDir({ platform, env, homeDir } = {}) {
  const plat = platform || (typeof process !== "undefined" && process.platform ? process.platform : "linux");
  const effectiveEnv = env ?? (typeof process !== "undefined" && process.env ? process.env : {});
  const effectiveHome = homeDir !== undefined ? String(homeDir) : resolveDefaultHome(plat, effectiveEnv);

  if (plat === "win32") {
    const appData = String(effectiveEnv?.APPDATA || "").trim();
    const base = appData || joinForPlatform("win32", effectiveHome, "AppData", "Roaming");
    return joinForPlatform("win32", base, APP_SLUG);
  }
  const xdgConfig = String(effectiveEnv?.XDG_CONFIG_HOME || "").trim();
  const base = xdgConfig || joinForPlatform(plat, effectiveHome, ".config");
  return joinForPlatform(plat, base, APP_SLUG);
}

export function getGlobalEnvPath(opts = {}) {
  const plat = opts?.platform || (typeof process !== "undefined" && process.platform ? process.platform : "linux");
  return joinForPlatform(plat, getAppConfigDir(opts), ".env");
}

export async function loadNodeEnv(extraPaths = [], { forceReload = false } = {}) {
  if (isCloudflareWorkerRuntime()) {
    return [];
  }
  if ((nodeEnvLoaded && !forceReload) || typeof process === "undefined" || !process.versions?.node) {
    return [];
  }
  nodeEnvLoaded = true;
  const loaded = [];
  try {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const url = await import("node:url");
    const here = path.dirname(url.fileURLToPath(import.meta.url));
    const packageRoot = path.resolve(here, "../..");
    const homeDir = os.homedir();

    let cwdPath = "";
    try {
      cwdPath = path.resolve(process.cwd());
    } catch {
      cwdPath = "";
    }

    const normPath = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
    let cwdMatchesPackageRoot = false;
    if (cwdPath) {
      if (normPath(cwdPath) === normPath(packageRoot)) {
        cwdMatchesPackageRoot = true;
      } else {
        try {
          if (normPath(fs.realpathSync(cwdPath)) === normPath(fs.realpathSync(packageRoot))) {
            cwdMatchesPackageRoot = true;
          }
        } catch {
          // Ignore realpath failures on virtual or missing paths
        }
      }
    }

    const extras = Array.isArray(extraPaths) ? extraPaths : extraPaths ? [extraPaths] : [];
    const trustedCandidates = [
      ...extras,
      getGlobalEnvPath({ homeDir }),
      homeDir ? path.join(homeDir, `.${APP_SLUG}`, ".env") : "",
      path.join(packageRoot, ".env"),
    ];

    const seen = new Set();
    const loadOneFile = (filePath) => {
      if (!filePath || typeof filePath !== "string") return;
      const resolved = path.resolve(filePath);
      const dedupKey = process.platform === "win32" ? resolved.toLowerCase() : resolved;
      if (seen.has(dedupKey)) return;
      seen.add(dedupKey);
      if (!fs.existsSync(resolved)) return;
      let raw = "";
      try {
        raw = fs.readFileSync(resolved, "utf8");
      } catch {
        return;
      }
      loaded.push(resolved);
      for (const line of raw.replace(/^\uFEFF/, "").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).replace(/^export\s+/, "").trim();
        if (!isAllowedDotEnvKey(key)) continue;
        let val = trimmed.slice(eq + 1).trim();
        if (
          val.length >= 2 &&
          ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
        ) {
          val = val.slice(1, -1);
        } else if (!val.startsWith('"') && !val.startsWith("'")) {
          if (val.startsWith("#")) val = "";
          else val = val.replace(/\s+#.*$/, "").trim();
        }
        if (key && !Object.prototype.hasOwnProperty.call(process.env, key) && val !== "") {
          process.env[key] = val;
        }
      }
    };

    for (const filePath of trustedCandidates) {
      loadOneFile(filePath);
    }

    if (cwdPath && (cwdMatchesPackageRoot || process.env.FALCONET_LOAD_CWD_ENV === "1")) {
      loadOneFile(path.join(cwdPath, ".env"));
    }
  } catch {
    // Non-Node runtimes (Cloudflare Workers) silently skip filesystem reads
  }
  return loaded;
}

function readSingleEnv(name, envObj) {
  if (envObj && typeof envObj === "object") {
    const val = envObj[name];
    if (val !== undefined && val !== null && val !== "" && typeof val !== "function") {
      return String(val).trim();
    }
    if (envObj.__strictByok === true) {
      return null;
    }
  }
  if (typeof process !== "undefined" && process.env && process.env[name]) {
    return String(process.env[name]).trim();
  }
  return null;
}

export function getEnv(name, envObj = null, fallback = "") {
  const direct = readSingleEnv(name, envObj);
  if (direct !== null) return direct;
  if (typeof name === "string" && name.startsWith("FALCONET_")) {
    const legacy = readSingleEnv(`LS_${name.slice("FALCONET_".length)}`, envObj);
    if (legacy !== null) return legacy;
  }
  return fallback;
}

export function resolveRuntimeKeys(envObj = null) {
  const keenableMode = getEnv("FALCONET_KEENABLE_MODE", envObj, "auto").toLowerCase();
  const rawWebStrategy = getEnv("FALCONET_WEB_STRATEGY", envObj, "smart").toLowerCase();
  const webStrategy = ["smart", "dual", "cheapest"].includes(rawWebStrategy) ? rawWebStrategy : "smart";
  const showSavings = !["0", "false"].includes(getEnv("FALCONET_SHOW_SAVINGS", envObj, "1").toLowerCase());
  const rawLlmProvider = getEnv("FALCONET_LLM_PROVIDER", envObj, "auto").toLowerCase();
  const llmProvider = ["auto", "openrouter", "openai", "anthropic", "gemini", "ollama", "custom"].includes(rawLlmProvider)
    ? rawLlmProvider
    : "auto";
  const rawLlmWire = getEnv("FALCONET_LLM_WIRE", envObj, "chat").toLowerCase();
  const llmWire = ["chat", "responses"].includes(rawLlmWire) ? rawLlmWire : "chat";
  const explicitPilotModel = getEnv("FALCONET_PILOT_MODEL", envObj, "");
  const rawDecisionMode = getEnv("FALCONET_DECISION_MODE", envObj, "auto").toLowerCase();
  const decisionMode = ["auto", "decisions", "llm", "heuristic"].includes(rawDecisionMode) ? rawDecisionMode : "auto";
  const explicitDecisionModel = getEnv("FALCONET_DECISION_MODEL", envObj, "");
  const explicitDecisionFastModel = getEnv("FALCONET_DECISION_FAST_MODEL", envObj, "");
  const falconetLlmBaseUrl = getEnv("FALCONET_LLM_BASE_URL", envObj, "");
  const openaiBaseUrl = getEnv("OPENAI_BASE_URL", envObj, "");

  return {
    openrouterKey: getEnv("OPENROUTER_API_KEY", envObj),

    // Search providers
    parallelKey: getEnv("PARALLEL_API_KEY", envObj),
    keenableKey: keenableMode === "keyless" ? "" : getEnv("KEENABLE_API_KEY", envObj),
    exaKey: getEnv("EXA_API_KEY", envObj),
    tavilyKey: getEnv("TAVILY_API_KEY", envObj),
    braveKey: getEnv("BRAVE_API_KEY", envObj),
    linkupKey: getEnv("LINKUP_API_KEY", envObj),
    perplexityKey: getEnv("PERPLEXITY_API_KEY", envObj),
    serperKey: getEnv("SERPER_API_KEY", envObj),
    searxngUrl: getEnv("SEARXNG_URL", envObj),
    searchProviders: getEnv("FALCONET_SEARCH_PROVIDERS", envObj, ""),

    // Universal LLM providers
    llmProvider, // auto|openrouter|openai|anthropic|gemini|ollama|custom
    llmBaseUrl: falconetLlmBaseUrl || openaiBaseUrl,
    falconetLlmBaseUrl,
    openaiBaseUrl,
    llmApiKey: getEnv("FALCONET_LLM_API_KEY", envObj, ""),
    llmWire, // chat|responses
    openaiKey: getEnv("OPENAI_API_KEY", envObj),
    anthropicKey: getEnv("ANTHROPIC_API_KEY", envObj),
    geminiKey: getEnv("GEMINI_API_KEY", envObj),
    ollamaHost: getEnv("OLLAMA_HOST", envObj, ""),
    ollamaApiKey: getEnv("OLLAMA_API_KEY", envObj, ""),

    // Decision model endpoints & routing (OpenRouter /api/v1/decisions, direct SubQ/Liquid/Jev URL, LLM mode, or <1ms heuristic)
    decisionsUrl: getEnv("FALCONET_DECISIONS_URL", envObj, ""),
    decisionsApiKey: getEnv("FALCONET_DECISIONS_API_KEY", envObj, ""),
    decisionMode, // auto|decisions|llm|heuristic

    // Optional structured adapter credentials, custom sources, & polite User-Agent contact
    githubToken: getEnv("GITHUB_TOKEN", envObj),
    courtlistenerToken: getEnv("COURTLISTENER_API_TOKEN", envObj),
    stackexchangeKey: getEnv("STACKEXCHANGE_KEY", envObj),
    localDocsDir: getEnv("FALCONET_LOCAL_DOCS_DIR", envObj, ""),
    sourcesFile: getEnv("FALCONET_SOURCES_FILE", envObj, ""),
    customSources: getEnv("FALCONET_CUSTOM_SOURCES", envObj, ""),
    contactEmail: getEnv("CONTACT_EMAIL", envObj, "hello@falconet.dev"),

    // Security & trust policy flags
    trustWorkspaceSources: ["1", "true", "yes"].includes(getEnv("FALCONET_TRUST_WORKSPACE_SOURCES", envObj, "").toLowerCase()),
    allowPrivateSources: ["1", "true", "yes"].includes(getEnv("FALCONET_ALLOW_PRIVATE_SOURCES", envObj, "").toLowerCase()),
    allowPublicByok: ["1", "true", "yes"].includes(getEnv("FALCONET_ALLOW_PUBLIC_BYOK", envObj, "").toLowerCase()),

    // Model & routing configuration
    pilotModel: explicitPilotModel || "meta/muse-ember-1.1",
    pilotModelExplicit: Boolean(explicitPilotModel),
    deepModel: getEnv("FALCONET_DEEP_MODEL", envObj, ""),
    deepFinalModel: getEnv("FALCONET_DEEP_FINAL_MODEL", envObj, ""),
    decisionModel: explicitDecisionModel || "subquadratic/subq-snap-1.3",
    decisionModelExplicit: Boolean(explicitDecisionModel),
    decisionFastModel: explicitDecisionFastModel || "liquid/d1.3",
    decisionFastModelExplicit: Boolean(explicitDecisionFastModel),
    webStrategy,
    showSavings,
    blockBenchmarkLeaks: ["1", "true", "yes"].includes(getEnv("FALCONET_BLOCK_BENCHMARK_LEAKS", envObj, "").toLowerCase()),
  };
}
