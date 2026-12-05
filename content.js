/**
 * content.js — Injected into every tab and frame.
 * Captures user interactions and sends them to background.js.
 * SelectorEngine (from selectors.js) and StateStore (from state-store.js)
 * are loaded before this script by the manifest.
 */

// Chrome/Firefox compatibility shim (state-store.js already declares it, kept for safety)
if (typeof browser === 'undefined') { var browser = chrome; } // eslint-disable-line no-undef

(() => {
  'use strict';

  // ─── State ───────────────────────────────────────────────────────────────────

  let isRecording = false;
  let isAssertionMode = false;

  // Per-element input debounce timers. A plain Map (not WeakMap) so pending
  // fills can be flushed synchronously — e.g. right before a click or Enter
  // keypress that submits the form, so the fill event is always recorded
  // (and ordered) ahead of the action that consumes it. Entries are always
  // short-lived (cleared on flush or after DEBOUNCE_MS), so this does not
  // retain removed DOM nodes in practice.
  const inputDebounceMap = new Map();
  const DEBOUNCE_MS = 400;

  // Drag source element
  let dragSourceElement = null;
  let dragSourceSelector = null;
  let dragSourceTime = null;

  // Hover timer + observer
  let hoverTimer = null;
  let hoverObserver = null;

  // Floating Alt+click picker
  let pickerDiv = null;

  // Traffic-light overlay (own element — never mutates the page's DOM)
  let overlayDiv = null;

  const OVERLAY_ID = '__e2e_recorder_overlay__';
  const PICKER_ID = '__e2e_recorder_picker__';

  // Masking pattern for sensitive input values.
  // Must stay in sync with the privacy policy and store listings, which
  // document coverage of password/passwd/secret/token/api_key/cvv and card data.
  const SENSITIVE_PATTERN = /password|passwd|secret|token|api[_-]?key|credit.?card|card.?number|cvv|ssn|social.?security/i;
  const MASKED_VALUE = 'ENV_SECRET_PARAM';
  const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const PHONE_PATTERN = /^\+?[\d\s\-().]{7,}$/;

  // ─── Logger (relays to background so logs are persisted) ─────────────────────

  function sendLog(level, msg) {
    const text = typeof msg === 'object' ? JSON.stringify(msg) : String(msg);
    console[level] && console[level]('[E2ERecorder content]', text);
    browser.runtime.sendMessage({ type: 'LOG_ENTRY', level, source: 'content', msg: text }).catch(() => {});
  }

  // ─── Initialisation ──────────────────────────────────────────────────────────

  async function init() {
    // Read initial state from storage directly (avoids message round-trip)
    try {
      const state = await StateStore.get();
      isRecording = state.isRecording;
      isAssertionMode = state.isAssertionMode;
      setNetworkCapture(isRecording);
    } catch (e) {
      console.warn('[E2ERecorder] Could not read initial state:', e);
      sendLog('warn', `Init failed: ${e.message}`);
    }

    // Subscribe to storage changes for live updates
    browser.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.e2eRecorderState) return;
      const newState = changes.e2eRecorderState.newValue;
      if (!newState) return;
      isRecording = newState.isRecording;
      isAssertionMode = newState.isAssertionMode;
      setNetworkCapture(isRecording);
      if (!isRecording) hideOverlay();
    });

    attachNetworkBridge();

    // Listen for direct messages from background (e.g. selector validation relay)
    browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message.type === 'VALIDATE_SELECTOR_IN_PAGE') {
        const result = SelectorEngine.getScore(message.selector);
        sendResponse(result);
        return true;
      }
      if (message.type === 'WIDEN_REGION') {
        // E2EForge checkpoints (plan task 2.4.2): the region of an assertion becomes its parent
        // element. Only the frame that holds the element answers.
        const wanted = (message.frameChain || []).map(normalizeLegacyPositional);
        const own = SelectorEngine.getFrameChain().map(normalizeLegacyPositional);
        if (JSON.stringify(wanted) !== JSON.stringify(own)) return false;
        const element = findElementBySelector(message.selector);
        let parent = element ? (element.parentElement || (element.getRootNode && element.getRootNode().host)) : null;
        while (parent && isOwnUINode(parent)) parent = parent.parentElement;
        if (!parent || parent === document.body || parent === document.documentElement) {
          sendResponse({ ok: false, error: 'No larger region' });
          return true;
        }
        const { selector, target: recordedTarget } = getBest(parent);
        sendResponse({
          ok: true,
          selector,
          target: recordedTarget,
          region: regionOf(parent),
          description: parent.innerText ? parent.innerText.trim().substring(0, 80) : ''
        });
        return true;
      }
      if (message.type === 'EXECUTE_STEP') {
        // tabs.sendMessage(tabId, ...) reaches EVERY frame of the tab and the first response
        // wins. A step belongs to exactly one frame (the one whose iframe chain matches the
        // recorded frameChain): the others must not answer, or an iframe would reply
        // "Selector not found" to a step of the top document.
        const wanted = (message.event.frameChain || []).map(normalizeLegacyPositional);
        const own = SelectorEngine.getFrameChain().map(normalizeLegacyPositional);
        if (JSON.stringify(wanted) !== JSON.stringify(own)) return false;
        executeStep(message.event).then(sendResponse).catch(err => sendResponse({ ok: false, error: err.message }));
        return true;
      }
      return false;
    });

    attachListeners();
    sendInitialNavigate();
    resumeGoneWatches();
  }

  // ─── Element resolution (used by replay) ─────────────────────────────────────

  /**
   * Resolve a recorded selector to a live element.
   * Supports shadow-piercing ">>>" chains and Playwright's ":has-text()"
   * pseudo-class, neither of which document.querySelector understands.
   * @param {string} selector
   * @returns {Element|null}
   */
  // Same rule as normalizeLegacyPositional in modules/compilers.js: positional chains recorded
  // by engine <= 2.0.2 used :nth-child(n) to mean :nth-of-type(n).
  const LEGACY_POSITIONAL = /^(?:#(?:[^\s\\>]|\\.)+|[a-z][a-z0-9-]*(?::nth-child\(\d+\))?)(?: > (?:#(?:[^\s\\>]|\\.)+|[a-z][a-z0-9-]*(?::nth-child\(\d+\))?))+$/;
  function normalizeLegacyPositional(sel) {
    if (typeof sel !== 'string' || !sel.includes(':nth-child(')) return sel;
    return sel
      .split(' >>> ')
      .map(part => (LEGACY_POSITIONAL.test(part) ? part.replace(/:nth-child\((\d+)\)/g, ':nth-of-type($1)') : part))
      .join(' >>> ');
  }

  function findElementBySelector(rawSelector) {
    if (!rawSelector) return null;
    const selector = normalizeLegacyPositional(rawSelector);

    // Shadow DOM chain: "host >>> inner [>>> deeper…]"
    if (selector.includes(' >>> ')) {
      const parts = selector.split(' >>> ');
      let context = document;
      let el = null;
      for (const part of parts) {
        try {
          el = context.querySelector(part);
        } catch {
          return null;
        }
        if (!el) return null;
        context = el.shadowRoot || el;
      }
      return el;
    }

    // Playwright text pseudo-class: "tag:has-text(\"txt\")"
    if (selector.includes(':has-text(')) {
      const m = selector.match(/^(.*?):has-text\("([^"]+)"\)$/);
      if (m) {
        const base = m[1] || '*';
        const needle = m[2].toLowerCase();
        try {
          const els = SelectorEngine.scopedQuerySelectorAll(base, document);
          return els.find(el => (el.innerText || '').toLowerCase().includes(needle)) || null;
        } catch {
          return null;
        }
      }
      return null;
    }

    try {
      const matches = SelectorEngine.scopedQuerySelectorAll(selector, document);
      return matches[0] || null;
    } catch {
      return null;
    }
  }

  // ─── Step executor (used by replay) ─────────────────────────────────────────

  async function executeStep(event) {
    const { type, selector, value, key, ctrlKey, shiftKey, altKey, metaKey } = event;

    // Events without a DOM target
    if (type === 'navigate' || type === 'closeContext') return { ok: true, skipped: true };

    if (type === 'wait') {
      await new Promise(r => setTimeout(r, event.duration || 1000));
      return { ok: true };
    }

    if (type === 'scroll') {
      // Best-effort: scroll the recorded container or window
      if (selector) {
        const el = findElementBySelector(selector);
        if (el) el.scrollTop += (event.scrollY || event.deltaY || 200);
        else window.scrollBy(0, event.scrollY || event.deltaY || 200);
      } else {
        window.scrollBy(0, event.scrollY || event.deltaY || 200);
      }
      return { ok: true };
    }

    if (!selector) return { ok: true, skipped: true };

    const el = findElementBySelector(selector);
    if (!el) return { ok: false, error: `Selector not found: ${selector}` };

    switch (type) {
      case 'click':
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        el.click();
        break;

      case 'fill':
      case 'input': {
        el.focus();
        if (el.isContentEditable) {
          el.innerText = value || '';
          el.dispatchEvent(new InputEvent('input', { bubbles: true }));
          break;
        }
        // Use the element's own prototype so this works for both
        // HTMLInputElement and HTMLTextAreaElement (React/Angular/Vue controlled inputs)
        const proto = el.constructor && el.constructor.prototype;
        const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
        if (desc && desc.set) {
          desc.set.call(el, value || '');
        } else {
          el.value = value || '';
        }
        el.dispatchEvent(new Event('input',  { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        break;
      }

      case 'selectOption':
        el.value = value || '';
        el.dispatchEvent(new Event('change', { bubbles: true }));
        break;

      case 'keypress': {
        const keyOpts = { key: key || '', bubbles: true, ctrlKey: !!ctrlKey, shiftKey: !!shiftKey, altKey: !!altKey, metaKey: !!metaKey };
        el.dispatchEvent(new KeyboardEvent('keydown', keyOpts));
        el.dispatchEvent(new KeyboardEvent('keyup',   keyOpts));
        break;
      }

      case 'hover':
        el.dispatchEvent(new MouseEvent('mouseover',  { bubbles: true }));
        el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        break;

      // check/uncheck were silently reported as "skip": the replay did nothing for them.
      // Idempotent like Playwright's check(): click only when the state differs, so the app's
      // own click/change handlers run. Native inputs expose .checked; custom widgets
      // (role="switch"/"checkbox") expose aria-checked.
      case 'check':
      case 'uncheck': {
        const want = type === 'check';
        let current;
        if ('checked' in el) current = el.checked;
        else if (el.hasAttribute('aria-checked')) current = el.getAttribute('aria-checked') === 'true';
        else return { ok: false, error: `Element is not checkable: ${selector}` };
        if (current !== want) {
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          el.click();
        }
        break;
      }

      case 'dblclick':
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        el.click();
        el.click();
        el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
        break;

      case 'rightclick':
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
        break;

      case 'dragAndDrop': {
        const target = event.targetSelector ? findElementBySelector(event.targetSelector) : null;
        if (!target) return { ok: false, error: `Drop target not found: ${event.targetSelector}` };
        el.dispatchEvent(new DragEvent('dragstart', { bubbles: true }));
        target.dispatchEvent(new DragEvent('drop',  { bubbles: true }));
        el.dispatchEvent(new DragEvent('dragend',   { bubbles: true }));
        break;
      }

      default:
        return { ok: true, skipped: true };
    }

    return { ok: true };
  }

  // ─── Initial navigate event ──────────────────────────────────────────────────

  function sendInitialNavigate() {
    // Only send from the top frame.
    // SPA route changes (pushState/replaceState/popstate/hashchange) are recorded
    // by the background via browser.webNavigation — not here.
    if (window !== window.top) return;

    sendEvent({
      type: 'navigate',
      url: window.location.href,
      frameChain: [],
      timestamp: Date.now()
    });
  }

  // ─── Network effects (MAIN-world bridge) ────────────────────────────────────
  // modules/e2eforge-main.js runs in the page's MAIN world (generated by E2EForge) and wraps
  // fetch/XHR. It reports method, path, status, duration and the SHAPE of JSON bodies, never
  // their values, as a DOM event; it only works while we tell it we are recording.
  const NETWORK_EVENT = 'e2eforge:network';
  const NETWORK_CONTROL_EVENT = 'e2eforge:network-control';
  const DIALOG_EVENT = 'e2eforge:dialog';
  let networkCaptureOn = null;

  function setNetworkCapture(on) {
    if (networkCaptureOn === on) return;
    networkCaptureOn = on;
    document.dispatchEvent(new CustomEvent(NETWORK_CONTROL_EVENT, { detail: JSON.stringify({ enabled: !!on }) }));
  }

  function sanitizeIds(ids) {
    if (!ids || typeof ids.salt !== 'string' || !Array.isArray(ids.refs)) return undefined;
    const refs = ids.refs
      .filter((r) => r && typeof r.pointer === 'string' && typeof r.hash === 'string')
      .slice(0, 20)
      .map((r) => ({ pointer: r.pointer.slice(0, 200), hash: r.hash.slice(0, 16) }));
    return refs.length ? { salt: ids.salt.slice(0, 32), refs } : undefined;
  }

  function attachNetworkBridge() {
    document.addEventListener(NETWORK_EVENT, (e) => {
      if (!isRecording) return;
      let detail;
      try { detail = JSON.parse(String(e.detail)); } catch (err) { return; }
      if (!detail || !detail.call || !detail.call.request) return;
      browser.runtime.sendMessage({
        type: 'RECORD_NETWORK',
        network: {
          call: detail.call,
          startedAt: Number(detail.startedAt) || Date.now(),
          endedAt: Number(detail.endedAt) || Date.now(),
          // Plan task 2.2.2: what joins the request to its step (correlateNetwork in E2EForge).
          at: Number.isFinite(detail.at) ? detail.at : undefined,
          documentStartedAt: Number.isFinite(detail.documentStartedAt) ? detail.documentStartedAt : undefined,
          initiator: !('initiator' in detail) ? undefined
            : detail.initiator && typeof detail.initiator === 'object'
              ? { type: String(detail.initiator.type), at: Number(detail.initiator.at), causal: detail.initiator.causal === true }
              : null,
          periodic: detail.periodic === true ? true : undefined,
          // Plan task 2.3.2: pointers + salted hashes of the response's id-like values, no values.
          ids: sanitizeIds(detail.ids),
          frameChain: SelectorEngine.getFrameChain ? SelectorEngine.getFrameChain() : []
        }
      }).catch(() => {});
    });
    // Native dialogs (E2EForge plan 10.1.1): the MAIN world reports each answer the person gave
    // to alert/confirm/prompt; the background puts it on the step that opened the dialog.
    document.addEventListener(DIALOG_EVENT, (e) => {
      if (!isRecording) return;
      let d;
      try { d = JSON.parse(String(e.detail)); } catch (err) { return; }
      if (!d || !['alert', 'confirm', 'prompt'].includes(d.type)) return;
      browser.runtime.sendMessage({
        type: 'RECORD_DIALOG',
        dialog: {
          type: d.type,
          accept: d.accept === true,
          promptText: typeof d.promptText === 'string' ? d.promptText.slice(0, 1000) : undefined,
          at: Number(d.at) || Date.now()
        }
      }).catch(() => {});
    });
  }

  // ─── Event sender ────────────────────────────────────────────────────────────

  // Page time of an event (timeOrigin + timeStamp): the clock the MAIN-world network capture
  // stamps each request's initiator with (E2EForge plan task 2.2.2), so a request joins the
  // step whose events caused it exactly. `trigger` = first and last event of the step.
  function pageTime(e) {
    try {
      const t = performance.timeOrigin + e.timeStamp;
      return Number.isFinite(t) ? Math.round(t * 10) / 10 : undefined;
    } catch (err) { return undefined; }
  }

  function triggerOf(e, from) {
    const to = pageTime(e);
    if (to === undefined) return undefined;
    return { from: typeof from === 'number' ? Math.min(from, to) : to, to };
  }

  function sendEvent(event) {
    browser.runtime.sendMessage({
      type: 'RECORD_EVENT',
      event: {
        id: crypto.randomUUID(),
        timestamp: Date.now(),
        ...event
      }
    }).catch(() => {/* Extension may be reloading */});
  }

  // Static facts of the region an assertion points at (text units and repeated groups), for the
  // E2EForge scopeData classification. Texts are masked in the background, which knows the session.
  function regionOf(element) {
    if (!element || typeof E2EForgeLocators === 'undefined' || !E2EForgeLocators.captureRegion) return undefined;
    try { return E2EForgeLocators.captureRegion(element); } catch (err) { return undefined; }
  }

  function sendAssertion(assertion) {
    browser.runtime.sendMessage({
      type: 'ADD_ASSERTION',
      assertion: {
        id: crypto.randomUUID(),
        accepted: null,
        ...assertion
      }
    }).catch(() => {});
  }

  // ─── "Assert gone" (E2EForge, plan 10.1.2 follow-up) ──────────────────────────
  // Shift+click in assertion mode marks an element that the next steps should take away (the row
  // a delete removes). Once it is gone the mark becomes a `hidden` checkpoint after the step it
  // went away after. Gone is the runner's own rule: the first locator of its target matches no
  // visible element (E2EForgeLocators.visibleMatchCount). Where that locator cannot be judged in
  // the page, the element itself must be detached or invisible (on a new page: the recorder's own
  // selector finds nothing visible). It must stay gone for a while: a list that renders again
  // takes its rows away for a moment. A full page load ends the watch of the old page; the new
  // page asks the background for the marks still waiting and watches them there.
  const GONE_POLL_MS = 250;
  const GONE_SETTLE_MS = 1000;
  const GONE_SETTLE_NEW_PAGE_MS = 2000;
  const goneWatches = new Map(); // assertion id -> { element, locator, selector, settle, since }
  let goneTimer = null;

  function visibleCount(locator) {
    if (!locator || typeof E2EForgeLocators === 'undefined' || !E2EForgeLocators.visibleMatchCount) return null;
    try { return E2EForgeLocators.visibleMatchCount(locator, document); } catch (err) { return null; }
  }

  function elementShown(el) {
    if (!el || !el.isConnected) return false;
    if (typeof E2EForgeLocators !== 'undefined' && E2EForgeLocators.isVisibleElement) {
      try { return E2EForgeLocators.isVisibleElement(el); } catch (err) { /* below */ }
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function isGoneNow(w) {
    const n = visibleCount(w.locator);
    if (n !== null) return n === 0;
    const el = w.element ? w.element.deref() : null;
    if (el) return !elementShown(el);
    return !elementShown(w.selector ? findElementBySelector(w.selector) : null);
  }

  function checkGoneWatches() {
    if (!isRecording) return;
    const now = Date.now();
    for (const [id, w] of goneWatches) {
      if (!isGoneNow(w)) { w.since = null; continue; }
      if (w.since === null) w.since = now;
      if (now - w.since < w.settle) continue;
      goneWatches.delete(id);
      browser.runtime.sendMessage({ type: 'ASSERTION_GONE', assertionId: id, at: w.since }).catch(() => {});
    }
    if (goneWatches.size === 0 && goneTimer) { clearInterval(goneTimer); goneTimer = null; }
  }

  function watchGone(id, w) {
    goneWatches.set(id, { since: null, ...w });
    if (!goneTimer) goneTimer = setInterval(checkGoneWatches, GONE_POLL_MS);
  }

  function markGone(element) {
    const { selector, frameChain, target: recordedTarget } = getBest(element);
    const locator = recordedTarget && Array.isArray(recordedTarget.locators) ? recordedTarget.locators[0] || null : null;
    const id = crypto.randomUUID();
    sendAssertion({
      id,
      type: 'elementHidden',
      watch: 'gone',
      goneAt: null,
      // Visible elements its first locator finds now: 0 means the check could never fail.
      shownAtMark: visibleCount(locator),
      afterEventId: null,
      selector,
      frameChain,
      target: recordedTarget,
      region: regionOf(element),
      description: element.innerText ? element.innerText.trim().substring(0, 80) : ''
    });
    watchGone(id, { element: new WeakRef(element), locator, selector, settle: GONE_SETTLE_MS });
  }

  function resumeGoneWatches() {
    browser.runtime.sendMessage({ type: 'GET_GONE_WATCHES' }).then((res) => {
      const own = JSON.stringify(SelectorEngine.getFrameChain().map(normalizeLegacyPositional));
      for (const w of (res && res.watches) || []) {
        if (JSON.stringify((w.frameChain || []).map(normalizeLegacyPositional)) !== own) continue;
        if (goneWatches.has(w.id)) continue;
        watchGone(w.id, { element: null, locator: w.locator, selector: w.selector, settle: GONE_SETTLE_NEW_PAGE_MS });
      }
    }).catch(() => {});
  }

  // ─── Fill debounce (schedule + flush) ─────────────────────────────────────────

  /**
   * Debounce a fill event for `target`. Unlike a plain setTimeout, the pending
   * emission can be flushed synchronously via flushPendingFills() — needed
   * because a click or Enter/Tab keypress often submits the form within the
   * 400 ms window, which would otherwise record the click *before* the fill
   * (wrong order) or lose the fill entirely if the click navigates away.
   */
  function scheduleFill(target, isEditable, e) {
    const pending = inputDebounceMap.get(target);
    if (pending) clearTimeout(pending.timer);
    // From the first keystroke of this fill to the last one.
    const trigger = triggerOf(e, pending && pending.trigger ? pending.trigger.from : undefined);

    const run = () => {
      inputDebounceMap.delete(target);
      const { selector, frameChain, selectorCandidates, target: recordedTarget } = getBestWithCandidates(target);
      const rawValue = isEditable ? (target.innerText || '') : (target.value || '');
      const { value, masked } = maskSensitiveValue(target, rawValue);
      sendEvent({ type: 'fill', selector, frameChain, value, masked, selectorCandidates, target: recordedTarget, trigger });
    };

    const timer = setTimeout(run, DEBOUNCE_MS);
    inputDebounceMap.set(target, { timer, run, trigger });
  }

  function flushPendingFills() {
    if (inputDebounceMap.size === 0) return;
    for (const { timer, run } of inputDebounceMap.values()) {
      clearTimeout(timer);
      run();
    }
    inputDebounceMap.clear();
  }

  // ─── Selector helpers ────────────────────────────────────────────────────────

  function getBest(element) {
    const best = SelectorEngine.getBestSelector(element);
    return { ...best, target: buildTarget(element, best) };
  }

  // Returns the best selector result plus all top-N candidates for the popup selector picker.
  function getBestWithCandidates(element) {
    const best = SelectorEngine.getBestSelector(element);
    const candidates = SelectorEngine.getCandidates(element);
    const allCandidates = candidates.some(c => c.selector === best.selector)
      ? candidates
      : [{ selector: best.selector, score: best.score, unique: true }, ...candidates];
    const selectorCandidates = allCandidates.slice(0, 6);
    return { ...best, selectorCandidates, target: buildTarget(element, { ...best, selectorCandidates }) };
  }

  // ─── v1 target (fingerprint + structured locators) ───────────────────────────
  // Built by E2EForgeLocators (modules/e2eforge-locators.js, generated from E2EForge's
  // @e2eforge/locators): what the element IS (fingerprint) and how to find it (structured
  // locators converted from the selectors above and checked against the live element).
  // Recording never depends on it: if the module is missing or throws, the event is recorded
  // without a target, as before.

  /** Current values of the fields the recorder masks: they must not reach any target. */
  function sensitiveValues(element) {
    const values = [];
    const roots = [document];
    const root = element && element.getRootNode ? element.getRootNode() : null;
    if (root && root !== document && root.querySelectorAll) roots.push(root);
    for (const r of roots) {
      for (const field of r.querySelectorAll('input, textarea')) {
        if (field.value && maskSensitiveValue(field, field.value).masked) values.push(field.value);
      }
    }
    return values;
  }

  // Where the element comes from in the source code, asked synchronously of the MAIN-world script
  // (modules/e2eforge-main.js, E2EForge plan task 3.1.1). Advice only; null when nobody can tell.
  function sourceHintOf(element) {
    if (!element || typeof E2EForgeLocators === 'undefined' || !E2EForgeLocators.requestSource) return null;
    try { return E2EForgeLocators.requestSource(element); } catch (err) { return null; }
  }

  function buildTarget(element, best) {
    if (!element || typeof E2EForgeLocators === 'undefined') return undefined;
    try {
      const target = E2EForgeLocators.buildRecordedTarget(element, {
        selector: best.selector,
        score: best.score,
        selectorCandidates: best.selectorCandidates,
        frameChain: best.frameChain
      }, { redactValues: sensitiveValues(element) });
      const source = sourceHintOf(element);
      if (target && source) target.source = source;
      return target;
    } catch (err) {
      sendLog('warn', `target not built: ${err && err.message ? err.message : err}`);
      return undefined;
    }
  }

  /**
   * Resolve the real interaction target, piercing shadow DOM boundaries.
   * Composed events retarget e.target to the shadow host at the document
   * level; composedPath()[0] gives the actual element inside the shadow tree.
   * A single document-level listener with this resolution replaces the old
   * per-shadow-root listeners (which caused every shadow click to be
   * recorded twice: once retargeted, once from the inner listener).
   * @param {Event} e
   * @returns {Element|null}
   */
  function resolveTarget(e) {
    const path = e.composedPath ? e.composedPath() : null;
    const target = (path && path.length > 0) ? path[0] : e.target;
    return (target && target.nodeType === Node.ELEMENT_NODE) ? target : null;
  }

  // Elements a click is meaningfully "on", even if the actual event target is
  // a decorative child (an icon <svg>/<span> inside a <button>, a text node's
  // parent inside a link). Recording the child's selector instead of this
  // ancestor produces fragile, semantically wrong locators — frameworks expect
  // the button/link itself, which is also far more likely to carry a stable
  // aria-label, name, or accessible text than its inner decoration.
  const INTERACTIVE_SELECTOR =
    'button, a[href], input, select, textarea, summary, ' +
    '[role="button"], [role="link"], [role="menuitem"], [role="tab"], ' +
    '[role="checkbox"], [role="radio"], [role="switch"], ' +
    '[onclick], [tabindex]:not([tabindex="-1"])';

  /**
   * Escalate to the nearest interactive ancestor of `target` (inclusive),
   * without crossing shadow-DOM boundaries. Falls back to `target` itself
   * when no interactive ancestor exists (e.g. a plain <div> click handler
   * added via addEventListener rather than an intrinsic role/tag).
   */
  function resolveInteractiveTarget(target) {
    if (!target || !target.closest) return target;
    return target.closest(INTERACTIVE_SELECTOR) || target;
  }

  /**
   * True for native checkbox/radio inputs. These are recorded via the
   * 'change' listener instead of 'click' — the browser applies a checkbox's
   * default action (toggling .checked) *after* the click event finishes
   * dispatching, so a capture-phase click listener always sees the stale,
   * pre-toggle value. 'change' fires once the new value has settled.
   */
  function isNativeCheckableInput(el) {
    if (!el || el.tagName !== 'INPUT') return false;
    const type = (el.getAttribute('type') || '').toLowerCase();
    return type === 'checkbox' || type === 'radio';
  }

  /**
   * Returns the ARIA role for custom (non-native-input) checkable widgets
   * — e.g. a <div role="switch"> toggled entirely by app JS — or null.
   * Unlike native inputs there is no 'change' event to lean on, so the
   * caller must defer reading aria-checked until after the click's bubble
   * phase (where the widget's own handler updates the attribute) settles.
   */
  function getAriaCheckableRole(el) {
    if (!el || isNativeCheckableInput(el)) return null;
    const role = (el.getAttribute('role') || '').toLowerCase();
    return (role === 'checkbox' || role === 'switch' || role === 'radio') ? role : null;
  }

  // Roles that plausibly identify a tooltip/dropdown/popover reacting to hover.
  const HOVER_REACTIVE_ROLES = new Set(['tooltip', 'menu', 'listbox', 'dialog', 'alert', 'alertdialog']);

  /**
   * Decides whether a DOM node added/removed during the hover dwell window is
   * actually a reaction to hovering `target`, as opposed to unrelated page
   * churn (ad rotators, ticker banners, chat widgets, animations elsewhere on
   * the page) that happens to run on the same timer. A node counts if it
   * carries a tooltip/menu-ish role, or if it renders close enough to the
   * hovered element to plausibly be anchored to it.
   */
  function isHoverReactiveNode(node, targetRect) {
    if (isOwnUINode(node)) return false;
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return !!(node.textContent && node.textContent.trim());
    }
    const role = (node.getAttribute('role') || '').toLowerCase();
    if (HOVER_REACTIVE_ROLES.has(role)) return true;
    if (!targetRect) return true; // no baseline to compare against — be permissive

    const rect = node.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return true; // not laid out yet; don't discard

    const PROXIMITY_PX = 250;
    const farAway =
      rect.right  < targetRect.left  - PROXIMITY_PX ||
      rect.left   > targetRect.right + PROXIMITY_PX ||
      rect.bottom < targetRect.top   - PROXIMITY_PX ||
      rect.top    > targetRect.bottom + PROXIMITY_PX;
    return !farAway;
  }

  function isOwnUINode(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    return el.id === OVERLAY_ID || el.id === PICKER_ID ||
      !!(el.closest && (el.closest(`#${PICKER_ID}`) || el.closest(`#${OVERLAY_ID}`)));
  }

  /**
   * Mask sensitive values before they leave the page.
   * Returns { value, masked } — the real value is never stored when masked.
   */
  function maskSensitiveValue(element, value) {
    const type = (element.getAttribute('type') || '').toLowerCase();
    const name = (element.getAttribute('name') || '').toLowerCase();
    const id = (element.id || '').toLowerCase();
    const label = (element.getAttribute('aria-label') || '').toLowerCase();
    if (type === 'password' ||
        SENSITIVE_PATTERN.test(name) ||
        SENSITIVE_PATTERN.test(id) ||
        SENSITIVE_PATTERN.test(label)) {
      return { value: MASKED_VALUE, masked: true };
    }
    return { value, masked: false };
  }

  // ─── Traffic-light overlay (own element, zero page mutations) ────────────────

  function ensureOverlay() {
    if (overlayDiv && overlayDiv.isConnected) return overlayDiv;
    overlayDiv = document.createElement('div');
    overlayDiv.id = OVERLAY_ID;
    Object.assign(overlayDiv.style, {
      position: 'fixed',
      zIndex: '999998',
      pointerEvents: 'none',
      border: '2px solid transparent',
      borderRadius: '3px',
      display: 'none',
      top: '0',
      left: '0',
      boxSizing: 'border-box'
    });
    (document.body || document.documentElement).appendChild(overlayDiv);
    return overlayDiv;
  }

  function showOverlayFor(element, color) {
    const overlay = ensureOverlay();
    const rect = element.getBoundingClientRect();
    overlay.style.borderColor = color;
    overlay.style.top = `${rect.top - 2}px`;
    overlay.style.left = `${rect.left - 2}px`;
    overlay.style.width = `${rect.width + 4}px`;
    overlay.style.height = `${rect.height + 4}px`;
    overlay.style.display = 'block';
  }

  function hideOverlay() {
    if (overlayDiv) overlayDiv.style.display = 'none';
  }

  // ─── Alt+click picker ────────────────────────────────────────────────────────

  function showSelectorPicker(element, x, y) {
    removePicker();
    const candidates = SelectorEngine.getCandidates(element);
    if (!candidates.length) return;

    pickerDiv = document.createElement('div');
    pickerDiv.id = PICKER_ID;
    Object.assign(pickerDiv.style, {
      position: 'fixed',
      top: `${y}px`,
      left: `${x}px`,
      zIndex: '999999',
      background: '#1e1e2e',
      border: '1px solid #7c3aed',
      borderRadius: '6px',
      padding: '8px',
      fontFamily: 'monospace',
      fontSize: '12px',
      color: '#e2e8f0',
      boxShadow: '0 4px 24px rgba(0,0,0,0.5)',
      maxWidth: '360px',
      userSelect: 'none'
    });

    const title = document.createElement('div');
    title.textContent = 'Select a locator:';
    Object.assign(title.style, { color: '#a78bfa', marginBottom: '6px', fontWeight: 'bold' });
    pickerDiv.appendChild(title);

    for (const candidate of candidates) {
      const btn = document.createElement('div');
      const uniqueMark = candidate.unique === true ? '✓' : candidate.unique === false ? '~' : '?';
      btn.textContent = `${uniqueMark} [${candidate.score}] ${candidate.selector}`;
      Object.assign(btn.style, {
        padding: '4px 8px',
        marginBottom: '4px',
        borderRadius: '4px',
        cursor: 'pointer',
        background: candidate.unique ? '#22c55e22' : '#f59e0b22',
        border: `1px solid ${candidate.unique ? '#22c55e' : '#f59e0b'}`
      });
      btn.addEventListener('mouseover', () => { btn.style.background = '#7c3aed44'; });
      btn.addEventListener('mouseout', () => { btn.style.background = candidate.unique ? '#22c55e22' : '#f59e0b22'; });
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        removePicker();
        const frameChain = getBest(element).frameChain;
        sendEvent({
          type: 'click',
          selector: candidate.selector,
          frameChain,
          // The locator the user picked leads; the target adds the fingerprint.
          target: buildTarget(element, { selector: candidate.selector, score: candidate.score, frameChain }),
          timestamp: Date.now()
        });
      });
      pickerDiv.appendChild(btn);
    }

    const closeBtn = document.createElement('div');
    closeBtn.textContent = '✕ Cancel (Escape)';
    Object.assign(closeBtn.style, {
      padding: '4px 8px',
      marginTop: '4px',
      cursor: 'pointer',
      color: '#94a3b8',
      fontSize: '11px'
    });
    closeBtn.addEventListener('click', removePicker);
    pickerDiv.appendChild(closeBtn);

    document.body.appendChild(pickerDiv);
  }

  function removePicker() {
    if (pickerDiv) {
      pickerDiv.remove();
      pickerDiv = null;
    }
  }

  // ─── Event listeners ─────────────────────────────────────────────────────────

  function attachListeners() {
    // ── Click ──────────────────────────────────────────────────────────────────
    // Single document listener; composedPath() pierces shadow DOM so no
    // per-shadow-root listeners are needed (and no duplicate events).
    document.addEventListener('click', (e) => {
      if (!isRecording) return;
      // Ignore synthetic clicks dispatched by page scripts (form-validation
      // libraries, frameworks re-firing events for internal bookkeeping…).
      // A real user action always produces a trusted event; recording
      // untrusted ones creates phantom steps with no matching user intent.
      if (!e.isTrusted) return;
      const rawTarget = resolveTarget(e);
      if (!rawTarget || isOwnUINode(rawTarget)) return;

      if (e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        showSelectorPicker(rawTarget, e.clientX + 10, e.clientY + 10);
        return;
      }

      if (isAssertionMode) {
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey) {
          markGone(rawTarget);
          return;
        }
        const { selector, frameChain, target: recordedTarget } = getBest(rawTarget);
        sendAssertion({
          type: 'elementVisible',
          afterEventId: null, // Linked to the last event in background
          selector,
          frameChain,
          target: recordedTarget,
          region: regionOf(rawTarget),
          description: rawTarget.innerText ? rawTarget.innerText.trim().substring(0, 80) : ''
        });
        return;
      }

      // Part of a double/triple-click sequence (native click.detail counts
      // same-target clicks within the OS/browser multi-click window). The
      // upcoming 'dblclick' listener records the semantic action instead —
      // recording this click too would replay as click() + dblclick() on
      // widgets that specifically distinguish the two (e.g. double-click-to-
      // rename patterns firing only on the real 'dblclick' event).
      if (e.detail >= 2) return;

      // A click often submits a form filled within the last 400ms — flush
      // any pending fill first so it is recorded (and ordered) before this
      // click, instead of arriving late or being lost if the click navigates.
      flushPendingFills();

      removePicker();
      // Escalate to the real interactive ancestor (e.g. an icon <span> inside
      // a <button> should record the button, not the decorative child).
      const target = resolveInteractiveTarget(rawTarget);

      // Native checkbox/radio: handled by the 'change' listener below, which
      // reliably reflects the settled (post-toggle) state.
      if (isNativeCheckableInput(target)) return;

      // Custom ARIA checkbox/switch/radio: no native 'change' event fires.
      // The widget's own click handler (bubble phase, runs after this
      // capture-phase listener) is what updates aria-checked — defer to the
      // next tick so we read the value after it has settled.
      const ariaRole = getAriaCheckableRole(target);
      if (ariaRole) {
        setTimeout(() => {
          const checked = target.getAttribute('aria-checked') === 'true';
          const { selector, frameChain, selectorCandidates, target: recordedTarget } = getBestWithCandidates(target);
          sendEvent({ type: checked ? 'check' : 'uncheck', selector, frameChain, selectorCandidates, target: recordedTarget, nativeInput: false, trigger: triggerOf(e) });
        }, 0);
        return;
      }

      const { selector, frameChain, selectorCandidates, target: recordedTarget } = getBestWithCandidates(target);
      sendEvent({ type: 'click', selector, frameChain, selectorCandidates, target: recordedTarget, trigger: triggerOf(e) });
    }, { capture: true });

    // ── Double click ───────────────────────────────────────────────────────────
    document.addEventListener('dblclick', (e) => {
      if (!isRecording) return;
      if (!e.isTrusted) return;
      const rawTarget = resolveTarget(e);
      if (!rawTarget || isOwnUINode(rawTarget)) return;

      flushPendingFills();
      const target = resolveInteractiveTarget(rawTarget);
      const { selector, frameChain, selectorCandidates, target: recordedTarget } = getBestWithCandidates(target);
      sendEvent({ type: 'dblclick', selector, frameChain, selectorCandidates, target: recordedTarget, trigger: triggerOf(e) });
    }, { capture: true });

    // ── Right click (context menu) ──────────────────────────────────────────────
    // preventDefault() suppresses the native context menu while recording —
    // otherwise it would pop up and interrupt every recorded right-click.
    document.addEventListener('contextmenu', (e) => {
      if (!isRecording) return;
      if (!e.isTrusted) return;
      const rawTarget = resolveTarget(e);
      if (!rawTarget || isOwnUINode(rawTarget)) return;

      e.preventDefault();
      flushPendingFills();
      const target = resolveInteractiveTarget(rawTarget);
      const { selector, frameChain, selectorCandidates, target: recordedTarget } = getBestWithCandidates(target);
      sendEvent({ type: 'rightclick', selector, frameChain, selectorCandidates, target: recordedTarget, trigger: triggerOf(e) });
    }, { capture: true });

    // ── Keydown (Escape closes picker; captures special keys) ──────────────────
    const SPECIAL_KEYS = new Set(['Enter','Tab','Escape','ArrowUp','ArrowDown','ArrowLeft','ArrowRight']);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { removePicker(); }
      if (!isRecording) return;
      if (!e.isTrusted) return;

      const hasModifier = e.ctrlKey || e.metaKey || e.altKey;
      if (!SPECIAL_KEYS.has(e.key) && !hasModifier) return;

      // Ignore Alt+key used for picker
      if (e.altKey && !e.ctrlKey && !e.metaKey) return;

      const target = resolveTarget(e);
      const { selector, frameChain, target: recordedTarget } = target ? getBest(target) : { selector: null, frameChain: [] };

      // Enter/Tab frequently submit or move off the field being filled —
      // flush first so the fill is recorded ahead of (not after, not lost
      // behind) this keypress.
      flushPendingFills();

      sendEvent({
        type: 'keypress',
        key: e.key,
        selector,
        frameChain,
        target: recordedTarget,
        ctrlKey: e.ctrlKey,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        metaKey: e.metaKey,
        trigger: triggerOf(e)
      });
    }, { capture: true });

    // ── Input / change with debounce ───────────────────────────────────────────
    document.addEventListener('input', (e) => {
      if (!isRecording) return;
      if (!e.isTrusted) return;
      const target = resolveTarget(e);
      if (!target) return;
      const tag = target.tagName.toLowerCase();
      if (tag === 'select') return; // handled separately
      // Checkboxes/radios are recorded as check/uncheck on 'change'. Their 'input' event used
      // to ALSO be recorded as fill("on"), and Playwright's fill() throws on a checkbox.
      // Files are recorded as fileUpload on 'change'.
      if (isNativeCheckableInput(target)) return;
      if (tag === 'input' && (target.getAttribute('type') || '').toLowerCase() === 'file') return;

      const isEditable = target.isContentEditable;
      if (!isEditable && tag !== 'input' && tag !== 'textarea') return;

      scheduleFill(target, isEditable, e);
    }, { capture: true });

    // ── Native select change ───────────────────────────────────────────────────
    // Captures both the raw value and the option's visible label — labels
    // are far more stable across environments than values, which are often
    // database IDs that differ between staging/prod fixtures. `selections`
    // covers <select multiple>, where `value` alone only ever reflects the
    // first selected option and silently drops the rest.
    document.addEventListener('change', (e) => {
      if (!isRecording) return;
      if (!e.isTrusted) return;
      const target = resolveTarget(e);
      if (!target || target.tagName.toLowerCase() !== 'select') return;
      const { selector, frameChain, selectorCandidates, target: recordedTarget } = getBestWithCandidates(target);
      const selections = [...target.selectedOptions].map(o => ({
        value: o.value,
        label: (o.text || '').trim(),
        index: o.index
      }));
      sendEvent({
        type: 'selectOption',
        selector,
        frameChain,
        selectorCandidates,
        target: recordedTarget,
        value: target.value,
        multiple: target.multiple,
        selections,
        trigger: triggerOf(e)
      });
    }, { capture: true });

    // ── Checkbox / radio change ─────────────────────────────────────────────────
    // Recorded here rather than on 'click': the browser applies a checkbox's
    // default action (toggling .checked) only after the click event finishes
    // dispatching, so 'change' is the first point where the new value is
    // reliable. For radios, only the newly-checked control fires 'change' —
    // the sibling that got deselected does not — which matches how
    // check()/selectByValue() naturally deselect the rest of the group.
    document.addEventListener('change', (e) => {
      if (!isRecording) return;
      if (!e.isTrusted) return;
      const target = resolveTarget(e);
      if (!isNativeCheckableInput(target)) return;
      const { selector, frameChain, selectorCandidates, target: recordedTarget } = getBestWithCandidates(target);
      sendEvent({ type: target.checked ? 'check' : 'uncheck', selector, frameChain, selectorCandidates, target: recordedTarget, nativeInput: true, trigger: triggerOf(e) });
    }, { capture: true });

    // ── File input change ──────────────────────────────────────────────────────
    document.addEventListener('change', (e) => {
      if (!isRecording) return;
      if (!e.isTrusted) return;
      const target = resolveTarget(e);
      if (!target || target.tagName.toLowerCase() !== 'input') return;
      if ((target.getAttribute('type') || '').toLowerCase() !== 'file') return;
      const { selector, frameChain, selectorCandidates, target: recordedTarget } = getBestWithCandidates(target);
      sendEvent({ type: 'fileUpload', selector, frameChain, selectorCandidates, target: recordedTarget, filePath: '<!-- replace with actual file path -->', trigger: triggerOf(e) });
    }, { capture: true });

    // ── Drag and Drop ──────────────────────────────────────────────────────────
    document.addEventListener('dragstart', (e) => {
      if (!isRecording) return;
      if (!e.isTrusted) return;
      const target = resolveTarget(e);
      if (!target) return;
      dragSourceElement = target;
      const { selector } = getBest(target);
      dragSourceSelector = selector;
      dragSourceTime = pageTime(e);
    }, { capture: true });

    document.addEventListener('drop', (e) => {
      if (!isRecording || !dragSourceSelector) return;
      if (!e.isTrusted) return;
      const target = resolveTarget(e);
      if (!target) return;
      const { selector: targetSelector, frameChain, target: recordedTarget } = getBest(target);
      const sourceTarget = dragSourceElement && dragSourceElement.isConnected
        ? getBest(dragSourceElement).target
        : undefined;
      sendEvent({
        type: 'dragAndDrop',
        sourceSelector: dragSourceSelector,
        targetSelector,
        frameChain,
        target: recordedTarget,
        sourceTarget,
        trigger: triggerOf(e, dragSourceTime)
      });
      dragSourceElement = null;
      dragSourceSelector = null;
      dragSourceTime = null;
    }, { capture: true });

    // Where the pointer was last pressed. The page changing under a pointer that has not moved
    // since (a click that routes to a new view, a list re-rendering) fires mouseover too: that is
    // not a hover anybody meant (found on a real Angular app: every Edit link added one). A press
    // also ends any hover still waiting for the page to react: what changes after it is the
    // effect of the press (the pointer arriving at a link it then clicks is no hover).
    let lastPressPoint = null;
    document.addEventListener('mousedown', (e) => {
      if (!e.isTrusted) return;
      lastPressPoint = { x: e.clientX, y: e.clientY };
      if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
      if (hoverObserver) { hoverObserver.disconnect(); hoverObserver = null; }
    }, { capture: true, passive: true });

    // ── Deliberate hover ───────────────────────────────────────────────────────
    // Records a hover only if the page's DOM reacts within the dwell window.
    // Mutations caused by our own overlay/picker are filtered out — otherwise
    // the traffic-light overlay itself would flag every hover as "reactive".
    document.addEventListener('mouseover', (e) => {
      if (!isRecording) return;
      if (!e.isTrusted) return;
      const target = resolveTarget(e);
      if (!target || isOwnUINode(target)) return;

      if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
      if (hoverObserver) { hoverObserver.disconnect(); hoverObserver = null; }
      // Picking a checkpoint: the pointer is aiming at the element to check, not hovering on
      // purpose, and the page is often still rendering under it (found on a real Angular app).
      if (isAssertionMode) return;
      if (lastPressPoint && Math.abs(e.clientX - lastPressPoint.x) < 2 && Math.abs(e.clientY - lastPressPoint.y) < 2) return;

      let mutated = false;
      // Captured once per hover, not per mutation — the layout only needs to
      // reflect the state right as the user started hovering.
      const targetRect = target.getBoundingClientRect();
      const hoverTrigger = triggerOf(e);

      hoverObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
          const mt = m.target;
          if (isOwnUINode(mt)) continue;

          if (m.type === 'attributes') {
            // Only attribute changes on the hovered element itself count —
            // a class/style toggle on some unrelated part of the page (an ad
            // rotator, a live ticker) is not a reaction to this hover.
            if (mt !== target) continue;
          }

          if (m.type === 'childList') {
            const meaningfulAdd = [...m.addedNodes].some(n => isHoverReactiveNode(n, targetRect));
            const meaningfulRemove = [...m.removedNodes].some(n => isHoverReactiveNode(n, targetRect));
            if (!meaningfulAdd && !meaningfulRemove) continue;
          }

          mutated = true;
          return;
        }
      });
      hoverObserver.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-expanded', 'aria-haspopup', 'aria-hidden', 'class', 'style']
      });

      hoverTimer = setTimeout(() => {
        if (mutated && !isAssertionMode) {
          const { selector, frameChain, target: recordedTarget } = getBest(target);
          sendEvent({ type: 'hover', selector, frameChain, target: recordedTarget, trigger: hoverTrigger });
        }
        if (hoverObserver) { hoverObserver.disconnect(); hoverObserver = null; }
      }, 600);
    }, { capture: false });

    document.addEventListener('mouseout', () => {
      if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
      if (hoverObserver) { hoverObserver.disconnect(); hoverObserver = null; }
    }, { capture: false });

    // ── Traffic Light (overlay element on mousemove) ───────────────────────────
    let lastMoveTime = 0;

    document.addEventListener('mousemove', (e) => {
      const now = Date.now();
      if (now - lastMoveTime < 50) return; // Throttle to 50ms
      lastMoveTime = now;

      if (!isRecording) {
        hideOverlay();
        return;
      }

      const target = resolveTarget(e);
      if (!target || isOwnUINode(target)) return;

      // getBestSelector already returns the top candidate's score —
      // no need to re-derive it heuristically from the selector string.
      const { score } = SelectorEngine.getBestSelector(target);

      let color;
      if (score >= 70) color = '#22c55e'; // Green — stable
      else if (score >= 40) color = '#f59e0b'; // Amber — acceptable
      else color = '#ef4444'; // Red — unstable

      showOverlayFor(target, color);
    }, { capture: false, passive: true });

    document.addEventListener('mouseleave', hideOverlay, { capture: false });

    // ── Scroll with content-load detection ────────────────────────────────────
    // A single capturing listener on document sees scroll events from every
    // scrollable container (they don't bubble, but capture phase reaches them),
    // including containers created after page load. Replaces the old one-shot
    // scan at document_start, which ran on an empty DOM and never found anything.
    attachScrollCapture();

    // Note: SPA navigation (pushState/replaceState/popstate/hashchange) is
    // recorded by the background via browser.webNavigation listeners.

    // ── Flush pending fills before the page unloads ────────────────────────────
    // Without this, a fill debounced at t=0 whose page navigates at t=200ms
    // (well within the 400ms window) would be silently dropped — the timer
    // never fires because the document (and this script) is gone.
    window.addEventListener('pagehide', () => {
      if (isRecording) flushPendingFills();
    });
  }

  /**
   * Single delegated scroll listener for window and all scrollable containers.
   */
  function attachScrollCapture() {
    const lastScrollPos = new WeakMap(); // Element → {x, y}
    let windowLast = { x: window.scrollX, y: window.scrollY };
    let scrollTimer = null;
    let scrollMutationObserver = null;
    let newContentDetected = false;
    let pendingScrollable = null; // Element | null (null = window)
    let pendingDelta = { x: 0, y: 0 };
    let scrollTrigger = null;

    document.addEventListener('scroll', (e) => {
      if (!isRecording) return;
      if (!e.isTrusted) return;

      const isWindowScroll = e.target === document || e.target === document.documentElement;
      const scrollable = isWindowScroll ? null : e.target;
      if (scrollable && (!scrollable.nodeType || scrollable.nodeType !== Node.ELEMENT_NODE)) return;
      if (scrollable && isOwnUINode(scrollable)) return;

      let deltaX, deltaY;
      if (scrollable) {
        const prev = lastScrollPos.get(scrollable) || { x: scrollable.scrollLeft, y: scrollable.scrollTop };
        deltaX = scrollable.scrollLeft - prev.x;
        deltaY = scrollable.scrollTop - prev.y;
        lastScrollPos.set(scrollable, { x: scrollable.scrollLeft, y: scrollable.scrollTop });
      } else {
        deltaX = window.scrollX - windowLast.x;
        deltaY = window.scrollY - windowLast.y;
        windowLast = { x: window.scrollX, y: window.scrollY };
      }

      pendingScrollable = scrollable;
      pendingDelta = { x: pendingDelta.x + deltaX, y: pendingDelta.y + deltaY };

      scrollTrigger = triggerOf(e, scrollTrigger ? scrollTrigger.from : undefined) || scrollTrigger;
      if (scrollTimer) clearTimeout(scrollTimer);
      if (scrollMutationObserver) scrollMutationObserver.disconnect();
      newContentDetected = false;

      scrollMutationObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.addedNodes.length > 0 && [...m.addedNodes].some(n => !isOwnUINode(n))) {
            newContentDetected = true;
            return;
          }
        }
      });
      scrollMutationObserver.observe(document.body || document.documentElement, { childList: true, subtree: true });

      scrollTimer = setTimeout(() => {
        if (scrollMutationObserver) { scrollMutationObserver.disconnect(); scrollMutationObserver = null; }

        // Emit if: a non-window scrollable container, or new content loaded (infinite scroll)
        if (pendingScrollable || newContentDetected) {
          const { selector, frameChain, target: recordedTarget } = pendingScrollable
            ? getBest(pendingScrollable)
            : { selector: null, frameChain: [] };
          sendEvent({
            type: 'scroll',
            scrollableSelector: selector,
            frameChain,
            target: recordedTarget,
            deltaX: Math.round(pendingDelta.x),
            deltaY: Math.round(pendingDelta.y),
            trigger: scrollTrigger || undefined
          });
        }
        pendingDelta = { x: 0, y: 0 };
        scrollTrigger = null;
        pendingScrollable = null;
      }, 300);
    }, { capture: true, passive: true });
  }

  // ─── Start ───────────────────────────────────────────────────────────────────
  init();

})();
