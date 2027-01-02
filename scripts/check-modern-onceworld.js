const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const read = relative => fs.readFileSync(path.join(root, relative), "utf8");
const requireText = (text, needle, message) => {
  if (!text.includes(needle)) throw new Error(message);
};
const forbidText = (text, needle, message) => {
  if (text.includes(needle)) throw new Error(message);
};

const config = read("server/onceworld/_config.js");
const route = read("server/onceworld/build.js");
const versionRoute = read("server/onceworld/version.js");
const versionSource = read("server/onceworld/_version-source.js");
const playMetadata = read("api/_shared/googleplay.js");
const sourceFetcher = read("scripts/fetch-onceworld-source.sh");
requireText(read(".github/play-client/requirements.txt"), "gplaydl==4.2.1 --hash=sha256:", "Keep the registered Play client pinned");
const playDownloader = read("scripts/download-play-apks.py");
const workflow = read(".github/workflows/build-onceworld-apks.yml");

requireText(config, '"app-lsposed-release.apk"', "OnceWorld must request the modern prebuilt module");
forbidText(config, "app-lspatch-release.apk", "classic OnceWorld module asset returned");
requireText(route, "preferPrebuilt: true", "OnceWorld must stay on the prebuilt fast path");
requireText(route, "requireAsset: game.moduleAsset", "resolved commits must own the requested asset");
requireText(route, "expectedVersionName", "OnceWorld dispatch must pin the preferred release name");
requireText(route, "metadataSource", "OnceWorld dispatch must identify its metadata source");
requireText(versionRoute, "resolvePreferredVersion", "OnceWorld version route must use the preferred source resolver");
requireText(versionSource, "resolveBuildVersion", "Use the shared Play version resolver");
requireText(playMetadata, 'source: "google-play"', "Google Play metadata must identify its source");
requireText(playMetadata, "AF_initDataCallback", "Google Play metadata parser must use listing data");

for (const needle of [
  "download-play-apks.py",
  "--regional",
  "source.env"
]) {
  requireText(sourceFetcher, needle, `OnceWorld Play delivery contract missing: ${needle}`);
}
forbidText(sourceFetcher, "--apkpure-fallback", "Production delivery must use GPlayDL");
for (const needle of [
  '"--max-concurrent-downloads=4"',
  '"--max-connection-per-server=16"',
  '"--split=16"',
  "load_play_client()",
  "gzipped_url",
  "Google Play hash mismatch"
]) {
  requireText(playDownloader, needle, `Optimized Google Play downloader contract missing: ${needle}`);
}
for (const needle of [
  "LSPATCH_VERSION: v1.2-487",
  "d238fdc414d121b7fa454d8b4ccf420df3a8c97d563761861ff92bd9c5da2165",
  "gh release download",
  "actions/setup-python@",
  "GPLAYDL_API_KEY",
  "ONCEWORLD_SOURCE_CERT_SHA256",
  "source scripts/fetch-onceworld-source.sh",
  "SOURCE_PID",
  "MODULE_PID",
  ".anotherEdenPatcher.file",
  "scripts/catalog/sign-splits.sh",
  'wait "$SPLITS_PID"',
  "META-INF/xposed/java_init.list",
  "minApiVersion=102",
  "targetApiVersion=102",
  "API_CODE == 102",
  "VERSION_CODE == 487",
  'VERSION_NAME == "1.2"'
]) {
  requireText(workflow, needle, `OnceWorld workflow contract missing: ${needle}`);
}

forbidText(workflow, "./gradlew", "user-request workflow must not compile the Android module");
forbidText(workflow, "app-lspatch-release.apk", "workflow still names the classic module artifact");
forbidText(workflow, "minApiVersion=93", "workflow still accepts API 93");


console.log("PASS: OnceWorld fetches the current Play release, prebuilt module and pinned LSPatch in parallel.");
