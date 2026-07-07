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

  // Per-element input debounce timers. WeakMap so removed DOM nodes are not retained.
  const inputDebounceMap = new WeakMap();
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
      const target = resolveTarget(e);
      if (!target || isOwnUINode(target)) return;

      if (e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        showSelectorPicker(target, e.clientX + 10, e.clientY + 10);
        return;
      }

      if (isAssertionMode) {
        e.preventDefault();
        e.stopPropagation();
        const { selector } = getBest(target);
        sendAssertion({
          type: 'elementVisible',
          afterEventId: null, // Linked to the last event in background
          selector,
          description: target.innerText ? target.innerText.trim().substring(0, 80) : ''
        });
        return;
      }

      removePicker();
      const { selector, frameChain, selectorCandidates } = getBestWithCandidates(target);
      sendEvent({ type: 'click', selector, frameChain, selectorCandidates });
    }, { capture: true });

    // ── Keydown (Escape closes picker; captures special keys) ──────────────────
    const SPECIAL_KEYS = new Set(['Enter','Tab','Escape','ArrowUp','ArrowDown','ArrowLeft','ArrowRight']);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { removePicker(); }
      if (!isRecording) return;

      const hasModifier = e.ctrlKey || e.metaKey || e.altKey;
      if (!SPECIAL_KEYS.has(e.key) && !hasModifier) return;

      // Ignore Alt+key used for picker
      if (e.altKey && !e.ctrlKey && !e.metaKey) return;

      const target = resolveTarget(e);
      const { selector, frameChain } = target ? getBest(target) : { selector: null, frameChain: [] };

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
      const target = resolveTarget(e);
      if (!target) return;
      const tag = target.tagName.toLowerCase();
      if (tag === 'select') return; // handled separately

      const isEditable = target.isContentEditable;
      if (!isEditable && tag !== 'input' && tag !== 'textarea') return;

      if (inputDebounceMap.has(target)) clearTimeout(inputDebounceMap.get(target));
      const timer = setTimeout(() => {
        inputDebounceMap.delete(target);
        const { selector, frameChain, selectorCandidates } = getBestWithCandidates(target);
        const rawValue = isEditable ? (target.innerText || '') : (target.value || '');
        const { value, masked } = maskSensitiveValue(target, rawValue);
        sendEvent({ type: 'fill', selector, frameChain, value, masked, selectorCandidates });
      }, DEBOUNCE_MS);
      inputDebounceMap.set(target, timer);
    }, { capture: true });

    // ── Native select change ───────────────────────────────────────────────────
    document.addEventListener('change', (e) => {
      if (!isRecording) return;
      const target = resolveTarget(e);
      if (!target || target.tagName.toLowerCase() !== 'select') return;
      const { selector, frameChain, selectorCandidates } = getBestWithCandidates(target);
      sendEvent({ type: 'selectOption', selector, frameChain, value: target.value, selectorCandidates });
    }, { capture: true });

    // ── File input change ──────────────────────────────────────────────────────
    document.addEventListener('change', (e) => {
      if (!isRecording) return;
      const target = resolveTarget(e);
      if (!target || target.tagName.toLowerCase() !== 'input') return;
      if ((target.getAttribute('type') || '').toLowerCase() !== 'file') return;
      const { selector, frameChain, selectorCandidates } = getBestWithCandidates(target);
      sendEvent({ type: 'fileUpload', selector, frameChain, selectorCandidates, filePath: '<!-- replace with actual file path -->' });
    }, { capture: true });

    // ── Drag and Drop ──────────────────────────────────────────────────────────
    document.addEventListener('dragstart', (e) => {
      if (!isRecording) return;
      const target = resolveTarget(e);
      if (!target) return;
      dragSourceElement = target;
      const { selector } = getBest(target);
      dragSourceSelector = selector;
    }, { capture: true });

    document.addEventListener('drop', (e) => {
      if (!isRecording || !dragSourceSelector) return;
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
      const target = resolveTarget(e);
      if (!target || isOwnUINode(target)) return;

      if (hoverTimer) clearTimeout(hoverTimer);
      if (hoverObserver) hoverObserver.disconnect();

      let mutated = false;

      hoverObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
          const mt = m.target;
          if (isOwnUINode(mt)) continue;
          if (m.type === 'childList') {
            const meaningfulAdd = [...m.addedNodes].some(n => !isOwnUINode(n));
            const meaningfulRemove = [...m.removedNodes].some(n => !isOwnUINode(n));
            if (!meaningfulAdd && !meaningfulRemove) continue;
          }
          mutated = true;
          return;
        }
      });
      hoverObserver.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true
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
