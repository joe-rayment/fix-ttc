# Rail Sonar — personal iPhone app

A thin native shell around the same page that's on GitHub Pages. The app supplies location and compass
heading itself, so there are **no web permission prompts**: iOS asks for location once, ever. It's
unaffected by Safari private browsing, opens straight into the radar and re-pings when you come back to it.

It loads https://joe-rayment.github.io/fix-ttc/ (built from `web/`), so every deploy updates the app on its next
launch; only changes to `RailSonarApp.swift` need a reinstall. The plain website keeps working on its own for demos.

## Install (Mac + Xcode + iPhone)
1. Install Xcode (Mac App Store) and XcodeGen: `brew install xcodegen`
2. `cd ios && xcodegen && open RailSonar.xcodeproj`
3. Xcode → Settings → Accounts → add your Apple ID.
4. Select the **RailSonar** target → Signing & Capabilities → Team: your Personal Team.
   If Xcode says the bundle ID is taken, change it (e.g. add your initials) in `project.yml` and re-run `xcodegen`.
5. Plug in the iPhone, tap Trust. On the iPhone: Settings → Privacy & Security → **Developer Mode** → on (restarts).
6. Choose your iPhone as the run destination → **Run** (⌘R).
7. First time only, on the iPhone: Settings → General → VPN & Device Management → trust your developer app.
8. Open Rail Sonar → **Allow While Using App**.

No Homebrew? Xcode → File → New → Project → iOS App (SwiftUI, name `RailSonar`), replace its
`RailSonarApp.swift` with this one, delete `ContentView.swift`, replace `Assets.xcassets` with this one, and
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
- Action Button (15 Pro and later): Settings → Action Button → App → Rail Sonar.
- Control Center or Lock Screen: add a control → Open App → Rail Sonar.
- Any iPhone: Settings → Accessibility → Touch → Back Tap → Double Tap → a Shortcut that opens Rail Sonar.
