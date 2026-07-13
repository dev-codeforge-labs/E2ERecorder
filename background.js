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
  const text = typeof msg === 'object' ? JSON.stringify(msg) : String(msg);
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
      const { state } = await withState((s) => {
        s.isRecording = true;
        s.initialUrl = message.initialUrl || '';
        if (tabId) {
          s.tabs[tabId] = { role: 'primary', url: message.initialUrl || '' };
        }
        if (message.initialUrl) {
          s.events.push({
            id: crypto.randomUUID(),
            type: 'navigate',
            url: message.initialUrl,
            tabId,
            frameId: 0,
            frameChain: [],
            timestamp: Date.now()
          });
        }
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      bgLog('info', `Recording started: ${message.initialUrl || '(no url)'} tab=${tabId}`);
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
        if (ev) ev.selector = message.selector;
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

    // ── Accept a suggested assertion ──
    case 'ACCEPT_ASSERTION': {
      const { state } = await withState((s) => {
        const assertion = s.suggestedAssertions.find(a => a.id === message.assertionId);
        if (assertion) assertion.accepted = true;
      });
      await broadcast({ type: 'STATE_UPDATED', state });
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
          id: message.assertion.id || crypto.randomUUID(),
          accepted: null
        };
        s.suggestedAssertions.push(assertion);
      });
      await broadcast({ type: 'STATE_UPDATED', state });
      return { ok: true };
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
                sendProgress(event.id, 'fail', resp && resp.error);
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
async function recordNavigation(tabId, url) {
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
