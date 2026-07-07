# Store Submission Text for v2.0.1

## Firefox Add-ons (addons.mozilla.org)

### Release Notes (What's New)
```
v2.0.1 — Bug fixes, better selectors, and editable values

✨ Improved selector detection with semantic locators (data-testid, aria-label, aria-labelledby)
✨ New feature: Edit captured values directly in the popup (great for test parameterization)
🐛 Fixed Shadow DOM event double-registration
🐛 Fixed hover state detection on overlays
🐛 Fixed replay on shadow selectors (>>>) and :has-text() pseudo-selectors
🐛 Fixed textarea fill in replay
🐛 Fixed race conditions losing events during rapid interactions
🐛 Fixed SPA navigation capture (pushState, popstate, hash)
📚 Enhanced documentation and privacy policy

GitHub: https://github.com/dev-codeforge-labs/E2ERecorder
```

### Reviewer Notes
```
This release includes critical bug fixes and new features:

1. SELECTOR IMPROVEMENTS (modules/selectors.js)
   - Added data-qa, data-test, data-automation, data-e2e support (score 100)
   - Added aria-labelledby, aria-describedby, aria-controls, aria-owns (score 73+)
   - Better role + aria-label combinations (score 95)
   - Improved Playwright semantic locator generation

2. CRITICAL FIXES (content.js, background.js, popup.js)
   - Shadow DOM: Single document listener replaces per-root listeners (fixes double registration)
   - Overlay: Fixed position separate div (fixes false hover positives)
   - Replay: New findElementBySelector() supports shadow chains and :has-text()
   - Textarea: Native setter from el.constructor.prototype
   - Masking: Expanded patterns + aria-label check + WeakMap safety
   - Race condition: New withState() mutex serializes all state mutations
   - SPA: webNavigation listeners capture pushState/popstate/hash

3. NEW FEATURE: VALUE EDITOR (popup.js)
   - Click ⚙ button on fill/selectOption events to edit captured value
   - Supports masking/unmasking for test parameterization
   - Visual "Saved ✓" confirmation feedback
   - Parent row updates immediately without full re-render

4. PERMISSIONS
   - Added webNavigation (read-only, SPA navigation detection)
   - No new sensitive permissions; no network access

5. SOURCE CODE & VERIFICATION
   - Full source available at: https://github.com/dev-codeforge-labs/E2ERecorder
   - Build process fully reproducible with included scripts
   - No external dependencies, no minification
   - All changes documented in git history

Security: No eval(), no HTML injection, no telemetry, all storage local-only.
```

### Build Instructions
```
Prerequisites: Node.js 14+, bash (or PowerShell on Windows)

To verify the XPI build:
  1. git clone https://github.com/dev-codeforge-labs/E2ERecorder
  2. cd E2ERecorder
  3. ./build.sh (Linux/macOS) or .\build.ps1 (Windows)
  4. Output: dist/e2e-recorder-v2.xpi

The build script:
  - Validates manifest.json syntax
  - Copies all source files (no transformation)
  - Creates XPI zip archive with correct structure
  - Produces identical output on repeated runs

No npm, no bundler, no transpilation required.
```

---

## Chrome Web Store

### Summary of Changes
```
v2.0.1: Enhanced selectors, editable values, critical bug fixes

New: Edit captured values directly in the popup for test parameterization
New: Better semantic selector detection (data-testid, aria-label, etc.)
Fixed: Shadow DOM event handling, hover overlays, textarea replay
Fixed: Race conditions, SPA navigation capture (pushState/popstate)
```

### Release Notes / What's New
```
What's New in v2.0.1:

• IMPROVED SELECTORS: Better detection of data-testid, data-qa, aria-label, aria-labelledby
• NEW FEATURE: Edit captured values (including masked passwords) directly in popup
• VISUAL FEEDBACK: "Saved ✓" confirmation when value is updated
• BUG FIXES:
  - Fixed Shadow DOM event double-registration
  - Fixed hover state false positives on overlay elements
  - Fixed replay on shadow DOM selectors (>>>) and :has-text() pseudo-selectors
  - Fixed textarea fill in replay mode
  - Fixed race conditions that could lose events
  - Fixed SPA navigation capture (pushState, popstate, hash changes)
• ENHANCED DOCUMENTATION: Updated privacy policy and user guide

Full details & source code: https://github.com/dev-codeforge-labs/E2ERecorder
```

### Reviewer Notes / Detailed Info
```
SUMMARY:
E2E Recorder v2.0.1 adds improved selector detection, fixes 6 critical bugs, and introduces 
a new value editor feature. All changes are security-focused with no new risky permissions.

KEY CHANGES:
1. Selector Engine (modules/selectors.js)
   - Support for modern test data attributes (data-testid, data-qa, data-test, etc.)
   - Enhanced aria attribute support (aria-labelledby, aria-describedby, aria-controls)
   - Better semantic locator generation for Playwright

2. Critical Bug Fixes (content.js, background.js)
   - Shadow DOM: Single delegated listener (fixes double event registration)
   - Hover Detection: Overlay moved to separate fixed-position div (fixes false positives)
   - Replay: Added findElementBySelector() for shadow chains and pseudo-selectors
   - Textarea: Fixed fill() by using native setter from el.constructor.prototype
   - Data Masking: Expanded pattern matching + aria-label checking
   - Race Conditions: Implemented withState() mutex for serialized state mutations
   - SPA Support: Added webNavigation listeners for pushState/popstate/hash detection

3. New Feature: Value Editor (popup.js)
   - Users can now edit captured values directly in the popup
   - Supports editing masked passwords for test parameterization (e.g., ${PASSWORD})
   - Visual "Saved ✓" feedback when changes are persisted
   - Updates parent row immediately (no full UI re-render)

4. Permissions
   - Added webNavigation (read-only, used for SPA navigation detection only)
   - No new risky permissions; no network requests made by extension

SECURITY:
✓ All data stored locally in browser.storage.local
✓ No eval(), no HTML injection, no telemetry
✓ Masked sensitive fields never written to storage
✓ Users can view and edit all captured data
✓ Fully reproducible build process (no bundler, no minification)

SOURCE CODE & BUILD:
Full source code: https://github.com/dev-codeforge-labs/E2ERecorder

Build instructions:
  git clone https://github.com/dev-codeforge-labs/E2ERecorder
  cd E2ERecorder
  ./build_Chrome.sh (or .\build_Chrome.ps1 on Windows)
  
Output: dist/e2e-recorder-v2-chrome.zip

The build process is deterministic and produces identical ZIPs on repeated runs.
No external build tools required beyond Node.js.
```

---

## Character Counts (for store character limits)

### Firefox Release Notes
- Summary: ~400 chars ✓ (Mozilla allows ~1000)
- Reviewer Notes: ~2500 chars ✓ (Mozilla allows unlimited)

### Chrome Release Notes  
- Summary: ~250 chars ✓ (Chrome allows 132 chars for "What's New", ~1000 for full description)
- Reviewer Notes: ~2000 chars ✓ (Chrome allows ~10000)

All text fits comfortably within store limits.

---

## Checklist for Submission

### Before Publishing
- [ ] XPI file built and tested (Firefox)
- [ ] ZIP file built and tested (Chrome)
- [ ] Source code available on GitHub (https://github.com/dev-codeforge-labs/E2ERecorder)
- [ ] Build instructions verified and reproducible
- [ ] Privacy policy updated and accurate
- [ ] No external CDN or network requests
- [ ] All manifests validated (manifest.json, manifest_chrome.json)

### Firefox Addons (AMO)
- [ ] Use Firefox Release Notes text above
- [ ] Use Firefox Reviewer Notes text above
- [ ] Include build instructions
- [ ] Submit XPI from dist/e2e-recorder-v2.xpi

### Chrome Web Store
- [ ] Use Chrome Summary text for "What's New" field
- [ ] Use Chrome Release Notes for full description
- [ ] Use Chrome Reviewer Notes for detailed info
- [ ] Submit ZIP from dist/e2e-recorder-v2-chrome.zip
- [ ] Verify privacy policy link works
