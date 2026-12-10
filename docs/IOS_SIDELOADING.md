# Installing Nusxa on iPhone for free (SideStore + unsigned IPA)

This guide gets a **standalone Nusxa app** (own icon, own bundle id — not an Expo Go preview)
onto an iPhone **without paying for the Apple Developer Program**. It uses:

1. GitHub Actions to compile an **unsigned IPA** (free macOS minutes; the repo is public).
2. **SideStore** to sign that IPA with a free Apple ID and keep re-signing it on-device.

Verified against SideStore's official docs on 2026-12-10.

---

## How it works

```
GitHub Actions (macOS, free)        One-time PC setup            iPhone (no PC afterwards)
expo prebuild + xcodebuild    →     iloader installs      →     SideStore re-signs Nusxa
produces Nusxa-unsigned.ipa         SideStore (free ID)          every 7 days over Wi-Fi
```

- The PC is needed **once** for the initial SideStore install. After that, refresh happens
  on the phone as long as **LocalDevVPN is connected** and the phone is on **Wi-Fi**.
- Free Apple ID certificates last **7 days**. They are renewed by SideStore, not by a computer.

## What you get / what you give up

| | |
|---|---|
| Standalone app | Own icon, bundle id `com.nusxa.app`, own splash — not the Expo Go shell |
| Cost | $0 |
| Expiry | 7 days per signing, renewed by refresh |
| App limit | 3 sideloaded apps total, including SideStore itself |
| App IDs | Max 10 new App IDs per week |
| Push notifications | Remote push unavailable (free provisioning can't sign it); **local dose reminders work** |
| Developer Mode | Must stay on while using sideloaded apps; some banking apps refuse to run with it on |
| Data | Installing a newer build over the existing app keeps app data |

---

## Requirements

- iPhone with a **passcode**, **iOS/iPadOS 15.0+**
- A **Windows PC** (64-bit) — only for the initial setup
- USB cable
- A free **Apple ID** (a secondary/throwaway one is fine)
- **Wi-Fi** on the phone (mobile data is not enough for refresh)
- ~30 minutes the first time

---

## Part 1 — Build the unsigned IPA (no Apple account needed)

The workflow lives at `.github/workflows/ios-unsigned.yml` and is manual-only.

1. Open the repo on GitHub → **Actions** → **iOS unsigned IPA** → **Run workflow**
   (branch: `main`) → **Run workflow**.
2. Wait 10–15 minutes. It runs `expo prebuild`, `pod install`, `xcodebuild` with signing
   disabled, then uploads the IPA.
3. Open the finished run → **Artifacts** → download **`Nusxa-unsigned-ipa`**
   (kept 14 days; GitHub asks you to be signed in even for public repos).
4. Unzip it. You get **`Nusxa-unsigned.ipa`**.

The workflow strips the `aps-environment` entitlement on purpose: a free Apple ID cannot
provision Push Notifications, and leaving it in would make signing fail. Local scheduled
notifications are unaffected.

> Rebuild any time you want a newer version — run the workflow again. Installing the new
> IPA over the old one keeps data.

### Getting the IPA onto the phone

Any of these works; no PC app needed for this step:

- Upload `Nusxa-unsigned.ipa` to **iCloud Drive** in a browser on the PC, then open the
  **Files** app on the iPhone and download it.
- Or send it to yourself (AirDrop from another Apple device, cloud storage link, etc.).

It must be a file in the iPhone's **Files** app for SideStore to pick it up.

---

## Part 2 — One-time PC setup (iloader + SideStore)

Based on SideStore's official prerequisites and install pages.

### On the PC (Windows)

1. Install **iTunes directly from Apple** (not the Microsoft Store version):
   `https://www.apple.com/itunes/download/win64` — open it once so the Apple Mobile Device
   service starts. If iTunes fails, the **Apple Devices** app from the Microsoft Store is
   the documented fallback.
2. Download and install **iloader** (MSI recommended):
   `https://github.com/nab138/iloader/releases/latest/download/iloader-windows-x64.msi`
3. Connect the iPhone with the cable. If asked on the phone, **Trust** the computer and
   enter the passcode.
4. Open **iloader**, sign in with the Apple ID (case-sensitive). It does not have to be
   the account signed into iCloud.
5. Select the iPhone → **Install SideStore (Stable)**.

### On the iPhone

1. **Settings → General → VPN & Device Management** → under *Developer App*, select your
   Apple ID → **Trust**.
2. iOS 16 and later: **Settings → Privacy & Security** → scroll down → turn on
   **Developer Mode** → restart when prompted.
3. Install **LocalDevVPN** from the App Store:
   `https://apps.apple.com/app/localdevvpn/id6755608044`
4. Open **LocalDevVPN** → **Connect** (allow the VPN configuration).
5. Open **SideStore** → sign in with the **same Apple ID** used in iloader.
6. Go to **My Apps** → tap the **"7 DAYS"** counter next to SideStore.
   If asked to revoke or create a signing certificate, tap **Yes / Refresh Now**.
   This step changes SideStore to its own App Group and is required after a fresh install.

Keep **LocalDevVPN connected whenever you install, update, or refresh** anything in
SideStore. It is a loopback VPN to your own device: no remote server, no traffic routed
elsewhere, no battery impact per SideStore's FAQ.

> The pairing file can expire after an iOS update or reset (and occasionally at random).
> If refresh stops working with a pairing error, regenerate it following
> `https://docs.sidestore.io/docs/advanced/pairing-file`.

---

## Part 3 — Install Nusxa

1. Make sure **LocalDevVPN is connected**.
2. Confirm `Nusxa-unsigned.ipa` is downloaded in the iPhone **Files** app.
3. Open **SideStore → My Apps** → tap **+** → choose `Nusxa-unsigned.ipa`.
4. Wait for signing and install. Nusxa appears on the Home Screen with its own icon.
5. Launch it. (The developer certificate was already trusted in Part 2.)

If SideStore asks whether to revoke a certificate or create a new one, accept — it manages
the free certificate automatically.

---

## Part 4 — Keeping it alive (the weekly ritual)

Free certificates expire after 7 days. SideStore refreshes apps automatically in the
background when LocalDevVPN is connected and the phone is on Wi-Fi, but iOS throttles
background work, so do a manual pass as well.

**Once a week (~30 seconds):**

1. Connect LocalDevVPN.
2. Open SideStore → **My Apps**.
3. Tap the days counter next to **SideStore** and next to **Nusxa**.
   Both should jump back to 7 days.

If an app shows as unavailable/expired and SideStore itself is still valid, refresh from
**My Apps** and it opens again. If *everything* has been expired for days (SideStore
included), reinstall SideStore from the PC following Part 2 — this is the only case where
the PC is needed again.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| "Unable to install" / signing fails | LocalDevVPN is not connected. Connect it and retry. |
| Login error in SideStore | Anisette server issue. SideStore **Settings → Anisette URL** → pick an official server. |
| Apple ID locked warning | Old shared Anisette servers cause this. Use official servers or host your own (SideStore docs → Advanced → Anisette). |
| "Maximum number of apps" | Free accounts allow 3 apps including SideStore. Remove one or use a paid account. |
| "Too many App IDs" | 10 new App IDs per week. Wait, or reuse the same apps. |
| App stops opening after ~7 days | Not refreshed. Open SideStore, connect VPN, tap the days counter. |
| Refresh fails with a pairing error | Pairing file expired (often after iOS update). Regenerate per SideStore docs. |
| Bank/other apps refuse to open | They detect Developer Mode. Turn it off only when not using sideloaded apps — sideloaded apps stop launching while it is off. |
| Workflow run is red | Open the failing step in Actions. Usual suspects: Xcode/macOS runner version, CocoaPods install, or `xcodebuild` scheme name. The artifact only exists if all steps pass. |
| Nusxa missing local reminders | Expected only if notifications were never enabled in-app; local scheduling works. Remote push is not available with free signing. |

---

## Alternatives (and why they are not the default here)

| Option | Result | Catch |
|---|---|---|
| **SideStore (this guide)** | Free, standalone, auto-renewed | 7-day renewal cycle, 3-app limit, Developer Mode |
| **xtool (WSL)** | Free sign + install of an existing IPA | Same 7-day limit; needs WSL, Swift toolchain, USB passthrough, Xcode.xip; can't compile React Native (no CocoaPods/storyboard support on Linux/Windows) |
| **Apple Developer Program** | 365-day certificates, TestFlight, App Store | $99/year |
| **TrollStore** | Truly permanent unsigned installs | Only iOS 14.0b2–16.6.1 and 17.0. Not available on iOS 17.0.1+ or 18+/26 |
| **Expo Go** | Free, no build, no expiry | Runs inside the Expo Go shell; not a standalone app |
| **Android APK** | Already permanent and free | Android only |

---

## Security notes

- SideStore authenticates with your Apple ID against Apple and an Anisette server (it
  generates a virtual Mac entry in your account to complete login). Use a secondary
  Apple ID if that makes you uncomfortable.
- Nusxa's IPA is built by GitHub Actions from this repository's source; the unsigned
  artifact is signed locally by SideStore on your device.
- LocalDevVPN is a loopback VPN used to talk to the device's own services; SideStore's
  FAQ states no remote servers are involved.

---

## References

- SideStore requirements: <https://docs.sidestore.io/docs/installation/prerequisites>
- SideStore install steps: <https://docs.sidestore.io/docs/installation/install>
- SideStore FAQ (limits, VPN, Anisette): <https://docs.sidestore.io/docs/faq>
- Pairing file regeneration: <https://docs.sidestore.io/docs/advanced/pairing-file>
- iloader: <https://iloader.app>
- LocalDevVPN (App Store): <https://apps.apple.com/app/localdevvpn/id6755608044>
- iTunes for Windows (Apple): <https://www.apple.com/itunes/download/win64>
- Build workflow: `.github/workflows/ios-unsigned.yml`
