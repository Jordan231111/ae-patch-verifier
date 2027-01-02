const {
  config,
  onceworldModuleConfig,
  resolveModuleCommit
} = require("../../../api/_shared/github.js");
const { onceworldConfig } = require("../_config.js");

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    res.statusCode = 405;
    res.setHeader("allow", "GET");
    res.end("Method Not Allowed");
    return;
  }

  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store");

  try {
    const game = onceworldConfig();
    const cfg = onceworldModuleConfig(config());
    const commit = await resolveModuleCommit(cfg, "main", {
      preferPrebuilt: true,
      requireAsset: game.moduleAsset, requireDigest: true
    });
    if (!commit.prebuilt) {
      throw new Error("No precompiled OnceWorld release module is available");
    }
    res.statusCode = 200;
    res.end(JSON.stringify({
      sha: commit.sha,
      shortSha: commit.shortSha,
      ref: commit.ref,
      prebuilt: true,
      architecture: game.architecture
    }));
  } catch (error) {
    res.statusCode = 500;
    res.end(JSON.stringify({ message: "Could not resolve the latest precompiled OnceWorld module" }));
  }
};
