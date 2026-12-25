// Keep the legacy selectors while serving the same immutable download as the catalog.
const { config } = require("../_shared/github.js");
const { entry, prepared } = require("../../server/catalog/requests.js");

module.exports = async function handler(req, res) {
  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store");
  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("allow", "POST");
    return res.end();
  }
  let body;
  try { body = typeof req.body === "string" ? JSON.parse(req.body) : req.body; }
  catch { res.statusCode = 400; return res.end(JSON.stringify({ message: "Invalid JSON" })); }
  if (body?.moduleSource && body.moduleSource !== "main") {
    res.statusCode = 422;
    return res.end(JSON.stringify({ message: "Only ARM64 phones and ARM64 emulators are supported." }));
  }
  const region = body?.region === "japan" ? "japan" : "global";
  const moduleVariant = body?.moduleVariant === "debug" ? "debug" : "release";
  const { variant } = entry(`anothereden-${region}-arm64-${moduleVariant}`);
  try {
    const result = await prepared(config(), variant);
    if (result.status === "ready") {
      res.statusCode = 200;
      return res.end(JSON.stringify({ ...result, mode: "github", region, moduleVariant, moduleSource: "main",
        versionName: result.version, packageName: variant.packageName, architecture: variant.architecture,
        runtimeTarget: "phone-arm64", moduleShortSha: result.moduleSha?.slice(0, 7),
        filename: result.downloadUrl.split("/").pop() }));
    }
  } catch {
    // Keep upstream details private. A download request never starts a build.
  }
  res.statusCode = 503;
  res.setHeader("retry-after", "300");
  res.end(JSON.stringify({ message: "The precompiled module is not ready yet. Retry after verification." }));
};
