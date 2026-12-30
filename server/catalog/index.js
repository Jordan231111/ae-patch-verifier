const catalog = require("../../catalog.json");
const { config, githubRequest } = require("../../api/_shared/github");
const inputs = require("../../scripts/catalog/inputs.json");
const { recipe } = require("../../api/_shared/recipes");
const editionApps = new Map(catalog.apps.flatMap(app => app.variants.map(v => [v.id, app.id])));
const preparedEditions = new Map(catalog.apps.flatMap(app => inputs[app.id]?.engine
  ? app.variants.map(v => [v.id, inputs[app.id].engine]) : []));
const repository = "Jordan231111/ae-patch-verifier";
const origin = `https://github.com/${repository}/releases/download/`;
const readyBranch = "workshop-ready";
const library = JSON.stringify({ apps: catalog.apps.map(({ id, name, statusUrl, variants }) => ({
  id, name, statusUrl, ...(inputs[id]?.engine && { preparedOnly: true }),
  ...(inputs[id]?.engine?.startsWith("microg-") && { requiresMicrog: true }),
  variants: variants.map(({ id, packageName, label, architecture }) =>
    ({ id, packageName, label, architecture }))
})) });

function validContract(id, next) {
  const engine = preparedEditions.get(id);
  if (!engine) return true;
  if (engine.startsWith("microg-") && next.recipe !== recipe(editionApps.get(id))) return false;
  const hex = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  return next.packagingSchema === 1 && hex(next.moduleDigest) && hex(next.requestKey) &&
    hex(next.requirementsDigest) && (engine === "embedded-v1" ? !next.companionDigest : hex(next.companionDigest));
}

function mergeReady(seed, records) {
  return { apps: seed.apps.map(app => ({
    ...app,
    variants: app.variants.map(variant => {
      const next = records?.[variant.id];
      if (app.statusUrl || !next || !validContract(variant.id, next) || typeof next.version !== "string"
          || !/^[\w.-]+$/.test(next.version) || !/^[a-f0-9]{64}$/.test(next.sha256)
          || next.signer !== variant.signer || !Number.isSafeInteger(next.versionCode)
          || next.versionCode < (variant.versionCode ?? 1) || !Number.isSafeInteger(next.sizeBytes) || next.sizeBytes < 1
          || !Number.isFinite(Date.parse(next.updatedAt)) || (variant.updatedAt && Date.parse(next.updatedAt) < Date.parse(variant.updatedAt))) {
        return variant;
      }
      const expected = `${origin}catalog-${variant.id}-${next.sha256.slice(0, 20)}/${variant.id}-${next.version}.apks`;
      if (next.downloadUrl !== expected) return variant;
      const { version, versionCode, sizeBytes, sha256, updatedAt, downloadUrl } = next;
      const merged = { ...variant, version, versionCode, sizeBytes, sha256, updatedAt, downloadUrl };
      for (const field of ["moduleVersion", "moduleSha", "moduleDigest", "requestKey", "recipe",
                           "companionDigest", "loaderBuild", "requirementsDigest", "packagingSchema"]) {
        if (next[field]) merged[field] = next[field];
        else delete merged[field];
      }
      return merged;
    })
  })) };
}

async function handler(req, res) {
  if (!["GET", "HEAD"].includes(req.method)) {
    res.setHeader("allow", "GET, HEAD");
    res.statusCode = 405;
    return res.end();
  }
  const libraryOnly = new URL(req.url, "https://localhost").searchParams.get("view") === "library";
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "public, max-age=30");
  res.setHeader("vercel-cdn-cache-control", libraryOnly ? "public, s-maxage=60, stale-while-revalidate=300" : "public, s-maxage=30");
  res.statusCode = 200;
  if (req.method === "HEAD") return res.end();
  if (libraryOnly) return res.end(library);
  const cfg = config();
  let records;
  if (cfg.githubToken) {
    try {
      const response = await githubRequest({ ...cfg, githubTimeoutMs: 1500 }, {
        method: "GET", apiPath: `/repos/${repository}/contents/ready.json?ref=${readyBranch}`,
        accept: "application/vnd.github.raw+json"
      });
      if (response.status === 200) records = JSON.parse(response.body);
    } catch {
      // The public copy is available during an authenticated API outage.
    }
  }
  if (!records) {
    try {
      const response = await fetch(`https://raw.githubusercontent.com/${repository}/${readyBranch}/ready.json`,
        { signal: AbortSignal.timeout(cfg.githubToken ? 1000 : 2500) });
      if (response.ok) records = await response.json();
    } catch {
      // Only edition metadata is available without a verified receipt.
    }
  }
  res.end(JSON.stringify(mergeReady(catalog, records)));
}

module.exports = handler;
module.exports.mergeReady = mergeReady;
module.exports.library = library;
