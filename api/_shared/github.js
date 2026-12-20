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

// Full commit SHAs that already have a durable `module-<sha>` release published by the module
// repo's Android Build CI. Optionally require a specific asset (e.g. "app-release.apk") so we only
// count releases that actually carry the variant the build will download.
async function publishedModuleShas(cfg, asset) {
  const releases = await githubJson(
    cfg,
    "GET",
    `/repos/${cfg.moduleOwner}/${cfg.moduleRepo}/releases?per_page=100`
  );
  const shas = new Map();
  for (const rel of Array.isArray(releases) ? releases : []) {
    const match = MODULE_RELEASE_TAG.exec((rel && rel.tag_name) || "");
    if (!match || rel.draft) continue;
    const selectedAsset = asset && (rel.assets || []).find(a => a && a.name === asset && a.state === "uploaded" && a.size > 0);
    if (asset && !selectedAsset) continue;
    const digest = selectedAsset?.digest;
    shas.set(match[1].toLowerCase(), /^sha256:[a-f0-9]{64}$/.test(digest || "") ? digest.slice(7) : null);
  }
  return shas;
}

async function resolveModuleCommit(cfg, moduleSource, options = {}) {
  if (!cfg.moduleOwner || !cfg.moduleRepo) {
    throw new Error("Module commit source is not configured");
  }
  const ref = moduleSourceRef(cfg, moduleSource);
  // List recent branch commits (newest first) instead of just HEAD, so we can hand the builder the
  // newest completed prebuilt. The website never compiles the module; that
  // belongs to module CI, outside the user's APKS build.
  const [commits, shas] = await Promise.all([
    githubJson(cfg, "GET", `/repos/${cfg.moduleOwner}/${cfg.moduleRepo}/commits?sha=${encodeURIComponent(ref)}&per_page=30`),
    options.preferPrebuilt === false ? null : publishedModuleShas(cfg, options.requireAsset).catch(() => new Map())
  ]);
  const head = Array.isArray(commits) ? commits[0] : null;
  if (!head || typeof head.sha !== "string" || head.sha.length < 7) {
    throw new Error(`Could not resolve latest ${moduleSourceLabel(moduleSource)} module commit`);
  }

  let chosen = head;
  let prebuilt = false;
  // Main may use the newest completed build. Other variants require their
  // exact branch HEAD, never a pre-fork ancestor from main.
  if (shas) {
    const matches = commit => {
      const sha = String(commit?.sha).toLowerCase();
      return options.requireDigest ? Boolean(shas.get(sha)) : shas.has(sha);
    };
    const withPrebuilt = moduleSource === "main"
      ? commits.find(matches)
      : (matches(head) ? head : null);
    if (withPrebuilt) {
      chosen = withPrebuilt;
      prebuilt = true;
    }
  }
  return { sha: chosen.sha, shortSha: chosen.sha.slice(0, 7), ref, prebuilt,
    ...(prebuilt && options.requireAsset && { assetDigest: shas.get(chosen.sha.toLowerCase()) }) };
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
