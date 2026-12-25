const https = require("https");

function config() {
  return {
    builderMode: process.env.LSPATCH_BUILDER_MODE || "local",
    githubToken: process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "",
    githubOwner: process.env.GITHUB_REPO_OWNER || "",
    githubRepo: process.env.GITHUB_REPO_NAME || "",
    githubRef: process.env.GITHUB_REF_NAME || "main",
    githubWorkflow: process.env.GITHUB_WORKFLOW_FILE || "build-lspatched-apks.yml",
    githubTimeoutMs: Math.min(55000, Math.max(1000, Number(process.env.GITHUB_BUILDER_TIMEOUT_MS) || 20000)),
    moduleOwner: process.env.AE_MODULE_REPO_OWNER || "",
    moduleRepo: process.env.AE_MODULE_REPO_NAME || "",
    moduleRef: process.env.AE_MODULE_REF || "main",
    houdiniModuleRef: process.env.AE_MODULE_HOUDINI_REF || "houdini-x64-rewrite",
    onceworldWorkflow: process.env.ONCEWORLD_GITHUB_WORKFLOW_FILE || "build-onceworld-apks.yml",
    onceworldModuleOwner: process.env.ONCEWORLD_MODULE_REPO_OWNER || "",
    onceworldModuleRepo: process.env.ONCEWORLD_MODULE_REPO_NAME || "",
    onceworldModuleRef: process.env.ONCEWORLD_MODULE_REF || "main",
    allrelicWorkflow: process.env.ALLRELIC_GITHUB_WORKFLOW_FILE || "build-allrelic-apks.yml",
    allrelicModuleOwner: process.env.ALLRELIC_MODULE_REPO_OWNER || "Jordan231111",
    allrelicModuleRepo: process.env.ALLRELIC_MODULE_REPO_NAME || "allrelicsmodule",
    allrelicModuleRef: process.env.ALLRELIC_MODULE_REF || "main"
  };
}

function onceworldModuleConfig(cfg) {
  return {
    ...cfg,
    moduleOwner: cfg.onceworldModuleOwner,
    moduleRepo: cfg.onceworldModuleRepo,
    moduleRef: cfg.onceworldModuleRef,
    houdiniModuleRef: cfg.onceworldModuleRef
  };
}

function allrelicModuleConfig(cfg) {
  return {
    ...cfg,
    moduleOwner: cfg.allrelicModuleOwner,
    moduleRepo: cfg.allrelicModuleRepo,
    moduleRef: cfg.allrelicModuleRef,
    houdiniModuleRef: cfg.allrelicModuleRef
  };
}

function normalizeModuleSource(value) {
  return value === "houdini-x64-rewrite" ? "houdini-x64-rewrite" : "main";
}

function moduleSourceRef(cfg, moduleSource) {
  return moduleSource === "houdini-x64-rewrite" ? cfg.houdiniModuleRef : cfg.moduleRef;
}

function moduleSourceLabel(moduleSource) {
  return moduleSource === "houdini-x64-rewrite" ? "Emulator (x86_64)" : "Phone (ARM64)";
}

function moduleFilenamePart(moduleSource) {
  return moduleSource === "houdini-x64-rewrite" ? "_emulator-x86_64" : "";
}

function githubRequest(cfg, { method, apiPath, body, accept, followRedirect = false, headersOnly = false }) {
  if (!cfg.githubToken) {
    return Promise.reject(new Error("GITHUB_TOKEN is required"));
  }
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "api.github.com",
      path: apiPath,
      method,
      headers: {
        accept: accept || "application/vnd.github+json",
        ...(!headersOnly && { "accept-encoding": "gzip" }),
        authorization: `Bearer ${cfg.githubToken}`,
        "user-agent": "AE Patch Builder",
        "x-github-api-version": "2022-11-28",
        ...(payload ? {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload)
        } : {})
      }
    }, response => {
      const status = response.statusCode || 0;
      if (headersOnly) {
        resolve({ status, headers: response.headers, body: "" });
        response.destroy();
        return;
      }
      if (!followRedirect && status >= 300 && status < 400 && response.headers.location) {
        response.resume();
        resolve({ status, headers: response.headers, body: "" });
        return;
      }
      let text = "";
      response.on("error", reject);
      const compressed = response.headers["content-encoding"] === "gzip";
      const stream = compressed ? response.pipe(require("node:zlib").createGunzip()) : response;
      if (compressed) stream.on("error", reject);
      stream.setEncoding("utf8");
      stream.on("data", chunk => { text += chunk; });
      stream.on("end", () => resolve({ status, headers: response.headers, body: text }));
    });
    req.setTimeout(cfg.githubTimeoutMs || 20000, () => {
      req.destroy(new Error(`GitHub API request timed out after ${cfg.githubTimeoutMs || 20000}ms`));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function githubJson(cfg, method, apiPath, body) {
  const result = await githubRequest(cfg, { method, apiPath, body });
  if (result.status < 200 || result.status >= 300) {
    const snippet = result.body.slice(0, 500);
    const err = new Error(`GitHub API ${method} ${apiPath} failed HTTP ${result.status}: ${snippet}`);
    err.status = result.status;
    throw err;
  }
  if (!result.body.trim()) return {};
  try {
    return JSON.parse(result.body);
  } catch (_) {
    throw new Error(`GitHub returned non-JSON response: ${result.body.slice(0, 300)}`);
  }
}

const MODULE_RELEASE_TAG = /^module-([0-9a-f]{40})$/i;

// Most repositories fit on one page. Match releases in branch order so publishing
// an older build later cannot make the website go backwards.
async function publishedModuleShas(cfg, base, options) {
  const { requireAsset, requireDigest, legacyAsset, requiredFiles = [] } = options;
  const shas = new Map();
  for (let page = 1; ; page++) {
    const suffix = page > 1 ? `&page=${page}` : "";
    const releases = await githubJson(cfg, "GET", `${base}/releases?per_page=100${suffix}`);
    for (const rel of releases) {
      if (!rel || rel.draft || rel.prerelease) continue;
      const match = MODULE_RELEASE_TAG.exec(rel.tag_name);
      // Older workshop releases identify the APK by hash and the source by commit.
      const legacy = legacyAsset && /^workshop-input-([a-f0-9]{20})$/.exec(rel.tag_name);
      const sha = match ? match[1].toLowerCase() : legacy && rel.target_commitish;
      if (!/^[a-f0-9]{40}$/.test(sha)) continue;
      const find = name => (rel.assets || []).find(a => a && a.name === name && a.state === "uploaded" && a.size > 0);
      if (!requiredFiles.every(find)) continue;
      const apk = (!legacy && requireAsset && find(requireAsset)) || (legacyAsset && find(legacyAsset));
      if (requireAsset && !apk) continue;
      const digest = /^sha256:([a-f0-9]{64})$/.exec(apk?.digest)?.[1] ?? null;
      if (requireDigest && !digest) continue;
      if (legacy && (!digest?.startsWith(legacy[1]) || shas.has(sha))) continue;
      const selection = { assetDigest: digest };
      if (apk && apk.name !== requireAsset) {
        selection.moduleTag = rel.tag_name;
        selection.moduleAsset = apk.name;
      }
      shas.set(sha, selection);
    }
    if (releases.length < 100) return shas;
  }
}

async function resolveModuleCommit(cfg, moduleSource, options = {}) {
  if (!cfg.moduleOwner || !cfg.moduleRepo) {
    throw new Error("Module commit source is not configured");
  }
  const ref = moduleSourceRef(cfg, moduleSource);
  const base = `/repos/${cfg.moduleOwner}/${cfg.moduleRepo}`;
  const [commits, shas] = await Promise.all([
    githubJson(cfg, "GET", `${base}/commits?sha=${encodeURIComponent(ref)}&per_page=30`),
    options.preferPrebuilt === false ? new Map() : publishedModuleShas(cfg, base, options)
  ]);
  const head = Array.isArray(commits) ? commits[0] : null;
  if (!head || typeof head.sha !== "string" || head.sha.length < 7) {
    throw new Error(`Could not resolve latest ${moduleSourceLabel(moduleSource)} module commit`);
  }

  // Only main can use a completed ancestor. Keep later pages on the same history.
  const matches = commit => shas.has(String(commit?.sha).toLowerCase());
  let batch = moduleSource === "main" ? commits : [head];
  let chosen = batch.find(matches);
  for (let page = 2; !chosen && shas.size && batch.length === 30; page++) {
    batch = await githubJson(cfg, "GET", `${base}/commits?sha=${head.sha}&per_page=30&page=${page}`);
    chosen = batch.find(matches);
  }
  const sha = (chosen || head).sha;
  return { sha, shortSha: sha.slice(0, 7), ref, prebuilt: Boolean(chosen),
    ...(chosen && options.requireAsset && shas.get(sha.toLowerCase())) };
}

module.exports = {
  config,
  normalizeModuleSource,
  moduleSourceRef,
  moduleSourceLabel,
  moduleFilenamePart,
  onceworldModuleConfig,
  allrelicModuleConfig,
  githubRequest,
  githubJson,
  resolveModuleCommit
};
