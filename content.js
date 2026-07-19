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
      if (!isRecording) hideOverlay();
    });

    // Listen for direct messages from background (e.g. selector validation relay)
    browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message.type === 'VALIDATE_SELECTOR_IN_PAGE') {
        const result = SelectorEngine.getScore(message.selector);
        sendResponse(result);
        return true;
      }
      if (message.type === 'EXECUTE_STEP') {
        executeStep(message.event).then(sendResponse).catch(err => sendResponse({ ok: false, error: err.message }));
        return true;
      }
      return false;
    });

    attachListeners();
    sendInitialNavigate();
  }

  // ─── Element resolution (used by replay) ─────────────────────────────────────

  /**
   * Resolve a recorded selector to a live element.
   * Supports shadow-piercing ">>>" chains and Playwright's ":has-text()"
   * pseudo-class, neither of which document.querySelector understands.
   * @param {string} selector
   * @returns {Element|null}
   */
  function findElementBySelector(selector) {
    if (!selector) return null;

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

  // ─── Event sender ────────────────────────────────────────────────────────────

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

  // ─── Fill debounce (schedule + flush) ─────────────────────────────────────────

  /**
   * Debounce a fill event for `target`. Unlike a plain setTimeout, the pending
   * emission can be flushed synchronously via flushPendingFills() — needed
   * because a click or Enter/Tab keypress often submits the form within the
   * 400 ms window, which would otherwise record the click *before* the fill
   * (wrong order) or lose the fill entirely if the click navigates away.
   */
  function scheduleFill(target, isEditable) {
    const pending = inputDebounceMap.get(target);
    if (pending) clearTimeout(pending.timer);

    const run = () => {
      inputDebounceMap.delete(target);
      const { selector, frameChain, selectorCandidates } = getBestWithCandidates(target);
      const rawValue = isEditable ? (target.innerText || '') : (target.value || '');
      const { value, masked } = maskSensitiveValue(target, rawValue);
      sendEvent({ type: 'fill', selector, frameChain, value, masked, selectorCandidates });
    };

    const timer = setTimeout(run, DEBOUNCE_MS);
    inputDebounceMap.set(target, { timer, run });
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
    return SelectorEngine.getBestSelector(element);
  }

  // Returns the best selector result plus all top-N candidates for the popup selector picker.
  function getBestWithCandidates(element) {
    const best = SelectorEngine.getBestSelector(element);
    const candidates = SelectorEngine.getCandidates(element);
    const allCandidates = candidates.some(c => c.selector === best.selector)
      ? candidates
      : [{ selector: best.selector, score: best.score, unique: true }, ...candidates];
    return { ...best, selectorCandidates: allCandidates.slice(0, 6) };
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
        sendEvent({
          type: 'click',
          selector: candidate.selector,
          frameChain: getBest(element).frameChain,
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
        const { selector } = getBest(rawTarget);
        sendAssertion({
          type: 'elementVisible',
          afterEventId: null, // Linked to the last event in background
          selector,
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
          const { selector, frameChain, selectorCandidates } = getBestWithCandidates(target);
          sendEvent({ type: checked ? 'check' : 'uncheck', selector, frameChain, selectorCandidates, nativeInput: false });
        }, 0);
        return;
      }

      const { selector, frameChain, selectorCandidates } = getBestWithCandidates(target);
      sendEvent({ type: 'click', selector, frameChain, selectorCandidates });
    }, { capture: true });

    // ── Double click ───────────────────────────────────────────────────────────
    document.addEventListener('dblclick', (e) => {
      if (!isRecording) return;
      if (!e.isTrusted) return;
      const rawTarget = resolveTarget(e);
      if (!rawTarget || isOwnUINode(rawTarget)) return;

      flushPendingFills();
      const target = resolveInteractiveTarget(rawTarget);
      const { selector, frameChain, selectorCandidates } = getBestWithCandidates(target);
      sendEvent({ type: 'dblclick', selector, frameChain, selectorCandidates });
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
      const { selector, frameChain, selectorCandidates } = getBestWithCandidates(target);
      sendEvent({ type: 'rightclick', selector, frameChain, selectorCandidates });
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
      const { selector, frameChain } = target ? getBest(target) : { selector: null, frameChain: [] };

      // Enter/Tab frequently submit or move off the field being filled —
      // flush first so the fill is recorded ahead of (not after, not lost
      // behind) this keypress.
      flushPendingFills();

      sendEvent({
        type: 'keypress',
        key: e.key,
        selector,
        frameChain,
        ctrlKey: e.ctrlKey,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        metaKey: e.metaKey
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

      const isEditable = target.isContentEditable;
      if (!isEditable && tag !== 'input' && tag !== 'textarea') return;

      scheduleFill(target, isEditable);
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
      const { selector, frameChain, selectorCandidates } = getBestWithCandidates(target);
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
        value: target.value,
        multiple: target.multiple,
        selections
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
      const { selector, frameChain, selectorCandidates } = getBestWithCandidates(target);
      sendEvent({ type: target.checked ? 'check' : 'uncheck', selector, frameChain, selectorCandidates, nativeInput: true });
    }, { capture: true });

    // ── File input change ──────────────────────────────────────────────────────
    document.addEventListener('change', (e) => {
      if (!isRecording) return;
      if (!e.isTrusted) return;
      const target = resolveTarget(e);
      if (!target || target.tagName.toLowerCase() !== 'input') return;
      if ((target.getAttribute('type') || '').toLowerCase() !== 'file') return;
      const { selector, frameChain, selectorCandidates } = getBestWithCandidates(target);
      sendEvent({ type: 'fileUpload', selector, frameChain, selectorCandidates, filePath: '<!-- replace with actual file path -->' });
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
    }, { capture: true });

    document.addEventListener('drop', (e) => {
      if (!isRecording || !dragSourceSelector) return;
      if (!e.isTrusted) return;
      const target = resolveTarget(e);
      if (!target) return;
      const { selector: targetSelector, frameChain } = getBest(target);
      sendEvent({
        type: 'dragAndDrop',
        sourceSelector: dragSourceSelector,
        targetSelector,
        frameChain
      });
      dragSourceElement = null;
      dragSourceSelector = null;
    }, { capture: true });

    // ── Deliberate hover ───────────────────────────────────────────────────────
    // Records a hover only if the page's DOM reacts within the dwell window.
    // Mutations caused by our own overlay/picker are filtered out — otherwise
    // the traffic-light overlay itself would flag every hover as "reactive".
    document.addEventListener('mouseover', (e) => {
      if (!isRecording) return;
      if (!e.isTrusted) return;
      const target = resolveTarget(e);
      if (!target || isOwnUINode(target)) return;

      if (hoverTimer) clearTimeout(hoverTimer);
      if (hoverObserver) hoverObserver.disconnect();

      let mutated = false;
      // Captured once per hover, not per mutation — the layout only needs to
      // reflect the state right as the user started hovering.
      const targetRect = target.getBoundingClientRect();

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
        if (mutated) {
          const { selector, frameChain } = getBest(target);
          sendEvent({ type: 'hover', selector, frameChain });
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
          const { selector, frameChain } = pendingScrollable
            ? getBest(pendingScrollable)
            : { selector: null, frameChain: [] };
          sendEvent({
            type: 'scroll',
            scrollableSelector: selector,
            frameChain,
            deltaX: Math.round(pendingDelta.x),
            deltaY: Math.round(pendingDelta.y)
          });
        }
        pendingDelta = { x: 0, y: 0 };
        pendingScrollable = null;
      }, 300);
    }, { capture: true, passive: true });
  }

  // ─── Start ───────────────────────────────────────────────────────────────────
  init();

})();
