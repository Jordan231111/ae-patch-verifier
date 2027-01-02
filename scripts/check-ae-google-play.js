const fs = require("fs");
const path = require("path");
const { createHash } = require("node:crypto");

const root = path.resolve(__dirname, "..");
const read = relative => fs.readFileSync(path.join(root, relative), "utf8");
const requireText = (text, needle, message) => {
  if (!text.includes(needle)) throw new Error(message);
};
const workflow = read(".github/workflows/catalog-ready.yml");
const downloader = read("scripts/download-play-apks.py");
const worker = read("scripts/catalog/refresh.py");
const variants = require("../catalog.json").apps.find(app => app.id === "anothereden").variants;
const spec = require("./catalog/inputs.json").anothereden;
if (spec.engine !== "microg-play-games-v2" || variants.length !== 4 || !spec.provenance) {
  throw new Error("Another Eden requires the reviewed Games profile and four editions");
}
for (const v of variants) {
  const expected = v.region === "japan" ? "net.wrightflyer.anothereden" : "games.wfs.anothereden";
  if (v.packageName !== expected || v.architecture !== "arm64-v8a") throw new Error("Unexpected regional host");
}
for (const needle of ["GPLAYDL_JP_EMAIL", "GPLAYDL_GLOBAL_EMAIL", "AE_MODULE_REPO", "catalog/refresh.py private"]) {
  requireText(workflow, needle, `Regional workflow missing ${needle}`);
}
for (const needle of ["download-play-apks.py", "--regional", "ja-JP", "en-US", "module_engine.requirements"]) {
  requireText(worker, needle, `Shared producer missing ${needle}`);
}

const patcher = require("./catalog/inputs.json").anotherEdenPatcher;
const patcherDigest = createHash("sha256").update(fs.readFileSync(path.join(root, patcher.file))).digest("hex");
if (patcherDigest !== patcher.sha256) throw new Error("The checked-out LSPatch JAR does not match the release pin");

for (const needle of [
  '"--max-connection-per-server=16"',
  '"--split=16"',
  "gzipped_url",
  "Google Play hash mismatch"
]) {
  requireText(downloader, needle, `Google Play downloader contract missing: ${needle}`);
}

if (worker.includes("--apkpure-fallback")) throw new Error("Production delivery must use GPlayDL");
console.log("PASS: Another Eden uses regional GPlayDL delivery.");
