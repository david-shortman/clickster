# Store listing, 2.2.0

**Name:** Clickster
**Subtitle (App Store, 30 max):** Auto-click any web page
**Category:** Productivity
**Keywords (App Store, 100 max):** auto clicker,autoclick,repeat,automate,load more,next button,sequence,idle game,tab
**Support URL:** https://github.com/david-shortman/clickster/issues
**Privacy policy URL:** https://github.com/david-shortman/clickster/blob/main/PRIVACY_POLICY.md
**App privacy answer:** Data Not Collected

## Summary (Firefox, live December 28)

Free, open-source auto clicker. Pick the exact button, how often, and when to stop. No ads, no tracking, no account.

## Description

Clicks exactly what you choose, and nothing else.

Clickster is a free, open-source tool, made as a public good. You pick the button, how often to click it and when to stop, and it does just that.

No ads, no tracking, no account, nothing to sell you. It can only see the page you're on, unless you allow more.

Some pages make you click the same button over and over. Clickster does it for you.

Click the Clickster icon, pick a button, choose how often, and press Start.

GOOD FOR
• "Load more" and "Show older" on long lists
• Refresh buttons on dashboards and queues
• Idle and clicker games, including canvas games
• Testing a button on a site you're building
• Saving your hands from repetitive clicking

WHAT IT DOES
• Clicks any element, or an exact point in a canvas game
• Runs several targets, each at its own rate
• Clicks in order: waits for each step to appear, clicks it, moves on
• Stops after a number of clicks, or when the button is gone
• Keeps going after the page reloads
• Tells you when a target is missing or covered, instead of quietly doing nothing
• Starts and stops with a keyboard shortcut

PRIVATE
No account, no analytics, no server. Your targets stay on your device. Open source.

Some sites don't allow automated clicking. Check their rules first. Clickster works on web pages only, not desktop apps.

## What's new in 2.2.0

• Lists where each row has its own id: tick "then the next one like it in the list" to work down the list. Off unless you ask, and it never goes back up
• After a reload, your targets come back in the popup, stopped, with a note saying why
• Fixed: after a reload without all-sites access, the shortcut didn't start clicking
• In Chrome, the popup says that background tabs are slowed down

## What's new in 2.1.1

• Fixed: in a list where each row has its own id, Clickster could go on to click the last row left, even though you picked a different one

## What's new in 2.1.0

• Click in order: line up steps, and Clickster waits for each one
• Start and stop with Alt+Shift+C
• The toolbar badge shows when Clickster is clicking, and when it's stuck
• The popup says when a target isn't on the page or is covered
• Stop after a number of clicks, or when the button is gone
• Picking a button no longer presses it
• Never clicks something else that took the button's place
• Waits for disabled buttons, and reaches buttons inside web components
• Fixed: targets that loaded late were forgotten

## Notes for App Review

To test: open the app, turn on Clickster in Safari's Extensions settings, and open any page with a button. Click the Clickster toolbar icon, choose "Select an element", allow access, click the button, open the popup again and press Start. The count goes up. No account is needed.
