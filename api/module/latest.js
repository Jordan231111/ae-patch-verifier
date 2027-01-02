const { config, normalizeModuleSource, moduleSourceRef, resolveModuleCommit } = require("../_shared/github.js");

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    res.statusCode = 405;
    res.setHeader("allow", "GET");
    res.end("Method Not Allowed");
    return;
  }

  const cfg = config();
  const requestUrl = new URL(req.url || "/", "http://localhost");
  if (requestUrl.searchParams.get("moduleSource") && requestUrl.searchParams.get("moduleSource") !== "main") {
    res.setHeader("content-type", "application/json");
    res.statusCode = 422;
    return res.end(JSON.stringify({ message: "Only ARM64 phones and ARM64 emulators are supported." }));
  }
  const moduleSource = normalizeModuleSource(requestUrl.searchParams.get("moduleSource"));
  const variant = requestUrl.searchParams.get("variant") === "debug" ? "debug" : "release";

  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store");

  try {
    if (!cfg.moduleOwner || !cfg.moduleRepo) {
      throw new Error("Module commit source is not configured");
    }
    const commit = await resolveModuleCommit(cfg, moduleSource, { requireAsset: `app-${variant}.apk`, requireDigest: true });
    if (!commit.prebuilt) {
      res.statusCode = 503;
      return res.end(JSON.stringify({ message: "No completed prebuilt is available for this edition." }));
    }
    res.statusCode = 200;
    res.end(JSON.stringify({
      shortSha: commit.shortSha,
      sha: commit.sha,
      prebuilt: commit.prebuilt,
      asset: `app-${variant}.apk`,
      moduleSource,
      ref: moduleSourceRef(cfg, moduleSource)
    }));
  } catch (error) {
    res.statusCode = 500;
    res.end(JSON.stringify({ message: "Could not resolve latest module commit" }));
  }
};
