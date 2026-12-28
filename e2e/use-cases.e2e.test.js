// Every use the store listing advertises, on a page that behaves like the real
// thing. PLAN.md scores Clickster on how many of these pass, so don't loosen
// one to make it pass: stop advertising the use instead.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { By } from "selenium-webdriver";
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
let page;
let popup;
let tabId;

beforeAll(async () => {
  server = await startFixtureServer();
  driver = await buildDriver();
  page = await driver.getWindowHandle();
}, 180000);
afterAll(async () => {
  if (driver) await driver.quit();
  if (server) server.close();
});

async function open(name) {
  if (popup) {
    await driver.switchTo().window(popup);
    await driver.close();
    await driver.switchTo().window(page);
  }
  await driver.switchTo().newWindow("tab");
  popup = await driver.getWindowHandle();
  await navigateTo(driver, popupUrl(), By.id("select-element-btn"));
  await driver.executeAsyncScript(
    "browser.storage.local.clear().then(arguments[0], arguments[0]);"
  );
  await driver.switchTo().window(page);
  await navigateTo(driver, fixtureUrl("use-cases.html?" + name), By.id("log"));
  await driver.switchTo().window(popup);
  tabId = await findTabIdByUrl(driver, "use-cases.html");
  await waitForContentScript(driver, tabId);
  await navigateTo(driver, popupUrl(`?tabId=${tabId}`), By.id("select-element-btn"));
  await driver.switchTo().window(page);
}

async function send(message) {
  await driver.switchTo().window(popup);
  await driver.executeAsyncScript(
    `const done = arguments[2];
     browser.tabs.sendMessage(arguments[0], arguments[1]).then(() => done(), () => done());`,
    tabId,
    message
  );
  await driver.switchTo().window(page);
}

async function pick(selector, offset = { x: 0, y: 0 }) {
  await send("SELECT_ELEMENT_CLICKED");
  const element = await driver.findElement(By.css(selector));
  await driver.actions().move({ x: 400, y: 5 }).perform();
  await driver.actions().move({ origin: element, ...offset }).perform();
  await driver.actions().click().perform();
}

const counts = () =>
  driver.executeScript(
    "return { ...n, rows: document.querySelectorAll('li').length };"
  );
async function until(check, ms = 15000) {
  await driver.wait(async () => check(await counts()), ms);
}

/** Pick a row's Delete, then the Confirm it opens, and put them in order. */
async function pickDeleteAndConfirm(row = "li:first-child") {
  await pick(row + " .del");
  // Open the dialog by hand to pick its button.
  await driver.findElement(By.css(row + " .del")).click();
  await pick(".yes");
  await driver.executeScript("document.querySelector('dialog').remove();");
  await send({ setSequence: true });
}

/** Read or change the popup's row for a target. */
async function inPopup(script, ...args) {
  await driver.switchTo().window(popup);
  await driver.wait(
    async () => (await driver.findElements(By.css(".target"))).length > 0,
    5000
  );
  const result = await driver.executeScript(script, ...args);
  await driver.switchTo().window(page);
  return result;
}
const popupText = () =>
  inPopup("return document.getElementById('targets-list').textContent;");
const setField = (row, field, value) =>
  inPopup(
    `const input = document.querySelectorAll(".target")[arguments[0]].querySelector(arguments[1]);
     if (input.type === "checkbox") { input.click(); }
     else { input.value = arguments[2]; input.dispatchEvent(new Event("change")); }`,
    row,
    field,
    value
  );

describe(`use cases in ${BROWSER}`, () => {
  it("picking a button doesn't press it", async () => {
    await open("bulk");
    await pick("li:first-child .del");
    expect(await driver.findElements(By.css("dialog"))).toHaveLength(0);
    expect((await popupText()).includes("Delete")).toBe(true);
  });

  it("refreshes a queue", async () => {
    await open("queue");
    await pick(".r");
    await send("START_CLICKING");
    await until((n) => n.a >= 3);
  });

  it("plays an idle game fast, and stops at the limit", async () => {
    await open("idle");
    await pick(".r");
    await setField(0, ".freq-input", "0.05");
    await setField(0, ".max-input", "30");
    await send("START_CLICKING");
    await until((n) => n.a >= 30, 8000);
    await driver.sleep(700);
    expect((await counts()).a).toBe(30);
    expect(await popupText()).toContain("finished");
  });

  it("presses Next in a course only once it's enabled", async () => {
    await open("course");
    // Hold it disabled, to prove a disabled button can be picked.
    await driver.executeScript("document.querySelector('.next').disabled = true;");
    await pick(".next");
    expect(await popupText()).toContain("Next");
    await driver.executeScript("document.querySelector('.next').disabled = false;");
    await send("START_CLICKING");
    await until((n) => n.a >= 2, 12000);
    expect((await counts()).early).toBe(0);
  });

  it("loads more when the page rebuilds the button, and stops when it's gone", async () => {
    await open("loadmore");
    await driver.executeScript("n.limit = 4;");
    await pick(".more");
    await setField(0, ".gone-input");
    await send("START_CLICKING");
    await until((n) => n.a === 4);
    await driver.wait(
      async () => (await popupText()).includes("finished"),
      10000
    );
    expect(await counts()).toMatchObject({ a: 4, wrong: 0 });
  });

  it("loads more inside a web component", async () => {
    await open("shadow");
    await pick("x-list", { x: 0, y: 40 });
    expect(await popupText()).toContain("Load more");
    await send("START_CLICKING");
    await until((n) => n.a >= 3);
  });

  it("deletes in bulk, confirming each one", async () => {
    await open("bulk");
    await pick("li:first-child .del");
    // Open the dialog by hand to pick its button.
    await driver.findElement(By.css("li:first-child .del")).click();
    await pick(".yes");
    expect((await counts()).b).toBe(0);
    await driver.executeScript("document.querySelector('dialog').remove();");
    await send({ setSequence: true });
    await setField(0, ".max-input", "3");
    await send("START_CLICKING");
    await until((n) => n.b >= 3, 20000);
    await driver.sleep(2500);
    expect(await counts()).toMatchObject({ b: 3, rows: 3 });
  });

  // Rows with their own ids: only the picked row goes unless asked.
  it("deletes only the picked row when every row has its own id", async () => {
    await open("bulkid");
    await driver.executeScript(
      "document.querySelectorAll('li:nth-child(n+3)').forEach((li) => li.remove());"
    );
    await pickDeleteAndConfirm();
    await send("START_CLICKING");
    await until((n) => n.b >= 1);
    await driver.sleep(4000);
    expect(await counts()).toMatchObject({ b: 1, rows: 1 });
    expect(await popupText()).toContain("not found");
  });

  it("deletes in bulk when every row has its own id, and leaves the rows above", async () => {
    await open("bulkid");
    await pickDeleteAndConfirm("#msg-3");
    await setField(0, ".alike-input");
    await setField(0, ".gone-input");
    await send("START_CLICKING");
    await until((n) => n.b >= 4, 30000);
    await driver.wait(
      async () => (await popupText()).includes("finished"),
      12000
    );
    expect(
      await driver.executeScript(
        "return [...document.querySelectorAll('li')].map((li) => li.id);"
      )
    ).toEqual(["msg-1", "msg-2"]);
  }, 60000);
});
