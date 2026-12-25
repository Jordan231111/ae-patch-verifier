// The service resolves all build inputs. This job has no signing or store credentials.
const catalog = require("../../catalog.json");
const inputs = require("./inputs.json");
const { recipe } = require("../../api/_shared/recipes");

async function prepare(app, variant) {
  for (const delay of [0, 5000, 15000, 30000, 60000]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    const response = await fetch("https://verify-ae-modmenu.vercel.app/api/catalog/prepare", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(55000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ variant: variant.id, recipe: recipe(app.id) })
    });
    // A push can reach the runner before the production deployment finishes.
    if (response.status === 400 || response.status === 404 || response.status === 409 || response.status >= 500) continue;
    const body = await response.json();
    if (!response.ok || body.variant !== variant.id || !["ready", "preparing"].includes(body.status)) {
      throw new Error(`Could not prepare ${variant.id} (HTTP ${response.status})`);
    }
    console.log(variant.id, body.status, body.version);
    return;
  }
  throw new Error(`Could not confirm the deployed recipe for ${variant.id}`);
}

Promise.all(catalog.apps.filter(app => inputs[app.id]?.engine)
  .flatMap(app => app.variants.map(variant => prepare(app, variant))))
  .catch(error => { console.error(error.message); process.exitCode = 1; });
