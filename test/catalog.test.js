const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { runInNewContext } = require("node:vm");
const { mergeReady } = require("../server/catalog");
const catalog = require("../catalog.json");
const inputs = require("../scripts/catalog/inputs.json");
const { recipe } = require("../api/_shared/recipes");
const { entry, identity, workflowInputs } = require("../server/catalog/requests");
const { workshopRelease } = require("../catalog.js");

function loadIndex(github, fetch) {
  const module = { exports: {} };
  runInNewContext(readFileSync(require.resolve("../server/catalog"), "utf8"), {
    module, URL, AbortSignal, fetch,
    require: id => id === "../../catalog.json" ? catalog : id === "../../scripts/catalog/inputs.json" ? inputs : id === "../../api/_shared/recipes" ? { recipe } : github
  });
  return module.exports;
}

test("catalog browsing reads the configured store by package, independently of release receipts and build credentials", async () => {
  const seen = [];
  const play = { resolveLatestPlayListing: async (pkg, { country, language }) => {
    seen.push([country, language, pkg]);
    if (pkg === "games.wfs.anothereden") throw new Error("Listing unavailable");
    return { packageName: pkg, source: "google-play", versionName: "3.2.1", versionCode: null };
  } };
  const dependencies = { "../../catalog.json": catalog, "../../scripts/catalog/inputs.json": inputs,
    "../../api/_shared/googleplay": play };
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
  assert.deepEqual(JSON.parse(result.body), { packageName: jp, source: "google-play", versionName: "3.2.1", versionCode: null });
  assert.match(result.headers["vercel-cdn-cache-control"], /s-maxage=/);
  assert.equal(JSON.parse((await lookup(ec)).body).versionName, "3.2.1");
  const failed = await lookup("games.wfs.anothereden");
  assert.equal(failed.statusCode, 503);
  assert.equal(failed.headers["cache-control"], "no-store");
  for (const pkg of ["work.ponix.relevel", "not.in.catalog"]) assert.equal((await lookup(pkg)).statusCode, 404);
  assert.equal((await lookup(jp, "POST")).statusCode, 405);
  assert.deepEqual(seen, [["jp", "ja", jp], ["us", "en", ec], ["us", "en", "games.wfs.anothereden"]]);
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
    assert.equal(!!app.preparedOnly, !!inputs[app.id]?.engine);
    assert.equal(Object.hasOwn(app, "workshopUrl"), false);
    assert.deepEqual(app.variants.map(v => v.id), seed.variants.map(v => v.id));
    for (const [i, variant] of app.variants.entries()) {
      for (const key of ["packageName", "architecture", "label"]) {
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
  const current = { ...seed, version: "1.0", versionCode: 1, sizeBytes: 512, sha256: "a".repeat(64),
    packagingSchema: 1, moduleDigest: "b".repeat(64), requestKey: "c".repeat(64),
    companionDigest: "d".repeat(64), requirementsDigest: "e".repeat(64), recipe: recipe("epicconquest"),
    moduleVersion: "1.2.3", updatedAt: "2099-01-01T00:00:00Z" };
  current.downloadUrl = `https://github.com/Jordan231111/ae-patch-verifier/releases/download/catalog-${seed.id}-${current.sha256.slice(0, 20)}/${seed.id}-${current.version}.apks`;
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

test("no edition can select a fixed module or fall back to a shipped download", () => {
  assert.equal(new Set(catalog.apps.map(app => app.id)).size, catalog.apps.length);
  const ids = new Set();
  for (const app of catalog.apps) {
    assert.ok(app.variants.length);
    const spec = inputs[app.id];
    if (spec) {
      assert.equal(spec.moduleRef, "main");
      const checkUnpinned = (obj, path) => {
        for (const [key, value] of Object.entries(obj)) {
          assert.ok(!["version", "versionName", "versionCode", "moduleTag", "moduleSha256",
            "moduleVersion", "moduleSha", "moduleDigest"].includes(key), path + " has a fixed " + key);
          if (value && typeof value === "object") checkUnpinned(value, path + "." + key);
        }
      };
      checkUnpinned(spec, app.id);
    }
    for (const variant of app.variants) {
      assert.ok(!ids.has(variant.id));
      ids.add(variant.id);
      for (const key of ["version", "versionCode", "downloadUrl", "sha256", "moduleVersion", "moduleSha", "moduleDigest", "requestKey"]) {
        assert.equal(Object.hasOwn(variant, key), false, variant.id + " has a fixed " + key);
      }
      if (app.statusUrl) {
        assert.equal(app.statusUrl, "/api/relevel/status");
      } else {
        assert.equal(variant.signer, inputs.sharedSigning.certificateSha256);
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
  assert.equal(dispatch.nonce, "1234567890123-1234abcd");
  assert.deepEqual(JSON.parse(dispatch.candidate), candidate);
  const rust = entry("rustaxion-arm64-release");
  assert.equal(workflowInputs(rust.app, rust.variant, candidate, module, "nonce").candidate, JSON.stringify(candidate));
});

test("Daphne requests a Japanese Play release without preflighting the fallback", async () => {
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
      async resolveBuildVersion(pkg, { country, language }) {
        assert.equal(pkg, variant.packageName);
        assert.equal(country, "jp");
        assert.equal(language, "ja");
        seen.push("play");
        return { source: "google-play", versionName: "2.3.0", versionCode: null };
      }
    },
    "../../api/_shared/github": {
      config: () => config,
      async resolveModuleCommit(cfg, source, options) {
        assert.equal(cfg.moduleRepo, "Wizardry-Variants-Daphne");
        assert.equal(source, "main");
        assert.equal(options.requireAsset, "app-lsposed-release.apk");
        assert.equal(options.requireDigest, true);
        return { prebuilt: true, sha: "a".repeat(40), assetDigest: "b".repeat(64) };
      },
      async githubJson(_config, method, path, body) {
        if (method === "GET") throw Object.assign(new Error("not found"), { status: 404 });
        if (method === "PUT") return { content: { sha: "ticket" } };
        assert.match(path, /\/actions\/workflows\/catalog-ready\.yml\/dispatches$/);
        const candidate = JSON.parse(body.inputs.candidate);
        assert.equal(candidate.app, app.id);
        assert.equal(candidate.source, "google-play");
        assert.equal(candidate.module, "a".repeat(40));
        assert.equal(candidate.moduleDigest, "b".repeat(64));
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
  assert.deepEqual(seen, ["play", "dispatch"]);
});

test("only a matching immutable signed asset can replace its own catalog entry", () => {
  const seed = catalog.apps.find(app => app.id === "rustaxion").variants[0];
  const next = { ...seed, version: "2.0.0", versionCode: 12, sizeBytes: 100,
    updatedAt: "2099-01-01T00:00:00Z", sha256: "a".repeat(64) };
  next.downloadUrl = `https://github.com/Jordan231111/ae-patch-verifier/releases/download/catalog-${seed.id}-${next.sha256.slice(0, 20)}/${seed.id}-${next.version}.apks`;
  const apply = delta => mergeReady(catalog, { [seed.id]: { ...next, ...delta } }).apps
    .find(app => app.id === "rustaxion").variants[0];
  assert.equal(apply({}).downloadUrl, next.downloadUrl);
  for (const delta of [{ signer: "changed" }, { downloadUrl: "https://example.org/file" },
    { versionCode: 0 }, { updatedAt: "invalid" }, { sizeBytes: 0 }]) {
    assert.deepEqual(apply(delta), seed);
  }
  assert.deepEqual(mergeReady(catalog, undefined), catalog);
  const gated = catalog.apps.find(app => app.statusUrl);
  assert.deepEqual(mergeReady(catalog, { [gated.variants[0].id]: next }).apps.find(app => app.id === gated.id), gated);
});

test("all prepared editions only read a complete receipt, even when verification is pending", async () => {
  const records = {};
  let reads = 0;
  const dependencies = {
    "node:crypto": require("node:crypto"),
    "../../catalog.json": catalog,
    "../../scripts/catalog/inputs.json": inputs,
    "../../api/_shared/recipes": require("../api/_shared/recipes"),
    "./index": { mergeReady }, "./transfer": {},
    "../../api/_shared/googleplay": { resolveBuildVersion() { assert.fail("unexpected store lookup"); } },
    "../../api/_shared/github": {
      config: () => ({ githubOwner: "owner", githubRepo: "workshop" }),
      async githubJson(_cfg, method, path) {
        assert.equal(method, "GET");
        assert.match(path, /\/contents\/ready\.json\?ref=workshop-ready$/);
        reads++;
        return { content: Buffer.from(JSON.stringify(records)).toString("base64") };
      }
    }
  };
  const module = { exports: {} };
  runInNewContext(readFileSync(require.resolve("../server/catalog/requests"), "utf8"), {
    module, require: id => dependencies[id], Buffer, URL, URLSearchParams, console
  });
  const editions = catalog.apps.filter(app => inputs[app.id]?.engine).flatMap(app => app.variants);
  assert.ok(editions.some(v => v.id === "summonerswar-arm64-release"));
  for (const v of editions) {
    const embedded = inputs[entry(v.id).app.id].engine === "embedded-v1";
    const sha256 = "c".repeat(64);
    const downloadUrl = "https://github.com/Jordan231111/ae-patch-verifier/releases/download/" +
      `catalog-${v.id}-${sha256.slice(0, 20)}/${v.id}-1.2.apks`;
    const complete = { recipe: recipe(catalog.apps.find(app => app.variants.some(variant => variant.id === v.id)).id), version: "1.2", versionCode: 2, sizeBytes: 300, signer: v.signer, sha256, downloadUrl,
      updatedAt: new Date().toISOString(), requestKey: "e".repeat(64), moduleDigest: "d".repeat(64),
      companionDigest: "a".repeat(64), requirementsDigest: "b".repeat(64), packagingSchema: 1 };
    if (embedded) delete complete.companionDigest;
    for (const invalid of ["packagingSchema", "requirementsDigest", "companionDigest", null]) {
      records[v.id] = { ...complete };
      if (embedded && invalid === "companionDigest") records[v.id].companionDigest = "a".repeat(64);
      else if (invalid) delete records[v.id][invalid];
      const response = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
      await module.exports.build({ method: "POST", url: "/api/catalog/build",
        headers: { "content-type": "application/json" }, body: { variant: v.id } }, response);
      assert.equal(response.statusCode, invalid ? 409 : 200);
      assert.equal(response.body.downloadUrl, invalid ? undefined : downloadUrl);
    }
  }
  assert.equal(reads, editions.length * 4);
});

test("prebuilt edition labels follow the verified file while a different store version is pending", () => {
  const v = {version: "4.5.1", versionCode: 1434, downloadUrl: "verified.apks"};
  const store = {data: {versionName: "4.5.2", versionCode: 1435}};
  const show = (variant, listing, job) => workshopRelease(variant, listing, job, true, true);
  assert.deepEqual(show(v, store, {phase:"checking"}), {
    label: "v4.5.1", storeNote:"Store v4.5.2 · Download v4.5.1", bundle:v
  });
  assert.equal(show(v, {data:{versionName:"4.5.1",versionCode:"1435"}}).storeNote,
    "Store build 1435 · file build 1434");
  assert.equal(show(v, {data:{versionName:"4.5.1"}}).storeNote, "");
  assert.equal(show(v, undefined).label, "v4.5.1");
  assert.equal(show({}, store).label, "File unavailable");
  assert.equal(show({}, store).bundle, null);
  assert.equal(show({}, store).storeNote, "Store v4.5.2");
  assert.equal(workshopRelease({}, store, null, true, false).label, "Checking…");
});

test("a prebuilt edition cannot display an unverified receipt as downloadable", () => {
  const app = catalog.apps.find(a => a.id === "epicconquest");
  const [v] = app.variants;
  const receipt = {version:"3.2.3",versionCode:5,sizeBytes:40,signer:v.signer,
    updatedAt:new Date().toISOString(),sha256:"a".repeat(64),
    downloadUrl:"https://github.com/Jordan231111/ae-patch-verifier/releases/download/catalog-" + v.id +
      "-" + "a".repeat(20) + "/" + v.id + "-3.2.3.apks"};
  assert.deepEqual(mergeReady({apps:[app]}, {[v.id]:receipt}).apps[0].variants[0],v);
});

test("the Morphe migration rejects earlier companion recipes from both catalog and download lookup", () => {
  const app = catalog.apps.find(app => app.id === "grandsummoners");
  const variant = app.variants[0];
  const sha = "a".repeat(64);
  const current = { ...variant, version: "4.5.1", versionCode: 1434, sizeBytes: 1024,
    sha256: sha, updatedAt: "2099-01-01T00:00:00Z", packagingSchema: 1,
    moduleDigest: "b".repeat(64), requestKey: "c".repeat(64),
    companionDigest: "d".repeat(64), requirementsDigest: "e".repeat(64),
    recipe: recipe(app.id),
    downloadUrl: `https://github.com/Jordan231111/ae-patch-verifier/releases/download/catalog-${variant.id}-${sha.slice(0, 20)}/${variant.id}-4.5.1.apks` };
  for (const seed of [{ apps: [app] }, { apps: [{ variants: [variant] }] }]) {
    const merged = change => mergeReady(seed, { [variant.id]: { ...current, ...change } }).apps[0].variants[0];
    assert.equal(merged({}).downloadUrl, current.downloadUrl);
    assert.equal(merged({ recipe: current.recipe.replace("app.morphe", "app.revanced") }).downloadUrl, undefined);
    assert.equal(merged({ recipe: undefined }).downloadUrl, undefined);
    assert.equal(merged({ recipe: current.recipe.replace("microg-sign-in-v2", "microg-sign-in-v1") }).downloadUrl, undefined);
  }
});
