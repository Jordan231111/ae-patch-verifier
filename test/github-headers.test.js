const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

test('headers-only negotiation closes a binary response without reading its body', async () => {
  let closed = false;
  const response = { statusCode:302,headers:{location:'https://storage.example/release.apks'},
    destroy(){closed=true;},setEncoding(){throw Error('binary body was read');},on(){throw Error('binary body was buffered');} };
  const request = {setTimeout(){},on(){},end(){},write(){}};
  const https = {request(options,callback){queueMicrotask(()=>callback(response));return request;}};
  const mod = {exports:{}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../api/_shared/github.js'),'utf8'),{
    module:mod,require:id=>{assert.equal(id,'https');return https;},Promise,JSON,Buffer,Error,Math,Number,Set,String,process:{env:{}}
  });
  const result = await mod.exports.githubRequest({githubToken:'test'}, {method:'GET',apiPath:'/asset',headersOnly:true});
  assert.equal(result.status,302);
  assert.equal(result.body,'');
  assert.equal(closed,true);
});

test('a module channel picks the newest branch build with an uploaded, digested asset', async () => {
  const head = 'a'.repeat(40), current = 'b'.repeat(40), older = 'c'.repeat(40), offBranch = 'd'.repeat(40);
  const digest = 'e'.repeat(64);
  const asset = { name: 'app-release.apk', state: 'uploaded', size: 512, digest: 'sha256:' + digest };
  const release = (sha, apk = asset) => ({ tag_name: 'module-' + sha, draft: false, assets: [apk] });
  const https = { request(options, callback) {
    return { setTimeout() {}, on() {}, end() {
      const response = new EventEmitter();
      response.statusCode = 200;
      response.headers = {};
      response.setEncoding = () => {};
      callback(response);
      const data = options.path.includes('/commits?')
        ? [head, current, older].map(sha => ({ sha }))
        : [release(older), release(offBranch), release(head, { ...asset, digest: null }), release(current)];
      response.emit('data', JSON.stringify(data));
      response.emit('end');
    } };
  } };
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../api/_shared/github.js'), 'utf8'), {
    module: mod, require: () => https
  });
  const cfg = { githubToken: 'test', moduleOwner: 'owner', moduleRepo: 'publisher', moduleRef: 'main' };
  const newest = await mod.exports.resolveModuleCommit(cfg, 'main', { requireAsset: asset.name, requireDigest: true });
  assert.equal(newest.prebuilt, true);
  assert.equal(newest.sha, current);
  assert.equal(newest.assetDigest, digest);
});
