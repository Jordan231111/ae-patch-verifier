const test = require("node:test");
const assert = require("node:assert/strict");
const github = require("../api/_shared/github");
const catalog = require("../catalog.json");
const { recipe } = require("../api/_shared/recipes");
const { transferRecord } = require("../server/catalog/transfer");

const variant = catalog.apps.find(app => app.id === "rustaxion").variants[0];
const key = "b".repeat(64);
const hash = "a".repeat(64);
const prebuilt = { prebuilt: true, sha: "c".repeat(40), assetDigest: "d".repeat(64) };
const raw = { ...variant, variant: variant.id, version: "2.0", versionCode: 12, sizeBytes: 1234,
  requestKey: key, sha256: hash, runId: 10, artifactId: 21, expiresAt: "2099-01-01T00:00:00Z" };
const ticket = { key, nonce: "1795127145798-1234abcd", time: Date.now(), version: raw.version, runId: 10, transfer: raw };
const tag = `catalog-${variant.id}-${hash.slice(0, 20)}`;
const name = `${variant.id}-${raw.version}.apks`;
const url = `https://github.com/Jordan231111/ae-patch-verifier/releases/download/${tag}/${name}`;
const record = { ...raw, downloadUrl: url, updatedAt: "2098-01-01T00:00:00Z" };
const publishedAsset = { name, state: "uploaded", digest: "sha256:" + hash, size: raw.sizeBytes, browser_download_url: url };

test("a fast receipt is specific to the edition, signer, request, run and file lifetime", () => {
  assert.equal(transferRecord(variant, key, ticket), raw);
  assert.equal(transferRecord(variant, "c".repeat(64), ticket), null);
  for (const changes of [{ variant: "other" }, { signer: "changed" }, { version: "9.0" }, { versionCode: 0 },
    { runId: 11 }, { requestKey: "other" }, { artifactId: -1 }, { sizeBytes: 0 }, { sha256: "" },
    { expiresAt: "2020-01-01T00:00:00Z" }]) {
    assert.equal(transferRecord(variant, key, { ...ticket, transfer: { ...raw, ...changes } }), null);
  }
});

function setup(t, assetWorks = true) {
  const state = { records: {}, oldRelease: null,
    asset: { id: 21, workflow_run: { id: 10 }, name: `${variant.id}-${raw.version}.apks`, expired: false,
      expires_at: raw.expiresAt, size_in_bytes: raw.sizeBytes, digest: "sha256:" + hash } };
  const signed = "https://storage.example.test/signed.apks";
  t.mock.method(github, "config", () => ({ githubOwner: "Jordan231111", githubRepo: "ae-patch-verifier" }));
  t.mock.method(github, "githubJson", async (_, method, path) => {
    assert.equal(method, "GET");
    if (path.includes("contents/")) {
      const data = path.includes("requests/") ? ticket : state.records;
      return { encoding: "base64", content: Buffer.from(JSON.stringify(data)).toString("base64") };
    }
    if (path.endsWith("/actions/artifacts/21")) return state.asset;
    if (path.includes("/releases/tags/") && state.oldRelease) return state.oldRelease;
    if (path.endsWith("/runs/10")) return { status: "in_progress" };
    throw Object.assign(new Error("Not found"), { status: 404 });
  });
  t.mock.method(github, "githubRequest", async (_, req) => {
    assert.equal(req.apiPath, "/repos/Jordan231111/ae-patch-verifier/actions/artifacts/21/zip");
    assert.equal(req.headersOnly, true);
    assert.equal(req.accept, "application/vnd.github+json");
    return assetWorks ? { status: 302, headers: { location: signed } } : { status: 410, headers: {} };
  });
  for (const file of ["../server/catalog/transfer", "../server/catalog/requests"]) delete require.cache[require.resolve(file)];
  const routes = require("../server/catalog/requests");
  async function call(action, sha = hash) {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(body) { this.body = body; } };
    await routes[action]({ method: "GET", url: `/api/catalog/${action}?variant=${variant.id}&key=${key}&sha256=${sha}` }, res);
    return res;
  }
  return { call, state, signed };
}

test("a waiting visitor gets the signed raw file before the permanent record exists", async t => {
  const { call, signed } = setup(t);
  const status = JSON.parse((await call("status")).body);
  assert.equal(status.status, "ready");
  assert.equal(status.sha256, hash);
  assert.equal(status.transferUrl, signed);
  assert.equal(status.downloadUrl, `/api/catalog/download?variant=${variant.id}&key=${key}&sha256=${hash}`);
  const reply = await call("download");
  assert.equal(reply.statusCode, 302);
  assert.equal(reply.headers.location, signed);
  assert.equal(reply.headers["cache-control"], "no-store");
  assert.equal((await call("download", "f".repeat(64))).statusCode, 409);
});

test("an unavailable temporary transfer waits for the verified permanent file", async t => {
  const { call, state } = setup(t, false);
  assert.equal(JSON.parse((await call("status")).body).status, "preparing");
  assert.equal((await call("download")).statusCode, 409);
  state.oldRelease = { draft: false, tag_name: tag, assets: [publishedAsset] };
  assert.equal((await call("download")).headers.location, url);
  state.oldRelease.draft = true;
  state.records[variant.id] = record;
  assert.equal(JSON.parse((await call("status")).body).status, "preparing");
  assert.equal((await call("download")).statusCode, 409);
  state.oldRelease.draft = false;
  assert.equal(JSON.parse((await call("status")).body).downloadUrl, url);
  assert.equal((await call("download")).headers.location, url);
});

test("a removed release no longer hides a working verified transfer", async t => {
  const { call, state, signed } = setup(t);
  state.records[variant.id] = record;
  const status = JSON.parse((await call("status")).body);
  assert.equal(status.status, "ready");
  assert.equal(status.transferUrl, signed);
  assert.equal((await call("download")).headers.location, signed);
});

test("prepared downloads check Play, module and asset, joining concurrent checks and refreshing changed inputs", async t => {
  const target = catalog.apps.find(a => a.id === "summonerswar").variants[0];
  const source = { source: "google-play", versionName: "2.0", updatedAt: 123 };
  const observed = { versionName: "2.0", versionCode: 12 };
  let selected = prebuilt, receipt, dispatch, lookups = 0;
  const play = t.mock.method(require("../api/_shared/googleplay"), "resolveBuildVersion", async () => source);
  t.mock.method(github, "resolveModuleCommit", async () => { lookups++; return selected; });
  t.mock.method(github, "config", () => ({ githubOwner: "Jordan231111", githubRepo: "ae-patch-verifier", githubRef: "main" }));
  const tag = `catalog-${target.id}-${hash.slice(0, 20)}`;
  const name = target.id + "-2.0.apks";
  const downloadUrl = `https://github.com/Jordan231111/ae-patch-verifier/releases/download/${tag}/${name}`;
  t.mock.method(github, "githubJson", async (_, method, path, body) => {
    if (method === "GET") {
      const read = value => ({ content: Buffer.from(JSON.stringify(value)).toString("base64") });
      if (path.includes("contents/ready.json")) return read({ [target.id]: receipt });
      if (path.includes("contents/play.json")) return read({ [target.packageName]: observed });
      if (path.includes("releases/tags/")) return { draft: false, tag_name: tag,
        assets: [{ ...publishedAsset, name, browser_download_url: downloadUrl }] };
      throw Object.assign(new Error("not found"), { status: 404 });
    }
    if (method === "PUT") return { content: { sha: "ticket" } };
    dispatch = JSON.parse(body.inputs.candidate);
    return {};
  });
  delete require.cache[require.resolve("../server/catalog/requests")];
  const { build, identity } = require("../server/catalog/requests");
  const mod = { ...prebuilt, recipe: recipe("summonerswar") };
  receipt = { ...record, ...target, recipe: mod.recipe, moduleDigest: mod.assetDigest, moduleSha: mod.sha,
    packagingSchema: 1, requirementsDigest: hash, downloadUrl, requestKey: identity(target, source, mod, null, true) };
  const ask = async () => {
    const res = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
    await build({ method: "POST", url: "/api/catalog/build", headers: { "content-type": "application/json" },
      body: { variant: target.id } }, res);
    return res;
  };
  const responses = await Promise.all([ask(), ask()]);
  assert.equal(lookups, 1);
  assert.equal(play.mock.callCount(), 1);
  assert.equal(dispatch, undefined);
  for (const response of responses) assert.equal(response.body.downloadUrl, downloadUrl);
  receipt.requestKey = identity(target, { ...source, play: observed }, mod);
  assert.equal((await ask()).body.downloadUrl, downloadUrl);
  observed.versionCode++;
  assert.equal((await ask()).statusCode, 202);
  assert.notEqual(dispatch.key, receipt.requestKey);
  assert.equal(dispatch.version, "unknown");
  assert.equal(dispatch.code, null);
  observed.versionCode--;
  selected = { ...prebuilt, sha: "f".repeat(40) };
  assert.equal((await ask()).statusCode, 202);
  assert.equal(dispatch.module, selected.sha);
  assert.notEqual(dispatch.key, receipt.requestKey);
  selected = prebuilt;
  delete receipt.requirementsDigest;
  assert.equal((await ask()).statusCode, 202);
});

test("a missing file or a newer prebuilt triggers a build for the same game version", async t => {
  const source = { source: "google-play", versionName: raw.version, updatedAt: 123 };
  const play = require("../api/_shared/googleplay");
  let selected = prebuilt;
  t.mock.method(github, "resolveModuleCommit", async () => selected);
  const { recipe } = require("../api/_shared/recipes");
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(play, "resolveBuildVersion", async () => source);
  t.mock.method(github, "config", () => ({ githubOwner: "Jordan231111", githubRepo: "ae-patch-verifier", githubRef: "main" }));
  let readyRecord, dispatched;
  let release = { draft: false, tag_name: tag, assets: [publishedAsset] };
  t.mock.method(github, "githubJson", async (_, method, path, body) => {
    if (method === "GET") {
      if (path.includes("/contents/ready.json")) return { content: Buffer.from(JSON.stringify({ [variant.id]: readyRecord })).toString("base64") };
      if (path.includes("/releases/tags/") && release) return release;
      throw Object.assign(new Error("Not found"), { status: 404 });
    }
    if (method === "PUT") return { content: { sha: "claim" } };
    assert.equal(method, "POST");
    dispatched = JSON.parse(body.inputs.candidate);
    return {};
  });
  delete require.cache[require.resolve("../server/catalog/requests")];
  const { build, identity } = require("../server/catalog/requests");
  const requestKey = identity(variant, source, { ...prebuilt, recipe: recipe("rustaxion") });
  readyRecord = { ...record, requestKey };
  const req = { method: "POST", url: "/api/catalog/build", headers: { "content-type": "application/json" }, body: { variant: variant.id } };
  async function request() {
    const res = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
    await build(req, res);
    return res;
  }
  assert.equal((await request()).body.downloadUrl, url);
  assert.equal(dispatched, undefined);
  now += 11000;
  release = null;
  assert.equal((await request()).statusCode, 202);
  assert.equal(dispatched.key, requestKey);
  assert.equal(dispatched.previous, hash);
  release = { draft: false, tag_name: tag, assets: [publishedAsset] };
  for (selected of [{ ...prebuilt, sha: "e".repeat(40) }, { ...prebuilt, assetDigest: "f".repeat(64) }]) {
    dispatched = null;
    assert.equal((await request()).statusCode, 202);
    assert.notEqual(dispatched.key, requestKey);
    assert.equal(dispatched.module, selected.sha);
    assert.equal(dispatched.moduleDigest, selected.assetDigest);
  }
});

test("an upload can become readable on a later poll without trusting incomplete storage metadata", async t => {
  const { call, state } = setup(t);
  const good = state.asset;
  for (const invalid of [{ digest: null }, { workflow_run: { id: 99 } }, { name: "archive.zip" },
    { size_in_bytes: 1 }, { expired: true }, { expires_at: "2000-01-01" }]) {
    state.asset = { ...good, ...invalid };
    assert.equal(JSON.parse((await call("status")).body).status, "preparing");
  }
  state.asset = good;
  assert.equal(JSON.parse((await call("status")).body).status, "ready");
});

for (const sameEdition of [false, true]) {
  test(sameEdition ? "simultaneous visitors join the winning ticket" : "other editions can update Git without repeating store lookups", async t => {
    let lookups = 0, writes = 0, dispatches = 0, competing = null;
    t.mock.method(github, "resolveModuleCommit", async () => prebuilt);
    const play = require("../api/_shared/googleplay");
    t.mock.method(play, "resolveBuildVersion", async () => {
      lookups++;
      return { source: "google-play", versionName: "99.0", updatedAt: 123 };
    });
    t.mock.method(github, "config", () => ({ githubOwner: "Jordan231111", githubRepo: "ae-patch-verifier", githubRef: "main" }));
    t.mock.method(github, "githubJson", async (_, method, path, body) => {
      if (method === "GET") return { encoding: "base64", content: Buffer.from(JSON.stringify(
        path.includes("requests/") && competing ? competing : {})).toString("base64") };
      if (method === "PUT") {
        writes++;
        if (writes <= 3) {
          if (sameEdition) competing = JSON.parse(Buffer.from(body.content, "base64").toString());
          throw Object.assign(new Error("Concurrent Git update"), { status: 409 });
        }
        return { content: { sha: "revision" } };
      }
      assert.equal(method, "POST");
      dispatches++;
      return {};
    });
    delete require.cache[require.resolve("../server/catalog/requests")];
    const { build } = require("../server/catalog/requests");
    const res = { setHeader() {}, end(text) { this.body = JSON.parse(text); } };
    await build({ method: "POST", url: "/api/catalog/build", headers: { "content-type": "application/json" },
      body: { variant: variant.id } }, res);
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.status, "preparing");
    assert.equal(lookups, 1);
    assert.equal(dispatches, sameEdition ? 0 : 1);
    assert.equal(writes, sameEdition ? 1 : 4);
  });
}
