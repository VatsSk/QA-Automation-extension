'use strict';

// ── State ─────────────────────────────────────────────────────────────────────
let state = {
  compName: 'New Component',
  compDesc: '',
  defaultWait: 5,
  steps: [],
  isRecording: false,
  isPaused: false,
  isVerificationMode: false,
  isHoverCaptureMode: false,
  isTooltipCaptureMode: false,
  targetTabId: null,
  projectId: null,
  compModuleId: null,
  compId: null,
  createdBy: null,
  loginUrl: null,
  authToken: null
};

let undoStack = [];
let redoStack = [];
let _captureInsertIndex = null; // null = append mode, number = insert-at-index mode

// ── DOM Elements ──────────────────────────────────────────────────────────────
const els = {
  compName: document.getElementById('component-name'),
  recordingStatus: document.getElementById('recording-status'),
  stepCount: document.getElementById('step-count'),
  defaultWait: document.getElementById('default-wait-input'),
  verificationBanner: document.getElementById('verification-banner'),
  timelineSteps: document.getElementById('timeline-steps'),
  emptyState: document.getElementById('empty-state'),
  btnUndo: document.getElementById('btn-undo'),
  btnRedo: document.getElementById('btn-redo'),
  btnPause: document.getElementById('btn-pause'),
  btnResume: document.getElementById('btn-resume'),
  btnFinish: document.getElementById('btn-finish'),
  btnCancel: document.getElementById('btn-cancel'),
  btnHoverCapture: document.getElementById('btn-hover-capture'),
  btnTooltipCapture: document.getElementById('btn-tooltip-capture'),
  btnCaptureUrl: document.getElementById('btn-capture-url'),
  hoverBanner: document.getElementById('hover-banner'),
  tooltipBanner: document.getElementById('tooltip-banner'),
  autosaveStatus: document.getElementById('autosave-status')
};

// ── Init ──────────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  const params = new URLSearchParams(location.search);
  state.targetTabId = parseInt(params.get('tabId')) || null;

  bindGlobalEvents();
  await loadSession();

  // Wait for background service to initialize and determine targetTabId
  await new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'POPUP_INIT' }, (res) => {
      if (res?.tabId && !state.targetTabId) state.targetTabId = res.tabId;
      
      // Restore state from background if available
      if (res?.recordingState) {
        state.isRecording = res.recordingState.isRecording;
        state.isPaused = res.recordingState.isPaused;
        state.isVerificationMode = res.recordingState.isVerification;
        state.isHoverCaptureMode = res.recordingState.isHoverCapture;
        state.isTooltipCaptureMode = res.recordingState.isTooltipCapture || false;
      }
      resolve();
    });
  });

  // Start recording immediately if we're not already recording
  if (!state.isRecording) {
    startRecording();
  } else {
    // If we are already in verification mode, ensure the UI reflects it
    if (state.isVerificationMode) {
      els.verificationBanner.classList.remove('hidden');
      els.btnFinish.disabled = true;
    }
  }

  // Process any messages queued while the popup was closed
  chrome.runtime.sendMessage({ type: 'GET_PENDING_MESSAGES' }, (res) => {
    if (res && res.messages) {
      res.messages.forEach(msg => {
        handleIncomingMessage(msg);
      });
    }
  });

  render();
});

async function loadSession() {
  const data = await chrome.storage.local.get(['projectId', 'compModuleId', 'compId', 'existingComponent', 'compName', 'compDesc', 'createdBy', 'url', 'authToken', 'component_draft']);
  console.log("[UI] Loaded session data from storage:", data);
  console.log("[UI] compModuleId from storage:", data.compModuleId);
  state.projectId = data.projectId;
  state.compModuleId = data.compModuleId;
  state.compId = data.compId;
  state.createdBy = data.createdBy;
  state.loginUrl = data.url;
  state.authToken = data.authToken;
  state.compDesc = data.compDesc || '';
  const initialCompName = data.compName || 'New Component';

  // If a local draft exists for this same project/module, restore it
  const draft = data.component_draft;
  if (
    draft &&
    draft.projectId === data.projectId &&
    draft.compModuleId === data.compModuleId
  ) {
    state.compName = draft.compName || initialCompName;
    state.defaultWait = draft.defaultWait ?? 5;
    state.steps = draft.steps || [];
    state.compId = draft.compId || data.compId;
    return; // draft wins — don't overwrite with existingComponent
  }

  if (data.existingComponent) {
    state.compName = data.existingComponent.name || 'Edit Component';
    state.defaultWait = data.existingComponent.defaultWait ? (data.existingComponent.defaultWait / 1000) : 5;
    const backendSteps = data.existingComponent.flowSteps || data.existingComponent.flowStep || data.existingComponent.steps || [];
    state.steps = backendSteps.map(mapBackendStepToLocal);
  } else {
    // New component: add default navigate step
    state.compName = initialCompName;
    state.steps = [];
    if (state.loginUrl) {
      state.steps.push({
        id: Date.now().toString() + Math.random().toString(36).substr(2, 5),
        type: 'navigate',
        selector: '',
        value: state.loginUrl,
        advanced: { overrideWait: '', retryCount: 0, continueOnFailure: false, captureScreenshot: true }
      });
    }
  }
}

// ── Listeners ─────────────────────────────────────────────────────────────────
let messageCounter = 0;

// Open a persistent port to the service worker so messages are delivered
// reliably even when the side panel doesn't have focus.
const panelPort = chrome.runtime.connect({ name: 'qa-panel' });
panelPort.onMessage.addListener(handleIncomingMessage);

// Keep the old onMessage listener as a fallback for non-port messages
chrome.runtime.onMessage.addListener(handleIncomingMessage);

function handleIncomingMessage(msg) {
  // Filter: only process messages meant for this tab's UI
  if (msg._targetTabId && msg._targetTabId !== state.targetTabId) return;

  if (msg.type === 'STEP_RECORDED') {
    messageCounter++;
    console.log(`[Component] Message #${messageCounter} - Received STEP_RECORDED:`, {
      selector: msg.data?.target?.cssSelector,
      action: msg.data?.action,
      timestamp: Date.now()
    });
  } else {
    console.log('[Component] Received message:', msg.type);
  }
  
  if (msg.type === 'STEP_RECORDED') {
    if (state.isRecording && !state.isPaused && !state.isVerificationMode) {
      console.log('[Component] Processing STEP_RECORDED');
      addStepFromCapture(msg.data);
    } else {
      console.log('[Component] Ignoring STEP_RECORDED - not in recording mode');
    }
  } else if (msg.type === 'ELEMENT_CAPTURED') {
    if (state.isVerificationMode) {
      addVerificationStep(msg.data);
    }
  } else if (msg.type === 'TOGGLE_VERIFICATION_MODE') {
    console.log('[Component] Shortcut received: TOGGLE_VERIFICATION_MODE');
    toggleVerificationMode();
  } else if (msg.type === 'TOGGLE_HOVER_MODE') {
    console.log('[Component] Shortcut received: TOGGLE_HOVER_MODE');
    toggleHoverCaptureMode();
  } else if (msg.type === 'TOGGLE_PAUSE_MODE') {
    console.log('[Component] Shortcut received: TOGGLE_PAUSE_MODE, state.isRecording:', state.isRecording, 'isPaused:', state.isPaused);
    if (state.isRecording) {
      state.isPaused ? resumeRecording() : pauseRecording();
    }
  } else if (msg.type === 'TOGGLE_HOVER_MODE_OFF') {
    state.isHoverCaptureMode = false;
    render();
  } else if (msg.type === 'TOGGLE_TOOLTIP_MODE') {
    console.log('[Component] Shortcut received: TOGGLE_TOOLTIP_MODE');
    toggleTooltipCaptureMode();
  } else if (msg.type === 'TOGGLE_TOOLTIP_MODE_OFF') {
    state.isTooltipCaptureMode = false;
    render();
  } else if (msg.type === 'URL_CAPTURED') {
    if (state.isRecording && !state.isPaused) {
      console.log('[Component] Shortcut received: URL_CAPTURED', msg.data.url);
      pushState();
      const step = {
        id: Date.now().toString() + Math.random().toString(36).substr(2, 5),
        type: 'navigate',
        selector: '',
        value: msg.data.url,
        advanced: { overrideWait: '', retryCount: 0, continueOnFailure: false, captureScreenshot: true }
      };
      
      if (_captureInsertIndex !== null) {
        const insertAt = _captureInsertIndex;
        state.steps.splice(insertAt, 0, step);
        _captureInsertIndex = insertAt + 1;
        scheduleAutoSave();
        render();
        scrollToStep(step.id);
      } else {
        state.steps.push(step);
        scheduleAutoSave();
        render();
        scrollToBottom();
      }
    }
  } else if (msg.type === 'TARGET_TAB_CHANGED') {
    const tabActuallyChanged = state.targetTabId !== msg.tabId;
    state.targetTabId = msg.tabId;
    // Only re-send recording commands if the actual target tab switched.
    // Same-tab navigations (refreshes, SPA routes) are handled by the
    // service worker's auto re-injection — no need to double-send.
    if (tabActuallyChanged && state.isRecording && !state.isPaused) {
      chrome.runtime.sendMessage({ type: 'START_RECORDING', tabId: state.targetTabId });
      if (state.isVerificationMode) {
        setTimeout(() => chrome.runtime.sendMessage({ type: 'START_VERIFICATION' }).catch(() => {}), 100);
      }
      if (state.isHoverCaptureMode) {
        setTimeout(() => chrome.runtime.sendMessage({ type: 'START_HOVER_CAPTURE' }).catch(() => {}), 100);
      }
      if (state.isTooltipCaptureMode) {
        setTimeout(() => chrome.runtime.sendMessage({ type: 'START_TOOLTIP_CAPTURE' }).catch(() => {}), 100);
      }
    }
  } else if (msg.type === 'RELOAD_SESSION') {
    loadSession().then(() => {
      startRecording();
      render();
    });
  }
}

// Mock keydown for Ctrl+V globally to enter verification mode
// Also send message to content script to tell it we are in verification mode
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (_captureInsertIndex !== null) { exitInsertMode(); return; }
    if (state.isVerificationMode) { toggleVerificationMode(); return; }
  }
  if (e.altKey && e.shiftKey && e.key.toLowerCase() === 'q') {
    e.preventDefault();
    toggleVerificationMode();
  }
});

// Listen for shortcut commands from the parent ui-injector overlay
window.addEventListener('message', (e) => {
  if (!e.data || e.data.type !== 'QA_SHORTCUT') return;
  switch (e.data.action) {
    case 'TOGGLE_VERIFICATION': toggleVerificationMode(); break;
    case 'TOGGLE_HOVER': toggleHoverCaptureMode(); break;
    case 'TOGGLE_PAUSE': 
      if (state.isRecording) {
        state.isPaused ? resumeRecording() : pauseRecording();
      }
      break;
  }
});

function toggleVerificationMode() {
  state.isVerificationMode = !state.isVerificationMode;
  // Let content script know so it can prevent default clicks and only send ELEMENT_CAPTURED
  if (state.targetTabId) {
    chrome.runtime.sendMessage({
      type: state.isVerificationMode ? 'START_VERIFICATION' : 'STOP_VERIFICATION'
    }).catch(() => {});
  }
  render();
}

function toggleHoverCaptureMode() {
  state.isHoverCaptureMode = !state.isHoverCaptureMode;
  if (state.isHoverCaptureMode && state.isTooltipCaptureMode) {
    state.isTooltipCaptureMode = false;
    chrome.runtime.sendMessage({ type: 'STOP_TOOLTIP_CAPTURE' }).catch(() => {});
  }
  if (state.targetTabId) {
    chrome.runtime.sendMessage({
      type: state.isHoverCaptureMode ? 'START_HOVER_CAPTURE' : 'STOP_HOVER_CAPTURE'
    }).catch(() => {});
  }
  render();
}

function toggleTooltipCaptureMode() {
  state.isTooltipCaptureMode = !state.isTooltipCaptureMode;
  if (state.isTooltipCaptureMode) {
    if (state.isHoverCaptureMode) {
      state.isHoverCaptureMode = false;
      chrome.runtime.sendMessage({ type: 'STOP_HOVER_CAPTURE' }).catch(() => {});
    }
    if (state.isVerificationMode) {
      state.isVerificationMode = false;
      chrome.runtime.sendMessage({ type: 'STOP_VERIFICATION' }).catch(() => {});
    }
  }
  if (state.targetTabId) {
    chrome.runtime.sendMessage({
      type: state.isTooltipCaptureMode ? 'START_TOOLTIP_CAPTURE' : 'STOP_TOOLTIP_CAPTURE'
    }).catch(() => {});
  }
  render();
}

// Notify the parent ui-injector overlay about mode changes for the floating indicator
function notifyParentModes() {
  if (window.parent === window) return; // not in iframe
  try {
    window.parent.postMessage({
      type: 'QA_MODE_CHANGE',
      modes: {
        recording: state.isRecording,
        paused: state.isPaused,
        verification: state.isVerificationMode,
        hover: state.isHoverCaptureMode,
        tooltip: state.isTooltipCaptureMode
      }
    }, '*');
  } catch (_) {}
}

// ── Actions ───────────────────────────────────────────────────────────────────
function pushState() {
  undoStack.push(JSON.stringify(state.steps));
  redoStack = []; // clear redo stack on new action
  scheduleAutoSave();
}

function undo() {
  if (undoStack.length === 0) return;
  redoStack.push(JSON.stringify(state.steps));
  state.steps = JSON.parse(undoStack.pop());
  scheduleAutoSave();
  render();
}

function redo() {
  if (redoStack.length === 0) return;
  undoStack.push(JSON.stringify(state.steps));
  state.steps = JSON.parse(redoStack.pop());
  scheduleAutoSave();
  render();
}

function startRecording() {
  state.isRecording = true;
  state.isPaused = false;
  if (state.targetTabId) {
    chrome.runtime.sendMessage({ type: 'START_RECORDING', tabId: state.targetTabId });
  }
  render();
}

function pauseRecording() {
  state.isPaused = true;
  if (state.targetTabId) {
    chrome.runtime.sendMessage({ type: 'PAUSE_RECORDING', tabId: state.targetTabId });
  }
  render();
}

function resumeRecording() {
  state.isPaused = false;
  if (state.targetTabId) {
    chrome.runtime.sendMessage({ type: 'START_RECORDING', tabId: state.targetTabId });
  }
  render();
}

function stopRecording() {
  state.isRecording = false;
  state.isPaused = false;
  state.isVerificationMode = false;
  state.isHoverCaptureMode = false;
  state.isTooltipCaptureMode = false;
  _captureInsertIndex = null; // exit insert mode
  if (state.targetTabId) {
    chrome.runtime.sendMessage({ type: 'STOP_RECORDING', tabId: state.targetTabId });
  }
  render();
}

// ── UI Utils (Toasts & Modals) ────────────────────────────────────────────────
function showToast(message) {
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => toast.remove(), 4000);
}

function showModal(title, message, onConfirm) {
  const modal = document.getElementById('custom-modal');
  document.getElementById('custom-modal-title').textContent = title;
  document.getElementById('custom-modal-message').textContent = message;
  
  const confirmBtn = document.getElementById('custom-modal-confirm');
  const cancelBtn = document.getElementById('custom-modal-cancel');
  
  const cleanup = () => {
    modal.classList.add('hidden');
    confirmBtn.removeEventListener('click', handleConfirm);
    cancelBtn.removeEventListener('click', handleCancel);
  };
  
  const handleConfirm = () => { cleanup(); onConfirm(); };
  const handleCancel = () => { cleanup(); };
  
  confirmBtn.addEventListener('click', handleConfirm);
  cancelBtn.addEventListener('click', handleCancel);
  
  modal.classList.remove('hidden');
}

// ── Local draft persistence (chrome.storage.local, no API calls) ───────────────
function setAutosaveStatus(cls, message) {
  const el = els.autosaveStatus;
  if (!el) return;
  el.className = `autosave-status ${cls}`;
  el.textContent = message;
}

function persistDraft() {
  const draft = {
    projectId: state.projectId,
    compModuleId: state.compModuleId,
    compId: state.compId,
    compName: state.compName,
    defaultWait: state.defaultWait,
    steps: state.steps
  };
  chrome.storage.local.set({ component_draft: draft });
  setAutosaveStatus('saved', '✓ Draft saved');
}

function clearLocalDraft() {
  chrome.storage.local.remove('component_draft');
  setAutosaveStatus('', '');
}

// ── Debounced auto-save — fires 1s after last change ─────────────────────────
let _autoSaveDebounce = null;
function scheduleAutoSave() {
  setAutosaveStatus('saving', '● Saving…');
  clearTimeout(_autoSaveDebounce);
  _autoSaveDebounce = setTimeout(() => {
    persistDraft();
    _autoSaveDebounce = null;
  }, 1000);
}

// Ensure pending saves are flushed immediately if the Side Panel is closed
window.addEventListener('beforeunload', () => {
  if (_autoSaveDebounce !== null) {
    clearTimeout(_autoSaveDebounce);
    persistDraft();
  }
});

// ── Mappers ───────────────────────────────────────────────────────────────────
function mapLocalStepToBackend(step, index) {
  const actionTypeMap = {
    navigate: 'NAVIGATE', click: 'CLICK', type: 'TYPE', select: 'SELECT',
    checkbox: 'CHECKBOX', upload: 'FILE_UPLOAD', date: 'DATE', hover: 'HOVER', verify: 'VERIFY',
    URL_CHANGE: 'URL_CHANGE'
  };
  const verTypeMap = {
    'Visible': 'VISIBLE', 'Exists': 'EXISTS', 'Image Source': 'IMAGE', 'Alt Text': 'ATTRIBUTE',
    'Value': 'VALUE', 'Enabled': 'ENABLED', 'Disabled': 'DISABLED', 'Checked': 'CHECKED', 'Unchecked': 'UNCHECKED', 'Text Equals': 'TEXT',
    'Tooltip Text': 'TOOLTIP', 'Selected Value': 'SELECTED_VALUE'
  };

  // ── INFO step — documentation only, not executable ────────────────────────
  if (step.type === 'INFO') {
    return {
      stepOrder: index + 1,
      name: `Step ${index + 1}`,
      actionType: 'INFO',
      description: step.description || '',
      isComp: true
    };
  }

  const isVerify = step.type === 'verify';
  const isUrlChange = step.type === 'URL_CHANGE';

  if (isUrlChange) {
    return {
      stepOrder: index + 1,
      name: `Step ${index + 1}`,
      actionType: 'URL_CHANGE',
      url: step.url,
      description: step.description || '',
      wait: step.wait != null ? step.wait : 2000
    };
  }

  return {
    stepOrder: index + 1,
    name: `Step ${index + 1}`,
    actionType: actionTypeMap[step.type] || 'CLICK',
    verificationType: isVerify ? (verTypeMap[step.verificationType] || 'VISIBLE') : null,
    selector: step.selector,
    value: isVerify ? null : step.value,
    expectedValue: isVerify ? step.value : null,
    textSource: step.textSource || null,
    attribute: step.verificationType === 'Alt Text' ? 'alt' : null,
    description: step.description || '',
    overrideWait: !!(step.advanced && step.advanced.overrideWait),
    wait: (step.advanced && step.advanced.overrideWait) ? (parseInt(step.advanced.overrideWait) * 1000) : null,
    retryCount: (step.advanced && parseInt(step.advanced.retryCount)) || 0,
    continueOnFailure: !!(step.advanced && step.advanced.continueOnFailure),
    captureScreenshot: step.advanced ? step.advanced.captureScreenshot : true,
    triggeringElement: step.triggeringElement || null,
    isComp: true
  };
}

function mapBackendStepToLocal(bStep) {
  const localTypeMap = {
    NAVIGATE: 'navigate', CLICK: 'click', TYPE: 'type', SELECT: 'select',
    CHECKBOX: 'checkbox', FILE_UPLOAD: 'upload', DATE: 'date', HOVER: 'hover', VERIFY: 'verify',
    URL_CHANGE: 'URL_CHANGE'
  };
  const localVerMap = {
    VISIBLE: 'Visible', EXISTS: 'Exists', IMAGE: 'Image Source', ATTRIBUTE: 'Alt Text',
    VALUE: 'Value', ENABLED: 'Enabled', DISABLED: 'Disabled', CHECKED: 'Checked', UNCHECKED: 'Unchecked', TEXT: 'Text Equals',
    TOOLTIP: 'Tooltip Text', SELECTED_VALUE: 'Selected Value'
  };

  // ── INFO step — restore documentation step from backend ───────────────────
  if ((bStep.actionType || bStep.type || '').toUpperCase() === 'INFO') {
    return {
      id: Date.now().toString() + Math.random().toString(36).substr(2, 5),
      type: 'INFO',
      description: bStep.description || ''
    };
  }

  if (bStep.actionType === 'URL_CHANGE') {
    return {
      id: Date.now().toString() + Math.random().toString(36).substr(2, 5),
      type: 'URL_CHANGE',
      url: bStep.url || bStep.value,
      wait: bStep.wait != null ? bStep.wait : 2000,
      advanced: {
        overrideWait: bStep.overrideWait ? String((bStep.wait || 0) / 1000) : '',
        retryCount: bStep.retryCount || 0,
        continueOnFailure: bStep.continueOnFailure || false,
        captureScreenshot: bStep.captureScreenshot ?? true
      }
    };
  }

  return {
    id: Date.now().toString() + Math.random().toString(36).substr(2, 5),
    type: localTypeMap[bStep.actionType] || 'click',
    selector: bStep.selector || '',
    verificationType: bStep.actionType === 'VERIFY' ? (localVerMap[bStep.verificationType] || 'Visible') : null,
    value: bStep.actionType === 'VERIFY' ? (bStep.expectedValue || '') : (bStep.value || ''),
    textSource: bStep.textSource || 'text',
    triggeringElement: bStep.triggeringElement || null,
    advanced: {
      overrideWait: bStep.overrideWait ? String((bStep.wait || 0) / 1000) : '',
      retryCount: bStep.retryCount || 0,
      continueOnFailure: bStep.continueOnFailure || false,
      captureScreenshot: bStep.captureScreenshot ?? true
    }
  };
}

// ── Intelligence ──────────────────────────────────────────────────────────────
function mapActionToStepType(data) {
  const tag = (data.target.tag || '').toLowerCase();
  const inputType = (data.target.attributes?.type || '').toLowerCase();
  
  if (data.action === 'navigate') return 'navigate';
  if (data.action === 'URL_CHANGE') return 'URL_CHANGE';
  if (data.action === 'hover') return 'hover';
  if (data.action === 'tooltip_verify') return 'verify';
  if (data.action === 'type' || data.action === 'keydown') return 'type';
  if (tag === 'select' || data.action === 'select') return 'select';
  if (tag === 'input' && (inputType === 'checkbox' || inputType === 'radio' || data.action === 'check')) return 'checkbox';
  if (tag === 'input' && inputType === 'file') return 'upload';
  if (tag === 'input' && (inputType === 'date' || inputType === 'datetime-local')) return 'date';
  
  return 'click'; // default fallback
}

function getSuggestedVerification(elData) {
  const tag = (elData.tag || '').toLowerCase();
  if (tag === 'img') return 'Visible';
  if (tag === 'input' && elData.attributes?.type === 'checkbox') return elData.checked === false ? 'Unchecked' : 'Checked';
  if (tag === 'select') return 'Selected Value';
  
  // Default to Text Equals for inputs, buttons, labels, etc.
  return 'Text Equals';
}

  // Deduplication: track last recorded step
let lastRecordedStep = { selector: '', type: '', value: '', timestamp: 0 };

function addStepFromCapture(data) {
  const type = mapActionToStepType(data);
  const selector = data.target.cssSelector || 'Unknown Element';
  const value = data.value || '';
  
  // Prevent duplicate steps by comparing actual capture time from content script
  const eventTime = data.timestamp || Date.now();
  const timeSinceLastStep = eventTime - lastRecordedStep.timestamp;
  
  const isSystemEvent = type === 'URL_CHANGE';

  // Prevent identical consecutive URL_CHANGE steps
  const lastStep = state.steps.length > 0 ? state.steps[state.steps.length - 1] : null;
  if (type === 'URL_CHANGE' && lastStep && lastStep.type === 'URL_CHANGE' && lastStep.url === value) {
    console.log('[Component] Duplicate URL_CHANGE step ignored:', value);
    return;
  }
  
  const isDuplicate = 
    !isSystemEvent &&
    (timeSinceLastStep < 400 || 
    (
      lastRecordedStep.selector === selector &&
      lastRecordedStep.type === type &&
      lastRecordedStep.value === value &&
      timeSinceLastStep < 1000
    ));
  
  if (isDuplicate) {
    console.log('[Component] Duplicate step ignored:', { 
      type, 
      selector, 
      value,
      timeSinceLastStep 
    });
    return;
  }
  
  console.log('[Component] Adding step:', { type, selector, value });
  
  // Update last recorded step (only for real user actions, not synthetic events)
  if (!isSystemEvent) {
    lastRecordedStep = { selector, type, value, timestamp: eventTime };
  }
  
  const step = {
    id: Date.now().toString() + Math.random().toString(36).substr(2, 5),
    type: type,
    selector: selector,
    value: value,
    advanced: { overrideWait: '', retryCount: 0, continueOnFailure: false, captureScreenshot: true }
  };

  if (data.action === 'tooltip_verify') {
    step.verificationType = 'Tooltip Text';
    step.selector = data.tooltipLocator || selector;
    step.triggeringElement = data.triggeringElement || '';
    step.textSource = 'text';
  }

  if (type === 'URL_CHANGE') {
    step.url = value;
    step.wait = parseInt(state.urlChangeWait, 10) || 2000;
    delete step.tabRef;
  }
  
  pushState();
  if (_captureInsertIndex !== null) {
    const insertAt = _captureInsertIndex;
    state.steps.splice(insertAt, 0, step);
    _captureInsertIndex = insertAt + 1; // next capture goes right after this one
    scheduleAutoSave();
    render();
    scrollToStep(step.id);
  } else {
    state.steps.push(step);
    scheduleAutoSave();
    render();
    scrollToBottom();
  }
}

function addVerificationStep(elData) {
  const selector = elData.cssSelector || 'Unknown Element';
  const verType = getSuggestedVerification(elData);
  let expectedValue = '';
  let textSource = 'text';
  if (verType === 'Text Equals') {
    if (elData.value) {
      expectedValue = elData.value;
      textSource = 'value';
    } else if (elData.text) {
      expectedValue = elData.text;
      textSource = 'text';
    } else if (elData.placeholder) {
      expectedValue = elData.placeholder;
      textSource = 'placeholder';
    }
  } else if (['Value', 'Selected Value', 'Image Source', 'Alt Text'].includes(verType)) {
    expectedValue = elData.value || elData.text || '';
  }
  
  const eventTime = elData.timestamp || Date.now();
  const timeSinceLastStep = eventTime - lastRecordedStep.timestamp;
  const isDuplicate = 
    timeSinceLastStep < 400 || 
    (
      lastRecordedStep.selector === selector &&
      lastRecordedStep.type === 'verify' &&
      lastRecordedStep.verificationType === verType &&
      lastRecordedStep.value === expectedValue &&
      timeSinceLastStep < 1000
    );
    
  if (isDuplicate) return;
  
  lastRecordedStep = { selector, type: 'verify', verificationType: verType, value: expectedValue, timestamp: eventTime, textSource };
  
  const step = {
    id: Date.now().toString() + Math.random().toString(36).substr(2, 5),
    type: 'verify',
    selector: selector,
    verificationType: verType,
    value: expectedValue,
    textSource: textSource,
    advanced: { overrideWait: '', retryCount: 0, continueOnFailure: false, captureScreenshot: true }
  };
  
  pushState();
  if (_captureInsertIndex !== null) {
    const insertAt = _captureInsertIndex;
    state.steps.splice(insertAt, 0, step);
    _captureInsertIndex = insertAt + 1;
    scheduleAutoSave();
    render();
    scrollToStep(step.id);
  } else {
    state.steps.push(step);
    scheduleAutoSave();
    render();
    scrollToBottom();
  }
}

function scrollToBottom() {
  setTimeout(() => {
    const container = document.getElementById('timeline-container');
    if (container) {
      container.scrollTop = container.scrollHeight;
    }
  }, 50);
}

function scrollToStep(stepId) {
  if (!stepId) return;
  setTimeout(() => {
    const container = document.getElementById('timeline-container');
    if (!container) return;

    const isLastStep = state.steps.length > 0 && state.steps[state.steps.length - 1].id === stepId;
    if (isLastStep) {
      container.scrollTop = container.scrollHeight;
      return;
    }

    const card = els.timelineSteps ? els.timelineSteps.querySelector(`[data-id="${stepId}"]`) : null;
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, 60);
}

// ── Rendering ─────────────────────────────────────────────────────────────────
function render() {
  const container = document.getElementById('timeline-container');
  const prevScrollTop = container ? container.scrollTop : 0;
  els.compName.value = state.compName;
  els.stepCount.textContent = `${state.steps.length} Steps Recorded`;
  els.defaultWait.value = state.defaultWait;
  
  if (state.steps.length === 0) {
    els.emptyState.classList.remove('hidden');
    els.timelineSteps.innerHTML = '';
    // Show a single inserter even when empty
    els.timelineSteps.appendChild(createInserterRow(0));
  } else {
    els.emptyState.classList.add('hidden');
    els.timelineSteps.innerHTML = '';
    // Inserter before the first step
    els.timelineSteps.appendChild(createInserterRow(0));
    state.steps.forEach((step, index) => {
      els.timelineSteps.appendChild(createStepCard(step, index));
      // Inserter after every step
      els.timelineSteps.appendChild(createInserterRow(index + 1));
    });
  }

  els.btnUndo.disabled = undoStack.length === 0;
  els.btnRedo.disabled = redoStack.length === 0;
  
  if (!state.isRecording) {
    els.recordingStatus.classList.remove('recording');
    els.recordingStatus.querySelector('.status-text').textContent = 'Finished';
    els.recordingStatus.querySelector('.status-dot').style.display = 'none';
    els.btnPause.classList.add('hidden');
    els.btnResume.classList.add('hidden');
    els.btnFinish.disabled = true;
    els.btnHoverCapture.disabled = true;
    if (els.btnTooltipCapture) els.btnTooltipCapture.disabled = true;
    els.btnCaptureUrl.disabled = true;
  } else if (state.isPaused) {
    els.recordingStatus.classList.remove('recording');
    els.recordingStatus.querySelector('.status-text').textContent = 'Paused';
    els.recordingStatus.querySelector('.status-dot').style.display = 'none';
    els.btnPause.classList.add('hidden');
    els.btnResume.classList.remove('hidden');
    els.btnFinish.disabled = false;
    els.btnHoverCapture.disabled = true;
    if (els.btnTooltipCapture) els.btnTooltipCapture.disabled = true;
    els.btnCaptureUrl.disabled = true;
  } else {
    els.recordingStatus.classList.add('recording');
    els.recordingStatus.querySelector('.status-text').textContent = 'Recording';
    els.recordingStatus.querySelector('.status-dot').style.display = 'inline';
    els.btnPause.classList.remove('hidden');
    els.btnResume.classList.add('hidden');
    els.btnFinish.disabled = false;
    els.btnHoverCapture.disabled = false;
    if (els.btnTooltipCapture) els.btnTooltipCapture.disabled = false;
    els.btnCaptureUrl.disabled = false;
  }
  
  if (state.isVerificationMode) {
    els.verificationBanner.classList.remove('hidden');
  } else {
    els.verificationBanner.classList.add('hidden');
  }
  
  if (state.isHoverCaptureMode) {
    els.hoverBanner.classList.remove('hidden');
  } else {
    els.hoverBanner.classList.add('hidden');
  }

  if (els.tooltipBanner) {
    if (state.isTooltipCaptureMode) {
      els.tooltipBanner.classList.remove('hidden');
    } else {
      els.tooltipBanner.classList.add('hidden');
    }
  }

  // Notify parent overlay about mode state for floating indicator
  notifyParentModes();
  if (container && prevScrollTop > 0) {
    container.scrollTo({ top: prevScrollTop, behavior: 'instant' });
    requestAnimationFrame(() => {
      container.scrollTo({ top: prevScrollTop, behavior: 'instant' });
    });
  }
}

function getStepConfig(type) {
  const configs = {
    navigate: { icon: '🌐', title: 'Open URL' },
    type:     { icon: '⌨️', title: 'Type' },
    select:   { icon: '📋', title: 'Select' },
    checkbox: { icon: '☑',  title: 'Checkbox' },
    click:    { icon: '🖱', title: 'Click' },
    hover:    { icon: '🖐', title: 'Hover' },
    upload:   { icon: '📂', title: 'Upload' },
    date:     { icon: '📅', title: 'Date Picker' },
    verify:   { icon: '🔍', title: 'Verify' },
    wait:     { icon: '⏳', title: 'Wait' },
    URL_CHANGE: { icon: '🔗', title: 'URL Changed' }
    // NOTE: INFO is NOT in this map — it has its own dedicated renderer (createInfoStepCard)
  };
  return configs[type] || { icon: '⚡', title: 'Action' };
}

// ── Step Inserter ─────────────────────────────────────────────────────────────
// Creates the thin row between steps with the + button.
// Clicking immediately starts page-capture at that index — no panel/modal.
function createInserterRow(atIndex) {
  const row = document.createElement('div');
  row.className = 'step-inserter';
  const isActive = _captureInsertIndex !== null && _captureInsertIndex === atIndex;
  row.innerHTML = `
    <div class="inserter-line"></div>
    <button class="inserter-btn${isActive ? ' active' : ''}" title="Capture step from page here">
      ${isActive ? '●' : '+'}
    </button>
    <div class="inserter-line"></div>
  `;
  row.querySelector('.inserter-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    captureNextAt(atIndex);
  });

  // ⓘ Information button — inserts an INFO step without touching recording state
  const infoBtn = document.createElement('button');
  infoBtn.className = 'inserter-info-btn';
  infoBtn.title = 'Add a documentation/context step (not executed)';
  infoBtn.innerHTML = 'ⓘ&nbsp;Info';
  infoBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    showInfoDialog({
      title: 'Add Test Information',
      confirmLabel: 'Add Information',
      initialValue: '',
      atIndex: atIndex
    }, (text) => {
      pushState();
      const step = {
        id: Date.now().toString() + Math.random().toString(36).substr(2, 5),
        type: 'INFO',
        description: text
      };
      state.steps.splice(atIndex, 0, step);
      _captureInsertIndex = atIndex + 1;
      scheduleAutoSave();
      render();
      scrollToStep(step.id);
    });
  });
  row.appendChild(infoBtn);

  return row;
}

// ── Capture-insert mode ───────────────────────────────────────────────────────
// _captureInsertIndex: null = normal append mode, number = insert-at mode

function captureNextAt(index) {
  if (_captureInsertIndex === index) {
    exitInsertMode();
    return;
  }
  _captureInsertIndex = index;
  // Ensure recording is running so the page captures the next action
  if (!state.isRecording || state.isPaused) {
    state.isRecording = true;
    state.isPaused = false;
    if (state.targetTabId) {
      chrome.runtime.sendMessage({ type: 'START_RECORDING', tabId: state.targetTabId });
    }
  }
  // Show the active inserter highlight
  render();
}

function exitInsertMode() {
  _captureInsertIndex = null;
  render();
}


function createFieldRow(label, inputHtml) {
  const row = document.createElement('div');
  row.className = 'step-field-row';
  row.innerHTML = `<div class="step-field-label">${label}</div>${inputHtml}`;
  return row;
}

function createStepCard(step, index) {
  // ── INFO steps get their own dedicated card — not the executable step UI ──
  if (step.type === 'INFO') {
    return createInfoStepCard(step, index);
  }

  const card = document.createElement('div');
  card.className = 'step-card';
  card.dataset.id = step.id;
  card.dataset.type = step.type;
  card.draggable = true;

  const config = getStepConfig(step.type);
  
  card.innerHTML = `
    <div class="step-number">${index + 1}</div>
    <div class="step-content">
      <div class="step-header">
        <div class="step-title-wrap">
          <span class="step-icon">${config.icon}</span>
          <span class="step-title">${config.title}</span>
        </div>
        <div class="step-actions">
          <button class="step-action-btn copy" title="Duplicate">📋</button>
          <button class="step-action-btn delete" title="Delete">🗑</button>
        </div>
      </div>
      <div class="step-body"></div>
      <div class="step-advanced">
        <div style="padding: 0 12px 12px 12px;">
          <button class="advanced-toggle">⚙ Advanced <span>▼</span></button>
          <div class="advanced-content">
            <div class="adv-row">
              <span class="adv-label">Override Wait (sec)</span>
              <input type="number" class="adv-input override-wait" value="${step.advanced.overrideWait}" min="0" placeholder="Auto">
            </div>
            <div class="adv-row">
              <span class="adv-label">Retry Count</span>
              <input type="number" class="adv-input retry-count" value="${step.advanced.retryCount}" min="0">
            </div>
            <div class="adv-row">
              <span class="adv-label">Continue on Failure</span>
              <label class="toggle-switch">
                <input type="checkbox" class="continue-fail" ${step.advanced.continueOnFailure ? 'checked' : ''}>
                <span class="slider"></span>
              </label>
            </div>
            <div class="adv-row">
              <span class="adv-label">Capture Screenshot</span>
              <label class="toggle-switch">
                <input type="checkbox" class="capture-screen" ${step.advanced.captureScreenshot ? 'checked' : ''}>
                <span class="slider"></span>
              </label>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
  
  const body = card.querySelector('.step-body');
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  
  if (step.type === 'URL_CHANGE') {
    body.appendChild(createFieldRow('URL', `<input type="text" class="step-input value-update" data-field="url" value="${esc(step.url)}">`));
    body.appendChild(createFieldRow('Wait (ms)', `<input type="number" class="step-input value-update" data-field="wait" value="${step.wait}">`));
  } else if (step.type === 'navigate') {
    body.appendChild(createFieldRow('URL', `<input type="text" class="step-input value-update" data-field="value" value="${esc(step.value)}">`));
  } else {
    body.appendChild(createFieldRow('Selector', `<input type="text" class="step-input value-update" data-field="selector" value="${esc(step.selector)}">`));
  }
  
  if (step.type === 'type' || step.type === 'select') {
    body.appendChild(createFieldRow('Value', `<input type="text" class="step-input value-update" data-field="value" value="${esc(step.value)}">`));
  } else if (step.type === 'checkbox') {
    body.appendChild(createFieldRow('State', `
      <select class="step-input value-update" data-field="value">
        <option value="Checked" ${step.value === 'Checked' || step.value === true ? 'selected' : ''}>☑ Checked</option>
        <option value="Unchecked" ${step.value === 'Unchecked' || step.value === false ? 'selected' : ''}>☐ Unchecked</option>
      </select>
    `));
  } else if (step.type === 'verify') {
    body.appendChild(createFieldRow('Type', `
      <select class="step-input value-update" data-field="verificationType">
        ${['Visible', 'Exists', 'Image Source', 'Alt Text', 'Value', 'Enabled', 'Disabled', 'Checked', 'Unchecked', 'Selected Value', 'Text Equals', 'Tooltip Text']
          .map(opt => `<option value="${opt}" ${step.verificationType === opt ? 'selected' : ''}>${opt}</option>`).join('')}
      </select>
    `));
    if (step.verificationType === 'Tooltip Text' || step.triggeringElement) {
      body.appendChild(createFieldRow('Hover Target', `<input type="text" class="step-input value-update" data-field="triggeringElement" value="${esc(step.triggeringElement || '')}" placeholder="Element locator to hover...">`));
    }
    // If text equals or similar, we might need a value field
    if (['Image Source', 'Alt Text', 'Value', 'Text Equals', 'Selected Value', 'Tooltip Text'].includes(step.verificationType)) {
      body.appendChild(createFieldRow('Expected', `<input type="text" class="step-input value-update" data-field="value" value="${esc(step.value)}" placeholder="Expected value...">`));
    }
  } else if (step.type === 'upload') {
    body.appendChild(createFieldRow('File', `<input type="text" class="step-input value-update" data-field="value" value="${esc(step.value)}">`));
  } else if (step.type === 'date') {
    body.appendChild(createFieldRow('Value', `<input type="date" class="step-input value-update" data-field="value" value="${esc(step.value)}">`));
  }

  bindCardEvents(card, step, index);
  return card;
}

function bindCardEvents(card, step, index) {
  // Advanced Toggle
  const toggleBtn = card.querySelector('.advanced-toggle');
  const advContent = card.querySelector('.advanced-content');
  toggleBtn.addEventListener('click', () => {
    const isExpanded = advContent.classList.contains('expanded');
    if (isExpanded) {
      advContent.classList.remove('expanded');
      toggleBtn.innerHTML = '⚙ Advanced <span>▼</span>';
    } else {
      advContent.classList.add('expanded');
      toggleBtn.innerHTML = '⚙ Advanced <span>▲</span>';
    }
  });

  // Action Buttons
  card.querySelector('.delete').addEventListener('click', () => {
    pushState();
    state.steps.splice(index, 1);
    render();
  });
  
  card.querySelector('.copy').addEventListener('click', () => {
    pushState();
    const copy = JSON.parse(JSON.stringify(step));
    copy.id = Date.now().toString() + Math.random().toString(36).substr(2, 5);
    state.steps.splice(index + 1, 0, copy);
    scheduleAutoSave();
    render();
    scrollToStep(copy.id);
  });

  // Value updates
  card.querySelectorAll('.value-update').forEach(input => {
    input.addEventListener('change', (e) => {
      pushState();
      step[e.target.dataset.field] = e.target.value;
      if (e.target.dataset.field === 'verificationType') {
        render(); // re-render to show/hide Expected value field
      }
    });
  });

  // Advanced updates
  card.querySelector('.override-wait').addEventListener('change', (e) => { pushState(); step.advanced.overrideWait = e.target.value; });
  card.querySelector('.retry-count').addEventListener('change', (e) => { pushState(); step.advanced.retryCount = e.target.value; });
  card.querySelector('.continue-fail').addEventListener('change', (e) => { pushState(); step.advanced.continueOnFailure = e.target.checked; });
  card.querySelector('.capture-screen').addEventListener('change', (e) => { pushState(); step.advanced.captureScreenshot = e.target.checked; });

  // Drag and Drop
  card.addEventListener('dragstart', (e) => {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', index);
    card.classList.add('dragging');
  });

  card.addEventListener('dragend', () => card.classList.remove('dragging'));

  card.addEventListener('dragover', (e) => {
    e.preventDefault();
    card.classList.add('drag-over');
  });

  card.addEventListener('dragleave', () => card.classList.remove('drag-over'));

  card.addEventListener('drop', (e) => {
    e.preventDefault();
    card.classList.remove('drag-over');
    const fromIdx = parseInt(e.dataTransfer.getData('text/plain'));
    const toIdx = index;
    if (fromIdx === toIdx) return;
    
    pushState();
    const moved = state.steps.splice(fromIdx, 1)[0];
    state.steps.splice(toIdx, 0, moved);
    render();
  });
}

// ── INFO Step — dedicated card renderer ───────────────────────────────────────
// INFO steps are purely documentary. They:
//   • Do NOT show a step-number circle (they are section separators)
//   • Do NOT show locator/selector/wait/advanced controls
//   • Do NOT use execution status indicators
//   • Are still draggable and fully participate in the steps array
//   • Safely render text via textContent (no XSS risk)
function createInfoStepCard(step, index) {
  const wrapper = document.createElement('div');
  wrapper.className = 'info-step-wrapper';
  wrapper.dataset.id = step.id;
  wrapper.dataset.type = 'INFO';
  wrapper.draggable = true;

  const card = document.createElement('div');
  card.className = 'info-step-card';

  // Header — icon + label + action buttons
  const header = document.createElement('div');
  header.className = 'info-step-header';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'info-step-title-wrap';

  const icon = document.createElement('span');
  icon.className = 'info-step-icon';
  icon.textContent = 'ⓘ';

  const label = document.createElement('span');
  label.className = 'info-step-label';
  label.textContent = 'Test Information';

  titleWrap.appendChild(icon);
  titleWrap.appendChild(label);

  // Action buttons — only edit, duplicate, delete (no locator/debug/run actions)
  const actions = document.createElement('div');
  actions.className = 'info-step-actions';

  const editBtn = document.createElement('button');
  editBtn.className = 'step-action-btn';
  editBtn.title = 'Edit Information';
  editBtn.textContent = '✏️';
  editBtn.addEventListener('click', () => {
    showInfoDialog({
      title: 'Edit Information',
      confirmLabel: 'Save Changes',
      initialValue: step.description || '',
      atIndex: null // editing in-place
    }, (newText) => {
      pushState();
      step.description = newText;
      render();
    });
  });

  const dupBtn = document.createElement('button');
  dupBtn.className = 'step-action-btn';
  dupBtn.title = 'Duplicate';
  dupBtn.textContent = '📋';
  dupBtn.addEventListener('click', () => {
    pushState();
    const copy = { id: Date.now().toString() + Math.random().toString(36).substr(2, 5), type: 'INFO', description: step.description };
    state.steps.splice(index + 1, 0, copy);
    _captureInsertIndex = index + 2;
    scheduleAutoSave();
    render();
    scrollToStep(copy.id);
  });

  const delBtn = document.createElement('button');
  delBtn.className = 'step-action-btn delete';
  delBtn.title = 'Delete';
  delBtn.textContent = '🗑';
  delBtn.addEventListener('click', () => {
    pushState();
    state.steps.splice(index, 1);
    render();
  });

  actions.appendChild(editBtn);
  actions.appendChild(dupBtn);
  actions.appendChild(delBtn);

  header.appendChild(titleWrap);
  header.appendChild(actions);

  // Description — rendered safely via textContent (no innerHTML with user text)
  const desc = document.createElement('div');
  desc.className = 'info-step-description';
  desc.textContent = step.description || '';

  
  card.appendChild(header);
  card.appendChild(desc);
  wrapper.appendChild(card);


  // Drag-and-drop — INFO participates in reordering like any other step
  wrapper.addEventListener('dragstart', (e) => {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', index);
    wrapper.style.opacity = '0.5';
  });
  wrapper.addEventListener('dragend', () => { wrapper.style.opacity = ''; });
  wrapper.addEventListener('dragover', (e) => {
    e.preventDefault();
    wrapper.style.borderTop = '2px dashed var(--step-info)';
  });
  wrapper.addEventListener('dragleave', () => { wrapper.style.borderTop = ''; });
  wrapper.addEventListener('drop', (e) => {
    e.preventDefault();
    wrapper.style.borderTop = '';
    const fromIdx = parseInt(e.dataTransfer.getData('text/plain'));
    const toIdx = index;
    if (fromIdx === toIdx) return;
    pushState();
    const moved = state.steps.splice(fromIdx, 1)[0];
    state.steps.splice(toIdx, 0, moved);
    render();
  });

  return wrapper;
}

// ── INFO Dialog — add or edit an INFO step ────────────────────────────────────
// Opens a modal with a multiline textarea. Text is trimmed before saving.
// Empty submissions are rejected (confirm button is disabled when textarea is empty).
// User text is NEVER set via innerHTML — only via textContent/value (XSS safe).
function showInfoDialog({ title, confirmLabel, initialValue, atIndex }, onConfirm) {
  // Create overlay
  const overlay = document.createElement('div');
  overlay.className = 'info-dialog-overlay';

  const dialog = document.createElement('div');
  dialog.className = 'info-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');

  // Header
  const headerEl = document.createElement('div');
  headerEl.className = 'info-dialog-header';

  const iconEl = document.createElement('span');
  iconEl.className = 'info-dialog-icon';
  iconEl.textContent = 'ⓘ';

  const titleEl = document.createElement('span');
  titleEl.className = 'info-dialog-title';
  titleEl.textContent = title;

  headerEl.appendChild(iconEl);
  headerEl.appendChild(titleEl);

  // Hint
  const hint = document.createElement('p');
  hint.className = 'info-dialog-hint';
  hint.textContent = 'Add context or notes for the following test steps. This will not be executed.';

  // Textarea — user input, safely read back via .value
  const textarea = document.createElement('textarea');
  textarea.className = 'info-dialog-textarea';
  textarea.placeholder = 'Add context for the following test steps…\n\nExample: We are now testing login through the Root Manager account.';
  textarea.value = initialValue || '';
  textarea.rows = 6;

  // Footer buttons
  const footerEl = document.createElement('div');
  footerEl.className = 'info-dialog-footer';

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'info-dialog-cancel';
  cancelBtn.textContent = 'Cancel';

  const confirmBtn = document.createElement('button');
  confirmBtn.className = 'info-dialog-confirm';
  confirmBtn.textContent = confirmLabel || 'Add Information';
  confirmBtn.disabled = (textarea.value.trim() === '');

  // Enable/disable confirm based on content
  textarea.addEventListener('input', () => {
    confirmBtn.disabled = (textarea.value.trim() === '');
  });

  const close = () => overlay.remove();

  cancelBtn.addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

  confirmBtn.addEventListener('click', () => {
    const text = textarea.value.trim();
    if (!text) return;
    close();
    onConfirm(text);
  });

  // Keyboard: Enter in textarea should not accidentally submit; Escape closes
  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); }
  });

  footerEl.appendChild(cancelBtn);
  footerEl.appendChild(confirmBtn);

  dialog.appendChild(headerEl);
  dialog.appendChild(hint);
  dialog.appendChild(textarea);
  dialog.appendChild(footerEl);
  overlay.appendChild(dialog);
  document.body.appendChild(overlay);

  // Focus textarea after mount for accessibility
  requestAnimationFrame(() => textarea.focus());
}

function bindGlobalEvents() {
  els.compName.addEventListener('change', (e) => { state.compName = e.target.value; scheduleAutoSave(); });
  els.defaultWait.addEventListener('change', (e) => { state.defaultWait = e.target.value; scheduleAutoSave(); });
  
  els.btnUndo.addEventListener('click', undo);
  els.btnRedo.addEventListener('click', redo);
  els.btnPause.addEventListener('click', pauseRecording);
  els.btnResume.addEventListener('click', resumeRecording);
  
  document.addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && (e.code === 'KeyC' || e.key.toLowerCase() === 'c')) {
      e.preventDefault();
      els.btnCaptureUrl.click();
    }
  });
  
  els.btnCaptureUrl.addEventListener('click', () => {
    if (!state.isRecording || state.isPaused) return;
    if (state.targetTabId) {
      chrome.tabs.get(state.targetTabId, (tab) => {
        if (tab && tab.url) {
          pushState();
          const step = {
            id: Date.now().toString() + Math.random().toString(36).substr(2, 5),
            type: 'navigate',
            selector: '',
            value: tab.url,
            advanced: { overrideWait: '', retryCount: 0, continueOnFailure: false, captureScreenshot: true }
          };
          if (_captureInsertIndex !== null) {
            const insertAt = _captureInsertIndex;
            state.steps.splice(insertAt, 0, step);
            _captureInsertIndex = insertAt + 1;
            scheduleAutoSave();
            render();
            scrollToStep(step.id);
          } else {
            state.steps.push(step);
            scheduleAutoSave();
            render();
            scrollToBottom();
          }
          showToast('Captured URL');
        }
      });
    }
  });

  els.btnFinish.addEventListener('click', async () => {
    stopRecording();
    els.btnFinish.disabled = true;
    els.btnFinish.textContent = 'Saving...';

    try {
      console.log("[UI] Preparing to save payload. state.compModuleId =", state.compModuleId);
      const payload = {
        projectId: state.projectId,
        compModuleId: state.compModuleId,
        moduleId: state.compModuleId, // Sending both in case the backend DTO expects moduleId
        createdBy: state.createdBy,
        name: state.compName,
        description: state.compDesc || 'Recorded Component',
        steps: state.steps.map(mapLocalStepToBackend)
      };

      if (state.compId) {
        await window.components.updateComponent(state.compId, payload, state.authToken);
      } else {
        await window.components.createComponent(payload, state.authToken);
      }
      clearLocalDraft();  // wipe local draft after successful API save
      if (window.parent !== window) {
        window.parent.postMessage({ type: 'QA_CLOSE' }, '*');
      } else {
        window.close();
      }
    } catch (err) {
      showToast('Failed to save component: ' + err.message);
      els.btnFinish.disabled = false;
      els.btnFinish.textContent = 'Finish';
    }
  });
  
  els.btnCancel.addEventListener('click', () => {
    showModal('Cancel Recording', 'Are you sure you want to cancel and clear all steps?', () => {
      clearLocalDraft();  // wipe local draft on cancel too
      state.steps = [];
      undoStack = [];
      redoStack = [];
      stopRecording();
      if (window.parent !== window) {
        window.parent.postMessage({ type: 'QA_CLOSE' }, '*');
      } else {
        window.close();
      }
    });
  });

  els.btnHoverCapture.addEventListener('click', toggleHoverCaptureMode);
if (els.btnTooltipCapture) {
  els.btnTooltipCapture.addEventListener('click', toggleTooltipCaptureMode);
}
}
