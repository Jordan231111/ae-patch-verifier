# Workshop packaging schema 1

Grand Summoners JP, Epic Conquest 2, Summoners War and both Another Eden regions use this schema. Each repository publishes a signed `app-release.apk` under `module-<full commit SHA>`. The APK carries the native module, its existing runtime integration, and one UTF-8 file under `assets/packaging.json`.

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

The source cache uses the Android package, region, architecture, store version and Play client revision. If the store provides only a version name, the listing update timestamp distinguishes revisions. Only validated APKs, a reduced manifest and source type enter the cache. Restored APKs go through the same publisher, split and version checks.

Regional debug and release editions reuse the same verified publisher files. The bundle key additionally includes the variant, the signed module digest, schema and engine revision, LSPatch digest, signer identities, approved adapter commit, and companion package and compatibility revision. Changing the descriptor changes the module digest. Retagging the same bytes, updating the website UI, downloading again, or changing only the companion APK within its compatibility revision reuses the bundle. The build still verifies the companion file by digest and records which file it used.

## Adding a game

Register the edition and trusted identities in `catalog.json` and `scripts/catalog/inputs.json`. Give the signed module the matching descriptor and add a release notification for the new variant. Use an existing reviewed engine when the required host and login behavior agree. The current public games require native ARM64 libraries and embedded API 102. It rejects unregistered host requirements. The private releases supply data only. No host code is read from module assets.

| Edition | Required profile | Signed asset |
| --- | --- | --- |
| Grand Summoners JP | `microg-sign-in-v1` | `app-release.apk` |
| Epic Conquest 2 | `microg-credentials-v1` | `app-release.apk` |
| Summoners War | `embedded-v1` with `requires: []` | `app-release.apk` |
| Another Eden Global and Japan | `microg-play-games-v1` | `app-release.apk` or the separate diagnostic `app-debug.apk` |

For several supported regions, `target` is an ordered list of unique packages matching the module scope. Each edition must belong to that list. A module with clean-build provenance must also match the selected release commit and Android version. Both types of Another Eden APK declare the same target list.

The producer is pinned to a reviewed [universal template](https://github.com/Jordan231111/lsposed-universal-template) revision and per-file hashes in `scripts/catalog/workshop.lock.json`. The profile fixes the loader settings, visibility query, permissions and companion metadata. The shared worker validates original files, checks the producer receipt against the actual signed base and module, and verifies the finished split set. Register new profiles only with integration tests. A change in compatibility requires a revision bump.

Repository workflows that publish a release with the built-in GitHub token call the preparation endpoint directly after publishing. The legacy Another Eden build endpoint accepts the same regional and debug selectors and returns a ready download without creating a job.

## Optional integrations

The template defaults to `requires: []`. Register that profile as `embedded-v1` to package
without a companion. Its recipe excludes companion inputs. For a project with no required
host library use `native.host: null`. A Java-only build also has `native.module: null` and
must contain no native libraries. Set `requireNativeLibraries` to true for a catalog
entry that always requires both libraries. The current MicroG games enforce this check.
A new profile or an undeclared combination fails before publication.

Summoners War 9.4.3 (94300, ARM64) selects a private service process in the outer
manifest. The service runs separately under the app UID with `exported=false` and
`isolatedProcess=false`. Only this catalog entry opts in. The worker rejects a
different target build, an unexpected service declaration or a receipt that does
not match the signed manifest. The service settings and producer commit form part
of the revision 2 embedded recipe. Review the settings before qualifying a new version.

Prepared editions upload their permanent asset once. The worker checks the current
request ID, nonce and Actions run before publication. A job that was queued while the
previous version finished may advance the receipt only if it still owns the request.
A compare-and-swap on the release index protects concurrent updates from other editions.

The catalog packager normally stores the signed APKs without compression. If that
archive would reach the 2 GiB GitHub Release limit, it compresses only the outer
ZIP entry for `base.apk`. The worker verifies the extracted signed APKs as usual
and rejects a bundle that still exceeds the size limit.

## Release completion

Workshop and the game repositories use the same checksum-pinned template parser.
To upgrade it, run the template's `tools/pin-workshop.py` against `scripts/catalog`
with `--host --notify`. The service and worker read the same revision. The individual game
repositories retain their project policies and private distribution choices.

The publication worker checks its request before and after uploading the draft. For a
prepared edition it reads the ticket and index at a single Git revision, creates a
single-parent commit and advances the branch only by fast-forward. A conflicting write
causes a fresh read. A superseded ticket cannot advance the index even if the file
contents of the previous index stayed identical.

A queued job is provisional. The release client follows the server-issued status path
for that edition and request key, with a 30-minute deadline. It succeeds only for a
verified permanent release URL, digest and size. Failure leaves the last verified
file available. For a failed preparation, the **Check prepared Workshop editions**
workflow can retry without republishing the game module.
