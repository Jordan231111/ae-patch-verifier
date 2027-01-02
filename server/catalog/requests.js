const crypto = require("node:crypto");
const { config, githubJson, githubRequest, resolveModuleCommit, onceworldModuleConfig, allrelicModuleConfig } = require("../../api/_shared/github");
const { resolveLatestPlayListing, resolveBuildVersion } = require("../../api/_shared/googleplay");
const { mergeReady } = require("./index");
const { transferRecord, cachedRedirect, transferRedirect } = require("./transfer");
const catalog = require("../../catalog.json");
const inputs = require("../../scripts/catalog/inputs.json");
const { recipe, requiredSplits } = require("../../api/_shared/recipes");

const branch = "workshop-ready";
const pending = new Map();
const polling = new Map();
const moduleLookups = new Map();
const playLookups = new Map();

// No completed result survives an upstream update. Only concurrent readers share work.
function inFlight(requests, key, load) {
  if (!requests.has(key)) requests.set(key, load().finally(() => requests.delete(key)));
  return requests.get(key);
}

function entry(id) {
  for (const app of catalog.apps) {
    const variant = app.variants.find(v => v.id === id);
    if (variant && !app.statusUrl) return { app, variant };
  }
  return null;
}

async function readFile(cfg, path) {
  try {
    const apiPath = `/repos/${cfg.githubOwner}/${cfg.githubRepo}/contents/${path}?ref=${branch}`;
    const file = await githubJson(cfg, "GET", apiPath);
    if (file.encoding === "none") {
      const raw = await githubRequest(cfg, { method: "GET", apiPath, accept: "application/vnd.github.raw+json" });
      if (raw.status !== 200) throw new Error("Could not read the release index");
      return { data: JSON.parse(raw.body), sha: file.sha };
    }
    return { data: JSON.parse(Buffer.from(file.content, "base64").toString("utf8")), sha: file.sha };
  } catch (error) {
    if (error.status === 404) return {};
    throw error;
  }
}

function listingLocale(variant) {
  return variant.region === "japan" ? { country: "jp", language: "ja" } : { country: "us", language: "en" };
}

async function version(req, res) {
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  if (!["GET", "HEAD"].includes(req.method)) {
    res.setHeader("allow", "GET, HEAD");
    res.statusCode = 405;
    return res.end();
  }
  const packageName = new URL(req.url, "https://localhost").searchParams.get("package");
  const app = catalog.apps.find(a => !a.statusUrl && a.variants.some(v => v.packageName === packageName));
  if (!app) {
    res.statusCode = 404;
    return res.end();
  }
  try {
    const { versionName, versionCode, source } = await resolveLatestPlayListing(packageName, listingLocale(app.variants.find(v => v.packageName === packageName)));
    if (!versionName) throw new Error("Missing store version");
    res.setHeader("cache-control", "public, max-age=60");
    res.setHeader("vercel-cdn-cache-control", "public, s-maxage=60");
    res.statusCode = 200;
    return res.end(req.method === "HEAD" ? undefined : JSON.stringify({ packageName, versionName, versionCode, source }));
  } catch {
    res.statusCode = 503;
    return res.end();
  }
}

async function moduleFor(cfg, app, v) {
  const spec = inputs[app.id];
  const selectedRecipe = recipe(app.id);
  let moduleConfig = app.id === "onceworld" ? onceworldModuleConfig(cfg)
    : app.id === "allrelic" ? allrelicModuleConfig(cfg) : cfg;
  if (spec?.repository) {
    const [moduleOwner, moduleRepo] = spec.repository.split("/");
    moduleConfig = { ...cfg, moduleOwner, moduleRepo, moduleRef: spec.moduleRef };
  }
  const asset = (v.flavor === "debug" ? spec?.debugAsset : spec?.moduleAsset) || (app.id === "onceworld" ? "app-lsposed-release.apk" : `app-${v.flavor || "release"}.apk`);
  const module = await inFlight(moduleLookups, app.id + "/" + asset, () => resolveModuleCommit(moduleConfig, "main", {
    requireAsset: asset, requireDigest: true, legacyAsset: spec?.legacyModuleAsset,
    requiredFiles: app.id === "allrelic" ? ["build-info.json"] : []
  }));
  if (!module.prebuilt || !module.assetDigest) throw new Error("The selected module build is not ready");
  return { ...module, recipe: selectedRecipe };
}

function sourceIdentity(v, source) {
  // Debug and release modules use the same publisher files in each region.
  const fields = [v.packageName, v.region, v.architecture, source.source, source.versionName,
    source.versionCode || null, source.versionCode ? null : source.updatedAt || null, inputs.playClientLock];
  if (source.play) fields.push(source.play.versionName, source.play.versionCode);
  const splits = requiredSplits(entry(v.id)?.app.id);
  if (splits.length) fields.push(splits);
  return crypto.createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function identity(v, source, module, currentKey, legacy = false) {
  if (module.recipe?.startsWith("v1/") && module.assetDigest) {
    const fields = [v.id, sourceIdentity(v, source), module.assetDigest, module.recipe];
    if (!legacy) fields.push(module.sha);
    return crypto.createHash("sha256").update(JSON.stringify(fields)).digest("hex");
  }
  // Play only exposes the version name and update timestamp in its public listing.
  // The packaging workflow then checks the delivered code and signer.
  const fields = [
    v.id, source.source, source.versionName, source.versionCode || null,
    source.updatedAt || null, module.sha
  ];
  // An unresolved listing can share an in-flight request but never reuse a previously published build.
  if (source.versionName === "unknown" && !source.play) fields.push(currentKey || null);
  if (module.recipe) fields.push(module.recipe);
  if (module.assetDigest) fields.push(module.assetDigest);
  if (source.source === "google-play") fields.push(inputs.playClientLock);
  if (source.play) fields.push(source.play.versionName, source.play.versionCode);
  return crypto.createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function workflow(cfg, app) {
  if (app.id === "onceworld") return cfg.onceworldWorkflow;
  if (app.id === "allrelic") return cfg.allrelicWorkflow;
  return "catalog-ready.yml";
}

function workflowInputs(app, v, candidate, module, nonce) {
  const catalog = JSON.stringify(candidate);
  const { source, version, code } = candidate;
  const versionCode = String(code || "0");
  if (inputs[app.id]) return { candidate: catalog, nonce };
  const common = { nonce, catalog, moduleSha: module.sha };
  if (app.id === "allrelic") return { ...common, versionName: version, versionCode };
  if (app.id === "onceworld") return { ...common, packageName: v.packageName, architecture: "arm64-v8a",
    moduleRef: module.ref, moduleAsset: "app-lsposed-release.apk", expectedVersionName: version,
    metadataSource: source, versionName: source === "apkpure" ? version : "unknown", versionCode };
  throw new Error("No registered packaging workflow");
}

function ready(v) {
  return { status: "ready", variant: v.id, version: v.version, versionCode: v.versionCode,
    sizeBytes: v.sizeBytes, sha256: v.sha256, downloadUrl: v.downloadUrl, updatedAt: v.updatedAt,
    ...(v.moduleVersion && { moduleVersion: v.moduleVersion }), ...(v.moduleSha && { moduleSha: v.moduleSha }) };
}

function waiting(v, ticket) {
  return { status: "preparing", variant: v.id, version: ticket.version === "unknown" ? null : ticket.version,
    statusUrl: `/api/catalog/status?variant=${encodeURIComponent(v.id)}&key=${ticket.key}` };
}

async function availableTransfer(cfg, variant, key, ticket) {
  const record = transferRecord(variant, key, ticket);
  const transferUrl = record && await transferRedirect(cfg, variant, record);
  if (!transferUrl) return null;
  const query = new URLSearchParams({ variant: variant.id, key, sha256: record.sha256 });
  return { ...ready({ ...record, id: variant.id, downloadUrl: `/api/catalog/download?${query}` }), transferUrl };
}

async function runState(cfg, app, ticket) {
  const age = Date.now() - ticket.time;
  if (ticket.failed) return "failed";
  if (age < 8000) return "pending";
  const base = `/repos/${cfg.githubOwner}/${cfg.githubRepo}/actions`;
  let run;
  if (Number.isSafeInteger(ticket.runId)) {
    run = await githubJson(cfg, "GET", `${base}/runs/${ticket.runId}`);
  } else {
    const query = new URLSearchParams({ event: "workflow_dispatch", branch: cfg.githubRef,
      per_page: "100", created: ">=" + new Date(ticket.time - 60000).toISOString() });
    const runs = await githubJson(cfg, "GET", `${base}/workflows/${workflow(cfg, app)}/runs?${query}`);
    run = runs.workflow_runs?.find(r => r.display_title?.endsWith(ticket.nonce));
  }
  if (!run) return age < 120000 ? "pending" : "failed";
  return run.status === "completed" ? "finished" : age < 30 * 60000 ? "pending" : "failed";
}

function currentVariant(v, records) {
  return mergeReady({ apps: [{ variants: [v] }] }, records).apps[0].variants[0];
}

async function publishedDownload(cfg, v, sha256, record) {
  const tag = `catalog-${v.id}-${sha256.slice(0, 20)}`;
  const repository = `${cfg.githubOwner}/${cfg.githubRepo}`;
  try {
    const release = await githubJson(cfg, "GET", `/repos/${repository}/releases/tags/${tag}`);
    if (release.draft !== false || release.tag_name !== tag || !Array.isArray(release.assets)) return null;
    for (const asset of release.assets) {
      if (!asset || typeof asset.name !== "string" || !asset.name.startsWith(v.id + "-")
          || !/^[\w.-]+\.apks$/.test(asset.name) || asset.state !== "uploaded" || asset.digest !== `sha256:${sha256}`
          || !Number.isSafeInteger(asset.size) || asset.size < 1) continue;
      const url = `https://github.com/${repository}/releases/download/${tag}/${asset.name}`;
      if (url === asset.browser_download_url && (!record || (url === record.downloadUrl && asset.size === record.sizeBytes))) return url;
    }
    return null;
  } catch (error) {
    if (error.status !== 404) throw error;
    return null;
  }
}

async function publishedReady(cfg, current, key) {
  if (current.requestKey !== key || !current.downloadUrl) return null;
  return await publishedDownload(cfg, current, current.sha256, current) ? ready(current) : null;
}

async function joinRequest(cfg, app, variant, key, ticket) {
  if (ticket?.key !== key) return null;
  const transfer = !inputs[app.id]?.engine && await availableTransfer(cfg, variant, key, ticket);
  if (transfer) return transfer;
  if (await runState(cfg, app, ticket) === "pending") return waiting(variant, ticket);
  const current = currentVariant(variant, (await readFile(cfg, "ready.json")).data);
  return publishedReady(cfg, current, key);
}

async function prepared(cfg, v) {
  const item = entry(v.id);
  if (!item || !inputs[item.app.id]?.engine) throw new Error("Unknown prepared edition");
  return inFlight(pending, v.id + "/", () => start(cfg, item.app, v));
}

async function start(cfg, app, v, expectedModule) {
  const [listing, module, files, index] = await Promise.all([
    resolveBuildVersion(v.packageName, listingLocale(v)), moduleFor(cfg, app, v), readFile(cfg, "ready.json"),
    inFlight(playLookups, branch, () => readFile(cfg, "play.json"))
  ]);
  const records = files.data || {};
  const current = currentVariant(v, records);
  if (expectedModule && module.sha !== expectedModule) {
    return { status: "changed", variant: v.id, message: "The requested module is not the current release." };
  }
  // The listing detects changes between GPlayDL checks. Only the regional Play
  // account can establish the actual device version, including same-name updates.
  const play = index.data?.[v.packageName];
  if (play && (!Number.isSafeInteger(play.versionCode) || play.versionCode < 1 ||
      typeof play.versionName !== "string" || !play.versionName)) throw new Error("Invalid Play observation");
  const source = { ...listing, play };
  const key = identity(v, source, module, current.requestKey);
  // Keep previously verified files when both current inputs still match. The old
  // keys did not include the GPlayDL code or, for embedded builds, the commit.
  const previousMatches = play && current.versionCode === play.versionCode && current.version === play.versionName
    && current.version === listing.versionName && current.moduleSha === module.sha
    && current.moduleDigest === module.assetDigest && current.recipe === module.recipe
    && current.requestKey === identity(v, listing, module, undefined, true);
  const published = await publishedReady(cfg, current, previousMatches ? current.requestKey : key);
  if (published) return published;
  const path = `requests/${v.id}.json`;
  let claim = await readFile(cfg, path);
  const joined = await joinRequest(cfg, app, v, key, claim.data);
  if (joined) return joined;
  const time = Date.now();
  const nonce = `${time}-${crypto.randomBytes(4).toString("hex")}`;
  // Never pin a delivery to a web listing or a previous observation. Wait
  // for the worker to report the signed version returned by GPlayDL.
  const ticket = { key, version: "unknown", time, nonce };
  const base = `/repos/${cfg.githubOwner}/${cfg.githubRepo}`;
  const saveTicket = sha => githubJson(cfg, "PUT", `${base}/contents/${path}`, {
    branch, message: `Request ${v.id} ${source.versionName}`,
    content: Buffer.from(JSON.stringify(ticket)).toString("base64"), ...(sha && { sha })
  });
  let saved;
  // Other editions advance the same Git branch. Retry the small ticket write
  // without repeating store lookups or dispatching a second build.
  for (let attempt = 0; ; attempt++) {
    try {
      saved = await saveTicket(claim.sha);
      break;
    } catch (error) {
      if (![409, 422].includes(error.status) || attempt >= 7) throw error;
      const delay = 50 + Math.random() * Math.min(1000, 100 * 2 ** attempt);
      await new Promise(resolve => setTimeout(resolve, delay));
      claim = await readFile(cfg, path);
      const competing = await joinRequest(cfg, app, v, key, claim.data);
      if (competing) return competing;
      if (claim.data?.key !== key && claim.data?.time > time) {
        return { status: "changed", variant: v.id, version: claim.data.version, message: "The upstream release changed. Retry to check the new version." };
      }
    }
  }
  const candidate = { app: app.id, variant: v.id, version: "unknown", code: null,
    source: source.source, module: module.sha, previous: records[v.id]?.sha256 || current.sha256 || null, key,
    ...(inputs[app.id]?.engine && { sourceKey: sourceIdentity(v, source) }),
    ...(module.recipe && { recipe: module.recipe }),
    moduleDigest: module.assetDigest,
    ...(module.moduleTag && { moduleTag: module.moduleTag, moduleAsset: module.moduleAsset }) };
  try {
    const run = await githubJson(cfg, "POST", `${base}/actions/workflows/${workflow(cfg, app)}/dispatches`, {
      ref: cfg.githubRef, inputs: workflowInputs(app, v, candidate, module, nonce), return_run_details: true
    });
    if (Number.isSafeInteger(run.workflow_run_id)) ticket.runId = run.workflow_run_id;
  } catch (error) {
    if (error.status >= 400 && error.status < 500) {
      ticket.failed = true;
      await saveTicket(saved.content.sha).catch(() => {});
    }
    throw error;
  }
  // The original claim already lets followers locate the run if a concurrent write wins.
  if (ticket.runId) await saveTicket(saved.content.sha).catch(() => {});
  return waiting(v, ticket);
}

async function poll(cfg, app, v, key) {
  const [file, claim] = await Promise.all([readFile(cfg, "ready.json"), readFile(cfg, `requests/${v.id}.json`)]);
  const current = currentVariant(v, file.data);
  const published = await publishedReady(cfg, current, key);
  if (published) return published;
  const transfer = !inputs[app.id]?.engine && await availableTransfer(cfg, v, key, claim.data);
  if (transfer) return transfer;
  if (claim.data?.key === key && await runState(cfg, app, claim.data) === "pending") return waiting(v, claim.data);
  // Publication can finish between the initial read and the Actions status response.
  const latest = currentVariant(v, (await readFile(cfg, "ready.json")).data);
  return await publishedReady(cfg, latest, key) || { status: "failed", variant: v.id,
    message: "The release could not be prepared or has changed. Check again to retry." };
}

async function download(cfg, v, key, sha256) {
  const cached = cachedRedirect(v, key, sha256);
  if (cached) return cached;
  // The immutable file can outlive its request ticket, or become public while a visitor waits.
  const permanent = await publishedDownload(cfg, v, sha256);
  if (permanent) return permanent;
  const claim = await readFile(cfg, `requests/${v.id}.json`);
  const record = transferRecord(v, key, claim.data);
  return record?.sha256 === sha256 ? transferRedirect(cfg, v, record) : null;
}

function handler(action) {
  return async (req, res) => {
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    const send = (status, data) => { res.statusCode = status; res.end(JSON.stringify(data)); };
    const post = action === "build" || action === "prepare";
    const method = post ? "POST" : "GET";
    if (req.method !== method && !(action === "download" && req.method === "HEAD")) {
      res.setHeader("allow", action === "download" ? "GET, HEAD" : method);
      return send(405, { message: "Method not allowed" });
    }
    const url = new URL(req.url, "https://localhost");
    let body = {};
    if (post) {
      if (!/^application\/json(?:;|$)/i.test(req.headers?.["content-type"] || "")) return send(415, { message: "Expected JSON" });
      try { body = typeof req.body === "string" ? JSON.parse(req.body) : req.body; }
      catch { return send(400, { message: "Invalid JSON" }); }
    }
    const item = entry(post ? body?.variant : url.searchParams.get("variant"));
    const key = url.searchParams.get("key");
    const sha256 = url.searchParams.get("sha256");
    if (!item || (!post && !/^[a-f0-9]{64}$/.test(key || ""))
        || (action === "prepare" && body.module !== undefined && !/^[a-f0-9]{40}$/.test(body.module))
        || (action === "download" && !/^[a-f0-9]{64}$/.test(sha256 || ""))) {
      return send(400, { message: "Invalid download request" });
    }
    try {
      const { app, variant } = item;
      if (action === "prepare" && body.recipe !== undefined && body.recipe !== recipe(app.id)) {
        return send(409, { status: "changed", variant: variant.id });
      }
      if (action === "download") {
        const location = await download(config(), variant, key, sha256);
        if (!location) return send(409, { message: "This edition changed or is being prepared. Check the catalog again." });
        res.statusCode = 302;
        res.setHeader("location", location);
        return res.end();
      }
      let result;
      if (action === "status") {
        result = await inFlight(polling, variant.id + "/" + key, () => poll(config(), app, variant, key));
        if (result.status === "preparing") res.setHeader("vercel-cdn-cache-control", "public, s-maxage=1");
      } else if (action === "build" && inputs[app.id]?.engine) {
        result = await prepared(config(), variant);
      } else {
        const expected = action === "prepare" ? body.module : undefined;
        result = await inFlight(pending, variant.id + "/" + (expected || ""), () => start(config(), app, variant, expected));
      }
      if (action === "prepare" && result.transferUrl) {
        const claim = (await readFile(config(), "requests/" + variant.id + ".json")).data;
        if (!claim || claim.transfer?.sha256 !== result.sha256) return send(409, { status: "changed", variant: variant.id });
        result = waiting(variant, claim);
      }
      if (result.status === "changed") return send(409, result);
      return send(result.status === "preparing" ? 202 : 200, result);
    } catch (error) {
      console.error("Catalog request failed", item.variant.id, error.status || error.name);
      return send(503, { status: "failed", message: "The release service is temporarily unavailable. Please retry." });
    }
  };
}

module.exports = { version, prepared, build: handler("build"), prepare: handler("prepare"), status: handler("status"),
  download: handler("download"), entry, identity, sourceIdentity, workflowInputs };
