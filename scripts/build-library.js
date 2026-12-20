// Inline the small public edition list. Downloads always use fresh server-side release checks.
const fs = require("node:fs");
const path = require("node:path");
const { library } = require("../server/catalog");

const root = path.resolve(__dirname, "..");
const read = file => fs.readFileSync(path.join(root, file), "utf8");

function render() {
  const css = read("catalog.css");
  const client = read("catalog.js");
  if (/<\/style/i.test(css) || /<\/script/i.test(client)) throw new Error("Invalid inline asset");
  const data = library.replaceAll("<", "\\u003c");
  const html = read("index.html")
    .replace('<link rel="stylesheet" href="/catalog.css">', () => '<style>' + css + '</style>')
    .replace('<script src="/catalog.js"></script>', () =>
      '<script type="application/json" id="editions">' + data + '</script>\n  <script>' + client + '</script>');
  if (!html.includes('id="editions"') || !html.includes(css)) throw new Error("Incomplete library template");
  return html;
}

if (require.main === module) {
  const out = path.join(root, "dist");
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "index.html"), render());
}
module.exports = { render };
