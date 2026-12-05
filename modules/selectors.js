/**
 * SelectorEngine — scoring-based CSS selector generator.
 * Runs in content script context with full DOM access.
 * Supports Shadow DOM and iframe chains.
 */
const SelectorEngine = (() => {
  // Regex for unstable id/class name patterns (numeric hashes, CSS-in-JS, framework prefixes)
  const UNSTABLE_PATTERN = /(\d{3,}|css-|Mui|chakra-|ng-|star-)/i;

  // Testing-specific data-* attributes accepted at max score (order matters — first match wins display)
  const TEST_DATA_ATTRS = [
    'data-testid', 'data-cy', 'data-qa', 'data-test', 'data-automation', 'data-e2e'
  ];

  // Map from HTML tag to its implicit ARIA role (subset most relevant for testing)
  const IMPLICIT_ROLE_MAP = {
    button:   'button',
    summary:  'button',
    textarea: 'textbox',
    select:   'combobox',
    option:   'option',
    h1: 'heading', h2: 'heading', h3: 'heading',
    h4: 'heading', h5: 'heading', h6: 'heading',
    nav:     'navigation',
    main:    'main',
    aside:   'complementary',
    footer:  'contentinfo',
    header:  'banner',
    form:    'form',
    dialog:  'dialog',
    table:   'table',
    tr:      'row',
    td:      'cell',
    th:      'columnheader',
    ul:      'list',
    ol:      'list',
    li:      'listitem',
    article: 'article',
    section: 'region',
    meter:   'meter',
    progress:'progressbar',
  };

  /**
   * Return the implicit ARIA role for an element, or null if none applies.
   * @param {Element} el
   * @returns {string|null}
   */
  function getImplicitRole(el) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return el.hasAttribute('href') ? 'link' : null;
    if (tag === 'img') return el.hasAttribute('alt') ? 'img' : 'presentation';
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      const inputRoles = {
        text: 'textbox', search: 'searchbox', email: 'textbox', tel: 'textbox',
        url: 'textbox', password: 'textbox', number: 'spinbutton',
        checkbox: 'checkbox', radio: 'radio', range: 'slider',
        submit: 'button', reset: 'button', button: 'button',
      };
      return inputRoles[type] || null;
    }
    return IMPLICIT_ROLE_MAP[tag] || null;
  }

  /**
   * Find the text of the <label> element associated with a form control.
   * Supports both for/id association and wrapping label.
   * @param {Element} el
   * @returns {string|null}
   */
  function getAssociatedLabelText(el) {
    if (el.id) {
      try {
        const label = document.querySelector(`label[for="${el.id}"]`);
        if (label) {
          const clone = label.cloneNode(true);
          clone.querySelectorAll('input,select,textarea,button').forEach(n => n.remove());
          const text = clone.innerText.trim();
          if (text) return text;
        }
      } catch { /* ignore */ }
    }
    const parentLabel = el.closest('label');
    if (parentLabel) {
      const clone = parentLabel.cloneNode(true);
      clone.querySelectorAll('input,select,textarea,button').forEach(n => n.remove());
      const text = clone.innerText.trim();
      if (text) return text;
    }
    return null;
  }

  // Cached list of shadow roots for document-level queries.
  // buildBestSelectorForRoot runs many queries in a loop; scanning the full
  // tree for shadow hosts on every query is O(candidates × N). The cache
  // amortizes that scan; 2s TTL keeps it fresh enough for interactive use.
  let shadowRootCache = null;
  let shadowRootCacheTime = 0;
  const SHADOW_CACHE_TTL_MS = 2000;

  function collectShadowRoots(node, acc) {
    const all = node.querySelectorAll ? node.querySelectorAll('*') : [];
    for (const el of all) {
      if (el.shadowRoot) {
        acc.push(el.shadowRoot);
        collectShadowRoots(el.shadowRoot, acc);
      }
    }
  }

  function getShadowRoots(root) {
    if (root === document) {
      const now = Date.now();
      if (shadowRootCache && now - shadowRootCacheTime < SHADOW_CACHE_TTL_MS) {
        return shadowRootCache;
      }
      const acc = [];
      collectShadowRoots(document, acc);
      shadowRootCache = acc;
      shadowRootCacheTime = now;
      return acc;
    }
    const acc = [];
    collectShadowRoots(root, acc);
    return acc;
  }

  /**
   * Query selector that pierces shadowRoot boundaries.
   * @param {string} selector
   * @param {Document|ShadowRoot|Element} root
   * @returns {Element[]}
   */
  function scopedQuerySelectorAll(selector, root = document) {
    const results = [];
    try {
      results.push(...root.querySelectorAll(selector));
    } catch (e) {
      // Invalid selector — skip
    }
    for (const shadowRoot of getShadowRoots(root)) {
      try {
        results.push(...shadowRoot.querySelectorAll(selector));
      } catch (e) {
        // Invalid selector for this subtree — skip
      }
    }
    return results;
  }

  /**
   * Get the position of an element among its siblings OF THE SAME TAG (1-based).
   * This is :nth-of-type() semantics — selectors built from it must use :nth-of-type,
   * not :nth-child (which counts siblings of every tag).
   * @param {Element} el
   * @returns {number}
   */
  function getNthChild(el) {
    let index = 1;
    let sibling = el.previousElementSibling;
    while (sibling) {
      if (sibling.tagName === el.tagName) index++;
      sibling = sibling.previousElementSibling;
    }
    return index;
  }

  /**
   * Check if a selector uniquely identifies an element within the root.
   * @param {string} selector
   * @param {Document|ShadowRoot} root
   * @returns {boolean}
   */
  function isUnique(selector, root = document) {
    try {
      return scopedQuerySelectorAll(selector, root).length === 1;
    } catch {
      return false;
    }
  }

  /**
   * Escape a string for use as a CSS attribute value.
   * @param {string} str
   * @returns {string}
   */
  function cssEscape(str) {
    if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(str);
    return str.replace(/[^\w-]/g, c => `\\${c}`);
  }

  /**
   * Build candidate selectors from element attributes, sorted by score.
   *
   * Priority table:
   *   data-testid / data-cy / data-qa / data-test / data-automation / data-e2e  → 100
   *   data-id (stable)                                                           →  90
   *   role + aria-label (explicit role or implicit tag role)                     →  95
   *   static id                                                                  →  85
   *   aria-label                                                                 →  75
   *   aria-labelledby                                                            →  73
   *   explicit role (standalone)                                                 →  72
   *   name attribute                                                             →  70
   *   aria-describedby                                                           →  68
   *   aria-controls                                                              →  68
   *   associated <label> text                                                    →  68
   *   placeholder                                                                →  65
   *   aria-owns                                                                  →  65
   *   tag + has-text (role-based text match, Playwright only)                   →  60
   *   first CSS class                                                            →  30
   *   tag name only                                                              →  10
   *   nth-child positional                                                       →   5
   *
   * Note: :has-text() selectors are Playwright-specific and will fail
   * browser querySelectorAll validation — they appear as candidates only.
   *
   * @param {Element} el
   * @param {Document|ShadowRoot} root
   * @returns {Array<{selector:string, score:number}>}
   */
  function buildCandidates(el, root = document) {
    const tag = el.tagName.toLowerCase();
    const candidates = [];

    // ── Testing-specific data-* attributes (score 100) ───────────────────────
    for (const attr of TEST_DATA_ATTRS) {
      const val = el.getAttribute(attr);
      if (val) candidates.push({ selector: `[${attr}="${cssEscape(val)}"]`, score: 100 });
    }

    // data-id (score 90, penalized if contains hash pattern)
    const dataId = el.getAttribute('data-id');
    if (dataId) {
      const penalty = UNSTABLE_PATTERN.test(dataId) ? 50 : 0;
      candidates.push({ selector: `[data-id="${cssEscape(dataId)}"]`, score: 90 - penalty });
    }

    // ── Role + accessible name combination (score 95) ─────────────────────────
    // Most semantically stable selector: combines ARIA role with accessible name.
    // Maps to Playwright's getByRole('role', { name: '...' }) in compilers.js.
    const explicitRole = el.getAttribute('role');
    const implicitRole = getImplicitRole(el);
    const effectiveRole = explicitRole || implicitRole;
    const ariaLabelVal = el.getAttribute('aria-label');

    if (effectiveRole && ariaLabelVal) {
      if (explicitRole) {
        // Explicit role + aria-label: fully explicit, highest confidence
        candidates.push({
          selector: `${tag}[role="${cssEscape(explicitRole)}"][aria-label="${cssEscape(ariaLabelVal)}"]`,
          score: 95
        });
      } else {
        // Implicit role (from tag) + aria-label: tag + aria-label combo
        candidates.push({
          selector: `${tag}[aria-label="${cssEscape(ariaLabelVal)}"]`,
          score: 95
        });
      }
    }

    // ── Static id (score 85) ─────────────────────────────────────────────────
    const id = el.id;
    if (id) {
      const penalty = UNSTABLE_PATTERN.test(id) ? 50 : 0;
      candidates.push({ selector: `#${cssEscape(id)}`, score: 85 - penalty });
    }

    // ── aria-label standalone (score 75) ─────────────────────────────────────
    if (ariaLabelVal) {
      candidates.push({ selector: `[aria-label="${cssEscape(ariaLabelVal)}"]`, score: 75 });
    }

    // ── aria-labelledby (score 73) ────────────────────────────────────────────
    const ariaLabelledBy = el.getAttribute('aria-labelledby');
    if (ariaLabelledBy) {
      candidates.push({ selector: `[aria-labelledby="${cssEscape(ariaLabelledBy)}"]`, score: 73 });
    }

    // ── Explicit role standalone (score 72) ───────────────────────────────────
    if (explicitRole) {
      candidates.push({ selector: `${tag}[role="${cssEscape(explicitRole)}"]`, score: 72 });
    }

    // ── name attribute (score 70) ─────────────────────────────────────────────
    const nameVal = el.getAttribute('name');
    if (nameVal) {
      candidates.push({ selector: `${tag}[name="${cssEscape(nameVal)}"]`, score: 70 });
    }

    // ── aria-describedby (score 68) ───────────────────────────────────────────
    const ariaDescribedBy = el.getAttribute('aria-describedby');
    if (ariaDescribedBy) {
      candidates.push({ selector: `[aria-describedby="${cssEscape(ariaDescribedBy)}"]`, score: 68 });
    }

    // ── aria-controls (score 68) ──────────────────────────────────────────────
    const ariaControls = el.getAttribute('aria-controls');
    if (ariaControls) {
      candidates.push({ selector: `[aria-controls="${cssEscape(ariaControls)}"]`, score: 68 });
    }

    // ── Associated <label> text (score 68) ───────────────────────────────────
    // Enables Playwright's getByLabel('...') in compilers.js.
    // CSS fallback uses the element's id or name selector.
    const labelText = getAssociatedLabelText(el);
    if (labelText && labelText.length < 80) {
      const escapedLabel = cssEscape(labelText);
      // Store in a recognizable format: the compiler detects [data-label="..."] and converts
      // to getByLabel('...') for Playwright; other frameworks ignore or use the fallback.
      candidates.push({ selector: `[data-label="${escapedLabel}"]`, score: 68, labelText });
    }

    // ── placeholder (score 65) ───────────────────────────────────────────────
    const placeholder = el.getAttribute('placeholder');
    if (placeholder) {
      candidates.push({ selector: `${tag}[placeholder="${cssEscape(placeholder)}"]`, score: 65 });
    }

    // ── aria-owns (score 65) ──────────────────────────────────────────────────
    const ariaOwns = el.getAttribute('aria-owns');
    if (ariaOwns) {
      candidates.push({ selector: `[aria-owns="${cssEscape(ariaOwns)}"]`, score: 65 });
    }

    // ── Visible text (score 60 / 58) ─────────────────────────────────────────
    // :has-text() is Playwright-specific — not valid browser CSS.
    // When the element has a known role, the text combo scores slightly higher (60)
    // because it maps to getByRole('role', { name: /text/i }) in Playwright.
    const rawText = el.innerText ? el.innerText.trim().replace(/\s+/g, ' ').substring(0, 50) : '';
    if (rawText && rawText.length < 50 && !/\d{5,}/.test(rawText)) {
      const escapedText = rawText.replace(/"/g, '\\"');
      const textScore = effectiveRole ? 60 : 58;
      candidates.push({ selector: `${tag}:has-text("${escapedText}")`, score: textScore });
    }

    // ── First CSS class (score 30, penalized if unstable) ────────────────────
    if (el.classList && el.classList.length > 0) {
      const cls = el.classList[0];
      const penalty = UNSTABLE_PATTERN.test(cls) ? 50 : 0;
      candidates.push({ selector: `.${cssEscape(cls)}`, score: 30 - penalty });
    }

    // ── Tag name only (score 10) ──────────────────────────────────────────────
    candidates.push({ selector: tag, score: 10 });

    // ── nth-of-type positional fallback (score 5) ─────────────────────────────
    const nth = getNthChild(el);
    const parentTag = el.parentElement ? el.parentElement.tagName.toLowerCase() : '';
    if (parentTag) {
      candidates.push({
        selector: `${parentTag} > ${tag}:nth-of-type(${nth})`,
        score: 5
      });
    }

    return candidates;
  }

  /**
   * Build a positional fallback selector using stable ancestor chain.
   * @param {Element} el
   * @param {Document|ShadowRoot} root
   * @returns {string}
   */
  function buildPositionalSelector(el, root = document) {
    const parts = [];
    let current = el;
    let depth = 0;

    while (current && current !== root && depth < 10) {
      const tag = current.tagName.toLowerCase();
      const nth = getNthChild(current);
      const id = current.id;

      if (id && !UNSTABLE_PATTERN.test(id)) {
        parts.unshift(`#${cssEscape(id)}`);
        break;
      }

      parts.unshift(`${tag}:nth-of-type(${nth})`);
      current = current.parentElement;
      depth++;
    }

    return parts.join(' > ');
  }

  /**
   * Detect if element is inside a shadow root and build the host chain.
   * @param {Element} el
   * @returns {{shadowHost: Element|null, innerEl: Element}}
   */
  function detectShadowRoot(el) {
    const rootNode = el.getRootNode();
    if (rootNode instanceof ShadowRoot) {
      return { shadowHost: rootNode.host, innerEl: el };
    }
    return { shadowHost: null, innerEl: el };
  }

  /**
   * Build a "host-selector >>> inner-selector" chain for shadow DOM elements.
   * @param {Element} el
   * @returns {string|null}
   */
  function buildShadowSelector(el) {
    const parts = [];
    let current = el;

    // One segment per shadow boundary: each element is located inside its own root.
    // (Previously every intermediate host was emitted twice for nested shadow roots.)
    while (true) {
      const rootNode = current.getRootNode();
      if (!(rootNode instanceof ShadowRoot)) break;
      parts.unshift(buildBestSelectorForRoot(current, rootNode));
      current = rootNode.host;
    }
    if (parts.length === 0) return null;

    // `current` is now the outermost host, which lives in the document.
    parts.unshift(buildBestSelectorForRoot(current, document));
    return parts.join(' >>> ');
  }

  /**
   * Score of the selector actually chosen by buildBestSelectorForRoot.
   * A scoped selector ("#ancestor candidate") keeps its candidate's score;
   * the positional fallback scores 5.
   * @param {string} selector
   * @param {Array<{selector:string, score:number}>} candidates
   * @returns {number}
   */
  function scoreOfChosen(selector, candidates) {
    const exact = candidates.find(c => c.selector === selector);
    if (exact) return exact.score;
    const scoped = candidates.find(c => selector.endsWith(' ' + c.selector));
    if (scoped) return scoped.score;
    return 5;
  }

  /**
   * Get the best selector for an element within a specific root.
   * Does NOT handle shadow DOM chains — use buildShadowSelector for that.
   * @param {Element} el
   * @param {Document|ShadowRoot} root
   * @returns {string}
   */
  function buildBestSelectorForRoot(el, root = document) {
    const candidates = buildCandidates(el, root);
    candidates.sort((a, b) => b.score - a.score);

    for (const candidate of candidates) {
      if (candidate.score <= 0) continue;

      // :has-text() and [data-label="..."] are not valid browser CSS — skip for primary selector
      if (candidate.selector.includes(':has-text(') || candidate.selector.startsWith('[data-label=')) continue;

      const matches = scopedQuerySelectorAll(candidate.selector, root);
      if (matches.length === 1) return candidate.selector;

      if (matches.length > 1) {
        let ancestor = el.parentElement;
        for (let i = 0; i < 5 && ancestor && ancestor !== root; i++) {
          if (ancestor.id && !UNSTABLE_PATTERN.test(ancestor.id)) {
            const scoped = `#${cssEscape(ancestor.id)} ${candidate.selector}`;
            if (scopedQuerySelectorAll(scoped, root).length === 1) return scoped;
          }
          const testId = ancestor.getAttribute('data-testid');
          if (testId) {
            const scoped = `[data-testid="${cssEscape(testId)}"] ${candidate.selector}`;
            if (scopedQuerySelectorAll(scoped, root).length === 1) return scoped;
          }
          ancestor = ancestor.parentElement;
        }
      }
    }

    return buildPositionalSelector(el, root);
  }

  /**
   * Get the iframe chain from the current frame to the top frame.
   * @returns {string[]}
   */
  function getFrameChain() {
    const chain = [];
    let win = window;

    while (win !== win.top) {
      const frameEl = win.frameElement;
      if (!frameEl) break;
      try {
        const parentDoc = frameEl.ownerDocument;
        const sel = buildBestSelectorForRoot(frameEl, parentDoc);
        chain.unshift(sel);
      } catch {
        chain.unshift('iframe');
      }
      win = win.parent;
    }

    return chain;
  }

  return {
    scopedQuerySelectorAll,

    /** Selector chain of the iframes that contain this frame (empty in the top frame). */
    getFrameChain,

    /**
     * Get the single best selector for an element.
     * @param {Element} element
     * @param {Document|ShadowRoot} context
     * @returns {{selector: string, score: number, frameChain: string[]}}
     */
    getBestSelector(element, context = document) {
      const frameChain = getFrameChain();

      const shadowSel = buildShadowSelector(element);
      if (shadowSel) {
        return { selector: shadowSel, score: 70, frameChain };
      }

      const root = element.getRootNode() instanceof ShadowRoot
        ? element.getRootNode()
        : (context || document);

      const selector = buildBestSelectorForRoot(element, root);
      // Report the score of the selector that was chosen, not of the best candidate:
      // otherwise a positional fallback would show as green in the overlay.
      const score = scoreOfChosen(selector, buildCandidates(element, root));

      return { selector, score, frameChain };
    },

    /**
     * Get top scored candidates for an element (up to 6).
     * Includes Playwright-only candidates (:has-text, [data-label]) that are
     * filtered out of the primary selector but shown in the candidates panel.
     * @param {Element} element
     * @returns {Array<{selector: string, score: number, unique?: boolean, labelText?: string}>}
     */
    getCandidates(element) {
      const root = element.getRootNode() instanceof ShadowRoot
        ? element.getRootNode()
        : document;

      const candidates = buildCandidates(element, root);
      candidates.sort((a, b) => b.score - a.score);

      const seen = new Set();
      const result = [];

      for (const c of candidates) {
        if (seen.has(c.selector)) continue;
        seen.add(c.selector);

        // :has-text() and [data-label] are Playwright-only — include as candidates
        // but mark uniqueness as null (cannot be validated via querySelectorAll)
        const isPlaywrightOnly = c.selector.includes(':has-text(') || c.selector.startsWith('[data-label=');
        if (isPlaywrightOnly) {
          result.push({ ...c, unique: null });
        } else {
          const matches = scopedQuerySelectorAll(c.selector, root);
          if (matches.length >= 1) {
            result.push({ ...c, unique: matches.length === 1 });
          }
        }

        if (result.length >= 6) break;
      }

      return result;
    },

    /**
     * Recompute score for a given selector string against the current DOM.
     * Used for real-time validation in the popup editor.
     * @param {string} selector
     * @returns {{valid: boolean, unique: boolean, count: number, score: number}}
     */
    getScore(selector) {
      try {
        // Playwright-only selectors cannot be validated in the browser
        if (selector.includes(':has-text(') || selector.startsWith('[data-label=')) {
          return { valid: true, unique: null, count: null, score: 60, playwrightOnly: true };
        }

        const matches = scopedQuerySelectorAll(selector, document);
        const count = matches.length;
        const unique = count === 1;

        let score = 0;
        if (TEST_DATA_ATTRS.some(a => selector.includes(a))) score = 100;
        else if (selector.includes('data-id=')) score = 90;
        else if (selector.match(/\w+\[role="[^"]+"\]\[aria-label="[^"]+"\]/)) score = 95;
        else if (selector.match(/\w+\[aria-label="[^"]+"\]/)) score = 95;
        else if (selector.startsWith('#')) score = 85;
        else if (selector.includes('aria-label=')) score = 75;
        else if (selector.includes('aria-labelledby=')) score = 73;
        else if (selector.includes('role=')) score = 72;
        else if (selector.includes('name=')) score = 70;
        else if (selector.includes('aria-describedby=') || selector.includes('aria-controls=')) score = 68;
        else if (selector.includes('placeholder=')) score = 65;
        else if (selector.includes('aria-owns=')) score = 65;
        else if (selector.startsWith('.')) score = 30;
        else if (selector.includes('nth-child') || selector.includes('nth-of-type')) score = 5;
        else score = 10;

        if (!unique && count > 1) score = Math.floor(score * 0.5);
        if (UNSTABLE_PATTERN.test(selector)) score -= 50;

        return { valid: true, unique, count, score: Math.max(0, score) };
      } catch {
        return { valid: false, unique: false, count: 0, score: 0 };
      }
    }
  };
})();
