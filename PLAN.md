# Clickster plan: January to March 2027

**Goal:** the uses we advertise really work, people can find Clickster, and on
March 29, 2027 we can tell whether it deserves more work.

## Where it stands (December 28, 2026)

| | Firefox | Chrome |
| --- | --- | --- |
| Live version | 2.0.2 | 2.0.2 |
| Users | 438 a day | 104 |
| New downloads | 16 a week | needs the developer dashboard |
| Rating | 3.53 from 15 | none yet |
| Search for "auto clicker" | not in any of the 187 results | not in the first 10 |
| Search for "autoclicker" | 73rd | not on the first page |

Run `node tools/metrics.mjs` to refresh the public numbers.

## Do the use cases work?

Each use has a permanent test in `e2e/use-cases.e2e.test.js`, run in Chrome and
Firefox on every pull request. `npm run test:safari` runs the main flow in Safari's engine on a Mac; clicking in Safari itself is checked by hand.

| Use | Before (Dec 28) | After Release 1 |
| --- | --- | --- |
| Refresh a queue or dashboard | Worked | Passes |
| Idle games | Worked | Passes |
| "Next" in a course | Clicked while disabled | Passes: waits until enabled |
| "Load more", button rebuilt by the page | Clicked the wrong thing | Passes |
| "Load more" inside a web component | Counted clicks that did nothing | Passes |
| Bulk delete with confirm | Stuck when each row has its own id | Passes, including rows with their own ids (Release 2, not yet released) |
| Sparing sore hands | Unknown | Unknown: nobody has tried it for this |

**Score: 5 of 6 in 2.1.0, 6 of 6 on the Release 2 branch.** These are test pages, not real sites, so the chore log
and reports matter too.

## Problems to fix

**Release 1: safe to trust (target January 11).** Built December 28 as part of
2.1.0; still to be put in the stores.

1. **Picking a button also presses it.** Picking "Delete" deletes something. If
   the button then vanishes, the whole page gets saved as the target. Picking
   must not reach the page.
2. **It can click the wrong thing** after a page changes. Remember what the
   target was (tag, text, role) and show "not found" if the match differs.
3. **It counts clicks that do nothing** in web components. Find the real button
   inside.
4. **It clicks disabled buttons.** Wait until the button is enabled, and say so.
5. **Nothing makes it stop.** Add "stop after N clicks" and "stop when the
   target is gone". Also added the "Report a page that didn't work" link.
6. Turn the use-case page into tests that run in Chrome and Firefox.

**Release 2: works on more pages (target January 25).** Items 7 to 9 built
December 28; not yet released. Also fixes a 2.1.0 bug: with two rows left, each
with its own id, it went on to delete the second one unasked.

7. Bulk lists where each row has its own id: offer "the first one like this".
8. After a reload without all-sites access, the popup probably looks empty even
   though targets are saved (from reading the code; confirm first).
9. Background tabs: browsers slow them down. Measure it, then say so in the
   popup if it matters.
   Measured with 5 s, 1 s, 0.1 s and 0.01 s targets in a hidden tab for 7
   minutes. Firefox kept full pace, up to about 50 clicks a second. Chrome did
   the same for about a minute, then woke once a minute and fired up to 50 owed
   clicks together, so the popup says so there. Safari's engine kept pace for 4
   minutes and then stopped reporting; not checked in Safari itself.
10. Sequences across frames: only if someone asks.

**Being found (alongside Release 1).**

11. Firefox listing: it still has the 1.x description, the category "Other", no
    tags and no privacy policy. Use `store/listing.md`, and list only uses that pass.
12. Reply to the older reviews whose problems are fixed.
13. Check the Firefox dashboard for users by version. The two newest reviews
    (November and December) are both recorded against 1.1.0, so some people may
    never have received 2.x.

**Safari.**

14. Enroll in the Apple Developer Program ($99 a year), test in Safari, submit 2.1.0.
 
## How we measure

Clickster collects nothing, and that stays. So we use:

- **The use-case tests:** how many of the six testable uses pass in Chrome and Firefox.
- **Public store numbers:** `tools/metrics.mjs`.
- **Store dashboards:** Chrome installs and uninstalls, Firefox users by version.
  These need David's sign-in.
- **A "Report a page that didn't work" link** in the popup settings. It
  opens a GitHub issue that the person fills in; nothing is sent automatically.
- **David's own use:** a one-line note here each time it did a real chore.

## Rubric for March 29, 2027

Score each row 0 to 3. The cut-offs are judgment calls, set before seeing results.

| | 0 | 1 | 2 | 3 |
| --- | --- | --- | --- | --- |
| **Uses that pass** (of 6, both browsers) | 0–2 | 3 | 4–5 | 6 |
| **New complaints that it doesn't work** (reviews and reports) | 4+ | 2–3 | 1 | 0, with at least 3 new reviews |
| **Rating of new reviews** | under 3 | 3–3.4, or none | 3.5–4.2 | above 4.2, from 3+ |
| **Firefox downloads a week** (now 16) | under 16 | 16–24 | 25–39 | 40+ |
| **Chrome users** (now 104) | under 104 | 104–149 | 150–199 | 200+ |
| **Real chores David used it for** | 0 | 1 | 2–3 | 4+ |

**Total out of 18:**

- **13 or more:** keep building. Next is Safari on iPhone.
- **7 to 12:** fix the lowest-scoring row, and score again in three months.
- **6 or less:** keep it running, but stop adding features.

**Overrides:** if it can still click the wrong thing, fix that before anything
else, whatever the score. If Release 1 has been live for less than 8 weeks, move
the review back until it has.

Safari is reported separately: not started, submitted, or live.

## Chore log

| Date | Chore | Did it work? |
| --- | --- | --- |
