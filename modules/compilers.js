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
    return String(str || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n');
  }

  function toCypressLocator(sel) {
    return sel.replace(/:has-text\("([^"]+)"\)/g, '');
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
    if (selector.startsWith('#')) return `By.ID("${esc(selector.slice(1))}")`;
    if (selector.startsWith('.')) return `By.CLASS_NAME("${esc(selector.slice(1))}")`;
    if (selector.startsWith('//') || selector.startsWith('(//')) return `By.XPATH("${esc(selector)}")`;
    return `By.CSS_SELECTOR("${esc(selector)}")`;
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
  // Converts a CSS selector string into the most appropriate Playwright getBy*
  // API call. Returns null when no semantic conversion is applicable (caller
  // falls back to page.locator("css")).
  //
  // Recognised patterns (highest priority first):
  //   [data-testid="x"]                              → getByTestId("x")
  //   [data-cy|qa|test|automation|e2e="x"]           → locator('[attr="x"]')
  //   tag[role="r"][aria-label="n"]                  → getByRole("r", { name: "n" })
  //   tag[aria-label="n"] (implicit role tag)        → getByRole("role", { name: "n" })
  //   [aria-label="x"]                               → getByLabel("x")
  //   [data-label="x"]  (associated <label> text)    → getByLabel("x")
  //   tag[placeholder="x"]                           → getByPlaceholder("x")
  //   tag:has-text("x") + known role tag             → getByRole("role", { name: /x/i })
  //   tag:has-text("x") (no role)                    → getByText("x", { exact: false })

  // Tags that map to an implicit ARIA role (used in compiler without DOM access)
  const TAG_ROLE = {
    button: 'button', summary: 'button',
    a: 'link',
    input: 'textbox', textarea: 'textbox',
    select: 'combobox',
    h1: 'heading', h2: 'heading', h3: 'heading',
    h4: 'heading', h5: 'heading', h6: 'heading',
    nav: 'navigation', main: 'main', aside: 'complementary',
    dialog: 'dialog', img: 'img',
    li: 'listitem', ul: 'list', ol: 'list',
  };

  /**
   * Convert a selector to a Playwright TypeScript getBy* locator expression.
   * Returns a string like `getByTestId("x")` (without leading `page.`) or null.
   * @param {string} sel
   * @returns {string|null}
   */
  function toPlaywrightLocatorTS(sel) {
    if (!sel) return null;

    // [data-testid="x"] → getByTestId("x")
    const testidM = sel.match(/\[data-testid="([^"]+)"\]/);
    if (testidM) return `getByTestId("${esc(testidM[1])}")`;

    // Other 100-score data-* attrs → keep as locator (no dedicated getBy* API)
    const dataAttrM = sel.match(/\[(data-(?:cy|qa|test|automation|e2e|id))="([^"]+)"\]/);
    if (dataAttrM) return `locator('[${dataAttrM[1]}="${esc(dataAttrM[2])}"]')`;

    // [data-label="x"] (associated <label>) → getByLabel("x")
    const dataLabelM = sel.match(/^\[data-label="([^"]+)"\]$/);
    if (dataLabelM) return `getByLabel("${esc(dataLabelM[1])}")`;

    // tag[role="r"][aria-label="n"] → getByRole("r", { name: "n" })
    const roleAriaM = sel.match(/^(\w+)\[role="([^"]+)"\]\[aria-label="([^"]+)"\]$/);
    if (roleAriaM) return `getByRole("${esc(roleAriaM[2])}", { name: "${esc(roleAriaM[3])}" })`;

    // tag[aria-label="n"] where tag has implicit role → getByRole("role", { name: "n" })
    const tagAriaM = sel.match(/^(\w+)\[aria-label="([^"]+)"\]$/);
    if (tagAriaM) {
      const role = TAG_ROLE[tagAriaM[1]];
      if (role) return `getByRole("${esc(role)}", { name: "${esc(tagAriaM[2])}" })`;
    }

    // [aria-label="x"] (no tag) → getByLabel("x")
    const ariaLabelM = sel.match(/^\[aria-label="([^"]+)"\]$/);
    if (ariaLabelM) return `getByLabel("${esc(ariaLabelM[1])}")`;

    // tag[placeholder="x"] → getByPlaceholder("x")
    const placeholderM = sel.match(/^\w+\[placeholder="([^"]+)"\]$/);
    if (placeholderM) return `getByPlaceholder("${esc(placeholderM[1])}")`;

    // tag:has-text("x") with implicit role → getByRole("role", { name: /x/i })
    const tagTextM = sel.match(/^(\w+):has-text\("([^"]+)"\)$/);
    if (tagTextM) {
      const role = TAG_ROLE[tagTextM[1]];
      if (role) return `getByRole("${esc(role)}", { name: /${tagTextM[2].replace(/\//g, '\\/')}/i })`;
      return `getByText("${esc(tagTextM[2])}", { exact: false })`;
    }

    return null;
  }

  /**
   * Convert a selector to a Playwright Python get_by_* locator expression.
   * Returns a string like `get_by_test_id("x")` (without leading `page.`) or null.
   * @param {string} sel
   * @returns {string|null}
   */
  function toPlaywrightLocatorPY(sel) {
    if (!sel) return null;

    const testidM = sel.match(/\[data-testid="([^"]+)"\]/);
    if (testidM) return `get_by_test_id("${escPy(testidM[1])}")`;

    const dataAttrM = sel.match(/\[(data-(?:cy|qa|test|automation|e2e|id))="([^"]+)"\]/);
    if (dataAttrM) return `locator('[${dataAttrM[1]}="${escPy(dataAttrM[2])}"]')`;

    const dataLabelM = sel.match(/^\[data-label="([^"]+)"\]$/);
    if (dataLabelM) return `get_by_label("${escPy(dataLabelM[1])}")`;

    const roleAriaM = sel.match(/^(\w+)\[role="([^"]+)"\]\[aria-label="([^"]+)"\]$/);
    if (roleAriaM) return `get_by_role("${escPy(roleAriaM[2])}", name="${escPy(roleAriaM[3])}")`;

    const tagAriaM = sel.match(/^(\w+)\[aria-label="([^"]+)"\]$/);
    if (tagAriaM) {
      const role = TAG_ROLE[tagAriaM[1]];
      if (role) return `get_by_role("${escPy(role)}", name="${escPy(tagAriaM[2])}")`;
    }

    const ariaLabelM = sel.match(/^\[aria-label="([^"]+)"\]$/);
    if (ariaLabelM) return `get_by_label("${escPy(ariaLabelM[1])}")`;

    const placeholderM = sel.match(/^\w+\[placeholder="([^"]+)"\]$/);
    if (placeholderM) return `get_by_placeholder("${escPy(placeholderM[1])}")`;

    const tagTextM = sel.match(/^(\w+):has-text\("([^"]+)"\)$/);
    if (tagTextM) {
      const role = TAG_ROLE[tagTextM[1]];
      if (role) return `get_by_role("${escPy(role)}", name=re.compile(r"${tagTextM[2]}", re.IGNORECASE))`;
      return `get_by_text("${escPy(tagTextM[2])}", exact=False)`;
    }

    return null;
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
    return semantic ? `${pageVar}.${semantic}` : `${pageVar}.locator("${esc(sel)}")`;
  }

  function pwLocatorPY(sel, pageVar) {
    const semantic = toPlaywrightLocatorPY(sel);
    return semantic ? `${pageVar}.${semantic}` : `${pageVar}.locator("${escPy(sel)}")`;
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
        return `driver.wait(until.elementIsVisible(driver.findElement(By.CSS_SELECTOR('[role="dialog"]'))), 5000);`;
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
        framePrefix = `const frame = ${frameVar};\n  `;
      }

      const locatorTarget = inFrame ? 'frame' : pv;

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
            lines.push(`  ${framePrefix}await ${pwLocatorTS(sel, 'frame')}.click();`);
          } else {
            lines.push(`  await ${pwLocatorTS(sel, pv)}.click();`);
          }
          break;

        case 'fill':
          if (inFrame) {
            lines.push(`  ${framePrefix}await ${pwLocatorTS(sel, 'frame')}.fill("${esc(event.value)}");`);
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
            lines.push(`  ${framePrefix}await ${pwLocatorTS(sel, 'frame')}.hover();`);
          } else {
            lines.push(`  await ${pwLocatorTS(sel, pv)}.hover();`);
          }
          break;

        case 'dblclick':
          if (inFrame) {
            lines.push(`  ${framePrefix}await ${pwLocatorTS(sel, 'frame')}.dblclick();`);
          } else {
            lines.push(`  await ${pwLocatorTS(sel, pv)}.dblclick();`);
          }
          break;

        case 'rightclick':
          if (inFrame) {
            lines.push(`  ${framePrefix}await ${pwLocatorTS(sel, 'frame')}.click({ button: 'right' });`);
          } else {
            lines.push(`  await ${pwLocatorTS(sel, pv)}.click({ button: 'right' });`);
          }
          break;

        case 'check':
          if (inFrame) {
            lines.push(`  ${framePrefix}await ${pwLocatorTS(sel, 'frame')}.check();`);
          } else {
            lines.push(`  await ${pwLocatorTS(sel, pv)}.check();`);
          }
          break;

        case 'uncheck':
          if (inFrame) {
            lines.push(`  ${framePrefix}await ${pwLocatorTS(sel, 'frame')}.uncheck();`);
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
            lines.push(`  ${framePrefix}await ${pwLocatorTS(sel, 'frame')}.selectOption(${optArg});`);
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

    // re is only needed when getByRole with re.compile is used
    const needsRe = events.some(e => {
      const sel = e.selector || '';
      return sel.includes(':has-text(');
    });

    if (needsRe) lines.push(`import re`);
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
      const sel = toCypressLocator(event.selector || '');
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
            lines.push(`    cy.get("${esc(sel)}").click();`);
          } else if (inShadow) {
            const parts = (event.selector || '').split(' >>> ');
            let chain = `cy.get("${esc(parts[0])}")`;
            for (let i = 1; i < parts.length; i++) {
              chain += `.shadow().find("${esc(parts[i])}")`;
            }
            lines.push(`    ${chain}.click(); // Shadow DOM`);
          } else if (inFrame) {
            lines.push(`    ${wrapInFrame(`cy.get("${esc(sel)}").click();`)}`);
          } else {
            lines.push(`    cy.get("${esc(sel)}").click();`);
          }
          break;

        case 'fill':
          if (inFrame) {
            lines.push(`    ${wrapInFrame(`cy.get("${esc(sel)}").clear().type("${esc(event.value)}");`)}`);
          } else {
            lines.push(`    cy.get("${esc(sel)}").clear().type("${esc(event.value)}");`);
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
          lines.push(`    cy.get("${esc(sel)}").trigger('mouseover');`);
          break;

        case 'dblclick':
          lines.push(`    cy.get("${esc(sel)}").dblclick();`);
          break;

        case 'rightclick':
          lines.push(`    cy.get("${esc(sel)}").rightclick();`);
          break;

        case 'check':
          if (event.nativeInput === false) {
            lines.push(`    // Custom checkbox/switch widget — Cypress has no built-in check() for non-native inputs`);
            lines.push(`    cy.get("${esc(sel)}").click();`);
          } else {
            lines.push(`    cy.get("${esc(sel)}").check();`);
          }
          break;

        case 'uncheck':
          if (event.nativeInput === false) {
            lines.push(`    // Custom checkbox/switch widget — Cypress has no built-in uncheck() for non-native inputs`);
            lines.push(`    cy.get("${esc(sel)}").click();`);
          } else {
            lines.push(`    cy.get("${esc(sel)}").uncheck();`);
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
          lines.push(`    cy.get("${esc(sel)}").select(${cypressSelectOptionArg(event)});`);
          break;

        case 'dragAndDrop':
          lines.push(`    // cy-drag requires @4tw/cypress-drag-drop plugin`);
          lines.push(`    cy.get("${esc(event.sourceSelector)}").drag("${esc(event.targetSelector)}");`);
          break;

        case 'fileUpload':
          lines.push(`    // TODO: Replace 'path/to/file' with the actual fixture path`);
          lines.push(`    cy.get("${esc(sel)}").selectFile('cypress/fixtures/file');`);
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
            lines.push(`    const handlesBefore = await driver.getAllWindowHandles();`);
            lines.push(`    await driver.findElement(${seleniumBy(seleniumSel)}).click();`);
            lines.push(`    await driver.wait(async () => (await driver.getAllWindowHandles()).length > handlesBefore.length, 5000);`);
            lines.push(`    const handlesAfter = await driver.getAllWindowHandles();`);
            lines.push(`    const newHandle = handlesAfter.find(h => !handlesBefore.includes(h));`);
            lines.push(`    await driver.switchTo().window(newHandle);`);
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
        .sort((a, b) => a.timestamp - b.timestamp);
      const assertions = (state.suggestedAssertions || []).filter(a => !a.disabled);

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
