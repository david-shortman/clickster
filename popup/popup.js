const isChrome = !window["browser"] && !!chrome;
// Prefer the more standard `browser` before Chrome API
const browser = isChrome ? chrome : window["browser"];

// E2E test hook: WebDriver can't open the real browser-action popup, so tests
// load this page as a tab with ?tabId=<target> to pin which tab gets messaged.
const testTabId = new URLSearchParams(window.location.search).get("tabId");

const isSafari = window.location.protocol === "safari-web-extension:";
document.documentElement.classList.toggle("safari", isSafari);

const HOST_ORIGINS = ["*://*/*"];

// The tab to message: the one pinned by ?tabId in tests, else the active tab.
function targetTabId() {
  if (testTabId !== null) return Promise.resolve(Number(testTabId));
  if (isChrome) {
    return new Promise(function (resolve) {
      browser.tabs.query({ currentWindow: true, active: true }, function (tabs) {
        resolve(tabs[0] && tabs[0].id);
      });
    });
  }
  return browser.tabs
    .query({ currentWindow: true, active: true })
    .then(function (tabs) {
      return tabs[0] && tabs[0].id;
    });
}

// Deliver a message to the page's content script. Rejects when no content
// script is there to receive it (e.g. before access is granted on this page);
// callers decide whether that matters.
function deliver(message) {
  return targetTabId().then(function (tabId) {
    if (tabId == null || tabId < 0) throw new Error("no target tab");
    if (isChrome) {
      return new Promise(function (resolve, reject) {
        browser.tabs.sendMessage(tabId, message, function () {
          const err = browser.runtime && browser.runtime.lastError;
          if (err) reject(err);
          else resolve();
        });
      });
    }
    return browser.tabs.sendMessage(tabId, message);
  });
}

// Fire-and-forget: state polling and control messages don't care if the
// content script isn't reachable yet.
function send(message) {
  deliver(message).catch(function () {});
}

function sendRuntime(message) {
  if (isChrome) {
    return new Promise(function (resolve, reject) {
      browser.runtime.sendMessage(message, function (response) {
        const err = browser.runtime && browser.runtime.lastError;
        if (err) reject(err);
        else resolve(response);
      });
    });
  }
  return browser.runtime.sendMessage(message);
}

// "Select an element" / "Add another target". Ask for host access (a one-time
// prompt that resolves instantly once granted), then let the background worker
// inject and arm the content script. Falls back to messaging the page directly
// for the broad dev/E2E build, which has no background worker and auto-injects
// the content script via the manifest.
async function armSelection() {
  let answered = null;
  if (browser.permissions && browser.permissions.request) {
    // Asked first: browsers only allow it straight after the click.
    // Rejects if the origin isn't optional in this build, or on dismissal.
    try {
      answered = Promise.resolve(
        browser.permissions.request({ origins: HOST_ORIGINS })
      ).catch(() => {});
    } catch (e) {
      answered = null;
    }
  }
  // Safari can close the popup to show its prompt, which would end this
  // function here. activeTab already covers this page, so don't wait for it.
  if (!isSafari) await answered;
  let armed = false;
  try {
    const message = { clicksterArm: true };
    // E2E: pin the worker to the page-under-test (WebDriver can't open the
    // real browser-action popup, so the popup tab is the "active" one).
    if (testTabId !== null) message.tabId = Number(testTabId);
    armed = await sendRuntime(message);
  } catch (e) {
    armed = false;
  }
  if (!armed) {
    send("SELECT_ELEMENT_CLICKED");
  }
  await answered;
  window.close();
}

document
  .getElementById("select-element-btn")
  .addEventListener("click", armSelection);
document
  .getElementById("add-target-btn")
  .addEventListener("click", armSelection);
document
  .getElementById("start-btn")
  .addEventListener("click", () => send("START_CLICKING"));
document
  .getElementById("stop-btn")
  .addEventListener("click", () => send("STOP_CLICKING"));

const settings = document.getElementById("settings");
document
  .getElementById("settings-btn")
  .addEventListener("click", () => settings.classList.toggle("hidden"));
const defaultInput = document.getElementById("default-interval");
defaultInput.addEventListener("change", () =>
  send({ setDefaultInterval: { seconds: defaultInput.value } })
);

const sequenceToggle = document.getElementById("sequence-toggle");
sequenceToggle.addEventListener("change", () =>
  send({ setSequence: sequenceToggle.checked })
);

// Show the shortcut the user actually has; browsers let them change or clear it.
async function showShortcut() {
  if (!browser.commands || !browser.commands.getAll) return;
  const commands = await (isChrome
    ? new Promise((resolve) => browser.commands.getAll(resolve))
    : browser.commands.getAll());
  const toggle = commands.find((c) => c.name === "toggle-clicking");
  if (!toggle) return;
  document.getElementById("shortcut").textContent =
    toggle.shortcut || "not set";
  document.getElementById("shortcut-row").classList.remove("hidden");
}
showShortcut().catch(() => {});

// Opens a form the user fills in and submits; nothing is sent from here.
document.getElementById("report-link").href =
  "https://github.com/david-shortman/clickster/issues/new?" +
  new URLSearchParams({
    title: "Doesn't work on: ",
    body:
      "Page (leave out anything private):\n\nWhat I tried to click:\n\n" +
      "What happened:\n\nBrowser:\n",
  });

const list = document.getElementById("targets-list");
let renderedIds = "";

function buildRow(target) {
  const row = document.createElement("div");
  row.className = "target";
  row.dataset.id = target.id;

  const head = document.createElement("div");
  head.className = "target-head";

  const step = document.createElement("span");
  step.className = "step hidden";

  const label = document.createElement("span");
  label.className = "target-label";
  label.textContent = target.label;

  const showBtn = document.createElement("button");
  showBtn.className = "icon-btn show-btn";
  showBtn.textContent = "\u{1F441}";
  showBtn.title = "Show on page";
  showBtn.setAttribute("aria-label", "Show on page");
  showBtn.addEventListener("click", () => send({ showTargetId: target.id }));

  const pauseBtn = document.createElement("button");
  pauseBtn.className = "icon-btn pause-btn";
  pauseBtn.addEventListener("click", () =>
    send({
      pauseTarget: { id: target.id, paused: row.dataset.paused !== "true" },
    })
  );

  const upBtn = document.createElement("button");
  upBtn.className = "icon-btn up-btn hidden";
  upBtn.textContent = "\u2191";
  upBtn.title = "Click earlier";
  upBtn.setAttribute("aria-label", "Click earlier");
  upBtn.addEventListener("click", () =>
    send({ moveTarget: { id: target.id, delta: -1 } })
  );

  const removeBtn = document.createElement("button");
  removeBtn.className = "icon-btn remove-btn";
  removeBtn.textContent = "\u2715";
  removeBtn.title = "Remove";
  removeBtn.setAttribute("aria-label", "Remove target");
  removeBtn.addEventListener("click", () => send({ removeTargetId: target.id }));

  head.append(step, label, showBtn, pauseBtn, upBtn, removeBtn);

  const stats = document.createElement("div");
  stats.className = "target-stats";
  const count = document.createElement("span");
  count.className = "count";
  const countdown = document.createElement("span");
  countdown.className = "countdown";
  stats.append(count, countdown);

  const freq = document.createElement("div");
  freq.className = "freq";
  const freqInput = document.createElement("input");
  freqInput.type = "number";
  freqInput.min = "0.01";
  freqInput.step = "any";
  freqInput.className = "freq-input";
  freqInput.addEventListener("change", () =>
    send({ setTargetInterval: { id: target.id, seconds: freqInput.value } })
  );
  const freqWord = document.createElement("span");
  freqWord.className = "freq-word";
  freq.append(
    freqWord,
    freqInput,
    document.createTextNode(" s")
  );

  const limits = document.createElement("div");
  limits.className = "limits";
  const maxInput = document.createElement("input");
  maxInput.type = "number";
  maxInput.min = "1";
  maxInput.placeholder = "\u221E";
  maxInput.className = "max-input";
  maxInput.setAttribute("aria-label", "Stop after this many clicks");
  maxInput.addEventListener("change", () =>
    send({ setTargetLimits: { id: target.id, maxClicks: maxInput.value } })
  );
  const goneLabel = document.createElement("label");
  goneLabel.title = "Stop when this disappears from the page for 5 seconds";
  const goneInput = document.createElement("input");
  goneInput.type = "checkbox";
  goneInput.className = "gone-input";
  goneInput.addEventListener("change", () =>
    send({ setTargetLimits: { id: target.id, stopWhenGone: goneInput.checked } })
  );
  goneLabel.append(goneInput, document.createTextNode("or when gone"));
  limits.append(
    document.createTextNode("stop after "),
    maxInput,
    document.createTextNode(" clicks"),
    goneLabel
  );

  // Only for a button in a list whose rows have their own ids.
  const alike = document.createElement("label");
  alike.className = "alike hidden";
  alike.title =
    "When this one is gone, click the same button in the next row down";
  const alikeInput = document.createElement("input");
  alikeInput.type = "checkbox";
  alikeInput.className = "alike-input";
  alikeInput.addEventListener("change", () =>
    send({ setTargetLimits: { id: target.id, nextAlike: alikeInput.checked } })
  );
  alike.append(
    alikeInput,
    document.createTextNode("then the next one like it in the list")
  );

  row.append(head, stats, freq, limits, alike);
  return row;
}

// Say what's wrong instead of counting down to a click that can't happen.
function progressText(target, state) {
  if (target.paused) return "paused";
  if (target.status === "done") return "finished";
  if (target.status === "disabled") return "waiting: it's disabled";
  if (target.status === "missing") return "not found on this page";
  if (target.status === "blocked") return "covered by something";
  // Nothing is counting down until Start is pressed.
  if (!state.enabled) return "ready";
  if (target.nextClickMs == null) return "waiting its turn";
  return "next in " + (target.nextClickMs / 1000).toFixed(1) + "s";
}

function updateRow(row, target, state) {
  // A finished target gets the same button: "resume" runs it again.
  const resting = target.paused || target.status === "done";
  row.dataset.paused = resting ? "true" : "false";
  row.querySelector(".count").textContent =
    target.clickCount + (target.clickCount === 1 ? " click" : " clicks");
  const countdown = row.querySelector(".countdown");
  countdown.textContent = progressText(target, state);
  countdown.classList.toggle(
    "problem",
    !target.paused &&
      (target.status === "missing" || target.status === "blocked")
  );
  const step = row.querySelector(".step");
  step.textContent = target.step || "";
  step.classList.toggle("hidden", !target.step);
  row
    .querySelector(".up-btn")
    .classList.toggle("hidden", !target.step || target.step === 1);
  row.querySelector(".freq-word").textContent = target.step
    ? "wait "
    : "every ";
  const pauseBtn = row.querySelector(".pause-btn");
  pauseBtn.textContent = resting ? "\u25B6" : "\u23F8";
  pauseBtn.title = resting ? "Resume" : "Pause";
  pauseBtn.setAttribute("aria-label", resting ? "Resume" : "Pause");
  // Don't clobber the field while the user is editing it.
  const freqInput = row.querySelector(".freq-input");
  if (document.activeElement !== freqInput) {
    freqInput.value = target.intervalSeconds;
  }
  const maxInput = row.querySelector(".max-input");
  if (document.activeElement !== maxInput) {
    maxInput.value = target.maxClicks || "";
  }
  row.querySelector(".gone-input").checked = !!target.stopWhenGone;
  row.querySelector(".alike").classList.toggle("hidden", !target.hasNextAlike);
  row.querySelector(".alike-input").checked = !!target.nextAlike;
}

function renderState(state) {
  const hasTargets = state.targets.length > 0;
  document.getElementById("empty-state").classList.toggle("hidden", hasTargets);
  document
    .getElementById("active-actions")
    .classList.toggle("hidden", !hasTargets);
  document
    .getElementById("running-badge")
    .classList.toggle("hidden", !state.enabled);
  document.getElementById("start-btn").classList.toggle("hidden", state.enabled);
  document.getElementById("stop-btn").classList.toggle("hidden", !state.enabled);

  document
    .getElementById("sequence-row")
    .classList.toggle("hidden", !state.canSequence);
  sequenceToggle.checked = !!state.sequence;

  document
    .getElementById("reload-note")
    .classList.toggle(
      "hidden",
      !state.stoppedByReload || state.enabled || !hasTargets
    );

  // Measured in December 2026 (PLAN.md): Chrome wakes a hidden tab only once a
  // minute after a while. Firefox kept full pace, so it isn't said there.
  document
    .getElementById("background-note")
    .classList.toggle("hidden", !isChrome || !state.enabled);

  // Reflect the stored default rate, but don't clobber the field mid-edit.
  if (
    state.defaultIntervalSeconds != null &&
    document.activeElement !== defaultInput
  ) {
    defaultInput.value = state.defaultIntervalSeconds;
  }

  const ids = state.targets.map((t) => t.id).join(",");
  if (ids !== renderedIds) {
    list.textContent = "";
    state.targets.forEach((t) => list.appendChild(buildRow(t)));
    renderedIds = ids;
  }
  state.targets.forEach((t) => {
    const row = list.querySelector('[data-id="' + t.id + '"]');
    if (row) updateRow(row, t, state);
  });
}

// With content scripts in every frame (#13), each frame reports its own state.
// Collect them by frame and render the union so iframe targets show and are
// controllable. Frames that stop reporting (navigated away) expire.
const frameStates = new Map();
const FRAME_STALE_MS = 1500;

function renderMerged() {
  const now = Date.now();
  const fresh = [...frameStates.entries()]
    .filter(([, v]) => now - v.ts < FRAME_STALE_MS)
    .sort((a, b) => a[0] - b[0]); // top frame (0) first
  const merged = {
    enabled: false,
    defaultIntervalSeconds: null,
    sequence: false,
    canSequence: false,
    stoppedByReload: false,
    targets: [],
  };
  for (const [, v] of fresh) {
    if (v.state.enabled) merged.enabled = true;
    if (v.state.stoppedByReload) merged.stoppedByReload = true;
    if (
      merged.defaultIntervalSeconds == null &&
      v.state.defaultIntervalSeconds != null
    ) {
      merged.defaultIntervalSeconds = v.state.defaultIntervalSeconds;
    }
    const frameTargets = v.state.targets || [];
    // A sequence runs within one frame, so steps are numbered per frame.
    const inSequence = !!v.state.sequence && frameTargets.length > 1;
    if (inSequence) merged.sequence = true;
    if (frameTargets.length > 1) merged.canSequence = true;
    frameTargets.forEach((t, i) =>
      merged.targets.push(inSequence ? { ...t, step: i + 1 } : t)
    );
  }
  renderState(merged);
}

browser.runtime.onMessage.addListener(function (message, sender) {
  if (message && message.clicksterState) {
    const frameId = sender && sender.frameId != null ? sender.frameId : 0;
    frameStates.set(frameId, { state: message.clicksterState, ts: Date.now() });
    renderMerged();
  }
});

const wakeMessage = { clicksterWake: true };
if (testTabId !== null) wakeMessage.tabId = Number(testTabId);
Promise.resolve()
  .then(() => sendRuntime(wakeMessage))
  .catch(() => {});

send("GET_STATE");
// Poll often enough that the tenths-of-a-second countdown moves smoothly.
setInterval(() => send("GET_STATE"), 250);
