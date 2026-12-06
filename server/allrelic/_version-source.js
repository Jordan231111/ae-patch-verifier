const { resolveBuildVersion } = require("../../api/_shared/googleplay.js");

async function resolveVersion(game) {
  const release = await resolveBuildVersion(game.packageName, { country: "jp", language: "ja" });
  return { ...release, architecture: game.architecture };
}

module.exports = { resolveVersion };
