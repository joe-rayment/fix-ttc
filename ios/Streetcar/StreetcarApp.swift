// Where's my friggin' streetcar — personal iPhone app.
//
// A full-screen web view of the same page that's on GitHub Pages (built from web/), so every deploy updates
// the app with no reinstall: it fetches the latest page at launch and after a long break. The app supplies location
// and compass heading itself (Core Location), so the page never shows a web permission prompt: iOS asks for location
// once, the first time the app runs. It also plays the haptics the page asks for (Haptics, below), which a web page
// in Safari cannot do.

import CoreLocation
import CoreMotion
import SwiftUI
import WebKit

let appURL = URL(string: "https://joe-rayment.github.io/wheres-my-friggin-streetcar/")!
let background = UIColor(red: 0x06 / 255, green: 0x11 / 255, blue: 0x0D / 255, alpha: 1)

@main
struct StreetcarApp: App {
    @Environment(\.scenePhase) private var phase
    @State private var shell = Shell()

    var body: some Scene {
        WindowGroup {
            SonarView(web: shell.web)
                .ignoresSafeArea()
                .background(Color(uiColor: background))
                .preferredColorScheme(.dark)
        }
        .onChange(of: phase, initial: true) { _, p in shell.setActive(p == .active) }
    }
}

struct SonarView: UIViewRepresentable {
    let web: WKWebView
    func makeUIView(context: Context) -> WKWebView { web }
    func updateUIView(_ view: WKWebView, context: Context) {}
}

@MainActor
final class Shell: NSObject, CLLocationManagerDelegate, WKNavigationDelegate, WKUIDelegate {
    let web: WKWebView
    private let location = CLLocationManager()
    private let motion = CMMotionManager()
    private var pageReady = false, loadFailed = false, active = false
    private var loadedAt = Date.distantPast
    private var lastFix: CLLocation?
    private var lastHeading: Double?
    private var headingError = -1.0 // ± degrees; under 0: no reading to go by
    private var swing: Double? // how far the phone has turned clockwise by its gyro, which magnets don't touch
    private var shake = 0.0 // how much it's jolted, m/s² over the last second or so: tells the page you're on foot
    private var swingSent = (value: 0.0, at: Date.distantPast)

    override init() {
        let config = WKWebViewConfiguration()
        // tells the page to take location + heading from the app instead of asking the browser
        config.userContentController.addUserScript(
            WKUserScript(source: "window.RAIL_NATIVE = true;", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        config.userContentController.add(Haptics(), name: "haptic") // window.webkit.messageHandlers.haptic
        config.userContentController.addScriptMessageHandler(TTCFeed(), contentWorld: .page, name: "ttc") // …messageHandlers.ttc
        web = WKWebView(frame: .zero, configuration: config)
        super.init()
        web.isOpaque = false
        web.backgroundColor = background
        web.scrollView.backgroundColor = background
        web.scrollView.isScrollEnabled = false
        web.scrollView.bounces = false
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.allowsLinkPreview = false
        web.navigationDelegate = self
        web.uiDelegate = self
        loadPage()

        location.delegate = self
        location.desiredAccuracy = kCLLocationAccuracyBestForNavigation // the most accurate iOS offers; the app is only open for seconds
        location.distanceFilter = kCLDistanceFilterNone // keep fixes coming while you stand still: the first one after opening is often rough
        location.headingFilter = 1
        location.requestWhenInUseAuthorization()
    }

    // always the latest deploy: skip the HTTP cache for the page itself
    private func loadPage() {
        loadFailed = false
        loadedAt = Date()
        web.load(URLRequest(url: appURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20))
    }

    func setActive(_ isActive: Bool) {
        active = isActive
        if isActive {
            // after a failed load or a long break, reload to pick up any new deploy
            if loadFailed || Date().timeIntervalSince(loadedAt) > 30 * 60 { pageReady = false; loadPage() }
            startUpdates()
            js("railNative.foreground()") // re-ping if the last one is stale
        } else {
            location.stopUpdatingLocation()
            location.stopUpdatingHeading()
            motion.stopDeviceMotionUpdates()
            swing = nil // it starts over
        }
    }

    private var authorized: Bool {
        let s = location.authorizationStatus
        return s == .authorizedWhenInUse || s == .authorizedAlways
    }

    private func startUpdates() {
        guard active, authorized else { return }
        location.startUpdatingLocation()
        if CLLocationManager.headingAvailable() { location.startUpdatingHeading() }
        guard motion.isDeviceMotionAvailable, !motion.isDeviceMotionActive else { return }
        motion.deviceMotionUpdateInterval = 0.1
        motion.startDeviceMotionUpdates(using: .xArbitraryZVertical, to: .main) { [weak self] m, _ in
            guard let m else { return }
            let a = m.attitude, u = m.userAcceleration
            // clockwise, the same however the phone is tilted (WebKit's alpha, the other way round)
            let turn = -(a.yaw + (cos(a.roll) < 0 ? .pi : 0)) * 180 / .pi
            let jolt = (u.x * u.x + u.y * u.y + u.z * u.z) * 9.81 * 9.81
            MainActor.assumeIsolated { self?.turned(turn, jolt) }
        }
    }

    private func js(_ call: String) {
        guard pageReady else { return }
        web.evaluateJavaScript("window.railNative && window.\(call)", completionHandler: nil)
    }

    private func sendFix() {
        guard let l = lastFix else { return }
        let c = l.coordinate, acc = max(0, l.horizontalAccuracy), t = l.timestamp.timeIntervalSince1970 * 1000
        js("railNative.position(\(c.latitude), \(c.longitude), \(acc), \(t))")
    }

    private func turned(_ to: Double, _ jolt: Double) {
        swing = to
        shake = (shake * shake * 0.9 + jolt * 0.1).squareRoot()
        // when it has turned, and once a second regardless: the page takes a longer silence for a fresh start
        if abs(to - swingSent.value) >= 0.5 || Date().timeIntervalSince(swingSent.at) > 1 { sendHeading() }
    }

    private func sendHeading() {
        guard lastHeading != nil || swing != nil else { return }
        if let swing { swingSent = (swing, Date()) }
        let say = { (v: Double?) in v.map { "\($0)" } ?? "null" }
        js("railNative.heading(\(say(lastHeading)), \(say(lastHeading == nil ? nil : headingError)), \(say(swing)), \(shake))")
    }

    // MARK: Core Location (callbacks arrive on the main thread: the manager was created there)

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        MainActor.assumeIsolated {
            switch location.authorizationStatus {
            case .authorizedWhenInUse, .authorizedAlways: startUpdates()
            case .denied, .restricted: js("railNative.denied()")
            default: break
            }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let l = locations.last else { return }
        MainActor.assumeIsolated { lastFix = l; sendFix() }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateHeading newHeading: CLHeading) {
        // true north when iOS has a location fix; otherwise magnetic, corrected for Toronto (~10° W)
        let h = newHeading.trueHeading >= 0 ? newHeading.trueHeading : newHeading.magneticHeading - 10.1
        let error = newHeading.headingAccuracy
        MainActor.assumeIsolated { lastHeading = h; headingError = error; sendHeading() }
    }

    // iOS asks this when the magnetic field around the phone changes: show its "tilt to calibrate" screen if the compass needs it
    nonisolated func locationManagerShouldDisplayHeadingCalibration(_ manager: CLLocationManager) -> Bool {
        MainActor.assumeIsolated { headingError < 0 || headingError > 30 }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {}

    // MARK: Web view

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pageReady = true
        if location.authorizationStatus == .denied || location.authorizationStatus == .restricted { js("railNative.denied()") }
        sendFix()
        sendHeading()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
        pageReady = false
        loadFailed = true
        webView.loadHTMLString("""
            <meta name="viewport" content="width=device-width,initial-scale=1">
            <body style="margin:0;height:100vh;display:grid;place-items:center;background:#06110d;color:#86a397;
              font:16px -apple-system,sans-serif;text-align:center">
              <div>No connection.<br><br><a style="color:#38e39a" href="\(appURL.absoluteString)">Try again</a></div></body>
            """, baseURL: nil)
    }

    // links that open a new window (the "Maps ↗" link) go to the real app
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url { UIApplication.shared.open(url) }
        return nil
    }
}

/// TTC feeds a web page isn't allowed to read (TTC's server sends no CORS header), fetched for the page: only TTC's
/// GTFS-realtime feeds. The page takes the bearing of cars that the UmoIQ feed sends no heading for (a diversion, or
/// cars held in a queue) from its vehicle positions. See "headings the feed leaves out" in web/index.html.
///
///     const base64 = await window.webkit.messageHandlers.ttc.postMessage("https://bustime.ttc.ca/gtfsrt/vehicles")
@MainActor
final class TTCFeed: NSObject, WKScriptMessageHandlerWithReply {
    private static let allowed = "https://bustime.ttc.ca/gtfsrt/"

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) async -> (Any?, String?) {
        guard let s = message.body as? String, s.hasPrefix(Self.allowed), let url = URL(string: s) else {
            return (nil, "not a TTC feed")
        }
        do {
            let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
            let (data, response) = try await URLSession.shared.data(for: request)
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { return (nil, "TTC feed unavailable") }
            return (data.base64EncodedString(), nil)
        } catch {
            return (nil, error.localizedDescription)
        }
    }
}

/// Haptics for the page. Safari gives a web page no way to the Taptic Engine; this app does. The page decides what
/// to play and when (a tap as the radar line reaches each marker, and so on: see "haptics" in web/index.html), and
/// this only plays it, so how the app feels changes with a deploy and needs no reinstall.
///
///     window.webkit.messageHandlers.haptic.postMessage(m), where m is one of
///       { impact: "light" | "medium" | "heavy" | "soft" | "rigid", intensity: 0...1 }
///       { notify: "success" | "warning" | "error" }
///       { selection: true }
///       { prepare: true }    wakes the Taptic Engine so the taps that follow in the next seconds are on time
///
/// iOS plays nothing when Settings → Sounds & Haptics → System Haptics is off.
@MainActor
final class Haptics: NSObject, WKScriptMessageHandler {
    private let impacts: [String: UIImpactFeedbackGenerator]
    private let notification = UINotificationFeedbackGenerator()
    private let selection = UISelectionFeedbackGenerator()

    override init() {
        impacts = [
            "light": UIImpactFeedbackGenerator(style: .light), "medium": UIImpactFeedbackGenerator(style: .medium),
            "heavy": UIImpactFeedbackGenerator(style: .heavy), "soft": UIImpactFeedbackGenerator(style: .soft),
            "rigid": UIImpactFeedbackGenerator(style: .rigid),
        ]
        super.init()
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let m = message.body as? [String: Any] else { return }
        if let style = m["impact"] as? String, let generator = impacts[style] {
            let intensity = (m["intensity"] as? Double) ?? 1
            generator.impactOccurred(intensity: CGFloat(min(1, max(0, intensity))))
        } else if let kind = m["notify"] as? String {
            switch kind {
            case "success": notification.notificationOccurred(.success)
            case "warning": notification.notificationOccurred(.warning)
            case "error": notification.notificationOccurred(.error)
            default: break
            }
        } else if m["selection"] != nil {
            selection.selectionChanged()
        } else if m["prepare"] != nil {
            impacts.values.forEach { $0.prepare() }
            notification.prepare()
            selection.prepare()
        }
    }
}
