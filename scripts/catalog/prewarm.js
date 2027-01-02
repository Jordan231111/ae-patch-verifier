// Public release monitor. The server resolves all inputs and owns the request key.
const catalog = require("../../catalog.json");
const { recipe } = require("../../api/_shared/recipes");
const origin = "https://verify-ae-modmenu.vercel.app";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function prepare(app, variant, { send = fetch, now = Date.now, pause = sleep, timeout = 1800000 } = {}) {
  const deadline = now() + timeout;
  let path = "/api/catalog/prepare", failures = 0;
  const post = { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ variant: variant.id, recipe: recipe(app.id) }) };
  const expected = "/api/catalog/status?variant=" + encodeURIComponent(variant.id) + "&key=";
  while (now() < deadline) {
    const starting = path === "/api/catalog/prepare";
    let response;
    try {
      response = await send(origin + path, { ...(starting ? post : { method: "GET" }),
        redirect: "error", signal: AbortSignal.timeout(Math.max(1, Math.min(55000, deadline - now()))) });
    } catch (error) {
      if (failures >= 5) throw error;
    }
    // A push can reach the runner before Vercel has deployed the new recipe.
    if (!response || (starting && [400, 404, 409].includes(response.status)) ||
        response.status === 429 || response.status >= 500) {
      if (++failures > 5) throw new Error("Workshop unavailable for " + variant.id);
      await pause(Math.min(5000 * failures, Math.max(0, deadline - now())));
      continue;
    }
    failures = 0;
    const body = await response.json();
    // A temporary transfer can be available before the permanent asset.
    if (response.ok && body?.variant === variant.id && body.status === "ready" && body.transferUrl && !starting) {
      await pause(Math.min(10000, Math.max(0, deadline - now())));
      continue;
    }
    if (!response.ok || body?.variant !== variant.id) throw new Error("Preparation failed for " + variant.id);
    if (body.status === "ready") {
      const file = "https://github.com/Jordan231111/ae-patch-verifier/releases/download/" +
        `catalog-${variant.id}-${body.sha256?.slice(0, 20)}/${variant.id}-${body.version}.apks`;
      if (!/^[a-f0-9]{64}$/.test(body.sha256) || !/^[\w.-]+$/.test(body.version || "") ||
          !Number.isSafeInteger(body.sizeBytes) || body.sizeBytes < 1 || body.downloadUrl !== file) {
        throw new Error("Missing permanent verified asset for " + variant.id);
      }
      console.log(variant.id, "ready", body.version, body.sha256.slice(0, 12));
      return body;
    }
    if (body.status !== "preparing" || !body.statusUrl?.startsWith(expected) ||
        !/^[a-f0-9]{64}$/.test(body.statusUrl.slice(expected.length)) ||
        (!starting && path !== body.statusUrl)) throw new Error("Missing or superseded job for " + variant.id);
    if (starting) console.log(variant.id, "waiting for verified publication");
    path = body.statusUrl;
    await pause(Math.min(10000, Math.max(0, deadline - now())));
  }
  throw new Error("Timed out waiting for " + variant.id);
}

if (require.main === module) {
  Promise.all(catalog.apps.filter(app => !app.statusUrl)
    .flatMap(app => app.variants.map(variant => prepare(app, variant))))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { prepare };
