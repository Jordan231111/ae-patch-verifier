# Workshop packaging schema 1

Grand Summoners JP is the first migrated edition. Its private repository publishes a single signed `app-release.apk` under `module-<full commit SHA>`. The APK carries the native module, its existing runtime integration, and one UTF-8 file under `assets/packaging.json`.

```json
{
  "schema": 1,
  "target": "jp.goodsmile.grandsummoners_android",
  "module": "com.jordan.grandsummoners",
  "architecture": "arm64-v8a",
  "runtime": {
    "type": "lspatch",
    "mode": "embedded",
    "api": 102
  },
  "native": {
    "host": "libcocos2dcpp.so",
    "module": "libgrandsummoners.so"
  },
  "requires": [
    "microg-sign-in-v1"
  ]
}
```

The descriptor is data. It cannot supply scripts, commands, repository locations, download URLs or signing identities. Workshop rejects unknown fields, duplicate keys, unsupported integrations and incompatible library names. The module package and target must agree with their registered edition. Each required library must be present for ARM64. A failed candidate leaves the previous verified download available.

## Publishing

1. Run the module repository's build on main. Sign the successful native CI output with the distribution identity.
2. Publish the signed APK as a stable GitHub Release. The module's release workflow requests `POST /api/catalog/prepare` with its variant and commit. The service independently resolves the published module, original game and trusted recipe.
3. Workshop validates the complete package set and attaches it to a content-addressed release. The verified receipt advances only after publication succeeds. Download requests use `POST /api/catalog/build` for compatibility with the existing site. For a migrated edition this call only reads the receipt.

Use the **Check prepared Workshop editions** workflow to reconcile missed events. It also checks every six hours and on packaging configuration updates. If the store version cannot be resolved, the worker keeps the previous verified release. The next check retries.

## Cache boundaries

The source cache uses the edition, Android package, region, architecture, store version and Play client revision. If the store provides only a version name, the listing update timestamp distinguishes revisions. Only validated APKs, a reduced manifest and source type enter the cache. Restored APKs go through the same publisher, split and version checks.

The bundle key additionally includes the signed module digest, schema and engine revision, LSPatch digest, signer identities, approved adapter commit, and companion package and compatibility revision. Changing the descriptor changes the module digest. Retagging the same bytes, updating the website UI, downloading again, or changing only the companion APK within its compatibility revision reuses the bundle. The build still verifies the companion file by digest and records which file it used.

## Adding a game

Register the edition and trusted identities in `catalog.json` and `scripts/catalog/inputs.json`. Give the signed module the matching descriptor and add a release notification for the new variant. Use an existing reviewed engine when the required host and login behavior agree. Schema 1 currently supports embedded API 102 on ARM64 with `microg-sign-in-v1`. The engine selects a pinned private producer for that integration and signs the other splits in parallel. Add a reviewed profile and regression tests before enabling any other integration. Increment its revision when output compatibility changes.
