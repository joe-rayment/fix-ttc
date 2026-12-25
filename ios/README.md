# Where's my friggin' streetcar — personal iPhone app

A thin native shell around the same page that's on GitHub Pages. The app supplies location and compass
heading itself, so there are **no web permission prompts**: iOS asks for location once, ever. It's
unaffected by Safari private browsing, opens straight into the radar and re-pings when you come back to it.

It loads https://joe-rayment.github.io/wheres-my-friggin-streetcar/ (built from `web/`), so every deploy updates the app on its next
launch; only changes to `StreetcarApp.swift` need a reinstall. The plain website keeps working on its own for demos.

## Direction when TTC sends none
During a disruption, UmoIQ (the feed the page uses) often sends cars on a diversion, or held in a queue, with no trip
and no heading. TTC's GTFS-realtime feed (`bustime.ttc.ca`) still has their bearing, but its server doesn't let a web
page read it. The app fetches it for the page (`TTCFeed` in `StreetcarApp.swift`; only that feed). New bridge:
**reinstall once** to get it.

## When the compass is wrong
A magnet in the case, a streetcar or rails can throw it off. The page deals with that (see "When the compass is wrong" in
the main README), but needs what only the app can give it here: how sure iOS is of each reading, the gyro, and whether
you're on foot. The app also lets iOS show its own "tilt the screen" calibration when a reading is worse than ±30°.
New bridge: **reinstall once** to get it. Until then the app works as before.

Still wrong? Take off a magnetic case, and check that Settings → Privacy & Security → Location Services → System Services →
**Compass Calibration** is on.

## Haptics
Safari gives a web page no way to the Taptic Engine; the app does. After a ping, each marker taps as the radar
line reaches it, so you can read the radar without looking:

| You feel | It means |
|---|---|
| a crisp tap | a streetcar or train coming toward you; the harder, the nearer |
| a soft tap | one moving away (the hollow markers) |
| a faint light tap | a replacement bus near you |
| iOS's "success" taps | the vehicle right beside you is a real streetcar |
| iOS's "warning" taps | the vehicle right beside you is a replacement bus |
| iOS's "error" taps | the ping failed (no location, feeds unreachable) |

PING, opening a marker's card and the compass button tap too. Markers the line reaches together share one tap
(the one coming toward you wins). With Reduce Motion on there's no line to follow, so a ping gives one tap, for the
nearest. Nothing plays when Settings → Sounds & Haptics → **System Haptics** is off.

The app only plays what the page asks for (`Haptics` in `StreetcarApp.swift`; the page's side is "haptics" in
`web/index.html`), so the feel can change with a deploy. Adding the bridge itself was a change to the app:
**reinstall once** (Run from Xcode, or the next TestFlight build) to get haptics.

## Install (Mac + Xcode + iPhone)
1. Install Xcode (Mac App Store) and XcodeGen: `brew install xcodegen`
2. `cd ios && xcodegen && open Streetcar.xcodeproj`
3. Xcode → Settings → Accounts → add your Apple ID.
4. Select the **Streetcar** target → Signing & Capabilities → Team: your Personal Team.
   If Xcode says the bundle ID is taken, change it (e.g. add your initials) in `project.yml` and re-run `xcodegen`.
5. Plug in the iPhone, tap Trust. On the iPhone: Settings → Privacy & Security → **Developer Mode** → on (restarts).
6. Choose your iPhone as the run destination → **Run** (⌘R).
7. First time only, on the iPhone: Settings → General → VPN & Device Management → trust your developer app.
8. Open **Streetcar?** → **Allow While Using App**.

No Homebrew? Xcode → File → New → Project → iOS App (SwiftUI, name `Streetcar`), replace its
`StreetcarApp.swift` with this one, delete `ContentView.swift`, replace `Assets.xcassets` with this one, and
under the target's Info tab add *Privacy – Location When In Use Usage Description*.

## How long it lasts
- **Free Apple ID:** the app stops opening after 7 days. Plug in (or enable Xcode → Window → Devices →
  *Connect via network*) and press Run again to renew.
- **Apple Developer Program (US$99/yr):** installs last a year; TestFlight also works.

## Automatic TestFlight builds (optional, needs the paid program)
The iOS workflow compiles every change to `ios/`. To also have it sign and upload each `main` build to TestFlight
(then install/update from the TestFlight app, no cable):
1. App Store Connect → Apps → **+** → New App with bundle ID `io.github.joe-rayment.railsonar` (register it under
   Certificates, Identifiers & Profiles first if it isn't listed).
2. App Store Connect → Users and Access → Integrations → App Store Connect API → generate a key with **App Manager** access.
3. GitHub repo → Settings → Secrets and variables → Actions:
   - Variables: `ASC_KEY_ID` (key ID), `ASC_ISSUER_ID` (issuer ID), `APPLE_TEAM_ID` (Membership details → Team ID)
   - Secret: `ASC_KEY_P8` (the contents of the downloaded `.p8` file)
4. Re-run the *iOS app* workflow. Builds appear in TestFlight under internal testing (no review needed for yourself).

## Open it fast
- Action Button (15 Pro and later): Settings → Action Button → App → **Streetcar?**
- Control Center or Lock Screen: add a control → Open App → **Streetcar?**
- Any iPhone: Settings → Accessibility → Touch → Back Tap → Double Tap → a Shortcut that opens **Streetcar?**
