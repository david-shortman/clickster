// Late/missing targets, sequences and status reporting in the content script.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushMicrotasks, installBrowserMock, loadScript } from "./helpers.js";

const SITE_KEY = "site:" + location.origin;

function addButton(id, row) {
  const button = document.createElement("button");
  button.id = id;
  button.textContent = id;
  const rect = { left: 0, top: row * 50, width: 100, height: 40 };
  button.getBoundingClientRect = () => rect;
  button.clicks = 0;
  button.addEventListener("click", () => (button.clicks += 1));
  document.body.appendChild(button);
  return button;
}

function saved(id, extra = {}) {
  return { selector: "#" + id, label: id, intervalMs: 1000, offsetX: 0.5, offsetY: 0.5, ...extra };
}

describe("missing targets, sequences and status", () => {
  let browser;
  let store;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    document.body.innerHTML = "";
    document.elementFromPoint = (x, y) =>
      [...document.querySelectorAll("button")].find((b) => {
        const r = b.getBoundingClientRect();
        return y >= r.top && y < r.top + r.height;
      }) || null;
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  async function load(site) {
    store = { [SITE_KEY]: { enabled: true, ...site } };
    browser = installBrowserMock({ store });
    loadScript("clickster.js");
    await flushMicrotasks();
  }
  function last(kind) {
    return browser.runtime.sendMessage.mock.calls
      .map((c) => c[0])
      .filter((m) => m[kind])
      .at(-1)?.[kind];
  }
  function state() {
    browser.emit("GET_STATE");
    return last("clicksterState");
  }

  it("keeps a target that isn't on the page and reports it missing", async () => {
    await load({ enabled: false, targets: [saved("late")] });
    expect(state().targets).toMatchObject([{ label: "late", status: "missing" }]);
    browser.emit("START_CLICKING");
    expect(store[SITE_KEY].targets).toHaveLength(1);
  });

  it("clicks a target that appears late, once, without a backlog burst", async () => {
    await load({ targets: [saved("late")] });
    expect(document.getElementById("clickster-resume-toast")).toBeNull();
    vi.advanceTimersByTime(20000);
    const late = addButton("late", 0);
    vi.advanceTimersByTime(400);
    expect(late.clicks).toBe(1);
    expect(state().targets[0].status).toBe("ok");
    expect(document.getElementById("clickster-resume-toast")).not.toBeNull();
  });

  it("reports a covered target, and owes one click when uncovered", async () => {
    const one = addButton("one", 0);
    await load({ targets: [saved("one")] });
    const real = document.elementFromPoint;
    const cover = document.createElement("div");
    document.body.appendChild(cover);
    document.elementFromPoint = () => cover;
    vi.advanceTimersByTime(10000);
    expect(state().targets[0].status).toBe("blocked");
    expect(last("clicksterStatus").problem).toBe(true);
    document.elementFromPoint = real;
    vi.advanceTimersByTime(50);
    expect(one.clicks).toBe(1);
    expect(last("clicksterStatus").problem).toBe(false);
  });

  it("reports running and stopped to the worker", async () => {
    addButton("one", 0);
    await load({ targets: [saved("one")] });
    expect(last("clicksterStatus")).toMatchObject({ running: true, targets: 1, problem: false });
    browser.emit("STOP_CLICKING");
    expect(last("clicksterStatus").running).toBe(false);
  });

  it("says nothing on pages with no targets", async () => {
    await load({ enabled: false, targets: [] });
    expect(last("clicksterStatus")).toBeUndefined();
  });

  it("stays stopped when the worker brings it back after a reload", async () => {
    const one = addButton("one", 0);
    window.clicksterWoken = true;
    try {
      await load({ targets: [saved("one")] });
    } finally {
      delete window.clicksterWoken;
    }
    vi.advanceTimersByTime(5000);
    expect(one.clicks).toBe(0);
    expect(state()).toMatchObject({ enabled: false, stoppedByReload: true });
    expect(store[SITE_KEY].enabled).toBe(false);
    browser.emit("START_CLICKING");
    vi.advanceTimersByTime(1100);
    expect(one.clicks).toBe(1);
    expect(state().stoppedByReload).toBe(false);
  });

  it("a Start sent before settings load is not lost", async () => {
    const one = addButton("one", 0);
    store = { [SITE_KEY]: { enabled: false, targets: [saved("one")] } };
    browser = installBrowserMock({ store });
    loadScript("clickster.js");
    browser.emit("START_CLICKING");
    await flushMicrotasks();
    vi.advanceTimersByTime(1100);
    expect(one.clicks).toBe(1);
  });

  describe("safe to trust", () => {
    const print = (text, tag = "button") => ({ tag, text, name: "", classes: "" });

    function pick(element) {
      const r = element.getBoundingClientRect();
      const at = { clientX: r.left + 5, clientY: r.top + 5, bubbles: true, cancelable: true };
      browser.emit("SELECT_ELEMENT_CLICKED");
      element.dispatchEvent(new MouseEvent("mousemove", at));
      ["mousedown", "mouseup", "click"].forEach((type) =>
        element.dispatchEvent(new MouseEvent(type, at))
      );
    }

    describe("rows with their own ids", () => {
      const DELETE = print("Delete");
      let removed;
      function rows(ids, { list = "inbox", name = () => "" } = {}) {
        const ul = document.createElement("ul");
        ul.id = list;
        ids.forEach((id) => {
          const li = document.createElement("li");
          li.id = id;
          const b = document.createElement("button");
          b.textContent = "Delete";
          if (name(id)) b.setAttribute("aria-label", name(id));
          b.getBoundingClientRect = () => {
            const top = [...document.querySelectorAll("button")].indexOf(b) * 50;
            return { left: 0, top, width: 100, height: 40 };
          };
          b.addEventListener("click", () => {
            removed.push(id);
            li.remove();
          });
          li.append(b);
          ul.append(li);
        });
        document.body.append(ul);
      }
      const button = (id) => document.querySelector(`#${id} > button`);
      const run = async (id, limits) => {
        pick(button(id));
        if (limits) {
          browser.emit({ setTargetLimits: { id: state().targets[0].id, ...limits } });
        }
        browser.emit("START_CLICKING");
        vi.advanceTimersByTime(15000);
      };
      beforeEach(() => (removed = []));

      it("never moves to another row unasked, even the last one left", async () => {
        rows(["m1", "m2"]);
        await load({ enabled: false, targets: [] });
        await run("m1");
        expect(removed).toEqual(["m1"]);
        expect(state().targets[0]).toMatchObject({ status: "missing", hasNextAlike: true });
      });

      it("goes down the list when asked, not up it or into another list", async () => {
        rows(["m1", "m2", "m3", "m4"]);
        rows(["s1", "s2"], { list: "sent" });
        await load({ enabled: false, targets: [] });
        await run("m2", { nextAlike: true, stopWhenGone: true });
        expect(removed).toEqual(["m2", "m3", "m4"]);
        expect(state().targets[0].status).toBe("done");
      });

      it("matches spoken labels that name the row, but not another action", async () => {
        const name = (id) => (id === "m2" ? "Restore Bob" : "Delete " + id);
        rows(["m1", "m2", "m3"], { name });
        await load({ enabled: false, targets: [] });
        await run("m1", { nextAlike: true });
        expect(removed).toEqual(["m1", "m3"]);
      });

      it("keeps going after a reload", async () => {
        rows(["m2", "m3"]);
        await load({
          targets: [
            {
              selector: "#m1 > button",
              label: "Delete",
              intervalMs: 1000,
              fingerprint: DELETE,
              nextAlike: true,
              list: { selector: "#inbox", tag: "li", index: 0 },
            },
          ],
        });
        vi.advanceTimersByTime(5000);
        expect(removed).toEqual(["m2", "m3"]);
      });

      it("offers nothing where a place in the list is enough", async () => {
        addButton("", 0);
        await load({ enabled: false, targets: [] });
        pick(document.querySelector("button"));
        expect(state().targets[0].hasNextAlike).toBe(false);
      });
    });

    it("never moves on to a row with a different id", async () => {
      const removed = [];
      const addRow = (id) => {
        const li = document.createElement("li");
        li.id = id;
        const b = document.createElement("button");
        b.textContent = "Delete";
        b.getBoundingClientRect = () => ({
          left: 0,
          top: [...document.querySelectorAll("button")].indexOf(b) * 50,
          width: 100,
          height: 40,
        });
        b.addEventListener("click", () => {
          removed.push(id);
          li.remove();
        });
        li.append(b);
        document.body.append(li);
      };
      addRow("m1");
      addRow("m2");
      await load({ enabled: false, targets: [] });
      pick(document.querySelector("#m1 > button"));
      browser.emit("START_CLICKING");
      vi.advanceTimersByTime(10000);
      expect(removed).toEqual(["m1"]);
      expect(state().targets[0].status).toBe("missing");

      // The same for a target saved by 2.1.0 whose row went before this load.
      await load({
        targets: [{ ...saved("m1"), selector: "#m1 > button", fingerprint: print("Delete") }],
      });
      vi.advanceTimersByTime(10000);
      expect(removed).toEqual(["m1"]);
    });

    it("still finds a button that moved within the same id", async () => {
      document.body.innerHTML = '<div id="feed"><p></p></div>';
      const one = addButton("", 0);
      one.textContent = "Load more";
      document.getElementById("feed").append(one);
      await load({
        targets: [{ ...saved("x"), selector: "#feed > div > button", fingerprint: print("Load more") }],
      });
      vi.advanceTimersByTime(3000);
      expect(one.clicks).toBeGreaterThan(0);
    });

    it("picking doesn't reach the page, and later clicks do", async () => {
      const one = addButton("one", 0);
      await load({ enabled: false, targets: [] });
      pick(one);
      expect(one.clicks).toBe(0);
      expect(state().targets).toHaveLength(1);
      one.click();
      expect(one.clicks).toBe(1);
    });

    it("picking leaves a disabled button to the page", async () => {
      const one = addButton("one", 0);
      one.disabled = true;
      await load({ enabled: false, targets: [] });
      browser.emit("SELECT_ELEMENT_CLICKED");
      expect(one.disabled).toBe(true);
      one.disabled = false; // the page's timer runs out while picking
      browser.emit("STOP_SELECTION_MODE");
      expect(one.disabled).toBe(false);
      expect(one.style.pointerEvents).toBe("");
    });

    it("Escape cancels picking", async () => {
      const one = addButton("one", 0);
      await load({ enabled: false, targets: [] });
      browser.emit("SELECT_ELEMENT_CLICKED");
      document.body.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true }));
      one.click();
      expect(one.clicks).toBe(1);
      expect(state().targets).toHaveLength(0);
    });

    it("won't click something else sitting where the target was", async () => {
      addButton("x", 0).textContent = "Delete account";
      await load({
        targets: [{ ...saved("x"), selector: "button:nth-of-type(1)", fingerprint: print("Load more") }],
      });
      vi.advanceTimersByTime(5000);
      expect(document.getElementById("x").clicks).toBe(0);
      expect(state().targets[0].status).toBe("missing");
    });

    it("follows the target when it moves, ignoring numbers in its text", async () => {
      addButton("x", 0).textContent = "Item";
      const more = addButton("y", 1);
      more.textContent = "Load 12 more";
      await load({
        targets: [{ ...saved("x"), selector: "button:nth-of-type(1)", fingerprint: print("Load more") }],
      });
      vi.advanceTimersByTime(2500);
      expect(more.clicks).toBeGreaterThan(0);
      expect(document.getElementById("x").clicks).toBe(0);
    });

    it("doesn't guess between two lookalikes", async () => {
      const a = addButton("a", 0);
      const b = addButton("b", 1);
      a.textContent = b.textContent = "Delete";
      await load({ targets: [{ ...saved("removed"), fingerprint: print("Delete") }] });
      vi.advanceTimersByTime(5000);
      expect([a.clicks, b.clicks]).toEqual([0, 0]);
    });

    it("waits for a disabled button, then clicks once", async () => {
      const one = addButton("one", 0);
      one.disabled = true;
      let events = 0;
      one.addEventListener("mousedown", () => (events += 1));
      await load({ targets: [saved("one")] });
      vi.advanceTimersByTime(8000);
      expect(events).toBe(0);
      expect(state().targets[0]).toMatchObject({ status: "disabled", clickCount: 0 });
      expect(last("clicksterStatus").problem).toBe(false);
      one.disabled = false;
      vi.advanceTimersByTime(100);
      expect(events).toBe(1);
    });

    it("stops at the limit, even across a reload, and Start begins again", async () => {
      const one = addButton("one", 0);
      await load({ targets: [saved("one", { maxClicks: 3 })] });
      vi.advanceTimersByTime(2100);
      vi.clearAllTimers();
      await load(store[SITE_KEY]);
      vi.advanceTimersByTime(5000);
      expect(one.clicks).toBe(3);
      expect(store[SITE_KEY].enabled).toBe(false);
      expect(state().targets[0]).toMatchObject({ status: "done", clickCount: 3 });
      browser.emit("START_CLICKING");
      vi.advanceTimersByTime(5000);
      expect(one.clicks).toBe(6);
    });

    it("keeps other targets going when one reaches its limit", async () => {
      const a = addButton("a", 0);
      const b = addButton("b", 1);
      await load({ targets: [saved("a", { maxClicks: 1 }), saved("b")] });
      vi.advanceTimersByTime(4100);
      expect(a.clicks).toBe(1);
      expect(b.clicks).toBe(4);
    });

    it("stops when the target is gone, but not before it was ever there", async () => {
      await load({ targets: [saved("one", { stopWhenGone: true })] });
      vi.advanceTimersByTime(20000);
      expect(store[SITE_KEY].enabled).toBe(true);
      const one = addButton("one", 0);
      vi.advanceTimersByTime(1000);
      one.remove();
      vi.advanceTimersByTime(4000);
      expect(state().enabled).toBe(true);
      vi.advanceTimersByTime(2000);
      expect(state().enabled).toBe(false);
    });

    it("a sequence finishes its last round before stopping", async () => {
      const a = addButton("a", 0);
      const b = addButton("b", 1);
      await load({ sequence: true, targets: [saved("a", { maxClicks: 2 }), saved("b")] });
      vi.advanceTimersByTime(20000);
      expect([a.clicks, b.clicks]).toEqual([2, 2]);
      expect(state().enabled).toBe(false);
    });
  });

  describe("sequence", () => {
    it("clicks in order, each after its own wait, and loops", async () => {
      const a = addButton("a", 0);
      const b = addButton("b", 1);
      await load({ sequence: true, targets: [saved("a"), saved("b", { intervalMs: 3000 })] });
      vi.advanceTimersByTime(1100);
      expect([a.clicks, b.clicks]).toEqual([1, 0]);
      vi.advanceTimersByTime(2500);
      expect([a.clicks, b.clicks]).toEqual([1, 0]);
      vi.advanceTimersByTime(600);
      expect([a.clicks, b.clicks]).toEqual([1, 1]);
      vi.advanceTimersByTime(1100);
      expect([a.clicks, b.clicks]).toEqual([2, 1]);
    });

    it("waits for a step that isn't there yet (a confirm dialog)", async () => {
      const a = addButton("a", 0);
      await load({ sequence: true, targets: [saved("a"), saved("b")] });
      vi.advanceTimersByTime(4000);
      expect(a.clicks).toBe(1);
      expect(last("clicksterStatus").problem).toBe(false);
      vi.advanceTimersByTime(4000);
      expect(last("clicksterStatus").problem).toBe(true);
      const b = addButton("b", 1);
      vi.advanceTimersByTime(300);
      expect([a.clicks, b.clicks]).toEqual([1, 1]);
    });

    it("resumes at the saved step after a page load", async () => {
      const a = addButton("a", 0);
      const b = addButton("b", 1);
      const targets = [saved("a"), saved("b")];
      await load({ sequence: true, targets });
      vi.advanceTimersByTime(1100);
      expect(store[SITE_KEY].sequenceIndex).toBe(1);
      vi.clearAllTimers();
      await load(store[SITE_KEY]);
      vi.advanceTimersByTime(1100);
      expect([a.clicks, b.clicks]).toEqual([1, 1]);
    });

    it("skips paused steps and follows reordering", async () => {
      const a = addButton("a", 0);
      const b = addButton("b", 1);
      const c = addButton("c", 2);
      await load({ enabled: false, sequence: true, targets: [saved("a"), saved("b", { paused: true }), saved("c")] });
      browser.emit({ moveTarget: { id: state().targets[2].id, delta: -1 } });
      browser.emit({ moveTarget: { id: state().targets[1].id, delta: -1 } });
      expect(state().targets.map((t) => t.label)).toEqual(["c", "a", "b"]);
      browser.emit("START_CLICKING");
      vi.advanceTimersByTime(1100);
      expect([a.clicks, b.clicks, c.clicks]).toEqual([0, 0, 1]);
      vi.advanceTimersByTime(2100);
      expect([a.clicks, b.clicks, c.clicks]).toEqual([1, 0, 2]);
    });

    it("switching it off returns to independent rates without a burst", async () => {
      const a = addButton("a", 0);
      const b = addButton("b", 1);
      await load({ sequence: true, targets: [saved("a"), saved("b")] });
      vi.advanceTimersByTime(10100);
      const before = [a.clicks, b.clicks];
      browser.emit({ setSequence: false });
      vi.advanceTimersByTime(1100);
      expect([a.clicks - before[0], b.clicks - before[1]]).toEqual([1, 1]);
    });
  });
});
