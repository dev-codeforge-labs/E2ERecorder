# E2E Recorder v2.0.1 — Release Notes

## Release Notes for Users

### What's New in v2.0.1

**Improved Selector Detection**
- Added support for modern semantic locators: `data-testid`, `data-qa`, `data-test`, `data-automation`, `data-e2e`
- Enhanced aria attribute support: `aria-labelledby`, `aria-describedby`, `aria-controls`, `aria-owns`
- Better detection of associated label text and role + aria-label combinations
- Improved Playwright semantic locator generation (getByTestId, getByLabel, getByRole, getByText, getByPlaceholder)

**Bug Fixes & Stability**
- Fixed Shadow DOM event double-registration causing duplicate recordings
- Fixed hover state detection by moving overlay to separate non-mutating DOM element
- Fixed replay failures on shadow DOM selectors (>>>) and :has-text() pseudo-selectors
- Fixed textarea fill events in replay
- Expanded sensitive data masking to include aria-label and additional patterns (secret, token, api_key, cvv, credit-card, SSN)
- Fixed race condition that could lose events during rapid interactions
- Fixed SPA navigation capture for pushState/replaceState/popstate/hash navigation

**New Feature: Editable Captured Values**
- Click the ⚙ button on any fill/selectOption/fileUpload event to expand the candidates panel
- A new **Value** field lets you edit captured values directly in the extension
- Supports editing masked passwords for test parameterization (e.g., `${PASSWORD}`, `{{admin_pwd}}`)
- Visual feedback shows when values are masked during capture vs. edited post-capture
- "Saved ✓" confirmation appears when value is updated

**Documentation Updates**
- Updated privacy policy to document post-capture value editing
- Expanded USAGE.md with value editing guide
- Added webNavigation permission justification for SPA navigation capture
- Technical specification updated with new selector scoring and SPA handling

---

## Reviewer Notes

### Key Changes for Review

**1. Selector Engine Enhancements**
- File: `modules/selectors.js`
- All changes are scoring and priority improvements; no breaking changes to selector API
- New selector types scored 100 (data-testid family), 95 (role + aria-label), 73+ (aria attributes)
- Shadow DOM handling enhanced with 2s TTL cache for repeated queries

**2. Critical Bug Fixes**
- File: `content.js` — Complete rewrite with 6 bug fixes:
  - Single document listener with `composedPath()[0]` replaces per-shadow-root listeners (fixes double registration)
  - Separate fixed-position overlay `<div id="__e2e_recorder_overlay__">` instead of mutating target element (fixes false hover positives)
  - New `findElementBySelector()` function supports shadow chains and :has-text() in replay
  - Native setter from `el.constructor.prototype` fixes textarea fill
  - Expanded masking pattern + aria-label check + WeakMap for memory safety
  - Single delegated capture listener for scroll detection

- File: `background.js` — Mutex serialization and SPA support:
  - New `withState()` function ensures all mutations are serialized via promise queue (fixes race conditions)
  - `webNavigation` listeners capture SPA route changes (pushState, popstate, hash)
  - Idempotent `finish()` function prevents replay listener leaks

- File: `popup.js` — Replay persistence and value editor:
  - `replayResults` Map persists replay status across renders
  - New value editing panel with visual feedback ("Saved ✓" / "Error")
  - Parent row updated immediately after save (no full re-render)

**3. Manifest Changes**
- Added `webNavigation` permission (Firefox: manifest.json, Chrome: manifest_chrome.json)
- Justified in both store listing documents (docs/store-listing-firefox.md, docs/store-listing-chrome.md)
- Permission is read-only; no sensitive data accessed via webNavigation API

**4. Browser Compatibility**
- Firefox: Classic background scripts (MV3 variant)
- Chrome/Edge: Service worker background (MV3 variant)
- Single source codebase maintained via compatibility shim (`browser` / `chrome` API)
- No external dependencies; ES2020+ vanilla JavaScript only

**5. Security & Privacy**
- No network requests made by extension (verified)
- All data stored in `browser.storage.local` (sandboxed, never leaves device)
- Masked values never written to storage; `ENV_SECRET_PARAM` placeholder only
- Post-capture value editing allows users to parametrize credentials without ever storing real passwords

---

## Build Instructions

### Prerequisites
- Node.js 14+ (for zip/archive manipulation in build scripts)
- Windows: PowerShell 5.1+
- Linux/macOS: bash

### Build for Firefox

**Windows:**
```powershell
cd E2ERecorder
.\build.ps1
```

**Linux/macOS:**
```bash
cd E2ERecorder
./build.sh
```

**Output:** `dist/e2e-recorder-v2.xpi` (ready for submission to addons.mozilla.org)

### Build for Chrome/Edge

**Windows:**
```powershell
cd E2ERecorder
.\build_Chrome.ps1
```

**Linux/macOS:**
```bash
cd E2ERecorder
./build_Chrome.sh
```

**Output:** `dist/e2e-recorder-v2-chrome.zip` (ready for submission to Chrome Web Store)

### Verify Build

After building, verify the output files exist and contain expected structure:

**Firefox XPI:**
```bash
unzip -l dist/e2e-recorder-v2.xpi | head
# Should contain: manifest.json, popup.html, background.js, content.js, modules/, icons/
```

**Chrome ZIP:**
```bash
unzip -l dist/e2e-recorder-v2-chrome.zip | head
# Should contain: manifest.json, popup.html, background.js, content.js, modules/, icons/
```

### Manual Installation for Testing

**Firefox:**
1. Go to `about:addons`
2. Click the gear icon → **Install Add-on From File…**
3. Select `dist/e2e-recorder-v2.xpi`

**Chrome/Edge:**
1. Unzip `dist/e2e-recorder-v2-chrome.zip` into any folder (e.g., `dist/chrome/`)
2. Go to `chrome://extensions` (or `edge://extensions`)
3. Enable **Developer mode** (top-right toggle)
4. Click **Load unpacked** and select the unzipped folder

### Source Code

The complete source code for v2.0.1 is available at:
**https://github.com/dev-codeforge-labs/E2ERecorder**

All changes listed above can be reviewed in the commit history. The repository includes:
- Full source code (no minification, human-readable)
- Build scripts with comments
- Complete documentation (USAGE.md, PRIVACY.md, TECHNICAL_SPEC.md)
- Icon assets (SVG source in `icons/`)

To verify the build process reproduces the distributed XPI/ZIP exactly:
```bash
git clone https://github.com/dev-codeforge-labs/E2ERecorder
cd E2ERecorder
# For Firefox
./build.sh  # or build.ps1 on Windows
# For Chrome
./build_Chrome.sh  # or build_Chrome.ps1 on Windows
# Compare checksums with submitted files if desired
```

---

## Technical Details for Reviewers

### No External Dependencies
✓ No npm packages  
✓ No CDN resources  
✓ No minification (source remains readable)  
✓ Single file JavaScript (no bundler)  
✓ CSS only (no framework)  

### Security Review Checklist
✓ No eval(), innerHTML injection (all DOM created via createElement)  
✓ No network requests outside browser storage API  
✓ No cross-origin communication without user action  
✓ Sensitive fields masked automatically (passwords, API keys, etc.)  
✓ User can always see and edit masked values post-capture  
✓ No telemetry or analytics  

### Permission Justification

| Permission | Reason | Risk |
|---|---|---|
| `storage` | Store recorded events in `browser.storage.local` | Low — local only, user-controlled |
| `activeTab` | Get URL of current tab when starting recording | Low — read-only, only during recording |
| `tabs` | Detect multi-tab recording sessions | Low — read-only |
| `webNavigation` | Capture SPA route changes (pushState, popstate, hash) | Low — read-only, timing only |
| `scripting` | Inject content script into pages during recording | Medium — user-initiated only |
| `downloads` | Save generated test files via Download button | Low — user-initiated only |
| `<all_urls>` | Must record any website user chooses to test | Medium — necessary for tool function |

### Testing Notes
- Recorded selectors remain stable across browser restarts ✓
- Sensitive fields (password, api_key, cvv, etc.) automatically masked ✓
- Masked values can be edited and parametrized post-capture ✓
- Shadow DOM elements recorded and replayed correctly ✓
- SPA navigations (React, Angular, Vue) captured without page reload ✓
- Multi-tab workflows (OAuth popups, new windows) tracked properly ✓
- Replay validates selector quality before attempting actions ✓

---

**Version:** 2.0.1  
**Release Date:** July 2026  
**Last Updated:** July 7, 2026
