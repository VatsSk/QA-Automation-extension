// ─── overlay.js ──────────────────────────────────────────────────────────────
// Manages the visual highlight ring and rich tooltip during element capture.
// Works for captureMode: 'LOCATOR' | 'VALUE' | 'BOTH'

(function () {
  'use strict';

  // ── Re-injection safe: clean up previous instance before initializing ──────
  // When Chrome re-injects scripts (after navigation, SW restart, etc.),
  // the old script is dead but its flag survives. Instead of blocking
  // re-initialization, we clean up the old instance and start fresh.
  if (window.__qaOverlayCleanup) {
    try { window.__qaOverlayCleanup(); } catch (_) {}
  }
  window.__qaOverlayLoaded = true;

  let active = false;
  let captureMode = 'BOTH';
  let captureCallback = null;
  let lastTarget = null;
  
  // Smart Flow State
  let smartRecording = false;
  let smartPaused = false;
  let smartVerification = false;
  let smartHoverCapture = false;
  let smartTooltipCapture = false;
  let bannerTimeout = null;

  // Tooltip Capture Timing & State
  const TOOLTIP_HOVER_DWELL_MS = 250;
  const TOOLTIP_DETECT_WINDOW_MS = 1500;
  let tooltipDwellTimer = null;
  let tooltipWindowTimer = null;
  let tooltipObserver = null;
  let tooltipCandidate = null;
  let currentTooltipHoverEl = null;

  // ── DOM elements ──────────────────────────────────────────────────────────
  const highlight = document.createElement('div');
  highlight.id = 'qa-overlay-highlight';
  highlight.style.display = 'none';

  const tooltip = document.createElement('div');
  tooltip.id = 'qa-tooltip';
  tooltip.style.display = 'none';

  const banner = document.createElement('div');
  banner.id = 'qa-capture-banner';
  banner.style.display = 'none';

  document.documentElement.appendChild(highlight);
  document.documentElement.appendChild(tooltip);
  document.documentElement.appendChild(banner);

  // ── Public API ────────────────────────────────────────────────────────────
  window.QAOverlay = {
    start(mode, callback) {
      captureMode = mode || 'BOTH';
      captureCallback = callback;
      active = true;

      document.body.classList.add('qa-capturing');
      highlight.className = `capture-${captureMode.toLowerCase()}`;
      highlight.style.display = 'block';
      tooltip.style.display = 'none';
      banner.style.display = 'none';
      banner.className = `mode-${captureMode.toLowerCase()}`;

      const modeLabel = captureMode === 'BOTH'
        ? '🎯 Click any element to capture Locator + Value'
        : captureMode === 'LOCATOR'
          ? '🎯 Click any element to capture Locator'
          : '📋 Click any element to capture Value';

      banner.innerHTML = `${modeLabel} &nbsp;·&nbsp; <kbd>Esc</kbd> to cancel`;

      document.addEventListener('mouseover', onMouseOver, true);
      document.addEventListener('mouseout', onMouseOut, true);
      document.addEventListener('mousedown', onClick, true);
      document.addEventListener('click', onClick, true);
      document.addEventListener('keydown', onKeyDown, true);
    },

    stop() {
      active = false;
      captureCallback = null;
      cleanup();
    },

    handleSmartCommand(command) {
      switch (command) {
        case 'START_RECORDING':
          smartRecording = true;
          smartPaused = false;
          highlight.className = 'capture-smart';
          highlight.style.display = 'block';
          document.addEventListener('mouseover', onSmartMouseOver, true);
          document.addEventListener('mouseout', onSmartMouseOut, true);
          bindSmartListeners();
          updateSmartBanner();
          break;
        case 'STOP_RECORDING':
          smartRecording = false;
          smartPaused = false;
          smartVerification = false;
          smartHoverCapture = false;
          smartTooltipCapture = false;
          clearTooltipDetection();
          unbindSmartListeners();
          document.removeEventListener('mouseover', onSmartMouseOver, true);
          document.removeEventListener('mouseout', onSmartMouseOut, true);
          highlight.style.display = 'none';
          tooltip.style.display = 'none';
          banner.style.display = 'none';
          cleanup();
          break;
        case 'PAUSE_RECORDING':
          smartPaused = true;
          highlight.style.display = 'none';
          tooltip.style.display = 'none';
          // Unbind ALL smart listeners during pause, not just hover.
          // They will be re-bound cleanly when recording resumes.
          document.removeEventListener('mouseover', onSmartMouseOver, true);
          document.removeEventListener('mouseout', onSmartMouseOut, true);
          unbindSmartListeners();
          updateSmartBanner();
          break;
        case 'START_VERIFICATION':
          smartVerification = true;
          active = true;
          document.body.classList.add('qa-capturing');
          highlight.className = 'capture-locator';
          highlight.style.display = 'block';
          updateSmartBanner();
          break;
        case 'STOP_VERIFICATION':
          smartVerification = false;
          highlight.className = 'capture-smart';
          if (!captureCallback) {
            active = false;
            document.body.classList.remove('qa-capturing');
            tooltip.style.display = 'none';
          }
          updateSmartBanner();
          break;
        case 'START_HOVER_CAPTURE':
          smartHoverCapture = true;
          active = true;
          document.body.classList.add('qa-capturing');
          highlight.className = 'capture-hover';
          highlight.style.display = 'block';
          updateSmartBanner();
          break;
        case 'STOP_HOVER_CAPTURE':
          smartHoverCapture = false;
          highlight.className = 'capture-smart';
          if (!captureCallback && !smartVerification && !smartTooltipCapture) {
            active = false;
            document.body.classList.remove('qa-capturing');
            tooltip.style.display = 'none';
          }
          updateSmartBanner();
          break;
        case 'START_TOOLTIP_CAPTURE':
          smartTooltipCapture = true;
          active = true;
          clearTooltipDetection();
          document.body.classList.add('qa-capturing');
          highlight.className = 'capture-tooltip';
          highlight.style.display = 'block';
          document.addEventListener('mouseover', onSmartMouseOver, true);
          document.addEventListener('mouseout', onSmartMouseOut, true);
          bindSmartListeners();
          updateSmartBanner();
          break;
        case 'STOP_TOOLTIP_CAPTURE':
          smartTooltipCapture = false;
          clearTooltipDetection();
          highlight.className = 'capture-smart';
          if (!captureCallback && !smartVerification && !smartHoverCapture) {
            active = false;
            document.body.classList.remove('qa-capturing');
            tooltip.style.display = 'none';
          }
          updateSmartBanner();
          break;
      }
    }
  };

  function updateSmartBanner() {
    clearTimeout(bannerTimeout);

    if (!smartRecording) {
      banner.style.opacity = '0';
      setTimeout(() => { banner.style.display = 'none'; }, 500);
      return;
    }
    
    banner.style.display = 'block';
    // Force a reflow so the opacity transition triggers if display was just changed
    void banner.offsetWidth;
    banner.style.opacity = '1';
    
    if (smartVerification) {
      banner.className = 'mode-locator';
      banner.innerHTML = `🔍 <b>Verification Mode</b> &nbsp;·&nbsp; Click element to verify &nbsp;·&nbsp; <kbd>Esc</kbd> or <kbd>Alt+Shift+Q</kbd> to exit`;
    } else if (smartHoverCapture) {
      banner.className = 'mode-value';
      banner.innerHTML = `🖐️ <b>Hover Capture Mode</b> &nbsp;·&nbsp; Click element to capture &nbsp;·&nbsp; <kbd>Esc</kbd> or <kbd>Alt+Shift+H</kbd> to exit`;
    } else if (smartTooltipCapture) {
      banner.className = 'mode-locator';
      banner.innerHTML = tooltipCandidate
        ? `💬 <b>Tooltip Detected!</b> "${esc(tooltipCandidate.tooltipText.slice(0, 45))}" &nbsp;·&nbsp; Click element to capture &nbsp;·&nbsp; <kbd>Esc</kbd> to exit`
        : `💬 <b>Tooltip Capture Mode</b> &nbsp;·&nbsp; Hover target briefly, then click to capture &nbsp;·&nbsp; <kbd>Esc</kbd> to exit`;
    } else if (smartPaused) {
      banner.className = 'mode-both';
      banner.innerHTML = `⏸️ <b>Recording Paused</b> &nbsp;·&nbsp; <kbd>Alt+Shift+Y</kbd> to Resume`;
    } else {
      banner.className = 'mode-both';
      banner.innerHTML = `🔴 <b>Recording Active</b> &nbsp;·&nbsp; <kbd>Alt+Shift+Y</kbd> Pause &nbsp;·&nbsp; <kbd>Alt+Shift+Q</kbd> Verify &nbsp;·&nbsp; <kbd>Alt+Shift+H</kbd> Hover &nbsp;·&nbsp; <kbd>Alt+Shift+C</kbd> Capture URL`;
    }
    
    bannerTimeout = setTimeout(() => {
      banner.style.opacity = '0';
      setTimeout(() => {
        if (banner.style.opacity === '0') banner.style.display = 'none';
      }, 500);
    }, 4000);
  }
  // ── Tooltip Capture Helpers ──────────────────────────────────────────────
  function clearTooltipDetection() {
    clearTimeout(tooltipDwellTimer);
    clearTimeout(tooltipWindowTimer);
    tooltipDwellTimer = null;
    tooltipWindowTimer = null;
    if (tooltipObserver) {
      tooltipObserver.disconnect();
      tooltipObserver = null;
    }
    tooltipCandidate = null;
    currentTooltipHoverEl = null;
  }

  function isExtensionOverlayNode(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el === highlight || el === tooltip || el === banner) return true;
    return typeof el.id === 'string' && (el.id.startsWith('qa-ext-') || el.id.startsWith('qa-'));
  }

  function isElementVisibleForTooltip(el) {
    if (!el || el.nodeType !== 1 || isExtensionOverlayNode(el)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const text = (el.innerText || el.textContent || '').trim();
    return text.length > 0;
  }

  function findVisibleTooltipElement(triggerEl) {
    // 1. aria-describedby / aria-labelledby
    const describedBy = triggerEl.getAttribute('aria-describedby') || triggerEl.getAttribute('aria-labelledby');
    if (describedBy) {
      for (const id of describedBy.trim().split(/\s+/)) {
        const ref = document.getElementById(id);
        if (isElementVisibleForTooltip(ref)) return ref;
      }
    }

    // 2. Common tooltip selectors across UI libraries
    const selectors = [
      '[role="tooltip"]',
      '[data-popper-placement]',
      '[data-radix-popper-content-wrapper]',
      '.MuiTooltip-popper',
      '.MuiTooltip-tooltip',
      '.ant-tooltip:not(.ant-tooltip-hidden)',
      '.tippy-box',
      '.tooltip.show',
      '.tooltip.in',
      '.el-tooltip__popper',
      '.p-tooltip'
    ];
    for (const sel of selectors) {
      const nodes = document.querySelectorAll(sel);
      for (const node of nodes) {
        if (node !== triggerEl && isElementVisibleForTooltip(node)) {
          return node;
        }
      }
    }
    return null;
  }

  function getNativeTooltipText(el) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const t = cur.getAttribute('title')
        || cur.getAttribute('data-original-title')
        || cur.getAttribute('data-bs-original-title')
        || cur.getAttribute('data-tooltip');
      if (t && t.trim()) return t.trim();
      cur = cur.parentElement;
    }
    return '';
  }

  function buildTooltipCandidate(targetEl, ttEl, isNative, nativeText) {
    if (!window.LocatorGenerator) return null;
    const triggerLoc = window.LocatorGenerator.generate(targetEl);
    const triggerInfo = window.LocatorGenerator.getElementInfo(targetEl);
    const ttLoc = ttEl ? window.LocatorGenerator.generate(ttEl) : null;
    const tooltipText = isNative
      ? (nativeText || '')
      : ((ttEl.innerText || ttEl.textContent || '').trim());

    return {
      triggerEl: targetEl,
      triggerLocator: triggerLoc.bestLocator,
      triggerInfo,
      tooltipEl: ttEl || null,
      tooltipLocator: ttLoc ? ttLoc.bestLocator : '',
      tooltipText,
      isNative: !!isNative
    };
  }

  function startTooltipObservation(targetEl) {
    if (!smartTooltipCapture || !window.LocatorGenerator) return;

    let dwellElapsed = false;
    let pendingMatch = null;

    const commit = (ttEl, isNative, nativeText) => {
      if (tooltipObserver) {
        tooltipObserver.disconnect();
        tooltipObserver = null;
      }
      clearTimeout(tooltipWindowTimer);
      tooltipWindowTimer = null;
      tooltipCandidate = buildTooltipCandidate(targetEl, ttEl, isNative, nativeText);
      updateSmartBanner();
      if (tooltipCandidate && currentTooltipHoverEl === targetEl && window.LocatorGenerator) {
        renderTooltip(tooltipCandidate.triggerInfo, targetEl.getBoundingClientRect());
      }
    };

    const handleDetected = (ttEl, isNative, nativeText) => {
      if (dwellElapsed) {
        commit(ttEl, isNative, nativeText);
      } else {
        pendingMatch = { ttEl, isNative, nativeText };
      }
    };

    const isLikelyTooltipReveal = (t, m) => {
      if (!t || t === targetEl || targetEl.contains(t) || t.contains(targetEl)) return false;
      if (!isElementVisibleForTooltip(t)) return false;
      const rect = t.getBoundingClientRect();
      if (rect.width > window.innerWidth * 0.85 || rect.height > window.innerHeight * 0.6) return false;

      if (t.getAttribute('role') === 'tooltip' || /tooltip|popper|tippy|popover/i.test(t.className || '') || t.hasAttribute('data-popper-placement')) {
        return true;
      }
      const oldVal = m.oldValue || '';
      if (m.attributeName === 'class' && /\b(hide|hidden|d-none|invisible|collapsed|sr-only)\b/i.test(oldVal)) {
        return true;
      }
      if (m.attributeName === 'style' && /display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0/i.test(oldVal)) {
        return true;
      }
      if (m.attributeName === 'hidden' || m.attributeName === 'aria-hidden' || m.attributeName === 'data-state') {
        return true;
      }
      return false;
    };

    // Start observing immediately (0ms) so synchronous mouseenter class/style toggles (e.g. removing "hide") are never missed
    tooltipObserver = new MutationObserver((mutations) => {
      if (!smartTooltipCapture) return;
      for (const m of mutations) {
        if (m.type === 'childList') {
          for (const node of m.addedNodes) {
            if (node.nodeType !== 1 || isExtensionOverlayNode(node)) continue;
            const tt = (node.matches && node.matches('[role="tooltip"]') ? node : node.querySelector?.('[role="tooltip"]')) || node;
            if (tt !== targetEl && !targetEl.contains(tt) && !tt.contains(targetEl) && isElementVisibleForTooltip(tt)) {
              handleDetected(tt, false);
              return;
            }
          }
        } else if (m.type === 'attributes') {
          if (isLikelyTooltipReveal(m.target, m)) {
            handleDetected(m.target, false);
            return;
          }
        }
      }
      const fallbackFound = findVisibleTooltipElement(targetEl);
      if (fallbackFound) {
        handleDetected(fallbackFound, false);
      }
    });

    tooltipObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: ['style', 'class', 'aria-hidden', 'data-state', 'hidden']
    });

    // Wait dwell threshold before committing, then check immediate/pending matches
    tooltipDwellTimer = setTimeout(() => {
      dwellElapsed = true;
      if (!smartTooltipCapture || currentTooltipHoverEl !== targetEl) return;

      if (pendingMatch) {
        commit(pendingMatch.ttEl, pendingMatch.isNative, pendingMatch.nativeText);
        return;
      }

      const immediate = findVisibleTooltipElement(targetEl);
      if (immediate) {
        commit(immediate, false);
      }
    }, TOOLTIP_HOVER_DWELL_MS);

    // Fallback to native title attribute if no custom tooltip appears within window
    tooltipWindowTimer = setTimeout(() => {
      if (tooltipObserver) {
        tooltipObserver.disconnect();
        tooltipObserver = null;
      }
      if (!tooltipCandidate && currentTooltipHoverEl === targetEl) {
        const nativeText = getNativeTooltipText(targetEl);
        if (nativeText) {
          commit(null, true, nativeText);
        }
      }
    }, TOOLTIP_DETECT_WINDOW_MS);
  }

  // ── Smart Hover Highlight ────────────────────────────────────────────────
  function onSmartMouseOver(e) {
    if (!smartRecording || smartPaused) return;
    const el = e.target;
    if (el === highlight || el === tooltip || el === banner) return;

    // In tooltip capture mode, allow any hovered element (preferring interactive ancestor if present)
    const interactive = smartTooltipCapture ? (findInteractiveAncestor(el) || el) : findInteractiveAncestor(el);
    if (!interactive) {
      highlight.style.top = '-9999px';
      return;
    }

    const rect = interactive.getBoundingClientRect();
    highlight.style.top    = `${rect.top    - 2}px`;
    highlight.style.left   = `${rect.left   - 2}px`;
    highlight.style.width  = `${rect.width  + 4}px`;
    highlight.style.height = `${rect.height + 4}px`;

    // Build rich tooltip
    if (window.LocatorGenerator) {
      const info = window.LocatorGenerator.getElementInfo(interactive);
      renderTooltip(info, rect);
    }

    // Start observing immediately (0ms) so synchronous mouseenter changes aren't missed
    if (smartTooltipCapture && currentTooltipHoverEl !== interactive) {
      clearTooltipDetection();
      currentTooltipHoverEl = interactive;
      startTooltipObservation(interactive);
    }
  }

  function onSmartMouseOut(e) {
    if (e.relatedTarget === highlight || e.relatedTarget === tooltip) return;
    if (smartTooltipCapture && currentTooltipHoverEl && e.relatedTarget && currentTooltipHoverEl.contains(e.relatedTarget)) {
      return; // Still inside the same target element
    }
    highlight.style.top = '-9999px';
    tooltip.style.display = 'none';
    if (smartTooltipCapture) {
      clearTimeout(tooltipDwellTimer);
      tooltipDwellTimer = null;
      currentTooltipHoverEl = null;
    }
  }

  // ── Smart Event Listeners ─────────────────────────────────────────────────
  // ONLY listens on click. No browser events (change/input) are recorded.
  // On click, we inspect the element and create the correct step type.
  function bindSmartListeners() {
    // Always unbind first to prevent duplicate listeners after pause/resume cycles
    unbindSmartListeners();
    // Listen to all click-related events to capture disappearing dropdown elements
    // and to aggressively block them during verification/hover modes.
    // The strict 400ms debounce inside onSmartClick safely ignores redundant events.
    document.addEventListener('mousedown', onSmartClick, true);
    document.addEventListener('mouseup', onSmartClick, true);
    document.addEventListener('pointerdown', onSmartClick, true);
    document.addEventListener('pointerup', onSmartClick, true);
    document.addEventListener('click', onSmartClick, true);
    document.addEventListener('keydown', onSmartKeyDown, true);
    document.addEventListener('qa-variable-inserted', onVariableInserted, true);
  }

  function unbindSmartListeners() {
    document.removeEventListener('mousedown', onSmartClick, true);
    document.removeEventListener('mouseup', onSmartClick, true);
    document.removeEventListener('pointerdown', onSmartClick, true);
    document.removeEventListener('pointerup', onSmartClick, true);
    document.removeEventListener('click', onSmartClick, true);
    document.removeEventListener('keydown', onSmartKeyDown, true);
    document.removeEventListener('qa-variable-inserted', onVariableInserted, true);
  }

  function onVariableInserted(e) {
    if (!smartRecording || smartPaused || smartVerification || smartHoverCapture || smartTooltipCapture) return;
    const detail = e.detail;
    if (!detail || !detail.element) return;
    console.log('[Overlay] Dynamic variable inserted:', detail.token);
    dispatchSmartStep('type', detail.element, detail.token);
  }

  function onSmartKeyDown(e) {
    if (!smartRecording) return;
    
    // Escape = Exit Verification/Hover/Tooltip modes
    if (e.key === 'Escape') {
      if (smartVerification) {
        e.preventDefault();
        console.log('[QA] Shortcut detected: Escape -> TOGGLE_VERIFICATION_MODE');
        document.dispatchEvent(new CustomEvent('qa-ext-shortcut', { detail: 'TOGGLE_VERIFICATION_MODE' }));
      } else if (smartHoverCapture) {
        e.preventDefault();
        console.log('[QA] Shortcut detected: Escape -> TOGGLE_HOVER_MODE');
        document.dispatchEvent(new CustomEvent('qa-ext-shortcut', { detail: 'TOGGLE_HOVER_MODE' }));
      } else if (smartTooltipCapture) {
        e.preventDefault();
        console.log('[QA] Shortcut detected: Escape -> TOGGLE_TOOLTIP_MODE');
        document.dispatchEvent(new CustomEvent('qa-ext-shortcut', { detail: 'TOGGLE_TOOLTIP_MODE' }));
      }
    }
    
    // Alt + Shift + C = Capture URL
    if (e.altKey && e.shiftKey && (e.code === 'KeyC' || e.key.toLowerCase() === 'c')) {
      e.preventDefault();
      console.log('[QA] Shortcut detected: Alt+Shift+C -> URL_CAPTURED');
      document.dispatchEvent(new CustomEvent('qa-url-captured', { detail: { url: window.location.href } }));
    }
  }

  function dispatchSmartStep(action, el, value = '') {
    if (!smartRecording || smartPaused || smartVerification || smartHoverCapture || smartTooltipCapture) return;
    if (!window.LocatorGenerator) return;

    const loc = window.LocatorGenerator.generate(el);
    const info = window.LocatorGenerator.getElementInfo(el);
    
    const stepData = {
      action: action,
      target: {
        tag: info.tag,
        id: info.id,
        classes: info.classes,
        cssSelector: loc.bestLocator,
        customLocator: loc.locators.custom || '',
        attributes: { type: info.type }
      },
      value: value,
      timestamp: Date.now()
    };

    console.log('[Overlay] Dispatching step:', {
      action,
      selector: loc.bestLocator,
      element: el.tagName,
      value: value ? value.substring(0, 20) : '',
      timestamp: Date.now()
    });

    document.dispatchEvent(new CustomEvent('qa-step-recorded', { 
      detail: stepData,
      bubbles: false,  // Don't bubble to prevent multiple captures
      cancelable: false
    }));
  }

  // Walk up the DOM to find the nearest meaningful interactive element.
  // Returns null if nothing interactive is found — plain text is ignored.
  function findInteractiveAncestor(el) {
    if (!el) return null;

    // If inside a contenteditable editor or custom textbox, resolve to that container
    const editableAncestor = el.closest?.('[contenteditable="true"], [role="textbox"], .note-editable');
    if (editableAncestor) return editableAncestor;

    const interactiveTags = new Set(['input', 'select', 'textarea', 'button', 'a', 'li', 'label']);
    let node = el;
    for (let i = 0; i < 6 && node && node !== document.body; i++) {
      const tag = node.tagName.toLowerCase();
      if (interactiveTags.has(tag)) return node;
      const role = node.getAttribute('role');
      if (role && ['button', 'checkbox', 'radio', 'link', 'tab', 'menuitem', 'option', 'switch', 'textbox'].includes(role)) return node;
      // Check for clickable attributes
      if (node.onclick || node.getAttribute('ng-click') || node.getAttribute('@click') || node.getAttribute('data-action')) return node;
      
      // Check for computed cursor:pointer (common for non-semantic React/Vue buttons)
      try {
        if (window.getComputedStyle(node).cursor === 'pointer') return node;
      } catch (e) {}
      
      node = node.parentElement;
    }
    return el; // Return original element instead of null
  }

  // Inspect the element and decide what step type to create
  function detectStepFromElement(el) {
    const tag = (el.tagName || '').toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();

    if (tag === 'input') {

        // 🚨 CRITICAL FIX: handle non-editable first
      if (el.readOnly || el.disabled) {
        return { action: 'click', value: '' };
      }
      if (['text', 'password', 'email', 'number', 'search', 'url', 'tel', ''].includes(type)) {
        return { action: 'type', value: el.value || '' };
      }
      if (type === 'checkbox') return { action: 'check', value: el.checked ? 'Checked' : 'Unchecked' };
      if (type === 'radio')    return { action: 'check', value: el.checked ? 'Selected' : 'Unselected' };
      if (type === 'file')     return { action: 'upload', value: '' };
      if (type === 'date' || type === 'datetime-local') return { action: 'date', value: el.value || '' };
      return { action: 'click', value: '' };
    }
    if (tag === 'textarea') return { action: 'type', value: el.value || '' };
    if (tag === 'select')   return { action: 'select', value: el.options?.[el.selectedIndex]?.text || el.value || '' };
    if (tag === 'button')   return { action: 'click', value: '' };
    if (tag === 'a')        return { action: 'click', value: '' };

    // Rich text / contenteditable editors or custom textboxes (e.g. Summernote, Quill, Draft.js, role="textbox")
    if (el.isContentEditable || el.getAttribute?.('contenteditable') === 'true' || el.getAttribute?.('role') === 'textbox') {
      if (el.getAttribute?.('aria-readonly') === 'true' || el.getAttribute?.('contenteditable') === 'false') {
        return { action: 'click', value: '' };
      }
      return { action: 'type', value: (el.innerText || el.textContent || '').trim() };
    }

    // Elements matched by role or click handler
    const role = el.getAttribute('role');
    if (role === 'checkbox') return { action: 'check', value: el.getAttribute('aria-checked') === 'true' ? 'Checked' : 'Unchecked' };
    if (role === 'radio')    return { action: 'check', value: el.getAttribute('aria-checked') === 'true' ? 'Selected' : 'Unselected' };
    if (role === 'switch')   return { action: 'check', value: el.getAttribute('aria-checked') === 'true' ? 'On' : 'Off' };

    return { action: 'click', value: '' };
  }

  let lastClickTime = 0;
  let lastResolvedElement = null;  // Track the resolved interactive element
  let clickDebugCounter = 0;  // Track click attempts

  function onSmartClick(e) {
    clickDebugCounter++;
    const debugId = clickDebugCounter;
    
    console.log(`[Overlay] Click #${debugId} - Event received:`, {
      type: e.type,
      target: e.target.tagName,
      targetClass: e.target.className,
      targetId: e.target.id
    });

    // Ignore clicks on the extension's own injected UI (overlay, backdrop, etc.)
    if (e.target && typeof e.target.id === 'string' && e.target.id.startsWith('qa-ext-')) return;
    
    if (!smartRecording || smartPaused) return;
    if (!e.isTrusted) return;

    // 🚨 Prevent default IMMEDIATELY for capture modes, before debounce can drop the event.
    // This ensures both 'mousedown' and the subsequent 'click' are blocked from the webpage.
    if (smartHoverCapture || smartVerification || smartTooltipCapture) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    }

    // 🆕 STRICT Global Deduplication (Protects ALL modes: hover, verify, record)
    const now = Date.now();
    const timeSinceLastClick = now - lastClickTime;
    
    // Ignore ANY click within 400ms to absolutely prevent multi-step generation 
    if (timeSinceLastClick < 400) {
      console.log(`[Overlay] Click #${debugId} - Ignored (global debounce, ${timeSinceLastClick}ms gap)`);
      return;
    }
    
    lastClickTime = now;
    console.log(`[Overlay] Click #${debugId} - Proceeding (${timeSinceLastClick}ms gap)`);

    if (smartTooltipCapture) {
      const el = e.target;
      if (el === highlight || el === tooltip || el === banner) return;

      const target = findInteractiveAncestor(el) || el;
      let captured = tooltipCandidate;

      // Fast-click fallback: if user clicked before dwell completed, check immediately
      if (!captured || captured.triggerEl !== target) {
        const immediateTt = findVisibleTooltipElement(target);
        if (immediateTt) {
          captured = buildTooltipCandidate(target, immediateTt, false);
        } else {
          const nativeText = getNativeTooltipText(target);
          captured = buildTooltipCandidate(target, null, !!nativeText, nativeText);
        }
      }

      if (captured && window.LocatorGenerator) {
        const data = {
          action: 'tooltip_verify',
          target: {
            tag: captured.triggerInfo.tag,
            id: captured.triggerInfo.id,
            cssSelector: captured.tooltipLocator || captured.triggerLocator,
            customLocator: '',
            attributes: { type: captured.triggerInfo.type }
          },
          triggeringElement: captured.triggerLocator,
          tooltipLocator: captured.tooltipLocator,
          value: captured.tooltipText,
          isNativeTooltip: captured.isNative,
          timestamp: Date.now()
        };
        document.dispatchEvent(new CustomEvent('qa-step-recorded', { detail: data }));
      }

      chrome.runtime.sendMessage({ type: 'TOGGLE_TOOLTIP_MODE_OFF' });
      window.QAOverlay.handleSmartCommand('STOP_TOOLTIP_CAPTURE');
      return;
    }

    if (smartHoverCapture) {
      const el = e.target;
      if (el === highlight || el === tooltip || el === banner) return;

      if (window.LocatorGenerator) {
        const loc = window.LocatorGenerator.generate(el);
        const info = window.LocatorGenerator.getElementInfo(el);
        const data = {
          action: 'hover',
          target: {
            tag: info.tag,
            id: info.id,
            cssSelector: loc.bestLocator,
            customLocator: loc.locators.custom || '',
            attributes: { type: info.type }
          },
          value: '',
          timestamp: Date.now()
        };
        document.dispatchEvent(new CustomEvent('qa-step-recorded', { detail: data }));
        
        chrome.runtime.sendMessage({ type: 'TOGGLE_HOVER_MODE_OFF' });
        window.QAOverlay.handleSmartCommand('STOP_HOVER_CAPTURE');
      }
      return;
    }

    if (smartVerification) {
      const el = e.target;
      if (el === highlight || el === tooltip || el === banner) return;
      
      try {
        if (window.LocatorGenerator) {
          const loc = window.LocatorGenerator.generate(el);
          const info = window.LocatorGenerator.getElementInfo(el);
          const customLoc = loc.locators.find(l => ['data-testid', 'data-test', 'data-cy', 'data-qa'].includes(l.type))?.value || '';
          const data = {
            tag: info.tag,
            id: info.id,
            cssSelector: loc.bestLocator,
            customLocator: customLoc,
            attributes: { type: info.type },
            text: info.textContent || '',
            value: info.value || '',
            checked: el.checked,
            placeholder: info.placeholder || '',
            timestamp: Date.now()
          };
          document.dispatchEvent(new CustomEvent('qa-element-captured', { detail: data }));
        }
      } catch (err) {
        console.error('[QA] Smart extraction failed:', err);
      }
      return;
    }
    
    if (active && captureCallback) return;

    let el = e.target;
    if (el === highlight || el === tooltip || el === banner) return;

    // Resolve to the nearest interactive element BEFORE deduplication check
    const resolvedEl = findInteractiveAncestor(el);
    if (!resolvedEl) {
      console.log(`[Overlay] Click #${debugId} - No interactive element found, ignoring`);
      return; // Plain text click → do nothing
    }

    console.log(`[Overlay] Click #${debugId} - Resolved element:`, {
      tag: resolvedEl.tagName,
      id: resolvedEl.id,
      className: resolvedEl.className,
      ariaLabel: resolvedEl.getAttribute('aria-label')
    });

    lastResolvedElement = resolvedEl;

    const { action, value } = detectStepFromElement(resolvedEl);
    dispatchSmartStep(action, resolvedEl, value);
  }

  // ── Event handlers ────────────────────────────────────────────────────────
  function onMouseOver(e) {
    if (!active) return;
    const el = e.target;
    if (el === highlight || el === tooltip || el === banner) return;
    lastTarget = el;

    // Position highlight ring
    const rect = el.getBoundingClientRect();
    highlight.style.top    = `${rect.top    - 2}px`;
    highlight.style.left   = `${rect.left   - 2}px`;
    highlight.style.width  = `${rect.width  + 4}px`;
    highlight.style.height = `${rect.height + 4}px`;

    // Build rich tooltip
    if (window.LocatorGenerator) {
      const info = window.LocatorGenerator.getElementInfo(el);
      renderTooltip(info, rect);
    }
  }

  function onMouseOut(e) {
    if (!active) return;
    if (e.relatedTarget === highlight || e.relatedTarget === tooltip) return;
  }

  function onClick(e) {
    if (!e.isTrusted) return;

    // Prevent default immediately if active, or if we are dropping a redundant click
    const now = Date.now();
    const timeSinceLastClick = now - lastClickTime;
    
    if (active || timeSinceLastClick < 400) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    }

    if (!active || !captureCallback) return; // Only process if active
    if (timeSinceLastClick < 400) return; // Drop duplicates
    lastClickTime = now;

    let el = e.target;
    if (el === highlight || el === tooltip || el === banner) return;

    // 🚨 CRITICAL FIX: Resolve to nearest interactive element just like smart capture
    // This prevents capturing a raw <span> inside a <button> instead of the <button> itself!
    const resolvedEl = findInteractiveAncestor(el);
    if (resolvedEl) el = resolvedEl;

    const result = {};

    try {
      if ((captureMode === 'LOCATOR' || captureMode === 'BOTH') && window.LocatorGenerator) {
        const loc = window.LocatorGenerator.generate(el);
        result.locator = loc.bestLocator;
        result.confidence = loc.confidence;
        result.allLocators = loc.locators;
      }

      if ((captureMode === 'VALUE' || captureMode === 'BOTH') && window.LocatorGenerator) {
        result.value = window.LocatorGenerator.extractValue(el);
      }

      // Full element info always
      if (window.LocatorGenerator) {
        result.elementInfo = window.LocatorGenerator.getElementInfo(el);
      }
    } catch (err) {
      console.error('[QA] Extraction failed:', err);
    } finally {
      const cb = captureCallback;
      cleanup();
      if (cb) cb(captureMode, result);
    }
  }

  function onKeyDown(e) {
    if (!active) return;
    if (e.key === 'Escape') {
      if (smartVerification) {
        window.QAOverlay.handleSmartCommand('STOP_VERIFICATION');
        // Let popup know
        chrome.runtime.sendMessage({ type: 'TOGGLE_VERIFICATION_MODE' });
      } else if (smartHoverCapture) {
        window.QAOverlay.handleSmartCommand('STOP_HOVER_CAPTURE');
        chrome.runtime.sendMessage({ type: 'TOGGLE_HOVER_MODE_OFF' });
      } else {
        cleanup();
        if (captureCallback) captureCallback(captureMode, null); // null = cancelled
      }
    }
  }

  // ── Tooltip renderer ──────────────────────────────────────────────────────
  function renderTooltip(info, elRect) {
    let html = '';

    // Header: <tag>#id.class
    let tagLine = `<span class="qa-tt-tag">&lt;${info.tag}&gt;</span>`;
    if (info.id)      tagLine += ` <span class="qa-tt-id">#${info.id}</span>`;
    if (info.classes.length) {
      tagLine += ` <span class="qa-tt-class">.${info.classes.slice(0,3).join('.')}</span>`;
    }
    html += `<div class="qa-tt-row">${tagLine}</div>`;
    html += `<hr class="qa-tt-divider">`;

    // Best locator
    if (info.bestLocator) {
      html += row('Best Locator',
        `<span class="qa-tt-val locator">${esc(info.bestLocator)}</span>` +
        `<span class="qa-tt-score">${info.confidence}%</span>`
      );
    }

    // Value
    if (info.value) {
      html += row('Value', `<span class="qa-tt-val value">${esc(info.value.slice(0,60))}</span>`);
    }

    // Text content (if different from value)
    if (info.textContent && info.textContent !== info.value) {
      html += row('Text', `<span class="qa-tt-val">${esc(info.textContent.slice(0,60))}</span>`);
    }

    // Type / name / placeholder
    if (info.type)        html += row('Type',        `<span class="qa-tt-val">${esc(info.type)}</span>`);
    if (info.name)        html += row('Name',        `<span class="qa-tt-val">${esc(info.name)}</span>`);
    if (info.placeholder) html += row('Placeholder', `<span class="qa-tt-val">${esc(info.placeholder)}</span>`);

    // ARIA attributes
    const ariaKeys = Object.keys(info.ariaAttrs);
    if (ariaKeys.length) {
      html += `<hr class="qa-tt-divider">`;
      html += `<p class="qa-tt-header">ARIA</p>`;
      for (const k of ariaKeys) {
        html += row(k, `<span class="qa-tt-val aria">${esc(info.ariaAttrs[k])}</span>`);
      }
    }

    // Size
    html += `<hr class="qa-tt-divider">`;
    html += row('Size', `<span class="qa-tt-val">${info.rect.width} × ${info.rect.height}px</span>`);

    if (smartTooltipCapture) {
      html += `<hr class="qa-tt-divider">`;
      if (tooltipCandidate && tooltipCandidate.triggerEl === currentTooltipHoverEl) {
        html += row('Tooltip', `<span class="qa-tt-val locator">✓ "${esc(tooltipCandidate.tooltipText.slice(0, 45))}" (Click to capture)</span>`);
      } else {
        html += row('Tooltip', `<span class="qa-tt-val value">⏳ Hover briefly, then click...</span>`);
      }
    }

    tooltip.innerHTML = html;
    tooltip.style.display = 'block';

    // Position tooltip — prefer below+right, flip if off-screen
    const tw = tooltip.offsetWidth  || 360;
    const th = tooltip.offsetHeight || 200;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let top  = elRect.bottom + 8;
    let left = elRect.left;

    if (top + th > vh - 8)  top  = elRect.top - th - 8;
    if (left + tw > vw - 8) left = vw - tw - 8;
    if (top < 8)             top  = 8;
    if (left < 8)            left = 8;

    tooltip.style.top  = `${top}px`;
    tooltip.style.left = `${left}px`;
  }

  function row(label, valueHtml) {
    return `<div class="qa-tt-row">
      <span class="qa-tt-label">${label}</span>
      ${valueHtml}
    </div>`;
  }

  function esc(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ── Cleanup ───────────────────────────────────────────────────────────────
  function cleanup() {
    active = false;
    lastTarget = null;
    // Reset smart recording state to prevent stale flags on re-injection
    smartRecording = false;
    smartPaused = false;
    smartVerification = false;
    smartHoverCapture = false;
    smartTooltipCapture = false;
    clearTooltipDetection();
    clearTimeout(bannerTimeout);
    document.body.classList.remove('qa-capturing');
    highlight.style.display = 'none';
    tooltip.style.display = 'none';
    banner.style.display = 'none';
    // Remove manual capture listeners
    document.removeEventListener('mouseover', onMouseOver, true);
    document.removeEventListener('mouseout', onMouseOut, true);
    document.removeEventListener('mousedown', onClick, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKeyDown, true);
    // Remove smart recording listeners
    document.removeEventListener('mouseover', onSmartMouseOver, true);
    document.removeEventListener('mouseout', onSmartMouseOut, true);
    unbindSmartListeners();
  }

  // Expose cleanup for re-injection: when scripts are re-injected,
  // the new instance calls this to tear down the old one.
  window.__qaOverlayCleanup = function () {
    cleanup();
    // Remove injected DOM elements
    highlight.remove();
    tooltip.remove();
    banner.remove();
  };

})();
