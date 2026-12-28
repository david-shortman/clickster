import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { By, Key, until } from "selenium-webdriver";
import {
  BROWSER,
  buildDriver,
  findTabIdByUrl,
  navigateTo,
  popupUrl,
  waitForContentScript,
} from "./driver.js";
import { fixtureUrl, startFixtureServer } from "./server.js";

let server;
let driver;
let pageHandle;
let tabId;

/** Open the popup page in a new tab, pinned to the page-under-test's tab. */
async function openPopup(query = `?tabId=${tabId}`) {
  await driver.switchTo().newWindow("tab");
  await navigateTo(driver, popupUrl(query), By.id("select-element-btn"));
  return driver.getWindowHandle();
}

/** Close the current (popup) tab and switch back to the page under test. */
async function closePopup() {
  await driver.close();
  await driver.switchTo().window(pageHandle);
}

/**
 * Wipe persisted state so each test starts clean. Settings now live in
 * browser.storage.local (#14), which survives reloads — and survives into the
 * next test if not cleared — so clear it from an extension page. Also clear the
 * page's localStorage for older builds / leftovers.
 */
async function clearPersistedState() {
  await driver.switchTo().newWindow("tab");
  await navigateTo(driver, popupUrl(), By.id("select-element-btn"));
  await driver.executeAsyncScript(
    `const done = arguments[arguments.length - 1];
     const api = window.browser || window.chrome;
     Promise.resolve(api.storage.local.clear()).then(() => done(), () => done());`
  );
  await driver.close();
  await driver.switchTo().window(pageHandle);
  try {
    await driver.executeScript("localStorage.clear();");
  } catch (e) {
    // no page with localStorage yet
  }
}

async function loadFixturePage() {
  await clearPersistedState();
  await navigateTo(driver, fixtureUrl("counter.html"), By.id("one"));
  await openPopup();
  if (tabId === undefined) {
    tabId = await findTabIdByUrl(driver, "counter.html");
    expect(tabId).not.toBeNull();
  }
  await waitForContentScript(driver, tabId);
  await closePopup();
}

/** Reload the page-under-test without clearing state or touching the popup. */
async function reloadFixturePage() {
  await driver.switchTo().window(pageHandle);
  await navigateTo(driver, fixtureUrl("counter.html"), By.id("one"));
}

async function readCount(spanId) {
  const span = await driver.findElement(By.id(spanId));
  return Number(await span.getText());
}

async function styleOf(elementId) {
  const el = await driver.findElement(By.id(elementId));
  return (await el.getAttribute("style")) ?? "";
}

/** The selected-target highlight is the rainbow box-shadow ring (#b827fc). */
function isSelected(style) {
  return style.includes("box-shadow") && style.includes("rgb(184, 39, 252)");
}

/** Poll until an element is (or is not) showing the selected highlight. */
async function waitForSelected(elementId, selected = true, timeoutMs = 5000) {
  await driver.wait(
    async () => isSelected(await styleOf(elementId)) === selected,
    timeoutMs,
    `#${elementId} expected selected=${selected}`
  );
}

/** In the open popup tab: wait for state sync, then press a popup button. */
async function clickPopupButton(buttonId) {
  const button = await driver.wait(
    until.elementLocated(By.id(buttonId)),
    5000
  );
  await driver.wait(until.elementIsVisible(button), 5000);
  await button.click();
}


/**
 * Arm selection mode from the popup, then hover the target on the page and
 * click it with a real pointer (exercising the page's elementFromPoint).
 * Leaves the driver focused on the page-under-test.
 */
async function selectTargetByPointer(elementId) {
  await openPopup();
  await (await armSelectionButton()).click();
  await driver.switchTo().window(pageHandle);
  const target = await driver.findElement(By.id(elementId));
  // Nudge to a neutral spot first: Selenium emits no mousemove when the
  // pointer is already at the destination (e.g. re-selecting the element it
  // last sat on), and the content script arms selection on mousemove.
  await driver.actions().move({ x: 5, y: 5 }).perform();
  await driver.actions().move({ origin: target }).perform();
  await driver.actions().click().perform();
}

/**
 * Wait for the popup to render its current state, then return whichever
 * selection-arming button is visible: "Select an element" (empty) or "Add
 * another target" (when targets already exist).
 */
async function armSelectionButton() {
  return driver.wait(async () => {
    for (const id of ["add-target-btn", "select-element-btn"]) {
      const el = await driver.findElement(By.id(id));
      if (await el.isDisplayed()) return el;
    }
    return null;
  }, 5000);
}

/** Wait for the popup to render the expected number of target rows. */
async function waitForRows(count) {
  await driver.wait(
    async () => (await driver.findElements(By.css(".target"))).length === count,
    5000,
    `expected ${count} target rows`
  );
  return driver.findElements(By.css(".target"));
}

beforeAll(async () => {
  server = await startFixtureServer();
  driver = await buildDriver();
  pageHandle = await driver.getWindowHandle();
}, 180000);

afterAll(async () => {
  if (driver) await driver.quit();
  if (server) server.close();
});

describe(`clickster in ${BROWSER}`, () => {
  it("selects an element, clicks it, and stops", async () => {
    await loadFixturePage();
    await selectTargetByPointer("one");
    await waitForSelected("one", true);

    // Default 1s rate; just press Start.
    await openPopup();
    await clickPopupButton("start-btn");
    await closePopup();
    await driver.wait(async () => (await readCount("count-one")) >= 2, 6000);

    // Each click plays a pulse animation on the element (Web Animations API).
    await driver.wait(
      async () =>
        (await driver.executeScript(
          "var el = document.getElementById('one');" +
            "return el.getAnimations ? el.getAnimations().length : 0;"
        )) > 0,
      6000,
      "click did not animate"
    );

    // Stop halts clicking.
    await openPopup();
    await clickPopupButton("stop-btn");
    await closePopup();
    const afterStop = await readCount("count-one");
    await driver.sleep(2000);
    expect(await readCount("count-one")).toBe(afterStop);
  }, 90000);

  it("adds multiple targets and clicks each (additive selection)", async () => {
    await loadFixturePage();
    await selectTargetByPointer("one");
    await selectTargetByPointer("two");

    await openPopup();
    await waitForRows(2);
    await clickPopupButton("start-btn");
    await closePopup();

    await driver.wait(async () => (await readCount("count-one")) >= 2, 6000);
    await driver.wait(async () => (await readCount("count-two")) >= 2, 6000);
  }, 90000);

  it("pauses and resumes an individual target", async () => {
    await loadFixturePage();
    await selectTargetByPointer("one");
    await selectTargetByPointer("two");

    await openPopup();
    let rows = await waitForRows(2);
    await rows[0].findElement(By.css(".pause-btn")).click(); // pause "one"
    await clickPopupButton("start-btn");
    await closePopup();

    await driver.wait(async () => (await readCount("count-two")) >= 2, 6000);
    const onePaused = await readCount("count-one");
    await driver.sleep(1500);
    expect(await readCount("count-one")).toBe(onePaused); // stayed put

    await openPopup();
    rows = await waitForRows(2);
    await rows[0].findElement(By.css(".pause-btn")).click(); // resume "one"
    await closePopup();
    await driver.wait(
      async () => (await readCount("count-one")) > onePaused,
      6000
    );
  }, 90000);

  it("removes a target from the list", async () => {
    await loadFixturePage();
    await selectTargetByPointer("one");
    await selectTargetByPointer("two");

    await openPopup();
    const rows = await waitForRows(2);
    await rows[0].findElement(By.css(".remove-btn")).click(); // remove "one"
    await waitForRows(1);
    await clickPopupButton("start-btn");
    await closePopup();

    await driver.wait(async () => (await readCount("count-two")) >= 2, 6000);
    const oneCount = await readCount("count-one");
    await driver.sleep(1500);
    expect(await readCount("count-one")).toBe(oneCount); // no longer clicked
  }, 90000);

  it("highlights the target on the page from the show button", async () => {
    await loadFixturePage();
    await selectTargetByPointer("one");

    await openPopup();
    await waitForRows(1);
    await driver.findElement(By.css(".target .show-btn")).click();
    await closePopup();
    await driver.wait(
      async () => (await styleOf("one")).includes("outline"),
      3000,
      "show did not outline the element"
    );
  }, 90000);

  it("clicks at a per-target frequency set in the popup", async () => {
    await loadFixturePage();
    await selectTargetByPointer("one");

    await openPopup();
    await waitForRows(1);
    const freq = await driver.findElement(By.css(".target .freq-input"));
    // Set the interval deterministically (clear()+sendKeys can leave "13"s);
    // dispatch change so the content script applies it.
    await driver.executeScript(
      "arguments[0].value='3';" +
        "arguments[0].dispatchEvent(new Event('change',{bubbles:true}));",
      freq
    );
    // Start resets the countdown so the first click is one interval out.
    await clickPopupButton("start-btn");
    await closePopup();

    const baseline = await readCount("count-one");
    await driver.sleep(2000);
    expect(await readCount("count-one")).toBe(baseline); // 3s rate: nothing yet
    await driver.wait(
      async () => (await readCount("count-one")) > baseline,
      6000
    );
  }, 90000);

  it("clicks rapidly at a sub-second rate (#22)", async () => {
    await loadFixturePage();
    await selectTargetByPointer("one");

    await openPopup();
    await waitForRows(1);
    const freq = await driver.findElement(By.css(".target .freq-input"));
    // 0.1s => 10 CPS, far above the old 1-per-tick ceiling.
    await driver.executeScript(
      "arguments[0].value='0.1';" +
        "arguments[0].dispatchEvent(new Event('change',{bubbles:true}));",
      freq
    );
    await clickPopupButton("start-btn");
    await closePopup();

    // ~10 CPS: expect a clearly-fast climb within a couple of seconds.
    await driver.wait(
      async () => (await readCount("count-one")) >= 15,
      4000,
      "did not reach a high click rate"
    );
  }, 90000);

  it("keeps clicking after reload and shows a resume toast (#11)", async () => {
    await loadFixturePage();
    await selectTargetByPointer("one");
    await openPopup();
    await clickPopupButton("start-btn");
    await closePopup();
    await driver.wait(async () => (await readCount("count-one")) >= 1, 5000);

    await reloadFixturePage();
    // Clicking resumes on its own, with no popup interaction.
    await driver.wait(
      async () => (await readCount("count-one")) >= 2,
      8000,
      "clicking did not resume after reload"
    );
    // The sticky resume toast appears; its Stop button halts clicking.
    const stop = await driver.wait(
      until.elementLocated(By.id("clickster-resume-toast-stop")),
      8000
    );
    // Click it like a user would: a real hit-tested pointer click.
    await driver.actions().move({ origin: stop }).click().perform();
    await driver.wait(until.stalenessOf(stop), 5000, "toast did not dismiss");
    const afterStop = await readCount("count-one");
    await driver.sleep(2000);
    expect(await readCount("count-one")).toBe(afterStop);
  }, 90000);

  it("keeps clicking a re-rendered target and re-highlights it (#12)", async () => {
    await loadFixturePage();
    // #respawn is destroyed and recreated every 1.5s.
    await selectTargetByPointer("respawn");
    await openPopup();
    await clickPopupButton("start-btn");
    await closePopup();

    // Run through several respawns; clicks must keep landing on the live node.
    await driver.sleep(2000);
    const before = await readCount("count-respawn");
    await driver.sleep(2500);
    expect(await readCount("count-respawn")).toBeGreaterThan(before);
    // The re-rendered node carries the rainbow highlight.
    await driver.wait(
      async () => isSelected(await styleOf("respawn")),
      3000,
      "re-rendered target lost its highlight"
    );
  }, 90000);

  it("resume toast: Keep clicking and Don't show again work", async () => {
    await loadFixturePage();
    await selectTargetByPointer("one");
    await openPopup();
    await clickPopupButton("start-btn");
    await closePopup();
    await driver.wait(async () => (await readCount("count-one")) >= 1, 5000);

    // Keep clicking: dismisses the toast but leaves clicking running.
    await reloadFixturePage();
    const keep = await driver.wait(
      until.elementLocated(By.xpath("//button[normalize-space()='Keep clicking']")),
      8000
    );
    await driver.actions().move({ origin: keep }).click().perform();
    await driver.wait(until.stalenessOf(keep), 5000, "Keep clicking did nothing");
    const n = await readCount("count-one");
    await driver.wait(async () => (await readCount("count-one")) > n, 5000);

    // Don't show again: dismiss now and suppress on later reloads.
    await reloadFixturePage();
    const hide = await driver.wait(
      until.elementLocated(By.xpath("//a[contains(text(),'Don')]")),
      8000
    );
    await driver.actions().move({ origin: hide }).click().perform();
    await driver.wait(until.stalenessOf(hide), 5000, "Don't show again did nothing");
    await reloadFixturePage();
    await driver.sleep(1500);
    expect(
      (await driver.findElements(By.id("clickster-resume-toast-stop"))).length
    ).toBe(0);
  }, 90000);

  // These two leave the page mid-selection, so they run last to avoid
  // perturbing the window/selection state of earlier, longer flows.
  it("selects a target with the Enter key", async () => {
    await loadFixturePage();

    await openPopup();
    await (await armSelectionButton()).click();
    await driver.switchTo().window(pageHandle);

    // Hover the target (arms selection on mousemove), then press Enter.
    const one = await driver.findElement(By.id("one"));
    await driver.actions().move({ x: 5, y: 5 }).perform();
    await driver.actions().move({ origin: one }).perform();
    await driver.actions().keyDown(Key.ENTER).keyUp(Key.ENTER).perform();

    await waitForSelected("one", true);
  }, 90000);

  it("does not strand hover borders when the cursor crosses the background", async () => {
    await loadFixturePage();

    await openPopup();
    await (await armSelectionButton()).click();
    await driver.switchTo().window(pageHandle);

    const one = await driver.findElement(By.id("one"));
    const two = await driver.findElement(By.id("two"));
    await driver.actions().move({ origin: one }).perform(); // #one highlighted
    await driver.actions().move({ x: 600, y: 40 }).perform(); // page background
    await driver.actions().move({ origin: two }).perform(); // #two highlighted

    // #one's transient hover border must be gone — the old code skipped its
    // cleanup whenever the cursor passed over the background.
    await driver.wait(
      async () => !(await styleOf("one")).includes("solid"),
      3000,
      "stranded hover border on #one"
    );
    // Complete a selection so we don't leave the page armed in selection mode.
    await driver.actions().click().perform();
  }, 90000);

  it("clicks a point inside a canvas at the right coordinate (#28)", async () => {
    await loadFixturePage();
    // Selecting the canvas captures the picked point; clicking dispatches real
    // coordinate-bearing events there — a canvas ignores element.click().
    await selectTargetByPointer("game");

    // A canvas point shows a rainbow crosshair, not a ring on the element.
    expect(
      (await driver.findElements(By.css(".clickster-crosshair"))).length
    ).toBe(1);
    expect(await styleOf("game")).not.toContain("box-shadow");

    await openPopup();
    await clickPopupButton("start-btn");
    await closePopup();

    // The cookie only counts clicks that land inside its circle.
    await driver.wait(async () => (await readCount("count-game")) >= 2, 6000);

    // And the recorded click landed near the canvas centre (100,60) — this also
    // confirms the mapping holds for the CSS-scaled (1.5x) canvas.
    const last = await driver.findElement(By.id("game-last")).getText();
    const [x, y] = last.split(",").map(Number);
    expect(Math.abs(x - 100)).toBeLessThan(20);
    expect(Math.abs(y - 60)).toBeLessThan(20);
  }, 90000);

  it("keeps hitting the canvas point after scrolling (#34)", async () => {
    await loadFixturePage();
    await selectTargetByPointer("game");
    await openPopup();
    await clickPopupButton("start-btn");
    await closePopup();
    await driver.wait(async () => (await readCount("count-game")) >= 1, 6000);

    // Scroll the page; the anchor's offset is normalized, so the click should
    // still land on the cookie at its new screen position.
    await driver.executeScript("window.scrollTo(0, 120);");
    const before = await readCount("count-game");
    await driver.wait(
      async () => (await readCount("count-game")) > before,
      6000,
      "clicking did not survive scrolling"
    );
    // The recorded canvas-pixel coordinate is still the cookie centre.
    const [x, y] = (await driver.findElement(By.id("game-last")).getText())
      .split(",")
      .map(Number);
    expect(Math.abs(x - 100)).toBeLessThan(20);
    expect(Math.abs(y - 60)).toBeLessThan(20);
  }, 90000);

  it("drags the crosshair to fine-tune the canvas point (#33)", async () => {
    await loadFixturePage();
    await selectTargetByPointer("game"); // crosshair at the canvas centre

    // While stopped, drag the crosshair handle 30px to the right.
    const handle = await driver.findElement(
      By.css(".clickster-crosshair-handle")
    );
    await driver
      .actions()
      .move({ origin: handle })
      .press()
      .move({ origin: "pointer", x: 30, y: 0 })
      .release()
      .perform();

    // Start; clicks now land right of centre (canvas x > 110).
    await openPopup();
    await clickPopupButton("start-btn");
    await closePopup();
    await driver.wait(
      async () => {
        const last = await driver.findElement(By.id("game-last")).getText();
        return Number(last.split(",")[0]) > 110;
      },
      6000,
      "drag did not move the click point"
    );
  }, 90000);

  // Runs last: selecting inside the iframe leaves the top frame armed (the broad
  // dev build has no worker to disarm it), which the next test's navigation
  // clears.
  it("selects and auto-clicks a target inside an iframe (#13)", async () => {
    await clearPersistedState();
    // Host page embeds counter.html in a same-origin iframe.
    await navigateTo(driver, fixtureUrl("iframe-host.html"), By.id("frame"));

    // waitForContentScript needs the WebExtension API, so run it from the popup.
    await openPopup();
    if (tabId === undefined) {
      tabId = await findTabIdByUrl(driver, "iframe-host.html");
    }
    await waitForContentScript(driver, tabId); // top frame reachable
    await closePopup();

    // Arm selection — the popup broadcasts to every frame in the tab; it closes
    // itself after arming.
    await openPopup();
    await (await armSelectionButton()).click();

    // Pick #one from INSIDE the iframe. Retry the pointer click until the ring
    // appears: the frame's content script may inject slightly after load, and
    // point-dedup means repeat clicks don't add duplicate targets.
    await driver.switchTo().window(pageHandle);
    await driver.switchTo().frame(await driver.findElement(By.id("frame")));
    const one = await driver.wait(until.elementLocated(By.id("one")), 5000);
    await driver.wait(
      async () => {
        await driver.actions().move({ x: 5, y: 5 }).perform();
        await driver.actions().move({ origin: one }).perform();
        await driver.actions().click().perform();
        const style = await driver
          .findElement(By.id("one"))
          .getAttribute("style");
        return style.includes("rgb(184, 39, 252)");
      },
      8000,
      "iframe target was not selected"
    );
    await driver.switchTo().defaultContent();

    // Start, then confirm the in-frame counter advances.
    await openPopup();
    await clickPopupButton("start-btn");
    await closePopup();

    await driver.switchTo().window(pageHandle);
    await driver.switchTo().frame(await driver.findElement(By.id("frame")));
    await driver.wait(
      async () => Number(await driver.findElement(By.id("count-one")).getText()) >= 2,
      8000,
      "clicking did not reach the iframe target"
    );
    await driver.switchTo().defaultContent();
  }, 90000);

  /** Run code in an extension page and return its (promised) result. */
  async function inExtension(body, ...args) {
    await openPopup();
    const result = await driver.executeAsyncScript(
      `const done = arguments[arguments.length - 1];
       const api = window.browser || window.chrome;
       const args = arguments;
       (async () => { ${body} })().then(done, (e) => done("error: " + e));`,
      ...args
    );
    await closePopup();
    return result;
  }
  const badge = () =>
    inExtension(
      "return (api.action || api.browserAction).getBadgeText({ tabId: args[0] });",
      tabId
    );
  const pressShortcut = () =>
    inExtension(
      "return api.runtime.sendMessage({ clicksterToggle: true, tabId: args[0] });",
      tabId
    );

  it("starts and stops from the shortcut, and the badge follows", async () => {
    await loadFixturePage();
    await pressShortcut();
    const notice = await driver.wait(until.elementLocated(By.id("clickster-notice")), 5000);
    expect(await notice.getText()).toMatch(/No targets/);

    await selectTargetByPointer("one");
    await waitForSelected("one");
    await pressShortcut();
    await driver.wait(async () => (await readCount("count-one")) >= 1, 8000);
    expect(await badge()).toBe("ON");

    await reloadFixturePage();
    await driver.wait(async () => (await readCount("count-one")) >= 1, 8000);
    expect(await badge()).toBe("ON");

    await pressShortcut();
    expect(await badge()).toBe("");
    const stopped = await readCount("count-one");
    await driver.sleep(1500);
    expect(await readCount("count-one")).toBe(stopped);
  });

  it("clicks a sequence in order and waits for a missing step", async () => {
    await loadFixturePage();
    await selectTargetByPointer("one");
    await waitForSelected("one");
    await selectTargetByPointer("two");
    await waitForSelected("two");
    // Picking the targets clicked them too; count from here.
    const startOne = await readCount("count-one");
    const startTwo = await readCount("count-two");
    // Hide step 2 (as if its dialog weren't open yet).
    await driver.executeScript(
      "window.__two = document.getElementById('two'); window.__two.remove();"
    );
    await openPopup();
    await waitForRows(2);
    await driver.findElement(By.id("sequence-toggle")).click();
    await driver.wait(
      async () => (await driver.findElement(By.css(".step")).getText()) === "1",
      5000
    );
    await clickPopupButton("start-btn");
    await driver.wait(
      async () =>
        (await driver.findElement(By.id("targets-list")).getText()).includes(
          "not found on this page"
        ),
      5000
    );
    await closePopup();

    await driver.wait(async () => (await readCount("count-one")) === startOne + 1, 8000);
    await driver.sleep(2500);
    expect(await readCount("count-one")).toBe(startOne + 1); // holding for step 2

    await driver.executeScript(
      "document.getElementById('one').after(window.__two);"
    );
    await driver.wait(async () => (await readCount("count-two")) >= startTwo + 1, 8000);
    await driver.wait(async () => (await readCount("count-one")) >= startOne + 2, 8000);
  });
});
