# Clickster Roadmap

> What users actually need from a clicker extension, and the order we'll build it.
> Based on a June 2026 analysis of review text for Clickster and six competing
> auto-clicker extensions on addons.mozilla.org.

## What the review data says

The Firefox auto-clicker category is small and badly served: the largest
general-purpose clicker has ~4,600 users at 2.4★, and its reviews report it's a
funnel to a desktop app rather than a working extension. Across every
extension's reviews, the same needs repeat:

1. **It visibly, verifiably works.** Most 1-star reviews in the category are
   simply "does nothing." Auto-clickers fail silently — users can't tell
   whether the target wasn't found, clicking never armed, or the click hit a
   dead element. Observable state (highlight, countdown, badge, last-clicked
   time) is the single biggest differentiator.
2. **It keeps working over time.** People run clickers unattended for hours.
   The most-praised behavior in the corpus is persistence: surviving page
   reloads, navigation, and background tabs.
3. **It clicks only where it should.** The most vivid complaint is a clicker
   that fired on every website while the user typed. Per-tab scoping with an
   obvious on/off state is a hard requirement.
4. **Trust.** Reviewers assume clickers are scams until proven otherwise (with
   reason — see above). Open source, minimal permissions, and a privacy policy
   are persuasive listing copy in this category.
5. **Sequences are the real advanced feature.** "Click A, then B" (confirm
   dialogs, course-ware Next buttons) shows up repeatedly.
6. **There's a second, reachable audience: browser-game players.** "Speed
   control," "add more clicks per second," "muti click," and Cookie Clicker all
   appear in the corpus. Browser DOM games are squarely in reach — see the
   supported since 2.0. (Native games like Minecraft/Roblox are not; see
   Non-goals.)

Clickster's element-targeted, interval-based design is already the right
architecture for the underserved persona: the **task automator** (auto-advance
a course player, confirm a two-step dialog, keep collecting a bonus). The gap
is reliability, which is fixable.

## Shipped

Everything the original roadmap planned, except the items under "Next", is done:

- **Never silently stop (2.0):** re-selection (#10), clicking across reloads
  (#11), re-rendered buttons (#12), iframes (#13).
- **Settings and permissions (2.0):** `browser.storage.local` (#14), narrowed to
  `activeTab` plus optional host access.
- **Game players (2.0):** sub-second rates (#22), real mouse events (#23),
  coordinate clicking with a crosshair (#28).
- **Say what's happening (2.1):** toolbar badge (`ON` clicking, `!` running but
  a target can't be clicked, `+` picking), "not found on this page" and "covered
  by something" in the popup. Targets missing at page load are now kept and
  clicked when they appear.
- **Start/stop shortcut (2.1):** Alt+Shift+C by default, changeable in the
  browser's extension shortcut settings.
- **Click sequences (2.1):** click targets in order; a step that isn't on the
  page yet holds the sequence until it appears. Steps must be in the same frame.
- **Safe to trust (2.1):** picking doesn't press the button; a lookalike is
  never clicked; disabled buttons are waited for; buttons inside web components
  work; targets can stop after N clicks or when they're gone.
- **Safari (2.1):** the Mac app in `Clickster/`, built from `npm run build:safari`.

## Next

See [PLAN.md](PLAN.md) for the schedule and how we'll judge it.

- **Bulk lists where every row has its own id.**
- **Interval jitter (±N%)** for pages where perfectly regular clicks misbehave.
- **Safari on iPhone and iPad.** Picking a target relies on hovering, so touch
  needs its own way to pick.

## Non-goals

- **Native desktop games** (Minecraft, Roblox client, any non-browser app). A
  browser extension cannot synthesize input outside the browser — full stop. The
  listing should say browser-games-only plainly, to set expectations and
  pre-empt "doesn't work in Minecraft" 1-stars. (Browser games like Cookie
  Clicker *are* in scope.)
- **Clicking screen coordinates with no target.** Element targeting is the
  differentiator and survives layout changes. (Points *within* a targeted
  element, such as a canvas, are supported.)
- **Getting past CAPTCHAs, bans or anti-bot checks.** Clicks are ordinary
  synthetic events and stay that way.
- **Anything that isn't a plain, build-free web extension.** Shipped code
  stays unprocessed source (our AMO submissions declare no build tooling).
