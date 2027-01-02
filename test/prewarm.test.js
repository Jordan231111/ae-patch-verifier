const { test } = require("node:test");
const assert = require("node:assert/strict");
const { prepare } = require("../scripts/catalog/prewarm");
const variant = {id:"grandsummoners-arm64-release"};
const app = {id:"grandsummoners"};
const pending = {variant:variant.id, status:"preparing",
  statusUrl:"/api/catalog/status?variant=" + variant.id + "&key=" + "b".repeat(64)};
const ready = {variant:variant.id, status:"ready", sizeBytes:37, version:"4.5.1", sha256:"c".repeat(64),
  downloadUrl:"https://github.com/Jordan231111/ae-patch-verifier/releases/download/catalog-" +
    variant.id + "-" + "c".repeat(20) + "/" + variant.id + "-4.5.1.apks"};

function monitor(replies, timeout = 30000) {
  let time = 0;
  const calls = [];
  const result = prepare(app, variant, {timeout, now:()=>time, pause:async ms=>{ time+=ms; },
    send:async (url,options)=>{
      calls.push([options.method, new URL(url).pathname]);
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return Response.json(reply);
    }});
  return {calls,result};
}

test("prewarm waits through a transient error without a second dispatch", async ()=>{
  const {calls,result}=monitor([pending,new Error("retry"),pending,ready]);
  assert.deepEqual(await result,ready);
  assert.deepEqual(calls.map(c=>c[0]),["POST","GET","GET","GET"]);
  assert.equal(calls[1][1],"/api/catalog/status");
});
test("a transient artifact is not a completed permanent download", async () => {
  const { calls, result } = monitor([pending, { ...ready, transferUrl: "temporary" }, ready]);
  assert.deepEqual(await result, ready);
  assert.deepEqual(calls.map(c => c[0]), ["POST", "GET", "GET"]);
});

test("a queue acknowledgement, timeout or mismatched result cannot report success", async ()=>{
  for(const last of [{...ready,status:"failed"},{...ready,variant:"other"},{...ready,downloadUrl:"/temporary"},
    {...pending,statusUrl:"https://example.com"}, {...pending,statusUrl:pending.statusUrl.replace("b".repeat(64),"a".repeat(64))}]) {
    await assert.rejects(monitor([pending,last]).result);
  }
  await assert.rejects(monitor([pending,pending],15000).result,/Timed out/);
});
