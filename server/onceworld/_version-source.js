const { resolveBuildVersion } = require("../../api/_shared/googleplay.js");

function resolvePreferredVersion(game) {
  return resolveBuildVersion(game.packageName, { country: game.playCountry, language: game.playLanguage });
}

module.exports = { resolvePreferredVersion };
