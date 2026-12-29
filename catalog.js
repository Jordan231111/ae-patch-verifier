(() => {
  "use strict";

  if (typeof document === "undefined" && typeof module !== "undefined") {
    module.exports = { workshopRelease, liveInterval };
    return;
  }

  const byId = id => document.getElementById(id);
  const list = byId("app-list");
  const count = byId("catalog-count");
  const message = byId("catalog-message");
  const search = byId("app-search");
  const sort = byId("app-sort");
  const clear = byId("clear-search");
  const guide = byId("install-guide");
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
  const tiles = {
    allrelic: ["AR", 1], anothereden: ["AE", 2], epicconquest: ["EC", 3],
    grandsummoners: ["GS", 7], onceworld: ["OW", 4], relevel: ["RL", 5], rustaxion: ["RA", 6], daphne: ["WD", 0]
  };
  const pendingStates = new Set(["preparing", "queued", "pending", "running", "in_progress", "building"]);
  // Match the server's ticket lifetime, including time queued before a runner starts.
  const maxBuildWait = 30 * 60 * 1000;
  const receipts = new Map();
  let receiptRequest;
  let receiptsExpireAt = 0;
  let receiptsChecked = false;
  let entries = [];
  let loaded = false;

  function element(tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value != null) node.textContent = value;
    return node;
  }

  function icon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const use = document.createElementNS(svg.namespaceURI, "use");
    svg.setAttribute("class", "icon" + (name === "chevron" ? " chevron" : ""));
    svg.setAttribute("aria-hidden", "true");
    use.setAttribute("href", "#icon-" + name);
    svg.append(use);
    return svg;
  }

  // Hosted files come from a workshop route or a GitHub release download.
  function linkUrl(value, localOnly = false) {
    if (typeof value !== "string" || !value.trim()) return null;
    try {
      const url = new URL(value, location.href);
      if (url.username || url.password || !["http:", "https:"].includes(url.protocol)) return null;
      if (url.origin === location.origin) return url.href;
      if (!localOnly && url.origin === "https://github.com" &&
          /^\/[^/]+\/[^/]+\/releases\/download\/.+\/.+$/.test(url.pathname)) return url.href;
    } catch {
      // An incomplete record must not become a clickable download.
    }
    return null;
  }

  async function json(url, timeout, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(url, {
        ...options, headers: { accept: "application/json", ...options.headers }, signal: controller.signal
      });
      if (!response.ok) {
        const error = new Error("Release metadata is unavailable");
        error.status = response.status;
        error.reply = await response.json().catch(() => null);
        throw error;
      }
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function validatedApps(data) {
    const apps = data?.apps;
    if (!Array.isArray(apps)) throw new Error("Invalid catalog");
    const ids = new Set();
    const requestIds = new Set();
    for (const app of apps) {
      if (!app || typeof app.name !== "string" || !app.name.trim() ||
          typeof app.id !== "string" || !/^[a-z0-9-]+$/.test(app.id) || ids.has(app.id) ||
          !Array.isArray(app.variants) || !app.variants.length ||
          app.variants.some(v => !v || typeof v.id !== "string" || !v.id)) throw new Error("Invalid app record");
      ids.add(app.id);
      if (!app.statusUrl) for (const variant of app.variants) {
        if (requestIds.has(variant.id)) throw new Error("Duplicate edition");
        requestIds.add(variant.id);
      }
    }
    return apps;
  }

  function versionLabel(value) {
    if (value == null || String(value).trim() === "") return "Version unavailable";
    return "v" + String(value).trim().replace(/^v(?=\d)/i, "");
  }

  function fileSize(value) {
    const size = Number(value);
    if (!Number.isFinite(size) || size <= 0) return "";
    if (size >= 1e9) return (size / 1e9).toLocaleString(undefined, { maximumFractionDigits: 2 }) + " GB";
    if (size >= 1e6) return (size / 1e6).toLocaleString(undefined, { maximumFractionDigits: 1 }) + " MB";
    return Math.ceil(size / 1e3).toLocaleString() + " kB";
  }

  function normalized(value) {
    return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  }

  function architecture(value) {
    return value === "arm64-v8a" ? "ARM64" : value;
  }

  function notice(label, buttonText, callback) {
    message.replaceChildren(element("p", "", label));
    if (callback) {
      const button = element("button", "text-button", buttonText);
      button.type = "button";
      button.addEventListener("click", callback);
      message.append(button);
    }
    message.hidden = false;
  }

  function resetSearch() {
    search.value = "";
    search.focus();
    filterList(true);
  }

  function filterList(showFirst = false) {
    const query = normalized(search.value.trim());
    clear.hidden = !search.value;
    byId("search-key").hidden = !clear.hidden;
    if (!loaded) return;

    let visible = 0;
    for (const entry of entries) {
      entry.row.hidden = !entry.searchName.includes(query);
      if (!entry.row.hidden) visible++;
    }
    const noun = entries.length === 1 ? "app" : "apps";
    count.textContent = query ? visible + " of " + entries.length + " " + noun : entries.length + " " + noun;
    byId("catalog-head").hidden = !visible;
    message.hidden = !!visible;
    if (!visible && query) notice("No matching apps", "Clear search", resetSearch);
    if (!entries.length && !query) notice("No releases are available yet.");
    if (showFirst && count.getBoundingClientRect().bottom < 0) count.scrollIntoView({ block: "start" });
  }

  function preparedAt(entry) {
    if (entry.live) return Date.parse(entry.live.data?.preparedAt) || 0;
    return Math.max(0, ...entry.app.variants.map(v => Date.parse((receipts.get(v.id) || v).updatedAt) || 0));
  }

  function sortList() {
    const result = entries.slice().sort((a, b) => {
      if (sort.value === "recent") {
        const byDate = preparedAt(b) - preparedAt(a);
        if (byDate) return byDate;
      }
      const order = collator.compare(a.app.name, b.app.name);
      return sort.value === "za" ? -order : order;
    });
    list.append(...result.map(item => item.row));
  }

  function action(tag, label, glyph, style) {
    const node = element(tag, "action " + style);
    if (tag === "button") node.type = "button";
    node.append(icon(glyph), element("span", "action-label", label));
    return node;
  }

  function addDetail(parent, label, value) {
    if (!value) return;
    const item = element("div", "detail-item");
    item.append(element("span", "detail-label", label), element("span", "", value));
    parent.append(item);
  }

  function fileUrl(value) {
    const href = linkUrl(value);
    if (!href) return null;
    const url = new URL(href);
    if (url.origin === location.origin) {
      return /\.apks$/i.test(url.pathname) || /^\/api\/[a-z0-9-]+\/download\/?$/.test(url.pathname) ? href : null;
    }
    return /^\/Jordan231111\/ae-patch-verifier\/releases\/download\/[^/]+\/[^/]+\.apks$/i.test(url.pathname) ? href : null;
  }

  function initialDownloadUrl(value, fallback) {
    try {
      const url = new URL(value);
      if (url.protocol === "https:" && !url.username && !url.password && !url.port
          && /^productionresultss[a-z0-9]+\.blob\.core\.windows\.net$/.test(url.hostname)
          && url.searchParams.has("sig")) return url.href;
    } catch { /* A stable same-origin link can negotiate a new redirect. */ }
    return fallback;
  }

  function statusUrl(value, variantId) {
    const href = linkUrl(value, true);
    if (!href) return null;
    const url = new URL(href);
    const variant = url.searchParams.get("variant");
    return url.pathname === "/api/catalog/status" && !url.hash && (!variant || variant === variantId) ? href : null;
  }

  function observedVersion(reply) {
    const value = reply?.version ?? reply?.versionName ?? reply?.latest?.version ?? reply?.latest?.versionName;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    return typeof value === "string" && value.trim() ? value.trim() : null;
  }

  function jobActive(job) {
    return job?.phase === "checking" || job?.phase === "preparing";
  }

  function buildNotice(job) {
    if (job.phase === "checking") return "Checking the current app version…";
    if (job.phase === "failed") return job.message;
    const version = job.version ? " " + versionLabel(job.version) : "";
    if (job.phase === "ready") return "Bundle" + version + " is ready.";
    return "Preparing" + version + " for download…";
  }

  function renderBuildAction(entry, job, accessibleName) {
    const { fields } = entry;
    const busy = jobActive(job);
    const retry = job?.phase === "failed";
    const button = fields.buildButton;
    const missing = entry.app.preparedOnly && receiptsChecked && !receipts.get(entry.variant.id)?.downloadUrl;
    const label = busy ? (job.phase === "checking" ? "Checking…" : "Preparing…") : (retry || missing ? "Retry" : "Download");
    button.className = "action " + (busy || retry || missing ? "secondary" : "download");
    button.setAttribute("aria-label", busy ? label + " " + entry.app.name :
      (retry || missing ? "Retry download for " + entry.app.name : accessibleName));
    button.setAttribute("aria-disabled", String(busy));
    button.querySelector(".action-label").textContent = label;
    button.querySelector("use").setAttribute("href", "#icon-" + (busy || retry || missing ? "retry" : "download"));
    if (fields.actions.firstChild !== button) fields.actions.replaceChildren(button);
    fields.feedback.hidden = !job;
    if (!job) {
      fields.note.textContent = "";
      fields.file.removeAttribute("href");
      return;
    }
    const note = buildNotice(job);
    if (fields.note.textContent !== note) fields.note.textContent = note;
    fields.feedback.dataset.phase = job.phase;
    fields.progress.hidden = !busy;
    fields.file.hidden = job.phase !== "ready";
    if (!fields.file.hidden) {
      fields.file.href = job.downloadUrl;
      fields.file.setAttribute("aria-label", "Open verified file for " + entry.app.name + " " + versionLabel(job.version) +
        (entry.app.variants.length > 1 ? ", " + (entry.variant.label || entry.variant.id) : ""));
    } else {
      fields.file.removeAttribute("href");
    }
  }

  function workshopRelease(variant, store, job, preparedOnly = false, checked = false) {
    if (preparedOnly) {
      // Only a verified file can supply the version next to Download.
      const bundle = variant.downloadUrl && variant.version ? variant : null;
      const listing = store?.data;
      const codeChanged = bundle && listing?.versionCode != null &&
        String(listing.versionCode) !== String(bundle.versionCode);
      const sameName = bundle && listing?.versionName === bundle.version;
      let storeNote = "";
      if (listing?.versionName && (!sameName || codeChanged)) {
        storeNote = sameName ? "Store build " + listing.versionCode + " · file build " + bundle.versionCode
          : "Store " + versionLabel(listing.versionName) + (bundle ? " · Download " + versionLabel(bundle.version) : "");
      }
      return { bundle, storeNote, label: bundle ? versionLabel(bundle.version) :
        checked ? "File unavailable" : "Checking…" };
    }
    const preparing = job?.phase === "preparing" && job.version;
    const listing = preparing ? { versionName: job.version, versionCode: job.versionCode ??
      (store?.data?.versionName === job.version ? store.data.versionCode : null) } : store?.data;
    if (!listing) return { label: !store || store.loading ? "Checking…" : versionLabel(null), bundle: null };
    const { versionName, versionCode } = listing;
    const matches = !preparing && variant.downloadUrl && variant.version === versionName &&
      (versionCode == null || String(variant.versionCode) === String(versionCode));
    return { label: versionLabel(versionName), bundle: matches ? variant : null };
  }

  function updateRelease(entry) {
    const { app, variant, live, fields } = entry;
    const data = live?.data;
    const job = entry.jobs.get(variant.id);
    const release = live ? null : workshopRelease(receipts.get(variant.id) || variant,
      entry.stores.get(variant.packageName), job, app.preparedOnly, receiptsChecked);
    const currentVersion = live ? (live.loading && !data?.versionName ? "Checking…" : versionLabel(data?.versionName)) : release.label;
    const url = data?.status === "ready" && liveDownloadUrl(data.downloadUrl);
    const edition = variant.label || variant.id;
    if (fields.edition) fields.edition.textContent = edition;
    fields.version.textContent = currentVersion;
    fields.mobile.textContent = currentVersion;
    if (fields.storeNote) {
      fields.storeNote.textContent = release.storeNote;
      fields.storeNote.hidden = !release.storeNote;
    }
    if (!entry.details.hidden) {
      const bundle = live ? (url ? data : null) : release.bundle;
      fields.detailsInfo.replaceChildren();
      addDetail(fields.detailsInfo, "Format", ".apks");
      addDetail(fields.detailsInfo, "Architecture", architecture(data?.architecture || variant.architecture));
      addDetail(fields.detailsInfo, "Bundle size", fileSize(bundle?.sizeBytes));
      addDetail(fields.detailsInfo, "Module version", bundle?.moduleVersion);
      const updated = Date.parse(bundle?.preparedAt || bundle?.updatedAt);
      if (Number.isFinite(updated)) addDetail(fields.detailsInfo, "Bundle prepared", dateFormat.format(updated));
    }

    const accessibleName = "Download " + app.name + ", " + currentVersion + (app.variants.length > 1 ? ", " + edition : "");
    if (!live) {
      renderBuildAction(entry, job, accessibleName);
      return;
    }
    const statusLabels = {
      checking: "Checking for updates", preparing: "Preparing release",
      requires_review: "Release under review", retry_pending: "Verification pending"
    };
    fields.availability.textContent = live.loading || url ? "" : statusLabels[data?.status] || "Download unavailable";
    fields.availability.hidden = !fields.availability.textContent;
    let control;
    if (url && fields.actions.firstElementChild?.href === url && !live.downloading) return;
    if (live.downloading) {
      control = element("span", "status-text", "Starting…");
    } else if (url) {
      control = action("a", "Download", "download", "download");
      control.href = url;
      control.addEventListener("click", event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        void downloadLive(entry, url);
      });
      control.setAttribute("aria-label", accessibleName);
    } else if (live?.loading) {
      control = element("span", "status-text", "Checking…");
    } else {
      control = action("button", "Check again", "retry", "secondary");
      control.setAttribute("aria-label", "Check " + app.name + " availability again");
      control.addEventListener("click", () => checkLive(entry, true));
    }
    fields.actions.replaceChildren(control);
  }

  function recordReady(variant, reply, job) {
    const version = observedVersion(reply);
    const downloadUrl = fileUrl(reply.downloadUrl);
    if (!version || !Number.isSafeInteger(reply.sizeBytes) || reply.sizeBytes < 1 || !downloadUrl) {
      throw new Error("Incomplete file record");
    }
    receipts.set(variant.id, { ...reply, version, downloadUrl });
    Object.assign(job, { phase: "ready", version, downloadUrl });
  }

  function failureMessage(error) {
    if (error.status === 409 || error.reply?.status === "changed") return "The release changed. Retry to check the new version.";
    if (error.status === 429) return "The builder is busy. Retry shortly.";
    if (error.name === "AbortError" || error.name === "TimeoutError") return "The request timed out. Retry to check the release.";
    return "The bundle could not be prepared. Retry to check the release.";
  }

  async function prepareDownload(entry) {
    const { variant, jobs } = entry;
    if (jobActive(jobs.get(variant.id))) return;
    const job = { phase: "checking", autoDownload: true };
    jobs.set(variant.id, job);
    const render = () => { if (entry.variant === variant) updateRelease(entry); };
    render();
    try {
      const startedAt = Date.now();
      const deadline = startedAt + maxBuildWait;
      let reply = await json("/api/catalog/build", 55000, {
        method: "POST", cache: "no-store", redirect: "error",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ variant: variant.id })
      });
      let pollUrl;
      let transientFailures = 0;
      while (true) {
        const echoed = reply?.variantId ?? reply?.variant;
        if (!reply || (typeof echoed === "string" && echoed !== variant.id)) throw new Error("Unexpected edition");
        const version = observedVersion(reply);
        if ((job.version && version && version !== job.version) ||
            (job.versionCode != null && reply.versionCode != null && String(job.versionCode) !== String(reply.versionCode))) {
          throw Object.assign(new Error("Version changed during preparation"), { status: 409 });
        }
        if (version) job.version = version;
        if (reply.versionCode != null) job.versionCode = reply.versionCode;
        if (reply.status === "ready") {
          recordReady(variant, reply, job);
          if (!entry.app.preparedOnly) entry.stores.set(variant.packageName, { data: { versionName: version, versionCode: reply.versionCode },
            expires: Date.now() + 60000 });
          render();
          if (sort.value === "recent") sortList();
          if (entry.variant === variant && job.autoDownload) {
            try {
              window.location.assign(initialDownloadUrl(reply.transferUrl, job.downloadUrl));
            } catch {
              // The visible file link can complete the handoff on a new user gesture.
            }
          }
          return;
        }
        if (!pendingStates.has(reply.status)) throw Object.assign(new Error("Build ended"), { reply });
        if (!pollUrl) pollUrl = statusUrl(reply.statusUrl, variant.id);
        if (!pollUrl) throw new Error("No status for this request");
        job.phase = "preparing";
        render();
        const elapsed = Date.now() - startedAt;
        const interval = elapsed < 12000 ? 4000 : elapsed < 60000 ? 1250 :
          elapsed < 120000 ? 2500 : elapsed < 300000 ? 5000 : 15000;
        const delay = Math.min(interval + transientFailures * 1500, deadline - Date.now());
        if (delay <= 0) throw new DOMException("Build timed out", "TimeoutError");
        await new Promise(resolve => setTimeout(resolve, delay));
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new DOMException("Build timed out", "TimeoutError");
        try {
          reply = await json(pollUrl, Math.min(12000, remaining), { cache: "no-store", redirect: "error" });
          transientFailures = 0;
        } catch (error) {
          const transient = !error.status || [408, 429, 502, 503, 504].includes(error.status);
          if (!transient || error.reply?.status === "failed" || ++transientFailures > 2) throw error;
        }
      }
    } catch (error) {
      const version = observedVersion(error.reply);
      if (version) job.version = version;
      const code = error.reply?.versionCode ?? error.reply?.latest?.versionCode;
      if (code != null) job.versionCode = code;
      job.phase = "failed";
      job.message = failureMessage(error);
      render();
    }
  }

  function liveDownloadUrl(value) {
    const href = linkUrl(value, true);
    if (!href) return null;
    const url = new URL(href);
    return url.pathname === "/api/relevel/download" && /^[a-f0-9]{64}$/.test(url.searchParams.get("id")) ? href : null;
  }

  async function downloadLive(entry, href) {
    const { live } = entry;
    if (live.downloading) return;
    live.downloading = true;
    updateRelease(entry);
    try {
      const url = new URL(href);
      url.searchParams.set("format", "json");
      const result = await json(url, 15000, { cache: "no-store", redirect: "error" });
      const target = new URL(result.url);
      if (target.origin !== "https://release-assets.githubusercontent.com" || target.username || target.password) {
        throw new Error("Unexpected release host");
      }
      window.location.assign(target.href);
    } catch (error) {
      live.data = null;
      if (error.status === 409) {
        live.downloading = false;
        return checkLive(entry, true);
      }
    } finally {
      live.downloading = false;
      updateRelease(entry);
    }
  }

  function liveInterval(data) {
    return data?.status === "ready" ? 60000 : 15000;
  }

  async function checkLive(entry, restoreFocus = false) {
    const { live } = entry;
    if (live.loading || live.downloading) return;
    clearTimeout(live.timer);
    live.loading = true;
    if (!live.data) updateRelease(entry);
    try {
      const url = linkUrl(entry.app.statusUrl, true);
      if (url) live.data = await json(url, 8000, { cache: "no-store" });
    } catch {
      live.data = null;
    } finally {
      live.loading = false;
      updateRelease(entry);
      if (sort.value === "recent") sortList();
      if (restoreFocus && document.activeElement === document.body) {
        entry.fields.actions.querySelector("a, button")?.focus();
      }
      const delay = liveInterval(live.data);
      live.expires = Date.now() + delay;
      live.timer = setTimeout(() => {
        if (!document.hidden) void checkLive(entry);
      }, delay);
    }
  }

  async function checkStore(entry) {
    const { packageName } = entry.variant;
    const previous = entry.stores.get(packageName);
    if (previous?.loading || previous?.expires > Date.now()) return;
    const lookup = { loading: true, data: previous?.data };
    entry.stores.set(packageName, lookup);
    updateRelease(entry);
    try {
      const query = new URLSearchParams({ package: packageName });
      const data = await json("/api/catalog/version?" + query, 12000);
      if (data?.packageName !== packageName || typeof data.versionName !== "string" || !data.versionName.trim()) {
        throw new Error("Invalid store record");
      }
      lookup.data = data;
    } catch {
      lookup.data = null;
    } finally {
      lookup.loading = false;
      lookup.expires = Date.now() + (lookup.data ? 60000 : 10000);
      if (entry.variant.packageName === packageName) updateRelease(entry);
    }
  }

  function loadReceipts() {
    if (receiptRequest || Date.now() < receiptsExpireAt) return;
    const atStart = new Map(receipts);
    receiptRequest = json("/api/catalog", 4000).then(validatedApps).then(apps => {
      for (const app of apps) for (const variant of app.variants) {
        // A download can finish while this older catalog snapshot is in flight.
        const current = receipts.get(variant.id);
        if (atStart.get(variant.id) !== current) continue;
        if (!variant.downloadUrl && entries.some(e => e.app.preparedOnly && e.app.id === app.id)) {
          receipts.delete(variant.id);
        } else if (variant.downloadUrl && (!current || Date.parse(variant.updatedAt) > Date.parse(current.updatedAt))) {
          receipts.set(variant.id, variant);
        }
      }
      receiptsExpireAt = Date.now() + 60000;
    }).catch(() => {
      // Keep an already verified version visible if a catalog refresh fails.
    }).finally(() => {
      receiptsChecked = true;
      receiptRequest = null;
      for (const entry of entries) {
        if (entry.live) continue;
        if (entry.app.preparedOnly) {
          for (const [edition, job] of entry.jobs) {
            if (job.phase === "ready" && receipts.get(edition)?.downloadUrl !== job.downloadUrl) entry.jobs.delete(edition);
          }
        }
        if (entry.app.preparedOnly || !entry.details.hidden) updateRelease(entry);
      }
      if (sort.value === "recent") sortList();
    });
  }

  function createEntry(app) {
    const row = element("li", "app-row");
    const main = element("div", "app-main row-grid");
    const title = element("h2");
    const toggle = element("button", "info-switch");
    const personalTile = Object.hasOwn(tiles, app.id) ? tiles[app.id] : null;
    const words = app.name.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").match(/[\p{L}\p{N}]+/gu) || [];
    const initials = words.map(word => Array.from(word)[0]).join("").toUpperCase();
    const tile = element("span", "tile", personalTile?.[0] || initials.slice(0, 2) || app.name.slice(0, 2));
    tile.dataset.tone = String(personalTile?.[1] ?? (app.id.codePointAt(0) % 6 + 1));
    tile.setAttribute("aria-hidden", "true");
    const identity = element("span", "identity-copy");
    const name = element("span", "app-name", app.name);
    name.append(icon("chevron"));
    const fields = {
      mobile: element("span", "mobile-spec summary-line"),
      version: element("span", "version"),
      actions: element("div", "action-cell"), detailsInfo: element("div", "details-info")
    };
    identity.append(name, fields.mobile);
    if (app.preparedOnly) {
      fields.storeNote = element("span", "summary-line");
      identity.append(fields.storeNote);
    }
    if (app.statusUrl) {
      fields.availability = element("span", "summary-line");
      identity.append(fields.availability);
      fields.actions.setAttribute("aria-live", "polite");
      fields.actions.setAttribute("aria-atomic", "true");
    }
    toggle.type = "button";
    toggle.setAttribute("aria-label", app.name + (app.variants.length > 1 ? ", editions and release details" : ", release details"));
    toggle.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-controls", "release-" + app.id);
    toggle.append(tile, identity);
    title.append(toggle);
    main.append(title, fields.version, fields.actions);
    const details = element("div", "release-details");
    details.id = "release-" + app.id;
    details.hidden = true;
    const entry = {
      app, row, fields, details, variant: app.variants[0], jobs: new Map(), stores: new Map(),
      live: app.statusUrl ? { loading: false, data: null } : null,
      searchName: [app.name, app.id, initials, tile.textContent].map(normalized).join(" ")
    };
    if (app.variants.length > 1) {
      fields.edition = element("span", "summary-line");
      identity.insertBefore(fields.edition, fields.mobile);
      const label = element("label", "edition");
      const container = element("span", "edition-control");
      const select = element("select");
      select.setAttribute("aria-label", "Edition for " + app.name);
      app.variants.forEach((v, index) => {
        const option = element("option", "", v.label || v.id);
        option.value = String(index);
        select.append(option);
      });
      select.addEventListener("change", () => {
        const previous = entry.jobs.get(entry.variant.id);
        if (previous) previous.autoDownload = false;
        entry.variant = app.variants[select.selectedIndex];
        updateRelease(entry);
        if (!entry.live) void checkStore(entry);
      });
      container.append(select, icon("chevron"));
      label.append(element("span", "detail-label", "Edition"), container);
      details.append(label);
    }
    details.append(fields.detailsInfo);
    if (app.requiresMicrog) {
      const companion = byId("microg-download");
      const item = element("div", "detail-item");
      const download = element("a", "detail-link", companion.textContent);
      download.href = companion.href;
      item.append(element("span", "detail-label", "Google sign-in companion"), download);
      details.append(item);
    }
    row.append(main);
    if (!entry.live) {
      fields.buildButton = action("button", "Download", "download", "download");
      fields.buildButton.addEventListener("click", () => prepareDownload(entry));
      fields.feedback = element("div", "request-feedback");
      fields.note = element("span", "request-note");
      fields.note.id = "download-state-" + app.id;
      fields.buildButton.setAttribute("aria-describedby", fields.note.id);
      fields.note.setAttribute("role", "status");
      fields.note.setAttribute("aria-live", "polite");
      fields.progress = element("progress", "request-progress");
      fields.progress.setAttribute("aria-label", "Download preparation");
      fields.file = element("a", "detail-link file-link", "Open file");
      fields.feedback.append(fields.note, fields.progress, fields.file);
      row.append(fields.feedback);
    }
    row.append(details);
    toggle.addEventListener("click", () => {
      details.hidden = !details.hidden;
      toggle.setAttribute("aria-expanded", String(!details.hidden));
      if (!details.hidden) {
        updateRelease(entry);
        if (!entry.live) loadReceipts();
      }
    });
    updateRelease(entry);
    return entry;
  }

  async function loadCatalog() {
    loaded = false;
    count.textContent = "";
    list.setAttribute("aria-busy", "true");
    notice("Loading app library…");
    try {
      const embedded = byId("editions");
      const apps = validatedApps(embedded ? JSON.parse(embedded.textContent) : await json("/api/catalog?view=library", 6000));
      entries = apps.map(createEntry);
      list.replaceChildren();
      applySort();
      loaded = true;
      filterList();
      if (entries.some(entry => entry.app.preparedOnly)) loadReceipts();
      for (const entry of entries) {
        if (entry.live) void checkLive(entry);
        else void checkStore(entry);
      }
    } catch {
      notice("The app library could not be loaded.", "Try again", loadCatalog);
    } finally {
      list.setAttribute("aria-busy", "false");
    }
  }

  function refreshVisibleStores() {
    if (document.visibilityState === "visible") {
      for (const entry of entries) {
        if (!entry.live) void checkStore(entry);
        else if (entry.live.expires <= Date.now()) void checkLive(entry);
      }
      if (sort.value === "recent" || entries.some(entry => entry.app.preparedOnly || (!entry.live && !entry.details.hidden))) loadReceipts();
    }
  }
  function applySort() {
    sortList();
    if (sort.value === "recent") loadReceipts();
  }
  document.addEventListener("visibilitychange", refreshVisibleStores);
  setInterval(refreshVisibleStores, 5 * 60 * 1000);
  search.addEventListener("input", () => filterList(true));
  byId("catalog-search").addEventListener("submit", event => {
    event.preventDefault();
    search.blur();
    filterList(true);
  });
  clear.addEventListener("click", resetSearch);
  sort.addEventListener("change", applySort);
  document.addEventListener("keydown", event => {
    if (guide.open || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
    if (event.key === "Escape" && event.target === search && search.value) {
      event.preventDefault();
      resetSearch();
    }
    if (event.key === "/" && !["INPUT", "TEXTAREA", "SELECT"].includes(event.target.tagName)) {
      event.preventDefault();
      search.focus();
    }
  });
  byId("open-guide").addEventListener("click", () => guide.showModal());
  guide.addEventListener("click", event => { if (event.target === guide) guide.close(); });
  void loadCatalog();
})();
