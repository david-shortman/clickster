const isChrome = !window["browser"] && !!chrome;
// Prefer the more standard `browser` before Chrome API
const browser = isChrome ? chrome : window["browser"];

// The ticker runs often so sub-second rates are smooth; each tick dispatches
// as many clicks as are due (catch-up), so the real rate isn't capped by the
// tick cadence (#22).
const TICK_MS = 25;
const DEFAULT_INTERVAL_MS = 1000;
// Don't run the per-click flash above ~6 CPS — at high rates the animation is
// just layout thrash and caps throughput (#22).
const FLASH_MIN_MS = 150;
// Safety cap on catch-up clicks per tick (e.g. after a backgrounded tab), so a
// large backlog can't fire as one huge burst.
const MAX_CLICKS_PER_TICK = 50;
// How often to look again for a target that isn't on the page. Cheaper than
// running a selector query on every tick.
const MISSING_RETRY_MS = 250;
// How long a target must be missing or covered before the badge flags it, so a
// quick re-render doesn't flicker. Sequences wait on purpose (step 2 is often a
// dialog that step 1 opens), so they get longer.
const PROBLEM_AFTER_MS = 1000;
const SEQUENCE_PROBLEM_AFTER_MS = 5000;
// "Stop when it's gone": how long a target must be missing to count as gone
// rather than reloading.
const GONE_AFTER_MS = 5000;
// Looking for a moved target scans the page, so do it less often.
const SEARCH_RETRY_MS = 1000;

// localStorage access throws in sandboxed iframes (course-ware SCORM players,
// etc.), which would crash the whole content script on load now that it runs in
// every frame (#13). Wrap it so those frames still function for the session,
// just without persistence. Bracket access keeps the literal out of reach of
// the global localStorage.* find/replace these helpers replaced.
function lsGet(key) {
  try {
    return window["localStorage"].getItem(key);
  } catch (e) {
    return null;
  }
}
function lsSet(key, value) {
  try {
    window["localStorage"].setItem(key, value);
  } catch (e) {
    // sandboxed/blocked storage — skip persistence in this frame
  }
}

// Settings live in browser.storage.local (#14): the default rate is global so
// it follows the user across sites, per-site state is keyed by origin, and —
// unlike page localStorage — it works in storage-blocked/sandboxed frames and
// never touches the host page's storage. localStorage is read only once, to
// migrate legacy data.
const DEFAULT_KEY = "defaultIntervalMs";
const ORIGIN_KEY = "site:" + location.origin;
// Iframes keep their own record. Sharing the origin's record with the top page
// made same-origin frames overwrite each other's targets.
const isTopFrame = window.top === window;
const SITE_KEY = isTopFrame
  ? ORIGIN_KEY
  : "frame:" + location.origin + location.pathname;

function storageGet(keys) {
  try {
    if (isChrome) {
      return new Promise((resolve) =>
        browser.storage.local.get(keys, (result) => resolve(result || {}))
      );
    }
    return browser.storage.local.get(keys).catch(() => ({}));
  } catch (e) {
    return Promise.resolve({});
  }
}
function storageSet(object) {
  try {
    if (isChrome) {
      return new Promise((resolve) => browser.storage.local.set(object, resolve));
    }
    return browser.storage.local.set(object).catch(() => {});
  } catch (e) {
    return Promise.resolve();
  }
}

// The selected highlight is a box-shadow ring rather than a border so it hugs
// the element's own border-radius (border-image ignores border-radius) and
// adds no layout shift. Concentric rings keep the rainbow identity.
const SELECTED_SHADOW =
  "0 0 0 1px #b827fc, 0 0 0 2px #2c90fc, 0 0 0 3px #b8fd33, " +
  "0 0 0 4px #fec837, 0 0 0 5px #fd1892";
// The mid-keyframe of the click pulse: the same rings, bulged outward a touch,
// so each click gives a subtle "pressed and springing back" feel.
const PRESSED_SHADOW =
  "0 0 0 1px #b827fc, 0 0 0 2px #2c90fc, 0 0 0 4px #b8fd33, " +
  "0 0 0 6px #fec837, 0 0 0 8px #fd1892";

// Persisted so clicking survives the navigations and reloads it often triggers
// (a click on a "next" button reloads the page). Hydrated from storage in
// init() below.
let clicksterEnabled = false;
let hideResumeToast = false;

function setClicksterEnabled(enabled) {
  clicksterEnabled = enabled;
  persistSite();
}

// The rate to pre-fill for newly selected targets (#7): a global setting, so it
// follows the user to new tabs and sites. Hydrated in init().
let defaultIntervalMs = DEFAULT_INTERVAL_MS;

// Each entry: { id, selector, label, ref, intervalMs, clickCount,
//               lastClickedAt, paused, missingSince, blockedSince, ... }
// `ref` is null while the element isn't on the page.
let targets = [];

// Sequence mode: click targets one at a time, in list order, then loop. Each
// target's interval is the wait before its click.
let sequenceEnabled = false;
let sequenceCurrentId = null;
let sequenceSince = 0;
let tickerId = null;
let isSelectionModeEnabled = false;
let lastHoveredElement, lastHoveredElementBorder, shouldNextClickSelectAnElement;
let clientX, clientY;

// Disabled elements swallow mouse events. While picking, the mouse passes
// through them to whatever is underneath, so we still hear about it. (Enabling
// them instead would fight the page, which may enable them itself meanwhile.)
let passThrough = [];
function setPassThrough(on) {
  passThrough.forEach(({ element, previous }) => {
    element.style.pointerEvents = on ? "none" : previous;
  });
}
// What's at a point, disabled elements included.
function pickableAt(x, y) {
  setPassThrough(false);
  const element = deepElementFromPoint(x, y);
  setPassThrough(true);
  return element;
}

// Seed per-frame so target ids don't collide across iframes (#13): the popup
// keys rows by id and control messages broadcast to every frame in the tab, so
// two frames each starting at 1 would clash.
let idCounter = Math.floor(Math.random() * 1e9);
function getNextId() {
  idCounter += 1;
  return idCounter;
}

// Fire-and-forget message to the extension (background/popup); ignore the
// "no receiver" rejection that happens when neither is listening.
function notifyExtension(message) {
  try {
    const result = browser.runtime.sendMessage(message);
    if (result && result.catch) result.catch(() => {});
  } catch (e) {
    // no receiving end
  }
}

// --- Web components ------------------------------------------------------
// A button inside a shadow root is invisible to document.elementFromPoint and
// querySelector: they stop at the component. These look inside.
const SHADOW_SEPARATOR = " >>> ";

function shadowRootOf(element) {
  if (element.shadowRoot) return element.shadowRoot;
  try {
    // Closed roots: Firefox has a property, Chrome and Safari a function.
    if (element.openOrClosedShadowRoot) return element.openOrClosedShadowRoot;
    const dom = browser["dom"];
    if (dom && dom.openOrClosedShadowRoot) {
      return dom.openOrClosedShadowRoot(element);
    }
  } catch (e) {
    // not an element that can have one
  }
  return null;
}

function deepElementFromPoint(x, y) {
  let element = document.elementFromPoint(x, y);
  while (element) {
    const root = shadowRootOf(element);
    const inner = root && root.elementFromPoint && root.elementFromPoint(x, y);
    if (!inner || inner === element) break;
    element = inner;
  }
  return element;
}

// The root (document or shadow root) a selector's last part applies to.
function deepRoot(selector) {
  const parts = selector.split(SHADOW_SEPARATOR);
  const last = parts.pop();
  let root = document;
  for (const part of parts) {
    const host = root.querySelector(part);
    root = host && shadowRootOf(host);
    if (!root) return null;
  }
  return { root, last };
}

function deepQueryAll(selector) {
  const found = deepRoot(selector);
  return found ? Array.from(found.root.querySelectorAll(found.last)) : [];
}

function deepContains(ancestor, node) {
  while (node) {
    if (node === ancestor) return true;
    node = node.parentNode || node.host;
  }
  return false;
}

function removeHoverHighlight(element) {
  if (element) {
    element.style.border = lastHoveredElementBorder;
  }
}

document.addEventListener("mousemove", (event) => {
  clientX = event.clientX;
  clientY = event.clientY;

  if (isSelectionModeEnabled) {
    const elementMouseIsOver = pickableAt(clientX, clientY);
    if (lastHoveredElement !== elementMouseIsOver) {
      // Always clear the previously highlighted element first — including when
      // moving onto the page background — so red borders aren't left behind in
      // the gaps between elements.
      removeHoverHighlight(lastHoveredElement);
      if (
        elementMouseIsOver &&
        elementMouseIsOver !== document.body &&
        elementMouseIsOver !== document.documentElement
      ) {
        shouldNextClickSelectAnElement = true;
        lastHoveredElementBorder = elementMouseIsOver.style.border;
        elementMouseIsOver.style.border = "thin solid red";
        lastHoveredElement = elementMouseIsOver;
      } else {
        shouldNextClickSelectAnElement = false;
        lastHoveredElement = null;
      }
    }
  }
});

const RAINBOW_GRADIENT =
  "linear-gradient(135deg, #b827fc, #2c90fc, #b8fd33, #fec837, #fd1892)";

// Canvas/SVG/video render their own content and read mouse coordinates, so a
// border ring around the whole element is meaningless — mark the exact point
// with a crosshair instead.
function isCrosshairTarget(element) {
  if (element.namespaceURI === "http://www.w3.org/2000/svg") return true;
  const tag = element.tagName ? element.tagName.toUpperCase() : "";
  return (
    tag === "CANVAS" || tag === "VIDEO" || tag === "OBJECT" || tag === "EMBED"
  );
}

function markerPointFor(target) {
  const ref = target.ref && target.ref.isConnected ? target.ref : null;
  if (!ref || !ref.getBoundingClientRect) return null;
  const rect = ref.getBoundingClientRect();
  return {
    x: rect.left + target.offsetX * rect.width,
    y: rect.top + target.offsetY * rect.height,
  };
}

function positionMarker(target) {
  if (!target.markerEl) return;
  const point = markerPointFor(target);
  if (!point) return;
  target.markerEl.style.left = point.x + "px";
  target.markerEl.style.top = point.y + "px";
}

// A rainbow crosshair overlay at the target point. pointer-events:none so it
// never intercepts the very clicks it marks (elementFromPoint skips it).
function createMarker(target) {
  const marker = document.createElement("div");
  marker.className = "clickster-crosshair";
  // The container is 0x0 (no hit area); its parts are pointer-events:none so
  // they never intercept the clicks they mark. Only the drag handle becomes
  // interactive, and only while clicking is stopped.
  marker.style.cssText =
    "position:fixed;left:0;top:0;width:0;height:0;z-index:2147483646;";
  const hbar = document.createElement("div");
  hbar.style.cssText =
    "position:absolute;left:-16px;top:-1.5px;width:32px;height:3px;border-radius:2px;pointer-events:none;background:" +
    RAINBOW_GRADIENT;
  const vbar = document.createElement("div");
  vbar.style.cssText =
    "position:absolute;left:-1.5px;top:-16px;width:3px;height:32px;border-radius:2px;pointer-events:none;background:" +
    RAINBOW_GRADIENT;
  // A fixed-size circle that flashes on each click (the click emphasis).
  const pulse = document.createElement("div");
  pulse.className = "clickster-crosshair-pulse";
  pulse.style.cssText =
    "position:absolute;left:-13px;top:-13px;width:26px;height:26px;border-radius:50%;opacity:0;pointer-events:none;box-shadow:" +
    SELECTED_SHADOW;
  // Transparent drag handle to nudge the exact pixel (only while stopped).
  const handle = document.createElement("div");
  handle.className = "clickster-crosshair-handle";
  handle.style.cssText =
    "position:absolute;left:-18px;top:-18px;width:36px;height:36px;border-radius:50%;cursor:move;pointer-events:" +
    (clicksterEnabled ? "none" : "auto");
  handle.addEventListener("mousedown", (event) => {
    if (clicksterEnabled) return;
    event.preventDefault();
    event.stopPropagation();
    draggingTarget = target;
    activeCrosshair = target;
  });
  marker.appendChild(pulse);
  marker.appendChild(hbar);
  marker.appendChild(vbar);
  marker.appendChild(handle);
  document.body.appendChild(marker);
  target.markerEl = marker;
  positionMarker(target);
}

// While a crosshair handle is grabbed, move the point with the cursor and
// recompute its offset within the anchor.
let draggingTarget = null;
// The crosshair point that arrow-key nudges move — the last one placed or
// dragged (#33).
let activeCrosshair = null;
document.addEventListener("mousemove", (event) => {
  if (!draggingTarget || !draggingTarget.ref) return;
  const rect = draggingTarget.ref.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  draggingTarget.offsetX = clamp01((event.clientX - rect.left) / rect.width);
  draggingTarget.offsetY = clamp01((event.clientY - rect.top) / rect.height);
  positionMarker(draggingTarget);
});
document.addEventListener("mouseup", () => {
  if (draggingTarget) {
    persistSite();
    draggingTarget = null;
  }
});

function setMarkersInteractive(interactive) {
  targets.forEach((t) => {
    if (!t.markerEl) return;
    const handle = t.markerEl.querySelector(".clickster-crosshair-handle");
    if (handle) handle.style.pointerEvents = interactive ? "auto" : "none";
  });
}

function removeMarker(target) {
  if (target.markerEl) {
    target.markerEl.remove();
    target.markerEl = null;
  }
}

function displayAsSelected(target) {
  if (target.crosshair) {
    if (!target.markerEl) createMarker(target);
    else positionMarker(target);
    return;
  }
  if (target.ref) target.ref.style.boxShadow = SELECTED_SHADOW;
}

function restoreHighlight(target) {
  if (target.crosshair) {
    removeMarker(target);
    return;
  }
  if (target.ref) target.ref.style.boxShadow = target.originalBoxShadow;
}

function cssEscape(value) {
  if (typeof CSS !== "undefined" && CSS && CSS.escape) {
    return CSS.escape(value);
  }
  // Fallback for runtimes without CSS.escape (e.g. the jsdom test env).
  return value.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
}

// Build a selector for a clicked element: its id when it has one, otherwise an
// :nth-of-type path up to the nearest ancestor with an id. Inside a web
// component it's prefixed with the component's own selector.
function cssPathFor(element) {
  const root = element.getRootNode();
  const path = cssPathWithin(root, element);
  return root.host
    ? cssPathFor(root.host) + SHADOW_SEPARATOR + path
    : path;
}

function hasUniqueId(root, element) {
  return (
    !!element.id &&
    root.querySelectorAll("#" + cssEscape(element.id)).length === 1
  );
}

function cssPathWithin(root, element) {
  if (hasUniqueId(root, element)) {
    return "#" + cssEscape(element.id);
  }
  const path = [];
  let node = element;
  while (node && node.nodeType === 1 && node !== document.body) {
    if (hasUniqueId(root, node)) {
      path.unshift("#" + cssEscape(node.id));
      break;
    }
    let segment = node.tagName.toLowerCase();
    const parent = node.parentNode;
    if (parent) {
      const twins = Array.prototype.filter.call(
        parent.children,
        (child) => child.tagName === node.tagName
      );
      if (twins.length > 1) {
        segment += ":nth-of-type(" + (twins.indexOf(node) + 1) + ")";
      }
    }
    path.unshift(segment);
    node = parent;
  }
  const selector = path.join(" > ");
  // Unanchored, a short path like "div > button" can match something earlier.
  return node === document.body && root.querySelector(selector) !== element
    ? "body > " + selector
    : selector;
}

// What the target looked like when picked. A selector only says where it was;
// after the page changes, something else can be sitting there.
function normalizeText(text) {
  // Numbers change on their own ("Claim (3)"), so they don't count.
  return (text || "").replace(/\d+/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
}
function fingerprintOf(element) {
  const attribute = (name) =>
    (element.getAttribute && element.getAttribute(name)) || "";
  return {
    tag: element.tagName.toLowerCase(),
    text: normalizeText(element.textContent),
    name: normalizeText(
      attribute("aria-label") ||
        attribute("title") ||
        attribute("alt") ||
        attribute("value") ||
        attribute("name")
    ),
    classes: attribute("class"),
  };
}

function looksLike(element, target) {
  const wanted = target.fingerprint;
  if (!wanted) return true; // saved before 2.1; nothing to compare
  const tag = element.tagName.toLowerCase();
  if (tag !== wanted.tag) return false;
  const lastPart = target.selector.split(SHADOW_SEPARATOR).pop();
  if (element.id && lastPart === "#" + cssEscape(element.id)) return true;
  const actual = fingerprintOf(element);
  if (wanted.text || wanted.name) {
    return actual.text === wanted.text && actual.name === wanted.name;
  }
  // No words to go by (an icon, a canvas).
  if (actual.text || actual.name) return false;
  return isCrosshairTarget(element) || actual.classes === wanted.classes;
}

// --- Rows with their own ids ---------------------------------------------
// "Delete" in <li id="msg-1"> is gone for good once that row goes, and the next
// row's Delete is a different thing. It's only used if the user asks for "the
// next one like this", and never one from above the row they picked, which they
// may have skipped on purpose.
function isShown(element) {
  return !element.checkVisibility || element.checkVisibility();
}

// Same job, different row: "Remove Ann" and "Remove Bob" as spoken labels still
// match on their first word, as long as the visible text is the same.
function isAlike(element, wanted) {
  const actual = fingerprintOf(element);
  if (actual.tag !== wanted.tag || actual.text !== wanted.text) return false;
  if (actual.name === wanted.name) {
    return !!(actual.text || actual.name) || actual.classes === wanted.classes;
  }
  const verb = (name) => (/\S\s/.test(name) ? name.split(/\s/)[0] : null);
  return (
    actual.classes === wanted.classes &&
    !!verb(wanted.name) &&
    verb(actual.name) === verb(wanted.name)
  );
}

// The one matching element in a row, or null when there's none or it's unclear.
function alikeIn(row, wanted) {
  const matches = [row, ...row.querySelectorAll(wanted.tag)].filter(
    (el) => isAlike(el, wanted) && isShown(el)
  );
  return matches.length === 1 ? matches[0] : null;
}

const rowsOf = (list, tag) =>
  Array.from(list.children).filter((el) => el.tagName.toLowerCase() === tag);

// Which list an element's row is in, or null if it isn't in one or its rows
// have no ids (then its place in the list is enough to find the next).
function listAround(element, wanted) {
  const root = element.getRootNode();
  let hasOwnId = false;
  for (let row = element; row && row !== document.body; row = row.parentElement) {
    hasOwnId = hasOwnId || hasUniqueId(root, row);
    const list = row.parentElement;
    if (!list) return null;
    const tag = row.tagName.toLowerCase();
    const rows = rowsOf(list, tag);
    if (rows.some((other) => other !== row && alikeIn(other, wanted))) {
      if (!hasOwnId) return null;
      return {
        selector: list === document.body ? "body" : cssPathFor(list),
        tag,
        index: rows.indexOf(row),
      };
    }
  }
  return null;
}

function nextInList(target) {
  const { selector, tag, index } = target.list;
  const list = deepQueryAll(selector)[0];
  if (!list) return null;
  for (const row of rowsOf(list, tag).slice(index)) {
    const found = alikeIn(row, target.fingerprint);
    if (found) return found;
  }
  return null;
}

// The id a selector hangs from ("#msg-1" in "#msg-1 > button"), if any.
function anchorOf(selector) {
  const first = selector.split(SHADOW_SEPARATOR).pop().split(" > ")[0];
  return first[0] === "#" ? first : null;
}

// Delete in row #msg-2 is not the Delete from row #msg-1 that moved, even when
// it's the only one left.
function hasSameAnchor(element, target) {
  const anchor = anchorOf(target.selector);
  return !anchor || anchorOf(cssPathFor(element)) === anchor;
}

// Find the target again: at its old place if it still looks right, otherwise
// anywhere in the same root if exactly one element matches. Several matches is
// a guess, and a wrong guess clicks the wrong thing, so that counts as missing.
function findTarget(target, now) {
  let place;
  try {
    const here = deepQueryAll(target.selector).find((el) =>
      looksLike(el, target)
    );
    if (here) return here;
    // Its row is gone. The last one left is still a different row.
    if (target.list) return target.nextAlike ? nextInList(target) : null;
    place = deepRoot(target.selector);
  } catch (e) {
    return null;
  }
  const wanted = target.fingerprint;
  if (!place || !wanted || !(wanted.text || wanted.name)) return null;
  if (now - target.lastSearchedAt < SEARCH_RETRY_MS) return null;
  target.lastSearchedAt = now;
  const matches = Array.from(place.root.querySelectorAll(wanted.tag)).filter(
    (el) =>
      ((el.getAttribute && el.getAttribute("class")) || "") ===
        wanted.classes &&
      looksLike(el, target) &&
      hasSameAnchor(el, target)
  );
  return matches.length === 1 ? matches[0] : null;
}

// A person can't press a disabled button, so neither do we.
function isDisabled(element) {
  return !!(
    element.closest &&
    element.closest(
      "button:disabled, input:disabled, select:disabled, textarea:disabled, " +
        '[aria-disabled="true"]'
    )
  );
}

// A human-friendly name for the target list — the user picked it visually, so
// show its text rather than a CSS selector.
function labelFor(element) {
  const text = (element.textContent || "").trim().replace(/\s+/g, " ");
  if (text) return text.length > 28 ? text.slice(0, 28) + "…" : text;
  if (element.id) return "#" + element.id;
  const aria = element.getAttribute && element.getAttribute("aria-label");
  if (aria) return aria;
  return element.tagName ? element.tagName.toLowerCase() : "element";
}

// Write this page's state (enabled flag, targets, sequence position, toast
// preference) under its storage key.
function persistSite() {
  reportStatus();
  storageSet({
    [SITE_KEY]: {
      enabled: clicksterEnabled,
      hideResumeToast: hideResumeToast,
      sequence: sequenceEnabled,
      sequenceIndex: Math.max(
        0,
        targets.findIndex((t) => t.id === sequenceCurrentId)
      ),
      targets: targets.map((t) => ({
        selector: t.selector,
        label: t.label,
        intervalMs: t.intervalMs,
        fingerprint: t.fingerprint,
        maxClicks: t.maxClicks,
        stopWhenGone: t.stopWhenGone,
        list: t.list,
        nextAlike: t.nextAlike,
        // Progress towards the stop limits, so a reload doesn't restart them.
        runCount: t.runCount,
        seen: t.seen,
        gone: t.gone,
        paused: t.paused,
        offsetX: t.offsetX,
        offsetY: t.offsetY,
      })),
    },
  });
}

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

// Where, within an element, a click point sits — as a 0..1 fraction of its box
// so it survives the element moving or resizing. Defaults to the center.
function offsetWithin(element, point) {
  const rect = element.getBoundingClientRect();
  if (!point || !rect.width || !rect.height) {
    return { x: 0.5, y: 0.5 };
  }
  return {
    x: clamp01((point.x - rect.left) / rect.width),
    y: clamp01((point.y - rect.top) / rect.height),
  };
}

function addTarget(element, options) {
  options = options || {};
  // A restored target may not be on the page (yet); it's kept and looked for.
  if (!element && !options.selector) return;

  let offsetX = 0.5;
  let offsetY = 0.5;
  if (typeof options.offsetX === "number") {
    offsetX = options.offsetX;
    offsetY = options.offsetY;
  } else if (element && options.point) {
    const offset = offsetWithin(element, options.point);
    offsetX = offset.x;
    offsetY = offset.y;
  }

  // Dedupe by element + point so the same button isn't added twice, while still
  // allowing several distinct points on one element (e.g. a <canvas>).
  if (
    targets.some(
      (t) =>
        t.ref === element &&
        (element || t.selector === options.selector) &&
        Math.abs(t.offsetX - offsetX) < 0.02 &&
        Math.abs(t.offsetY - offsetY) < 0.02
    )
  ) {
    return;
  }

  const fingerprint =
    options.fingerprint || (element ? fingerprintOf(element) : null);
  const target = {
    id: getNextId(),
    selector: options.selector || cssPathFor(element),
    label: element ? labelFor(element) : options.label || options.selector,
    ref: element,
    intervalMs: options.intervalMs || defaultIntervalMs,
    fingerprint,
    list:
      options.list !== undefined
        ? options.list
        : element
        ? listAround(element, fingerprint)
        : null,
    nextAlike: !!options.nextAlike,
    clickCount: 0,
    maxClicks: options.maxClicks || null,
    stopWhenGone: !!options.stopWhenGone,
    runCount: options.runCount || 0,
    seen: !!element || !!options.seen,
    gone: !!options.gone,
    lastClickedAt: Date.now(),
    paused: !!options.paused,
    offsetX,
    offsetY,
    crosshair: !!element && isCrosshairTarget(element),
    markerEl: null,
    originalBoxShadow: element ? element.style.boxShadow : "",
    missingSince: element ? null : Date.now(),
    lastLookedAt: 0,
    lastSearchedAt: 0,
    blockedSince: null,
  };
  targets.push(target);
  if (!element) return;
  displayAsSelected(target);
  if (target.crosshair) activeCrosshair = target;
}

function removeTarget(id) {
  const index = targets.findIndex((t) => t.id === id);
  if (index === -1) return;
  const [removed] = targets.splice(index, 1);
  if (removed === activeCrosshair) activeCrosshair = null;
  if (removed.id === sequenceCurrentId) {
    // The step that took its place is next (or the first, at the end).
    const next = targets[index] || targets[0];
    setSequenceStep(next ? next.id : null);
  }
  restoreHighlight(removed);
  persistSite();
  if (targets.length === 0) {
    setClicksterEnabled(false);
    stopClicking();
  }
}

function setTargetInterval(id, seconds) {
  const target = targets.find((t) => t.id === id);
  if (!target) return;
  const value = Number(seconds);
  if (!isFinite(value) || value <= 0) return;
  target.intervalMs = value * 1000;
  persistSite();
}

// The default rate applied to newly selected targets, set from the popup's
// settings and remembered across reloads (#7).
function setDefaultInterval(seconds) {
  const value = Number(seconds);
  if (!isFinite(value) || value <= 0) return;
  defaultIntervalMs = value * 1000;
  storageSet({ [DEFAULT_KEY]: defaultIntervalMs });
}

function setTargetPaused(id, paused) {
  const target = targets.find((t) => t.id === id);
  if (!target) return;
  target.paused = !!paused;
  if (!target.paused) {
    target.lastClickedAt = Date.now();
    if (isDone(target)) resetRun(target);
  }
  persistSite();
}

// --- Stop limits ---------------------------------------------------------
function setTargetLimits(id, limits) {
  const target = targets.find((t) => t.id === id);
  if (!target) return;
  if (limits.maxClicks !== undefined) {
    const value = Math.floor(Number(limits.maxClicks));
    target.maxClicks = isFinite(value) && value > 0 ? value : null;
  }
  if (limits.stopWhenGone !== undefined) {
    target.stopWhenGone = !!limits.stopWhenGone;
    if (!target.stopWhenGone) target.gone = false;
  }
  if (limits.nextAlike !== undefined) {
    target.nextAlike = !!limits.nextAlike;
    target.lastLookedAt = 0; // look right away
  }
  persistSite();
}

function resetRun(target) {
  target.runCount = 0;
  target.gone = false;
  target.seen = !!(target.ref && target.ref.isConnected);
}

function isDone(target) {
  return (
    target.gone || (!!target.maxClicks && target.runCount >= target.maxClicks)
  );
}
const isActive = (target) => !target.paused && !isDone(target);

// Mark targets that were here and have now been gone a while.
function checkGone(target, now) {
  if (!target.stopWhenGone || !target.seen || !target.missingSince) return;
  // In a sequence only the current step is expected to be on the page.
  const from = sequenceEnabled
    ? Math.max(target.missingSince, sequenceSince + target.intervalMs)
    : target.missingSince;
  if (now - from >= GONE_AFTER_MS) {
    target.gone = true;
    persistSite();
  }
}

function finish() {
  const clicks = targets.reduce((sum, t) => sum + t.runCount, 0);
  stop();
  showNotice(
    "Clickster finished: " + clicks + (clicks === 1 ? " click." : " clicks.")
  );
}

function setSequenceStep(id) {
  sequenceCurrentId = id;
  sequenceSince = Date.now();
}

function setSequenceEnabled(enabled) {
  sequenceEnabled = !!enabled;
  setSequenceStep(targets.length ? targets[0].id : null);
  // Coming back to independent rates: count from now rather than catching up.
  targets.forEach((t) => {
    t.lastClickedAt = Date.now();
  });
  persistSite();
}

// Move a target earlier (-1) or later (+1) in the list, i.e. in the sequence.
function moveTarget(id, delta) {
  const from = targets.findIndex((t) => t.id === id);
  const to = from + delta;
  if (from === -1 || to < 0 || to >= targets.length) return;
  const [moved] = targets.splice(from, 1);
  targets.splice(to, 0, moved);
  persistSite();
}

// Scroll the element into view and flash an outline so the user can locate the
// target on the page (the "show" / eyeball action in the popup).
function showTarget(id) {
  const target = targets.find((t) => t.id === id);
  if (!target || !target.ref) return;
  try {
    if (target.ref.scrollIntoView) {
      target.ref.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  } catch (e) {
    // scrollIntoView is unavailable in some environments; the flash still runs.
  }
  const previousOutline = target.ref.style.outline;
  const previousOffset = target.ref.style.outlineOffset;
  target.ref.style.outline = "4px solid #b8fd33";
  target.ref.style.outlineOffset = "2px";
  setTimeout(() => {
    if (!target.ref) return;
    target.ref.style.outline = previousOutline;
    target.ref.style.outlineOffset = previousOffset;
  }, 1200);
}

// A smooth "squish" on each click. For a crosshair target it's a fixed-size
// circle flashing around the crosshair; otherwise the box-shadow ring bulges.
// Uses the Web Animations API (a no-op where animate is unavailable).
function pulseClicked(target) {
  if (target.crosshair) {
    const pulse = target.markerEl
      ? target.markerEl.querySelector(".clickster-crosshair-pulse")
      : null;
    if (pulse && pulse.animate) {
      pulse.animate(
        [{ opacity: 0 }, { opacity: 0.95, offset: 0.15 }, { opacity: 0 }],
        { duration: 320, easing: "ease-out" }
      );
    }
    return;
  }
  const element = target.ref;
  if (!element || !element.animate) return;
  element.animate(
    [
      { boxShadow: SELECTED_SHADOW },
      { boxShadow: PRESSED_SHADOW, offset: 0.4 },
      { boxShadow: SELECTED_SHADOW },
    ],
    { duration: 260, easing: "ease-out" }
  );
}

// Keep the target pointing at the live element. When a page re-renders a node
// (SPA updates, the respawning-button case), the stored ref detaches; re-find
// it by selector and move the highlight to the live element (issue #12).
function resolveTarget(target) {
  if (target.ref && target.ref.isConnected) {
    return target.ref;
  }
  const now = Date.now();
  if (target.missingSince && now - target.lastLookedAt < MISSING_RETRY_MS) {
    return null;
  }
  target.lastLookedAt = now;
  const found = findTarget(target, now);
  if (found) {
    target.ref = found;
    target.seen = true;
    if (!target.fingerprint) target.fingerprint = fingerprintOf(found);
    target.originalBoxShadow = found.style.boxShadow;
    target.crosshair = isCrosshairTarget(found);
    target.label = labelFor(found);
    displayAsSelected(target);
    if (target.missingSince) {
      target.missingSince = null;
      dropBacklog(target, now);
    }
  } else if (!target.missingSince) {
    target.missingSince = now;
  }
  return found;
}

// A target that couldn't be clicked for a while owes one click, not all the
// ones it missed — otherwise they'd fire as a burst when it reappears.
function dropBacklog(target, now) {
  target.lastClickedAt = Math.max(
    target.lastClickedAt,
    now - target.intervalMs
  );
}

// Dispatch a full real click (pointer + mouse sequence) on `target` at the
// given viewport coordinates — not element.click() — so it works for
// canvas/coordinate games and for sites that ignore synthetic clicks. Events
// are isTrusted:false (not an anti-cheat bypass).
function dispatchClickSequence(target, clientX, clientY) {
  if (!target || typeof target.dispatchEvent !== "function") return false;
  const base = {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX,
    clientY,
    screenX: clientX,
    screenY: clientY,
    button: 0,
  };
  const hasPointer = typeof PointerEvent === "function";
  const pointer = (buttons) => ({
    ...base,
    buttons,
    pointerId: 1,
    pointerType: "mouse",
    isPrimary: true,
  });
  if (hasPointer) target.dispatchEvent(new PointerEvent("pointerdown", pointer(1)));
  target.dispatchEvent(new MouseEvent("mousedown", { ...base, buttons: 1 }));
  if (hasPointer) target.dispatchEvent(new PointerEvent("pointerup", pointer(0)));
  target.dispatchEvent(new MouseEvent("mouseup", { ...base, buttons: 0 }));
  target.dispatchEvent(new MouseEvent("click", { ...base, buttons: 0 }));
  return true;
}

// Click whatever element is actually at (clientX, clientY). Returns false when
// the anchor isn't the element at that point — i.e. it's hidden behind a
// modal/overlay — so we never click the wrong element.
function dispatchClickAt(clientX, clientY, anchor) {
  const target = deepElementFromPoint(clientX, clientY);
  if (!target) return false;
  if (anchor && !deepContains(anchor, target)) return false;
  return dispatchClickSequence(target, clientX, clientY);
}

function pointInViewport(x, y) {
  return x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight;
}

// Dispatch one click for a target at its current point. Crosshair (canvas)
// points and visible elements hit-test the point (so overlays skip); an element
// scrolled out of view is clicked directly so auto-clicking keeps going.
function clickTargetOnce(target, ref, x, y) {
  if (target.crosshair) return dispatchClickAt(x, y, ref);
  if (pointInViewport(x, y)) return dispatchClickAt(x, y, ref);
  return dispatchClickSequence(ref, x, y);
}

// Find the target and where to click it. Null when it isn't on the page.
function locate(target) {
  const ref = resolveTarget(target);
  if (!ref || !ref.getBoundingClientRect) return null;
  const rect = ref.getBoundingClientRect();
  const x = rect.left + target.offsetX * rect.width;
  const y = rect.top + target.offsetY * rect.height;
  // Keep the crosshair following the point (scroll, resize, re-render).
  if (target.crosshair && target.markerEl) {
    target.markerEl.style.left = x + "px";
    target.markerEl.style.top = y + "px";
  }
  return { ref, x, y };
}

// Click once, recording whether something was covering the target.
function tryClick(target, spot, now) {
  if (isDisabled(spot.ref)) {
    target.blockedSince = null;
    return false;
  }
  if (!clickTargetOnce(target, spot.ref, spot.x, spot.y)) {
    if (!target.blockedSince) target.blockedSince = now;
    return false;
  }
  target.blockedSince = null;
  target.clickCount += 1;
  target.runCount += 1;
  return true;
}

function tick() {
  if (!clicksterEnabled) return;
  const now = Date.now();
  if (sequenceEnabled) tickSequence(now);
  else targets.forEach((target) => tickTarget(target, now));
  // A click handler may have stopped or emptied things.
  if (clicksterEnabled && targets.length && isRunFinished()) finish();
  if (resumeToastPending && targets.some((t) => t.ref && t.ref.isConnected)) {
    resumeToastPending = false;
    showResumeToast();
  }
  reportStatus();
}

// Everything reached its limit. All targets merely paused isn't finished. A
// sequence ends when a finished step's turn comes round again, so the last
// Delete still gets its Confirm.
function isRunFinished() {
  if (!targets.some(isDone)) return false;
  if (!sequenceEnabled) return !targets.some(isActive);
  const current = currentSequenceTarget();
  return !!current && isDone(current);
}

function tickTarget(target, now) {
  if (!isActive(target)) return;
  const spot = locate(target);
  if (!spot) {
    checkGone(target, now);
    return;
  }

  // Catch-up: fire every click due since the last tick, so sub-second rates
  // aren't throttled to the tick cadence (#22).
  let fired = 0;
  while (
    now - target.lastClickedAt >= target.intervalMs &&
    fired < MAX_CLICKS_PER_TICK &&
    !isDone(target)
  ) {
    if (!tryClick(target, spot, now)) {
      // Covered: leave one click due and retry next tick.
      dropBacklog(target, now);
      break;
    }
    target.lastClickedAt += target.intervalMs;
    fired += 1;
  }
  // If a backlog remains after the cap, drop it so it doesn't burst later.
  if (
    fired === MAX_CLICKS_PER_TICK &&
    now - target.lastClickedAt >= target.intervalMs
  ) {
    target.lastClickedAt = now;
  }
  // A limit has to survive the page load this click may cause.
  if (fired > 0 && target.maxClicks) persistSite();
  // One flash per tick, and only at human-visible rates.
  if (fired > 0 && target.intervalMs >= FLASH_MIN_MS) {
    pulseClicked(target);
  }
}

// The step to click next: the current one, or the next unpaused one after it.
function currentSequenceTarget() {
  const start = Math.max(
    0,
    targets.findIndex((t) => t.id === sequenceCurrentId)
  );
  for (let i = 0; i < targets.length; i += 1) {
    const candidate = targets[(start + i) % targets.length];
    if (!candidate.paused) return candidate;
  }
  return null;
}

// Wait out the current step's interval, click it, move to the next. A step that
// isn't on the page (or is covered) holds the sequence until it's clickable:
// that's what makes "click Delete, then click Confirm" work.
function tickSequence(now) {
  // Keep the other steps' highlights and crosshairs on live elements.
  targets.forEach((t) => {
    if (!t.paused) locate(t);
  });
  const target = currentSequenceTarget();
  if (!target) return;
  if (target.id !== sequenceCurrentId) setSequenceStep(target.id);
  if (isDone(target)) return; // tick() ends the run
  if (now - sequenceSince < target.intervalMs) return;
  const spot = locate(target);
  if (!spot) {
    checkGone(target, now);
    return;
  }
  if (!tryClick(target, spot, now)) return;
  if (target.intervalMs >= FLASH_MIN_MS) pulseClicked(target);

  const index = targets.indexOf(target);
  if (index === -1) return; // removed by the click itself
  setSequenceStep(targets[(index + 1) % targets.length].id);
  // Remember the step: the click may be navigating to the next one's page.
  if (target.intervalMs >= FLASH_MIN_MS || target.maxClicks) persistSite();
}

// "done" (reached its limit), "missing" (not on this page), "disabled",
// "blocked" (something covers it) or "ok".
function targetStatus(target) {
  if (isDone(target)) return "done";
  const ref = resolveTarget(target);
  if (!ref) return "missing";
  if (isDisabled(ref)) return "disabled";
  if (clicksterEnabled && !target.paused && target.blockedSince) {
    return "blocked";
  }
  return "ok";
}

function hasProblem(now) {
  const limit = sequenceEnabled ? SEQUENCE_PROBLEM_AFTER_MS : PROBLEM_AFTER_MS;
  const current = sequenceEnabled ? currentSequenceTarget() : null;
  const watched = sequenceEnabled ? (current ? [current] : []) : targets;
  return watched.some((t) => {
    if (!isActive(t)) return false;
    const since = t.missingSince || t.blockedSince;
    // A sequence step only starts being late once its turn has come.
    const from = sequenceEnabled ? Math.max(since, sequenceSince) : since;
    return !!since && now - from >= limit;
  });
}

// Tell the background worker what this frame is doing so it can draw the
// toolbar badge. Sent only when something changed.
let lastStatus = "";
function reportStatus(force) {
  const status = {
    selecting: isSelectionModeEnabled,
    running: clicksterEnabled && targets.length > 0,
    targets: targets.length,
    problem: clicksterEnabled && hasProblem(Date.now()),
  };
  const signature = JSON.stringify(status);
  if (!force && signature === lastStatus) return;
  // A frame that never had a target has nothing to say.
  if (!lastStatus && !status.targets && !status.selecting) return;
  lastStatus = signature;
  notifyExtension({ clicksterStatus: status });
}

// Crosshairs also follow scroll while clicking is stopped.
window.addEventListener(
  "scroll",
  () => {
    targets.forEach(positionMarker);
  },
  true
);

function startClicking() {
  if (clicksterEnabled && !tickerId) {
    tickerId = setInterval(tick, TICK_MS);
  }
  reportStatus();
}

function stopClicking() {
  if (tickerId) {
    clearInterval(tickerId);
    tickerId = null;
  }
  reportStatus();
}

function start() {
  stoppedByReload = false;
  setClicksterEnabled(true);
  const now = Date.now();
  targets.forEach((target) => {
    target.lastClickedAt = now;
    target.blockedSince = null;
    resetRun(target);
  });
  setSequenceStep(targets.length ? targets[0].id : null);
  setMarkersInteractive(false);
  startClicking();
}

function stop() {
  setClicksterEnabled(false);
  stopClicking();
  setMarkersInteractive(true);
  dismissResumeToast();
}

function enableSelectionMode() {
  isSelectionModeEnabled = true;
  stopClicking();
  if (!passThrough.length) {
    passThrough = Array.from(document.querySelectorAll(":disabled"), (element) => ({
      element,
      previous: element.style.pointerEvents,
    }));
    setPassThrough(true);
  }
}

// Leave selection mode: let disabled elements take the mouse again, clear the hover border, and
// resume clicking. Shared by an actual selection and by a sibling-frame disarm.
function disableSelectionMode() {
  if (!isSelectionModeEnabled) return;
  setPassThrough(false);
  passThrough = [];
  removeHoverHighlight(lastHoveredElement);
  lastHoveredElement = null;
  isSelectionModeEnabled = false;
  shouldNextClickSelectAnElement = false;
  startClicking();
}

// While picking, the page must not see the mouse or Enter: picking "Delete"
// would delete something. Listening on window, in the capture phase, gets there
// before the page's own handlers.
function keepFromPage(event) {
  if (!isSelectionModeEnabled) return false;
  // Our own banner stays usable.
  const node = event.target;
  if (node && node.closest && node.closest('[id^="clickster-"]')) return false;
  event.preventDefault();
  event.stopImmediatePropagation();
  return true;
}
["pointerdown", "mousedown", "pointerup", "mouseup", "dblclick"].forEach(
  (type) => window.addEventListener(type, keepFromPage, true)
);
window.addEventListener(
  "click",
  (event) => {
    if (keepFromPage(event)) pickHoveredElement();
  },
  true
);
["keydown", "keypress", "keyup"].forEach((type) =>
  window.addEventListener(
    type,
    (event) => {
      if (event.key !== "Enter" && event.key !== "Escape") return;
      if (!keepFromPage(event) || type !== "keyup") return;
      if (event.key === "Enter") {
        pickHoveredElement();
      } else {
        disableSelectionMode();
        notifyExtension({ clicksterDisarmOthers: true });
      }
    },
    true
  )
);

function pickHoveredElement() {
  if (!shouldNextClickSelectAnElement) return;

  // Additive: each selection adds a target to the list (removed individually
  // from the popup), rather than replacing the previous one. The point the user
  // clicked becomes the target's offset within the element.
  const picked = pickableAt(clientX, clientY);
  // Clear the hover border before the element's own look is recorded.
  removeHoverHighlight(lastHoveredElement);
  lastHoveredElement = null;
  addTarget(picked, {
    point: { x: clientX, y: clientY },
  });
  persistSite();

  disableSelectionMode();
  // The popup armed every frame in the tab; now that this one has the target,
  // tell the worker to disarm the others so a later click elsewhere doesn't
  // start an unintended selection (#13).
  notifyExtension({ clicksterDisarmOthers: true });
}

// Arrow keys nudge the active crosshair point for precise placement (#33):
// 1px, or 10px with Shift. Only while clicking is stopped, and not when typing.
const NUDGE_DELTAS = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};
document.addEventListener("keydown", (event) => {
  if (clicksterEnabled || isSelectionModeEnabled) return;
  const delta = NUDGE_DELTAS[event.key];
  if (!delta) return;
  if (!activeCrosshair || !activeCrosshair.ref || !activeCrosshair.ref.isConnected) {
    return;
  }
  const node = event.target;
  if (
    node &&
    (node.tagName === "INPUT" ||
      node.tagName === "TEXTAREA" ||
      node.isContentEditable)
  ) {
    return;
  }
  const rect = activeCrosshair.ref.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const step = event.shiftKey ? 10 : 1;
  activeCrosshair.offsetX = clamp01(
    activeCrosshair.offsetX + (delta[0] * step) / rect.width
  );
  activeCrosshair.offsetY = clamp01(
    activeCrosshair.offsetY + (delta[1] * step) / rect.height
  );
  positionMarker(activeCrosshair);
  persistSite();
  event.preventDefault();
});
// Null when no click is scheduled: paused, or waiting for its turn.
function nextClickMs(target, now) {
  if (!isActive(target)) return null;
  if (!clicksterEnabled) return target.intervalMs;
  if (sequenceEnabled) {
    const current = currentSequenceTarget();
    if (target !== current) return null;
    return Math.max(0, target.intervalMs - (now - sequenceSince));
  }
  return Math.max(0, target.intervalMs - (now - target.lastClickedAt));
}

function sendState() {
  const now = Date.now();
  browser.runtime.sendMessage({
    clicksterState: {
      enabled: clicksterEnabled,
      defaultIntervalSeconds: defaultIntervalMs / 1000,
      sequence: sequenceEnabled,
      stoppedByReload,
      targets: targets.map((t) => ({
        id: t.id,
        label: t.label,
        intervalSeconds: t.intervalMs / 1000,
        // A reload resets clickCount but not the run a limit counts against.
        clickCount: Math.max(t.clickCount, t.runCount),
        paused: t.paused,
        maxClicks: t.maxClicks,
        stopWhenGone: t.stopWhenGone,
        hasNextAlike: !!t.list,
        nextAlike: t.nextAlike,
        status: targetStatus(t),
        nextClickMs: nextClickMs(t, now),
      })),
    },
  });
}

function dismissResumeToast() {
  const existing = document.getElementById("clickster-resume-toast");
  if (existing) {
    existing.remove();
  }
}

// Set when a session resumed but none of its targets are on the page yet; the
// banner then waits until clicking really starts.
let resumeToastPending = false;

// Brief confirmation for the keyboard shortcut, which has no popup to show what
// happened.
function showNotice(text) {
  if (!document.body) return;
  const existing = document.getElementById("clickster-notice");
  if (existing) existing.remove();
  const notice = document.createElement("div");
  notice.id = "clickster-notice";
  notice.setAttribute("role", "status");
  notice.textContent = text;
  notice.style.cssText =
    "position:fixed;top:16px;right:16px;z-index:2147483647;max-width:320px;" +
    "padding:10px 14px;background:#160644;color:#f4f0ff;border:2px solid #b8fd33;" +
    "border-radius:10px;font-family:Helvetica,Arial,sans-serif;font-size:13px;" +
    "line-height:1.4;pointer-events:none;box-shadow:0 6px 24px rgba(0,0,0,0.4)";
  document.body.appendChild(notice);
  setTimeout(() => notice.remove(), 2500);
}

// Sticky on-page banner shown when clicking silently resumes after a reload,
// so it's never a mystery why a page is clicking itself. Stays until the user
// acts (it is not auto-dismissed).
function showResumeToast() {
  if (hideResumeToast) return;
  if (!document.body || document.getElementById("clickster-resume-toast")) {
    return;
  }

  const toast = document.createElement("div");
  toast.id = "clickster-resume-toast";
  toast.setAttribute("role", "status");
  toast.style.cssText =
    "position:fixed;bottom:16px;right:16px;z-index:2147483647;max-width:320px;" +
    "padding:14px 16px;background:#160644;color:#f4f0ff;border:2px solid #b8fd33;" +
    "border-radius:10px;font-family:Helvetica,Arial,sans-serif;font-size:13px;" +
    "line-height:1.4;box-shadow:0 6px 24px rgba(0,0,0,0.4)";

  const message = document.createElement("div");
  message.textContent = "Clickster is still auto-clicking on this page.";
  message.style.cssText = "margin-bottom:10px;font-weight:bold";

  const actions = document.createElement("div");
  actions.style.cssText = "display:flex;gap:8px;align-items:center";

  const stopButton = document.createElement("button");
  stopButton.id = "clickster-resume-toast-stop";
  stopButton.textContent = "Stop";
  stopButton.style.cssText =
    "background:#bf16ab;color:#fff;border:none;border-radius:5px;" +
    "padding:6px 12px;font-size:13px;cursor:pointer";
  stopButton.addEventListener("click", () => {
    stop();
  });

  const keepButton = document.createElement("button");
  keepButton.textContent = "Keep clicking";
  keepButton.style.cssText =
    "background:transparent;color:#cfc8f5;border:1px solid rgba(255,255,255,0.3);" +
    "border-radius:5px;padding:6px 12px;font-size:13px;cursor:pointer";
  keepButton.addEventListener("click", dismissResumeToast);

  const hideLink = document.createElement("a");
  hideLink.textContent = "Don't show again";
  hideLink.href = "#";
  hideLink.style.cssText =
    "color:#9189c0;font-size:12px;margin-left:auto;text-decoration:underline;cursor:pointer";
  hideLink.addEventListener("click", (event) => {
    event.preventDefault();
    hideResumeToast = true;
    persistSite();
    dismissResumeToast();
  });

  actions.appendChild(stopButton);
  actions.appendChild(keepButton);
  actions.appendChild(hideLink);
  toast.appendChild(message);
  toast.appendChild(actions);
  document.body.appendChild(toast);
}

// Re-resolve persisted target selectors against this page and add them back.
// This is what makes clicking survive a reload (issue #11).
function restoreTargetsFrom(stored) {
  (stored || []).forEach((entry) => {
    // Tolerate the older format, which stored bare selector strings.
    const selector = typeof entry === "string" ? entry : entry.selector;
    if (!selector) return;
    const intervalMs =
      typeof entry === "object" && entry.intervalMs
        ? entry.intervalMs
        : defaultIntervalMs;
    const paused = typeof entry === "object" ? !!entry.paused : false;
    const offsetX = typeof entry === "object" ? entry.offsetX : undefined;
    const offsetY = typeof entry === "object" ? entry.offsetY : undefined;
    const label = typeof entry === "object" ? entry.label : undefined;
    const options = {
      ...(typeof entry === "object" ? entry : {}),
      ...{ selector, label, intervalMs, paused, offsetX, offsetY },
    };
    let matches;
    try {
      matches = deepQueryAll(selector).filter((el) => looksLike(el, options));
    } catch (e) {
      return; // The selector doesn't parse; it can never match.
    }
    if (matches.length) {
      matches.forEach((element) => addTarget(element, options));
    } else {
      // Not here (yet): keep it, so a late-loading page still gets clicked and
      // the popup can say it's missing.
      addTarget(null, options);
    }
  });
}

// Read legacy page-localStorage state (pre-#14 installs), to migrate once.
function legacySiteState() {
  let legacyTargets = [];
  const raw = lsGet("clicksterTargets");
  if (raw) {
    try {
      legacyTargets = JSON.parse(raw);
    } catch (e) {
      legacyTargets = [];
    }
  }
  if (legacyTargets.length === 0) {
    const cachedQuery = lsGet("clicksterQuery");
    if (cachedQuery) {
      legacyTargets = cachedQuery.split("\n").filter(Boolean);
    }
  }
  return {
    enabled: lsGet("clicksterEnabled") === "true",
    hideResumeToast: lsGet("clicksterHideResumeToast") === "true",
    targets: legacyTargets,
  };
}

// Hydrate settings from storage.local (migrating legacy localStorage on first
// run), restore this page's targets, and resume clicking if it was running.
function isOnPage(entry) {
  try {
    return (
      deepQueryAll(typeof entry === "string" ? entry : entry.selector).length >
      0
    );
  } catch (e) {
    return false;
  }
}

// True until the next Start: it was running, but a reload stopped it.
let stoppedByReload = false;

async function init() {
  const data = await storageGet([DEFAULT_KEY, SITE_KEY, ORIGIN_KEY]);

  defaultIntervalMs =
    Number(data[DEFAULT_KEY]) ||
    Number(lsGet("clicksterDefaultIntervalMs")) ||
    DEFAULT_INTERVAL_MS;

  let site = data[SITE_KEY];
  const migrated = !site;
  if (migrated) {
    site = legacySiteState();
    if (!isTopFrame && data[ORIGIN_KEY]) {
      // Before 2.1 frames shared the origin's record; take over the targets
      // that are in this frame and leave the rest to the top page.
      site = {
        ...data[ORIGIN_KEY],
        targets: (data[ORIGIN_KEY].targets || []).filter(isOnPage),
      };
    }
  }

  // Set by the worker when a reload removed this script (see ensureInjected).
  stoppedByReload = !!site.enabled && !!window.clicksterWoken;
  clicksterEnabled = !!site.enabled && !stoppedByReload;
  hideResumeToast = !!site.hideResumeToast;
  sequenceEnabled = !!site.sequence;
  restoreTargetsFrom(site.targets);
  const step = targets[site.sequenceIndex] || targets[0];
  setSequenceStep(step ? step.id : null);

  // Persist the global default and, on first run, the migrated site record.
  storageSet({ [DEFAULT_KEY]: defaultIntervalMs });
  if ((migrated && targets.length) || stoppedByReload) persistSite();

  if (targets.length > 0) {
    startClicking();
    if (clicksterEnabled) {
      if (targets.some((t) => t.ref)) showResumeToast();
      else resumeToastPending = true;
    }
  }
}

function handleMessage(message) {
  if (message === "GET_STATE") {
    sendState();
  } else if (message === "REPORT_STATUS") {
    // The worker lost track of this tab (e.g. an in-page navigation).
    reportStatus(true);
  } else if (message === "SELECT_ELEMENT_CLICKED") {
    enableSelectionMode();
  } else if (message === "STOP_SELECTION_MODE") {
    // Another frame in this tab completed the selection — disarm this one.
    disableSelectionMode();
  } else if (message === "START_CLICKING") {
    start();
  } else if (message === "STOP_CLICKING") {
    stop();
  } else if (message && message.notice !== undefined) {
    if (isTopFrame) showNotice(message.notice);
  } else if (message && message.setSequence !== undefined) {
    setSequenceEnabled(message.setSequence);
  } else if (message && message.moveTarget) {
    moveTarget(message.moveTarget.id, message.moveTarget.delta);
  } else if (message && message.removeTargetId !== undefined) {
    removeTarget(message.removeTargetId);
  } else if (message && message.setTargetInterval) {
    setTargetInterval(
      message.setTargetInterval.id,
      message.setTargetInterval.seconds
    );
  } else if (message && message.setTargetLimits) {
    setTargetLimits(message.setTargetLimits.id, message.setTargetLimits);
  } else if (message && message.setDefaultInterval) {
    setDefaultInterval(message.setDefaultInterval.seconds);
  } else if (message && message.pauseTarget) {
    setTargetPaused(message.pauseTarget.id, message.pauseTarget.paused);
  } else if (message && message.showTargetId !== undefined) {
    showTarget(message.showTargetId);
  }
}

// Messages that arrive while settings are still loading wait for them;
// otherwise a Start sent right after injection would be undone by init().
let initialized = false;
const initDone = init().then(() => {
  initialized = true;
});

browser.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (message === "PING") {
    // Reachability probe (the background worker uses it to avoid injecting a
    // second copy of this script into a tab that already has one).
    if (sendResponse) sendResponse(true);
  } else if (initialized) {
    handleMessage(message);
  } else {
    initDone.then(() => handleMessage(message));
  }
});
