#!/usr/bin/env node
/**
 * Zero-dep Trueground L1 Cartridge Mirror & Cloudflare R2 Sync Script (`scripts/sync_l1_r2.mjs`).
 *
 * Reads `cartridges/tree.json` (or `TRUEGROUND_CARTRIDGES_DIR`) and every active leaf `bundle.json`,
 * writes a clean deployable static / R2 mirror to `dist/l1/` (with `tree.json`,
 * `<rel_dir>/bundle.json`, and `manifest.json`), and prints exact `wrangler r2 object put`
 * and Cloudflare Pages upload commands.
 *
 * Usage:
 *   node scripts/sync_l1_r2.mjs
 *   node scripts/sync_l1_r2.mjs --src ./cartridges --out dist/l1
 *   node scripts/sync_l1_r2.mjs --upload-r2 falconet-l1
 *   node scripts/sync_l1_r2.mjs --dry-run
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");

function parseArgs(argv) {
  const opts = {
    src: process.env.TRUEGROUND_CARTRIDGES_DIR || path.resolve(repoRoot, "cartridges"),
    out: path.resolve(repoRoot, "dist/l1"),
    uploadR2: "",
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      opts.help = true;
    } else if (a === "--dry-run") {
      opts.dryRun = true;
    } else if (a === "--src" && argv[i + 1]) {
      opts.src = path.resolve(argv[++i]);
    } else if (a === "--out" && argv[i + 1]) {
      opts.out = path.resolve(argv[++i]);
    } else if (a === "--upload-r2" && argv[i + 1]) {
      opts.uploadR2 = String(argv[++i]).trim();
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return opts;
}

const SAFE_REL_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

function cleanRelDir(relDir) {
  const normalized = String(relDir || "")
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  if (!normalized) return "";
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || !SAFE_REL_SEGMENT_RE.test(seg)) {
      throw new Error(`Unsafe rel_dir segment in tree.json: "${relDir}"`);
    }
  }
  return segments.join("/");
}

function isRealPathInside(realTarget, realRoot) {
  const rel = path.relative(realRoot, realTarget);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function runWranglerPut(bucket, objectKey, localFilePath) {
  const cmd = process.platform === "win32" ? "npx.cmd" : "npx";
  const args = [
    "wrangler",
    "r2",
    "object",
    "put",
    `${bucket}/${objectKey}`,
    "--file",
    localFilePath,
    "--content-type",
    "application/json",
    "--remote",
  ];
  const res = spawnSync(cmd, args, {
    cwd: repoRoot,
    stdio: "pipe",
    encoding: "utf8",
  });
  return {
    ok: res.status === 0,
    status: res.status,
    stderr: String(res.stderr || "").trim(),
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        "Usage: node scripts/sync_l1_r2.mjs [options]",
        "",
        "Options:",
        "  --src <dir>            Source cartridges directory (default: $TRUEGROUND_CARTRIDGES_DIR or ./cartridges)",
        "  --out <dir>            Output mirror directory (default: dist/l1)",
        "  --upload-r2 <bucket>   Upload mirrored files to Cloudflare R2 via wrangler",
        "  --dry-run              Inspect source files and print commands without writing/uploading",
        "  -h, --help             Show this help message",
      ].join("\n")
    );
    return;
  }

  if (opts.uploadR2 && !/^[a-z0-9][a-z0-9-]{1,62}$/.test(opts.uploadR2)) {
    throw new Error(`Invalid R2 bucket name: ${opts.uploadR2}`);
  }

  const treeSrcPath = path.join(opts.src, "tree.json");
  if (!fs.existsSync(treeSrcPath)) {
    throw new Error(`tree.json not found at ${treeSrcPath}`);
  }

  const srcRealRoot = fs.realpathSync(opts.src);
  const realTreeSrcPath = fs.realpathSync(treeSrcPath);
  if (!isRealPathInside(realTreeSrcPath, srcRealRoot)) {
    throw new Error(`Refusing to read tree.json outside source root: ${treeSrcPath}`);
  }

  const treeRaw = fs.readFileSync(realTreeSrcPath);
  const tree = JSON.parse(treeRaw.toString("utf8"));
  const allNodes = Array.isArray(tree?.nodes) ? tree.nodes : [];
  const activeNodes = allNodes.filter((n) => n && n.path && n.rel_dir && n.status !== "disabled");

  const copiedFiles = [];
  const missingLeaves = [];
  let totalBytes = treeRaw.length;

  if (!opts.dryRun) {
    fs.mkdirSync(opts.out, { recursive: true });
    fs.writeFileSync(path.join(opts.out, "tree.json"), treeRaw);
  }

  copiedFiles.push({
    key: "tree.json",
    localPath: path.join(opts.out, "tree.json"),
    bytes: treeRaw.length,
    sha256: sha256Hex(treeRaw),
    leaf_path: null,
    version: tree.format ?? null,
    verified_at: tree.updated_at || null,
  });

  for (const node of activeNodes) {
    const safeRel = cleanRelDir(node.rel_dir);
    if (!safeRel) continue;
    const bundleSrc = path.join(opts.src, safeRel, "bundle.json");
    if (!fs.existsSync(bundleSrc)) {
      missingLeaves.push(node.path);
      continue;
    }

    const realBundleSrc = fs.realpathSync(bundleSrc);
    if (!isRealPathInside(realBundleSrc, srcRealRoot)) {
      throw new Error(`Refusing to read bundle outside source root: ${node.rel_dir}`);
    }

    const raw = fs.readFileSync(realBundleSrc);
    const outPath = path.join(opts.out, safeRel, "bundle.json");
    if (!opts.dryRun) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, raw);
    }

    totalBytes += raw.length;
    copiedFiles.push({
      key: `${safeRel}/bundle.json`,
      localPath: outPath,
      bytes: raw.length,
      sha256: sha256Hex(raw),
      leaf_path: node.path,
      version: node.version ?? null,
      verified_at: node.verified_at || node.last_successful_fetch_at || null,
    });
  }

  const manifestObj = {
    generated_at: new Date().toISOString(),
    source_updated_at: tree.updated_at || null,
    active_leaves: activeNodes.length,
    copied_bundles: copiedFiles.length - 1,
    missing_bundles: missingLeaves,
    total_bytes: totalBytes,
    files: copiedFiles.map(({ localPath, ...rest }) => rest),
  };

  const manifestRaw = Buffer.from(JSON.stringify(manifestObj, null, 2) + "\n", "utf8");
  const manifestOutPath = path.join(opts.out, "manifest.json");
  if (!opts.dryRun) {
    fs.writeFileSync(manifestOutPath, manifestRaw);
  }

  const uploadQueue = [
    ...copiedFiles,
    { key: "manifest.json", localPath: manifestOutPath, bytes: manifestRaw.length },
  ];

  const relOut = path.relative(repoRoot, opts.out).replace(/\\/g, "/") || "dist/l1";
  const sampleLeaf = copiedFiles.find((f) => f.key !== "tree.json");
  const demoBucket = opts.uploadR2 || "falconet-l1";

  console.log(`Trueground L1 mirror ${opts.dryRun ? "(dry-run)" : "ready"}:`);
  console.log(`  Source:          ${opts.src}`);
  console.log(`  Output:          ${opts.out}`);
  console.log(`  Active leaves:   ${activeNodes.length}`);
  console.log(`  Bundled files:   ${copiedFiles.length - 1} (${formatBytes(totalBytes)})`);
  console.log(`  Missing bundles: ${missingLeaves.length}`);
  console.log("");
  console.log("Cloudflare R2 upload commands:");
  console.log(`  npx wrangler r2 bucket create ${demoBucket}`);
  console.log(`  npx wrangler r2 object put ${demoBucket}/tree.json --file ${relOut}/tree.json --content-type application/json --remote`);
  console.log(`  npx wrangler r2 object put ${demoBucket}/manifest.json --file ${relOut}/manifest.json --content-type application/json --remote`);
  if (sampleLeaf) {
    console.log(
      `  npx wrangler r2 object put ${demoBucket}/${sampleLeaf.key} --file ${relOut}/${sampleLeaf.key} --content-type application/json --remote`
    );
  }
  console.log(`  # Or upload all ${uploadQueue.length} files automatically:`);
  console.log(`  node scripts/sync_l1_r2.mjs --upload-r2 ${demoBucket}`);
  console.log("");
  console.log("Cloudflare Pages static mirror commands (for FALCONET_L1_BASE_URL):");
  console.log(`  npx wrangler pages deploy ${relOut} --project-name falconet-l1`);
  console.log(`  # Then set FALCONET_L1_BASE_URL = "https://falconet-l1.pages.dev" in wrangler.toml`);

  if (opts.uploadR2 && !opts.dryRun) {
    console.log("");
    console.log(`Uploading ${uploadQueue.length} objects to R2 bucket "${opts.uploadR2}"...`);
    let uploaded = 0;
    let failed = 0;
    for (const item of uploadQueue) {
      const res = runWranglerPut(opts.uploadR2, item.key, item.localPath);
      if (res.ok) {
        uploaded++;
      } else {
        failed++;
        console.error(`  FAILED ${item.key}: ${res.stderr || `exit ${res.status}`}`);
      }
    }
    console.log(`R2 upload finished: ${uploaded}/${uploadQueue.length} succeeded, ${failed} failed.`);
    if (failed > 0) process.exitCode = 1;
  }
}

try {
  main();
} catch (err) {
  console.error(`sync_l1_r2 error: ${err?.message || err}`);
  process.exitCode = 1;
}
