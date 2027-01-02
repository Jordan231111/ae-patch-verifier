const test = require("node:test");
const assert = require("node:assert/strict");
const { existsSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");
const { render } = require("../scripts/build-library");
const { liveInterval } = require("../catalog");
const { entry, identity, workflowInputs } = require("../server/catalog/requests");
const { resolveLatestPlayListing } = require("../api/_shared/googleplay");
const { recipe } = require("../api/_shared/recipes");
const inputs = require("../scripts/catalog/inputs.json");
const routing = require("../vercel.json");

test("the deployed library contains the current public editions with no blocking asset or receipt requests", () => {
  const html = render();
  assert.doesNotMatch(html, /<script [^>]*src=|rel="stylesheet"|APK verifier|verifierPanel|Open builder|\/workshop[?#]|jszip|\.wasm/i);
  const data = JSON.parse(html.match(/<script type="application\/json" id="editions">(.+?)<\/script>/)[1]);
  assert.deepEqual(data.apps.map(x => x.id), require("../catalog.json").apps.map(x => x.id));
  assert.doesNotMatch(JSON.stringify(data), /downloadUrl|recipe|workshopUrl|requestKey|moduleSha|signer/);
  assert.equal(data.apps.find(a => a.id === "anothereden").variants.length, 4);
  assert.equal(data.apps.find(a => a.id === "grandsummoners").name, "Grand Summoners JP");
  assert.equal(routing.outputDirectory, "dist");
  for (const name of ["workshop", "workshop.html", "AEPatchVerifier.html"]) {
    assert.equal(existsSync(join(__dirname, "..", name)), false);
    assert.ok(!routing.rewrites.some(rule => rule.source === "/" + name));
    assert.ok(routing.redirects.some(rule => rule.source === "/" + name && rule.destination === "/#library"));
  }
});

test("the guide and supported apps use the same pinned ARM64 companion as packaging", () => {
  const { companion } = inputs.moduleHost;
  const html = render();
  const data = JSON.parse(html.match(/id="editions">(.+?)<\/script>/)[1]);
  assert.deepEqual(data.apps.filter(app => app.requiresMicrog).map(app => app.id),
    ["anothereden", "epicconquest", "grandsummoners"]);
  const version = companion.url.split("/").at(-2);
  assert.ok(html.includes(`href="${companion.url}">Morphe MicroG ${version} (ARM64)</a>`));
  assert.equal(companion.package, "app.morphe.android.gms");
  assert.match(companion.sha256, /^[a-f0-9]{64}$/);
  assert.ok(readFileSync(join(__dirname, "..", "README.md"), "utf8").includes(
    `https://github.com/Jordan231111/MicroG-RE/releases/tag/${version})`));
});

test("a Japanese edition uses the shared workflow and the precompiled module digest binds its identity", () => {
  const { app, variant } = entry("grandsummoners-arm64-release");
  const gs = inputs.grandsummoners;
  assert.equal(variant.packageName, "jp.goodsmile.grandsummoners_android");
  assert.equal(variant.region, "japan");
  assert.equal(variant.architecture, "arm64-v8a");
  assert.equal(variant.signer, inputs.sharedSigning.certificateSha256);
  assert.equal(gs.moduleRef, "main");
  assert.equal(gs.moduleAsset, "app-release.apk");
  const mod = { sha: "b".repeat(40), assetDigest: "c".repeat(64), recipe: recipe(app.id) };
  const oldRecipe = [inputs.anotherEdenPatcher.sha256, variant.signer].join("/");
  assert.ok(mod.recipe.startsWith("v1/" + gs.engine + "/"));
  const source = { source: "google-play", versionName: "4.5.0", updatedAt: 1234 };
  const key = identity(variant, source, mod);
  assert.notEqual(key, identity(variant, source, { ...mod, recipe: oldRecipe }));
  const candidate = { key, variant: variant.id, module: mod.sha, moduleDigest: mod.assetDigest };
  assert.notEqual(key, identity(variant, { ...source, updatedAt: 1235 }, mod));
  assert.notEqual(key, identity(variant, source, { ...mod, sha: "a".repeat(40) }));
  assert.notEqual(key, identity(variant, source, { ...mod, assetDigest: "a".repeat(64) }));
  assert.deepEqual(workflowInputs(app, variant, candidate, mod, "nonce"),
    { candidate: JSON.stringify(candidate), nonce: "nonce" });
});

test("live store checks share concurrent work only and distinguish regions and changed releases", async t => {
  const calls = [];
  let version = "4.5.0";
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push(new URL(url).searchParams.get("gl"));
    assert.equal(options.headers["accept-encoding"], "gzip");
    const record = { 140: [[[version]]], 145: [[null, [1234]]] };
    const payload = JSON.stringify([0, [0, 0, record]]);
    return new Response(">AF_initDataCallback({key: 'ds:5', data:" + payload + ", sideChannel: {}});</script>");
  });
  const lookup = () => resolveLatestPlayListing("jp.goodsmile.grandsummoners_android", { country: "jp", language: "ja" });
  const results = await Promise.all([lookup(), lookup(), resolveLatestPlayListing("jp.goodsmile.grandsummoners_android")]);
  assert.deepEqual(calls, ["jp", "us"]);
  assert.ok(results.every(r => r.versionName === version && r.updatedAt === 1234000));
  version = "4.5.1";
  assert.equal((await lookup()).versionName, version);
  assert.deepEqual(calls, ["jp", "us", "jp"]);
});

test("ReLevel refresh continues after a successful check and shortens during preparation", () => {
  assert.equal(liveInterval({ status: "ready" }), 60000);
  assert.equal(liveInterval({ status: "preparing" }), 15000);
  assert.equal(liveInterval(null), 15000);
});

test("an expired ReLevel download rechecks the catalog instead of navigating to an error response", async () => {
  const src = readFileSync(join(__dirname, "../catalog.js"), "utf8");
  const code = src.slice(src.indexOf("  async function downloadLive("), src.indexOf("  function liveInterval("));
  const entry = { live: { data: { status: "ready" } } };
  const checks = [];
  const context = { URL, updateRelease() {}, checkLive(e) { checks.push(e.live.data); },
    json: async () => { throw Object.assign(new Error("changed"), { status: 409 }); } };
  runInNewContext(code, context);
  await context.downloadLive(entry, "https://example.test/api/relevel/download");
  assert.deepEqual(checks, [null]);
  assert.equal(entry.live.downloading, false);
});

test("a change to required splits refreshes only the affected game's source and bundle", () => {
  const { sourceIdentity } = require("../server/catalog/requests");
  const source = { source: "google-play", versionName: "1.0", versionCode: 1 };
  const snapshot = id => {
    const { app, variant } = entry(id);
    const module = { recipe: recipe(app.id), assetDigest: "a".repeat(64) };
    return { recipe: module.recipe, source: sourceIdentity(variant, source), bundle: identity(variant, source, module) };
  };
  const game = "summonerswar-arm64-release", other = "anothereden-global-arm64-release";
  const original = inputs.summonerswar.requiredSplits;
  const before = snapshot(game), unchanged = snapshot(other);
  try {
    inputs.summonerswar.requiredSplits = [...original, "extra_assets"];
    const after = snapshot(game);
    for (const key of ["recipe", "source", "bundle"]) assert.notEqual(after[key], before[key], key);
    inputs.summonerswar.requiredSplits = ["extra_assets", ...original, "extra_assets"];
    assert.deepEqual(snapshot(game), after);
    assert.deepEqual(snapshot(other), unchanged);
  } finally {
    inputs.summonerswar.requiredSplits = original;
  }
});

test("regional editions share publisher files while isolating bundle identities", () => {
  const { sourceIdentity } = require("../server/catalog/requests");
  const source = { source: "google-play", versionName: "3.1", updatedAt: 100 };
  const release = entry("anothereden-global-arm64-release").variant;
  const debug = entry("anothereden-global-arm64-debug").variant;
  const japan = entry("anothereden-japan-arm64-release").variant;
  assert.equal(sourceIdentity(release, source), sourceIdentity(debug, source));
  assert.notEqual(sourceIdentity(release, source), sourceIdentity(japan, source));
  const signed = { recipe: recipe("anothereden"), assetDigest: "d".repeat(64) };
  assert.notEqual(identity(release, source, signed), identity(debug, source, signed));
  assert.notEqual(identity(release, source, signed), identity(japan, source, signed));
});
