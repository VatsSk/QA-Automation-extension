# Flow Locator Capturing — Complete Architecture & Research Reference

> **Purpose:** End-to-end technical reference for how DOM element locators are captured, ranked, transformed, stored, and sent to the backend in **Flow** mode—designed as the baseline for researching **"Locator Not Found"** failures during backend execution when the target UI changes.

---

## 1. End-to-End Flow Locator Pipeline

```
┌─────────────────────────────────────────────────────────────────────────────┐
│ 1. Session Launch (External Web App → Extension)                            │
│    chrome.runtime.onMessageExternal (mode: 'FLOW')                          │
│    → background/service-worker.js sets sidePanel to popup/flow.html         │
└──────────────────────────────────┬──────────────────────────────────────────┘
                                   ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ 2. Script Injection (background/service-worker.js → ensureContentScript)    │
│    Injects into target tab in order:                                        │
│    1. content/overlay.css                                                   │
│    2. locator-engine/locator-generator.js  (window.LocatorGenerator)        │
│    3. content/overlay.js                   (window.QAOverlay)               │
│    4. content/autocomplete.js                                               │
│    5. content/content.js                   (DOM ↔ Chrome message bridge)    │
└──────────────────────────────────┬──────────────────────────────────────────┘
                                   ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ 3. User Interaction / Capture (content/overlay.js)                          │
│    • Smart Recording: onSmartClick → findInteractiveAncestor →              │
│      detectStepFromElement → dispatchSmartStep                              │
│    • Hover Capture:   onSmartClick (smartHoverCapture)                      │
│    • Tooltip Capture: startTooltipObservation + onSmartClick                │
│    • Verification:    onSmartClick (smartVerification)                      │
│    Calls window.LocatorGenerator.generate(el) & getElementInfo(el)          │
└──────────────────────────────────┬──────────────────────────────────────────┘
                                   ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ 4. Page → Background → Flow UI                                              │
│    overlay.js dispatches CustomEvent('qa-step-recorded' /                   │
│      'qa-element-captured')                                                 │
│    → content.js forwards chrome.runtime.sendMessage('STEP_RECORDED' /        │
│      'ELEMENT_CAPTURED')                                                    │
│    → service-worker.js enriches with tabRef/parentTabId & pushes over       │
│      persistent port ('qa-panel')                                           │
│    → popup/flow.js receives message → addStepFromCapture /                  │
│      addVerificationStep                                                    │
└──────────────────────────────────┬──────────────────────────────────────────┘
                                   ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ 5. Backend Serialization & Persistence (popup/flow.js → api/api-client.js)  │
│    btnFinish → mapLocalStepToBackend(step, index)                           │
│    → ApiClient.saveFlowDraft / updateFlowDraft                              │
│       OR window.components.createFlowInfo / saveFlowInfo                    │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Script Injection & Re-Injection Lifecycle

Managed by `ensureContentScript(tabId)` in `background/service-worker.js`:

1. **Restricted URL Guard:** Blocks `chrome://`, `chrome-extension://`, `about:`, `edge://`, `devtools://`, and empty URLs.
2. **Liveness Check:** Sends `{ type: 'PING' }` to `tabId`. If `content.js` responds `{ alive: true }`, injection is skipped.
3. **Sequential Injection:** Injects `content/overlay.css`, then executes:
   - `locator-engine/locator-generator.js`
   - `content/overlay.js`
   - `content/autocomplete.js`
   - `content/content.js`
4. **Navigation Recovery:** On `chrome.tabs.onUpdated` (`changeInfo.status === 'complete'`), if `recordingState.get(tabId)?.isRecording` is true, `service-worker.js` clears `injectionPromises.delete(tabId)`, re-runs `ensureContentScript(tabId)`, waits `200ms`, and re-dispatches `START_RECORDING` (plus `START_VERIFICATION`, `START_HOVER_CAPTURE`, `START_TOOLTIP_CAPTURE`, or `PAUSE_RECORDING` if active).
5. **Re-injection Safety:** Both `overlay.js` (`window.__qaOverlayCleanup`) and `content.js` (`window.__qaContentCleanup`) tear down previous listeners/DOM nodes before re-initializing.

---

## 3. Capture Modes in Flow (`content/overlay.js`)

Flow does **not** use the one-shot `START_CAPTURE` / `CAPTURE_RESULT` picker. Instead, `popup/flow.js` controls `overlay.js` through `handleSmartCommand(command)`:

| Mode | Trigger Command | Listener / Flow | Emitted DOM Event | Handler in `popup/flow.js` |
|---|---|---|---|---|
| **Smart Recording** | `START_RECORDING` | `onSmartClick` → `findInteractiveAncestor(el)` → `detectStepFromElement(resolvedEl)` → `dispatchSmartStep` | `qa-step-recorded` → `STEP_RECORDED` | `addStepFromCapture(data)` |
| **Verification Mode** | `START_VERIFICATION` | `onSmartClick` (`smartVerification = true`), blocks page click (`preventDefault` + `stopImmediatePropagation`) | `qa-element-captured` → `ELEMENT_CAPTURED` | `addVerificationStep(elData)` |
| **Hover Capture** | `START_HOVER_CAPTURE` | `onSmartClick` (`smartHoverCapture = true`), blocks page click, auto-exits after 1 capture | `qa-step-recorded` (`action: 'hover'`) | `addStepFromCapture(data)` |
| **Tooltip Capture** | `START_TOOLTIP_CAPTURE` | `onSmartMouseOver` → `startTooltipObservation` (`MutationObserver`, `250ms` dwell, `1500ms` window) → `onSmartClick` | `qa-step-recorded` (`action: 'tooltip_verify'`) | `addStepFromCapture(data)` |
| **Variable Insert** | `qa-variable-inserted` | `onVariableInserted` → `dispatchSmartStep('type', detail.element, detail.token)` | `qa-step-recorded` (`action: 'type'`) | `addStepFromCapture(data)` |

### 3.1 Interactive Ancestor Resolution (`findInteractiveAncestor`)
When the user clicks a nested element (e.g., an `<i>` or `<span>` inside a `<button>`), `findInteractiveAncestor(el)` walks up at most **6 parent levels** (stopping at `document.body`):
1. First checks `el.closest('[contenteditable="true"], [role="textbox"], .note-editable')`.
2. Checks if `tag` is in `['input', 'select', 'textarea', 'button', 'a', 'li', 'label']`.
3. Checks if `role` is in `['button', 'checkbox', 'radio', 'link', 'tab', 'menuitem', 'option', 'switch', 'textbox']`.
4. Checks for inline click attributes: `node.onclick`, `ng-click`, `@click`, `data-action`.
5. Checks computed style `window.getComputedStyle(node).cursor === 'pointer'`.
6. Falls back to returning the original `el` if no interactive ancestor is found within 6 levels.

> **Note:** `smartHoverCapture` and `smartVerification` call `LocatorGenerator.generate(e.target)` **directly on `e.target`** without `findInteractiveAncestor`, whereas Smart Recording and `smartTooltipCapture` resolve through `findInteractiveAncestor(e.target)`.

### 3.2 Deduplication & Debounce
- **`overlay.js` (`onSmartClick`):** Listens on `mousedown`, `mouseup`, `pointerdown`, `pointerup`, and `click` (capture phase) to catch disappearing dropdowns. Enforces a global `400ms` debounce (`timeSinceLastClick < 400`).
- **`content.js` (`stepRecordedHandler`):** Drops identical JSON-stringified `qa-step-recorded` payloads within `500ms`.
- **`popup/flow.js` (`addStepFromCapture` / `addVerificationStep`):** Drops any non-system step within `400ms` of the previous step, or an exact `(selector, type, value)` match within `1000ms`.

---

## 4. Locator Generation Engine (`locator-engine/locator-generator.js`)

`window.LocatorGenerator.generate(el)` builds an array of candidate locators, validates uniqueness against the live `document`, deduplicates by `value`, and sorts descending by `score`.

### 4.1 Stability Filtering

#### Unstable ID Patterns (`UNSTABLE_ID_PATTERNS`)
IDs matching any of these regexes are rejected as primary ID locators (and rejected as stable ancestors in CSS/XPath builders and `aria-labelledby`):
- Mongo ObjectId: `/^[a-fA-F0-9]{24}$/`
- UUID: `/^[0-9a-fA-F-]{32,}$/`
- Long hex: `/^[a-fA-F0-9]{16,}$/`
- Digits only: `/^\d+$/`
- Framework-generated prefixes: `^select2-`, `^react-`, `^ember`, `^ext-gen`, `^cdk-`, `^mat-`, `^mui-`, `^radix-`, `^headlessui-`, `^:r[a-z0-9]+:$` (React 18)
- Timestamp + hash suffix: `/-\d{13}-[a-f0-9]{24}$/i`

#### Unstable Class Patterns (`UNSTABLE_CLASS_PATTERNS`)
Classes matching these regexes are stripped by `getStableClasses(el)`:
- Transient state classes: `active`, `selected`, `hover`, `focus`, `show`, `hide`, `disabled`, `open`, `visible`, `checked`, `collapsed`, `expanded` (case-insensitive)
- Framework/CSS-in-JS prefixes: `^ng-`, `^css-`, `^jsx-`, `^jss-?`, `^emotion-`, `^Mui`, `^chakra-`, `^ant-`
- Hash-like / random strings: `/^_[a-zA-Z0-9]{5,}$/`, `/^[a-z0-9]{32,}$/`

### 4.2 Uniqueness Validation
- **CSS:** `isUniqueCss(selector)` → `document.querySelectorAll(selector).length === 1`
- **XPath:** `isUniqueXPath(xpath)` → `document.evaluate(xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null).snapshotLength === 1`

### 4.3 Candidate Scoring & Priority Table

| Priority / Score | Type | Pattern / Strategy | Condition |
|---:|---|---|---|
| **100** | `ID` | `#${CSS.escape(el.id)}` | `isStableId(el.id)` and `isUniqueCss` |
| **98** | `data-testid` | `[data-testid="..."]` | `isUniqueCss` |
| **97** | `data-test` / `data-cy` / `data-qa` | `[data-test="..."]`, `[data-cy="..."]`, `[data-qa="..."]` | `isUniqueCss` |
| **95** | `Select2 Class` / `Select2 Option` | `//${tag}[contains(@class,"select2-...") and normalize-space()="..."]` | Select2 element and `isUniqueXPath` |
| **90** | `name` / `name+type` | `${tag}[name="..."]` or `${tag}[name="..."][type="..."]` | `isUniqueCss` |
| **90** | `Select2 Anchor` | `//select[@id="..."]/following-sibling::span//span[contains(@class,"select2-selection__rendered")]` | `el === container` and `isUniqueXPath` |
| **88** | `name-xpath` | `//${tag}[@name="..."]` | `isUniqueXPath` |
| **88** | `aria-label` | `[aria-label="..."]` | `isUniqueCss` |
| **87** | `text+class` | `//${tag}[contains(@class,'...') and normalize-space()="..."]` | Non-dropdown, tag in `[button,a,label,span,li,input]`, text `1..80` chars, `isUniqueXPath` |
| **86** | `placeholder` | `${tag}[placeholder="..."]` | `isUniqueCss` |
| **85** | `role` | `[role="..."]` | `isUniqueCss` |
| **85** | `aria-labelledby` | `[aria-labelledby="..."]` | All referenced IDs pass `isStableId`, element exists in DOM, `isUniqueCss` |
| **85** | `text-exact` | `//${tag}[normalize-space()="..."]` (or `@value="..."` for `input`) | Non-dropdown, `isUniqueXPath` |
| **80** | `CSS` | `_optimizeCss(_buildShortestCss(el))` | `isUniqueCss` |
| **75** | `XPath` | `_buildSmartXPath(el)` | `isUniqueXPath` |
| **75** | `Select2 ARIA` | `//${tag}[@role="combobox"]` | Select2 combobox and `isUniqueXPath` |
| **68** | `text+class` (dropdown) | Same as `text+class`, deprioritized below CSS (80) | `isDropdownOption(el)` is true |
| **65** | `text-exact` (dropdown) | Same as `text-exact`, deprioritized below CSS (80) | `isDropdownOption(el)` is true |

#### Fallback Candidates (only generated if `candidates.length === 0`)
| Score | Type | Pattern |
|---:|---|---|
| **50** | `DOM Path` | `_buildFullDomPath(el)` (only if `isUniqueCss` is true) |
| **45** | `ID` | `#${CSS.escape(el.id)}` (non-unique stable ID) |
| **43** | `XPath` | `smartXPath` (non-unique) |
| **42** | `CSS` | `shortestCss` (non-unique) |
| **40** | `CSS` | `${tag}${stableClasses}` (non-unique) |
| **20** | `DOM Path` | `_buildFullDomPath(el)` (non-unique) |

### 4.4 Structural Selector Builders
- **`_buildShortestCss(el)`:**
  1. Tries `tag`, `tag.class0`, `tag.class0.class1...`, and combinations with semantic attributes (`role`, `name`, `type`, `alt`, `title`, `href`, `for`).
  2. If not unique, walks up to `maxDepth = 5` parent elements. Prefers parent `#id` (if stable) or `parentTag.stableClass0`, testing `${parentSel} ${childSel}`.
  3. If descendant combinator fails and parent has a stable ID or class, calls `_buildRelativeCss(parent, el)` using strict `>` child combinators and `:nth-of-type(idx)` where siblings share tags without unique classes.
- **`_optimizeCss(selector)`:** Recursively strips intermediate `div`, `span`, `tbody`, `tr` tokens if the resulting selector remains unique, and strips `:nth-child(n)` / `:nth-of-type(n)` if still unique.
- **`_buildSmartXPath(el)`:** Follows a parallel strategy using `//tag[@id=...]`, semantic attributes (`name`, `type`, `role`, `alt`, `title`, `href`), `contains(@class, ...)`, up to `maxDepth = 5` ancestors, and `_buildRelativeXPath(parent, el)` with `[idx]` positional predicates.
- **`_buildFullDomPath(el)`:** Walks up to `document.body` (stopping early at any ancestor with a stable ID) joining `tag.stableClass0:nth-of-type(idx)` with ` > `.

---

## 5. Data Shape Across Each Layer (What Is Kept vs. Dropped)

### 5.1 `LocatorGenerator.generate(el)` & `getElementInfo(el)`
- `generate(el)` returns:
  ```js
  { bestLocator: string, confidence: number, locators: Array<{ type, value, score, note }> }
  ```
- `getElementInfo(el)` returns:
  ```js
  {
    tag, id, classes, type, name, placeholder, value, textContent,
    ariaAttrs, bestLocator, confidence, locators, rect: { width, height }
  }
  ```

### 5.2 Emitted by `content/overlay.js`
- **Smart Recording (`dispatchSmartStep`) & Hover (`smartHoverCapture`):**
  ```js
  {
    action,
    target: {
      tag: info.tag,
      id: info.id,
      classes: info.classes,       // (omitted in smartHoverCapture)
      cssSelector: loc.bestLocator,
      customLocator: loc.locators.custom || '', // BUG: loc.locators is an Array, so this is always ''
      attributes: { type: info.type }
    },
    value,
    timestamp
  }
  ```
- **Tooltip Capture (`smartTooltipCapture`):**
  Adds `triggeringElement: captured.triggerLocator` and `tooltipLocator: captured.tooltipLocator`.
- **Verification Mode (`smartVerification`):**
  Emits `qa-element-captured` with `tag`, `id`, `cssSelector: loc.bestLocator`, `customLocator` (correctly searched via `.find(...)`), `attributes: { type }`, `text`, `value`, `checked`, `placeholder`, `timestamp`.

### 5.3 Stored in `popup/flow.js` (`state.steps`)
`addStepFromCapture(data)` and `addVerificationStep(elData)` extract **only**:
- `step.selector = data.target?.cssSelector || 'System Event'` (or `data.tooltipLocator || selector` for `tooltip_verify`, or `elData.cssSelector` for `verify`)
- `step.triggeringElement = data.triggeringElement` (for `tooltip_verify`)
- `step.type`, `step.value`, `step.verificationType`, `step.textSource`, `step.advanced`

All other captured metadata (`locators[]`, `confidence`, `tag`, `id`, `classes`, `textContent`, `ariaAttrs`, `placeholder`, `name`, `rect`) is **discarded**.

### 5.4 Sent to Backend (`mapLocalStepToBackend` in `popup/flow.js`)
For each step, the backend receives:
```js
{
  stepOrder,
  name,
  actionType,        // NAVIGATE | CLICK | TYPE | SELECT | CHECKBOX | FILE_UPLOAD | DATE | HOVER | VERIFY | URL_CHANGE | ...
  verificationType,  // VISIBLE | TEXT | VALUE | TOOLTIP | ...
  selector,          // Single string (may be CSS or XPath)
  value,
  expectedValue,
  textSource,
  attribute,
  description,
  overrideWait,
  wait,
  retryCount,
  continueOnFailure,
  captureScreenshot,
  tabRef, fromTabRef, toTabRef, message,
  triggeringElement  // Only populated for tooltip_verify
}
```
Saved via:
- Pure steps flow: `POST /api/flows/draft` (`ApiClient.saveFlowDraft`) or `PUT /api/flows/{flowId}` (`ApiClient.updateFlowDraft`)
- Composite flow (with components): `POST /api/components/flow-info` (`components.createFlowInfo`) or `PUT /api/components/flow-info/{flowId}` (`components.saveFlowInfo`)

---

## 6. Why "Locator Not Found" Happens on Backend When UI Changes (Research Areas)

1. **Single-Locator Bottleneck & Zero Fallback Payload**
   - `LocatorGenerator.generate(el)` already computes multiple ranked candidates (`ID`, `data-testid`, `name`, `aria-label`, `text`, `CSS`, `XPath`), but `overlay.js` only forwards `loc.bestLocator` as `target.cssSelector`, and `flow.js` only persists `step.selector`.
   - When the UI changes and breaks the #1 locator (e.g., an ID is renamed or text copy changes), the backend has **no secondary/fallback locators** to try.
   - Minor bug in `overlay.js`: `loc.locators.custom || ''` accesses `.custom` on an Array, so `customLocator` is always `''` in `dispatchSmartStep` and `smartHoverCapture`.

2. **No Element Fingerprint for Self-Healing**
   - `LocatorGenerator.getElementInfo(el)` computes `tag`, `id`, `classes`, `name`, `placeholder`, `textContent`, `ariaAttrs`, and `rect`, and `overlay.js` discards almost all of it before `qa-step-recorded` reaches `flow.js`.
   - Without an element snapshot (attributes, inner text, parent/sibling context, bounding box), the backend cannot perform fuzzy/similarity-based self-healing when `selector` fails.

3. **CSS vs. XPath Ambiguity in `selector`**
   - `bestLocator` can be either CSS (`#btn-save`, `[data-testid="submit"]`, `div.card > button`) or XPath (`//button[normalize-space()="Save"]`, `//select[@id="x"]/following-sibling::span...`), both stored in `selector` without a `locatorType` field. Backend executors must infer selector syntax heuristically.

4. **Brittle Structural Paths (`:nth-of-type`, `maxDepth = 5`, `_buildFullDomPath`)**
   - When unique IDs/attributes/text are missing, `_buildRelativeCss`, `_buildRelativeXPath`, and `_buildFullDomPath` emit positional indices (`:nth-of-type(idx)`, `[idx]`) and `>` direct-child chains.
   - Adding/removing a wrapper `<div>`, reordering form fields, or conditional banners immediately invalidates these selectors.

5. **Dynamic IDs & Classes Bypassing Stability Regexes**
   - `UNSTABLE_ID_PATTERNS` and `UNSTABLE_CLASS_PATTERNS` only filter known framework/hash patterns. Any app-specific dynamic ID (e.g., `row-42-btn`, `field_abc12`) or CSS utility/state class not in the list passes `isStableId`/`isStableClass` and becomes the #1 locator (`score: 100`).

6. **Text-Based XPath Fragility (`score: 85–87`)**
   - `//tag[normalize-space()="..."]` outranks CSS (`80`) and Smart XPath (`75`) for `button`, `a`, `label`, `span`, `li`, `input`.
   - Any UI copy tweak, localization change, dynamic badge/count inside the element, or icon text change breaks exact `normalize-space()` matching.

7. **Shadow DOM, Iframes, and Timing Mismatches**
   - `isUniqueCss` / `isUniqueXPath` only evaluate against top-level `document` at the moment of click/hover.
   - During backend playback, elements inside dynamic modals, lazy-loaded lists, virtualized tables, or re-rendered React/Angular subtrees may not exist yet when the backend queries `selector` without sufficient wait/retry.

8. **Interactive Ancestor Shifts (`findInteractiveAncestor`)**
   - A refactor changing `<div onclick="..."><span>Save</span></div>` to `<button><span>Save</span></button>` changes the resolved element's tag and attributes, invalidating tag-prefixed selectors (`div[...]` vs `button[...]`).

---

## 7. Suggested Next Steps for Research

- **Preserve `locators[]` + `elementInfo` Snapshot:** Forward `loc.locators` (top N candidates with `type`, `value`, `score`) and key `elementInfo` fields (`tag`, `textContent`, `ariaAttrs`, `name`, `placeholder`, `rect`) from `overlay.js` → `flow.js` → backend step payload.
- **Fix `customLocator` Extraction in `overlay.js`:** Replace `loc.locators.custom` with `loc.locators.find(...)` (matching `smartVerification`).
- **Backend Multi-Strategy Execution:** Try `selector` first; on `NoSuchElement`, iterate fallback `locators[]`, then run weighted attribute/text similarity self-healing against live DOM candidates.
- **Audit Real Failure Logs:** Collect failing `selector` values from backend test runs and categorize them against Sections 4 & 6 (dynamic IDs vs. `:nth-of-type` vs. text drift vs. timing).
