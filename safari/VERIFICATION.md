# Local verification — 2026-12-14

**Built, signed ad hoc and registered. Not verified in Safari.** The installed containing app reported `xHelper enabled in Safari: false`. No security settings were changed. Browser testing needs manual enablement per [README](README.md).

## Environment and results

- Checked `f33b33db54c793d3eba94c178a01f703e851dd5f`, Chrome v4.0.9. Chrome files unchanged. New source only under `safari/`; built app outside the checkout. No software installation, developer enrollment or App Store submission.
- Apple silicon, macOS 27.3 (26C60), installed Safari 27.3 (22626.1.17.11.6). [Apple's release index](https://developer.apple.com/documentation/safari-release-notes/) listed **27.2** as latest non-beta and **27.3** as beta when checked. The installed version isn't evidence of stable-channel parity. [MDN BCD](https://github.com/mdn/browser-compat-data/blob/main/webextensions/api/downloads.json) reported `webextensions.api.downloads.download.__compat.support.safari.version_added: false`.
- **Passed:** `npm run lint`, `npm run format:check`, `npm run prove` with existing dev dependencies and installed Node 26.15.0 (outside the repo's Node 24.15+ within 24.x range). The original proofs cover Chrome, not Safari.
- **Passed:** `./safari/test.sh` — six JS tests against actual Safari scripts in Node VM contexts, using the repo's fake DOM, plus Swift tests and plist/scheme syntax. URLSession used an offline `URLProtocol` fixture; verified exact synthetic bytes, not a playable X video. Checked URL and redirect policies, invalid names, single-use claims, recovered receipts, 40 sequential success/cancel/failure cases, HTTP errors, invalid bodies, retry, numbering and no overwrite.
- **Passed with warning:** `./safari/Tests/handoff.sh` — two disposable ad-hoc sandboxed apps exercised explicit Launch Services open, private file grant, claim, receipt write, event delivery and process observation. An initial observer-lifetime crash was fixed. macOS logged `sandbox_extension_issue_file_to_process` for the temporary sender **app path**; the ticket round trip still passed. This does not prove Safari's managed `.appex` receives the same access or lifetime. No App Group was used.
- **Passed:** `./safari/build-local.sh` using `/Library/Developer/CommandLineTools`, Swift 6.4.2, SDK 27.2. Both native binaries linked. `codesign --verify --deep --strict`, embedded-resource comparison and PlugInKit registration passed. The bundle contains only manifest, JS, CSS and three icons as web resources. Launch and idle exit observed. `~/Library/Developer/Xcode/DerivedData/xHelper-local/xHelper.app` is the local result.
- **Blocked:** no full Xcode, `xcodebuild` unavailable via the selected tools and neither packager nor converter found. The supplied `.xcodeproj` was checked structurally, not built by Xcode. No unsupported workaround for Safari enablement was attempted.

## Actual Safari checklist — all pending

Use public posts you can download. Compare the selected variant with the syndication response in Web Inspector (bitrate first, then pixel area). Check Finder paths, nonzero sizes, playback and dimensions in QuickTime Movie Inspector. Check status text and accessibility labels, not just color. Do not count a message acknowledgement as a save.

| Case                               | Expected observation                                                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Single video                       | One automatic `@user_id_resolution.mp4` (resolution omitted if absent), no tab or panel. Keyboard activation works.            |
| GIF                                | Direct MP4 saved even when no bitrate is supplied.                                                                             |
| Multiple                           | Sequential saves, `_m1`, `_m2` before resolution; busy blocks a second click.                                                  |
| Quote                              | Own video wins; otherwise quoted author, ID and video match.                                                                   |
| Lightbox                           | Action row belongs to the modal; changing posts doesn't paint stale feedback.                                                  |
| Option-click                       | Native panel per item, suggested name and chosen destination honored.                                                          |
| Cancel                             | First panel: red, zero files. Later: amber, exact saved prefix, no later panels.                                               |
| Collision                          | Existing bytes intact, numbered new automatic file.                                                                            |
| Restricted/unavailable/unsupported | Appropriate error, no file or fallback to unrelated content.                                                                   |
| Network loss                       | Timeout or interruption, correct count, successful retry after recovery.                                                       |
| Large file                         | Let Safari's background context go idle with inspector closed. Verify continued download, subsequent items and final feedback. |
| Restart                            | Quit and reopen Safari. Repeat unsigned permission, verify enablement/profile and download again.                              |

Also verify the sandbox grants on a real Downloads folder and a user-selected external volume. The user approved native saves without entries in Safari's Downloads list. Live verification remains pending: the containing app still reports `xHelper enabled in Safari: false` on recheck.
