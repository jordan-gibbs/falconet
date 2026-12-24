/**
 * Tech, Security, Code & Model Registry Zero-Key Adapters:
 *   - `osv`:              https://api.osv.dev/v1 (CVE / GHSA / package advisories)
 *   - `github`:           https://api.github.com (repos, latest releases, issues; optional GITHUB_TOKEN)
 *   - `package_registry`: npm + PyPI + crates.io latest versions, licenses, downloads
 *   - `deps_dev`:         https://api.deps.dev/v3 (OpenSSF Scorecard, dependencies, advisories)
 *   - `huggingface`:      https://huggingface.co/api (models & datasets metadata)
 */
import { clipText, fetchWithTimeout, sanitizePublicUrl } from "../core/utils.mjs";

const TECH_UA = "falconet/0.1 (+https://falconet.dev)";
const GH_OWNER_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i;
const GH_REPO_RE = /^[a-z0-9._-]{1,100}$/i;
const PKG_STOPWORDS = new Set([
  "the", "a", "an", "for", "in", "is", "are", "was", "were", "on", "of", "to", "by", "with", "from", "at",
  "what", "which", "who", "how", "why", "when", "where", "version", "release", "latest", "stable", "lts",
  "production", "published", "current", "package", "packages", "library", "libraries", "crate", "crates",
  "module", "sdk", "downloads", "license", "dependencies", "install", "available", "new", "newest",
]);

function encodePathSegments(raw) {
  return String(raw || "")
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export async function searchOsv({ query, timeoutMs = 4000, fetchImpl = fetch }) {
  const t0 = performance.now();
  const q = String(query || "");
  const results = [];
  try {
    // 1. Direct advisory ID lookup (CVE-YYYY-NNNN, GHSA-xxxx-xxxx-xxxx, PYSEC-..., RUSTSEC-...)
    const ids = [...new Set([...q.matchAll(/\b((?:CVE-\d{4}-\d{4,7}|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|PYSEC-\d{4}-\d+|RUSTSEC-\d{4}-\d+|GO-\d{4}-\d+))\b/gi)].map((m) => m[1].toUpperCase()))].slice(0, 3);
    if (ids.length) {
      await Promise.allSettled(
        ids.map(async (id) => {
          const resp = await fetchWithTimeout(`https://api.osv.dev/v1/vulns/${encodeURIComponent(id)}`, { headers: { "User-Agent": TECH_UA } }, timeoutMs, fetchImpl);
          if (!resp.ok) return;
          const v = await resp.json();
          const affected = (v.affected || [])
            .slice(0, 4)
            .map((a) => {
              const pkg = a.package ? `${a.package.ecosystem}:${a.package.name}` : "";
              const fixed = (a.ranges || [])
                .flatMap((r) => r.events || [])
                .filter((ev) => ev.fixed)
                .map((ev) => ev.fixed);
              return `${pkg}${fixed.length ? ` (fixed in ${fixed.slice(0, 3).join(", ")})` : ""}`;
            })
            .filter(Boolean)
            .join("; ");
          const sev = v.database_specific?.severity || (v.severity || []).map((s) => `${s.type}:${s.score}`).join(", ");
          results.push({
            url: `https://osv.dev/vulnerability/${encodeURIComponent(v.id || id)}`,
            host: "osv.dev",
            title: `OSV Advisory ${v.id || id}: ${v.summary || ""}`,
            published_at: String(v.published || v.modified || "").slice(0, 10),
            text: clipText(
              `ID: ${v.id || id} | Aliases: ${(v.aliases || []).join(", ") || "none"} | Severity: ${sev || "n/a"} | Published: ${String(v.published || "").slice(0, 10)} | Affected/Fixed: ${affected || "n/a"} | Summary: ${v.summary || ""} | Details: ${v.details || ""}`,
              1400
            ),
            origin: "structured",
            provider: "osv",
            authority: 4.9,
          });
        })
      );
    }

    // 2. Ecosystem + package query if no direct CVE ID matched
    if (!results.length) {
      const ecoMatch = q.match(/\b(npm|pypi|python|pip|cargo|rust|crates\.io|go|golang|maven|rubygems)\s+(?:package\s+)?([@a-z0-9_./-]{2,60})/i);
      if (ecoMatch) {
        const rawEco = ecoMatch[1].toLowerCase();
        const ecosystem =
          rawEco === "npm" ? "npm"
          : rawEco === "pypi" || rawEco === "python" || rawEco === "pip" ? "PyPI"
          : rawEco === "cargo" || rawEco === "rust" || rawEco === "crates.io" ? "crates.io"
          : rawEco === "go" || rawEco === "golang" ? "Go"
          : rawEco === "maven" ? "Maven"
          : "RubyGems";
        const pkgName = ecoMatch[2].replace(/[?,.:;)]+$/, "");
        const resp = await fetchWithTimeout(
          "https://api.osv.dev/v1/query",
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "User-Agent": TECH_UA },
            body: JSON.stringify({ package: { name: pkgName, ecosystem } }),
          },
          timeoutMs,
          fetchImpl
        );
        if (resp.ok) {
          const data = await resp.json();
          const vulns = (data?.vulns || [])
            .sort((a, b) => String(b.published || "").localeCompare(String(a.published || "")))
            .slice(0, 4);
          for (const v of vulns) {
            results.push({
              url: `https://osv.dev/vulnerability/${encodeURIComponent(v.id)}`,
              host: "osv.dev",
              title: `OSV ${v.id} (${ecosystem}:${pkgName}): ${v.summary || ""}`,
              published_at: String(v.published || "").slice(0, 10),
              text: clipText(`OSV ${v.id} for ${ecosystem}:${pkgName} | Aliases: ${(v.aliases || []).join(", ")} | Published: ${String(v.published || "").slice(0, 10)} | Summary: ${v.summary || ""}`, 900),
              origin: "structured",
              provider: "osv",
              authority: 4.8,
            });
          }
        }
      }
    }

    return { ok: true, adapter: "osv", results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return { ok: false, adapter: "osv", results, elapsed_ms: Math.round(performance.now() - t0), error: String(err?.message || err) };
  }
}

export async function searchGitHub({ query, token = "", timeoutMs = 4000, fetchImpl = fetch }) {
  const t0 = performance.now();
  const cleanToken = String(token || "").trim();
  const redactToken = (msg) => (cleanToken && cleanToken.length >= 4 ? String(msg || "").replaceAll(cleanToken, "[REDACTED]") : String(msg || ""));
  const headers = { Accept: "application/vnd.github+json", "User-Agent": TECH_UA };
  if (cleanToken) headers.Authorization = `Bearer ${cleanToken}`;
  const results = [];

  try {
    const q = String(query || "");
    const repoMatch = q.match(/(?:github\.com\/|\b)([a-z0-9_.-]{1,39}\/[a-z0-9_.-]{1,100})(?![a-z0-9_.-])/i);
    if (repoMatch && !/^(?:v\d|http|npm|pypi|api|src|docs)\//i.test(repoMatch[1])) {
      const slug = repoMatch[1].replace(/[.,;!?)]+$/, "");
      const parts = slug.split("/");
      const owner = parts.length === 2 ? parts[0] : "";
      const repoName = parts.length === 2 ? parts[1] : "";
      const validSlug =
        parts.length === 2 &&
        GH_OWNER_RE.test(owner) &&
        GH_REPO_RE.test(repoName) &&
        repoName !== "." &&
        repoName !== "..";

      if (validSlug) {
        const encodedSlug = `${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`;
        const [repoResp, relResp] = await Promise.all([
          fetchWithTimeout(`https://api.github.com/repos/${encodedSlug}`, { headers }, timeoutMs, fetchImpl),
          fetchWithTimeout(`https://api.github.com/repos/${encodedSlug}/releases/latest`, { headers }, timeoutMs, fetchImpl),
        ]);
        if (repoResp.ok) {
          const repo = await repoResp.json();
          const rel = relResp.ok ? await relResp.json() : null;
          const relStr = rel?.tag_name
            ? `Latest release: ${rel.tag_name} (${String(rel.published_at || "").slice(0, 10)}) - ${clipText(rel.body || rel.name || "", 360)}`
            : "";
          const fallbackUrl = `https://github.com/${encodedSlug}`;
          const safeUrl = sanitizePublicUrl(repo.html_url || fallbackUrl);
          const finalUrl = safeUrl.ok ? safeUrl : sanitizePublicUrl(fallbackUrl);
          if (finalUrl.ok) {
            results.push({
              url: finalUrl.url,
              host: finalUrl.host || "github.com",
              title: `GitHub Repo ${repo.full_name} (${repo.stargazers_count?.toLocaleString("en-US") || 0} stars)`,
              published_at: String(rel?.published_at || repo.pushed_at || "").slice(0, 10),
              text: clipText(
                `Repository: ${repo.full_name} | Stars: ${repo.stargazers_count} | Forks: ${repo.forks_count} | Language: ${repo.language || "n/a"} | License: ${repo.license?.spdx_id || "n/a"} | Archived: ${Boolean(repo.archived)} | Updated: ${String(repo.pushed_at || "").slice(0, 10)} | Description: ${repo.description || ""} | ${relStr}`,
                1300
              ),
              origin: "structured",
              provider: "github",
              authority: 4.5,
            });
          }
        }
      }
    }

    if (!results.length) {
      const cleanQ = q
        .replace(/\b(github|repo|repository|latest|release|version|what|is|the|stars|license)\b/gi, " ")
        .replace(/[?!]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/(?:\s+\b(?:on|in|for|about)\b)+$/i, "")
        .replace(/^\b(?:on|in|for|about)\b\s+/i, "")
        .trim()
        .slice(0, 120);
      if (cleanQ) {
        const resp = await fetchWithTimeout(
          `https://api.github.com/search/repositories?q=${encodeURIComponent(cleanQ)}&sort=stars&per_page=3`,
          { headers },
          timeoutMs,
          fetchImpl
        );
        if (resp.ok) {
          const data = await resp.json();
          for (const repo of (data?.items || []).slice(0, 3)) {
            const safeUrl = sanitizePublicUrl(repo.html_url || "");
            if (!safeUrl.ok) continue;
            results.push({
              url: safeUrl.url,
              host: safeUrl.host || "github.com",
              title: `GitHub: ${repo.full_name} (${repo.stargazers_count?.toLocaleString("en-US") || 0} stars)`,
              published_at: String(repo.pushed_at || "").slice(0, 10),
              text: clipText(
                `Repository: ${repo.full_name} | Stars: ${repo.stargazers_count} | Language: ${repo.language || "n/a"} | License: ${repo.license?.spdx_id || "n/a"} | Archived: ${Boolean(repo.archived)} | Pushed: ${String(repo.pushed_at || "").slice(0, 10)} | ${repo.description || ""}`,
                800
              ),
              origin: "structured",
              provider: "github",
              authority: 4.3,
            });
          }
        }
      }
    }

    return { ok: true, adapter: "github", results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return { ok: false, adapter: "github", results, elapsed_ms: Math.round(performance.now() - t0), error: redactToken(err?.message || err) };
  }
}

function extractPackageCandidates(query) {
  const q = String(query || "");
  const out = [];
  const pushCand = (system, rawName) => {
    const name = String(rawName || "").replace(/[?,.:;)]+$/, "").trim();
    if (name.length < 2) return;
    if (PKG_STOPWORDS.has(name.toLowerCase())) return;
    if (out.some((x) => x.name.toLowerCase() === name.toLowerCase() && x.system === system)) return;
    out.push({ system, name });
  };

  // Scoped npm packages like @clerk/clerk-react
  for (const m of q.matchAll(/(@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*)/gi)) {
    pushCand("npm", m[1].toLowerCase());
  }
  // Explicit ecosystem + pkg name
  const mExplicit = q.match(/\b(npm|node|js|ts|pypi|pip|python|crates?\.io|cargo|rust)\s+(?:package|crate|library|module|sdk)?\s*`?([a-z0-9][a-z0-9._-]{1,50})`?/i);
  if (mExplicit) {
    const eco = mExplicit[1].toLowerCase();
    const sys = eco.startsWith("py") || eco === "pip" ? "pypi" : eco.startsWith("crate") || eco === "cargo" || eco === "rust" ? "cargo" : "npm";
    pushCand(sys, mExplicit[2]);
  }
  // "latest <stable|lts|production|published|current>? version|release of <pkg>"
  const mVer = q.match(
    /\b(?:latest\s+(?:(?:stable|lts|production|published|current)\s+)?(?:version|release)|current\s+(?:(?:stable|lts|production|published)\s+)?(?:version|release)|downloads?|license|dependencies)\s+(?:of|for)\s+(?:the\s+)?(?:npm|pypi|python|rust|cargo)?\s*(?:package|crate|library|module|sdk)?\s*`?([@a-z0-9][a-z0-9._/-]{1,50})`?/i
  );
  if (mVer) {
    const sys = /\b(pypi|python|pip)\b/i.test(q) ? "pypi" : /\b(rust|cargo|crate)\b/i.test(q) ? "cargo" : "npm";
    pushCand(sys, mVer[1]);
  }
  // Reverse "<pkg> on (npm|pypi|crates.io|cargo)"
  for (const mRev of q.matchAll(/`?([@a-z0-9][a-z0-9._/-]{1,50})`?\s+(?:package\s+|crate\s+)?on\s+(npm|pypi|crates\.io|cargo)\b/gi)) {
    const eco = mRev[2].toLowerCase();
    const sys = eco === "pypi" ? "pypi" : eco === "npm" ? "npm" : "cargo";
    pushCand(sys, mRev[1]);
  }
  return out.slice(0, 2);
}

export async function searchPackageRegistry({ query, timeoutMs = 4000, fetchImpl = fetch }) {
  const t0 = performance.now();
  const cands = extractPackageCandidates(query);
  if (!cands.length) return { ok: true, adapter: "package_registry", results: [], elapsed_ms: 0 };

  const results = [];
  await Promise.allSettled(
    cands.map(async ({ system, name }) => {
      if (system === "npm") {
        const [metaResp, dlResp] = await Promise.all([
          fetchWithTimeout(`https://registry.npmjs.org/${encodeURIComponent(name)}/latest`, { headers: { "User-Agent": TECH_UA } }, timeoutMs, fetchImpl),
          fetchWithTimeout(`https://api.npmjs.org/downloads/point/last-month/${encodeURIComponent(name)}`, { headers: { "User-Agent": TECH_UA } }, timeoutMs, fetchImpl),
        ]);
        if (!metaResp.ok) return;
        const meta = await metaResp.json();
        const dl = dlResp.ok ? await dlResp.json() : null;
        const safe = sanitizePublicUrl(`https://www.npmjs.com/package/${encodePathSegments(name)}`);
        if (!safe.ok) return;
        results.push({
          url: safe.url,
          host: safe.host || "npmjs.com",
          title: `npm package ${meta.name}@${meta.version}`,
          published_at: "",
          text: clipText(
            `npm package: ${meta.name} | Latest version: ${meta.version} | License: ${typeof meta.license === "string" ? meta.license : meta.license?.type || "n/a"} | Last-month downloads: ${dl?.downloads ? dl.downloads.toLocaleString("en-US") : "n/a"} | Deprecated: ${meta.deprecated || "no"} | Engines: ${JSON.stringify(meta.engines || {})} | Description: ${meta.description || ""}`,
            1000
          ),
          origin: "structured",
          provider: "package_registry",
          authority: 4.8,
        });
      } else if (system === "pypi") {
        const resp = await fetchWithTimeout(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`, { headers: { "User-Agent": TECH_UA } }, timeoutMs, fetchImpl);
        if (!resp.ok) return;
        const data = await resp.json();
        const info = data?.info || {};
        const latestRel = data?.releases?.[info.version]?.[0];
        const safe = sanitizePublicUrl(`https://pypi.org/project/${encodeURIComponent(name)}/`);
        if (!safe.ok) return;
        results.push({
          url: safe.url,
          host: safe.host || "pypi.org",
          title: `PyPI package ${info.name} ${info.version}`,
          published_at: String(latestRel?.upload_time_iso_8601 || "").slice(0, 10),
          text: clipText(
            `PyPI package: ${info.name} | Latest version: ${info.version} | Uploaded: ${String(latestRel?.upload_time_iso_8601 || "").slice(0, 10)} | Requires-Python: ${info.requires_python || "n/a"} | License: ${info.license_expression || info.license || "n/a"} | Summary: ${info.summary || ""}`,
            1000
          ),
          origin: "structured",
          provider: "package_registry",
          authority: 4.8,
        });
      } else if (system === "cargo") {
        const resp = await fetchWithTimeout(`https://crates.io/api/v1/crates/${encodeURIComponent(name)}`, { headers: { "User-Agent": TECH_UA } }, timeoutMs, fetchImpl);
        if (!resp.ok) return;
        const data = await resp.json();
        const c = data?.crate || {};
        const safe = sanitizePublicUrl(`https://crates.io/crates/${encodeURIComponent(name)}`);
        if (!safe.ok) return;
        results.push({
          url: safe.url,
          host: safe.host || "crates.io",
          title: `crates.io crate ${c.name} ${c.max_stable_version || c.newest_version || ""}`,
          published_at: String(c.updated_at || "").slice(0, 10),
          text: clipText(
            `Rust crate: ${c.name} | Latest stable: ${c.max_stable_version || c.newest_version || "n/a"} | Total downloads: ${c.downloads?.toLocaleString("en-US") || "n/a"} | Recent downloads: ${c.recent_downloads?.toLocaleString("en-US") || "n/a"} | Description: ${c.description || ""}`,
            900
          ),
          origin: "structured",
          provider: "package_registry",
          authority: 4.8,
        });
      }
    })
  );

  return { ok: true, adapter: "package_registry", results, elapsed_ms: Math.round(performance.now() - t0) };
}

export async function searchDepsDev({ query, timeoutMs = 4000, fetchImpl = fetch }) {
  const t0 = performance.now();
  const cands = extractPackageCandidates(query);
  if (!cands.length) return { ok: true, adapter: "deps_dev", results: [], elapsed_ms: 0 };

  const results = [];
  await Promise.allSettled(
    cands.map(async ({ system, name }) => {
      const sysMap = { npm: "npm", pypi: "pypi", cargo: "cargo", go: "go" };
      const sys = sysMap[system] || "npm";
      const resp = await fetchWithTimeout(
        `https://api.deps.dev/v3/systems/${sys}/packages/${encodeURIComponent(name)}`,
        { headers: { "User-Agent": TECH_UA } },
        timeoutMs,
        fetchImpl
      );
      if (!resp.ok) return;
      const pkg = await resp.json();
      const versions = Array.isArray(pkg?.versions) ? pkg.versions : [];
      const def = versions.find((v) => v.isDefault) || versions[versions.length - 1];
      if (!def?.versionKey?.version) return;
      const ver = def.versionKey.version;
      const vResp = await fetchWithTimeout(
        `https://api.deps.dev/v3/systems/${sys}/packages/${encodeURIComponent(name)}/versions/${encodeURIComponent(ver)}`,
        { headers: { "User-Agent": TECH_UA } },
        timeoutMs,
        fetchImpl
      );
      const vData = vResp.ok ? await vResp.json() : {};
      const advisories = (vData.advisoryKeys || []).map((a) => a.id).join(", ") || "none";
      const licenses = (vData.licenses || []).join(", ") || "n/a";
      results.push({
        url: `https://deps.dev/${sys}/${encodeURIComponent(name)}/${encodeURIComponent(ver)}`,
        host: "deps.dev",
        title: `deps.dev ${sys}/${name}@${ver}`,
        published_at: String(def.publishedAt || "").slice(0, 10),
        text: clipText(
          `deps.dev package: ${sys}/${name} | Default version: ${ver} | Published: ${String(def.publishedAt || "").slice(0, 10)} | Licenses: ${licenses} | Known advisories on default version: ${advisories} | Total published versions: ${versions.length}`,
          900
        ),
        origin: "structured",
        provider: "deps_dev",
        authority: 4.8,
      });
    })
  );

  return { ok: true, adapter: "deps_dev", results, elapsed_ms: Math.round(performance.now() - t0) };
}

export async function searchHuggingFace({ query, timeoutMs = 4000, fetchImpl = fetch }) {
  const t0 = performance.now();
  try {
    const q = String(query || "");
    const isDataset = /\bdataset(s)?\b/i.test(q);
    const kind = isDataset ? "datasets" : "models";
    const cleanQ = q
      .replace(/\b(hugging\s*face|huggingface|hf|model|models|dataset|datasets|downloads|license|what|is|the|latest|popular)\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 100);
    if (!cleanQ) return { ok: true, adapter: "huggingface", results: [], elapsed_ms: 0 };

    const resp = await fetchWithTimeout(
      `https://huggingface.co/api/${kind}?search=${encodeURIComponent(cleanQ)}&sort=downloads&direction=-1&limit=4`,
      { headers: { "User-Agent": TECH_UA } },
      timeoutMs,
      fetchImpl
    );
    if (!resp.ok) {
      return { ok: false, adapter: "huggingface", results: [], elapsed_ms: Math.round(performance.now() - t0), error: `HTTP ${resp.status}` };
    }
    const items = await resp.json();
    const results = [];
    for (const m of (Array.isArray(items) ? items : []).slice(0, 4)) {
      const id = String(m.id || m.modelId || "").trim();
      const encodedId = encodePathSegments(id);
      if (!encodedId) continue;
      const licTag = (m.tags || []).find((t) => String(t).startsWith("license:")) || "";
      const rawUrl = isDataset ? `https://huggingface.co/datasets/${encodedId}` : `https://huggingface.co/${encodedId}`;
      const safe = sanitizePublicUrl(rawUrl);
      if (!safe.ok) continue;
      results.push({
        url: safe.url,
        host: safe.host || "huggingface.co",
        title: `Hugging Face ${isDataset ? "Dataset" : "Model"}: ${id}`,
        published_at: String(m.lastModified || m.createdAt || "").slice(0, 10),
        text: clipText(
          `Hugging Face ${isDataset ? "dataset" : "model"}: ${id} | Downloads (30d): ${m.downloads?.toLocaleString("en-US") ?? "n/a"} | Likes: ${m.likes ?? "n/a"} | Task: ${m.pipeline_tag || "n/a"} | ${licTag || "license: n/a"} | Gated: ${Boolean(m.gated)} | Last modified: ${String(m.lastModified || "").slice(0, 10)}`,
          900
        ),
        origin: "structured",
        provider: "huggingface",
        authority: 4.5,
      });
    }
    return { ok: true, adapter: "huggingface", results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return { ok: false, adapter: "huggingface", results: [], elapsed_ms: Math.round(performance.now() - t0), error: String(err?.message || err) };
  }
}
