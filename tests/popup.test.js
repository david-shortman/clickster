import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  flushMicrotasks,
  installBrowserMock,
  loadScript,
  readPopupHtml,
} from "./helpers.js";

const TAB_ID = 7;

function makeTarget(overrides = {}) {
  return {
    id: 3,
    label: "Harvest",
    intervalSeconds: 1,
    clickCount: 0,
    paused: false,
    nextClickMs: 500,
    ...overrides,
  };
}

const hidden = (id) =>
  document.getElementById(id).classList.contains("hidden");

describe("clickster popup", () => {
  let browser;

  beforeEach(async () => {
    // Fake timers so popup.js's GET_STATE poll (setInterval) is a fake timer we
    // clear after each test, instead of a real timer that leaks across files
    // and fires after the mocks are torn down.
    vi.useFakeTimers();
    document.body.innerHTML = readPopupHtml();
    window.close = vi.fn();
    browser = installBrowserMock({ activeTabId: TAB_ID });
    loadScript("popup/popup.js");
    await flushMicrotasks();
    browser.tabs.sendMessage.mockClear();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  function emitState(state) {
    browser.emit({ clicksterState: state });
  }

  it("requests state from the active tab on open", async () => {
    browser.tabs.sendMessage.mockClear();
    loadScript("popup/popup.js");
    await flushMicrotasks();
    expect(browser.tabs.sendMessage.mock.calls).toContainEqual([
      TAB_ID,
      "GET_STATE",
    ]);
  });

  it("shows only the Select button when there are no targets", () => {
    emitState({ enabled: false, targets: [] });
    expect(hidden("empty-state")).toBe(false);
    expect(hidden("active-actions")).toBe(true);
    expect(hidden("running-badge")).toBe(true);
    expect(document.getElementById("targets-list").children).toHaveLength(0);
  });

  it("renders a row per target with label, count and countdown", () => {
    emitState({
      enabled: true,
      targets: [makeTarget({ clickCount: 5, nextClickMs: 600 })],
    });
    const rows = document.getElementById("targets-list").children;
    expect(rows).toHaveLength(1);
    expect(rows[0].querySelector(".target-label").textContent).toBe("Harvest");
    expect(rows[0].querySelector(".count").textContent).toContain("5");
    expect(rows[0].querySelector(".countdown").textContent).toContain(
      "next in"
    );
    expect(rows[0].querySelector(".freq-input").value).toBe("1");
    expect(hidden("empty-state")).toBe(true);
  });

  it("warns about background tabs while running, in Chrome only", () => {
    emitState({ enabled: true, targets: [makeTarget()] });
    expect(hidden("background-note")).toBe(true);

    let listener;
    delete window.browser;
    globalThis.chrome = {
      runtime: {
        lastError: null,
        sendMessage: vi.fn(),
        onMessage: { addListener: (l) => (listener = l) },
      },
      tabs: { query: vi.fn(), sendMessage: vi.fn() },
    };
    try {
      document.body.innerHTML = readPopupHtml();
      loadScript("popup/popup.js");
      const emit = (enabled) =>
        listener({ clicksterState: { enabled, targets: [makeTarget()] } });
      emit(true);
      expect(hidden("background-note")).toBe(false);
      emit(false);
      expect(hidden("background-note")).toBe(true);
    } finally {
      delete globalThis.chrome;
    }
  });

  it("says why it stopped after a reload", () => {
    emitState({ enabled: false, stoppedByReload: true, targets: [makeTarget()] });
    expect(hidden("reload-note")).toBe(false);
    emitState({ enabled: true, stoppedByReload: false, targets: [makeTarget()] });
    expect(hidden("reload-note")).toBe(true);
  });

  it("offers the next row only where there is one", () => {
    emitState({ enabled: false, targets: [makeTarget({ hasNextAlike: true, id: 3 })] });
    const alike = document.querySelector(".alike");
    expect(alike.classList.contains("hidden")).toBe(false);
    alike.querySelector("input").click();
    emitState({ enabled: false, targets: [makeTarget({ id: 4 })] });
    expect(document.querySelector(".alike").classList.contains("hidden")).toBe(true);
  });

  it("doesn't count down while stopped, and says 1 click", () => {
    emitState({
      enabled: false,
      targets: [makeTarget({ clickCount: 1, nextClickMs: 1000 })],
    });
    const row = document.querySelector(".target");
    expect(row.querySelector(".countdown").textContent).toBe("ready");
    expect(row.querySelector(".count").textContent).toBe("1 click");
  });

  it("does not render the CSS selector anywhere", () => {
    emitState({
      enabled: true,
      targets: [makeTarget({ label: "Harvest", selector: "#harvest" })],
    });
    expect(document.getElementById("targets-list").textContent).not.toContain(
      "#harvest"
    );
  });

  it("shows a paused target's state", () => {
    emitState({
      enabled: true,
      targets: [makeTarget({ paused: true, nextClickMs: null })],
    });
    const row = document.querySelector(".target");
    expect(row.querySelector(".countdown").textContent).toBe("paused");
    expect(row.querySelector(".pause-btn").getAttribute("aria-label")).toBe(
      "Resume"
    );
  });

  it("toggles the running badge and Start/Stop with enabled state", () => {
    emitState({ enabled: true, targets: [makeTarget()] });
    expect(hidden("running-badge")).toBe(false);
    expect(hidden("start-btn")).toBe(true);
    expect(hidden("stop-btn")).toBe(false);

    emitState({ enabled: false, targets: [makeTarget()] });
    expect(hidden("running-badge")).toBe(true);
    expect(hidden("start-btn")).toBe(false);
    expect(hidden("stop-btn")).toBe(true);
  });

  it("sends START_CLICKING on Start and STOP_CLICKING on Stop", async () => {
    emitState({ enabled: false, targets: [makeTarget()] });
    document.getElementById("start-btn").click();
    await flushMicrotasks();
    expect(browser.tabs.sendMessage.mock.calls).toContainEqual([
      TAB_ID,
      "START_CLICKING",
    ]);

    emitState({ enabled: true, targets: [makeTarget()] });
    document.getElementById("stop-btn").click();
    await flushMicrotasks();
    expect(browser.tabs.sendMessage.mock.calls).toContainEqual([
      TAB_ID,
      "STOP_CLICKING",
    ]);
  });

  it("arms selection and closes on Select an element", async () => {
    document.getElementById("select-element-btn").click();
    await flushMicrotasks();
    expect(browser.tabs.sendMessage.mock.calls).toContainEqual([
      TAB_ID,
      "SELECT_ELEMENT_CLICKED",
    ]);
    expect(window.close).toHaveBeenCalled();
  });

  it("arms selection on Add another target", async () => {
    emitState({ enabled: false, targets: [makeTarget()] });
    document.getElementById("add-target-btn").click();
    await flushMicrotasks();
    expect(browser.tabs.sendMessage.mock.calls).toContainEqual([
      TAB_ID,
      "SELECT_ELEMENT_CLICKED",
    ]);
  });

  it("requests host access then hands off to the background worker (narrow build)", async () => {
    document.body.innerHTML = readPopupHtml();
    window.close = vi.fn();
    const narrow = installBrowserMock({ activeTabId: TAB_ID, permissions: true });
    narrow.runtime.sendMessage = vi.fn().mockResolvedValue(true); // worker acks
    loadScript("popup/popup.js");
    await flushMicrotasks();
    narrow.tabs.sendMessage.mockClear();

    document.getElementById("select-element-btn").click();
    await flushMicrotasks();

    expect(narrow.permissions.request).toHaveBeenCalledWith({
      origins: ["*://*/*"],
    });
    expect(narrow.runtime.sendMessage).toHaveBeenCalledWith({
      clicksterArm: true,
    });
    // Worker handled injection+arm, so the popup doesn't also poke the page.
    expect(narrow.tabs.sendMessage).not.toHaveBeenCalledWith(
      TAB_ID,
      "SELECT_ELEMENT_CLICKED"
    );
    expect(window.close).toHaveBeenCalled();
  });

  it("arms the page directly when no background worker answers (broad build)", async () => {
    document.body.innerHTML = readPopupHtml();
    window.close = vi.fn();
    const broad = installBrowserMock({ activeTabId: TAB_ID });
    broad.runtime.sendMessage = vi.fn().mockRejectedValue(new Error("no worker"));
    loadScript("popup/popup.js");
    await flushMicrotasks();
    broad.tabs.sendMessage.mockClear();

    document.getElementById("select-element-btn").click();
    await flushMicrotasks();

    expect(broad.tabs.sendMessage).toHaveBeenCalledWith(
      TAB_ID,
      "SELECT_ELEMENT_CLICKED"
    );
    expect(window.close).toHaveBeenCalled();
  });

  it("toggles the settings panel with the gear button", () => {
    expect(hidden("settings")).toBe(true);
    document.getElementById("settings-btn").click();
    expect(hidden("settings")).toBe(false);
    document.getElementById("settings-btn").click();
    expect(hidden("settings")).toBe(true);
  });

  it("sends the new default rate when the settings input changes (#7)", async () => {
    const input = document.getElementById("default-interval");
    input.value = "4";
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await flushMicrotasks();
    expect(browser.tabs.sendMessage.mock.calls).toContainEqual([
      TAB_ID,
      { setDefaultInterval: { seconds: "4" } },
    ]);
  });

  it("reflects the stored default rate in the settings input (#7)", () => {
    emitState({ enabled: false, targets: [], defaultIntervalSeconds: 6 });
    expect(document.getElementById("default-interval").value).toBe("6");
  });

  it("merges target states reported by multiple frames (#13)", () => {
    // Top frame: one target, not running.
    browser.emit(
      {
        clicksterState: {
          enabled: false,
          defaultIntervalSeconds: 1,
          targets: [makeTarget({ id: 100, label: "Top" })],
        },
      },
      { frameId: 0 }
    );
    // An iframe: another target, and it's running.
    browser.emit(
      {
        clicksterState: {
          enabled: true,
          defaultIntervalSeconds: 1,
          targets: [makeTarget({ id: 200, label: "In frame" })],
        },
      },
      { frameId: 1 }
    );

    const rows = document.getElementById("targets-list").children;
    expect(rows).toHaveLength(2);
    const labels = [...rows].map((r) => r.querySelector(".target-label").textContent);
    expect(labels).toEqual(["Top", "In frame"]);
    // Running in any frame => the popup shows running and the Stop button.
    expect(hidden("running-badge")).toBe(false);
    expect(hidden("stop-btn")).toBe(false);
  });

  it("sends removeTargetId when a row's remove button is clicked", async () => {
    emitState({ enabled: true, targets: [makeTarget({ id: 9 })] });
    document.querySelector(".remove-btn").click();
    await flushMicrotasks();
    expect(browser.tabs.sendMessage.mock.calls).toContainEqual([
      TAB_ID,
      { removeTargetId: 9 },
    ]);
  });

  it("sends pauseTarget when the pause button is clicked", async () => {
    emitState({ enabled: true, targets: [makeTarget({ id: 9, paused: false })] });
    document.querySelector(".pause-btn").click();
    await flushMicrotasks();
    expect(browser.tabs.sendMessage.mock.calls).toContainEqual([
      TAB_ID,
      { pauseTarget: { id: 9, paused: true } },
    ]);
  });

  it("sends showTargetId when the eye button is clicked", async () => {
    emitState({ enabled: true, targets: [makeTarget({ id: 9 })] });
    document.querySelector(".show-btn").click();
    await flushMicrotasks();
    expect(browser.tabs.sendMessage.mock.calls).toContainEqual([
      TAB_ID,
      { showTargetId: 9 },
    ]);
  });

  it("sends setTargetInterval when the frequency changes", async () => {
    emitState({ enabled: true, targets: [makeTarget({ id: 9 })] });
    const input = document.querySelector(".freq-input");
    input.value = "5";
    input.dispatchEvent(new Event("change"));
    await flushMicrotasks();
    expect(browser.tabs.sendMessage.mock.calls).toContainEqual([
      TAB_ID,
      { setTargetInterval: { id: 9, seconds: "5" } },
    ]);
  });

  it("rebuilds rows only when the target set changes", () => {
    emitState({ enabled: true, targets: [makeTarget({ id: 9 })] });
    const firstRow = document.querySelector(".target");
    emitState({
      enabled: true,
      targets: [makeTarget({ id: 9, clickCount: 12 })],
    });
    expect(document.querySelector(".target")).toBe(firstRow); // same node, updated
    expect(firstRow.querySelector(".count").textContent).toContain("12");
  });

  it("says why a target isn't being clicked", () => {
    emitState({
      enabled: true,
      targets: [
        makeTarget({ id: 1, status: "missing" }),
        makeTarget({ id: 2, status: "blocked" }),
      ],
    });
    const text = [...document.querySelectorAll(".countdown")].map((e) => e.textContent);
    expect(text).toEqual(["not found on this page", "covered by something"]);
  });

  it("sets stop limits, and a finished target can be run again", async () => {
    emitState({ enabled: true, targets: [makeTarget({ maxClicks: 5, status: "done" })] });
    expect(document.querySelector(".countdown").textContent).toBe("finished");
    const max = document.querySelector(".max-input");
    expect(max.value).toBe("5");
    max.value = "9";
    max.dispatchEvent(new Event("change"));
    document.querySelector(".gone-input").click();
    document.querySelector(".pause-btn").click();
    await flushMicrotasks();
    const sent = browser.tabs.sendMessage.mock.calls.map((c) => c[1]);
    expect(sent).toContainEqual({ setTargetLimits: { id: 3, maxClicks: "9" } });
    expect(sent).toContainEqual({ setTargetLimits: { id: 3, stopWhenGone: true } });
    expect(sent).toContainEqual({ pauseTarget: { id: 3, paused: false } });
  });

  it("offers a sequence with two targets, numbers the steps and reorders", async () => {
    emitState({ enabled: false, targets: [makeTarget({ id: 1 })] });
    expect(hidden("sequence-row")).toBe(true);
    const targets = [makeTarget({ id: 1 }), makeTarget({ id: 2 })];
    emitState({ enabled: false, targets });
    expect(hidden("sequence-row")).toBe(false);
    document.getElementById("sequence-toggle").click();
    await flushMicrotasks();
    expect(browser.tabs.sendMessage).toHaveBeenCalledWith(TAB_ID, { setSequence: true });

    emitState({ enabled: false, sequence: true, targets });
    expect([...document.querySelectorAll(".step")].map((e) => e.textContent)).toEqual(["1", "2"]);
    document.querySelectorAll(".up-btn")[1].click();
    await flushMicrotasks();
    expect(browser.tabs.sendMessage).toHaveBeenCalledWith(TAB_ID, {
      moveTarget: { id: 2, delta: -1 },
    });
  });
});

describe("clickster popup e2e hook", () => {
  it("pins messaging to the tab named by ?tabId instead of querying", async () => {
    window.history.replaceState(null, "", "/popup.html?tabId=42");
    try {
      document.body.innerHTML = readPopupHtml();
      window.close = vi.fn();
      const browser = installBrowserMock({ activeTabId: TAB_ID });
      loadScript("popup/popup.js");
      await flushMicrotasks();

      expect(browser.tabs.query).not.toHaveBeenCalled();
      expect(browser.tabs.sendMessage.mock.calls).toContainEqual([
        42,
        "GET_STATE",
      ]);
    } finally {
      window.history.replaceState(null, "", "/popup.html");
    }
  });
});
