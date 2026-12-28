// Runs the Safari build in WebKit's own extension engine (macOS 15.4+), since
// WebDriver can't load extensions into Safari. Run: npm run test:safari
// It clicks through the real popup; the page events and the shortcut are sent
// by code. Each mode is a different answer to the all-sites permission prompt.
import AppKit
import WebKit
let mode = CommandLine.arguments[1]   // grant | deny | never
let ext = URL(fileURLWithPath: CommandLine.arguments[2])
let page = URL(string: "http://localhost:\(CommandLine.arguments[3])/use-cases.html?queue")!
WKWebExtension.MatchPattern.registerCustomURLScheme("safari-web-extension")
var failures = 0
@MainActor func check(_ ok: Bool, _ what: String) { say((ok ? "  ok   " : "  FAIL ") + what); if !ok { failures += 1 } }
@MainActor func presses(_ w: WKWebView) async -> Int { (try? await w.evaluateJavaScript("n.a")) as? Int ?? -1 }
func say(_ s: String) { print(s); fflush(stdout) }
@MainActor final class Tab: NSObject, WKWebExtensionTab {
  let web: WKWebView; weak var win: Win?
  init(_ w: WKWebView) { web = w }
  func webView(for c: WKWebExtensionContext) -> WKWebView? { web }
  func window(for c: WKWebExtensionContext) -> (any WKWebExtensionWindow)? { win }
  func url(for c: WKWebExtensionContext) -> URL? { web.url }
  func isSelected(for c: WKWebExtensionContext) -> Bool { true }
  func isLoadingComplete(for c: WKWebExtensionContext) -> Bool { !web.isLoading }
  func shouldGrantPermissionsOnUserGesture(for c: WKWebExtensionContext) -> Bool { true }
}
@MainActor final class Win: NSObject, WKWebExtensionWindow {
  let tab: Tab; init(_ t: Tab) { tab = t }
  func tabs(for c: WKWebExtensionContext) -> [any WKWebExtensionTab] { [tab] }
  func activeTab(for c: WKWebExtensionContext) -> (any WKWebExtensionTab)? { tab }
}
@MainActor final class Host: NSObject, WKWebExtensionControllerDelegate {
  var win: Win!; var popup: WKWebView?
  func webExtensionController(_ c: WKWebExtensionController, openWindowsFor x: WKWebExtensionContext) -> [any WKWebExtensionWindow] { [win] }
  func webExtensionController(_ c: WKWebExtensionController, focusedWindowFor x: WKWebExtensionContext) -> (any WKWebExtensionWindow)? { win }
  func webExtensionController(_ c: WKWebExtensionController, promptForPermissionMatchPatterns p: Set<WKWebExtension.MatchPattern>, in t: (any WKWebExtensionTab)?, for x: WKWebExtensionContext, completionHandler h: @escaping (Set<WKWebExtension.MatchPattern>, Date?) -> Void) {
    say("  prompt patterns \(p.map(\.string)) -> \(mode)")
    if mode == "grant" { h(p, nil) } else if mode == "deny" { h([], nil) } else { held.append { h([], nil) } }
  }
  func webExtensionController(_ c: WKWebExtensionController, promptForPermissionToAccess u: Set<URL>, in t: (any WKWebExtensionTab)?, for x: WKWebExtensionContext, completionHandler h: @escaping (Set<URL>, Date?) -> Void) {
    say("  prompt urls \(u) -> \(mode)")
    if mode == "grant" { h(u, nil) } else if mode == "deny" { h([], nil) } else { held.append { h([], nil) } }
  }
  var held: [() -> Void] = []
  func webExtensionController(_ c: WKWebExtensionController, presentActionPopup a: WKWebExtension.Action, for x: WKWebExtensionContext, completionHandler h: @escaping ((any Error)?) -> Void) {
    popup = a.popupWebView; say("  popup shown"); h(nil)
  }
}
@MainActor func js(_ w: WKWebView?, _ s: String) async -> String {
  guard let w else { return "no webview" }
  do { return "\(String(describing: try await w.evaluateJavaScript(s)))" } catch { return "JSERR \(error)" }
}
func nap(_ s: Double) async { try? await Task.sleep(nanoseconds: UInt64(s * 1e9)) }
@MainActor func run() async {
  let host = Host()
  do {
    let e = try await WKWebExtension(resourceBaseURL: ext)
    say("manifest errors: \(e.errors)")
    say("optional patterns: \(e.optionalPermissionMatchPatterns.map(\.string)) perms: \(e.requestedPermissions.map(\.rawValue))")
    let ctl = WKWebExtensionController(configuration: .nonPersistent()); ctl.delegate = host
    let cfg = WKWebViewConfiguration(); cfg.webExtensionController = ctl
    let web = WKWebView(frame: NSRect(x: 0, y: 0, width: 800, height: 600), configuration: cfg)
    let nswin = NSWindow(contentRect: web.frame, styleMask: [.titled], backing: .buffered, defer: false)
    nswin.contentView = web; nswin.orderBack(nil)
    let tab = Tab(web); host.win = Win(tab); tab.win = host.win
    let ctx = WKWebExtensionContext(for: e); ctx.baseURL = URL(string: "safari-web-extension://AAAA-BBBB")!; ctx.isInspectable = true
    for p in e.requestedPermissions { ctx.setPermissionStatus(.grantedExplicitly, for: p) }
    try ctl.load(ctx)
    ctl.didOpenWindow(host.win); ctl.didOpenTab(tab); ctl.didFocusWindow(host.win)
    web.load(URLRequest(url: page)); await nap(1.5)
    do { try await ctx.loadBackgroundContent(); say("background: loaded") } catch { say("background: FAILED \(error)") }
    for c in ctx.commands { say("command \(c.id) key=\(c.activationKey ?? "NONE") mods=\(c.modifierFlags.rawValue) title=\(c.title)") }
    func toggle() { for c in ctx.commands where c.id == "toggle-clicking" { ctx.performCommand(c) } }
    toggle(); await nap(1.2)
    check((await js(web, "document.getElementById('clickster-notice')?.textContent")).contains("No targets"), "the shortcut explains itself with no targets")
    ctx.performAction(for: tab); await nap(1.2)
    _ = await js(host.popup, "document.getElementById('select-element-btn').click(); 1"); await nap(1.5)
    _ = await js(web, """
      (()=>{const b=document.querySelector('.r'),r=b.getBoundingClientRect(),
        o={bubbles:true,cancelable:true,composed:true,clientX:r.x+20,clientY:r.y+10};
      for(const t of ['pointerover','mouseover','pointermove','mousemove','pointerdown','mousedown','pointerup','mouseup','click'])
        b.dispatchEvent(new MouseEvent(t,o))})();1
      """)
    await nap(0.8)
    check(await presses(web) == 0, "picking doesn't press the button")
    ctx.performAction(for: tab); await nap(1.2)
    check((await js(host.popup, "document.getElementById('targets-list').innerText")).contains("Refresh"), "the popup lists the target")
    _ = await js(host.popup, "document.getElementById('start-btn').click(); 1"); await nap(2.8)
    check(await presses(web) >= 2, "Start clicks")
    check(ctx.action(for: tab)?.badgeText == "ON", "the badge says ON")
    toggle(); await nap(0.8)
    let stopped = await presses(web); await nap(1.6)
    check(await presses(web) == stopped, "the shortcut stops")
    toggle(); await nap(1.8)
    check(await presses(web) > stopped, "the shortcut starts")
    web.reload(); await nap(3)
    if mode == "grant" {
      check(await presses(web) > 0, "it carries on after a reload")
    } else {
      // Only this page was ever allowed, so a reload ends Clickster's access
      // until the next toolbar click or shortcut.
      check(await presses(web) == 0, "it stops after a reload without all-sites access")
      ctx.action(for: tab)?.closePopup(); host.popup = nil; await nap(0.5)
      ctx.performAction(for: tab); await nap(1.5)
      check((await js(host.popup, "document.getElementById('targets-list').innerText")).contains("Refresh"), "the popup still lists the target after a reload")
      check((await js(host.popup, "document.body.innerText")).contains("page reloaded"), "the popup says why it stopped")
      check(await presses(web) == 0, "opening the popup doesn't start clicking")
      web.reload(); await nap(1.5)
      toggle(); await nap(2.5)
      check(await presses(web) > 0, "after a reload the shortcut starts it")
    }
    for e in ctx.errors { say("context error: \(e as NSError) \((e as NSError).userInfo)") }
  } catch { check(false, "\(error)") }
  exit(failures == 0 ? 0 : 1)
}
let app = NSApplication.shared; app.setActivationPolicy(.accessory)
Task { @MainActor in await run() }
app.run()
