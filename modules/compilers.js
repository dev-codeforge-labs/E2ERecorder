/**
 * Compilers — generates test code from recorded events.
 * Supports Playwright TypeScript, Playwright Python, Cypress, and Selenium.
 * Runs in the popup context (has full extension API access).
 */
const Compilers = (() => {

  // ─── Utility helpers ────────────────────────────────────────────────────────

  function indent(code, n = 2) {
    const pad = ' '.repeat(n);
    return code.split('\n').map(l => pad + l).join('\n');
  }

  function esc(str) {
    return String(str || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
  }

  function escPy(str) {
    // Escapes both quote kinds: the generated Python uses double-quoted strings
    // (escaping only ' produced invalid code such as page.goto("a"b")).
    return String(str || '')
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/'/g, "\\'")
      .replace(/\n/g, '\\n');
  }

  /**
   * Decode CSS escapes (CSS Syntax 3 §4.3.7). The selector engine writes values through
   * CSS.escape ("New customer" -> "New\ customer", leading digit -> "\31 "). That is right
   * inside a CSS selector, but a Playwright name/label/test id needs the decoded text.
   */
  function cssUnescape(text) {
    let out = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch !== '\\' || i + 1 >= text.length) { out += ch; continue; }
      const hex = /^[0-9a-fA-F]{1,6}/.exec(text.slice(i + 1));
      if (hex) {
        let j = i + 1 + hex[0].length;
        if (text[j] === '\r' && text[j + 1] === '\n') j += 2;
        else if (/[ \t\n\r\f]/.test(text[j] || '')) j += 1;
        const cp = parseInt(hex[0], 16);
        const valid = cp !== 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff);
        out += String.fromCodePoint(valid ? cp : 0xfffd);
        i = j - 1;
      } else if (text[i + 1] === '\n') {
        i += 1;
      } else {
        out += text[i + 1];
        i += 1;
      }
    }
    return out;
  }

  // A double-quoted CSS value that may contain escapes (\" included).
  const QV = '((?:[^"\\\\]|\\\\.)*)';
  const TAG = '([a-z][a-z0-9-]*)';

  // Recordings made with engine <= 2.0.2 contain positional chains such as
  // "main > button:nth-child(4)" whose index was counted among same-tag siblings only, i.e.
  // they mean :nth-of-type. The engine now emits :nth-of-type; recordings already stored are
  // rewritten here. Only chains with the exact shape the engine produced are touched
  // ("#id" / "tag" / "tag:nth-child(n)" compounds joined by " > ").
  const LEGACY_POSITIONAL = /^(?:#(?:[^\s\\>]|\\.)+|[a-z][a-z0-9-]*(?::nth-child\(\d+\))?)(?: > (?:#(?:[^\s\\>]|\\.)+|[a-z][a-z0-9-]*(?::nth-child\(\d+\))?))+$/;

  function normalizeLegacyPositional(sel) {
    if (typeof sel !== 'string' || !sel.includes(':nth-child(')) return sel;
    return sel
      .split(' >>> ')
      .map(part => (LEGACY_POSITIONAL.test(part) ? part.replace(/:nth-child\((\d+)\)/g, ':nth-of-type($1)') : part))
      .join(' >>> ');
  }

  function normalizeLegacyEvent(event) {
    const out = { ...event };
    for (const key of ['selector', 'targetSelector', 'sourceSelector', 'scrollableSelector', 'fallbackSelector']) {
      if (out[key]) out[key] = normalizeLegacyPositional(out[key]);
    }
    if (Array.isArray(out.frameChain)) out.frameChain = out.frameChain.map(normalizeLegacyPositional);
    return out;
  }

  /** `tag:has-text("x")` as recorded (only `"` is escaped inside), or null. */
  function parseHasText(sel) {
    const m = new RegExp(`^${TAG}:has-text\\("${QV}"\\)$`).exec(sel);
    return m ? { tag: m[1], text: m[2].replace(/\\"/g, '"') } : null;
  }

  // Cypress has no :has-text(): `tag:has-text("x")` becomes cy.contains("tag", "x").
  // (It used to be stripped, which turned "button:has-text("Save")" into the FIRST button.)
  function cyGet(sel) {
    const ht = parseHasText(sel);
    if (ht) return `cy.contains("${esc(ht.tag)}", "${esc(ht.text)}")`;
    return `cy.get("${esc(sel)}")`;
  }

  /** XPath string literal that is safe for any text (quotes handled with concat()). */
  function xpathLiteral(text) {
    if (!text.includes('"')) return `"${text}"`;
    if (!text.includes("'")) return `'${text}'`;
    return `concat("${text.split('"').join(`", '"', "`)}")`;
  }

  function formatKey(key, framework) {
    const playwrightMap = {
      Enter: 'Enter', Tab: 'Tab', Escape: 'Escape',
      ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown',
      ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight'
    };
    const cypressMap = {
      Enter: '{enter}', Tab: '{tab}', Escape: '{esc}',
      ArrowUp: '{upArrow}', ArrowDown: '{downArrow}',
      ArrowLeft: '{leftArrow}', ArrowRight: '{rightArrow}'
    };
    const seleniumMap = {
      Enter: 'Keys.RETURN', Tab: 'Keys.TAB', Escape: 'Keys.ESCAPE',
      ArrowUp: 'Keys.UP', ArrowDown: 'Keys.DOWN',
      ArrowLeft: 'Keys.LEFT', ArrowRight: 'Keys.RIGHT'
    };

    if (framework === 'playwright-ts') return playwrightMap[key] || key;
    if (framework === 'playwright-python') return playwrightMap[key] || key;
    if (framework === 'cypress') return cypressMap[key] || `{${key.toLowerCase()}}`;
    if (framework === 'selenium') return seleniumMap[key] || `Keys.${key.toUpperCase()}`;
    return key;
  }

  function playwrightKeyCombo(event) {
    const mods = [];
    if (event.ctrlKey) mods.push('Control');
    if (event.shiftKey) mods.push('Shift');
    if (event.altKey) mods.push('Alt');
    if (event.metaKey) mods.push('Meta');
    mods.push(event.key);
    return mods.join('+');
  }

  function seleniumBy(selector) {
    // selenium-webdriver (JS) API: By.id / By.className / By.css / By.xpath. (The uppercase
    // By.ID / By.CSS_SELECTOR forms are Python/Java and are undefined in JS.)
    // By.id / By.className only for a bare, unescaped id or class: "#form button[...]" or an
    // escaped id ("#\31 st") is a CSS selector, not an id.
    if (/^#[A-Za-z_][\w-]*$/.test(selector)) return `By.id("${esc(selector.slice(1))}")`;
    if (/^\.[A-Za-z_-][\w-]*$/.test(selector)) return `By.className("${esc(selector.slice(1))}")`;
    if (selector.startsWith('//') || selector.startsWith('(//')) return `By.xpath("${esc(selector)}")`;
    // :has-text() is not CSS: use an XPath text match (case-sensitive, whitespace-normalised).
    const ht = parseHasText(selector);
    if (ht) return `By.xpath("${esc(`//${ht.tag}[contains(normalize-space(.), ${xpathLiteral(ht.text)})]`)}")`;
    return `By.css("${esc(selector)}")`;
  }

  /**
   * Normalizes a selectOption event's captured data into a uniform list of
   * { value, label } selections, regardless of which compiler version
   * recorded it (older recordings only have `value`; newer ones also carry
   * `selections` for multi-select support).
   */
  function selectOptionSelections(event) {
    if (Array.isArray(event.selections) && event.selections.length > 0) return event.selections;
    return [{ value: event.value, label: null }];
  }

  // Playwright's selectOption() accepts a value string, a { label } object,
  // or an array of either for <select multiple> — labels are preferred
  // since they survive across environments better than raw option values
  // (often DB IDs that differ between fixtures).
  function pwSelectOptionArgTS(event) {
    const selections = selectOptionSelections(event);
    const parts = selections.map(s => s.label ? `{ label: "${esc(s.label)}" }` : `"${esc(s.value)}"`);
    return (event.multiple || parts.length > 1) ? `[${parts.join(', ')}]` : parts[0];
  }

  function pwSelectOptionArgPY(event) {
    const selections = selectOptionSelections(event);
    const parts = selections.map(s => s.label ? `{"label": "${escPy(s.label)}"}` : `"${escPy(s.value)}"`);
    return (event.multiple || parts.length > 1) ? `[${parts.join(', ')}]` : parts[0];
  }

  // Cypress .select() matches an <option> by its value OR its visible text,
  // so the label (when captured) is passed directly as the readable choice.
  function cypressSelectOptionArg(event) {
    const selections = selectOptionSelections(event);
    const parts = selections.map(s => `"${esc(s.label || s.value)}"`);
    return (event.multiple || parts.length > 1) ? `[${parts.join(', ')}]` : parts[0];
  }

  function isShadowSelector(selector) {
    return selector.includes(' >>> ');
  }

  function isInFrame(event) {
    return Array.isArray(event.frameChain) && event.frameChain.length > 0;
  }

  // ─── Semantic Playwright locator conversion ──────────────────────────────────
  //
  // Parses a recorded selector string ONCE into a semantic description, which the
  // TypeScript and Python renderers turn into getBy* calls. Returns null when no
  // semantic form applies (the caller falls back to locator("css"), which is always
  // valid: the engine only records valid CSS, plus :has-text/[data-label]).
  //
  // Rules (verified in Chromium against the real selector engine, 25-selector corpus):
  //   - every pattern is anchored: "[data-testid=x] child" is NOT getByTestId(x)
  //     (that clicked the container); ancestor scoping is rendered as chaining;
  //   - CSS escapes from CSS.escape are decoded ("New\ customer" -> "New customer");
  //   - :has-text text is a plain substring, never a regular expression
  //     ("Save (draft)" used to match "Save draft"; "+" crashed);
  //   - an implicit role is used only when the tag alone decides it (<input>, <a>,
  //     <img>, <select>, <td>, <th>... depend on attributes or context);
  //   - :has-text becomes a role name only for roles named from their content.
  //
  //   [data-testid="x"]                     -> getByTestId("x")
  //   [data-cy|qa|test|automation|e2e="x"]  -> locator("[attr=\"x\"]")
  //   tag[role="r"][aria-label="n"]         -> getByRole("r", { name: "n", exact: true })
  //   tag[aria-label="n"], role from tag    -> getByRole("role", { name: "n", exact: true })
  //   tag[aria-label="n"], other tags       -> getByLabel("n", { exact: true })
  //   [aria-label="n"] / [data-label="n"]   -> getByLabel("n", { exact: true })
  //   tag[placeholder="x"]                  -> getByPlaceholder("x", { exact: true })
  //   tag:has-text("x"), named from content -> getByRole("role", { name: "x" })
  //   tag:has-text("x"), other tags         -> getByText("x")
  //   <#id | [data-testid]> <any of above>  -> <ancestor>.<inner>

  // Roles decided by the tag alone, when the element has an accessible name (aria-label).
  const ROLE_FOR_NAMED_TAG = {
    button: 'button', textarea: 'textbox', option: 'option',
    h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading',
    nav: 'navigation', main: 'main', aside: 'complementary', dialog: 'dialog',
    table: 'table', tr: 'row', ul: 'list', ol: 'list', li: 'listitem', article: 'article',
    form: 'form', section: 'region', meter: 'meter', progress: 'progressbar',
  };
  // Subset whose accessible name comes from their text (WAI-ARIA "name from content").
  const ROLE_NAMED_FROM_TEXT = new Set(['button', 'heading', 'option', 'row']);
  const TEST_ID_ATTRS = 'data-(?:cy|qa|test|automation|e2e)';

  function headingLevel(tag) {
    const m = /^h([1-6])$/.exec(tag);
    return m ? Number(m[1]) : null;
  }

  /** Single (unscoped) selector -> semantic description, or null. */
  function parseSemanticSimple(sel) {
    let m;
    if ((m = new RegExp(`^\\[data-testid="${QV}"\\]$`).exec(sel))) {
      return { kind: 'testid', value: cssUnescape(m[1]) };
    }
    if (new RegExp(`^\\[${TEST_ID_ATTRS}="${QV}"\\]$`).test(sel)) {
      return { kind: 'css', value: sel };
    }
    if ((m = new RegExp(`^\\[data-label="${QV}"\\]$`).exec(sel))) {
      return { kind: 'label', text: cssUnescape(m[1]) };
    }
    if ((m = new RegExp(`^${TAG}\\[role="${QV}"\\]\\[aria-label="${QV}"\\]$`).exec(sel))) {
      return { kind: 'role', role: cssUnescape(m[2]), name: cssUnescape(m[3]), exact: true };
    }
    if ((m = new RegExp(`^${TAG}\\[aria-label="${QV}"\\]$`).exec(sel))) {
      const role = ROLE_FOR_NAMED_TAG[m[1]];
      const name = cssUnescape(m[2]);
      if (role) return { kind: 'role', role, name, exact: true, level: headingLevel(m[1]) };
      return { kind: 'label', text: name };
    }
    if ((m = new RegExp(`^\\[aria-label="${QV}"\\]$`).exec(sel))) {
      return { kind: 'label', text: cssUnescape(m[1]) };
    }
    if ((m = new RegExp(`^${TAG}\\[placeholder="${QV}"\\]$`).exec(sel))) {
      return { kind: 'placeholder', text: cssUnescape(m[2]) };
    }
    const ht = parseHasText(sel);
    if (ht) {
      const role = ROLE_FOR_NAMED_TAG[ht.tag];
      if (role && ROLE_NAMED_FROM_TEXT.has(role)) {
        return { kind: 'role', role, name: ht.text, exact: false, level: headingLevel(ht.tag) };
      }
      return { kind: 'text', text: ht.text };
    }
    return null;
  }

  /**
   * Selector -> semantic description (possibly scoped by an ancestor), or null.
   * The engine scopes ambiguous candidates as "#ancestor candidate" or
   * "[data-testid=\"x\"] candidate".
   */
  function parseSemantic(sel) {
    if (!sel || sel.includes(' >>> ')) return null;
    const simple = parseSemanticSimple(sel);
    if (simple) return simple;
    const scoped = new RegExp(`^(#(?:[^\\s\\\\>]|\\\\.)+|\\[data-testid="${QV}"\\]) (.+)$`).exec(sel);
    if (scoped) {
      const inner = parseSemanticSimple(scoped[3]);
      if (!inner) return null;
      const scope = scoped[1].startsWith('#')
        ? { kind: 'css', value: scoped[1] }
        : { kind: 'testid', value: cssUnescape(scoped[2]) };
      return { ...inner, scope };
    }
    return null;
  }

  /** JSON.stringify gives a valid double-quoted JS (and Python) string literal. */
  const q = (s) => JSON.stringify(String(s));

  function renderTS(d) {
    let call;
    switch (d.kind) {
      case 'testid': call = `getByTestId(${q(d.value)})`; break;
      case 'css': call = `locator(${q(d.value)})`; break;
      case 'label': call = `getByLabel(${q(d.text)}, { exact: true })`; break;
      case 'placeholder': call = `getByPlaceholder(${q(d.text)}, { exact: true })`; break;
      case 'text': call = `getByText(${q(d.text)})`; break;
      case 'role': {
        const opts = [`name: ${q(d.name)}`];
        if (d.exact) opts.push('exact: true');
        if (d.level) opts.push(`level: ${d.level}`);
        call = `getByRole(${q(d.role)}, { ${opts.join(', ')} })`;
        break;
      }
      default: return null;
    }
    return d.scope ? `${renderTS(d.scope)}.${call}` : call;
  }

  function renderPY(d) {
    let call;
    switch (d.kind) {
      case 'testid': call = `get_by_test_id(${q(d.value)})`; break;
      case 'css': call = `locator(${q(d.value)})`; break;
      case 'label': call = `get_by_label(${q(d.text)}, exact=True)`; break;
      case 'placeholder': call = `get_by_placeholder(${q(d.text)}, exact=True)`; break;
      case 'text': call = `get_by_text(${q(d.text)})`; break;
      case 'role': {
        const opts = [`name=${q(d.name)}`];
        if (d.exact) opts.push('exact=True');
        if (d.level) opts.push(`level=${d.level}`);
        call = `get_by_role(${q(d.role)}, ${opts.join(', ')})`;
        break;
      }
      default: return null;
    }
    return d.scope ? `${renderPY(d.scope)}.${call}` : call;
  }

  /**
   * Convert a selector to a Playwright TypeScript getBy* locator expression.
   * Returns a string like `getByTestId("x")` (without leading `page.`) or null.
   * @param {string} sel
   * @returns {string|null}
   */
  function toPlaywrightLocatorTS(sel) {
    const d = parseSemantic(sel);
    return d ? renderTS(d) : null;
  }

  /**
   * Convert a selector to a Playwright Python get_by_* locator expression.
   * Returns a string like `get_by_test_id("x")` (without leading `page.`) or null.
   * @param {string} sel
   * @returns {string|null}
   */
  function toPlaywrightLocatorPY(sel) {
    const d = parseSemantic(sel);
    return d ? renderPY(d) : null;
  }

  /**
   * Build a Playwright TS locator expression for a given selector and page variable.
   * Falls back to page.locator("css") when no semantic conversion applies.
   * @param {string} sel
   * @param {string} pageVar  e.g. 'page' or 'frame'
   * @returns {string}  e.g. 'page.getByRole("button", { name: "Submit" })'
   */
  function pwLocatorTS(sel, pageVar) {
    const semantic = toPlaywrightLocatorTS(sel);
    return semantic ? `${pageVar}.${semantic}` : `${pageVar}.locator(${q(sel)})`;
  }

  function pwLocatorPY(sel, pageVar) {
    const semantic = toPlaywrightLocatorPY(sel);
    return semantic ? `${pageVar}.${semantic}` : `${pageVar}.locator(${q(sel)})`;
  }

  // ─── Assertion code generators ──────────────────────────────────────────────

  function assertionToPlaywrightTS(assertion, pageVar = 'page') {
    switch (assertion.type) {
      case 'urlChanged':
        return `await expect(${pageVar}).toHaveURL("${esc(assertion.expectedUrl)}");`;
      case 'elementVisible':
        return `await expect(${pwLocatorTS(assertion.selector, pageVar)}).toBeVisible();`;
      case 'elementHidden':
        return `await expect(${pwLocatorTS(assertion.selector, pageVar)}).toBeHidden();`;
      case 'modalVisible':
        return `await expect(${pageVar}.getByRole("dialog")).toBeVisible();`;
      case 'accessibilityWarning':
        return `// TODO: Accessibility warning — ${assertion.message}`;
      default:
        return `// Unknown assertion type: ${assertion.type}`;
    }
  }

  function assertionToPlaywrightPython(assertion, pageVar = 'page') {
    switch (assertion.type) {
      case 'urlChanged':
        return `expect(${pageVar}).to_have_url("${escPy(assertion.expectedUrl)}")`;
      case 'elementVisible':
        return `expect(${pwLocatorPY(assertion.selector, pageVar)}).to_be_visible()`;
      case 'elementHidden':
        return `expect(${pwLocatorPY(assertion.selector, pageVar)}).to_be_hidden()`;
      case 'modalVisible':
        return `expect(${pageVar}.get_by_role("dialog")).to_be_visible()`;
      case 'accessibilityWarning':
        return `# TODO: Accessibility warning — ${assertion.message}`;
      default:
        return `# Unknown assertion type: ${assertion.type}`;
    }
  }

  function assertionToCypress(assertion) {
    switch (assertion.type) {
      case 'urlChanged':
        return `cy.url().should('include', "${esc(assertion.expectedUrl)}");`;
      case 'elementVisible':
        return `cy.get("${esc(assertion.selector)}").should('be.visible');`;
      case 'elementHidden':
        return `cy.get("${esc(assertion.selector)}").should('not.be.visible');`;
      case 'modalVisible':
        return `cy.get('[role="dialog"]').should('be.visible');`;
      case 'accessibilityWarning':
        return `// TODO: Accessibility warning — ${assertion.message}`;
      default:
        return `// Unknown assertion type: ${assertion.type}`;
    }
  }

  function assertionToSelenium(assertion) {
    switch (assertion.type) {
      case 'urlChanged':
        return `driver.wait(until.urlContains("${esc(assertion.expectedUrl)}"), 5000);`;
      case 'elementVisible':
        return `driver.wait(until.elementIsVisible(driver.findElement(${seleniumBy(assertion.selector)})), 5000);`;
      case 'elementHidden':
        return `driver.wait(until.elementIsNotVisible(driver.findElement(${seleniumBy(assertion.selector)})), 5000);`;
      case 'modalVisible':
        return `driver.wait(until.elementIsVisible(driver.findElement(By.css('[role="dialog"]'))), 5000);`;
      case 'accessibilityWarning':
        return `// TODO: Accessibility warning — ${assertion.message}`;
      default:
        return `// Unknown assertion type: ${assertion.type}`;
    }
  }

  // ─── Playwright TypeScript compiler ─────────────────────────────────────────

  function compilePlaywrightTS(events, assertions, options) {
    const lines = [];
    const acceptedAssertions = assertions.filter(a => a.accepted === true);
    let currentTabId = null;
    let currentPageVar = 'page';
    let pageVarCounter = 1;
    const pageVars = {};

    lines.push(`import { test, expect } from '@playwright/test';`);
    lines.push('');
    lines.push(`test('recorded session', async ({ page, context }) => {`);

    for (const event of events) {
      const sel = event.selector || '';
      const inFrame = isInFrame(event);
      const inShadow = isShadowSelector(sel);

      if (event.tabId && event.tabId !== currentTabId) {
        if (pageVars[event.tabId]) {
          currentPageVar = pageVars[event.tabId];
        } else {
          currentPageVar = 'page';
          pageVars[event.tabId] = currentPageVar;
        }
        currentTabId = event.tabId;
      }

      const pv = currentPageVar;

      let frameVar = pv;
      let framePrefix = '';
      if (inFrame) {
        const chainParts = event.frameChain.map(fs => `.frameLocator("${esc(fs)}")`).join('');
        frameVar = `${pv}${chainParts}`;
        // Inline the frame locator: a `const frame = ...` per event re-declared the same
        // identifier and broke every test with two or more events inside a frame.
      }

      const locatorTarget = inFrame ? frameVar : pv;

      switch (event.type) {
        case 'navigate':
          lines.push(`  await ${pv}.goto("${esc(event.url)}");`);
          break;

        case 'click':
          if (event.opensNewContext) {
            lines.push(`  const [newPage${pageVarCounter}] = await Promise.all([`);
            lines.push(`    context.waitForEvent('page'),`);
            lines.push(`    ${pwLocatorTS(sel, locatorTarget)}.click(),`);
            lines.push(`  ]);`);
            lines.push(`  const page${pageVarCounter} = newPage${pageVarCounter};`);
            const newTabId = event.newTabId || `tab_${pageVarCounter}`;
            pageVars[newTabId] = `page${pageVarCounter}`;
            pageVarCounter++;
          } else if (inShadow) {
            lines.push(`  await ${locatorTarget}.locator("${esc(sel)}").click(); // Shadow DOM`);
          } else if (inFrame) {
            lines.push(`  ${framePrefix}await ${pwLocatorTS(sel, frameVar)}.click();`);
          } else {
            lines.push(`  await ${pwLocatorTS(sel, pv)}.click();`);
          }
          break;

        case 'fill':
          if (inFrame) {
            lines.push(`  ${framePrefix}await ${pwLocatorTS(sel, frameVar)}.fill("${esc(event.value)}");`);
          } else {
            lines.push(`  await ${pwLocatorTS(sel, pv)}.fill("${esc(event.value)}");`);
          }
          break;

        case 'keypress': {
          const combo = playwrightKeyCombo(event);
          if (event.selector) {
            lines.push(`  await ${pwLocatorTS(event.selector, pv)}.press("${combo}");`);
          } else {
            lines.push(`  await ${pv}.keyboard.press("${combo}");`);
          }
          break;
        }

        case 'hover':
          if (inFrame) {
            lines.push(`  ${framePrefix}await ${pwLocatorTS(sel, frameVar)}.hover();`);
          } else {
            lines.push(`  await ${pwLocatorTS(sel, pv)}.hover();`);
          }
          break;

        case 'dblclick':
          if (inFrame) {
            lines.push(`  ${framePrefix}await ${pwLocatorTS(sel, frameVar)}.dblclick();`);
          } else {
            lines.push(`  await ${pwLocatorTS(sel, pv)}.dblclick();`);
          }
          break;

        case 'rightclick':
          if (inFrame) {
            lines.push(`  ${framePrefix}await ${pwLocatorTS(sel, frameVar)}.click({ button: 'right' });`);
          } else {
            lines.push(`  await ${pwLocatorTS(sel, pv)}.click({ button: 'right' });`);
          }
          break;

        case 'check':
          if (inFrame) {
            lines.push(`  ${framePrefix}await ${pwLocatorTS(sel, frameVar)}.check();`);
          } else {
            lines.push(`  await ${pwLocatorTS(sel, pv)}.check();`);
          }
          break;

        case 'uncheck':
          if (inFrame) {
            lines.push(`  ${framePrefix}await ${pwLocatorTS(sel, frameVar)}.uncheck();`);
          } else {
            lines.push(`  await ${pwLocatorTS(sel, pv)}.uncheck();`);
          }
          break;

        case 'scroll':
          if (event.scrollableSelector) {
            lines.push(`  await ${pv}.locator("${esc(event.scrollableSelector)}").evaluate(el => el.scrollBy(${event.deltaX || 0}, ${event.deltaY || 0}));`);
          } else {
            lines.push(`  await ${pv}.evaluate(() => window.scrollBy(${event.deltaX || 0}, ${event.deltaY || 0}));`);
          }
          break;

        case 'selectOption': {
          const optArg = pwSelectOptionArgTS(event);
          if (inFrame) {
            lines.push(`  ${framePrefix}await ${pwLocatorTS(sel, frameVar)}.selectOption(${optArg});`);
          } else {
            lines.push(`  await ${pwLocatorTS(sel, pv)}.selectOption(${optArg});`);
          }
          break;
        }

        case 'dragAndDrop':
          lines.push(`  await ${pv}.dragAndDrop("${esc(event.sourceSelector)}", "${esc(event.targetSelector)}");`);
          break;

        case 'fileUpload':
          lines.push(`  // TODO: Replace 'path/to/file' with the actual file path`);
          lines.push(`  await ${pwLocatorTS(sel, pv)}.setInputFiles('path/to/file');`);
          break;

        case 'closeContext':
          lines.push(`  // Tab closed — switching back to primary page`);
          currentPageVar = 'page';
          currentTabId = null;
          break;

        default:
          lines.push(`  // Unknown event type: ${event.type}`);
      }

      const eventAssertions = acceptedAssertions.filter(a => a.afterEventId === event.id);
      for (const assertion of eventAssertions) {
        lines.push(`  ${assertionToPlaywrightTS(assertion, pv)}`);
      }
    }

    lines.push(`});`);
    return lines.join('\n');
  }

  // ─── Playwright Python compiler ──────────────────────────────────────────────

  function compilePlaywrightPython(events, assertions, options) {
    const lines = [];
    const acceptedAssertions = assertions.filter(a => a.accepted === true);
    let currentTabId = null;
    let currentPageVar = 'page';
    let pageVarCounter = 1;
    const pageVars = {};

    lines.push(`from playwright.sync_api import Page, expect`);
    lines.push('');
    lines.push(`def test_recorded_session(page: Page) -> None:`);

    for (const event of events) {
      const sel = event.selector || '';
      const inFrame = isInFrame(event);

      if (event.tabId && event.tabId !== currentTabId) {
        if (pageVars[event.tabId]) {
          currentPageVar = pageVars[event.tabId];
        } else {
          currentPageVar = 'page';
          pageVars[event.tabId] = currentPageVar;
        }
        currentTabId = event.tabId;
      }

      const pv = currentPageVar;
      let frameRef = pv;
      if (inFrame) {
        const chain = event.frameChain.map(fs => `.frame_locator("${escPy(fs)}")`).join('');
        frameRef = `${pv}${chain}`;
      }

      switch (event.type) {
        case 'navigate':
          lines.push(`    ${pv}.goto("${escPy(event.url)}")`);
          break;

        case 'click':
          if (event.opensNewContext) {
            lines.push(`    with page.context.expect_page() as new_page_info:`);
            lines.push(`        ${pwLocatorPY(sel, frameRef)}.click()`);
            lines.push(`    page${pageVarCounter} = new_page_info.value`);
            const newTabId = event.newTabId || `tab_${pageVarCounter}`;
            pageVars[newTabId] = `page${pageVarCounter}`;
            pageVarCounter++;
          } else {
            lines.push(`    ${pwLocatorPY(sel, frameRef)}.click()`);
          }
          break;

        case 'fill':
          lines.push(`    ${pwLocatorPY(sel, frameRef)}.fill("${escPy(event.value)}")`);
          break;

        case 'keypress': {
          const combo = playwrightKeyCombo(event);
          if (event.selector) {
            lines.push(`    ${pwLocatorPY(event.selector, pv)}.press("${combo}")`);
          } else {
            lines.push(`    ${pv}.keyboard.press("${combo}")`);
          }
          break;
        }

        case 'hover':
          lines.push(`    ${pwLocatorPY(sel, frameRef)}.hover()`);
          break;

        case 'dblclick':
          lines.push(`    ${pwLocatorPY(sel, frameRef)}.dblclick()`);
          break;

        case 'rightclick':
          lines.push(`    ${pwLocatorPY(sel, frameRef)}.click(button="right")`);
          break;

        case 'check':
          lines.push(`    ${pwLocatorPY(sel, frameRef)}.check()`);
          break;

        case 'uncheck':
          lines.push(`    ${pwLocatorPY(sel, frameRef)}.uncheck()`);
          break;

        case 'scroll':
          if (event.scrollableSelector) {
            lines.push(`    ${pv}.locator("${escPy(event.scrollableSelector)}").evaluate("el => el.scrollBy(${event.deltaX || 0}, ${event.deltaY || 0})")`);
          } else {
            lines.push(`    ${pv}.evaluate("() => window.scrollBy(${event.deltaX || 0}, ${event.deltaY || 0})")`);
          }
          break;

        case 'selectOption':
          lines.push(`    ${pwLocatorPY(sel, frameRef)}.select_option(${pwSelectOptionArgPY(event)})`);
          break;

        case 'dragAndDrop':
          lines.push(`    ${pv}.drag_and_drop("${escPy(event.sourceSelector)}", "${escPy(event.targetSelector)}")`);
          break;

        case 'fileUpload':
          lines.push(`    # TODO: Replace 'path/to/file' with the actual file path`);
          lines.push(`    ${pwLocatorPY(sel, pv)}.set_input_files('path/to/file')`);
          break;

        case 'closeContext':
          lines.push(`    # Tab closed — switching back to primary page`);
          currentPageVar = 'page';
          currentTabId = null;
          break;

        default:
          lines.push(`    # Unknown event type: ${event.type}`);
      }

      const eventAssertions = acceptedAssertions.filter(a => a.afterEventId === event.id);
      for (const assertion of eventAssertions) {
        lines.push(`    ${assertionToPlaywrightPython(assertion, pv)}`);
      }
    }

    return lines.join('\n');
  }

  // ─── Cypress compiler ────────────────────────────────────────────────────────

  function compileCypress(events, assertions, options) {
    const lines = [];
    const acceptedAssertions = assertions.filter(a => a.accepted === true);

    lines.push(`describe('Recorded Session', () => {`);
    lines.push(`  it('should complete the recorded flow', () => {`);

    for (const event of events) {
      const sel = event.selector || '';
      const inFrame = isInFrame(event);
      const inShadow = isShadowSelector(event.selector || '');

      const wrapInFrame = (innerCode) => {
        if (!inFrame) return innerCode;
        const outerSel = event.frameChain[0];
        return `cy.get("${esc(outerSel)}").its('0.contentDocument.body').then(cy.wrap).within(() => {\n      ${innerCode}\n    });`;
      };

      switch (event.type) {
        case 'navigate':
          lines.push(`    cy.visit("${esc(event.url)}");`);
          break;

        case 'click':
          if (event.opensNewContext) {
            lines.push(`    // WARNING: Multi-tab not fully supported in Cypress.`);
            lines.push(`    // Stub: intercept new window or use cy.stub(window, 'open')`);
            lines.push(`    ${cyGet(sel)}.click();`);
          } else if (inShadow) {
            const parts = (event.selector || '').split(' >>> ');
            let chain = `cy.get("${esc(parts[0])}")`;
            for (let i = 1; i < parts.length; i++) {
              chain += `.shadow().find("${esc(parts[i])}")`;
            }
            lines.push(`    ${chain}.click(); // Shadow DOM`);
          } else if (inFrame) {
            lines.push(`    ${wrapInFrame(`${cyGet(sel)}.click();`)}`);
          } else {
            lines.push(`    ${cyGet(sel)}.click();`);
          }
          break;

        case 'fill':
          if (inFrame) {
            lines.push(`    ${wrapInFrame(`${cyGet(sel)}.clear().type("${esc(event.value)}");`)}`);
          } else {
            lines.push(`    ${cyGet(sel)}.clear().type("${esc(event.value)}");`);
          }
          break;

        case 'keypress': {
          const key = formatKey(event.key, 'cypress');
          const mods = [];
          if (event.ctrlKey) mods.push('ctrl');
          if (event.shiftKey) mods.push('shift');
          if (event.altKey) mods.push('alt');
          if (event.metaKey) mods.push('meta');
          const modStr = mods.length > 0 ? `{ ${mods.map(m => `${m}: true`).join(', ')} }` : '';
          if (event.selector) {
            lines.push(`    cy.get("${esc(event.selector)}").type("${key}"${modStr ? `, ${modStr}` : ''});`);
          } else {
            lines.push(`    cy.get('body').type("${key}"${modStr ? `, ${modStr}` : ''});`);
          }
          break;
        }

        case 'hover':
          lines.push(`    ${cyGet(sel)}.trigger('mouseover');`);
          break;

        case 'dblclick':
          lines.push(`    ${cyGet(sel)}.dblclick();`);
          break;

        case 'rightclick':
          lines.push(`    ${cyGet(sel)}.rightclick();`);
          break;

        case 'check':
          if (event.nativeInput === false) {
            lines.push(`    // Custom checkbox/switch widget — Cypress has no built-in check() for non-native inputs`);
            lines.push(`    ${cyGet(sel)}.click();`);
          } else {
            lines.push(`    ${cyGet(sel)}.check();`);
          }
          break;

        case 'uncheck':
          if (event.nativeInput === false) {
            lines.push(`    // Custom checkbox/switch widget — Cypress has no built-in uncheck() for non-native inputs`);
            lines.push(`    ${cyGet(sel)}.click();`);
          } else {
            lines.push(`    ${cyGet(sel)}.uncheck();`);
          }
          break;

        case 'scroll':
          if (event.scrollableSelector) {
            lines.push(`    cy.get("${esc(event.scrollableSelector)}").scrollTo(${event.deltaX || 0}, ${event.deltaY || 0});`);
          } else {
            lines.push(`    cy.scrollTo(${event.deltaX || 0}, ${event.deltaY || 0});`);
          }
          break;

        case 'selectOption':
          lines.push(`    ${cyGet(sel)}.select(${cypressSelectOptionArg(event)});`);
          break;

        case 'dragAndDrop':
          lines.push(`    // cy-drag requires @4tw/cypress-drag-drop plugin`);
          lines.push(`    cy.get("${esc(event.sourceSelector)}").drag("${esc(event.targetSelector)}");`);
          break;

        case 'fileUpload':
          lines.push(`    // TODO: Replace 'path/to/file' with the actual fixture path`);
          lines.push(`    ${cyGet(sel)}.selectFile('cypress/fixtures/file');`);
          break;

        case 'closeContext':
          lines.push(`    // Tab closed — Cypress does not support multi-tab; continuing in original context`);
          break;

        default:
          lines.push(`    // Unknown event type: ${event.type}`);
      }

      const eventAssertions = acceptedAssertions.filter(a => a.afterEventId === event.id);
      for (const assertion of eventAssertions) {
        lines.push(`    ${assertionToCypress(assertion)}`);
      }
    }

    lines.push(`  });`);
    lines.push(`});`);
    return lines.join('\n');
  }

  // ─── Selenium compiler ───────────────────────────────────────────────────────

  function compileSelenium(events, assertions, options) {
    const lines = [];
    const acceptedAssertions = assertions.filter(a => a.accepted === true);
    let insideFrame = false;

    lines.push(`const { Builder, By, Key, until, Select } = require('selenium-webdriver');`);
    lines.push('');
    lines.push(`(async function recordedSession() {`);
    lines.push(`  const driver = await new Builder().forBrowser('firefox').build();`);
    lines.push(`  try {`);

    for (const event of events) {
      const sel = event.selector || '';
      const inFrame = isInFrame(event);
      const inShadow = isShadowSelector(sel);

      if (inFrame && !insideFrame) {
        const frameSel = event.frameChain[0];
        lines.push(`    await driver.switchTo().frame(driver.findElement(${seleniumBy(frameSel)}));`);
        insideFrame = true;
      } else if (!inFrame && insideFrame) {
        lines.push(`    await driver.switchTo().defaultContent();`);
        insideFrame = false;
      }

      // For Selenium, [data-label="..."] candidates are not directly usable —
      // fall back to CSS selector or id/name if available
      const seleniumSel = sel.startsWith('[data-label=') ? (event.fallbackSelector || sel) : sel;

      switch (event.type) {
        case 'navigate':
          lines.push(`    await driver.get("${esc(event.url)}");`);
          break;

        case 'click':
          if (event.opensNewContext) {
            lines.push(`    {`);
            lines.push(`    const handlesBefore = await driver.getAllWindowHandles();`);
            lines.push(`    await driver.findElement(${seleniumBy(seleniumSel)}).click();`);
            lines.push(`    await driver.wait(async () => (await driver.getAllWindowHandles()).length > handlesBefore.length, 5000);`);
            lines.push(`    const handlesAfter = await driver.getAllWindowHandles();`);
            lines.push(`    const newHandle = handlesAfter.find(h => !handlesBefore.includes(h));`);
            lines.push(`    await driver.switchTo().window(newHandle);`);
            lines.push(`    }`);
          } else if (inShadow) {
            const parts = sel.split(' >>> ');
            lines.push(`    // Shadow DOM — using executeScript`);
            lines.push(`    await driver.executeScript(\`arguments[0].shadowRoot.querySelector('${escPy(parts[parts.length - 1])}').click()\`, await driver.findElement(${seleniumBy(parts[0])}));`);
          } else {
            lines.push(`    await driver.findElement(${seleniumBy(seleniumSel)}).click();`);
          }
          break;

        case 'fill':
          lines.push(`    await driver.findElement(${seleniumBy(seleniumSel)}).clear();`);
          lines.push(`    await driver.findElement(${seleniumBy(seleniumSel)}).sendKeys("${esc(event.value)}");`);
          break;

        case 'keypress': {
          const key = formatKey(event.key, 'selenium');
          if (event.selector) {
            lines.push(`    await driver.findElement(${seleniumBy(seleniumSel)}).sendKeys(${key});`);
          } else {
            lines.push(`    await driver.actions().sendKeys(${key}).perform();`);
          }
          break;
        }

        case 'hover':
          lines.push(`    await driver.actions().moveToElement(driver.findElement(${seleniumBy(seleniumSel)})).perform();`);
          break;

        case 'dblclick':
          lines.push(`    await driver.actions().doubleClick(await driver.findElement(${seleniumBy(seleniumSel)})).perform();`);
          break;

        case 'rightclick':
          lines.push(`    await driver.actions().contextClick(await driver.findElement(${seleniumBy(seleniumSel)})).perform();`);
          break;

        case 'check':
          lines.push(`    { const el = await driver.findElement(${seleniumBy(seleniumSel)}); if (!(await el.isSelected())) await el.click(); }`);
          break;

        case 'uncheck':
          lines.push(`    { const el = await driver.findElement(${seleniumBy(seleniumSel)}); if (await el.isSelected()) await el.click(); }`);
          break;

        case 'scroll':
          if (event.scrollableSelector) {
            lines.push(`    await driver.executeScript("arguments[0].scrollBy(${event.deltaX || 0}, ${event.deltaY || 0})", await driver.findElement(${seleniumBy(event.scrollableSelector)}));`);
          } else {
            lines.push(`    await driver.executeScript("window.scrollBy(${event.deltaX || 0}, ${event.deltaY || 0})");`);
          }
          break;

        case 'selectOption': {
          const selections = selectOptionSelections(event);
          lines.push(`    {`);
          lines.push(`    const selectEl = await driver.findElement(${seleniumBy(seleniumSel)});`);
          lines.push(`    const select = new Select(selectEl);`);
          if (event.multiple) lines.push(`    await select.deselectAll();`);
          for (const s of selections) {
            if (s.label) {
              lines.push(`    await select.selectByVisibleText("${esc(s.label)}");`);
            } else {
              lines.push(`    await select.selectByValue("${esc(s.value)}");`);
            }
          }
          lines.push(`    }`);
          break;
        }

        case 'dragAndDrop':
          lines.push(`    await driver.actions().dragAndDrop(`);
          lines.push(`      driver.findElement(${seleniumBy(event.sourceSelector)}),`);
          lines.push(`      driver.findElement(${seleniumBy(event.targetSelector)})`);
          lines.push(`    ).perform();`);
          break;

        case 'fileUpload':
          lines.push(`    // TODO: Replace 'path/to/file' with the actual file path`);
          lines.push(`    await driver.findElement(${seleniumBy(seleniumSel)}).sendKeys('path/to/file');`);
          break;

        case 'closeContext':
          lines.push(`    // Tab closed — switching to first window handle`);
          lines.push(`    const allHandles = await driver.getAllWindowHandles();`);
          lines.push(`    await driver.switchTo().window(allHandles[0]);`);
          insideFrame = false;
          break;

        default:
          lines.push(`    // Unknown event type: ${event.type}`);
      }

      const eventAssertions = acceptedAssertions.filter(a => a.afterEventId === event.id);
      for (const assertion of eventAssertions) {
        lines.push(`    ${assertionToSelenium(assertion)}`);
      }
    }

    if (insideFrame) {
      lines.push(`    await driver.switchTo().defaultContent();`);
    }

    lines.push(`  } finally {`);
    lines.push(`    await driver.quit();`);
    lines.push(`  }`);
    lines.push(`})();`);
    return lines.join('\n');
  }

  // ─── Page Object Model generator ────────────────────────────────────────────

  function groupByPage(events) {
    const map = new Map();
    for (const event of events) {
      let key = 'UnknownPage';
      if (event.url) {
        try {
          const u = new URL(event.url);
          key = u.hostname.replace(/[^a-zA-Z0-9]/g, '_');
        } catch { /* ignore */ }
      }
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(event);
    }
    return map;
  }

  function generatePageObjectsPlaywrightTS(state) {
    const events = (state.events || []).filter(e => !e.disabled);
    const suggestedAssertions = (state.suggestedAssertions || []).filter(a => !a.disabled);
    const pages = groupByPage(events);
    const files = new Map();

    for (const [pageName, pageEvents] of pages) {
      const className = `${pageName.charAt(0).toUpperCase()}${pageName.slice(1)}Page`;
      const lines = [];
      lines.push(`import { Page, Locator } from '@playwright/test';`);
      lines.push('');
      lines.push(`export class ${className} {`);
      lines.push(`  readonly page: Page;`);

      const selectors = new Set();
      for (const ev of pageEvents) {
        if (ev.selector) selectors.add(ev.selector);
      }

      const propNames = {};
      for (const sel of selectors) {
        const propName = selectorToPropName(sel);
        propNames[sel] = propName;
        lines.push(`  readonly ${propName}: Locator;`);
      }

      lines.push('');
      lines.push(`  constructor(page: Page) {`);
      lines.push(`    this.page = page;`);
      for (const sel of selectors) {
        // Use semantic locator in POM constructor when available
        const semantic = toPlaywrightLocatorTS(sel);
        const locatorExpr = semantic ? `page.${semantic}` : `page.locator("${esc(sel)}")`;
        lines.push(`    this.${propNames[sel]} = ${locatorExpr};`);
      }
      lines.push(`  }`);
      lines.push('');

      const methodsSeen = new Set();
      for (const ev of pageEvents) {
        const methodName = eventToMethodName(ev);
        if (methodsSeen.has(methodName)) continue;
        methodsSeen.add(methodName);

        switch (ev.type) {
          case 'navigate':
            lines.push(`  async navigate() {`);
            lines.push(`    await this.page.goto("${esc(ev.url)}");`);
            lines.push(`  }`);
            break;
          case 'click':
            if (ev.selector) {
              lines.push(`  async ${methodName}() {`);
              lines.push(`    await this.${propNames[ev.selector] || `page.locator("${esc(ev.selector)}")`}.click();`);
              lines.push(`  }`);
            }
            break;
          case 'fill':
            if (ev.selector) {
              lines.push(`  async ${methodName}(value: string) {`);
              lines.push(`    await this.${propNames[ev.selector] || `page.locator("${esc(ev.selector)}")`}.fill(value);`);
              lines.push(`  }`);
            }
            break;
          default:
            break;
        }
        lines.push('');
      }

      lines.push(`}`);
      files.set(`${pageName.toLowerCase()}.page.ts`, lines.join('\n'));
    }

    return files;
  }

  function selectorToPropName(sel) {
    const raw = sel
      .replace(/[^a-zA-Z0-9\s]/g, ' ')
      .trim()
      .split(/\s+/)
      .map((w, i) => i === 0 ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
      .join('');
    return raw || 'element';
  }

  function eventToMethodName(ev) {
    const base = ev.type || 'action';
    const sel = ev.selector ? selectorToPropName(ev.selector) : '';
    const combined = `${base}${sel.charAt(0).toUpperCase()}${sel.slice(1)}`;
    return combined.replace(/[^a-zA-Z0-9]/g, '').replace(/^[0-9]/, '_$&') || `${base}Action`;
  }

  // ─── Public API ─────────────────────────────────────────────────────────────

  return {
    compile(framework, state, options = {}) {
      const events = (state.events || [])
        .filter(e => !e.disabled)
        .slice()
        .sort((a, b) => a.timestamp - b.timestamp)
        .map(normalizeLegacyEvent);
      const assertions = (state.suggestedAssertions || [])
        .filter(a => !a.disabled)
        .map(a => (a.selector ? { ...a, selector: normalizeLegacyPositional(a.selector) } : a));

      switch (framework) {
        case 'playwright-ts':
          return compilePlaywrightTS(events, assertions, options);
        case 'playwright-python':
          return compilePlaywrightPython(events, assertions, options);
        case 'cypress':
          return compileCypress(events, assertions, options);
        case 'selenium':
          return compileSelenium(events, assertions, options);
        default:
          return `// Unknown framework: ${framework}`;
      }
    },

    generatePageObjects(framework, state) {
      switch (framework) {
        case 'playwright-ts':
          return generatePageObjectsPlaywrightTS(state);
        default:
          const m = new Map();
          m.set('page-objects.txt', `// POM generation for ${framework} not yet implemented`);
          return m;
      }
    }
  };
})();
