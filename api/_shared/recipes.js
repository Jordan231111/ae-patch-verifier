const producer = require("../../scripts/catalog/workshop.lock.json");
const inputs = require("../../scripts/catalog/inputs.json");

function recipe(app) {
  const shared = [inputs.anotherEdenPatcher.sha256, inputs.sharedSigning.certificateSha256];
  const spec = inputs[app];
  if (spec?.engine) {
    const { revision, signatureLevel } = inputs.moduleEngines[spec.engine];
    const { companion } = inputs.moduleHost;
    return ["v1", spec.engine, revision, signatureLevel, ...shared, spec.sourceSigner, producer.commit,
      ...(spec.engine === "embedded-v1" ? [] : [companion.package, companion.compatibility])].join("/");
  }
  if (inputs[app]?.packager) shared.push(inputs[app].packager.commit);
  return shared.join("/");
}

module.exports = { recipe };
