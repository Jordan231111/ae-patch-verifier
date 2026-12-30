// Inline the small public edition list. Downloads always use fresh server-side release checks.
const fs = require("node:fs");
const path = require("node:path");
const { library } = require("../server/catalog");
const { companion } = require("./catalog/inputs.json").moduleHost;

const root = path.resolve(__dirname, "..");
const read = file => fs.readFileSync(path.join(root, file), "utf8");

function render() {
  const css = read("catalog.css");
  const client = read("catalog.js");
  if (/<\/style/i.test(css) || /<\/script/i.test(client)) throw new Error("Invalid inline asset");
  const data = library.replaceAll("<", "\\u003c");
  // Render the exact APK used for host verification. Never follow an unpinned latest release.
  const pin = /^https:\/\/github\.com\/Jordan231111\/MicroG-RE\/releases\/download\/(\d+\.\d+\.\d+)\/microg-\1-icon-arm64-v8a\.apk$/.exec(companion.url);
  if (!pin || !/^[a-f0-9]{64}$/.test(companion.sha256)) throw new Error("Invalid Morphe MicroG companion pin");
  const html = read("index.html")
    .replace(/<a id="microg-download" [^>]+>Morphe MicroG<\/a>/, () =>
      `<a id="microg-download" href="${companion.url}">Morphe MicroG ${pin[1]} (ARM64)</a>`)
    .replace('<link rel="stylesheet" href="/catalog.css">', () => '<style>' + css + '</style>')
    .replace('<script src="/catalog.js"></script>', () =>
      '<script type="application/json" id="editions">' + data + '</script>\n  <script>' + client + '</script>');
  if (!html.includes('id="editions"') || !html.includes(css) || !html.includes(companion.url)) throw new Error("Incomplete library template");
  return html;
}

if (require.main === module) {
  const out = path.join(root, "dist");
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "index.html"), render());
}
module.exports = { render };
