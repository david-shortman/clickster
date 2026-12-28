import { afterEach, describe, expect, it, vi } from "vitest";
import { flushMicrotasks, loadScript } from "./helpers.js";

const TAB = 99;

/**
 * Minimal Chrome MV3 API mock for background.js. `granted` controls whether the
 * all-sites host permission is held; `present` controls whether a content
 * script already answers PING in the active tab; `registered` seeds an existing
 * dynamic registration.
 */
function installChromeMock({ granted = true, present = false, registered = [] } = {}) {
  const chrome = {
    runtime: {
      lastError: null,
      onMessage: { addListener: vi.fn() },
      onStartup: { addListener: vi.fn() },
      onInstalled: { addListener: vi.fn() },
    },
    permissions: {
      contains: vi.fn((opts, cb) => cb(granted)),
      onAdded: { addListener: vi.fn() },
    },
    scripting: {
      getRegisteredContentScripts: vi.fn().mockResolvedValue(registered),
      registerContentScripts: vi.fn().mockResolvedValue(undefined),
      executeScript: vi.fn().mockResolvedValue(undefined),
    },
    tabs: {
      query: vi.fn((q, cb) => cb([{ id: TAB }])),
      sendMessage: vi.fn((tabId, msg, cb) => {
        chrome.runtime.lastError =
          msg === "PING" && !present ? { message: "no receiver" } : null;
        if (cb) cb(msg === "PING" && present ? true : undefined);
        chrome.runtime.lastError = null;
      }),
    },
  };
  delete globalThis.browser;
  delete window.browser;
  globalThis.chrome = chrome;
  return chrome;
}

/** Load background.js and return the registered onMessage listener. */
function loadBackground() {
  loadScript("background.js");
  return globalThis.chrome.runtime.onMessage.addListener.mock.calls[0][0];
}

afterEach(() => {
  delete globalThis.chrome;
});

describe("clickster background worker (Chrome MV3)", () => {
  it("on arm: registers, injects, and arms the active tab", async () => {
    const chrome = installChromeMock({ granted: true, present: false });
    const onMessage = loadBackground();

    const sendResponse = vi.fn();
    const keepOpen = onMessage({ clicksterArm: true }, {}, sendResponse);
    expect(keepOpen).toBe(true); // async response channel stays open
    await flushMicrotasks();

    expect(chrome.scripting.registerContentScripts).toHaveBeenCalledTimes(1);
    expect(chrome.scripting.registerContentScripts.mock.calls[0][0][0]).toMatchObject(
      { id: "clickster", matches: ["*://*/*"], js: ["clickster.js"] }
    );
    expect(chrome.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: TAB, allFrames: true },
      files: ["clickster.js"],
    });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      TAB,
      "SELECT_ELEMENT_CLICKED",
      expect.any(Function)
    );
    expect(sendResponse).toHaveBeenCalledWith(true);
  });

  it("does not re-inject when the content script already answers", async () => {
    const chrome = installChromeMock({ granted: true, present: true });
    const onMessage = loadBackground();

    onMessage({ clicksterArm: true }, {}, vi.fn());
    await flushMicrotasks();

    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      TAB,
      "SELECT_ELEMENT_CLICKED",
      expect.any(Function)
    );
  });

  it("injects in Safari, where a tab with no listener answers undefined", async () => {
    const chrome = installChromeMock({ granted: true });
    chrome.tabs.sendMessage = vi.fn((tabId, msg, cb) => cb && cb(undefined));
    const onMessage = loadBackground();

    onMessage({ clicksterArm: true }, {}, vi.fn());
    await flushMicrotasks();

    expect(chrome.scripting.executeScript).toHaveBeenCalledWith(
      expect.objectContaining({ files: ["clickster.js"] })
    );
  });

  it("on popup open: brings the script back, told to stay stopped", async () => {
    const chrome = installChromeMock({ granted: false, present: false });
    const onMessage = loadBackground();
    const sendResponse = vi.fn();
    onMessage({ clicksterWake: true }, {}, sendResponse);
    await flushMicrotasks();

    const [flag, script] = chrome.scripting.executeScript.mock.calls.map((c) => c[0]);
    flag.func();
    expect(window.clicksterWoken).toBe(true);
    delete window.clicksterWoken;
    expect(script.files).toEqual(["clickster.js"]);
    expect(sendResponse).toHaveBeenCalledWith(true);
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalledWith(
      TAB,
      "SELECT_ELEMENT_CLICKED",
      expect.any(Function)
    );
  });

  it("does not register a duplicate content script", async () => {
    const chrome = installChromeMock({
      granted: true,
      registered: [{ id: "clickster" }],
    });
    const onMessage = loadBackground();

    onMessage({ clicksterArm: true }, {}, vi.fn());
    await flushMicrotasks();

    expect(chrome.scripting.registerContentScripts).not.toHaveBeenCalled();
  });

  it("honors an explicit target tab id (E2E hook)", async () => {
    const chrome = installChromeMock({ granted: true, present: false });
    const onMessage = loadBackground();

    onMessage({ clicksterArm: true, tabId: 5 }, {}, vi.fn());
    await flushMicrotasks();

    expect(chrome.tabs.query).not.toHaveBeenCalled(); // didn't fall back to active tab
    expect(chrome.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: 5, allFrames: true },
      files: ["clickster.js"],
    });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      5,
      "SELECT_ELEMENT_CLICKED",
      expect.any(Function)
    );
  });

  it("skips registration when host access has not been granted", async () => {
    const chrome = installChromeMock({ granted: false, present: false });
    const onMessage = loadBackground();

    onMessage({ clicksterArm: true }, {}, vi.fn());
    await flushMicrotasks();

    // No broad access yet: don't register a persistent script, but still inject
    // the current tab (works under activeTab) so this page clicks.
    expect(chrome.scripting.registerContentScripts).not.toHaveBeenCalled();
    expect(chrome.scripting.executeScript).toHaveBeenCalled();
  });
});

describe("badge and shortcut", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 5));

  function setup(options) {
    const chrome = installChromeMock({ present: true, ...options });
    const store = {};
    chrome.storage = {
      session: {
        get: vi.fn((key, cb) => cb({ [key]: store[key] })),
        set: vi.fn(async (o) => void Object.assign(store, structuredClone(o))),
        remove: vi.fn(async (key) => void delete store[key]),
      },
    };
    chrome.action = {
      setBadgeText: vi.fn(),
      setBadgeBackgroundColor: vi.fn(),
      setBadgeTextColor: vi.fn(),
      setTitle: vi.fn(),
    };
    chrome.commands = { onCommand: { addListener: vi.fn() } };
    chrome.tabs.onUpdated = { addListener: vi.fn() };
    chrome.tabs.onRemoved = { addListener: vi.fn() };
    const listener = loadBackground();
    return {
      chrome,
      store,
      report: (frameId, status) =>
        listener({ clicksterStatus: status }, { tab: { id: TAB }, frameId }),
      press: () =>
        chrome.commands.onCommand.addListener.mock.calls[0][0]("toggle-clicking"),
      badge: () => chrome.action.setBadgeText.mock.calls.at(-1)?.[0],
      sent: () => chrome.tabs.sendMessage.mock.calls.map((c) => c[1]),
    };
  }

  it("shows ON, ! and nothing, summed over frames that report together", async () => {
    const t = setup();
    t.report(0, { running: false, targets: 0 });
    t.report(4, { running: true, targets: 2 });
    await flush();
    expect(t.badge()).toEqual({ text: "ON", tabId: TAB });
    t.report(4, { running: true, targets: 2, problem: true });
    await flush();
    expect(t.badge().text).toBe("!");
    t.report(4, { running: false, targets: 2 });
    await flush();
    expect(t.badge().text).toBe("");
  });

  it("forgets the old page's frames on navigation and asks for fresh status", async () => {
    const t = setup();
    t.report(0, { running: true, targets: 1 });
    await flush();
    t.chrome.tabs.onUpdated.addListener.mock.calls[0][0](TAB, { status: "loading" });
    await flush();
    expect(t.badge().text).toBe("");
    expect(t.store).toEqual({});
    expect(t.sent()).toContain("REPORT_STATUS");
  });

  it("the shortcut starts, then stops", async () => {
    const t = setup();
    t.report(0, { running: false, targets: 1 });
    t.press();
    await flush();
    expect(t.sent()).toContain("START_CLICKING");
    t.report(0, { running: true, targets: 1 });
    t.press();
    await flush();
    expect(t.sent()).toContain("STOP_CLICKING");
  });

  it("the shortcut explains itself when there is nothing to click", async () => {
    const t = setup();
    t.press();
    await flush();
    expect(t.sent()).not.toContain("START_CLICKING");
    expect(t.sent().at(-1).notice).toMatch(/No targets/);
  });

  it("does not register a second content script in manifest-injected builds", async () => {
    const chrome = installChromeMock();
    chrome.runtime.getManifest = () => ({ content_scripts: [{}] });
    loadBackground();
    await chrome.runtime.onStartup.addListener.mock.calls[0][0]();
    expect(chrome.scripting.registerContentScripts).not.toHaveBeenCalled();
  });
});
