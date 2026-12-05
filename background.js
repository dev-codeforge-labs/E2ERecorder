/**
 * background.js — Service worker for E2E Recorder v2.
 * Handles all state mutations and coordinates between popup and content scripts.
 * Uses StateStore (from state-store.js) as the single source of truth.
 *
 * Firefox MV3: loaded as a classic script via "scripts": [...] array — StateStore
 *              is already in scope from state-store.js loaded before this file.
 * Chrome MV3:  loaded as the sole service_worker entry point — must importScripts
 *              state-store.js itself (Chrome supports importScripts in classic SW).
 */

// Chrome/Firefox compatibility shim — must come before any browser.* call
if (typeof browser === 'undefined') { var browser = chrome; } // eslint-disable-line no-undef

// Chrome loads this as the sole entry point, so import dependencies explicitly
if (typeof StateStore === 'undefined') {
  importScripts('modules/state-store.js');
}

// E2EForge locators (generated, modules/e2eforge-locators.js): only its pure functions are used
// here, to keep each event's v1 `target` in step with its `selector` (see syncTarget). Firefox
// lists it in the manifest's background scripts; Chrome's service worker imports it. The
// recorder works without it (events just keep no target).
if (typeof E2EForgeLocators === 'undefined' && typeof importScripts === 'function') {
  try { importScripts('modules/e2eforge-locators.js'); } catch (err) { /* optional */ }
}

// Secrets in URLs (E2EForge plan task 2.6.1): a token in a query string, an OAuth fragment, a
// reset link or user:pass@ must reach neither storage.local, nor the exported test, nor the
// log. Ordinary parameters and ids stay: bindings and captures need them. Without the module
// the URL is kept as it is (the recorder works without E2EForge).
function maskUrl(url) {
  if (typeof url !== 'string' || typeof E2EForgeLocators === 'undefined') return url;
  try { return E2EForgeLocators.maskUrl(url).url; } catch (err) { return url; }
}

// What the session typed (the recorder stores it anyway): region texts holding these stay as they
// are, the rest is masked like DOM snippets (E2EForge plan task 2.4.3).
function typedValues(state) {
  return (state.events || [])
    .filter(e => e.type === 'fill' && !e.masked && typeof e.value === 'string')
    .map(e => e.value.trim())
    .filter(v => v.length >= 2);
}

function maskedRegion(region, state) {
  if (!region || typeof E2EForgeLocators === 'undefined' || !E2EForgeLocators.maskRegion) return undefined;
  try { return E2EForgeLocators.maskRegion(region, typedValues(state)); } catch (err) { return undefined; }
}

// The ONE way the background builds the E2EForge bundle: the export and every preview of the
// popup (variables, checkpoints, test setup, intents) from the same state, so a preview never
// shows something the export would not say (they used to pass five different subsets).
function bundleOf(state, options = {}) {
  return E2EForgeLocators.buildBundle(
    {
      events: state.events,
      network: state.network || [],
      initialUrl: state.initialUrl,
      testMeta: state.testMeta || {},
      variableOverrides: state.variableOverrides || {},
      suggestedAssertions: state.suggestedAssertions || [],
      authenticatedAs: state.authenticatedAs || {},
      lifecycleSettings: state.lifecycleSettings || {}
    },
    options
  );
}

function maskUrlsInText(text) {
  if (typeof text !== 'string' || typeof E2EForgeLocators === 'undefined') return text;
  try { return E2EForgeLocators.maskUrlsIn(text); } catch (err) { return text; }
}

// Network effects kept per session (oldest dropped first).
const MAX_NETWORK = 1000;

// Ephemeral map for tracking which tab opened which new tab (tabId → openerTabId).
// This is intentionally NOT persisted — it is only needed within the lifecycle of a browser session.
const tabContextMap = {};

// ─── Serialized state mutation ────────────────────────────────────────────────
//
// Every mutation follows read → modify → write. Two concurrent handlers (e.g. a
// RECORD_EVENT arriving while a LOG_ENTRY is mid-write) would both read the same
// snapshot and the second write would silently drop the first one's change.
// withState() chains all mutations on a single promise queue so each one sees
// the previous one's result.

let mutationChain = Promise.resolve();

/**
 * Run a state mutation exclusively. The mutator receives the fresh state,
 * modifies it in place, and may return a value passed through to the caller.
 * @param {(state: object) => any | Promise<any>} mutator
 * @returns {Promise<{state: object, result: any}>}
 */
function withState(mutator) {
  const task = mutationChain.then(async () => {
    const state = await StateStore.get();
    const result = await mutator(state);
    await StateStore.set(state);
    return { state, result };
  });
  // Keep the chain alive even if this task fails
  mutationChain = task.then(() => {}, () => {});
  return task;
}

// ─── v1 target kept in step with the selector ──────────────────────────────────
//
// events[i].target = { fingerprint, locators, frames?, shadowHosts? } is recorded by the content
// script. When the user changes which selector is used, discards a candidate, inserts a manual
// step, or opens a recording made before targets existed, the target is updated here:
//   - with a target: the fingerprint stays, the locators are rebuilt from the CURRENT selector
//     and candidates, the chosen selector first (retargetLocators);
//   - without one: a thin target from the selectors alone (targetFromLegacyEvent).
// Returns true when the event changed. Never throws: a failure leaves the event as it was.
function syncTarget(ev) {
  if (!ev || !ev.selector || typeof E2EForgeLocators === 'undefined') return false;
  try {
    const next = ev.target
      ? E2EForgeLocators.retargetLocators(ev.target, ev)
      : E2EForgeLocators.targetFromLegacyEvent(ev);
    if (!next) return false;
    ev.target = next;
    return true;
  } catch (err) {
    bgLog('warn', `target not updated for ${ev.type}: ${err && err.message ? err.message : err}`);
    return false;
  }
}

/** Gives every event that has a selector but no target a thin one (recordings from 2.0.x). */
function migrateTargets(state) {
  let changed = 0;
  for (const ev of state.events || []) {
    if (ev.selector && !ev.target && syncTarget(ev)) changed++;
  }
  return changed;
}

// ─── Disabled-event cascade ────────────────────────────────────────────────────
//
// Disabling an event is a soft-delete: it is kept in state.events but skipped
// during replay and excluded from generated code. Two kinds of dependents must
// follow the same disabled value so the exported test stays internally
// consistent:
//   1. Assertions suggested right after this event (afterEventId === event.id).
//   2. If this event is a click that opened a new tab/popup (opensNewContext),
//      every event recorded inside that tab — recursively, since one of those
//      events could itself have opened another popup.

function setEventDisabledCascade(state, event, disabled) {
  event.disabled = disabled;

  for (const assertion of state.suggestedAssertions) {
    if (assertion.afterEventId === event.id) assertion.disabled = disabled;
  }

  if (event.opensNewContext && event.newTabId != null) {
    for (const child of state.events) {
      if (child.tabId === event.newTabId && child.id !== event.id) {
        setEventDisabledCascade(state, child, disabled);
      }
    }
  }
}

// ─── Internal logger ──────────────────────────────────────────────────────────

async function appendLog(level, source, msg) {
  try {
    const { state } = await withState((s) => {
      if (!s.logs) s.logs = [];
      s.logs.push({ ts: Date.now(), level, source, msg: String(msg) });
      if (s.logs.length > StateStore.MAX_LOGS) {
        s.logs = s.logs.slice(-StateStore.MAX_LOGS);
      }
    });
    browser.runtime.sendMessage({ type: 'LOGS_UPDATED', logs: state.logs }).catch(() => {});
  } catch (e) {
    console.error('[E2ERecorder] appendLog failed:', e);
  }
}

function bgLog(level, msg) {
  const text = maskUrlsInText(typeof msg === 'object' ? JSON.stringify(msg) : String(msg));
  console[level] && console[level]('[E2ERecorder bg]', text);
  appendLog(level, 'background', text);
}

// ─── Broadcast helper ─────────────────────────────────────────────────────────

/**
 * Broadcast a message to all extension contexts (popup, content scripts).
 * @param {object} message
 */
async function broadcast(message) {
  // Notify popup (and any other extension pages)
  try {
    await browser.runtime.sendMessage(message);
  } catch {
    // Popup may not be open — ignore
  }

  // Notify all content scripts
  try {
    const tabs = await browser.tabs.query({});
    for (const tab of tabs) {
      try {
        await browser.tabs.sendMessage(tab.id, message);
      } catch {
        // Tab may not have content script — ignore
      }
    }
  } catch {
    // Ignore query errors
  }
}

// ─── Message handler ──────────────────────────────────────────────────────────

browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender).then(sendResponse).catch(err => {
    console.error('[E2ERecorder background] Error handling message:', message.type, err);
    sendResponse({ error: err.message });
  });
  // Return true to indicate async response
  return true;
});

/**
 * Main message dispatch.
 * @param {object} message
 * @param {browser.runtime.MessageSender} sender
 * @returns {Promise<any>}
 */
async function handleMessage(message, sender) {
  switch (message.type) {

    // ── Record a new interaction event ──
    case 'RECORD_EVENT': {
      let recorded = false;
      let logLine = '';
      const { state } = await withState((s) => {
        if (!s.isRecording) return;
        const event = {
          ...message.event,
          ...(typeof message.event.url === 'string' ? { url: maskUrl(message.event.url) } : {}),
          id: message.event.id || crypto.randomUUID(),
          tabId: sender.tab ? sender.tab.id : message.event.tabId,
          frameId: sender.frameId || 0,
          timestamp: message.event.timestamp || Date.now()
        };
        s.events.push(event);
        recorded = true;
        logLine = `Event: [${event.type}] ${event.selector || event.url || event.key || ''} tab=${event.tabId} frame=${event.frameId}`;
      });
      if (!recorded) return { ok: false, reason: 'Not recording' };
      await broadcast({ type: 'STATE_UPDATED', state });
      bgLog('info', logLine);
      return { ok: true };
    }

    // ── Network effect from the MAIN-world capture (via content.js) ──
    case 'RECORD_NETWORK': {
      let stored = false;
      await withState((s) => {
        if (!s.isRecording) return;
        if (!Array.isArray(s.network)) s.network = [];
        s.network.push({
          ...message.network,
          id: crypto.randomUUID(),
          tabId: sender.tab ? sender.tab.id : null,
          frameId: sender.frameId || 0
        });
        // Bounded: a polling page must not fill storage.local.
        if (s.network.length > MAX_NETWORK) s.network.splice(0, s.network.length - MAX_NETWORK);
        stored = true;
      });
      // No broadcast: the popup does not show network yet, and polling pages would flood it.
      return { ok: stored };
    }

    // ── A native dialog answered while recording (E2EForge plan 10.1.1) ──
    // It belongs to the last action of the tab before the answer: the click that opened it.
    case 'RECORD_DIALOG': {
      const d = message.dialog || {};
      if (!['alert', 'confirm', 'prompt'].includes(d.type)) return { ok: false };
      const tabId = sender.tab ? sender.tab.id : null;
      let stored = false;
      const { state } = await withState((s) => {
        if (!s.isRecording) return;
        const at = Number(d.at) || Date.now();
        const ev = [...s.events].reverse().find((e) =>
          e.type !== 'navigate' && (tabId === null || e.tabId === tabId) && (e.timestamp || 0) <= at);
        if (!ev) return;
        ev.dialogs = [...(ev.dialogs || []), {
          type: d.type,
          accept: d.type === 'alert' ? true : d.accept === true,
          ...(d.type === 'prompt' && d.accept === true && typeof d.promptText === 'string' ? { promptText: d.promptText.slice(0, 1000) } : {})
        }].slice(0, 20);
        stored = true;
      });
      if (stored) await broadcast({ type: 'STATE_UPDATED', state });
      return { ok: stored };
    }

    // ── Append a log entry (from any context: content, popup) ──
    case 'LOG_ENTRY': {
      const { level = 'info', source = 'unknown', msg = '' } = message;
      await appendLog(level, source, msg);
      return { ok: true };
    }

    // ── Clear all log entries ──
    case 'CLEAR_LOGS': {
      await withState((s) => { s.logs = []; });
      browser.runtime.sendMessage({ type: 'LOGS_UPDATED', logs: [] }).catch(() => {});
      return { ok: true };
    }

    // ── Start a new recording session ──
    case 'START_RECORDING': {
      await StateStore.reset();
      const tabId = sender.tab ? sender.tab.id : message.tabId;
      const initialUrl = maskUrl(message.initialUrl || '');
      const { state } = await withState((s) => {
        s.isRecording = true;
        s.initialUrl = initialUrl;
        if (tabId) {
          s.tabs[tabId] = { role: 'primary', url: initialUrl };
        }
        if (initialUrl) {
          s.events.push({
            id: crypto.randomUUID(),
            type: 'navigate',
            url: initialUrl,
            tabId,
            frameId: 0,
            frameChain: [],
            timestamp: Date.now()
          });
        }
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      bgLog('info', `Recording started: ${initialUrl || '(no url)'} tab=${tabId}`);
      return { ok: true };
    }

    // ── Stop the current recording session ──
    case 'STOP_RECORDING': {
      const { state } = await withState((s) => {
        s.isRecording = false;
        s.isAssertionMode = false;
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      bgLog('info', `Recording stopped. Total events: ${state.events.length}`);
      return { ok: true };
    }

    // ── Toggle assertion capture mode ──
    case 'TOGGLE_ASSERTION_MODE': {
      const { state } = await withState((s) => {
        s.isAssertionMode = !s.isAssertionMode;
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      return { ok: true };
    }

    // ── Return the current state to caller ──
    case 'GET_STATE': {
      const state = await StateStore.get();
      return { ok: true, state };
    }

    // ── Toggle disabled (soft-delete) state for an event, cascading to its
    //    linked assertions and, if it opened a popup/tab, to every event that
    //    happened inside that tab (and their own linked assertions/children). ──
    case 'TOGGLE_EVENT_DISABLED': {
      const { state } = await withState((s) => {
        const ev = s.events.find(e => e.id === message.eventId);
        if (!ev) return;
        const target = !ev.disabled;
        setEventDisabledCascade(s, ev, target);
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      return { ok: true };
    }

    // ── Delete an event by id ──
    case 'DELETE_EVENT': {
      const { state } = await withState((s) => {
        s.events = s.events.filter(e => e.id !== message.eventId);
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      return { ok: true };
    }

    // ── Reorder events array ──
    case 'REORDER_EVENTS': {
      const { state } = await withState((s) => {
        // message.events is the new ordered array of event objects
        s.events = message.events;
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      return { ok: true };
    }

    // ── Insert a manually-authored event at a specific index ──
    case 'INSERT_EVENT': {
      let idx = 0;
      const { state } = await withState((s) => {
        const event = {
          ...message.event,
          id: crypto.randomUUID(),
          timestamp: Date.now(),
          manual: true
        };
        syncTarget(event);
        idx = (message.afterIndex != null) ? message.afterIndex + 1 : s.events.length;
        s.events.splice(idx, 0, event);
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      bgLog('info', `Manual event inserted at index ${idx}: ${message.event.type}`);
      return { ok: true };
    }

    // ── Update the selector for a specific event ──
    case 'UPDATE_EVENT_SELECTOR': {
      const { state } = await withState((s) => {
        const ev = s.events.find(e => e.id === message.eventId);
        if (ev) {
          ev.selector = message.selector;
          syncTarget(ev);
        }
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      return { ok: true };
    }

    // ── Update the value for a specific event (fill, selectOption, fileUpload) ──
    case 'UPDATE_EVENT_VALUE': {
      const { state } = await withState((s) => {
        const ev = s.events.find(e => e.id === message.eventId);
        if (ev) ev.value = message.value;
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      return { ok: true };
    }

    // ── Intent text of a step (E2EForge plan task 2.4.1): the user's own wording; '' = generated ──
    case 'UPDATE_EVENT_INTENT': {
      const text = typeof message.intent === 'string' ? message.intent.trim().slice(0, 300) : '';
      const { state } = await withState((s) => {
        const ev = s.events.find(e => e.id === message.eventId);
        if (!ev) return;
        if (text) ev.intent = text; else delete ev.intent;
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      return { ok: true };
    }

    // ── Title and intent of the exported test ──
    case 'SET_TEST_META': {
      const clean = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
      // A PATCH: only the fields present are changed (the popup's copy can be a moment behind).
      const { state } = await withState((s) => {
        const meta = { ...(s.testMeta || {}) };
        if (typeof message.title === 'string') meta.title = clean(message.title, 120);
        if (typeof message.intent === 'string') meta.intent = clean(message.intent, 300);
        s.testMeta = meta;
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      return { ok: true };
    }

    // ── Decisions about variables (E2EForge plan task 2.3.3), kept by recorded value ──
    // `override` is a PATCH merged into what is stored (the popup's copy of the state can be a
    // moment behind): a field set to null is removed, `override: null` clears the key.
    case 'SET_VARIABLE_OVERRIDE': {
      const KINDS = ['generated', 'literal', 'ignore'];
      const GENERATORS = ['uniqueText', 'email', 'phone', 'nif', 'nie', 'cif', 'iban', 'postalCode', 'number', 'date', 'uuid'];
      const key = typeof message.key === 'string' ? message.key.trim().slice(0, 200) : '';
      if (!key) return { ok: false, error: 'No key' };
      const patchObj = message.override && typeof message.override === 'object' ? message.override : null;
      const { state } = await withState((s) => {
        s.variableOverrides = s.variableOverrides || {};
        if (!patchObj) { delete s.variableOverrides[key]; return; }
        const merged = { ...(s.variableOverrides[key] || {}) };
        const o = patchObj;
        if ('name' in o) { if (o.name === null) delete merged.name; else if (typeof o.name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(o.name)) merged.name = o.name; }
        if ('kind' in o) { if (o.kind === null) delete merged.kind; else if (KINDS.includes(o.kind)) merged.kind = o.kind; }
        if ('generator' in o) { if (o.generator === null) delete merged.generator; else if (GENERATORS.includes(o.generator)) merged.generator = o.generator; }
        if ('precondition' in o) { if (o.precondition === null) delete merged.precondition; else if (['skip', 'fail', 'off'].includes(o.precondition)) merged.precondition = o.precondition; }
        if ('env' in o) { if (o.env === null) delete merged.env; else if (typeof o.env === 'string' && /^[A-Z][A-Z0-9_]*$/.test(o.env)) merged.env = o.env; }
        if (Object.keys(merged).length === 0) delete s.variableOverrides[key];
        else s.variableOverrides[key] = merged;
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      return { ok: true };
    }

    // ── Authentication precondition: who the session starts as (E2EForge plan task 2.4.4) ──
    // A PATCH; an empty role removes the precondition.
    case 'SET_AUTH': {
      const { state } = await withState((s) => {
        const auth = { ...(s.authenticatedAs || {}) };
        if (typeof message.role === 'string') auth.role = message.role.trim().slice(0, 60);
        if (['storageState', 'external'].includes(message.strategy)) auth.strategy = message.strategy;
        if (['skip', 'fail'].includes(message.onMissing)) auth.onMissing = message.onMissing;
        s.authenticatedAs = auth;
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      return { ok: true };
    }

    // ── What the test creates and how it is cleaned up (PATCH; null removes a field) ──
    case 'SET_LIFECYCLE': {
      const { state } = await withState((s) => {
        const l = { ...(s.lifecycleSettings || {}) };
        if ('cleanup' in message) { if (message.cleanup === null) delete l.cleanup; else if (['inSteps', 'fixture', 'none'].includes(message.cleanup)) l.cleanup = message.cleanup; }
        if ('deletable' in message) { if (message.deletable === null) delete l.deletable; else if (typeof message.deletable === 'boolean') l.deletable = message.deletable; }
        if ('creates' in message) {
          const list = Array.isArray(message.creates) ? message.creates.filter(x => typeof x === 'string').map(x => x.trim().slice(0, 40)).filter(Boolean).slice(0, 10) : [];
          if (list.length) l.creates = list; else delete l.creates;
        }
        s.lifecycleSettings = l;
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      return { ok: true };
    }

    // ── Preconditions and lifecycle as the bundle declares them, for the popup ──
    case 'PREVIEW_TEST': {
      if (typeof E2EForgeLocators === 'undefined' || !E2EForgeLocators.buildBundle) return { ok: false };
      try {
        const state = await StateStore.get();
        const built = bundleOf(state);
        return { ok: true, test: built.testRows };
      } catch (err) {
        return { ok: false, error: err && err.message ? err.message : String(err) };
      }
    }

    // ── The data classification of each accepted checkpoint, for the popup's badges ──
    case 'PREVIEW_CHECKPOINTS': {
      if (typeof E2EForgeLocators === 'undefined' || !E2EForgeLocators.buildBundle) return { ok: false };
      try {
        const state = await StateStore.get();
        const built = bundleOf(state);
        return { ok: true, rows: built.checkpointRows };
      } catch (err) {
        return { ok: false, error: err && err.message ? err.message : String(err) };
      }
    }

    // ── The variables the bundle would declare, for the popup's list ──
    case 'PREVIEW_VARIABLES': {
      if (typeof E2EForgeLocators === 'undefined' || !E2EForgeLocators.buildBundle) return { ok: false };
      try {
        const state = await StateStore.get();
        const built = bundleOf(state);
        return { ok: true, rows: built.variableRows };
      } catch (err) {
        return { ok: false, error: err && err.message ? err.message : String(err) };
      }
    }

    // ── The intent each step would get if the user wrote none (default text of the editor) ──
    case 'PREVIEW_INTENTS': {
      if (typeof E2EForgeLocators === 'undefined' || !E2EForgeLocators.buildBundle) return { ok: false };
      try {
        const state = await StateStore.get();
        const built = bundleOf(state);
        return { ok: true, intents: built.generatedIntents };
      } catch (err) {
        return { ok: false, error: err && err.message ? err.message : String(err) };
      }
    }

    // ── Accept a suggested assertion ──
    case 'ACCEPT_ASSERTION': {
      const { state } = await withState((s) => {
        const assertion = s.suggestedAssertions.find(a => a.id === message.assertionId);
        if (assertion) assertion.accepted = true;
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      return { ok: true };
    }

    // ── Kind and label of the checkpoint an assertion becomes (E2EForge plan task 2.4.2) ──
    case 'UPDATE_ASSERTION': {
      const KINDS = ['visible', 'hidden', 'text', 'value', 'ariaSnapshot', 'count', 'url'];
      const { state } = await withState((s) => {
        const assertion = s.suggestedAssertions.find(a => a.id === message.assertionId);
        if (!assertion) return;
        const checkpoint = { ...(assertion.checkpoint || {}) };
        if (KINDS.includes(message.kind)) checkpoint.kind = message.kind;
        if (typeof message.label === 'string') {
          const label = message.label.trim().slice(0, 120);
          if (label) checkpoint.label = label; else delete checkpoint.label;
        }
        assertion.checkpoint = checkpoint;
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      return { ok: true };
    }

    // ── Make the region of an assertion its parent element ──
    case 'WIDEN_ASSERTION_REGION': {
      const state = await StateStore.get();
      const assertion = state.suggestedAssertions.find(a => a.id === message.assertionId);
      if (!assertion || !assertion.selector) return { ok: false, error: 'No region to widen' };
      const tabId = assertion.tabId;
      if (typeof tabId !== 'number') return { ok: false, error: 'The assertion has no tab' };
      let reply;
      try {
        reply = await browser.tabs.sendMessage(tabId, {
          type: 'WIDEN_REGION',
          selector: assertion.selector,
          frameChain: assertion.frameChain || []
        });
      } catch (err) {
        return { ok: false, error: 'The page is not reachable' };
      }
      if (!reply || !reply.ok) return { ok: false, error: (reply && reply.error) || 'No answer' };
      const { state: next } = await withState((s) => {
        const a = s.suggestedAssertions.find(x => x.id === message.assertionId);
        if (!a) return;
        a.selector = reply.selector;
        a.target = reply.target;
        a.description = reply.description;
        a.region = maskedRegion(reply.region, s);
      });
      await broadcast({ type: 'STATE_UPDATED', state: next });
      return { ok: true };
    }

    // ── Discard a suggested assertion ──
    case 'DISCARD_ASSERTION': {
      const { state } = await withState((s) => {
        const assertion = s.suggestedAssertions.find(a => a.id === message.assertionId);
        if (assertion) assertion.accepted = false;
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      return { ok: true };
    }

    // ── Add a new suggested assertion (from content script assertion mode click) ──
    case 'ADD_ASSERTION': {
      const { state } = await withState((s) => {
        const assertion = {
          ...message.assertion,
          region: maskedRegion(message.assertion.region, s),
          ...(typeof message.assertion.expectedUrl === 'string' ? { expectedUrl: maskUrl(message.assertion.expectedUrl) } : {}),
          id: message.assertion.id || crypto.randomUUID(),
          accepted: null,
          // For the E2EForge checkpoint: where it goes among the steps, and which tab it is in.
          createdAt: Date.now(),
          tabId: sender.tab ? sender.tab.id : null
        };
        s.suggestedAssertions.push(assertion);
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      return { ok: true };
    }

    // ── "Assert gone" (E2EForge): a marked element went away ──
    // The content script judges it by the runner's own rule (the first locator of its target
    // matches no visible element) and reports when it first saw it gone. The mark becomes a
    // checkpoint after the last step the tab recorded before that moment.
    case 'ASSERTION_GONE': {
      const tabId = sender.tab ? sender.tab.id : null;
      const at = Number(message.at) || Date.now();
      let linked = false;
      const { state } = await withState((s) => {
        const a = s.suggestedAssertions.find((x) => x.id === message.assertionId);
        if (!a || a.watch !== 'gone' || typeof a.goneAt === 'number') return;
        a.goneAt = at;
        const ev = [...s.events].reverse().find((e) =>
          (tabId === null || e.tabId === tabId) && (e.timestamp || 0) <= at);
        if (ev) a.afterEventId = ev.id;
        linked = true;
      });
      if (linked) {
        await broadcast({ type: 'STATE_UPDATED', state });
        bgLog('info', `Checkpoint: marked element went away (${message.assertionId})`);
      }
      return { ok: linked };
    }

    // ── The gone marks still waiting in this tab, for a page that just loaded ──
    case 'GET_GONE_WATCHES': {
      const state = await StateStore.get();
      const tabId = sender.tab ? sender.tab.id : null;
      if (!state.isRecording) return { watches: [] };
      const watches = (state.suggestedAssertions || [])
        .filter((a) => a.watch === 'gone' && typeof a.goneAt !== 'number' && a.accepted !== false && a.tabId === tabId)
        .map((a) => ({
          id: a.id,
          frameChain: a.frameChain || [],
          selector: a.selector || null,
          locator: a.target && Array.isArray(a.target.locators) ? a.target.locators[0] || null : null
        }));
      return { watches };
    }

    // ── Clear session and reset to defaults ──
    case 'CLEAR_SESSION': {
      await StateStore.reset();
      const state = await StateStore.get();
      await broadcast({ type: 'STATE_UPDATED', state });
      return { ok: true };
    }

    // ── Discard one candidate selector from an event ──
    case 'DISCARD_SELECTOR_CANDIDATE': {
      const { state } = await withState((s) => {
        const ev = s.events.find(e => e.id === message.eventId);
        if (ev && ev.selectorCandidates) {
          ev.selectorCandidates = ev.selectorCandidates.filter(c => c.selector !== message.selector);
          syncTarget(ev);
        }
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      return { ok: true };
    }

    // ── Validate a selector in a specific tab (relay to content script) ──
    case 'VALIDATE_SELECTOR': {
      const tabId = message.tabId;
      try {
        const response = await browser.tabs.sendMessage(tabId, {
          type: 'VALIDATE_SELECTOR_IN_PAGE',
          selector: message.selector
        });
        return { ok: true, result: response };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }

    // ── Bundle v1 for E2EForge (plan task 2.5.1) ──
    // Built here, where the stored state and the generated module are. Nothing is sent anywhere:
    // the popup downloads the JSON like it downloads the generated code.
    case 'EXPORT_BUNDLE': {
      if (typeof E2EForgeLocators === 'undefined' || !E2EForgeLocators.buildBundle) {
        return { ok: false, error: 'The E2EForge module is not loaded' };
      }
      try {
        const state = await StateStore.get();
        const built = bundleOf(state, {
          generator: { name: 'E2E Recorder', version: browser.runtime.getManifest().version },
          // The replay asks for the same language and time zone: messages and dates match.
          locale: navigator.language,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone
        });
        return { ok: true, bundle: built.bundle, warnings: built.warnings, issues: built.issues };
      } catch (err) {
        return { ok: false, error: err && err.message ? err.message : String(err) };
      }
    }

    // ── Download generated code as a file ──
    case 'DOWNLOAD_FILE': {
      try {
        const { filename, content, mimeType } = message;
        const blob = new Blob([content], { type: mimeType || 'text/plain' });
        const url = URL.createObjectURL(blob);
        await browser.downloads.download({
          url,
          filename: filename || 'e2e-test.txt',
          saveAs: true
        });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }

    // ── Replay events step by step, reporting progress to popup ──
    case 'REPLAY_EVENTS': {
      const state = await StateStore.get();
      if (!state.events.length) return { ok: false, reason: 'No events to replay' };

      const sendProgress = (eventId, status, error) => {
        browser.runtime.sendMessage({ type: 'REPLAY_STEP_RESULT', eventId, status, error }).catch(() => {});
      };

      const tabs = await browser.tabs.query({ active: true, currentWindow: true });
      let tabId = tabs[0]?.id;
      if (!tabId) return { ok: false, reason: 'No active tab' };

      // Signal start so popup can clear previous results
      browser.runtime.sendMessage({ type: 'REPLAY_STARTED' }).catch(() => {});

      // Run steps asynchronously so we return immediately and let the popup keep listening
      (async () => {
        for (const event of state.events) {
          if (event.disabled) {
            sendProgress(event.id, 'skip');
            continue;
          }
          sendProgress(event.id, 'running');

          try {
            if (event.type === 'navigate') {
              await browser.tabs.update(tabId, { url: event.url });
              // Wait for page to be ready before continuing.
              // finish() is idempotent so the safety timeout and the
              // onUpdated listener can never leak or double-resolve.
              await new Promise(resolve => {
                let settled = false;
                let safetyTimer = null;
                const finish = () => {
                  if (settled) return;
                  settled = true;
                  browser.tabs.onUpdated.removeListener(onUpdated);
                  if (safetyTimer) clearTimeout(safetyTimer);
                  resolve();
                };
                const onUpdated = (tid, info) => {
                  if (tid === tabId && info.status === 'complete') finish();
                };
                browser.tabs.onUpdated.addListener(onUpdated);
                safetyTimer = setTimeout(finish, 5000);
              });
              await new Promise(r => setTimeout(r, 600)); // let content script init
              sendProgress(event.id, 'ok');

            } else if (event.type === 'closeContext') {
              sendProgress(event.id, 'skip');

            } else {
              const resp = await browser.tabs.sendMessage(tabId, { type: 'EXECUTE_STEP', event }).catch(err => ({ ok: false, error: err.message }));
              if (resp && resp.ok) {
                sendProgress(event.id, resp.skipped ? 'skip' : 'ok');
              } else {
                // No response at all means no frame of the tab matched the step's frame chain.
                const noFrame = `No frame of the page matches the recorded frame chain ${JSON.stringify(event.frameChain || [])}`;
                sendProgress(event.id, 'fail', resp ? resp.error : noFrame);
              }
              await new Promise(r => setTimeout(r, 350));
            }
          } catch (err) {
            sendProgress(event.id, 'fail', err.message);
          }
        }
        browser.runtime.sendMessage({ type: 'REPLAY_FINISHED' }).catch(() => {});
        bgLog('info', 'Replay finished');
      })();

      return { ok: true };
    }

    default:
      return { ok: false, reason: `Unknown message type: ${message.type}` };
  }
}

// ─── SPA navigation tracking (pushState / replaceState / popstate / hash) ─────
//
// Content scripts run in an isolated world and cannot see the page calling
// history.pushState, so SPA route changes (React Router, Angular Router, …)
// are invisible to them. webNavigation events fire for all of these.

/**
 * Record a navigate event for a tab that is part of the recording session.
 * Deduplicates consecutive navigations to the same URL in the same tab.
 */
async function recordNavigation(tabId, rawUrl) {
  const url = maskUrl(rawUrl);
  let recorded = false;
  const { state } = await withState((s) => {
    if (!s.isRecording || !s.tabs[tabId]) return;
    const last = s.events[s.events.length - 1];
    if (last && last.type === 'navigate' && last.url === url && last.tabId === tabId) return;
    s.events.push({
      id: crypto.randomUUID(),
      type: 'navigate',
      url,
      tabId,
      frameId: 0,
      frameChain: [],
      timestamp: Date.now()
    });
    recorded = true;
  });
  if (recorded) {
    await broadcast({ type: 'STATE_UPDATED', state });
    bgLog('info', `SPA navigation: ${url} tab=${tabId}`);
  }
}

if (browser.webNavigation) {
  // pushState / replaceState / popstate
  browser.webNavigation.onHistoryStateUpdated.addListener((details) => {
    if (details.frameId !== 0) return;
    recordNavigation(details.tabId, details.url);
  });

  // hashchange
  browser.webNavigation.onReferenceFragmentUpdated.addListener((details) => {
    if (details.frameId !== 0) return;
    recordNavigation(details.tabId, details.url);
  });
}

// ─── Tab lifecycle listeners ──────────────────────────────────────────────────

browser.tabs.onCreated.addListener(async (tab) => {
  const openerTabId = tab.openerTabId;
  if (!openerTabId) return;

  let registered = false;
  const { state } = await withState((s) => {
    if (!s.isRecording || !s.tabs[openerTabId]) return;

    // The opener tab's last click event opened a new context —
    // flag the most recent click event from that tab
    const lastClick = [...s.events]
      .reverse()
      .find(e => e.tabId === openerTabId && e.type === 'click');

    if (lastClick) {
      lastClick.opensNewContext = true;
      lastClick.newTabId = tab.id;
    }

    // Register new tab as secondary
    s.tabs[tab.id] = { role: 'secondary', openerTabId };
    registered = true;
  });

  if (registered) {
    tabContextMap[tab.id] = openerTabId;
    await broadcast({ type: 'STATE_UPDATED', state });
  }
});

browser.tabs.onRemoved.addListener(async (tabId) => {
  let removed = false;
  const { state } = await withState((s) => {
    if (!s.isRecording || !s.tabs[tabId]) return;

    // Emit a closeContext event for the removed tab
    s.events.push({
      id: crypto.randomUUID(),
      type: 'closeContext',
      tabId,
      frameId: 0,
      frameChain: [],
      timestamp: Date.now()
    });

    delete s.tabs[tabId];
    removed = true;
  });

  if (removed) {
    delete tabContextMap[tabId];
    await broadcast({ type: 'STATE_UPDATED', state });
  }
});

// ─── Migration of recordings made before v1 targets ───────────────────────────
// Runs every time the background starts (idempotent: only events with a selector and no target).
withState((s) => migrateTargets(s)).then(({ result }) => {
  if (result > 0) bgLog('info', `Added a v1 target to ${result} existing event(s)`);
}).catch(() => { /* storage not ready: next start */ });
