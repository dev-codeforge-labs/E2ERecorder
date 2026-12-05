/**
 * popup.js — UI logic for E2E Recorder v2 popup.
 * Depends on: modules/compilers.js (loaded via script tag in popup.html).
 * Communicates with background.js via browser.runtime.sendMessage.
 */

// Chrome/Firefox compatibility shim
if (typeof browser === 'undefined') { var browser = chrome; } // eslint-disable-line no-undef

(() => {
  'use strict';

  // ─── DOM refs ──────────────────────────────────────────────────────────────
  const mainTabs      = document.querySelectorAll('.main-tab');
  const panelRecorder = document.getElementById('panel-recorder');
  const panelLogs     = document.getElementById('panel-logs');
  const logCountBadge = document.getElementById('log-count-badge');
  const logList       = document.getElementById('log-list');
  const logEmpty      = document.getElementById('log-empty');
  const logLevelFilter  = document.getElementById('log-level-filter');
  const logSourceFilter = document.getElementById('log-source-filter');
  const btnCopyLogs   = document.getElementById('btn-copy-logs');
  const btnClearLogs  = document.getElementById('btn-clear-logs');

  const statusDot     = document.getElementById('status-dot');
  const tabBadge      = document.getElementById('tab-badge');
  const btnThemeToggle = document.getElementById('btn-theme-toggle');
  const btnRecord     = document.getElementById('btn-record');
  const btnStop       = document.getElementById('btn-stop');
  const btnAssertion  = document.getElementById('btn-assertion');
  const btnTest       = document.getElementById('btn-test');
  const btnClear      = document.getElementById('btn-clear');
  const editorToolbar = document.getElementById('editor-toolbar');
  const btnExpandAll  = document.getElementById('btn-expand-all');
  const btnCollapseAll = document.getElementById('btn-collapse-all');
  const statusText    = document.getElementById('status-text');
  const eventCountEl  = document.getElementById('event-count');
  const eventList     = document.getElementById('event-list');
  const emptyState    = document.getElementById('empty-state');
  const exportSection = document.getElementById('export-section');
  const codeOutput    = document.getElementById('code-output');
  const btnCopy       = document.getElementById('btn-copy');
  const btnDownload   = document.getElementById('btn-download');
  const btnExportBundle = document.getElementById('btn-export-bundle');
  const variablesList = document.getElementById('variables-list');
  const authRole = document.getElementById('auth-role');
  const authStrategy = document.getElementById('auth-strategy');
  const authOnMissing = document.getElementById('auth-onmissing');
  const lifecycleCreates = document.getElementById('lifecycle-creates');
  const lifecycleCleanup = document.getElementById('lifecycle-cleanup');
  const lifecycleDeletable = document.getElementById('lifecycle-deletable');
  const setupSummary = document.getElementById('test-setup-summary');
  const testTitleInput = document.getElementById('test-title');
  const testIntentInput = document.getElementById('test-intent');
  const bundleStatus  = document.getElementById('bundle-status');
  const copyConfirm   = document.getElementById('copy-confirm');
  const togglePom     = document.getElementById('toggle-pom');
  const toggleA11y    = document.getElementById('toggle-a11y');
  const fwTabs        = document.querySelectorAll('.fw-tab');

  // ─── Local state ───────────────────────────────────────────────────────────
  let recorderState   = null;
  let activeFramework = 'playwright-ts';
  let dragSrcIndex    = null;
  let allLogs         = [];        // Full log array (unfiltered)
  let activePanel     = 'panel-recorder';
  let newErrorCount   = 0;         // Unseen errors for badge
  let suppressNextStateRender = false; // Set before local-only mutations to avoid full re-render
  let replayResults   = new Map(); // eventId → { status, error } — persists across renders

  // ─── Theme (light/dark) ────────────────────────────────────────────────────

  const THEME_STORAGE_KEY = 'e2eRecorderTheme';

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    if (btnThemeToggle) btnThemeToggle.textContent = theme === 'light' ? '☀' : '🌙';
  }

  async function initTheme() {
    let theme = 'dark';
    try {
      const result = await browser.storage.local.get(THEME_STORAGE_KEY);
      if (result[THEME_STORAGE_KEY] === 'light' || result[THEME_STORAGE_KEY] === 'dark') {
        theme = result[THEME_STORAGE_KEY];
      }
    } catch {
      /* ignore — default to dark */
    }
    applyTheme(theme);

    if (btnThemeToggle) {
      btnThemeToggle.addEventListener('click', async () => {
        const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
        applyTheme(next);
        try {
          await browser.storage.local.set({ [THEME_STORAGE_KEY]: next });
        } catch {
          /* ignore — theme just won't persist */
        }
      });
    }
  }

  // ─── Initialisation ────────────────────────────────────────────────────────

  async function init() {
    await initTheme();

    const resp = await sendMsg({ type: 'GET_STATE' });
    if (resp && resp.state) {
      recorderState = resp.state;
      render();
    }

    // Seed logs from persisted state
    if (resp && resp.state && resp.state.logs) {
      allLogs = resp.state.logs;
      renderLogs();
    }

    // Listen for live updates from background
    browser.runtime.onMessage.addListener((message) => {
      if (message.type === 'STATE_UPDATED' && message.state) {
        recorderState = message.state;
        if (suppressNextStateRender) {
          suppressNextStateRender = false;
        } else {
          render();
        }
      }
      if (message.type === 'REPLAY_STARTED') {
        clearReplayStatus();
        btnTest.disabled = true;
        btnTest.textContent = '⟳ Running…';
      }
      if (message.type === 'REPLAY_STEP_RESULT') {
        setReplayStatus(message.eventId, message.status, message.error);
      }
      if (message.type === 'REPLAY_FINISHED') {
        btnTest.disabled = false;
        btnTest.textContent = '▶ Test';
      }
      if (message.type === 'LOGS_UPDATED') {
        allLogs = message.logs || [];
        renderLogs();
        // Show badge with error count when logs panel is not active
        if (activePanel !== 'panel-logs') {
          const errors = allLogs.filter(l => l.level === 'error').length;
          if (errors > 0) {
            logCountBadge.textContent = errors;
            logCountBadge.style.display = '';
          }
        }
      }
    });

    bindControls();
    bindLogControls();
  }

  // ─── Message helper ────────────────────────────────────────────────────────

  function sendMsg(message) {
    return browser.runtime.sendMessage(message).catch(err => {
      console.error('[E2ERecorder popup] sendMsg error:', err);
      return null;
    });
  }

  // ─── Render ────────────────────────────────────────────────────────────────

  let renderAfterBlur = false;

  function render() {
    if (!recorderState) return;
    // Not while the user is typing in a checkpoint's settings (kind, label): rebuilding the card
    // would drop what is being typed. Render once the field loses focus instead.
    const typing = document.activeElement;
    if (typing && typing.closest && typing.closest('.checkpoint-settings')) {
      if (!renderAfterBlur) {
        renderAfterBlur = true;
        typing.addEventListener('blur', () => { renderAfterBlur = false; render(); }, { once: true });
      }
      return;
    }
    const { isRecording, isAssertionMode, events, suggestedAssertions, tabs } = recorderState;

    // Status dot
    statusDot.className = 'status-dot';
    if (isRecording) statusDot.classList.add('recording');
    else if (isAssertionMode) statusDot.classList.add('assertion-mode');

    // Tab badge
    const tabCount = Object.keys(tabs || {}).length;
    tabBadge.textContent = `${tabCount} tab${tabCount !== 1 ? 's' : ''}`;

    // Record / Stop buttons
    btnRecord.style.display = isRecording ? 'none' : '';
    btnStop.style.display   = isRecording ? '' : 'none';

    // Assertion mode button highlight
    btnAssertion.classList.toggle('active', isAssertionMode);

    // Status text
    if (isRecording && isAssertionMode) {
      statusText.textContent = 'Assertion mode — click: check it; Shift+click: check that it goes away';
    } else if (isRecording) {
      statusText.textContent = `Recording… (${events.length} event${events.length !== 1 ? 's' : ''})`;
    } else {
      statusText.textContent = events.length > 0
        ? `Stopped — ${events.length} event${events.length !== 1 ? 's' : ''} captured`
        : 'Idle — open a page and click Record';
    }

    // Event count badge
    eventCountEl.textContent = `${events.length} event${events.length !== 1 ? 's' : ''}`;

    // Event list
    renderEventList(events, suggestedAssertions || []);
    reapplyReplayStatus();

    // Editor toolbar (expand/collapse all) — visible only when there are candidate rows
    const hasCandidates = (events || []).some(e => e.selectorCandidates && e.selectorCandidates.length > 0);
    editorToolbar.style.display = hasCandidates ? '' : 'none';

    // Export section
    const meta = recorderState.testMeta || {};
    const auth = recorderState.authenticatedAs || {};
    const life = recorderState.lifecycleSettings || {};
    if (document.activeElement !== authRole) authRole.value = auth.role || '';
    // A control the user is on keeps what they chose: the broadcast being rendered may predate
    // their change (found by repeating the extension check).
    const setIfIdle = (el, value) => { if (document.activeElement !== el) el.value = value; };
    setIfIdle(authStrategy, auth.strategy || 'storageState');
    setIfIdle(authOnMissing, auth.onMissing || 'fail');
    setIfIdle(lifecycleCreates, (life.creates || []).join(', '));
    setIfIdle(lifecycleCleanup, life.cleanup || '');
    setIfIdle(lifecycleDeletable, life.deletable === undefined ? '' : String(life.deletable));
    if (document.activeElement !== testTitleInput) testTitleInput.value = meta.title || '';
    if (document.activeElement !== testIntentInput) testIntentInput.value = meta.intent || '';
    if (!isRecording && events.length > 0) {
      exportSection.style.display = '';
      refreshVariables();
      refreshTestSetup();
      recompileCode();
    } else {
      exportSection.style.display = isRecording ? 'none' : '';
    }
  }

  // ─── Variables (E2EForge bundle, plan task 2.3.3) ──────────────────────────
  // The list is what the bundle would declare; every decision is stored by recorded value in
  // state.variableOverrides, so it survives re-recording of nothing and re-export of everything.

  const GENERATOR_TYPES = ['uniqueText', 'email', 'phone', 'nif', 'nie', 'cif', 'iban', 'postalCode', 'number', 'date', 'uuid'];
  const KIND_LABELS = {
    generated: 'Generated: a new value each run',
    literal: 'Reference data: kept as recorded',
    ignore: 'Not a variable',
    captured: 'Captured from the server',
    ignored: 'Not a variable'
  };
  let variablesTimer = null;
  let setupTimer = null;

  // What the requests show the test creates, and the preconditions that will be declared.
  function refreshTestSetup() {
    clearTimeout(setupTimer);
    setupTimer = setTimeout(async () => {
      const res = await sendMsg({ type: 'PREVIEW_TEST' });
      if (!res || !res.ok) return;
      const detected = res.test.detected;
      lifecycleCreates.placeholder = detected ? 'detected: ' + detected.creates.join(', ') : 'nothing detected from the requests';
      const pre = res.test.preconditions.map((p) => p.description + (p.onMissing ? ' (' + p.onMissing + ' if missing)' : ''));
      const life = res.test.lifecycle;
      setupSummary.textContent = '';
      for (const line of [
        life ? 'Creates ' + life.creates.join(', ') + '; cleanup: ' + life.cleanup + (life.deletable === false ? '; not deletable' : '') : 'Creates no records.',
        pre.length ? 'Preconditions: ' + pre.join('; ') : 'No preconditions.'
      ]) {
        const div = document.createElement('span');
        div.className = 'setup-summary-line';
        div.textContent = line;
        setupSummary.appendChild(div);
      }
    }, 50);
  }

  function setVariableOverride(key, override) {
    return sendMsg({ type: 'SET_VARIABLE_OVERRIDE', key, override });
  }

  function currentOverride(key) {
    const all = (recorderState && recorderState.variableOverrides) || {};
    return all[key] || {};
  }

  function refreshVariables() {
    // Not while the user is typing in the list: STATE_UPDATED would rebuild it under their cursor.
    if (variablesList.contains(document.activeElement)) return;
    clearTimeout(variablesTimer);
    variablesTimer = setTimeout(async () => {
      const res = await sendMsg({ type: 'PREVIEW_VARIABLES' });
      if (!res || !res.ok) return;
      renderVariables(res.rows || []);
    }, 50);
  }

  function renderVariables(rows) {
    variablesList.textContent = '';
    if (rows.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'variables-empty';
      empty.textContent = 'No variables yet. A typed value used again later becomes one automatically; mark any other from a step\'s ⚙ panel.';
      variablesList.appendChild(empty);
      return;
    }
    for (const row of rows) variablesList.appendChild(buildVariableRow(row));
  }

  function buildVariableRow(row) {
    const el = document.createElement('div');
    el.className = `variable-row variable-${row.kind}`;
    el.dataset.key = row.key;

    const name = document.createElement('input');
    name.type = 'text';
    name.className = 'variable-name';
    name.value = row.name;
    name.disabled = row.kind === 'ignored';
    name.title = 'Variable name (letters, digits, underscore)';
    name.addEventListener('change', async () => {
      const value = name.value.trim();
      if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value)) { name.value = row.name; return; }
      await setVariableOverride(row.key, { name: value });
      refreshVariables();
    });

    const detail = document.createElement('span');
    detail.className = 'variable-value';
    detail.textContent = row.kind === 'secret' ? '(secret)' : (row.value || '');
    detail.title = row.kind === 'secret' ? 'Never stored: read from the environment' : (row.value || '');

    const kind = document.createElement('select');
    kind.className = 'variable-kind';
    const options = row.kind === 'secret' ? ['secret'] : row.kind === 'captured' ? ['captured', 'ignore'] : ['generated', 'literal', 'ignore'];
    for (const k of options) {
      const o = document.createElement('option');
      o.value = k;
      o.textContent = k === 'secret' ? 'Secret: read from the environment' : (KIND_LABELS[k] || k);
      kind.appendChild(o);
    }
    kind.value = row.kind === 'ignored' ? 'ignore' : row.kind;
    kind.disabled = row.kind === 'secret';
    kind.addEventListener('change', async () => {
      await setVariableOverride(row.key, { kind: kind.value === 'captured' ? null : kind.value });
      refreshVariables();
    });

    el.appendChild(name);
    el.appendChild(detail);
    el.appendChild(kind);

    if (row.kind === 'generated') {
      const gen = document.createElement('select');
      gen.className = 'variable-generator';
      gen.title = 'How a fresh value is produced';
      for (const g of GENERATOR_TYPES) {
        const o = document.createElement('option');
        o.value = g;
        o.textContent = g;
        gen.appendChild(o);
      }
      gen.value = row.generator || 'uniqueText';
      gen.addEventListener('change', async () => {
        await setVariableOverride(row.key, { kind: 'generated', generator: gen.value });
        refreshVariables();
      });
      el.appendChild(gen);
    }
    if (row.kind === 'literal') {
      const pre = document.createElement('select');
      pre.className = 'variable-precondition';
      pre.title = 'What the runner does when this option is no longer in the list';
      for (const [v, text] of [['skip', 'If missing: skip the test'], ['fail', 'If missing: fail'], ['off', 'No check']]) {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = text;
        pre.appendChild(o);
      }
      pre.value = row.precondition || 'skip';
      pre.addEventListener('change', async () => {
        await setVariableOverride(row.key, { precondition: pre.value });
        refreshVariables();
        refreshTestSetup();
      });
      el.appendChild(pre);
    }
    if (row.kind === 'secret') {
      const env = document.createElement('input');
      env.type = 'text';
      env.className = 'variable-env';
      env.value = row.env || '';
      env.title = 'Environment variable that holds the value';
      env.addEventListener('change', async () => {
        const value = env.value.trim();
        if (!/^[A-Z][A-Z0-9_]*$/.test(value)) { env.value = row.env || ''; return; }
        await setVariableOverride(row.key, { env: value });
        refreshVariables();
      });
      el.appendChild(env);
    }
    return el;
  }

  // ─── Event list rendering ──────────────────────────────────────────────────

  function renderEventList(events, assertions) {
    // Clear existing rows
    const existing = eventList.querySelectorAll('.event-row, .assertion-card, .param-hint, .insert-zone, .insert-form');
    for (const el of existing) el.remove();

    if (events.length === 0) {
      emptyState.style.display = '';
      return;
    }
    emptyState.style.display = 'none';

    // Leading insert zone (before first event)
    eventList.appendChild(buildInsertZone(-1));

    events.forEach((event, index) => {
      // ── Event row ──────────────────────────────────────────────────────────
      const row = buildEventRow(event, index);
      eventList.appendChild(row);

      // Parameterization hint for fill events with email/phone
      if (event.type === 'fill' && event.value) {
        const hint = buildParamHint(event);
        if (hint) eventList.appendChild(hint);
      }

      // ── Assertion cards tied to this event ─────────────────────────────────
      const eventAssertions = assertions.filter(a => a.afterEventId === event.id);
      for (const assertion of eventAssertions) {
        eventList.appendChild(buildAssertionCard(assertion));
      }

      // ── Insert zone after each row ─────────────────────────────────────────
      eventList.appendChild(buildInsertZone(index));
    });

    // Unlinked assertions (afterEventId === null — from assertion mode clicks)
    const unlinked = assertions.filter(a => a.afterEventId === null);
    for (const assertion of unlinked) {
      eventList.appendChild(buildAssertionCard(assertion));
    }
  }

  /**
   * Build a draggable event row element.
   */
  function buildEventRow(event, index) {
    const row = document.createElement('div');
    row.className = event.disabled ? 'event-row event-row--disabled' : 'event-row';
    row.dataset.eventId = event.id;
    row.dataset.index = index;
    row.draggable = true;

    // ── Drag handle ──
    const handle = document.createElement('span');
    handle.className = 'drag-handle';
    handle.textContent = '≡';
    handle.title = 'Drag to reorder';

    // ── Type badge ──
    const typeBadge = document.createElement('span');
    typeBadge.className = `event-type ${eventTypeClass(event.type)}`;
    typeBadge.textContent = eventTypeLabel(event.type);

    // ── Health dot ──
    const healthDot = document.createElement('span');
    healthDot.className = 'health-dot';
    if (event.disabled) {
      healthDot.classList.add('neutral');
    } else if (event.selector) {
      const { score } = SelectorEngine_getScoreSafe(event.selector);
      healthDot.classList.add(score >= 70 ? 'green' : score >= 40 ? 'amber' : 'red');
      healthDot.title = `Score: ${score}`;
    }

    // ── Selector span (click to edit) ──
    const selectorEl = document.createElement('span');
    selectorEl.className = 'event-selector';
    selectorEl.textContent = event.selector || event.url || event.key || (event.type === 'wait' ? `${event.duration || 0} ms` : '');
    selectorEl.title = event.selector || '';
    selectorEl.addEventListener('click', () => startInlineEdit(event, selectorEl, healthDot, row));

    // ── Value ──
    const valueEl = document.createElement('span');
    valueEl.className = 'event-value';
    if (event.type === 'fill') valueEl.textContent = event.value || '';
    if (event.type === 'keypress') valueEl.textContent = event.key || '';
    if (event.type === 'selectOption') valueEl.textContent = event.value || '';
    valueEl.title = valueEl.textContent;

    // ── Candidates toggle button ──
    const candidates = event.selectorCandidates || [];
    const candBtn = document.createElement('button');
    candBtn.className = 'btn-candidates';
    candBtn.title = candidates.length > 0
      ? `${candidates.length} selector candidate(s), intent text — click to inspect and edit`
      : 'Edit the intent text of this step';
    candBtn.textContent = candidates.length > 0 ? `⚙ ${candidates.length}` : '⚙';
    candBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const existing = row.nextElementSibling;
      if (existing && existing.classList.contains('candidates-panel')) {
        existing.remove();
        candBtn.classList.remove('active');
      } else {
        const panel = buildCandidatesPanel(event);
        row.parentNode.insertBefore(panel, row.nextSibling);
        candBtn.classList.add('active');
      }
    });

    // ── Disable / restore buttons (soft-delete: kept in state, skipped in
    //    replay and excluded from generated code) — mutually exclusive ──
    const disableBtn = document.createElement('button');
    disableBtn.className = 'btn-disable';
    disableBtn.innerHTML = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.6"/><line x1="3.5" y1="12.5" x2="12.5" y2="3.5" stroke="currentColor" stroke-width="1.6"/></svg>';
    disableBtn.title = 'Disable this action (ignored in replay and exported code)';
    disableBtn.style.display = event.disabled ? 'none' : '';
    disableBtn.addEventListener('click', () => {
      sendMsg({ type: 'TOGGLE_EVENT_DISABLED', eventId: event.id });
    });

    const restoreBtn = document.createElement('button');
    restoreBtn.className = 'btn-restore';
    restoreBtn.textContent = '↻';
    restoreBtn.title = 'Restore this action';
    restoreBtn.style.display = event.disabled ? '' : 'none';
    restoreBtn.addEventListener('click', () => {
      sendMsg({ type: 'TOGGLE_EVENT_DISABLED', eventId: event.id });
    });

    // ── Delete button ──
    const delBtn = document.createElement('button');
    delBtn.className = 'btn-delete';
    delBtn.textContent = '🗑';
    delBtn.title = 'Delete this event';
    delBtn.addEventListener('click', () => {
      sendMsg({ type: 'DELETE_EVENT', eventId: event.id });
    });

    row.appendChild(handle);
    row.appendChild(typeBadge);
    row.appendChild(healthDot);
    row.appendChild(selectorEl);
    row.appendChild(valueEl);
    row.appendChild(candBtn);
    row.appendChild(disableBtn);
    row.appendChild(restoreBtn);
    row.appendChild(delBtn);

    // ── Drag and drop for reordering ──
    row.addEventListener('dragstart', (e) => {
      dragSrcIndex = index;
      row.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(index));
    });

    row.addEventListener('dragend', () => {
      row.classList.remove('dragging');
      document.querySelectorAll('.event-row').forEach(r => r.classList.remove('drag-over'));
    });

    row.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      row.classList.add('drag-over');
    });

    row.addEventListener('dragleave', () => {
      row.classList.remove('drag-over');
    });

    row.addEventListener('drop', (e) => {
      e.preventDefault();
      row.classList.remove('drag-over');
      const targetIndex = index;
      if (dragSrcIndex === null || dragSrcIndex === targetIndex) return;

      const events = recorderState.events.slice();
      const [moved] = events.splice(dragSrcIndex, 1);
      events.splice(targetIndex, 0, moved);
      sendMsg({ type: 'REORDER_EVENTS', events });
      dragSrcIndex = null;
    });

    return row;
  }

  /**
   * Start inline selector editing on a row.
   */
  function startInlineEdit(event, selectorEl, healthDot, row) {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'selector-input';
    input.value = event.selector || '';

    selectorEl.replaceWith(input);
    input.focus();
    input.select();

    // Real-time validation feedback
    let validationTimer = null;
    input.addEventListener('input', () => {
      if (validationTimer) clearTimeout(validationTimer);
      validationTimer = setTimeout(async () => {
        const sel = input.value.trim();
        if (!sel) return;
        // Ask background to relay selector validation to the active content script
        const tabs = await browser.tabs.query({ active: true, currentWindow: true });
        if (tabs.length === 0) return;
        const resp = await sendMsg({
          type: 'VALIDATE_SELECTOR',
          tabId: tabs[0].id,
          selector: sel
        });
        if (resp && resp.ok && resp.result) {
          const { valid, unique, score } = resp.result;
          input.className = 'selector-input';
          if (!valid) {
            input.classList.add('invalid');
            healthDot.className = 'health-dot red';
          } else if (!unique) {
            input.classList.add('warn');
            healthDot.className = 'health-dot amber';
          } else {
            input.classList.add('valid');
            healthDot.className = `health-dot ${score >= 70 ? 'green' : score >= 40 ? 'amber' : 'red'}`;
          }
        }
      }, 300);
    });

    const commit = () => {
      const newSelector = input.value.trim();
      if (newSelector && newSelector !== event.selector) {
        sendMsg({ type: 'UPDATE_EVENT_SELECTOR', eventId: event.id, selector: newSelector });
      }
      // Restore span
      const span = document.createElement('span');
      span.className = 'event-selector';
      span.textContent = newSelector || event.selector || '';
      span.title = span.textContent;
      span.addEventListener('click', () => startInlineEdit(event, span, healthDot, row));
      input.replaceWith(span);
    };

    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
      if (e.key === 'Escape') { input.value = event.selector || ''; input.blur(); }
    });
  }

  /**
   * Build a parameterization hint row for email/phone values.
   */
  function buildParamHint(event) {
    const val = event.value || '';
    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val);
    const isPhone = /^\+?[\d\s\-().]{7,}$/.test(val) && /\d{5,}/.test(val);
    if (!isEmail && !isPhone) return null;

    const hint = document.createElement('div');
    hint.className = 'param-hint';
    hint.textContent = isEmail ? '📧 Detected email address.' : '📱 Detected phone number.';

    const extractBtn = document.createElement('button');
    extractBtn.className = 'btn-extract';
    extractBtn.textContent = 'Make it a variable';
    extractBtn.title = 'A new value (of the same kind) is generated on each run of the exported test';
    extractBtn.addEventListener('click', async () => {
      await setVariableOverride(val.trim(), { kind: 'generated' });
      hint.textContent = '✓ Marked as a variable (see the Variables list after stopping)';
      extractBtn.remove();
    });

    hint.appendChild(extractBtn);
    return hint;
  }

  /**
   * Build an assertion card element.
   */
  const CHECKPOINT_KINDS = {
    elementVisible: ['visible', 'hidden', 'text', 'value', 'ariaSnapshot', 'count'],
    elementHidden: ['hidden', 'visible', 'text', 'value', 'ariaSnapshot', 'count'],
    modalVisible: ['visible', 'text', 'ariaSnapshot'],
    urlChanged: ['url']
  };
  const CHECKPOINT_LABELS = {
    visible: 'Is visible',
    hidden: 'Is not visible',
    gone: 'Goes away',
    text: 'Text',
    value: 'Field value',
    ariaSnapshot: 'Structure (ARIA)',
    count: 'Number of items',
    url: 'Page address'
  };

  const SCOPE_LABELS = {
    createdData: 'Shows only data this test creates',
    static: 'Fixed content',
    mixed: 'Also shows records that existed before',
    preexisting: 'Shows records that existed before'
  };
  const WARNING_LABELS = {
    containsPreexistingData: 'may differ between runs',
    volatileContent: 'has dates or counters',
    largeRegion: 'large region',
    noSemanticLocator: 'fragile locator'
  };

  function buildAssertionCard(assertion) {
    const card = document.createElement('div');
    card.className = `assertion-card ${assertionStatusClass(assertion.accepted)}${assertion.disabled ? ' assertion-card--disabled' : ''}`;
    card.dataset.assertionId = assertion.id;

    // "Assert gone" (E2EForge): marked while the element was there; a `hidden` checkpoint after
    // the step it went away after (the recorder links it once the element is gone).
    const gone = assertion.watch === 'gone';
    const typeBadge = document.createElement('span');
    typeBadge.className = 'assertion-type';
    typeBadge.textContent = gone ? 'gone' : formatAssertionType(assertion.type);

    const details = document.createElement('span');
    details.className = 'assertion-details';
    details.textContent = assertionDetails(assertion);
    details.title = details.textContent;

    const actions = document.createElement('div');
    actions.className = 'assertion-actions';

    if (assertion.accepted === null) {
      const acceptBtn = document.createElement('button');
      acceptBtn.className = 'btn-accept';
      acceptBtn.textContent = '✓';
      acceptBtn.title = 'Accept — include in exported code';
      acceptBtn.addEventListener('click', () => {
        sendMsg({ type: 'ACCEPT_ASSERTION', assertionId: assertion.id });
      });

      const rejectBtn = document.createElement('button');
      rejectBtn.className = 'btn-reject';
      rejectBtn.textContent = '✕';
      rejectBtn.title = 'Discard this assertion';
      rejectBtn.addEventListener('click', () => {
        sendMsg({ type: 'DISCARD_ASSERTION', assertionId: assertion.id });
      });

      actions.appendChild(acceptBtn);
      actions.appendChild(rejectBtn);
    }

    card.appendChild(typeBadge);
    card.appendChild(details);

    // E2EForge checkpoint (plan task 2.4.2): what to compare, and where. Only for assertions the
    // bundle can express; a discarded one needs no settings.
    const kinds = gone ? ['hidden'] : CHECKPOINT_KINDS[assertion.type];
    if (gone && assertion.accepted !== false) {
      const status = document.createElement('div');
      status.className = 'gone-status';
      if (typeof assertion.goneAt !== 'number') {
        status.textContent = 'Waiting for it to go away (do the steps that remove it)';
        status.classList.add('gone-waiting');
      } else {
        status.textContent = 'Went away after the step above';
      }
      if (assertion.shownAtMark === 0) {
        status.textContent += ' — its locator finds nothing even now: this check could never fail';
        status.classList.add('scope-warn');
      }
      card.appendChild(status);
    }
    if (kinds && assertion.accepted !== false) {
      const cp = document.createElement('div');
      cp.className = 'checkpoint-settings';
      const kindSelect = document.createElement('select');
      kindSelect.className = 'checkpoint-kind';
      kindSelect.title = 'What the exported test checks in this region (the expected value is captured later by E2EForge)';
      for (const k of kinds) {
        const o = document.createElement('option');
        o.value = k;
        o.textContent = (gone ? CHECKPOINT_LABELS.gone : CHECKPOINT_LABELS[k]) || k;
        kindSelect.appendChild(o);
      }
      kindSelect.value = (assertion.checkpoint && kinds.includes(assertion.checkpoint.kind)) ? assertion.checkpoint.kind : kinds[0];
      kindSelect.addEventListener('change', () => {
        suppressNextStateRender = true; // keep the label being typed next
        sendMsg({ type: 'UPDATE_ASSERTION', assertionId: assertion.id, kind: kindSelect.value });
      });
      const label = document.createElement('input');
      label.type = 'text';
      label.className = 'checkpoint-label';
      label.maxLength = 120;
      label.placeholder = 'Name in the report (optional)';
      label.value = (assertion.checkpoint && assertion.checkpoint.label) || '';
      label.addEventListener('change', () => {
        suppressNextStateRender = true;
        sendMsg({ type: 'UPDATE_ASSERTION', assertionId: assertion.id, label: label.value });
      });
      cp.appendChild(kindSelect);
      cp.appendChild(label);
      if (assertion.selector && !gone) {
        const widen = document.createElement('button');
        widen.className = 'btn-widen';
        widen.textContent = '▲ Parent';
        widen.title = 'Use the parent element as the region (needs the page open)';
        widen.addEventListener('click', async () => {
          widen.disabled = true;
          const res = await sendMsg({ type: 'WIDEN_ASSERTION_REGION', assertionId: assertion.id });
          widen.disabled = false;
          if (!res || !res.ok) {
            widen.textContent = (res && res.error) || 'Failed';
            setTimeout(() => { widen.textContent = '▲ Parent'; }, 2000);
          }
        });
        cp.appendChild(widen);
      }
      card.appendChild(cp);
    }

    // The data the region depends on (E2EForge scopeData): created by the test, static UI, or also
    // records that existed before. Filled in once the bundle can say.
    if (kinds && assertion.accepted !== false) {
      const badge = document.createElement('div');
      badge.className = 'scope-badge';
      badge.style.display = 'none';
      card.appendChild(badge);
      sendMsg({ type: 'PREVIEW_CHECKPOINTS' }).then((res) => {
        const row = res && res.ok && (res.rows || []).find((r) => r.assertionId === assertion.id);
        if (!row) return;
        const text = SCOPE_LABELS[row.scopeData] || row.scopeData;
        badge.textContent = text + (row.warnings.length ? ' — ' + row.warnings.map((w) => WARNING_LABELS[w] || w).join(', ') : '');
        if (row.suggestion) badge.title = row.suggestion;
        badge.dataset.scopeData = row.scopeData;
        badge.classList.toggle('scope-warn', row.scopeData === 'mixed' || row.scopeData === 'preexisting');
        badge.style.display = '';
      });
    }

    card.appendChild(actions);
    return card;
  }

  // ─── Insert-between helpers ───────────────────────────────────────────────

  function buildInsertZone(afterIndex) {
    const zone = document.createElement('div');
    zone.className = 'insert-zone';
    zone.dataset.afterIndex = afterIndex;

    const btn = document.createElement('button');
    btn.className = 'insert-btn';
    btn.title = afterIndex < 0 ? 'Insert action at the beginning' : 'Insert action after this step';
    btn.textContent = '+';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      // Close any other open forms
      eventList.querySelectorAll('.insert-form').forEach(f => f.remove());
      eventList.querySelectorAll('.insert-zone').forEach(z => z.style.opacity = '');

      const form = buildInsertForm(afterIndex);
      zone.insertAdjacentElement('afterend', form);
      zone.style.opacity = '1';
      form.querySelector('select, input')?.focus();
    });

    zone.appendChild(btn);
    return zone;
  }

  function buildInsertForm(afterIndex) {
    const form = document.createElement('div');
    form.className = 'insert-form';

    // ── Type selector ──
    const typeRow = document.createElement('div');
    typeRow.className = 'insert-form-row';
    const typeLabel = document.createElement('span');
    typeLabel.className = 'insert-form-label';
    typeLabel.textContent = 'Action';
    const typeSelect = document.createElement('select');
    [
      ['navigate',     'Navigate (go to URL)'],
      ['click',        'Click'],
      ['fill',         'Fill (type text)'],
      ['keypress',     'Key press'],
      ['hover',        'Hover'],
      ['scroll',       'Scroll'],
      ['selectOption', 'Select option'],
      ['wait',         'Wait (ms)'],
    ].forEach(([val, label]) => {
      const opt = document.createElement('option');
      opt.value = val; opt.textContent = label;
      typeSelect.appendChild(opt);
    });
    typeRow.append(typeLabel, typeSelect);
    form.appendChild(typeRow);

    // ── Dynamic fields ──
    const fieldsContainer = document.createElement('div');
    fieldsContainer.style.display = 'contents';
    form.appendChild(fieldsContainer);

    function makeRow(labelText, input) {
      const row = document.createElement('div');
      row.className = 'insert-form-row';
      const lbl = document.createElement('span');
      lbl.className = 'insert-form-label';
      lbl.textContent = labelText;
      row.append(lbl, input);
      return row;
    }

    function makeInput(type = 'text', placeholder = '') {
      const inp = document.createElement('input');
      inp.type = type; inp.placeholder = placeholder;
      return inp;
    }

    function rebuildFields() {
      fieldsContainer.innerHTML = '';
      const t = typeSelect.value;
      if (t === 'navigate') {
        fieldsContainer.appendChild(makeRow('URL', makeInput('url', 'https://...')));
      } else if (t === 'click' || t === 'hover') {
        fieldsContainer.appendChild(makeRow('Selector', makeInput('text', 'CSS selector')));
      } else if (t === 'fill') {
        fieldsContainer.appendChild(makeRow('Selector', makeInput('text', 'CSS selector')));
        fieldsContainer.appendChild(makeRow('Value', makeInput('text', 'Text to type')));
      } else if (t === 'keypress') {
        fieldsContainer.appendChild(makeRow('Selector', makeInput('text', 'CSS selector (optional)')));
        fieldsContainer.appendChild(makeRow('Key', makeInput('text', 'Enter, Tab, Escape…')));
      } else if (t === 'selectOption') {
        fieldsContainer.appendChild(makeRow('Selector', makeInput('text', '<select> CSS selector')));
        fieldsContainer.appendChild(makeRow('Value', makeInput('text', 'Option value')));
      } else if (t === 'wait') {
        fieldsContainer.appendChild(makeRow('ms', makeInput('text', '1000')));
      } else if (t === 'scroll') {
        fieldsContainer.appendChild(makeRow('Selector', makeInput('text', 'Container (blank = window)')));
        fieldsContainer.appendChild(makeRow('scrollY', makeInput('text', '300')));
      }
    }

    typeSelect.addEventListener('change', rebuildFields);
    rebuildFields();

    // ── Actions ──
    const actionsRow = document.createElement('div');
    actionsRow.className = 'insert-form-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'btn btn-ghost btn-sm';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => {
      form.remove();
      eventList.querySelectorAll('.insert-zone').forEach(z => z.style.opacity = '');
    });

    const confirmBtn = document.createElement('button');
    confirmBtn.className = 'btn btn-primary btn-sm';
    confirmBtn.textContent = '+ Add step';
    confirmBtn.type = 'button';
    confirmBtn.addEventListener('click', () => {
      const t = typeSelect.value;
      const inputs = fieldsContainer.querySelectorAll('input');
      const vals = [...inputs].map(i => i.value.trim());

      let event = { type: t };
      if (t === 'navigate')     event = { type: 'navigate', url: vals[0] };
      else if (t === 'click')   event = { type: 'click', selector: vals[0] };
      else if (t === 'hover')   event = { type: 'hover',  selector: vals[0] };
      else if (t === 'fill')    event = { type: 'fill',   selector: vals[0], value: vals[1] };
      else if (t === 'keypress') event = { type: 'keypress', selector: vals[0], key: vals[1] };
      else if (t === 'selectOption') event = { type: 'selectOption', selector: vals[0], value: vals[1] };
      else if (t === 'wait')    event = { type: 'wait',   duration: parseInt(vals[0]) || 1000 };
      else if (t === 'scroll')  event = { type: 'scroll', selector: vals[0] || null, scrollY: parseInt(vals[1]) || 300 };

      // Basic validation
      if ((t === 'navigate' && !event.url) ||
          (['click','hover','fill','keypress','selectOption'].includes(t) && !event.selector)) {
        confirmBtn.textContent = 'Fill required fields';
        setTimeout(() => { confirmBtn.textContent = '+ Add step'; }, 1500);
        return;
      }

      sendMsg({ type: 'INSERT_EVENT', afterIndex, event });
      form.remove();
    });

    actionsRow.append(cancelBtn, confirmBtn);
    form.appendChild(actionsRow);
    return form;
  }

  // ─── Replay status helpers ────────────────────────────────────────────────

  function clearReplayStatus() {
    replayResults.clear();
    eventList.querySelectorAll('.replay-status').forEach(el => el.remove());
    eventList.querySelectorAll('.event-row').forEach(row => {
      row.classList.remove('replay-ok', 'replay-fail', 'replay-running', 'replay-skip');
    });
  }

  function applyReplayStatusToDOM(eventId, status, error) {
    const row = eventList.querySelector(`[data-event-id="${eventId}"]`);
    if (!row) return;

    row.classList.remove('replay-ok', 'replay-fail', 'replay-running', 'replay-skip');
    row.classList.add(`replay-${status}`);

    let indicator = row.querySelector('.replay-status');
    if (!indicator) {
      indicator = document.createElement('span');
      indicator.className = 'replay-status';
      row.appendChild(indicator);
    }

    const icons = { ok: '✓', fail: '✗', running: '⟳', skip: '–' };
    indicator.textContent = icons[status] || '?';
    indicator.className = `replay-status replay-status-${status}`;
    indicator.title = error ? `Error: ${error}` : status;

    if (status === 'fail') row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  function setReplayStatus(eventId, status, error) {
    replayResults.set(eventId, { status, error });
    applyReplayStatusToDOM(eventId, status, error);
  }

  function reapplyReplayStatus() {
    for (const [eventId, { status, error }] of replayResults) {
      applyReplayStatusToDOM(eventId, status, error);
    }
  }

  // ─── Selector candidates panel ─────────────────────────────────────────────

  function buildCandidatesPanel(event) {
    const panel = document.createElement('div');
    panel.className = 'candidates-panel';

    const header = document.createElement('div');
    header.className = 'candidates-header';
    header.innerHTML = '<span>Selector candidates</span><span class="candidates-hint">Test each one against the active tab, then choose which to use.</span>';
    panel.appendChild(header);

    // Intent text of the step (E2EForge bundle): empty = generated from the step.
    const intentSection = document.createElement('div');
    Object.assign(intentSection.style, { borderBottom: '1px solid var(--border)', paddingBottom: '8px', marginBottom: '8px' });
    const intentLabel = document.createElement('div');
    Object.assign(intentLabel.style, { fontSize: '12px', fontWeight: 'bold', color: 'var(--text-muted)', marginBottom: '4px' });
    intentLabel.textContent = 'Intent (what this step does):';
    const intentInput = document.createElement('input');
    intentInput.type = 'text';
    intentInput.maxLength = 300;
    intentInput.className = 'intent-input';
    intentInput.value = event.intent || '';
    intentInput.placeholder = 'Generated from the step';
    Object.assign(intentInput.style, { width: '100%', padding: '6px 8px', border: '1px solid var(--border)', borderRadius: '4px', fontSize: '11px', boxSizing: 'border-box', background: 'var(--bg-base)', color: 'var(--text-primary)' });
    sendMsg({ type: 'PREVIEW_INTENTS' }).then((r) => {
      if (r && r.ok && r.intents && r.intents[event.id]) intentInput.placeholder = r.intents[event.id];
    });
    intentInput.addEventListener('change', async () => {
      suppressNextStateRender = true;
      await sendMsg({ type: 'UPDATE_EVENT_INTENT', eventId: event.id, intent: intentInput.value });
      event.intent = intentInput.value.trim() || undefined;
    });
    intentSection.appendChild(intentLabel);
    intentSection.appendChild(intentInput);
    panel.appendChild(intentSection);

    // What the value is for the exported test (E2EForge bundle, plan task 2.3.3)
    if ((event.type === 'fill' || event.type === 'selectOption') && !event.masked && (event.value || '').trim()) {
      // The identity of a chosen option is its visible label (what the binding uses), of a typed value the text.
      const chosen = event.type === 'selectOption' && event.selections && event.selections[0] && event.selections[0].label;
      const key = (chosen || event.value).trim();
      const role = document.createElement('div');
      Object.assign(role.style, { borderBottom: '1px solid var(--border)', paddingBottom: '8px', marginBottom: '8px' });
      const roleLabel = document.createElement('div');
      Object.assign(roleLabel.style, { fontSize: '12px', fontWeight: 'bold', color: 'var(--text-muted)', marginBottom: '4px' });
      roleLabel.textContent = 'This value in the exported test:';
      const roleSelect = document.createElement('select');
      roleSelect.className = 'value-role';
      for (const [v, text] of [['', 'Automatic (a variable only when used again later)'], ['generated', KIND_LABELS.generated], ['literal', KIND_LABELS.literal], ['ignore', KIND_LABELS.ignore]]) {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = text;
        roleSelect.appendChild(o);
      }
      roleSelect.value = currentOverride(key).kind || '';
      roleSelect.addEventListener('change', async () => {
        suppressNextStateRender = true;
        await setVariableOverride(key, { kind: roleSelect.value || null });
      });
      role.appendChild(roleLabel);
      role.appendChild(roleSelect);
      panel.appendChild(role);
    }

    // Value editor section (for fill, selectOption, fileUpload events)
    if (event.type === 'fill' || event.type === 'selectOption' || event.type === 'fileUpload') {
      const valueSection = document.createElement('div');
      valueSection.className = 'value-editor-section';
      Object.assign(valueSection.style, {
        borderBottom: '1px solid #e5e7eb',
        paddingBottom: '8px',
        marginBottom: '8px'
      });

      const valueLabel = document.createElement('div');
      valueLabel.style.fontSize = '12px';
      valueLabel.style.fontWeight = 'bold';
      valueLabel.style.color = '#4b5563';
      valueLabel.style.marginBottom = '4px';
      valueLabel.textContent = event.masked ? '🔒 Value (masked in capture):' : 'Value:';
      valueSection.appendChild(valueLabel);

      const valueInput = document.createElement('input');
      valueInput.type = 'text';
      valueInput.className = 'value-input';
      valueInput.value = event.value || '';
      Object.assign(valueInput.style, {
        width: '100%',
        padding: '6px 8px',
        border: '1px solid #cbd5e1',
        borderRadius: '4px',
        fontFamily: 'monospace',
        fontSize: '11px',
        boxSizing: 'border-box'
      });

      if (event.masked) {
        const hint = document.createElement('div');
        hint.style.fontSize = '10px';
        hint.style.color = '#64748b';
        hint.style.marginTop = '4px';
        hint.textContent = 'ℹ️ Password was masked. Edit to set test value, variable, or fixture reference (e.g., ${PASSWORD})';
        valueSection.appendChild(valueInput);
        valueSection.appendChild(hint);
      } else {
        valueSection.appendChild(valueInput);
      }

      const saveBtnRow = document.createElement('div');
      Object.assign(saveBtnRow.style, {
        marginTop: '6px',
        display: 'flex',
        gap: '6px'
      });

      const saveBtn = document.createElement('button');
      saveBtn.className = 'btn btn-secondary btn-sm';
      saveBtn.textContent = 'Save value';
      saveBtn.addEventListener('click', async () => {
        suppressNextStateRender = true;
        saveBtn.disabled = true;
        const resp = await sendMsg({ type: 'UPDATE_EVENT_VALUE', eventId: event.id, value: valueInput.value });
        saveBtn.disabled = false;
        if (!resp || !resp.ok) {
          saveBtn.textContent = 'Error';
          setTimeout(() => { saveBtn.textContent = 'Save value'; }, 1500);
          return;
        }
        event.value = valueInput.value;
        // Reflect the new value in the parent row without a full re-render
        const parentRow = panel.previousElementSibling;
        if (parentRow) {
          const valueSpan = parentRow.querySelector('.event-value');
          if (valueSpan) {
            valueSpan.textContent = event.value;
            valueSpan.title = event.value;
          }
        }
        saveBtn.textContent = 'Saved ✓';
        setTimeout(() => { saveBtn.textContent = 'Save value'; }, 1500);
      });

      saveBtnRow.appendChild(saveBtn);
      valueSection.appendChild(saveBtnRow);
      panel.appendChild(valueSection);
    }

    const list = document.createElement('div');
    list.className = 'candidates-list';

    const candidates = (event.selectorCandidates || []).slice();

    function renderCandidates() {
      list.innerHTML = '';
      if (candidates.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'candidates-empty';
        empty.textContent = 'No alternative candidates.';
        list.appendChild(empty);
        return;
      }

      for (const cand of candidates) {
        const row = document.createElement('div');
        row.className = `candidate-row ${event.selector === cand.selector ? 'candidate-active' : ''}`;
        row.dataset.selector = cand.selector;

        // Score indicator
        const scoreDot = document.createElement('span');
        const s = cand.score || 0;
        scoreDot.className = `cand-score-dot ${s >= 70 ? 'green' : s >= 40 ? 'amber' : 'red'}`;
        scoreDot.title = `Score: ${s}`;

        // Score number
        const scoreNum = document.createElement('span');
        scoreNum.className = 'cand-score-num';
        scoreNum.textContent = s;

        // Selector text
        const selText = document.createElement('span');
        selText.className = 'cand-selector';
        selText.textContent = cand.selector;
        selText.title = cand.selector;

        // Test result placeholder
        const testResult = document.createElement('span');
        testResult.className = 'cand-test-result';
        if (cand.tested) {
          testResult.textContent = cand.matchCount === 1 ? '✓ unique' : cand.matchCount === 0 ? '✗ not found' : `~ ${cand.matchCount} matches`;
          testResult.className = `cand-test-result ${cand.matchCount === 1 ? 'ok' : cand.matchCount === 0 ? 'fail' : 'warn'}`;
        }

        // Action buttons
        const actions = document.createElement('div');
        actions.className = 'cand-actions';

        // Test button
        const testBtn = document.createElement('button');
        testBtn.className = 'btn btn-ghost btn-sm cand-btn-test';
        testBtn.textContent = 'Test';
        testBtn.title = 'Validate this selector against the active tab';
        testBtn.addEventListener('click', async () => {
          testBtn.textContent = '...';
          testBtn.disabled = true;
          try {
            const tabs = await browser.tabs.query({ active: true, currentWindow: true });
            if (!tabs.length) throw new Error('No active tab');
            const resp = await sendMsg({ type: 'VALIDATE_SELECTOR', tabId: tabs[0].id, selector: cand.selector });
            if (resp && resp.ok && resp.result) {
              cand.tested = true;
              cand.matchCount = resp.result.count;
              renderCandidates();
            } else {
              testResult.textContent = 'Error';
              testResult.className = 'cand-test-result fail';
            }
          } catch {
            testResult.textContent = 'Error';
            testResult.className = 'cand-test-result fail';
          } finally {
            testBtn.textContent = 'Test';
            testBtn.disabled = false;
          }
        });

        // Use button (only when not already active)
        const useBtn = document.createElement('button');
        useBtn.className = 'btn btn-secondary btn-sm';
        useBtn.textContent = event.selector === cand.selector ? 'In use' : 'Use';
        useBtn.disabled = event.selector === cand.selector;
        useBtn.title = 'Set this selector as the active one for this event';
        useBtn.addEventListener('click', () => {
          suppressNextStateRender = true;
          sendMsg({ type: 'UPDATE_EVENT_SELECTOR', eventId: event.id, selector: cand.selector });
          event.selector = cand.selector;
          // Update the selector span in the parent row without a full re-render
          const parentRow = panel.previousElementSibling;
          if (parentRow) {
            const selectorSpan = parentRow.querySelector('.event-selector');
            if (selectorSpan) selectorSpan.textContent = cand.selector;
          }
          renderCandidates();
        });

        // Discard button
        const discardBtn = document.createElement('button');
        discardBtn.className = 'btn btn-ghost btn-sm cand-btn-discard';
        discardBtn.textContent = '✕';
        discardBtn.title = 'Remove this candidate from the list';
        discardBtn.addEventListener('click', () => {
          const idx = candidates.indexOf(cand);
          if (idx !== -1) candidates.splice(idx, 1);
          suppressNextStateRender = true;
          sendMsg({ type: 'DISCARD_SELECTOR_CANDIDATE', eventId: event.id, selector: cand.selector });
          renderCandidates();
        });

        actions.appendChild(testBtn);
        actions.appendChild(useBtn);
        actions.appendChild(discardBtn);

        row.appendChild(scoreDot);
        row.appendChild(scoreNum);
        row.appendChild(selText);
        row.appendChild(testResult);
        row.appendChild(actions);
        list.appendChild(row);
      }
    }

    renderCandidates();
    panel.appendChild(list);
    return panel;
  }

  // ─── Code compilation ──────────────────────────────────────────────────────

  function recompileCode() {
    if (!recorderState) return;
    if (!recorderState.events || recorderState.events.length === 0) {
      codeOutput.value = '// No events recorded yet.';
      return;
    }

    const options = {
      pageObjectModel: togglePom.checked,
      includeA11y: toggleA11y.checked
    };

    try {
      const code = Compilers.compile(activeFramework, recorderState, options);
      codeOutput.value = code;
    } catch (err) {
      codeOutput.value = `// Compilation error: ${err.message}`;
    }
  }

  // ─── Controls binding ──────────────────────────────────────────────────────

  function bindControls() {
    // Record
    btnRecord.addEventListener('click', async () => {
      clearReplayStatus();
      const tabs = await browser.tabs.query({ active: true, currentWindow: true });
      const tab = tabs[0];
      await sendMsg({
        type: 'START_RECORDING',
        initialUrl: tab ? tab.url : '',
        tabId: tab ? tab.id : null
      });
    });

    // Stop
    btnStop.addEventListener('click', () => {
      sendMsg({ type: 'STOP_RECORDING' });
    });

    // Expand / Collapse all candidate panels
    btnExpandAll.addEventListener('click', () => {
      eventList.querySelectorAll('.btn-candidates').forEach(btn => {
        const row = btn.closest('.event-row');
        if (!row) return;
        const existing = row.nextElementSibling;
        if (existing && existing.classList.contains('candidates-panel')) return; // already open
        btn.click();
      });
    });

    btnCollapseAll.addEventListener('click', () => {
      eventList.querySelectorAll('.btn-candidates.active').forEach(btn => {
        btn.click();
      });
    });

    // Assertion mode
    btnAssertion.addEventListener('click', () => {
      sendMsg({ type: 'TOGGLE_ASSERTION_MODE' });
    });

    // Test replay
    btnTest.addEventListener('click', () => {
      sendMsg({ type: 'REPLAY_EVENTS' });
    });

    // Clear session
    btnClear.addEventListener('click', () => {
      if (confirm('Clear all recorded events? This cannot be undone.')) {
        sendMsg({ type: 'CLEAR_SESSION' });
      }
    });

    // Framework tabs
    for (const tab of fwTabs) {
      tab.addEventListener('click', () => {
        for (const t of fwTabs) t.classList.remove('active');
        tab.classList.add('active');
        activeFramework = tab.dataset.fw;
        recompileCode();
      });
    }

    // POM / A11y toggles
    togglePom.addEventListener('change', recompileCode);
    toggleA11y.addEventListener('change', recompileCode);

    // Copy code
    btnCopy.addEventListener('click', async () => {
      const text = codeOutput.value;
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        copyConfirm.style.display = 'inline';
        setTimeout(() => { copyConfirm.style.display = 'none'; }, 2000);
      } catch {
        // Fallback: select all
        codeOutput.select();
        document.execCommand('copy');
      }
    });

    // Preconditions and data lifecycle of the exported test (E2EForge bundle, plan task 2.4.4).
    authRole.addEventListener('change', () => sendMsg({ type: 'SET_AUTH', role: authRole.value }));
    authStrategy.addEventListener('change', () => sendMsg({ type: 'SET_AUTH', strategy: authStrategy.value }));
    authOnMissing.addEventListener('change', () => sendMsg({ type: 'SET_AUTH', onMissing: authOnMissing.value }));
    lifecycleCreates.addEventListener('change', () => sendMsg({ type: 'SET_LIFECYCLE', creates: lifecycleCreates.value.split(',') }));
    lifecycleCleanup.addEventListener('change', () => sendMsg({ type: 'SET_LIFECYCLE', cleanup: lifecycleCleanup.value || null }));
    lifecycleDeletable.addEventListener('change', () => sendMsg({ type: 'SET_LIFECYCLE', deletable: lifecycleDeletable.value === '' ? null : lifecycleDeletable.value === 'true' }));

    // Title and intent of the exported test (E2EForge bundle): saved as typed.
    testTitleInput.addEventListener('change', () => sendMsg({ type: 'SET_TEST_META', title: testTitleInput.value }));
    testIntentInput.addEventListener('change', () => sendMsg({ type: 'SET_TEST_META', intent: testIntentInput.value }));

    // Export the recording as an E2EForge bundle v1 (JSON)
    btnExportBundle.addEventListener('click', async () => {
      const show = (text) => {
        bundleStatus.textContent = text;
        bundleStatus.style.display = 'inline';
        setTimeout(() => { bundleStatus.style.display = 'none'; }, 6000);
      };
      const res = await sendMsg({ type: 'EXPORT_BUNDLE' });
      if (!res || !res.ok) { show('Export failed: ' + ((res && res.error) || 'no response')); return; }
      await sendMsg({
        type: 'DOWNLOAD_FILE',
        filename: 'e2e-bundle.json',
        content: JSON.stringify(res.bundle, null, 2),
        mimeType: 'application/json'
      });
      const notes = (res.warnings || []).length + (res.issues || []).length;
      show(notes ? 'Bundle saved with ' + notes + ' note(s): ' + [...res.issues, ...res.warnings].join(' | ') : 'Bundle saved');
    });

    // Download code
    btnDownload.addEventListener('click', async () => {
      const text = codeOutput.value;
      if (!text) return;

      const ext = frameworkExtension(activeFramework);
      const filename = `e2e-test-${activeFramework}.${ext}`;
      const mimeType = ext === 'ts' || ext === 'js'
        ? 'text/javascript'
        : ext === 'py'
          ? 'text/x-python'
          : 'text/plain';

      await sendMsg({ type: 'DOWNLOAD_FILE', filename, content: text, mimeType });

      // If POM is enabled, also download page object files
      if (togglePom.checked && recorderState) {
        try {
          const pomFiles = Compilers.generatePageObjects(activeFramework, recorderState);
          for (const [pomFilename, pomCode] of pomFiles) {
            await sendMsg({
              type: 'DOWNLOAD_FILE',
              filename: pomFilename,
              content: pomCode,
              mimeType
            });
          }
        } catch (err) {
          console.warn('[E2ERecorder] POM download failed:', err);
        }
      }
    });
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  function SelectorEngine_getScoreSafe(selector) {
    // SelectorEngine is not available in popup context (it's a content script module).
    // Provide a heuristic score inline — must stay in sync with selectors.js priority table.
    if (!selector) return { score: 0 };
    let score = 0;
    const TEST_ATTRS = ['data-testid', 'data-cy', 'data-qa', 'data-test', 'data-automation', 'data-e2e'];
    if (TEST_ATTRS.some(a => selector.includes(a))) score = 100;
    else if (selector.includes('data-id=')) score = 90;
    else if (selector.match(/\w+\[role="[^"]+"\]\[aria-label="[^"]+"\]/)) score = 95;
    else if (selector.match(/\w+\[aria-label="[^"]+"\]/)) score = 95;
    else if (selector.startsWith('#')) score = 85;
    else if (selector.startsWith('[aria-label=')) score = 75;
    else if (selector.includes('aria-labelledby=')) score = 73;
    else if (selector.includes('role=')) score = 72;
    else if (selector.includes('name=')) score = 70;
    else if (selector.includes('aria-describedby=') || selector.includes('aria-controls=')) score = 68;
    else if (selector.startsWith('[data-label=')) score = 68;
    else if (selector.includes('placeholder=')) score = 65;
    else if (selector.includes('aria-owns=')) score = 65;
    else if (selector.includes(':has-text(')) score = 60;
    else if (selector.startsWith('.')) score = 30;
    else if (selector.includes('nth-child')) score = 5;
    else score = 10;
    return { score };
  }

  function eventTypeClass(type) {
    const map = {
      click: 'click', dblclick: 'click', rightclick: 'click',
      fill: 'fill', navigate: 'navigate',
      keypress: 'keypress', hover: 'hover', scroll: 'scroll',
      selectOption: 'select', check: 'select', uncheck: 'select',
      dragAndDrop: 'drag', fileUpload: 'file',
      closeContext: 'other', wait: 'other'
    };
    return map[type] || 'other';
  }

  function eventTypeLabel(type) {
    const map = {
      click: 'click', dblclick: 'dblclick', rightclick: 'right-click',
      fill: 'fill', navigate: 'nav',
      keypress: 'key', hover: 'hover', scroll: 'scroll',
      selectOption: 'select', check: 'check', uncheck: 'uncheck',
      dragAndDrop: 'drag', fileUpload: 'file',
      closeContext: 'close', wait: 'wait'
    };
    return map[type] || type;
  }

  function assertionStatusClass(accepted) {
    if (accepted === true)  return 'accepted';
    if (accepted === false) return 'rejected';
    return 'pending';
  }

  function formatAssertionType(type) {
    const map = {
      urlChanged: 'URL', elementVisible: 'visible', elementHidden: 'hidden',
      modalVisible: 'modal', accessibilityWarning: 'a11y'
    };
    return map[type] || type;
  }

  function assertionDetails(assertion) {
    switch (assertion.type) {
      case 'urlChanged':      return assertion.expectedUrl || '';
      case 'elementVisible':  return assertion.selector || assertion.description || '';
      case 'elementHidden':   return assertion.selector || '';
      case 'modalVisible':    return assertion.selector || '[role="dialog"]';
      case 'accessibilityWarning': return assertion.message || assertion.selector || '';
      default:                return assertion.selector || '';
    }
  }

  function frameworkExtension(fw) {
    if (fw === 'playwright-ts') return 'ts';
    if (fw === 'playwright-python') return 'py';
    if (fw === 'cypress') return 'js';
    if (fw === 'selenium') return 'js';
    return 'txt';
  }

  // ─── Main tab switching ────────────────────────────────────────────────────

  function switchPanel(panelId) {
    activePanel = panelId;
    mainTabs.forEach(t => t.classList.toggle('active', t.dataset.panel === panelId));
    panelRecorder.style.display = panelId === 'panel-recorder' ? '' : 'none';
    panelLogs.style.display     = panelId === 'panel-logs'     ? '' : 'none';
    if (panelId === 'panel-logs') {
      logCountBadge.style.display = 'none';   // Clear badge when user opens the tab
      renderLogs();
    }
  }

  // ─── Log rendering ─────────────────────────────────────────────────────────

  function renderLogs() {
    const levelFilter  = logLevelFilter  ? logLevelFilter.value  : 'all';
    const sourceFilter = logSourceFilter ? logSourceFilter.value : 'all';

    const LEVEL_ORDER = { error: 0, warn: 1, info: 2, debug: 3 };
    const minLevel = LEVEL_ORDER[levelFilter] !== undefined ? LEVEL_ORDER[levelFilter] : 99;

    const filtered = allLogs.filter(entry => {
      const lvl = LEVEL_ORDER[entry.level] !== undefined ? LEVEL_ORDER[entry.level] : 2;
      if (lvl > minLevel) return false;
      if (sourceFilter !== 'all' && entry.source !== sourceFilter) return false;
      return true;
    });

    // Remove existing entries
    logList.querySelectorAll('.log-entry').forEach(el => el.remove());

    if (filtered.length === 0) {
      logEmpty.style.display = '';
      return;
    }
    logEmpty.style.display = 'none';

    const frag = document.createDocumentFragment();
    for (const entry of filtered) {
      const row = document.createElement('div');
      row.className = `log-entry level-${entry.level || 'info'}`;

      const ts = document.createElement('span');
      ts.className = 'log-ts';
      ts.textContent = formatLogTs(entry.ts);

      const level = document.createElement('span');
      level.className = `log-level ${entry.level || 'info'}`;
      level.textContent = (entry.level || 'inf').substring(0, 3).toUpperCase();

      const source = document.createElement('span');
      source.className = `log-source ${sourceClass(entry.source)}`;
      source.textContent = entry.source || '?';
      source.title = entry.source || '';

      const msg = document.createElement('span');
      msg.className = 'log-msg';
      msg.textContent = entry.msg || '';

      row.appendChild(ts);
      row.appendChild(level);
      row.appendChild(source);
      row.appendChild(msg);
      frag.appendChild(row);
    }

    logList.appendChild(frag);
    // Auto-scroll to bottom
    logList.scrollTop = logList.scrollHeight;
  }

  function formatLogTs(ts) {
    if (!ts) return '--:--:--';
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    const ms = String(d.getMilliseconds()).padStart(3, '0');
    return `${hh}:${mm}:${ss}.${ms}`;
  }

  function sourceClass(source) {
    if (source === 'background') return 'bg';
    if (source === 'content')    return 'ct';
    if (source === 'popup')      return 'pu';
    return '';
  }

  // ─── Log controls binding ──────────────────────────────────────────────────

  function bindLogControls() {
    // Tab switching
    mainTabs.forEach(tab => {
      tab.addEventListener('click', () => switchPanel(tab.dataset.panel));
    });

    // Filters
    if (logLevelFilter)  logLevelFilter.addEventListener('change', renderLogs);
    if (logSourceFilter) logSourceFilter.addEventListener('change', renderLogs);

    // Copy logs
    if (btnCopyLogs) {
      btnCopyLogs.addEventListener('click', async () => {
        const text = allLogs.map(e =>
          `${formatLogTs(e.ts)} [${(e.level||'info').toUpperCase()}] [${e.source||'?'}] ${e.msg}`
        ).join('\n');
        try {
          await navigator.clipboard.writeText(text);
          btnCopyLogs.textContent = 'Copied!';
          setTimeout(() => { btnCopyLogs.textContent = 'Copy'; }, 1800);
        } catch {
          /* ignore */
        }
      });
    }

    // Clear logs
    if (btnClearLogs) {
      btnClearLogs.addEventListener('click', () => {
        sendMsg({ type: 'CLEAR_LOGS' });
        allLogs = [];
        renderLogs();
      });
    }

    // Popup itself logs to background on load
    sendMsg({ type: 'LOG_ENTRY', level: 'info', source: 'popup', msg: 'Popup opened' }).catch(() => {});
  }

  // ─── Start ─────────────────────────────────────────────────────────────────
  init();

})();
