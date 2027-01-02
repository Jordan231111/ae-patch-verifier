const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

function load(file, dependencies) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'),
    { module, require: id => dependencies[id], URL, process, Buffer });
  return module.exports;
}
function response() {
  return { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(body) { this.body = body; } };
}

test('latest module metadata requires the chosen prebuilt flavor and exposes the full commit', async () => {
  const calls = [];
  const helper = {
    config: () => ({ moduleOwner: 'owner', moduleRepo: 'module' }),
    normalizeModuleSource: s => s === 'houdini-x64-rewrite' ? s : 'main',
    moduleSourceRef: (_, s) => s,
    resolveModuleCommit: async (_, source, options) => {
      assert.equal(options.requireDigest, true);
      calls.push({ source, asset: options.requireAsset });
      return { sha: 'a'.repeat(40), shortSha: 'a'.repeat(7), prebuilt: true };
    }
  };
  const handler = load('api/module/latest.js', { '../_shared/github.js': helper });
  for (const [variant, asset] of [['release', 'app-release.apk'], ['debug', 'app-debug.apk'], ['invalid', 'app-release.apk']]) {
    const res = response();
    await handler({ method: 'GET', url: '/api/module/latest?variant=' + variant }, res);
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.sha, 'a'.repeat(40)); assert.equal(body.asset, asset); assert.equal(body.prebuilt, true);
    assert.equal(calls.at(-1).asset, asset);
  }
  const res = response();
  await handler({ method: 'POST' }, res);
  assert.equal(res.statusCode, 405);
  helper.resolveModuleCommit = async () => ({ prebuilt: false, sha: 'b'.repeat(40) });
  const missing = response();
  const withoutAsset = load('api/module/latest.js', { '../_shared/github.js': helper });
  await withoutAsset({ method: 'GET', url: '/api/module/latest' }, missing);
  assert.equal(missing.statusCode, 503);
  assert.equal(JSON.parse(missing.body).sha, undefined);
  const count = calls.length;
  for (const source of ['houdini-x64-rewrite', 'unknown']) {
    const unsupported = response();
    await handler({ method: 'GET', url: '/api/module/latest?moduleSource=' + source }, unsupported);
    assert.equal(unsupported.statusCode, 422);
    assert.match(JSON.parse(unsupported.body).message, /Only ARM64/);
  }
  assert.equal(calls.length, count);
});

function releaseSource() {
  const head = 'a'.repeat(40), previous = 'b'.repeat(40);
  const responses = {
    '/repos/owner/module/commits?sha=main&per_page=30': [{ sha: head }, { sha: previous }],
    '/repos/owner/module/releases?per_page=100': [
      { tag_name: 'module-' + head, assets: [{ name: 'app-debug.apk', state: 'uploaded', size: 12 }] },
      { tag_name: 'module-' + previous, assets: [{ name: 'app-release.apk', state: 'uploaded', size: 12 }, { name: 'app-debug.apk', state: 'uploaded', size: 12 }] }
    ]
  };
  const https = { request(options, callback) {
    const req = new EventEmitter();
    req.setTimeout = () => {}; req.write = () => {};
    req.end = () => queueMicrotask(() => {
      const res = new EventEmitter(); res.statusCode = 200; res.headers = {}; res.setEncoding = () => {};
      callback(res); res.emit('data', JSON.stringify(responses[options.path])); res.emit('end');
    });
    return req;
  } };
  const api = load('api/_shared/github.js', { https });
  const cfg = { githubToken: 'test-token', moduleOwner: 'owner', moduleRepo: 'module', moduleRef: 'main' };
  return { api, cfg, responses, head, previous };
}

test('a debug-only release cannot be presented as the latest release APK', async () => {
  const { api, cfg, responses, head, previous } = releaseSource();
  assert.equal((await api.resolveModuleCommit(cfg, 'main', { requireAsset: 'app-release.apk' })).sha, previous);
  assert.equal((await api.resolveModuleCommit(cfg, 'main', { requireAsset: 'app-debug.apk' })).sha, head);
  cfg.houdiniModuleRef = 'houdini-x64-rewrite';
  responses['/repos/owner/module/commits?sha=houdini-x64-rewrite&per_page=30'] = [{ sha: head }, { sha: previous }];
  const missing = await api.resolveModuleCommit(cfg, 'houdini-x64-rewrite', { requireAsset: 'app-release.apk' });
  assert.equal(missing.sha, head); assert.equal(missing.prebuilt, false);
  const exact = await api.resolveModuleCommit(cfg, 'houdini-x64-rewrite', { requireAsset: 'app-debug.apk' });
  assert.equal(exact.sha, head); assert.equal(exact.prebuilt, true);
});

test('legacy APKs require a matching digest prefix and yield to newer branch releases', async () => {
  const { api, cfg, responses, head, previous } = releaseSource();
  const digest = 'c'.repeat(64);
  const legacy = { tag_name: 'workshop-input-' + digest.slice(0, 20), target_commitish: previous,
    assets: [{ name: 'module.apk', state: 'uploaded', size: 12, digest: 'sha256:' + digest }] };
  const options = { requireAsset: 'app-release.apk', requireDigest: true, legacyAsset: 'module.apk' };
  responses['/repos/owner/module/releases?per_page=100'] = [
    { ...legacy, target_commitish: head, tag_name: 'workshop-input-' + '0'.repeat(20) }, legacy
  ];
  const selected = await api.resolveModuleCommit(cfg, 'main', options);
  assert.equal(selected.sha, previous);
  assert.equal(selected.assetDigest, digest);
  assert.equal(selected.moduleTag, legacy.tag_name);
  assert.equal(selected.moduleAsset, 'module.apk');
  assert.equal((await api.resolveModuleCommit(cfg, 'main', { ...options, legacyAsset: undefined })).prebuilt, false);

  responses['/repos/owner/module/releases?per_page=100'].push({
    tag_name: 'module-' + head, assets: [{ ...legacy.assets[0], name: 'app-release.apk' }]
  });
  const newer = await api.resolveModuleCommit(cfg, 'main', options);
  assert.equal(newer.sha, head);
  assert.equal(newer.moduleTag, undefined);
});

test('releases stay discoverable past the first page of commits and releases', async () => {
  const { api, cfg, responses, head, previous } = releaseSource();
  const releases = '/repos/owner/module/releases?per_page=100';
  responses[releases + '&page=2'] = responses[releases];
  responses[releases] = Array.from({ length: 100 }, () => ({ draft: true }));
  responses['/repos/owner/module/commits?sha=main&per_page=30'] = Array.from({ length: 30 }, () => ({ sha: head }));
  responses['/repos/owner/module/commits?sha=' + head + '&per_page=30&page=2'] = [{ sha: previous }];
  const selected = await api.resolveModuleCommit(cfg, 'main', { requireAsset: 'app-release.apk' });
  assert.equal(selected.sha, previous);
  assert.equal(selected.prebuilt, true);
});
