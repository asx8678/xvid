# xHelper for Safari — local macOS build

Independent port of xHelper 4.0.9. No account, App Store, login item, helper server or runtime dependencies. **The bundle was built and registered, but Safari has not been enabled or tested end-to-end.** See [verification](VERIFICATION.md).

## Build and enable

1. On this Mac the local build already exists. To rebuild with Apple's Command Line Tools (tested: Swift 6.4.2, macOS 27.2 SDK), run from this directory:

   ```sh
   ./build-local.sh
   open "$HOME/Library/Developer/Xcode/DerivedData/xHelper-local/xHelper.app"
   ```

   The windowless app registers its extension, then exits when idle. Leave the app in place. DerivedData can be cleaned by Xcode; rebuild or keep **one** copy in `~/Applications` and open that copy instead. No browser extension works from the `Web/` folder alone with this native bridge.

2. In **Safari → Settings → Advanced**, turn on **Show features for web developers**. In **Settings → Developer**, check **Allow unsigned extensions** and authenticate if requested. This is a Safari-wide development option, not a per-extension exception. Only use it if comfortable with that trade-off.
3. In **Settings → Extensions**, enable **xHelper**. Check your active profile under **Profiles → Extensions** too. Allow website access for `x.com` (and `mobile.x.com` / `pro.x.com` if used) and the lookup host `cdn.syndication.twimg.com` if prompted. Reload existing X tabs. Grant Downloads access if macOS asks. No Full Disk Access is needed.
4. **Every time Safari quits, including after restarting macOS**, recheck **Allow unsigned extensions**, verify xHelper is enabled for the profile and reload X. No rebuild is needed just for a restart. Don't change Gatekeeper, SIP or quarantine settings.

The local build uses ad-hoc signatures (Xcode: **Sign to Run Locally**), not Apple developer certificates. [Apple's instructions](https://developer.apple.com/documentation/safariservices/running-your-safari-web-extension) describe the reset. A valid development identity may avoid unsigned mode while valid; don't assume a free Personal Team gives permanent installation. Apple's supported [non-store distribution](https://developer.apple.com/documentation/safariservices/distributing-your-safari-web-extension) uses Developer ID and notarization, requiring program membership and submission to Apple. Neither is part of this workflow.

### Full Xcode alternative

Use [Xcode 27.2](https://developer.apple.com/documentation/xcode-release-notes/xcode-27_2-release-notes) or later compatible with your Mac (27.2 requires macOS 26.6+). Full Xcode, its macOS SDK and completed first launch are required for the IDE, `xcodebuild` and Apple's packager, **not** for the CLT build above. Both targets are macOS-only, deployment floor 14.0; use current stable Safari. Open `xHelper.xcodeproj`, choose **xHelper → My Mac**, then **Run**. Or, without changing the global developer directory:

```sh
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
./packager-check.sh
xcodebuild -project xHelper.xcodeproj -scheme xHelper -configuration Debug -destination 'platform=macOS' -derivedDataPath "$HOME/Library/Developer/Xcode/DerivedData/xHelper-Safari" build
open "$HOME/Library/Developer/Xcode/DerivedData/xHelper-Safari/Build/Products/Debug/xHelper.app"
```

The optional [packager](https://developer.apple.com/documentation/safariservices/packaging-a-web-extension-for-safari) check uses `--macos-only --swift --copy-resources` on a temporary allowlisted stage and discards the generated template. Build the supplied project, **not** the template: the template has no native downloader.

## Use, update and remove

- Click the arrow or focus it and press Space/Return. Automatic saves go to **Finder → Downloads**, with ` (1)`, ` (2)` etc. on collisions. **Option-click** chooses a new destination for each MP4. Existing files are never intentionally replaced; choose a fresh name in Save As. Cancel stops the remaining batch. Retry starts the full list again.
- Hover for status. Green means all files saved, amber means some saved, red means no confirmed saves. If status is unknown, check the destination before retrying. These are **native files, not Safari Downloads list entries**; Safari's own queue, history and download preferences don't manage them.
- Missing button? Check unsigned mode, profile and website access, reload, then hover or play a video. Missing extension? Run the app from the desired location again. With Safari open, run `"$HOME/Library/Developer/Xcode/DerivedData/xHelper-local/xHelper.app/Contents/MacOS/xHelper"` to print its enablement state. No direct MP4 or restricted post? The extension doesn't bypass X restrictions.
- Update: let transfers finish, disable the old extension, rebuild using the same method, open the rebuilt app, re-enable and reload. Keep one installation to avoid duplicate bundle IDs. Uninstall: disable xHelper, quit Safari, trash the containing `.app` (including any alternate builds) and empty Trash. Remove only xHelper's own cached data if desired. Saved videos are separate.

## How it works

The content script keeps Chrome's event-driven placement and trusted clicks. The nonpersistent background script fetches metadata only on a click, with the original 12-second timeout, selects MP4s and sends the complete batch by [native messaging](https://developer.apple.com/documentation/safariservices/messaging-between-the-app-and-javascript-in-a-safari-web-extension). [Safari lacks `downloads.download`](https://github.com/mdn/browser-compat-data/blob/main/webextensions/api/downloads.json).

The sandboxed extension writes a private single-use document and opens it with the containing app via [NSWorkspace](https://developer.apple.com/documentation/appkit/nsworkspace). No public URL scheme or provisioned App Group. The app revalidates the request, strips URLs from the ticket on claim, owns `NSSavePanel` and the entire sequential `URLSession` queue, then quits after three idle seconds. Only the app has outgoing network, Downloads and user-selected read/write [sandbox access](https://developer.apple.com/documentation/security/accessing-files-from-the-macos-app-sandbox). No network access is needed by the native extension itself.

A launch reply isn't a start, and `resume()` isn't a saved file. File-change notifications deliver receipt revisions without polling. A disconnected page channel can reattach by UUID without submitting twice. Missing or contradictory receipts cannot produce green. The extension prunes old tickets on subsequent submissions after 24 hours. App termination or Mac restart is **not** resumable; Safari worker sleep does not own the transfer. Closing a tab removes its UI.
