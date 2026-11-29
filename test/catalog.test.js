const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { runInNewContext } = require("node:vm");
const { mergeReady } = require("../server/catalog");
const catalog = require("../catalog.json");
const inputs = require("../scripts/catalog/inputs.json");
const { entry, identity, workflowInputs } = require("../server/catalog/requests");
const { workshopRelease } = require("../catalog.js");

function loadIndex(github, fetch) {
  const module = { exports: {} };
  runInNewContext(readFileSync(require.resolve("../server/catalog"), "utf8"), {
    module, URL, AbortSignal, fetch,
    require: id => id === "../../catalog.json" ? catalog : github
  });
  return module.exports;
}

test("catalog browsing reads the configured store by package, independently of release receipts and build credentials", async () => {
  const seen = [];
  const mirror = { resolveLatestXapk: async pkg => {
    seen.push(["mirror", pkg]);
    return { packageName: pkg, versionName: "3.17.71", versionCode: "1018" };
  } };
  const play = { resolveLatestPlayListing: async pkg => {
    seen.push(["play", pkg]);
    if (pkg === "games.wfs.anothereden") throw new Error("Listing unavailable");
    return { packageName: pkg, source: "google-play", versionName: "3.2.1", versionCode: null };
  } };
  const dependencies = { "../../catalog.json": catalog, "../../scripts/catalog/inputs.json": inputs,
    "../../api/_shared/googleplay": play, "../../api/_shared/apkpure": mirror };
  const module = { exports: {} };
  runInNewContext(readFileSync(require.resolve("../server/catalog/requests"), "utf8"), {
    module, URL, require: id => dependencies[id] || {}
  });
  async function lookup(pkg, method = "GET") {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(body) { this.body = body; } };
    await module.exports.version({ method, url: "/api/catalog/version?package=" + pkg }, res);
    return res;
  }
  const jp = "net.wrightflyer.anothereden";
  const ec = "com.GacoGames.EC2";
  const result = await lookup(jp);
  assert.deepEqual(JSON.parse(result.body), { packageName: jp, source: "apkpure", versionName: "3.17.71", versionCode: "1018" });
  assert.match(result.headers["vercel-cdn-cache-control"], /s-maxage=/);
  assert.equal(JSON.parse((await lookup(ec)).body).versionName, "3.2.1");
  const failed = await lookup("games.wfs.anothereden");
  assert.equal(failed.statusCode, 503);
  assert.equal(failed.headers["cache-control"], "no-store");
  for (const pkg of ["work.ponix.relevel", "not.in.catalog"]) assert.equal((await lookup(pkg)).statusCode, 404);
  assert.equal((await lookup(jp, "POST")).statusCode, 405);
  assert.deepEqual(seen, [["mirror", jp], ["play", ec], ["play", "games.wfs.anothereden"]]);
});

test("the library index lists every selectable edition without reading or sending build receipts", async t => {
  const origin = t.mock.fn(async () => ({ ok: true, json: async () => ({}) }));
  const index = loadIndex({ config: () => ({}) }, origin);
  async function get(url) {
    const res = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
    await index({ method: "GET", url }, res);
    assert.equal(res.statusCode, 200);
    return res.body.apps;
  }
  const apps = await get("/api/catalog?view=library");
  assert.deepEqual(apps.map(app => app.id), catalog.apps.map(app => app.id));
  for (const [index, app] of apps.entries()) {
    const seed = catalog.apps[index];
    assert.equal(app.statusUrl, seed.statusUrl);
    assert.equal(app.workshopUrl, seed.workshopUrl);
    assert.deepEqual(app.variants.map(v => v.id), seed.variants.map(v => v.id));
    for (const [i, variant] of app.variants.entries()) {
      for (const key of ["packageName", "architecture", "label", "workshopUrl"]) {
        assert.equal(variant[key], seed.variants[i][key]);
      }
      for (const key of ["version", "versionCode", "downloadUrl", "sizeBytes", "sha256", "updatedAt"]) {
        assert.equal(Object.hasOwn(variant, key), false);
      }
    }
  }
  assert.equal(origin.mock.callCount(), 0);
  assert.deepEqual(await get("/api/catalog"), catalog.apps);
  assert.equal(origin.mock.callCount(), 1);
});

test("release details prefer current GitHub receipts and can fall back during an API outage", async () => {
  const seed = catalog.apps.find(app => app.id === "epicconquest").variants[0];
  const current = { ...seed, moduleVersion: "1.2.3", updatedAt: "2099-01-01T00:00:00Z" };
  let apiWorks = true, apiReads = 0, fallbackReads = 0;
  const index = loadIndex({
    config: () => ({ githubToken: "test" }),
    async githubRequest(_, req) {
      apiReads++;
      assert.match(req.apiPath, /\/contents\/ready\.json\?ref=workshop-ready$/);
      assert.equal(req.accept, "application/vnd.github.raw+json");
      return apiWorks ? { status: 200, body: JSON.stringify({ [seed.id]: current }) } : { status: 503 };
    }
  }, async () => {
    fallbackReads++;
    return { ok: true, json: async () => ({ [seed.id]: seed }) };
  });
  async function get(url) {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(body) { this.body = JSON.parse(body); } };
    await index({ method: "GET", url }, res);
    return res;
  }
  await get("/api/catalog?view=library");
  assert.equal(apiReads, 0);
  const response = await get("/api/catalog");
  assert.equal(response.body.apps.find(app => app.id === "epicconquest").variants[0].moduleVersion, current.moduleVersion);
  assert.equal(response.headers["vercel-cdn-cache-control"], "public, s-maxage=30");
  assert.equal(fallbackReads, 0);
  apiWorks = false;
  const fallback = await get("/api/catalog");
  assert.equal(fallback.body.apps.find(app => app.id === "epicconquest").variants[0].moduleVersion, seed.moduleVersion);
  assert.equal(fallbackReads, 1);
});

test("the row always shows one confirmed app version and file details require a matching release", () => {
  const variant = { version: "3.17.70", versionCode: 1016, sizeBytes: 231648446, downloadUrl: "verified.apks" };
  const show = (name, code, job) => workshopRelease(variant, { data: { versionName: name, versionCode: code } }, job);
  assert.deepEqual(show("3.17.71", "1018"), { label: "v3.17.71", bundle: null });
  assert.deepEqual(show("3.17.70", "1018"), { label: "v3.17.70", bundle: null });
  assert.deepEqual(show("3.17.70", null), { label: "v3.17.70", bundle: variant });
  assert.equal(show("3.17.70", "1016").bundle, variant);
  assert.equal(show("3.17.70", "1016", { phase: "preparing", version: "3.17.71" }).bundle, null);
  assert.equal(show("3.17.70", "1018", { phase: "preparing", version: "3.17.70" }).label, "v3.17.70");
  assert.equal(show("3.17.70", null, { phase: "preparing", version: "3.17.70" }).bundle, null);
  assert.deepEqual(workshopRelease(variant, { loading: false }), { label: "Version unavailable", bundle: null });
  assert.deepEqual(workshopRelease(variant, { loading: true }), { label: "Checking…", bundle: null });
  assert.deepEqual(workshopRelease({}, { data: { versionName: "3.17.71" } }), { label: "v3.17.71", bundle: null });
});

test("the catalog contains supported editions and only offers identified signed releases", () => {
  assert.equal(new Set(catalog.apps.map(app => app.id)).size, catalog.apps.length);
  const ids = new Set();
  for (const app of catalog.apps) {
    assert.ok(app.variants.length);
    for (const variant of app.variants) {
      assert.ok(!ids.has(variant.id));
      ids.add(variant.id);
      assert.match(variant.version, /^\d/);
      assert.ok(variant.versionCode > 0);
      assert.ok(variant.sizeBytes > 0);
      if (app.statusUrl) {
        assert.equal(app.statusUrl, "/api/relevel/status");
      } else if (variant.downloadUrl) {
        assert.match(variant.sha256, /^[a-f0-9]{64}$/);
        assert.match(variant.downloadUrl, /^https:\/\/github\.com\/Jordan231111\/ae-patch-verifier\/releases\/download\/catalog-/);
      }
    }
  }
});

test("ReLevel is excluded from on-demand builds and its timer remains the only preparation route for it", () => {
  assert.equal(entry("relevel-arm64-release"), null);
  assert.equal(entry("unknown"), null);
  const { app, variant } = entry("anothereden-japan-arm64-debug");
  const module = { sha: "a".repeat(40), ref: "main" };
  const source = { source: "apkpure", versionName: "1.2", versionCode: "3" };
  const key = identity(variant, source, module);
  assert.notEqual(key, identity(variant, { ...source, versionCode: "4" }, module));
  assert.notEqual(key, identity(variant, source, { ...module, sha: "b".repeat(40) }));
  assert.notEqual(identity(variant, source, { ...module, recipe: "old" }),
    identity(variant, source, { ...module, recipe: "new" }));
  assert.notEqual(identity(variant, source, { ...module, assetDigest: "a".repeat(64) }),
    identity(variant, source, { ...module, assetDigest: "b".repeat(64) }));
  assert.notEqual(key, identity({ id: "anothereden-global-arm64-debug" }, source, module));
  const candidate = { key, version: "1.2", code: "3", source: "apkpure" };
  const dispatch = workflowInputs(app, variant, candidate, module, "1234567890123-1234abcd");
  assert.equal(dispatch.region, "japan");
  assert.equal(dispatch.variant, "debug");
  assert.equal(dispatch.playLocale, "ja-JP");
  assert.equal(dispatch.expectedVersionCode, "3");
  assert.deepEqual(JSON.parse(dispatch.catalog), candidate);
  const rust = entry("rustaxion-arm64-release");
  assert.equal(workflowInputs(rust.app, rust.variant, candidate, module, "nonce").candidate, JSON.stringify(candidate));
});

test("Daphne preflights the exact APKPure ARM64 variant before requesting its pinned module build", async () => {
  const { app, variant } = entry("daphne-arm64-release");
  const seen = [];
  const config = { githubOwner: "owner", githubRepo: "workshop", githubRef: "main" };
  const dependencies = {
    "node:crypto": require("node:crypto"),
    "../../catalog.json": catalog,
    "../../scripts/catalog/inputs.json": inputs,
    "../../api/_shared/recipes": require("../api/_shared/recipes"),
    "./index": { mergeReady },
    "./transfer": {},
    "../../api/_shared/googleplay": {
      resolveLatestPlayListing() { assert.fail("Daphne must use the configured APKPure source"); }
    },
    "../../api/_shared/apkpure": {
      async resolveLatestXapk(packageName) {
        assert.equal(packageName, variant.packageName);
        return { versionName: "2.3.0", versionCode: "23446" };
      },
      async resolveXapkVariant(...params) {
        assert.deepEqual(params, [variant.packageName, "23446", "arm64-v8a", "2.3.0"]);
        seen.push("preflight");
      }
    },
    "../../api/_shared/github": {
      config: () => config,
      async githubJson(_config, method, path, body) {
        if (method === "GET") throw Object.assign(new Error("not found"), { status: 404 });
        if (method === "PUT") return { content: { sha: "ticket" } };
        assert.match(path, /\/actions\/workflows\/catalog-ready\.yml\/dispatches$/);
        const candidate = JSON.parse(body.inputs.candidate);
        assert.equal(candidate.app, app.id);
        assert.equal(candidate.source, "apkpure");
        assert.equal(candidate.module, inputs.daphne.moduleSha256);
        assert.equal(candidate.recipe, require("../api/_shared/recipes").recipe(app.id));
        assert.equal(candidate.previous, null);
        seen.push("dispatch");
        return { workflow_run_id: 123 };
      }
    }
  };
  const module = { exports: {} };
  runInNewContext(readFileSync(require.resolve("../server/catalog/requests"), "utf8"), {
    module, require: id => dependencies[id], Buffer, URL, URLSearchParams, console
  });
  const response = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
  await module.exports.build({
    method: "POST", url: "/api/catalog/build",
    headers: { "content-type": "application/json" },
    body: { variant: variant.id }
  }, response);
  assert.equal(response.statusCode, 202);
  assert.equal(response.body.status, "preparing");
  assert.deepEqual(seen, ["preflight", "dispatch"]);
});

test("only a matching immutable signed asset can replace its own catalog entry", () => {
  const seed = catalog.apps.find(app => app.id === "rustaxion").variants[0];
  const next = { ...seed, version: "2.0.0", versionCode: seed.versionCode + 1, sizeBytes: 100,
    updatedAt: "2099-01-01T00:00:00Z", sha256: "a".repeat(64) };
  next.downloadUrl = `https://github.com/Jordan231111/ae-patch-verifier/releases/download/catalog-${seed.id}-${next.sha256.slice(0, 20)}/${seed.id}-${next.version}.apks`;
  const apply = delta => mergeReady(catalog, { [seed.id]: { ...next, ...delta } }).apps
    .find(app => app.id === "rustaxion").variants[0];
  assert.equal(apply({}).downloadUrl, next.downloadUrl);
  for (const delta of [{ signer: "changed" }, { downloadUrl: "https://example.org/file" },
    { versionCode: seed.versionCode - 1 }, { updatedAt: "invalid" }, { sizeBytes: 0 }]) {
    assert.deepEqual(apply(delta), seed);
  }
  assert.deepEqual(mergeReady(catalog, undefined), catalog);
  const gated = catalog.apps.find(app => app.statusUrl);
  assert.deepEqual(mergeReady(catalog, { [gated.variants[0].id]: next }).apps.find(app => app.id === gated.id), gated);
});
