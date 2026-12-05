# E2E Recorder v2.0.4 — Release Notes

Fewer permissions. No change in behaviour; everything in [2.0.3](RELEASE_NOTES_v2.0.3.md) is included.

## Permissions

Removed `scripting` and `activeTab`: no code used the first, and `<all_urls>` already covers the second. The Chrome Web Store rejected 2.0.3 for requesting `scripting` without using it.

The extension now requests `storage`, `downloads`, `tabs`, `webNavigation` and `<all_urls>`.

## Verified

Without the two permissions, in E2EForge `tools/extension-e2e`: the Chromium end-to-end check, including the popup replay (76 of 76), and the live checks in Chromium and Firefox.
