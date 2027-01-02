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
    "microg-sign-in-v2"
  ]
}
```

The descriptor is data. It cannot supply scripts, commands, repository locations, download URLs or signing identities. Workshop rejects unknown fields, duplicate keys, unsupported integrations and incompatible library names. The module package and target must agree with their registered edition. Each required library must be present for ARM64. A failed candidate leaves the previous verified download available.

## Local packaging

For registered schema 1 games, local and hosted builds run the same
[`build_apks.py`](../scripts/catalog/build_apks.py), catalog policy, locked host
producer and final bundle verifier. The two entry points supply different inputs.

| Responsibility | Local preview | Hosted release |
| --- | --- | --- |
| Select a game | `--variant` | Catalog request |
| Supply the signed module | `--module` | Verified release asset |
| Supply game files | Original APKs on disk | Publisher cache or store |
| Supply producer tools | Verified local files | Downloads verified against the same lock |
| Deliver the result | Local file and optional receipt | Verified permanent download |

Set `ANDROID_HOME` to an SDK with Build Tools 37.0.0. Use Python 3.11+, JDK 21 and the
shared signing profile. The CLI reads the checked-in patcher. It accepts the producer
from `WORKSHOP_TOOLS_DIR`, the complete local cache at
`~/.cache/lsposed-workshop/<locked commit>`, or the sibling
`lsposed-universal-template/tools` directory, in that order. Each file must match
[`workshop.lock.json`](../scripts/catalog/workshop.lock.json). A checksum failure stops the build.

```sh
python3 scripts/catalog/package_local.py \
  --variant summonerswar-arm64-release \
  --module /absolute/path/to/app-release.apk \
  --output /absolute/path/to/preview.apks \
  --receipt /absolute/path/to/preview.json \
  /absolute/original/*.apk
```

Use new output paths and one complete publisher APK set. Input filenames can vary.
For editions requiring a companion, pass the matching local APK with
`--google-companion`. For editions without embedded provenance, provide the full
source commit with `--module-sha`. A commit supplied for a provenance-enabled edition
must match the signed module. No source repository, Play login or GitHub token is needed.

Compare the receipt's recipe, signed manifest, original base and module digests, then
the signed APK hashes by Android split ID. A different density split, ZIP timestamps
or the local source label can change the archive digest. The receipt's `bundle_sha256`
identifies the final output and `producer_bundle_sha256` identifies the intermediate ZIP.

## Publishing

1. Run the module repository's build on main. Sign the successful native CI output with the distribution identity.
2. Publish the signed APK as a stable GitHub Release. The module's release workflow requests `POST /api/catalog/prepare` with its variant and commit. The service independently resolves the published module, original game and trusted recipe.
3. Workshop validates the complete package set and attaches it to a content-addressed release. The verified receipt advances only after publication succeeds. Download requests use `POST /api/catalog/build` for compatibility with the existing site. The server rechecks the current prebuilt, store and release asset before returning a file or starting a new job.

Use the **Check prepared Workshop editions** workflow to reconcile missed events. It also checks every six hours and on packaging configuration updates. If the store version cannot be resolved, the worker keeps the previous verified release. The next check retries.

## Cache boundaries

The source cache uses the Android package, region, architecture, public listing, GPlayDL version name and code, and Play client revision. The scheduled check reads Play metadata once per regional package. Each worker asks GPlayDL for the current device release before it can reuse cached files or fetch an APK set. Only validated APKs, a reduced manifest and source type enter the cache. Restored APKs go through the same publisher, split and version checks.

Regional debug and release editions reuse the same verified publisher files. The bundle key additionally includes the variant, the module commit and signed APK digest, schema and engine revision, LSPatch digest, signer identities, approved adapter commit, and companion package and compatibility revision. Changing the descriptor changes the module digest. Updating the website UI or downloading again reuses the bundle when its inputs still match. The build still verifies the companion file by digest and records which file it used.

## Adding a game

Start with the template's standalone LSPosed build and LSPatch command for development.
Once registered, run the local preview above with the new edition ID. A module-side
shortcut should forward the edition and inputs to that command. Keep host adjustments
in the catalog and shared producer. Module release notifications only need the edition
and commit. The template's own `tools/prepare_workshop.py` already speaks that API.

| Change | Where to edit |
| --- | --- |
| Module behavior or UI | Game repository. Rebuild and release its signed APK. |
| Add an edition using an existing profile | Workshop catalog and trusted inputs, plus the module's first release notification |
| New host operation | Add a tested opt-in operation to the shared template, then update the Workshop lock and affected recipe. |
| Different store or device handling | Workshop input selection. Preserve any dedicated workflows until their output is validated. |

Register the edition and trusted identities in `catalog.json` and `scripts/catalog/inputs.json`. Give the signed module the matching descriptor and add a release notification for the new variant. Use an existing reviewed engine when the required host and login behavior agree. The current public games require native ARM64 libraries and embedded API 102. It rejects unregistered host requirements. The private releases supply data only. No host code is read from module assets.

| Edition | Required profile | Signed asset |
| --- | --- | --- |
| Grand Summoners JP | `microg-sign-in-v2` | `app-release.apk` |
| Epic Conquest 2 | `microg-credentials-v2` | `app-release.apk` |
| Summoners War | `embedded-v1` with `requires: []` | `app-release.apk` |
| Another Eden Global and Japan | `microg-play-games-v2` | `app-release.apk` or the separate diagnostic `app-debug.apk` |

For several supported regions, `target` is an ordered list of unique packages matching the module scope. Each edition must belong to that list. A module with clean-build provenance must also match the selected release commit and Android version. Both types of Another Eden APK declare the same target list.

The producer is pinned to a reviewed [universal template](https://github.com/Jordan231111/lsposed-universal-template) revision and per-file hashes in `scripts/catalog/workshop.lock.json`. The profile fixes the loader settings, visibility query, permissions and companion metadata. The shared worker validates original files, checks the producer receipt against the actual signed base and module, and verifies the finished split set. Register new profiles only with integration tests. A change in compatibility requires a revision bump.

Repository workflows that publish a release with the built-in GitHub token call the preparation endpoint directly after publishing. The legacy Another Eden build endpoint accepts the same regional and debug selectors and rechecks both inputs. It returns the current download when ready and asks the client to retry during preparation.

## Optional integrations

The template defaults to `requires: []`. Register that profile as `embedded-v1` to package
without a companion. Its recipe excludes companion inputs. For a project with no required
host library use `native.host: null`. A Java-only build also has `native.module: null` and
must contain no native libraries. Set `requireNativeLibraries` to true for a catalog
entry that always requires both libraries. The current MicroG games enforce this check.
A new profile or an undeclared combination fails before publication.

Use `requiredSplits` for additional mandatory split IDs shared across the edition's
device configurations. Adding or removing a required ID invalidates both the
publisher cache and the finished bundle for that game. Order and repeated IDs
have no effect. Summoners War requires `asset_base` in addition to the base
and ARM64 APKs. Density and language are selected by the supplied device configuration.

Summoners War ARM64 selects a private service process in the outer
manifest. The service runs separately under the app UID with `exported=false` and
`isolatedProcess=false`. Only this catalog entry opts in. The worker rejects a
different package or ABI, an unexpected service declaration or a receipt that does
not match the signed manifest and the verified base APK's version code. The catalog
specifies the service settings. Each build takes its version from the publisher's
APK set and records it in the bundle, so a store update needs no catalog edit.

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
