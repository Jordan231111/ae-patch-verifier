const producer = require("../../scripts/catalog/workshop.lock.json");
const inputs = require("../../scripts/catalog/inputs.json");

function recipe(app) {
  const shared = [inputs.anotherEdenPatcher.sha256, inputs.sharedSigning.certificateSha256];
  const spec = inputs[app];
  if (spec?.engine) {
    const { revision, signatureLevel } = inputs.moduleEngines[spec.engine];
    const { companion } = inputs.moduleHost;
    const service = spec.serviceProcess;
    return ["v1", spec.engine, revision, signatureLevel, ...shared, spec.sourceSigner, producer.commit,
      ...(spec.engine === "embedded-v1" ? [] : [companion.package, companion.compatibility]),
      ...(service ? ["service", service.package, service.versionCode, service.versionName,
        service.service, service.process] : [])].join("/");
  }
  if (inputs[app]?.packager) shared.push(inputs[app].packager.commit);
  return shared.join("/");
}

module.exports = { recipe };
