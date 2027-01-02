# LSPatch Workshop

[App library](https://verify-ae-modmenu.vercel.app/) delivers signed ARM64 APK sets from one page. The library includes all supported games and Another Eden editions. The old workshop and APK verifier addresses redirect here.

## Website

Run `npm run check` for the API contracts and test suites. Run `npm run build` to render `dist/index.html`. Vercel deploys that directory and the API functions. The page inlines its styles, script and public list of editions. The initial list contains no file URLs, release receipts or signing material.

## Build a local LSPatch bundle

Run `python3 scripts/catalog/package_local.py --help` to see which editions support
local packaging with the hosted builder. Supply the precompiled module, original APKs
and any required companion. [Local packaging and adding a game](docs/packaging.md#local-packaging)
describes the offline setup, verification and release workflow.

## Delivery

The library shows the verified file version alongside any different store listing. Each Download checks the store, the newest complete prebuilt on the configured branch, and the permanent file. A changed input or missing asset starts a new build. Concurrent requests share the job. Releases must publish the required APK with a SHA-256 digest under `module-<full commit SHA>`. Drafts and prereleases are excluded.

The scheduled workflow checks each regional ARM64 package with GPlayDL, including version codes that change without a new version name. The public Play listing signals changes between checks. During packaging, GPlayDL selects the current release available to the device. A cached source must match that release and pass the publisher and split checks again. Release notifications and scheduled checks wait for permanent publication.

For Google sign-in in Another Eden, Epic Conquest 2 and Grand Summoners JP, install the [Morphe MicroG companion](https://github.com/Jordan231111/MicroG-RE/releases/tag/8.0.5) and download the updated game bundle. The install guide and supported app entries use the ARM64 APK pinned in `scripts/catalog/inputs.json`. Releases 8.0.3 and later use `app.morphe.android.gms` and the existing Workshop signing certificate. Opening it imports accounts and settings from the previous `app.revanced.android.gms` installation. Keep the old companion until every app using it has been updated. The v2 host profiles require the new package, and the website only serves MicroG bundles matching its current recipe. On Android 14 and newer, Google ID credential flows also need the new provider enabled in system credential settings. Morphe MicroG’s Self-Check links to that setup.

- Grand Summoners JP uses the Japanese Play release of `jp.goodsmile.grandsummoners_android` and the signed native `app-release.apk` from Grand Summoners Tools. It uses the standard sign-in profile.
- Another Eden uses GPlayDL with the US account for Global and the Japanese account for Japan. Release and debug editions are separate signed assets. Each serves both regions and uses the Games and Identity profile.
- Epic Conquest 2 uses the credential provider profile with normal platform signatures. It and Rust Axion use `app-release.apk`. Older Rust Axion releases also support `module.apk` under `workshop-input-<digest prefix>` when the release targets a full branch commit and the digest matches.
- Wizardry Variants Daphne uses the signed Japanese Play ARM64 release and the newest completed `app-lsposed-release.apk`. The bundle stores the verified APKs directly to shorten packaging.
- AllRelic uses the Japanese Play account. OnceWorld and the other US catalog games use the US account. Builds can try the other configured Play account on availability errors. If Play cannot supply a verified APK set, publication stops.
- ReLevel uses its separate 15-minute background preparation flow.

All hosts use **LSPatch 1.2 build 487**, checked against its published SHA-256. EC2 uses signature level **0**, with scoped startup and Google identity support. Other supported catalog hosts use level **2**. Do not substitute another loader or apply EC2's setting globally.

The workflow verifies the complete publisher split set, selected module, signing identity and finished APK set. AllRelic and Grand Summoners share the Android packager. Independent splits can be signed while the base is prepared. Another Eden and OnceWorld also overlap split signing with the base build. The catalog workflows support a `verify_only` dispatch to test the complete build without replacing a production release. Source Stamp certificates are distributor attestations, not APK signers. Google identity metadata derives from the verified original and selected MicroG-RE companion. Grand Summoners, Another Eden and Epic Conquest 2 share the same versioned host producer. The module supplies a declarative contract and the catalog pins the producer independently. Unsupported contracts fail before publication.

After verification, a raw Actions artifact can start delivery while the job archives the same bytes as a permanent GitHub Release. The transfer receipt and permanent release publish concurrently so that retries on the temporary receipt do not delay the permanent file. The server checks the artifact's run, name, size, expiry and digest before using a signed storage URL. The server redirects downloads without buffering or recompressing them. If temporary delivery is unavailable, polling continues to the permanent release.

The `workshop-ready` branch contains current receipts, request claims and a public list of observed Play version names and codes in `play.json`. `/api/catalog` merges valid receipts with supported edition metadata. Delivery confirms that the published asset still matches its receipt and can rebuild a missing file. Retired signing identities cannot be served as current downloads. `catalog.json` contains only edition metadata and trusted signer identities. If both receipt sources are unavailable, the catalog omits file details.

The on-demand cold-build target is **30 seconds from click to first bundle bytes**, with a 45-second ceiling. Queue time, source transfer, packaging, upload and first-byte latency must be measured separately. ReLevel is prepared on its own schedule.

## Shared signing

Owned modules, MicroG-RE and every delivered host split use one identity:

- PKCS12; RSA 4096; SHA256withRSA; alias `jordan-modules`.
- Valid November 25, 2026 through November 25, 2036.
- Local profile: `/Users/jordan/.android/signing/jordan-modules.json`.
- Local keystore: `/Users/jordan/.android/signing/jordan-modules.p12`.
- Password file: `/Users/jordan/.android/signing/jordan-modules.password`.

The directory and files are private. Keep signing material out of repositories, build outputs, command lines, browser code and logs. Local commands load the profile with `python3 scripts/shared_signing.py COMMAND [ARGUMENT ...]`.

CI stages the key under `$RUNNER_TEMP`, verifies its certificate, and removes it on completion. Configure secrets `TEMPLATE_KS_BASE64`, `TEMPLATE_KS_PASS`, `TEMPLATE_KEY_ALIAS`, `TEMPLATE_KEY_PASS`, and public variable `TEMPLATE_CERT_SHA256`. The expected certificate is in `scripts/catalog/inputs.json`. Install every base/split together; signing does not replace Android's package and version rules.

## Service configuration

GitHub Actions also uses:

- `AE_MODULE_REPO`, `AE_MODULE_REPO_TOKEN`, `ONCEWORLD_MODULE_REPO` for completed module releases.
- `GPLAYDL_API_KEY` and `GPLAYDL_GLOBAL_EMAIL` for US Play delivery, plus `GPLAYDL_JP_EMAIL` for Japanese Play delivery.
- `RELEVEL_CI_TRANSFER_KEY` for encrypted private inputs between public CI jobs.
- Source-certificate variables `ONCEWORLD_SOURCE_CERT_SHA256`, `ALLRELIC_SOURCE_CERT_SHA256`, and `RELEVEL_SOURCE_CERT_SHA256S`.

Vercel needs the repository/workflow/API-token settings read by `api/_shared/github.js`. It never receives APK signing material or Play credentials. `api/workshop.js` routes catalog, OnceWorld and AllRelic handlers through the existing eight deployment functions.

Play delivery checks the lock file and the digest of each public wheel in `.github/play-client`, then imports the verified wheels directly. The shared catalog runner checks the signing certificate while the store and prebuilt files download. Only the packaging process receives the verified signing configuration. The checked-out patcher and archive tools avoid repeated dependency resolution. Private producer tools are pinned by source commit and file hash, downloaded without signing credentials, then invoked with only the signing environment.

## ReLevel

The Cloudflare Durable Object in `workers/relevel-timer` requests a check every 15 minutes. The public workflow resolves the current Play version and completed module, then prepares a changed input once. Its cache identity includes the signing certificate, module commit and APK digest. Each download rechecks the latest completed module and waits for validation if the commit or digest changed. Module-only changes can reuse verified recovered game inputs.

A changed game requires two repeatable pre-init native captures in disposable ARM64 Android. Unknown callbacks, unsupported layouts, nonrepeatable native data, failed hooks or failed signatures cannot publish. The resulting production bundle is checked in a fresh runtime before its ready index advances. Web requests never build or force a retry.

Capture and validation use Frida 17.26.3 with frida-tools 14.13.1. The server, checksum manifest and source license are retained in the immutable `build-tools-frida-17.26.3` dependency release.

Failures have a bounded three-attempt budget. The timer uses one alarm, bounded network timeouts and backoff. A stale observation or changed input cannot relabel an old file as current. Only the current bundle and recovered inputs required to rebuild it are retained. Temporary capture artifacts are removed when the run completes.

ZIP entry alignment and ELF LOAD/RELRO compatibility are independent. Current MicroG-RE has two native dependencies that require 4 KB compatibility mode on a 16 KB system; ZIP alignment does not establish full 16 KB runtime support.
