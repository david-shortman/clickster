// Background worker. Three jobs:
//   1. Store builds only: they install with NO host access — only `activeTab`.
//      On first use the popup asks the user to grant access to all sites (one
//      prompt); this worker then injects the content script into the current
//      tab and registers it to auto-inject on future page loads, so clicking
//      survives reloads and navigations. The dev/E2E builds inject through the
//      manifest's `content_scripts` instead, and skip that part.
//   2. The toolbar badge: what Clickster is doing in each tab.
//   3. The start/stop keyboard shortcut.
const isChrome = !globalThis.browser && !!globalThis.chrome;
// Prefer the standard `browser` namespace; fall back to `chrome`.
const api = isChrome ? chrome : browser;

const HOST_ORIGINS = ["*://*/*"];
const CS_ID = "clickster";
const CS_MATCHES = ["*://*/*"];
const CS_FILE = "clickster.js";

// Chrome MV3 exposes scripting.registerContentScripts; Firefox MV2 uses the
// older contentScripts.register. Branch on what's actually present.
const hasScripting = !!(api.scripting && api.scripting.registerContentScripts);

// Firefox's contentScripts.register handle lives only for the session and only
// while the registering context is alive — which is why this is a persistent
// background page there. Kept so we don't register twice.
let firefoxRegistration = null;

// The dev/E2E builds inject via the manifest; registering too would load the
// content script twice.
function injectsViaManifest() {
  return !!(
    api.runtime.getManifest && api.runtime.getManifest().content_scripts
  );
}

function hasHostAccess() {
  if (isChrome) {
    return new Promise((resolve) =>
      api.permissions.contains({ origins: HOST_ORIGINS }, resolve)
    );
  }
  return api.permissions.contains({ origins: HOST_ORIGINS }).catch(() => false);
}

// Register the content script to auto-inject on every page load, so a started
// session keeps clicking across reloads/navigations. Only meaningful once the
// user has granted broad host access; a no-op otherwise.
async function ensureRegistered() {
  if (injectsViaManifest()) return;
  if (!(await hasHostAccess())) return;
  if (hasScripting) {
    let existing = [];
    try {
      existing = await api.scripting.getRegisteredContentScripts({
        ids: [CS_ID],
      });
    } catch (e) {
      existing = [];
    }
    if (existing && existing.length) return;
    try {
      await api.scripting.registerContentScripts([
        {
          id: CS_ID,
          matches: CS_MATCHES,
          js: [CS_FILE],
          runAt: "document_idle",
          allFrames: true,
          persistAcrossSessions: true,
        },
      ]);
    } catch (e) {
      // Already registered (race) — fine.
    }
  } else if (api.contentScripts && api.contentScripts.register) {
    if (firefoxRegistration) return;
    try {
      firefoxRegistration = await api.contentScripts.register({
        matches: CS_MATCHES,
        js: [{ file: CS_FILE }],
        runAt: "document_idle",
        allFrames: true,
      });
    } catch (e) {
      firefoxRegistration = null;
    }
  }
}

function activeTabId() {
  if (isChrome) {
    return new Promise((resolve) =>
      api.tabs.query({ active: true, currentWindow: true }, (tabs) =>
        resolve(tabs[0] && tabs[0].id)
      )
    );
  }
  return api.tabs
    .query({ active: true, currentWindow: true })
    .then((tabs) => tabs[0] && tabs[0].id);
}

// True if a content script is already answering in this tab. Only its own "true"
// counts: with nobody listening, Chrome and Firefox reject but Safari resolves
// with undefined.
function ping(tabId) {
  return new Promise((resolve) => {
    try {
      if (isChrome) {
        api.tabs.sendMessage(tabId, "PING", (answer) =>
          resolve(!api.runtime.lastError && answer === true)
        );
      } else {
        api.tabs.sendMessage(tabId, "PING").then(
          (answer) => resolve(answer === true),
          () => resolve(false)
        );
      }
    } catch (e) {
      resolve(false);
    }
  });
}

// Inject the content script into one tab right now (the page the user is on),
// unless it's already there. Works under activeTab even without broad access,
// so the current tab still clicks if the user declines the all-sites prompt.
// Resolves true when it had to inject.
//
// A page that needs this lost its script to a reload, so a run that was going
// has already stopped. The flag tells the script to come back stopped: opening
// the popup must not set it clicking again.
const WOKEN_FLAG = "window.clicksterWoken = true;";
async function ensureInjected(tabId) {
  if (await ping(tabId)) return false;
  try {
    if (hasScripting) {
      await api.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: () => {
          window.clicksterWoken = true;
        },
      });
      await api.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: [CS_FILE],
      });
    } else {
      await api.tabs.executeScript(tabId, { code: WOKEN_FLAG, allFrames: true });
      await api.tabs.executeScript(tabId, { file: CS_FILE, allFrames: true });
    }
    return true;
  } catch (e) {
    // Restricted page (store, about:, etc.) — nothing we can do.
    return false;
  }
}

function sendTab(tabId, message) {
  if (isChrome) {
    return new Promise((resolve) =>
      api.tabs.sendMessage(tabId, message, () => {
        void api.runtime.lastError;
        resolve();
      })
    );
  }
  return api.tabs.sendMessage(tabId, message).catch(() => {});
}

// The popup's "Select an element" handoff: make sure the content script is
// present (and registered for the future when access is broad), then arm it.
// `tabId` is normally the active tab; the popup passes an explicit id only in
// E2E, where the popup runs as its own tab.
async function arm(tabId) {
  await ensureRegistered();
  if (tabId == null) tabId = await activeTabId();
  if (tabId == null) return;
  await ensureInjected(tabId);
  await sendTab(tabId, "SELECT_ELEMENT_CLICKED");
}

// The popup opened. Without all-sites access a reload leaves the page without
// the content script, and the popup would look empty though targets are saved.
async function wake(tabId) {
  if (injectsViaManifest()) return;
  if (tabId == null) tabId = await activeTabId();
  if (tabId != null) await ensureInjected(tabId);
}

// --- Toolbar badge -------------------------------------------------------
// Each frame reports its own status; a tab's badge is the sum of its frames.
// Kept in storage.session because an MV3 worker is shut down when idle and
// would forget; memory is the fallback where that API is missing.
const memoryStatus = {};
const session = api.storage && api.storage.session;
const statusKey = (tabId) => "tab:" + tabId;

async function readStatus(tabId) {
  const key = statusKey(tabId);
  if (!session) return memoryStatus[key] || {};
  if (isChrome) {
    return new Promise((resolve) =>
      session.get(key, (result) => resolve((result && result[key]) || {}))
    );
  }
  return (await session.get(key))[key] || {};
}

async function writeStatus(tabId, frames) {
  const key = statusKey(tabId);
  if (!frames) {
    delete memoryStatus[key];
    if (session) await session.remove(key);
  } else if (session) {
    await session.set({ [key]: frames });
  } else {
    memoryStatus[key] = frames;
  }
}

// One at a time: frames of a tab report together, and interleaved
// read-then-write would lose some of them.
let statusQueue = Promise.resolve();
function queueStatus(work) {
  statusQueue = statusQueue.then(work).catch(() => {});
  return statusQueue;
}

function summarize(frames) {
  const all = Object.values(frames);
  return {
    selecting: all.some((f) => f.selecting),
    running: all.some((f) => f.running),
    problem: all.some((f) => f.running && f.problem),
    targets: all.reduce((sum, f) => sum + (f.targets || 0), 0),
  };
}

function badgeFor({ selecting, running, problem, targets }) {
  if (selecting) {
    return { text: "+", color: "#2c90fc", title: "Clickster: pick an element" };
  }
  if (problem) {
    return {
      text: "!",
      color: "#fec837",
      title: "Clickster: running, but it can't click a target",
    };
  }
  if (running) {
    const what = targets === 1 ? "1 target" : targets + " targets";
    return {
      text: "ON",
      color: "#b8fd33",
      title: "Clickster: clicking " + what,
    };
  }
  return { text: "", color: "#b8fd33", title: "Clickster" };
}

function drawBadge(tabId, frames) {
  const action = api.action || api.browserAction;
  if (!action || !action.setBadgeText) return;
  const badge = badgeFor(summarize(frames));
  // The tab may have closed meanwhile; that's fine.
  const quietly = (method, details) => {
    if (!action[method]) return;
    try {
      const result = action[method]({ ...details, tabId });
      if (result && result.catch) result.catch(() => {});
    } catch (e) {
      // unsupported in this browser
    }
  };
  quietly("setBadgeText", { text: badge.text });
  quietly("setBadgeBackgroundColor", { color: badge.color });
  quietly("setBadgeTextColor", { color: "#160644" });
  quietly("setTitle", { title: badge.title });
}

function recordStatus(tabId, frameId, status) {
  return queueStatus(async () => {
    const frames = await readStatus(tabId);
    frames[frameId] = status;
    await writeStatus(tabId, frames);
    drawBadge(tabId, frames);
  });
}

if (api.tabs.onUpdated) {
  api.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status !== "loading") return;
    queueStatus(async () => {
      if (!Object.keys(await readStatus(tabId)).length) return;
      // The old page's frames are gone. In-page navigations look the same from
      // here, so ask whoever is still there to report again.
      await writeStatus(tabId, null);
      drawBadge(tabId, {});
      sendTab(tabId, "REPORT_STATUS");
    });
  });
}
if (api.tabs.onRemoved) {
  api.tabs.onRemoved.addListener((tabId) =>
    queueStatus(() => writeStatus(tabId, null))
  );
}

// --- Keyboard shortcut ---------------------------------------------------
const TOGGLE_COMMAND = "toggle-clicking";
// Time for a just-injected content script to load its saved targets and report.
const SETTLE_MS = 300;

async function toggle(tabId) {
  if (tabId == null) tabId = await activeTabId();
  if (tabId == null) return;
  if (await ensureInjected(tabId)) {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  }
  await statusQueue;
  const { running, targets } = summarize(await readStatus(tabId));
  if (!running && !targets) {
    await sendTab(tabId, {
      notice: "No targets here yet. Click the Clickster icon to pick one.",
    });
    return;
  }
  await sendTab(tabId, running ? "STOP_CLICKING" : "START_CLICKING");
  await sendTab(tabId, {
    notice: running ? "Clickster stopped." : "Clickster started.",
  });
}

if (api.commands && api.commands.onCommand) {
  api.commands.onCommand.addListener((command) => {
    if (command === TOGGLE_COMMAND) toggle();
  });
}

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.clicksterStatus && sender && sender.tab) {
    recordStatus(sender.tab.id, sender.frameId || 0, message.clicksterStatus);
    return;
  }
  // E2E hook: WebDriver can't press a browser-level shortcut.
  if (message && message.clicksterToggle) {
    toggle(message.tabId).then(
      () => sendResponse(true),
      () => sendResponse(false)
    );
    return true;
  }
  if (message && message.clicksterWake) {
    wake(message.tabId).then(
      () => sendResponse(true),
      () => sendResponse(false)
    );
    return true;
  }
  if (message && message.clicksterArm) {
    arm(message.tabId).then(
      () => sendResponse(true),
      () => sendResponse(false)
    );
    return true; // keep the channel open for the async response
  }
  // A frame made a selection — disarm every other frame in its tab so a later
  // click elsewhere doesn't start an unintended selection (#13).
  if (message && message.clicksterDisarmOthers && sender && sender.tab) {
    api.tabs.sendMessage(sender.tab.id, "STOP_SELECTION_MODE");
  }
});

// Re-establish the persistent registration when the browser/extension starts
// (required on Firefox, where registrations don't survive a restart; harmless
// on Chrome, where they do).
if (api.runtime.onStartup) api.runtime.onStartup.addListener(ensureRegistered);
if (api.runtime.onInstalled) api.runtime.onInstalled.addListener(ensureRegistered);
if (api.permissions.onAdded) api.permissions.onAdded.addListener(ensureRegistered);
