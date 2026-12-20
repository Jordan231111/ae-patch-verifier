const listings = new Map();

const ATTEMPTS = [{ delay: 0, timeout: 1800 }, { delay: 150, timeout: 4000 }];

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function requestListing(packageName, country, language, timeout) {
  const query = new URLSearchParams({ id: packageName, gl: country, hl: language });
  // Use compressed, pooled requests. The deadline also covers the response body.
  const response = await fetch(`https://play.google.com/store/apps/details?${query}`, {
    headers: { "user-agent": "Mozilla/5.0 LSPatch Workshop", accept: "text/html", "accept-encoding": "gzip" },
    signal: AbortSignal.timeout(timeout),
    redirect: "error"
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw Object.assign(new Error(`Google Play listing returned HTTP ${response.status}`), { statusCode: response.status });
  }
  return response.text();
}

function listingVersion(html) {
  // Only parse the app record. The related-app callbacks can be much larger.
  for (const [script] of html.matchAll(/>AF_initDataCallback[\s\S]*?<\/script/g)) {
    if (!script.includes("key: 'ds:5'")) continue;
    const match = /data:([\s\S]*?), sideChannel: {}}\);<\//.exec(script);
    if (!match) continue;
    const root = JSON.parse(match[1])?.[1]?.[2];
    const fallback = Array.isArray(root) ? root[root.length - 1]?.["141"] : null;
    const versionName = root?.[140]?.[0]?.[0]?.[0] || fallback?.[0]?.[0]?.[0] || "";
    const updatedSeconds = root?.[145]?.[0]?.[1]?.[0] || fallback?.[5]?.[0]?.[1]?.[0];
    return {
      versionName: typeof versionName === "string" ? versionName.trim() : "",
      updatedAt: Number.isSafeInteger(updatedSeconds) ? updatedSeconds * 1000 : null
    };
  }
  throw new Error("Google Play listing data was not found");
}

async function resolveLatestPlayListing(packageName, options = {}) {
  if (!/^[A-Za-z0-9._-]+$/.test(packageName || "")) {
    throw new Error("Invalid Google Play package name");
  }

  const country = /^[A-Za-z]{2}$/.test(options.country || "")
    ? options.country.toLowerCase()
    : "us";
  const language = /^[A-Za-z]{2}$/.test(options.language || "")
    ? options.language.toLowerCase()
    : "en";

  // Browsing and a simultaneous click share only an unfinished request.
  const key = [packageName, country, language].join("/");
  if (!listings.has(key)) {
    listings.set(key, loadListing(packageName, country, language).finally(() => listings.delete(key)));
  }
  return listings.get(key);
}

async function loadListing(packageName, country, language) {
  let lastError;
  for (const { delay, timeout } of ATTEMPTS) {
    if (delay) await sleep(delay);
    try {
      const listing = listingVersion(await requestListing(packageName, country, language, timeout));
      const versionName = listing.versionName;
      if (!versionName || /^varies with device$/i.test(versionName)) {
        throw new Error("Google Play did not expose a concrete version name");
      }
      return {
        packageName,
        versionCode: null,
        versionName,
        source: "google-play",
        updatedAt: listing.updatedAt
      };
    } catch (error) {
      lastError = error;
      if (!error.code && !error.cause?.code && !(error.statusCode >= 500)) break;
    }
  }

  throw new Error(
    `Could not resolve the latest Google Play version: ${lastError.message}`
  );
}

// The public listing can be missing during rollouts. Only the build worker has
// the regional Play accounts, so let it resolve delivery before consulting a mirror.
async function resolveBuildVersion(packageName, options) {
  try {
    return await resolveLatestPlayListing(packageName, options);
  } catch {
    return { packageName, versionName: "unknown", versionCode: null, source: "google-play" };
  }
}

module.exports = { resolveLatestPlayListing, resolveBuildVersion };
