import { createClient } from '@supabase/supabase-js';
import { config } from '../config.js';
import { findCollaboratorByPin } from '../collaborators.js';
import './style.css';

const $ = (id) => document.getElementById(id);
const roomFromUrl = new URLSearchParams(location.search).get('room');
const elements = {
  roomLabel: $('room-label'), presenceList: $('presence-list'), presenceCount: $('presence-count'),
  displayName: $('display-name'), connectionStatus: $('connection-status'), connectionLabel: $('connection-label'),
  shareButton: $('share-button'), newRoomButton: $('new-room-button'), manageRoomsButton: $('manage-rooms-button'),
  managerBackButton: $('manager-back-button'), roomManager: $('room-manager'), roomList: $('room-list'),
  homePrimaryButton: $('home-primary-button'), roomMenuButton: $('room-menu-button'), roomMenu: $('room-menu'),
  exportDesmosButton: $('export-desmos-button'), renameRoomMenuButton: $('rename-room-menu-button'),
  deleteRoomButton: $('delete-room-button'), createRoomButton: $('create-room-button'),
  welcomePanel: $('welcome-panel'), workspace: $('workspace'), workspaceMain: $('workspace-main'),
  calculator: $('calculator'), saveStatus: $('save-status'), footerMessage: $('footer-message'), toast: $('toast'),
  folderTree: $('folder-tree'), itemList: $('item-list'), currentFolderLabel: $('current-folder-label'),
  editorScreen: $('item-editor-screen'), editorBackButton: $('editor-back-button'),
  editorTitle: $('editor-title'), editorTypeLabel: $('editor-type-label'), editorLockLabel: $('editor-lock-label'),
  editorLastEdited: $('editor-last-edited'),
  editorFields: $('editor-fields'), editorPreview: $('editor-preview-calculator'),
  editorSaveButton: $('editor-save-button'), editorCancelButton: $('editor-cancel-button'),
  editorDeleteButton: $('editor-delete-button'), addExpressionButton: $('add-expression-button'),
  addNoteButton: $('add-note-button'), addTableButton: $('add-table-button'),
  addFolderButton: $('add-folder-button'), addSliderButton: $('add-slider-button'),
  reorderItemsButton: $('reorder-items-button'), orderScreen: $('item-order-screen'),
  orderFolderLabel: $('order-folder-label'), orderList: $('order-list'),
  orderBackButton: $('order-back-button'), orderCancelButton: $('order-cancel-button'),
  orderSaveButton: $('order-save-button'),
  historyButton: $('history-button'), historyModal: $('history-modal'),
  historyList: $('history-list'), historyCloseButton: $('history-close-button')
};

const hasPlaceholder = (value) => !value || value.includes('YOUR_');
const configReady = !hasPlaceholder(config.DESMOS_API_KEY) &&
  !hasPlaceholder(config.SUPABASE_URL) && !hasPlaceholder(config.SUPABASE_PUBLISHABLE_KEY);
const RECENT_ROOM_KEY = 'collab-desmos-recent-room';
const LOCAL_VIEWPORT_KEY_PREFIX = 'collab-desmos-local-viewport:';

function safeRandomId() {
  const raw = globalThis.crypto?.randomUUID?.() || ('id' + Date.now() + '_' + Math.random().toString(36).slice(2));
  return 'item_' + raw.replace(/-/g, '');
}

const clientId = getSessionValue('collab-desmos-client-id', safeRandomId());
const displayName = getSessionValue('collab-desmos-name', 'Guest ' + Math.floor(100 + Math.random() * 900));
const userColor = colorFor(clientId);

let supabase = null;
let calculator = null;
let previewCalculator = null;
let channel = null;
let currentRoomId = null;
let currentRoomName = '';
let currentRevision = 0;
let managerRevision = 0;
let managerItems = [];
let managerLocks = [];
let graphState = null;
let roomViewport = null;
let currentFolderId = null;
let activeCollaborator = null;
let currentEditor = null;
let orderDraft = null;
let activeOrderDrag = null;
let lockCleanupSent = false;
let editorHeartbeat = null;
let editorLockLost = false;
let toastTimer = null;
let isJoining = false;
let isApplyingGraphState = false;
let defaultViewportBounds = null;
const sliderSessions = new Map();

elements.displayName.value = displayName;

function getSessionValue(key, fallback) {
  try {
    const existing = sessionStorage.getItem(key);
    if (existing) return existing;
    sessionStorage.setItem(key, fallback);
  } catch {
    // Continue with an in-memory fallback.
  }
  return fallback;
}

function colorFor(value) {
  const palette = ['#3976d7', '#2d9a75', '#d47a36', '#8a65c7', '#c45b75', '#368eaa'];
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  return palette[hash % palette.length];
}

function showToast(message) {
  elements.toast.textContent = message;
  elements.toast.classList.add('visible');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => elements.toast.classList.remove('visible'), 3000);
}

function setConnection(state, label) {
  elements.connectionStatus.dataset.state = state;
  elements.connectionLabel.textContent = label;
}

function setSaveLabel(label) {
  elements.saveStatus.textContent = label;
}

function isValidBounds(bounds) {
  return Boolean(bounds) &&
    [bounds.left, bounds.right, bounds.bottom, bounds.top].every(Number.isFinite) &&
    bounds.right > bounds.left && bounds.top > bounds.bottom;
}

function getViewport(calc = calculator) {
  const b = calc?.graphpaperBounds?.mathCoordinates;
  if (!b) return null;
  const bounds = { left: b.left, right: b.right, bottom: b.bottom, top: b.top };
  return isValidBounds(bounds) ? bounds : null;
}

function getSavedViewport(roomId) {
  try {
    const value = localStorage.getItem(LOCAL_VIEWPORT_KEY_PREFIX + roomId);
    if (!value) return null;
    const parsed = JSON.parse(value);
    return isValidBounds(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function saveViewport(roomId, bounds) {
  if (!roomId || !isValidBounds(bounds)) return;
  try {
    localStorage.setItem(LOCAL_VIEWPORT_KEY_PREFIX + roomId, JSON.stringify(bounds));
  } catch (error) {
    console.warn('Could not save this browser viewport:', error);
  }
}

function getLock(itemId) {
  return managerLocks.find((lock) => lock.itemId === itemId &&
    new Date(lock.expiresAt).getTime() > Date.now()) || null;
}

function getItem(itemId) {
  return managerItems.find((item) => item.id === itemId) || null;
}

function directChildren(parentId) {
  return managerItems
    .filter((item) => (item.parentId || null) === (parentId || null))
    .sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0));
}

function normalizeLatexString(value) {
  return value === null || value === undefined ? '' : String(value);
}

function normalizeDesmosBoundStrings(bounds, keys) {
  if (!bounds || typeof bounds !== 'object') return bounds;
  const normalized = { ...bounds };
  for (const key of keys) {
    if (normalized[key] !== null && normalized[key] !== undefined) {
      normalized[key] = String(normalized[key]);
    }
  }
  return normalized;
}

function normalizeDesmosExpressionState(expression) {
  const normalized = { ...expression };

  // These fields are parsed as LaTeX strings by Desmos. Legacy expression
  // metadata can contain numeric values, which makes Calc.setState reject
  // the entire imported graph instead of loading later expressions/sliders.
  for (const key of ['latex', 'text', 'label', 'labelSize']) {
    if (key in normalized && normalized[key] !== null && normalized[key] !== undefined) {
      normalized[key] = String(normalized[key]);
    }
  }

  // The expression API accepts numeric styling values, but a serialized
  // Graph State is opaque and can route these through Desmos' LaTeX parser.
  // Serialize style dimensions/opacities as strings so values like 3 never
  // reach Calc.setState as a number.
  const parsedStyleFields = ['lineWidth', 'lineOpacity', 'pointSize', 'pointOpacity', 'fillOpacity'];
  for (const key of parsedStyleFields) {
    if (key in normalized && normalized[key] !== null && normalized[key] !== undefined) {
      normalized[key] = String(normalized[key]);
    }
  }

  normalized.sliderBounds = normalizeDesmosBoundStrings(normalized.sliderBounds, ['min', 'max', 'step']);
  normalized.parametricDomain = normalizeDesmosBoundStrings(normalized.parametricDomain, ['min', 'max']);
  normalized.polarDomain = normalizeDesmosBoundStrings(normalized.polarDomain, ['min', 'max']);

  if (normalized.type === 'table' && Array.isArray(normalized.columns)) {
    normalized.columns = normalized.columns.map((column) => {
      const safeColumn = { ...column };
      if ('latex' in safeColumn && safeColumn.latex !== null && safeColumn.latex !== undefined) {
        safeColumn.latex = String(safeColumn.latex);
      }
      if (Array.isArray(safeColumn.values)) {
        safeColumn.values = safeColumn.values.map((value) =>
          value === null || value === undefined ? '' : String(value)
        );
      }
      for (const key of parsedStyleFields) {
        if (key in safeColumn && safeColumn[key] !== null && safeColumn[key] !== undefined) {
          safeColumn[key] = String(safeColumn[key]);
        }
      }
      return safeColumn;
    });
  }

  return normalized;
}

const EXPRESSION_PRESET_GROUPS = [
  {
    label: 'Functions',
    items: [
      { id: 'linear-slope-intercept', label: 'Slope-intercept Form of Linear Equation', latex: 'y=mx+b' },
      { id: 'quadratic-vertex', label: 'Quadratic Function — Vertex Form', latex: 'y=a(x-h)^2+k' },
      { id: 'sine', label: 'Sine Function', latex: 'y=a\\sin(b(x+c))+d' },
      { id: 'cosine', label: 'Cosine Function', latex: 'y=a\\cos(b(x+c))+d' },
      { id: 'tangent', label: 'Tangent Function', latex: 'y=a\\tan(b(x+c))+d' },
      { id: 'exponential', label: 'Exponential Function', latex: 'y=ae^{b(x-h)}+k' },
      { id: 'logarithmic', label: 'Logarithmic Function', latex: 'y=c\\log_{a}(b(x-h))+k' }
    ]
  },
  {
    label: 'Conic Sections',
    items: [
      { id: 'circle', label: 'Circle — Standard Form', latex: '(x-h)^2+(y-k)^2=r^2' },
      { id: 'parabola-horizontal', label: 'Parabola — Horizontal Axis', latex: '(y-k)^2=4p(x-h)' },
      { id: 'parabola-vertical', label: 'Parabola — Vertical Axis', latex: '(x-h)^2=4p(y-k)' },
      { id: 'ellipse', label: 'Ellipse — Standard Form', latex: '\\frac{(x-h)^2}{a^2}+\\frac{(y-k)^2}{b^2}=1' },
      { id: 'hyperbola-horizontal', label: 'Hyperbola — Horizontal Transverse Axis', latex: '\\frac{(x-h)^2}{a^2}-\\frac{(y-k)^2}{b^2}=1' },
      { id: 'hyperbola-vertical', label: 'Hyperbola — Vertical Transverse Axis', latex: '\\frac{(y-k)^2}{a^2}-\\frac{(x-h)^2}{b^2}=1' }
    ]
  }
];

const DESMOS_RESERVED_SYMBOLS = new Set(['x', 'y', 'e', 'i', 'pi', 'theta', 'tau', 'infty']);

function normalizeVariableSymbol(symbol) {
  const value = String(symbol ?? '').trim();
  // Braced multi-index names share a canonical comparison form:
  // k_{1} -> k_1, r_{1,1} -> r_1,1.
  return value.replace(/_\{([A-Za-z0-9]+(?:,[A-Za-z0-9]+)*)\}/g, '_$1');
}

function isValidSliderVariable(symbol) {
  const value = String(symbol ?? '').trim();
  // Preserve existing names and allow comma-separated braced subscripts.
  return /^[A-Za-z][A-Za-z0-9_]*$/.test(value) ||
    /^[A-Za-z]_\{[A-Za-z0-9]+(?:,[A-Za-z0-9]+)*\}$/.test(value);
}

function assignmentSymbolFromLatex(latex) {
  const match = String(latex ?? '').trim().match(
    /^([A-Za-z](?:_(?:\{[A-Za-z0-9]+(?:,[A-Za-z0-9]+)*\}|[A-Za-z0-9]))?)(?:\s*\([^=]*\))?\s*=/
  );
  return match?.[1] ? normalizeVariableSymbol(match[1]) : null;
}

function collectDefinedSliderSymbols(items = []) {
  const defined = new Set();
  const add = (symbol) => {
    const value = normalizeVariableSymbol(symbol);
    if (/^[A-Za-z](?:_[A-Za-z0-9]+(?:,[A-Za-z0-9]+)*)?$/.test(value)) defined.add(value);
  };

  for (const item of items) {
    const content = item?.content || {};
    if (item?.kind === 'slider') add(content.variable);
    for (const latex of [content.latex, content.desmos?.latex, item?.latex]) {
      const assigned = assignmentSymbolFromLatex(latex);
      if (assigned) add(assigned);
    }
  }
  return defined;
}

function missingSliderVariables(latex, items = managerItems) {
  const source = String(latex ?? '');
  if (!source.trim()) return [];

  // Remove LaTeX commands / text operators, then tokenize each letter and its
  // optional subscript as one variable. Comma-separated braced indices such
  // as r_{1,1} stay together as one distinct symbol.
  const cleaned = source
    .replace(/\\operatorname\s*\{[^{}]*\}/g, ' ')
    .replace(/\\(?:mathrm|text|mathit)\s*\{[^{}]*\}/g, ' ')
    .replace(/\\[A-Za-z]+/g, ' ')
    .replace(/\b(?:sin|cos|tan|arcsin|arccos|arctan|sinh|cosh|tanh|sqrt|log|ln|abs|min|max|floor|ceil|round|mod|gcd|lcm)\b/gi, ' ');

  const hasTheta = /\\theta\b|\btheta\b/.test(source);
  const reserved = new Set(DESMOS_RESERVED_SYMBOLS);
  if (hasTheta) reserved.add('r');

  const defined = collectDefinedSliderSymbols(items);
  const tokens = cleaned.match(/[A-Za-z](?:_(?:\{[A-Za-z0-9]+(?:,[A-Za-z0-9]+)*\}|[A-Za-z0-9]))?/g) || [];
  const candidates = new Set(tokens.map(normalizeVariableSymbol));
  return Array.from(candidates)
    .filter((symbol) => !reserved.has(symbol) && !defined.has(symbol))
    .sort((a, b) => a.localeCompare(b));
}

function missingSliderVariablesForItem(item, items = managerItems) {
  if (!item || item.kind !== 'expression') return [];
  const content = item.content || {};
  return missingSliderVariables(content.latex ?? content.desmos?.latex ?? '', items);
}

function restrictionsFromContent(content = {}) {
  if (Array.isArray(content.restrictions)) {
    return content.restrictions.map((rule, index) => ({
      variable: rule?.variable === 'y' ? 'y' : 'x',
      operator: ['>', '>=', '<', '<='].includes(rule?.operator) ? rule.operator : '>=',
      value: rule?.value === null || rule?.value === undefined ? '' : String(rule.value),
      join: index === 0 ? 'and' : (rule?.join === 'or' ? 'or' : 'and')
    }));
  }

  // Backward compatibility: convert saved Domain / Range fields into
  // equivalent individual restrictions when an older item is opened.
  const legacy = [];
  const domain = content.domain || {};
  const range = content.range || {};
  if (String(domain.min ?? '').trim()) legacy.push({ variable: 'x', operator: '>=', value: String(domain.min), join: 'and' });
  if (String(domain.max ?? '').trim()) legacy.push({ variable: 'x', operator: '<=', value: String(domain.max), join: 'and' });
  if (String(range.min ?? '').trim()) legacy.push({ variable: 'y', operator: '>=', value: String(range.min), join: 'and' });
  if (String(range.max ?? '').trim()) legacy.push({ variable: 'y', operator: '<=', value: String(range.max), join: 'and' });
  return legacy;
}

function expressionLatexWithRestrictions(latex, restrictions = []) {
  const expression = String(latex ?? '').trim();
  const validRules = restrictions.filter((rule) =>
    rule && ['x', 'y'].includes(rule.variable) &&
    ['>', '>=', '<', '<='].includes(rule.operator) &&
    String(rule.value ?? '').trim() !== ''
  );
  if (!validRules.length) return expression;

  const operatorLatex = { '>': '>', '>=': '\\ge', '<': '<', '<=': '\\le' };
  const conditions = validRules.map((rule, index) => {
    const join = index === 0 ? '' : (rule.join === 'or' ? '\\operatorname{or}' : '\\operatorname{and}');
    return join + rule.variable + operatorLatex[rule.operator] + String(rule.value).trim();
  });
  return expression + ' \\left\\{' + conditions.join('') + '\\right\\}';
}

function toDesmosExpressions(items, overrideItem = null) {
  const list = items.slice();
  if (overrideItem) {
    const index = list.findIndex((item) => item.id === overrideItem.id);
    if (index >= 0) list[index] = overrideItem;
    else list.push(overrideItem);
  }

  // Desmos stores a flat expression array. Emit each folder followed by its
  // descendants so folder membership and visual order remain predictable.
  const ordered = [];
  const visited = new Set();
  function appendChildren(parentId) {
    list
      .filter((item) => (item.parentId || null) === (parentId || null))
      .sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0))
      .forEach((item) => {
        if (visited.has(item.id)) return;
        visited.add(item.id);
        ordered.push(item);
        if (item.kind === 'folder') appendChildren(item.id);
      });
  }
  appendChildren(null);
  list
    .filter((item) => !visited.has(item.id))
    .sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0))
    .forEach((item) => {
      visited.add(item.id);
      ordered.push(item);
      if (item.kind === 'folder') appendChildren(item.id);
    });

  return ordered
    .filter((item) => item.kind !== 'legacy')
    .filter((item) => {
      if (item.kind !== 'expression') return true;
      const content = item.content || {};
      const latex = content.latex ?? content.desmos?.latex ?? '';
      return missingSliderVariables(latex, ordered).length === 0;
    })
    .map((item) => {
      const parent = item.parentId ? { folderId: item.parentId } : {};
      const content = item.content || {};
      const raw = content.desmos || {};
      if (item.kind === 'folder') {
        return {
          ...raw,
          id: item.id,
          type: 'folder',
          title: item.title || 'Folder',
          collapsed: Boolean(content.collapsed ?? raw.collapsed),
          ...parent
        };
      }
      if (item.kind === 'note') {
        return { ...raw, id: item.id, type: 'text', text: content.text ?? raw.text ?? '', ...parent };
      }
      if (item.kind === 'table') {
        const originalColumns = raw.columns || [];
        return {
          ...raw,
          id: item.id,
          type: 'table',
          columns: (content.columns || originalColumns).map((column, index) => {
            const mergedColumn = {
              ...(originalColumns[index] || {}),
              ...(column || {}),
              hidden: Boolean(content.hidden ?? column?.hidden ?? originalColumns[index]?.hidden ?? false),
              dragMode: window.Desmos?.DragModes?.NONE || 'NONE'
            };
            // Desmos expects every explicit table cell to be a LaTeX string.
            // Older/migrated room data may contain numbers (e.g. 3), which
            // makes Calc.setState fail while parsing the entire graph.
            if (mergedColumn.latex !== undefined && mergedColumn.latex !== null) {
              mergedColumn.latex = String(mergedColumn.latex);
            }
            if (Array.isArray(mergedColumn.values)) {
              mergedColumn.values = mergedColumn.values.map((value) =>
                value === null || value === undefined ? '' : String(value)
              );
            }
            return mergedColumn;
          }),
          ...parent
        };
      }
      if (item.kind === 'slider') {
        return {
          ...raw,
          id: item.id,
          type: 'expression',
          // Slider expressions use LaTeX text, while slider bounds must
          // also be serialized as strings in Desmos graph state.
          latex: String(content.variable || 'a') + '=' + String(Number(content.value ?? 1)),
          sliderBounds: {
            min: String(content.min ?? 0),
            max: String(content.max ?? 10),
            step: String(content.step ?? 1)
          },
          color: content.color || raw.color || '#326fd1',
          dragMode: window.Desmos?.DragModes?.NONE || 'NONE',
          ...parent
        };
      }
      const styles = window.Desmos?.Styles || {};
      const styleName = content.lineStyle || raw.lineStyle || 'SOLID';
      return {
        ...raw,
        id: item.id,
        type: 'expression',
        latex: expressionLatexWithRestrictions(content.latex ?? raw.latex ?? '', restrictionsFromContent(content)),
        color: content.color || raw.color || '#326fd1',
        lineWidth: Number(content.lineWidth ?? raw.lineWidth ?? 2.5),
        lineOpacity: Number(content.lineOpacity ?? raw.lineOpacity ?? 1),
        lineStyle: styles[styleName] || styleName,
        hidden: Boolean(content.hidden ?? raw.hidden ?? false),
        dragMode: window.Desmos?.DragModes?.NONE || 'NONE',
        ...parent
      };
    })
    .map(normalizeDesmosExpressionState);
}

function stateForItems(items, overrideItem = null) {
  const state = structuredClone(graphState || {});
  state.expressions = { list: toDesmosExpressions(items, overrideItem) };
  return state;
}

function applyManagerItemsToCalculator(targetCalculator, overrideItem, bounds) {
  const state = stateForItems(managerItems, overrideItem);
  const expressions = state.expressions?.list || [];

  // Restore room-level graph settings and the complete manager state first.
  targetCalculator.setState(state, { allowUndo: false });

  // Keep this same rendering path for saved graphs and unsaved editor previews.
  // Then explicitly apply all Desmos API-managed items. setExpressions() is
  // the public API for creating/updating expressions, tables, and notes.
  // Folder rows are already included in setState because they are structural.
  const apiExpressions = expressions.filter((expression) => expression.type !== 'folder');
  if (apiExpressions.length) targetCalculator.setExpressions(apiExpressions);

  if (isValidBounds(bounds)) targetCalculator.setMathBounds(bounds);
  targetCalculator.resize();
}

function renderGraph() {
  if (!calculator || !graphState) return;
  const bounds = roomViewport || getSavedViewport(currentRoomId) || defaultViewportBounds;
  isApplyingGraphState = true;
  try {
    applyManagerItemsToCalculator(calculator, null, bounds);
  } finally {
    window.setTimeout(() => { isApplyingGraphState = false; }, 160);
  }
}

function renderPreview(overrideItem) {
  if (!previewCalculator || !graphState) return;
  // Capture the Preview's own view before setState() resets the calculator.
  // The main graph and the editor preview have independent, local viewports.
  const bounds = getViewport(previewCalculator) ||
    roomViewport ||
    getViewport(calculator) ||
    defaultViewportBounds;
  try {
    applyManagerItemsToCalculator(previewCalculator, overrideItem, bounds);
  } catch (error) {
    console.error('Preview could not be updated:', error);
    elements.editorPreview.dataset.previewError = error.message;
  }
}

function resizeCalculators() {
  requestAnimationFrame(() => {
    calculator?.resize();
    previewCalculator?.resize();
    window.setTimeout(() => {
      calculator?.resize();
      previewCalculator?.resize();
    }, 180);
  });
}

async function loadDesmos() {
  if (window.Desmos) return;
  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://www.desmos.com/api/v1.13/calculator.js?apiKey=' + encodeURIComponent(config.DESMOS_API_KEY);
    script.async = true;
    script.onload = resolve;
    script.onerror = () => reject(new Error('Unable to load Desmos. Check the API key and internet connection.'));
    document.head.appendChild(script);
  });
}

function calculatorOptions() {
  return {
    expressions: false,
    expressionsTopbar: false,
    settingsMenu: false,
    keypad: false,
    zoomButtons: true,
    pointsOfInterest: false,
    trace: false,
    folders: true,
    notes: true,
    images: false,
    sliders: true,
    actions: false,
    links: false,
    pasteGraphLink: false,
    lockViewport: false,
    autosize: true,
    projectorMode: false
  };
}

function initialiseCalculators() {
  calculator = window.Desmos.GraphingCalculator(elements.calculator, calculatorOptions());
  previewCalculator = window.Desmos.GraphingCalculator(elements.editorPreview, calculatorOptions());
  calculator.observe('graphpaperBounds', () => {
    if (!currentRoomId || isApplyingGraphState) return;
    roomViewport = getViewport();
    saveViewport(currentRoomId, roomViewport);
  });
  resizeCalculators();
}

async function callRpc(name, args) {
  const result = await supabase.rpc(name, args);
  if (result.error) throw result.error;
  return result.data;
}

async function loadManagerData({ silent = false } = {}) {
  if (!currentRoomId) return;
  if (!silent) setSaveLabel('Loading items…');
  const data = await callRpc('collab_manager_list', { p_room_id: currentRoomId });
  managerItems = Array.isArray(data?.items) ? data.items : [];
  managerLocks = Array.isArray(data?.locks) ? data.locks : [];
  managerRevision = Number(data?.revision || 0);
  renderFolderTree();
  renderItemList();
  renderGraph();
  if (currentEditor) updateEditorPreview();
  if (!silent) setSaveLabel('All changes saved');
}

function renderFolderTree() {
  elements.folderTree.replaceChildren();
  const allButton = document.createElement('button');
  allButton.type = 'button';
  allButton.className = 'folder-tree-item' + (currentFolderId === null ? ' active' : '');
  allButton.textContent = '▦  All Items';
  allButton.addEventListener('click', () => {
    currentFolderId = null;
    renderFolderTree();
    renderItemList();
  });
  elements.folderTree.appendChild(allButton);

  const folders = managerItems.filter((item) => item.kind === 'folder');
  function appendFolder(folder, depth) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'folder-tree-item' + (currentFolderId === folder.id ? ' active' : '');
    button.style.paddingLeft = (12 + depth * 17) + 'px';
    button.textContent = '▰  ' + (folder.title || 'Untitled folder');
    button.addEventListener('click', () => {
      currentFolderId = folder.id;
      renderFolderTree();
      renderItemList();
    });
    elements.folderTree.appendChild(button);
    folders.filter((child) => child.parentId === folder.id)
      .sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0))
      .forEach((child) => appendFolder(child, depth + 1));
  }
  folders.filter((folder) => !folder.parentId).forEach((folder) => appendFolder(folder, 0));
  const selected = currentFolderId ? getItem(currentFolderId) : null;
  elements.currentFolderLabel.textContent = selected ? selected.title : 'All Items';
}

function kindLabel(kind) {
  return ({
    expression: 'ƒ  Expression',
    note: '≡  Note',
    table: '▤  Table',
    folder: '▰  Folder',
    slider: '↔  Slider'
  })[kind] || 'Item';
}

function makeButton(label, className, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = label;
  button.addEventListener('click', onClick);
  return button;
}

async function toggleItemVisibility(item, button) {
  if (!item || !['expression', 'table'].includes(item.kind) || !currentRoomId) return;
  const tableColumns = item.kind === 'table'
    ? (item.content?.columns || item.content?.desmos?.columns || [])
    : [];
  const legacyTableHidden = tableColumns.length > 0 && tableColumns.every((column) => column.hidden === true);
  const wasHidden = Boolean(item.content?.hidden ?? item.content?.desmos?.hidden ?? legacyTableHidden);
  const nextHidden = !wasHidden;
  button.disabled = true;
  button.textContent = nextHidden ? 'Hiding…' : 'Showing…';

  let lockAcquired = false;
  try {
    lockAcquired = await acquireItemLock(item.id);
    if (!lockAcquired) {
      button.disabled = false;
      return;
    }

    const content = {
      ...(item.content || {}),
      hidden: nextHidden
    };
    const result = await callRpc('collab_manager_save_item', {
      p_room_id: currentRoomId,
      p_item_id: item.id,
      p_kind: item.kind,
      p_title: item.title || '',
      p_parent_id: item.parentId || null,
      p_content: content,
      p_sort_order: Number(item.sortOrder || 0),
      p_client_id: clientId,
      p_editor_name: activeCollaborator?.name || elements.displayName.value || 'Teammate'
    });
    const savedItem = result?.item;
    if (!savedItem?.id) throw new Error('The server did not return the updated item.');
    const index = managerItems.findIndex((entry) => entry.id === item.id);
    if (index >= 0) managerItems[index] = { ...managerItems[index], ...savedItem };
    managerRevision = Number(result?.revision || managerRevision);
    renderItemList();
    renderGraph();
    await channel?.send({
      type: 'broadcast',
      event: 'manager_changed',
      payload: { itemId: item.id, hidden: nextHidden, revision: managerRevision }
    });
    showToast(nextHidden ? 'Item hidden.' : 'Item shown.');
  } catch (error) {
    console.error('Could not update item visibility:', error);
    showToast(error.message || 'Could not change item visibility.');
    const retryButton = Array.from(elements.itemList.querySelectorAll('button'))
      .find((candidate) => candidate.dataset.visibilityItemId === item.id);
    if (retryButton) {
      retryButton.disabled = false;
      retryButton.textContent = wasHidden ? 'Show' : 'Hide';
    }
  } finally {
    if (lockAcquired) await releaseItemLock(item.id);
  }
}


function formatHistoryDate(value) {
  if (!value) return 'Time unavailable';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Time unavailable' : date.toLocaleString('zh-TW');
}

function summarizeHistorySnapshot(snapshot) {
  if (!snapshot) return '—';
  const content = snapshot.content || {};
  if (snapshot.kind === 'expression') {
    return String(content.latex || content.desmos?.latex || '(empty expression)');
  }
  if (snapshot.kind === 'slider') {
    return String(content.variable || 'a') + ' = ' + String(content.value ?? '—');
  }
  if (snapshot.kind === 'note') {
    return String(content.text || '').slice(0, 180) || '(empty note)';
  }
  if (snapshot.kind === 'table') {
    return String((content.columns || content.desmos?.columns || []).length) + ' columns';
  }
  if (snapshot.kind === 'folder') return 'Folder';
  return snapshot.kind || 'Item';
}

function renderEditHistory(entries) {
  elements.historyList.replaceChildren();
  if (!entries.length) {
    const empty = document.createElement('div');
    empty.className = 'history-empty';
    empty.textContent = 'No history yet. New changes in this room will appear here.';
    elements.historyList.appendChild(empty);
    return;
  }

  for (const entry of entries) {
    const card = document.createElement('article');
    card.className = 'history-entry';

    const heading = document.createElement('div');
    heading.className = 'history-entry-heading';
    const title = document.createElement('strong');
    title.textContent = entry.itemTitle || 'Untitled item';
    const action = document.createElement('span');
    action.className = 'history-action history-action-' + (entry.action || 'updated');
    action.textContent = ({ created: 'Created', updated: 'Edited', deleted: 'Deleted' })[entry.action] || 'Changed';
    heading.append(title, action);

    const byline = document.createElement('div');
    byline.className = 'history-entry-byline';
    byline.textContent = 'Edited by ' + (entry.editorName || 'Unknown') + ' · ' + formatHistoryDate(entry.changedAt);

    card.append(heading, byline);
    if (entry.action === 'updated' && entry.before && entry.after) {
      const comparison = document.createElement('div');
      comparison.className = 'history-entry-comparison';
      const before = document.createElement('p');
      before.textContent = 'Before: ' + summarizeHistorySnapshot(entry.before);
      const after = document.createElement('p');
      after.textContent = 'After: ' + summarizeHistorySnapshot(entry.after);
      comparison.append(before, after);
      card.appendChild(comparison);
    } else {
      const detail = document.createElement('p');
      detail.className = 'history-entry-detail';
      detail.textContent = summarizeHistorySnapshot(entry.after || entry.before);
      card.appendChild(detail);
    }
    elements.historyList.appendChild(card);
  }
}

async function loadEditHistory({ silent = false } = {}) {
  if (!currentRoomId) return;
  if (!silent) {
    const loading = document.createElement('div');
    loading.className = 'history-empty';
    loading.textContent = 'Loading edit history…';
    elements.historyList.replaceChildren(loading);
  }
  try {
    const result = await callRpc('collab_manager_list_history', {
      p_room_id: currentRoomId,
      p_limit: 100
    });
    renderEditHistory(Array.isArray(result?.history) ? result.history : []);
  } catch (error) {
    console.error('Could not load edit history:', error);
    const message = document.createElement('div');
    message.className = 'history-empty history-error';
    message.textContent = 'Could not load history: ' + (error.message || 'Unknown error');
    elements.historyList.replaceChildren(message);
  }
}

async function openHistoryWindow() {
  if (!currentRoomId) return;
  elements.historyModal.hidden = false;
  await loadEditHistory();
}

function closeHistoryWindow() {
  elements.historyModal.hidden = true;
}

function renderItemList() {
  elements.itemList.replaceChildren();
  const items = directChildren(currentFolderId);
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'manager-empty';
    empty.textContent = currentFolderId
      ? 'This folder is empty. Add an item or create a subfolder.'
      : 'No items yet. Add an expression, note, table, folder, or slider.';
    elements.itemList.appendChild(empty);
    return;
  }

  for (const item of items) {
    const row = document.createElement('article');
    row.className = 'manager-item-row';
    const main = document.createElement('div');
    main.className = 'manager-item-main';
    const typeBlock = document.createElement('div');
    typeBlock.className = 'manager-item-type-block';
    const type = document.createElement('span');
    type.className = 'item-kind item-kind-' + item.kind;
    type.textContent = kindLabel(item.kind);
    typeBlock.appendChild(type);
    if (item.kind === 'expression') {
      const missing = missingSliderVariablesForItem(item, managerItems);
      if (missing.length) {
        const warning = document.createElement('span');
        warning.className = 'missing-sliders-warning';
        warning.textContent = '⚠';
        const warningText = '⚠ Missing slider(s): ' + missing.join(', ') + '. Create these manually in the Manager to display this expression.';
        warning.dataset.tooltip = warningText;
        warning.setAttribute('role', 'img');
        warning.setAttribute('tabindex', '0');
        warning.setAttribute('aria-label', warningText);
        typeBlock.appendChild(warning);
      }
    }
    const title = document.createElement('strong');
    title.className = 'manager-item-title';
    title.textContent = item.title || 'Untitled';
    const summary = document.createElement('span');
    summary.className = 'manager-item-summary';
    if (item.kind === 'expression') {
      summary.classList.add('manager-expression-summary');
      const expressionLatex = document.createElement('span');
      expressionLatex.className = 'manager-expression-latex';
      expressionLatex.textContent = item.content?.latex || '';
      summary.appendChild(expressionLatex);

      const allRestrictions = restrictionsFromContent(item.content || {}).filter((rule) =>
        ['x', 'y'].includes(rule.variable) &&
        ['>', '>=', '<', '<='].includes(rule.operator) &&
        String(rule.value ?? '').trim() !== ''
      );
      if (allRestrictions.length) {
        const restrictionPreview = document.createElement('span');
        restrictionPreview.className = 'manager-restriction-preview';
        const operatorSymbols = { '>': '>', '>=': '≥', '<': '<', '<=': '≤' };
        const fullText = allRestrictions.map((rule, index) =>
          (index ? (rule.join === 'or' ? ' OR ' : ' AND ') : '') +
          rule.variable + ' ' + operatorSymbols[rule.operator] + ' ' + String(rule.value).trim()
        ).join('');
        restrictionPreview.title = 'Restrictions: ' + fullText;
        allRestrictions.slice(0, 2).forEach((rule, index) => {
          const chip = document.createElement('span');
          chip.className = 'manager-restriction-chip';
          const connector = index === 0 ? '' : (rule.join === 'or' ? 'OR ' : 'AND ');
          chip.textContent = connector + rule.variable + ' ' + operatorSymbols[rule.operator] + ' ' + String(rule.value).trim();
          restrictionPreview.appendChild(chip);
        });
        if (allRestrictions.length > 2) {
          const ellipsis = document.createElement('span');
          ellipsis.className = 'manager-restriction-ellipsis';
          ellipsis.textContent = '…';
          ellipsis.title = (allRestrictions.length - 2) + ' more restrictions';
          restrictionPreview.appendChild(ellipsis);
        }
        summary.appendChild(restrictionPreview);
      }
    } else if (item.kind === 'note') summary.textContent = String(item.content?.text || '').slice(0, 100);
    else if (item.kind === 'slider') summary.textContent = (item.content?.variable || 'a') + ' = ' + (item.content?.value ?? 1);
    else if (item.kind === 'table') summary.textContent = (item.content?.columns || []).length + ' columns';
    else summary.textContent = directChildren(item.id).length + ' items';
    main.append(typeBlock, title, summary);

    const actions = document.createElement('div');
    actions.className = 'manager-item-actions';
    const lock = getLock(item.id);
    if (item.kind === 'slider') {
      const slider = document.createElement('input');
      slider.type = 'range';
      slider.className = 'manager-slider';
      slider.min = String(item.content?.min ?? 0);
      slider.max = String(item.content?.max ?? 10);
      slider.step = String(item.content?.step ?? 1);
      slider.value = String(item.content?.value ?? 1);
      slider.disabled = Boolean(lock && lock.clientId !== clientId);
      slider.setAttribute('aria-label', (item.content?.variable || 'Slider') + ' value');
      const output = document.createElement('output');
      output.className = 'slider-value';
      output.textContent = slider.value;
      slider.addEventListener('pointerdown', () => void startSliderSession(item, slider, output));
      slider.addEventListener('focus', () => void startSliderSession(item, slider, output));
      slider.addEventListener('input', () => {
        output.textContent = slider.value;
        queueSliderValue(item, slider, output);
      });
      slider.addEventListener('pointerup', () => void endSliderSession(item.id));
      slider.addEventListener('pointercancel', () => void endSliderSession(item.id));
      slider.addEventListener('change', () => void endSliderSession(item.id));
      slider.addEventListener('blur', () => void endSliderSession(item.id));
      actions.append(slider, output);
    }
    if (['expression', 'table'].includes(item.kind)) {
      const tableColumns = item.kind === 'table'
        ? (item.content?.columns || item.content?.desmos?.columns || [])
        : [];
      const legacyTableHidden = tableColumns.length > 0 && tableColumns.every((column) => column.hidden === true);
      const hidden = Boolean(item.content?.hidden ?? item.content?.desmos?.hidden ?? legacyTableHidden);
      const visibilityButton = makeButton(hidden ? 'Show' : 'Hide', 'button button-visibility', () => {
        void toggleItemVisibility(item, visibilityButton);
      });
      visibilityButton.dataset.visibilityItemId = item.id;
      visibilityButton.title = hidden ? 'Show this item on the graph' : 'Hide this item from the graph';
      visibilityButton.setAttribute('aria-pressed', String(!hidden));
      visibilityButton.disabled = Boolean(lock && lock.clientId !== clientId);
      actions.appendChild(visibilityButton);
    }
    if (lock && lock.clientId !== clientId) {
      const lockNote = document.createElement('span');
      lockNote.className = 'item-lock-note';
      lockNote.textContent = 'Editing: ' + lock.editorName;
      actions.appendChild(lockNote);
    } else {
      actions.appendChild(makeButton(item.kind === 'slider' ? 'Settings' : 'Edit', 'button button-quiet', () => void openEditor(item.id)));
    }
    if (item.kind === 'folder') {
      actions.appendChild(makeButton('Open', 'button button-quiet', () => {
        currentFolderId = item.id;
        renderFolderTree();
        renderItemList();
      }));
    }
    const deleteButton = makeButton('Delete', 'button button-danger-quiet', () => void deleteItem(item));
    deleteButton.disabled = Boolean(lock && lock.clientId !== clientId);
    actions.appendChild(deleteButton);
    row.append(main, actions);
    elements.itemList.appendChild(row);
  }
}

function renderOrderList() {
  elements.orderList.replaceChildren();
  const items = orderDraft?.items || [];
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'manager-empty';
    empty.textContent = 'There are no items at this level to arrange.';
    elements.orderList.appendChild(empty);
    elements.orderSaveButton.disabled = true;
    return;
  }

  for (const item of items) {
    const row = document.createElement('article');
    row.className = 'order-item-row';
    row.dataset.sortItemId = item.id;
    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'order-drag-handle';
    handle.textContent = '⠿';
    handle.setAttribute('aria-label', 'Drag to reorder ' + (item.title || 'item'));
    handle.title = 'Drag to change order';
    handle.addEventListener('pointerdown', (event) => startOrderDrag(event, item.id));

    const type = document.createElement('span');
    type.className = 'item-kind item-kind-' + item.kind;
    type.textContent = kindLabel(item.kind);
    const details = document.createElement('div');
    details.className = 'order-item-details';
    const title = document.createElement('strong');
    title.textContent = item.title || 'Untitled';
    const summary = document.createElement('span');
    if (item.kind === 'expression') summary.textContent = item.content?.latex || '';
    else if (item.kind === 'slider') summary.textContent = (item.content?.variable || 'a') + ' = ' + (item.content?.value ?? 1);
    else if (item.kind === 'note') summary.textContent = String(item.content?.text || '').slice(0, 90);
    else if (item.kind === 'table') summary.textContent = (item.content?.columns || []).length + ' columns';
    else summary.textContent = directChildren(item.id).length + ' items';
    details.append(title, summary);
    row.append(handle, type, details);
    elements.orderList.appendChild(row);
  }
  elements.orderSaveButton.disabled = items.length < 2;
  syncOrderDraftFromDom();
}

function syncOrderDraftFromDom() {
  if (!orderDraft) return;
  orderDraft.itemIds = Array.from(elements.orderList.querySelectorAll('[data-sort-item-id]'))
    .map((row) => row.dataset.sortItemId);
}

function findOrderRow(itemId) {
  return Array.from(elements.orderList.querySelectorAll('[data-sort-item-id]'))
    .find((row) => row.dataset.sortItemId === itemId) || null;
}

function startOrderDrag(event, itemId) {
  if (event.button !== 0 || !orderDraft) return;
  const row = findOrderRow(itemId);
  if (!row) return;
  event.preventDefault();
  activeOrderDrag = { itemId, pointerId: event.pointerId };
  row.classList.add('is-dragging');
  event.currentTarget.setPointerCapture?.(event.pointerId);
  document.addEventListener('pointermove', moveOrderDrag, { passive: false });
  document.addEventListener('pointerup', finishOrderDrag);
  document.addEventListener('pointercancel', finishOrderDrag);
}

function moveOrderDrag(event) {
  if (!activeOrderDrag || event.pointerId !== activeOrderDrag.pointerId) return;
  event.preventDefault();
  const dragged = findOrderRow(activeOrderDrag.itemId);
  const target = document.elementFromPoint(event.clientX, event.clientY)?.closest?.('[data-sort-item-id]');
  if (!dragged || !target || target === dragged || !elements.orderList.contains(target)) return;
  const rect = target.getBoundingClientRect();
  const insertAfter = event.clientY > rect.top + rect.height / 2;
  if (insertAfter) {
    if (target.nextElementSibling !== dragged) elements.orderList.insertBefore(dragged, target.nextElementSibling);
  } else if (dragged.nextElementSibling !== target) {
    elements.orderList.insertBefore(dragged, target);
  }
  syncOrderDraftFromDom();
}

function finishOrderDrag(event) {
  if (!activeOrderDrag || (event.pointerId !== undefined && event.pointerId !== activeOrderDrag.pointerId)) return;
  findOrderRow(activeOrderDrag.itemId)?.classList.remove('is-dragging');
  document.removeEventListener('pointermove', moveOrderDrag);
  document.removeEventListener('pointerup', finishOrderDrag);
  document.removeEventListener('pointercancel', finishOrderDrag);
  activeOrderDrag = null;
  syncOrderDraftFromDom();
}

function openOrderScreen() {
  if (!currentRoomId) return;
  const items = directChildren(currentFolderId);
  const folder = currentFolderId ? getItem(currentFolderId) : null;
  orderDraft = {
    parentId: currentFolderId,
    items: items.map((item) => ({ ...item })),
    itemIds: items.map((item) => item.id)
  };
  elements.orderFolderLabel.textContent = folder
    ? 'Folder: ' + (folder.title || 'Untitled folder')
    : 'Root level · All Items';
  elements.workspaceMain.hidden = true;
  elements.editorScreen.hidden = true;
  elements.orderScreen.hidden = false;
  renderOrderList();
}

function closeOrderScreen() {
  if (!orderDraft) return;
  finishOrderDrag({});
  orderDraft = null;
  elements.orderScreen.hidden = true;
  elements.workspaceMain.hidden = false;
  resizeCalculators();
}

async function saveItemOrder() {
  if (!orderDraft || !currentRoomId) return;
  syncOrderDraftFromDom();
  if (orderDraft.itemIds.length < 2) {
    closeOrderScreen();
    return;
  }
  elements.orderSaveButton.disabled = true;
  elements.orderSaveButton.textContent = 'Saving…';
  try {
    const result = await callRpc('collab_manager_reorder_items', {
      p_room_id: currentRoomId,
      p_parent_id: orderDraft.parentId,
      p_item_ids: orderDraft.itemIds,
      p_editor_name: activeCollaborator?.name || elements.displayName.value || 'Teammate'
    });
    managerRevision = Number(result?.revision || managerRevision);
    const reorderedIds = orderDraft.itemIds.slice();
    closeOrderScreen();
    await loadManagerData({ silent: true });
    await channel?.send({
      type: 'broadcast',
      event: 'manager_changed',
      payload: { reordered: true, itemIds: reorderedIds, revision: managerRevision }
    });
    showToast('Display order saved and synced.');
  } catch (error) {
    console.error('Could not save item order:', error);
    showToast(error.message || 'Could not save the display order.');
  } finally {
    elements.orderSaveButton.disabled = (orderDraft?.itemIds.length || 0) < 2;
    elements.orderSaveButton.textContent = 'Save order';
  }
}

async function acquireItemLock(itemId) {
  const personName = activeCollaborator?.name || elements.displayName.value || 'Teammate';
  const result = await callRpc('collab_manager_acquire_lock', {
    p_room_id: currentRoomId,
    p_item_id: itemId,
    p_client_id: clientId,
    p_editor_name: personName
  });
  if (!result?.acquired) {
    await loadManagerData({ silent: true });
    showToast((result?.editorName || 'Another collaborator') + ' is editing this item.');
    return false;
  }
  await channel?.send({ type: 'broadcast', event: 'manager_lock_changed', payload: { itemId, clientId } });
  return true;
}

function releaseClientLocksOnPageExit() {
  if (lockCleanupSent || !currentRoomId || !config.SUPABASE_URL || !config.SUPABASE_PUBLISHABLE_KEY) return;
  lockCleanupSent = true;
  const endpoint = config.SUPABASE_URL.replace(/\/+$/, '') + '/rest/v1/rpc/collab_manager_release_client_locks';
  const payload = JSON.stringify({ p_room_id: currentRoomId, p_client_id: clientId });
  try {
    // keepalive lets the browser finish this small RPC while the tab is closing.
    // Publishable keys belong in the apikey header, not Authorization.
    void fetch(endpoint, {
      method: 'POST',
      mode: 'cors',
      keepalive: true,
      headers: {
        apikey: config.SUPABASE_PUBLISHABLE_KEY,
        'Content-Type': 'application/json',
        Prefer: 'return=minimal'
      },
      body: payload
    }).catch((error) => console.warn('Exit lock cleanup request failed:', error));
  } catch (error) {
    console.warn('Could not queue exit lock cleanup:', error);
  }
}

async function releaseItemLock(itemId) {
  if (!currentRoomId || !itemId) return;
  try {
    await callRpc('collab_manager_release_lock', {
      p_room_id: currentRoomId,
      p_item_id: itemId,
      p_client_id: clientId
    });
    await channel?.send({ type: 'broadcast', event: 'manager_lock_changed', payload: { itemId, released: true } });
  } catch (error) {
    console.warn('Could not release item lock:', error);
  }
}

function stopEditorHeartbeat() {
  if (editorHeartbeat) window.clearInterval(editorHeartbeat);
  editorHeartbeat = null;
}

function startEditorHeartbeat(itemId) {
  stopEditorHeartbeat();
  editorLockLost = false;
  const renewLock = async () => {
    if (!currentRoomId || !currentEditor || currentEditor.id !== itemId) return;
    try {
      const result = await callRpc('collab_manager_acquire_lock', {
        p_room_id: currentRoomId,
        p_item_id: itemId,
        p_client_id: clientId,
        p_editor_name: activeCollaborator?.name || elements.displayName.value || 'Teammate'
      });
      if (!result?.acquired) {
        editorLockLost = true;
        elements.editorLockLabel.textContent = 'Lock lost — ' + (result?.editorName || 'another editor') + ' owns this item';
        elements.editorSaveButton.disabled = true;
        stopEditorHeartbeat();
      }
    } catch (error) {
      console.warn('Editor lock heartbeat failed:', error);
    }
  };
  void renewLock();
  editorHeartbeat = window.setInterval(renewLock, 25000);
}

function fieldLabel(label, control, hint = '') {
  const wrap = document.createElement('label');
  wrap.className = 'editor-field';
  const title = document.createElement('span');
  title.className = 'editor-field-label';
  title.textContent = label;
  wrap.append(title, control);
  if (hint) {
    const help = document.createElement('small');
    help.textContent = hint;
    wrap.appendChild(help);
  }
  return wrap;
}

function createControl(tag, props = {}) {
  const control = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'value') control.value = value;
    else control.setAttribute(key, String(value));
  }
  control.classList.add('editor-control');
  return control;
}

function parseTableText(value) {
  const lines = String(value || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) throw new Error('A table needs a header row and at least one data row.');
  const separator = lines[0].includes('\t') ? '\t' : ',';
  const rows = lines.map((line) => line.split(separator).map((cell) => cell.trim()));
  const headers = rows.shift();
  if (headers.length < 2 || headers.some((header) => !header)) {
    throw new Error('Enter at least two column names in the first row.');
  }
  return headers.map((latex, index) => ({
    latex,
    values: rows.map((row) => row[index] ?? '')
  }));
}

function tableTextFromContent(content) {
  const columns = content?.columns || [];
  if (!columns.length) return 'x,y\n1,1\n2,4\n3,9';
  const rowCount = Math.max(0, ...columns.map((column) => (column.values || []).length));
  const rows = [columns.map((column) => column.latex).join(',')];
  for (let index = 0; index < rowCount; index += 1) {
    rows.push(columns.map((column) => column.values?.[index] ?? '').join(','));
  }
  return rows.join('\n');
}

function currentDraftFromForm() {
  if (!currentEditor) return null;
  const fields = currentEditor.controls;
  const title = fields.title?.value.trim() || (currentEditor.kind[0].toUpperCase() + currentEditor.kind.slice(1));
  // Preserve unedited legacy Desmos metadata when saving through the custom editor.
  let content = structuredClone(currentEditor.originalContent || {});
  if (currentEditor.kind === 'expression') {
    const { domain: legacyDomain, range: legacyRange, ...preservedContent } = content;
    content = {
      ...preservedContent,
      latex: fields.latex.value.trim(),
      restrictions: fields.getRestrictions(),
      color: fields.color.value,
      lineWidth: Number(fields.lineWidth.value),
      lineOpacity: 1 - Math.max(0, Math.min(100, Number(fields.lineOpacity.value))) / 100,
      lineStyle: fields.lineStyle.value
    };
  } else if (currentEditor.kind === 'note') {
    content = { ...content, text: fields.text.value };
  } else if (currentEditor.kind === 'table') {
    content = { ...content, columns: parseTableText(fields.table.value) };
  } else if (currentEditor.kind === 'slider') {
    content = {
      ...content,
      variable: fields.variable.value.trim(),
      value: Number(fields.value.value),
      min: Number(fields.min.value),
      max: Number(fields.max.value),
      step: Number(fields.step.value),
      color: content.color || '#326fd1'
    };
  }
  return {
    id: currentEditor.id,
    kind: currentEditor.kind,
    title,
    parentId: currentEditor.parentId,
    sortOrder: currentEditor.sortOrder,
    content
  };
}

function updateLatexPreview(draft) {
  const target = currentEditor?.controls?.latexPreview;
  if (!target || draft?.kind !== 'expression') return;
  const latex = expressionLatexWithRestrictions(
    draft.content.latex || '',
    draft.content.restrictions || []
  );
  target.replaceChildren();
  target.classList.remove('is-fallback');
  if (!latex) {
    target.textContent = 'Your formatted equation will appear here.';
    return;
  }
  if (window.katex?.render) {
    window.katex.render(latex, target, {
      displayMode: true,
      throwOnError: false,
      strict: 'ignore',
      macros: { '\\abs': '\\left|#1\\right|' }
    });
  } else {
    target.classList.add('is-fallback');
    target.textContent = latex;
  }
}

function updateEditorPreview() {
  try {
    const draft = currentDraftFromForm();
    if (draft) {
      if (draft.kind === 'expression') {
        updateLatexPreview(draft);
        const missing = missingSliderVariables(
          draft.content.latex,
          [...managerItems.filter((item) => item.id !== draft.id), draft]
        );
        const notice = currentEditor?.controls?.missingParameterNote;
        if (notice) {
          notice.hidden = missing.length === 0;
          notice.textContent = missing.length
            ? '⚠ Missing slider(s): ' + missing.join(', ') + '. Create these manually in the Manager to display this expression.'
            : '';
        }
      }
      renderPreview(draft);
    }
  } catch (error) {
    elements.editorPreview.dataset.previewError = error.message;
  }
}

function buildEditorFields(item, kind) {
  elements.editorFields.replaceChildren();
  const controls = {};
  const title = createControl('input', { type: 'text', maxlength: '120', value: item?.title || ('New ' + kind) });
  controls.title = title;
  elements.editorFields.appendChild(fieldLabel('Item name', title));

  function addTextArea(key, value, label, hint = '') {
    const control = createControl('textarea', { rows: '4', value });
    controls[key] = control;
    elements.editorFields.appendChild(fieldLabel(label, control, hint));
  }
  function addInput(key, type, value, label, attrs = {}) {
    const control = createControl('input', { type, value, ...attrs });
    controls[key] = control;
    elements.editorFields.appendChild(fieldLabel(label, control));
  }

  const content = item?.content || {};
  if (kind === 'expression') {
    const latexField = document.createElement('div');
    latexField.className = 'editor-field expression-editor-field';

    const latexHeading = document.createElement('div');
    latexHeading.className = 'expression-editor-heading';
    const latexLabel = document.createElement('span');
    latexLabel.className = 'editor-field-label';
    latexLabel.textContent = 'Expression (LaTeX)';

    const presetSelect = createControl('select');
    presetSelect.classList.add('expression-presets-select');
    presetSelect.setAttribute('aria-label', 'Insert a function preset');
    const presetPlaceholder = document.createElement('option');
    presetPlaceholder.value = '';
    presetPlaceholder.textContent = '＋ Insert preset…';
    presetSelect.appendChild(presetPlaceholder);
    EXPRESSION_PRESET_GROUPS.forEach((group) => {
      const optgroup = document.createElement('optgroup');
      optgroup.label = group.label;
      group.items.forEach((preset) => {
        const option = document.createElement('option');
        option.value = preset.id;
        option.textContent = preset.label;
        optgroup.appendChild(option);
      });
      presetSelect.appendChild(optgroup);
    });
    latexHeading.append(latexLabel, presetSelect);

    const latexInput = createControl('textarea', { rows: '4', value: content.latex || 'y=x^2' });
    controls.latex = latexInput;

    const latexPreviewPanel = document.createElement('div');
    latexPreviewPanel.className = 'latex-preview-panel';
    const latexPreviewHeading = document.createElement('div');
    latexPreviewHeading.className = 'latex-preview-heading';
    latexPreviewHeading.textContent = 'LATEX PREVIEW';
    const latexPreview = document.createElement('div');
    latexPreview.className = 'latex-preview-content';
    latexPreview.textContent = 'Your formatted equation will appear here.';
    controls.latexPreview = latexPreview;
    latexPreviewPanel.append(latexPreviewHeading, latexPreview);

    const missingNote = document.createElement('p');
    missingNote.className = 'missing-parameter-note';
    missingNote.hidden = true;
    controls.missingParameterNote = missingNote;

    latexField.append(latexHeading, latexInput, latexPreviewPanel, missingNote);
    elements.editorFields.appendChild(latexField);

    presetSelect.addEventListener('change', () => {
      const selectedPreset = EXPRESSION_PRESET_GROUPS
        .flatMap((group) => group.items)
        .find((preset) => preset.id === presetSelect.value);
      if (!selectedPreset) return;
      latexInput.value = selectedPreset.latex;
      presetSelect.value = '';
      updateEditorPreview();
      latexInput.focus();
    });

    const restrictionSection = document.createElement('section');
    restrictionSection.className = 'restriction-settings';

    const restrictionHeading = document.createElement('div');
    restrictionHeading.className = 'restriction-heading';
    const restrictionTitle = document.createElement('strong');
    restrictionTitle.textContent = 'Restrictions';
    const addRestrictionButton = document.createElement('button');
    addRestrictionButton.type = 'button';
    addRestrictionButton.className = 'button button-quiet restriction-add-button';
    addRestrictionButton.textContent = '+ Add restriction';
    restrictionHeading.append(restrictionTitle, addRestrictionButton);

    const restrictionHint = document.createElement('p');
    restrictionHint.className = 'restriction-hint';
    restrictionHint.textContent = 'Add conditions using x or y, choose a comparison, and connect conditions with AND / OR. Leave the list empty for no restrictions.';

    const restrictionList = document.createElement('div');
    restrictionList.className = 'restriction-list';
    controls.restrictionList = restrictionList;

    function readRestrictionRows() {
      return Array.from(restrictionList.querySelectorAll('.restriction-entry')).map((entry, index) => ({
        variable: entry.querySelector('[data-role="variable"]').value,
        operator: entry.querySelector('[data-role="operator"]').value,
        value: entry.querySelector('[data-role="value"]').value.trim(),
        // The connector is rendered in a small row immediately before this entry.
        join: index === 0 ? 'and' : (entry.previousElementSibling?.querySelector('[data-role="join"]')?.value || 'and')
      }));
    }

    function makeRestrictionSelect(role, choices, selectedValue, label) {
      const select = document.createElement('select');
      select.className = 'editor-control';
      select.dataset.role = role;
      select.setAttribute('aria-label', label);
      choices.forEach(([value, text]) => {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = text;
        select.appendChild(option);
      });
      select.value = selectedValue;
      return select;
    }

    function renderRestrictionRows(rules) {
      restrictionList.replaceChildren();
      if (!rules.length) {
        const empty = document.createElement('p');
        empty.className = 'restriction-empty';
        empty.textContent = 'No restrictions added.';
        restrictionList.appendChild(empty);
        return;
      }

      rules.forEach((rule, index) => {
        if (index > 0) {
          const joinRow = document.createElement('div');
          joinRow.className = 'restriction-join-row';
          const joinLabel = document.createElement('span');
          joinLabel.textContent = 'Combine with previous';
          const joinSelect = makeRestrictionSelect(
            'join',
            [['and', 'AND'], ['or', 'OR']],
            rule.join || 'and',
            'Combine with previous restriction'
          );
          joinSelect.classList.add('restriction-join-control');
          joinRow.append(joinLabel, joinSelect);
          restrictionList.appendChild(joinRow);
        }

        const entry = document.createElement('div');
        entry.className = 'restriction-entry';

        const variableSelect = makeRestrictionSelect(
          'variable',
          [['x', 'x'], ['y', 'y']],
          rule.variable || 'x',
          'Restriction variable'
        );
        const operatorSelect = makeRestrictionSelect(
          'operator',
          [['>', '>'], ['>=', '≥'], ['<', '<'], ['<=', '≤']],
          rule.operator || '>=',
          'Comparison operator'
        );
        const valueInput = createControl('input', {
          type: 'number',
          step: 'any',
          value: rule.value ?? '',
          placeholder: 'Number'
        });
        valueInput.dataset.role = 'value';
        valueInput.setAttribute('aria-label', 'Restriction value');

        const removeButton = document.createElement('button');
        removeButton.type = 'button';
        removeButton.className = 'restriction-remove-button';
        removeButton.dataset.action = 'remove-restriction';
        removeButton.setAttribute('aria-label', 'Remove restriction');
        removeButton.title = 'Remove restriction';
        removeButton.textContent = '×';

        entry.append(variableSelect, operatorSelect, valueInput, removeButton);
        restrictionList.appendChild(entry);
      });
    }

    renderRestrictionRows(restrictionsFromContent(content));
    controls.getRestrictions = () => readRestrictionRows().filter((rule) => rule.value !== '');

    addRestrictionButton.addEventListener('click', () => {
      const rules = readRestrictionRows();
      rules.push({ variable: 'x', operator: '>=', value: '', join: 'and' });
      renderRestrictionRows(rules);
      updateEditorPreview();
    });

    restrictionList.addEventListener('click', (event) => {
      const removeButton = event.target.closest('[data-action="remove-restriction"]');
      if (!removeButton) return;
      const entry = removeButton.closest('.restriction-entry');
      const rows = Array.from(restrictionList.querySelectorAll('.restriction-entry'));
      const index = rows.indexOf(entry);
      const rules = readRestrictionRows();
      if (index >= 0) rules.splice(index, 1);
      renderRestrictionRows(rules);
      updateEditorPreview();
    });
    restrictionList.addEventListener('input', updateEditorPreview);
    restrictionList.addEventListener('change', updateEditorPreview);

    const restrictionColumns = document.createElement('div');
    restrictionColumns.className = 'restriction-column-labels';
    ['Variable', 'Operator', 'Value', ''].forEach((text) => {
      const label = document.createElement('span');
      label.textContent = text;
      restrictionColumns.appendChild(label);
    });

    restrictionSection.append(restrictionHeading, restrictionHint, restrictionColumns, restrictionList);
    elements.editorFields.appendChild(restrictionSection);

    addInput('color', 'color', content.color || '#326fd1', 'Color');
    addInput('lineWidth', 'number', String(content.lineWidth ?? 2.5), 'Line Thickness', { min: '0.5', max: '12', step: '0.25' });
    addInput('lineOpacity', 'range', String(Math.round((1 - Number(content.lineOpacity ?? 1)) * 100)), 'Line Transparency', { min: '0', max: '100', step: '1' });
    const select = createControl('select');
    [['SOLID', 'Solid'], ['DASHED', 'Dashed'], ['DOTTED', 'Dotted']].forEach((option) => {
      const element = document.createElement('option');
      element.value = option[0];
      element.textContent = option[1];
      select.appendChild(element);
    });
    select.value = content.lineStyle || 'SOLID';
    controls.lineStyle = select;
    elements.editorFields.appendChild(fieldLabel('Line Style', select));
  } else if (kind === 'note') {
    addTextArea('text', content.text || '', 'Note content', 'Text will be stored as a Note item.');
  } else if (kind === 'table') {
    addTextArea('table', tableTextFromContent(content), 'Table data', 'CSV or tab-separated values. First row = column names; following rows = data.');
  } else if (kind === 'slider') {
    addInput('variable', 'text', content.variable || 'a', 'Variable name', {
      pattern: '[A-Za-z][A-Za-z0-9_]*|[A-Za-z]_\\{[A-Za-z0-9]+(,[A-Za-z0-9]+)*\\}',
      placeholder: 'e.g. k_1 or r_{1,1}'
    });
    addInput('value', 'number', String(content.value ?? 1), 'Initial value');
    addInput('min', 'number', String(content.min ?? 0), 'Minimum');
    addInput('max', 'number', String(content.max ?? 10), 'Maximum');
    addInput('step', 'number', String(content.step ?? 1), 'Step');
  }

  currentEditor.controls = controls;
  elements.editorFields.querySelectorAll('input, textarea, select').forEach((control) => {
    control.addEventListener('input', updateEditorPreview);
    control.addEventListener('change', updateEditorPreview);
  });
}

async function ensurePreviewCalculator() {
  if (!previewCalculator) {
    previewCalculator = window.Desmos.GraphingCalculator(elements.editorPreview, calculatorOptions());
  }
  resizeCalculators();
}

async function openEditor(itemId = null, createKind = null) {
  if (!currentRoomId) return;
  const existing = itemId ? getItem(itemId) : null;
  const kind = existing?.kind || createKind;
  if (!kind || kind === 'legacy') return;
  const id = existing?.id || safeRandomId();
  if (!await acquireItemLock(id)) return;

  currentEditor = {
    id,
    kind,
    isNew: !existing,
    parentId: existing?.parentId ?? currentFolderId,
    sortOrder: existing?.sortOrder ?? (Math.max(0, ...directChildren(currentFolderId).map((item) => Number(item.sortOrder || 0))) + 1),
    originalContent: structuredClone(existing?.content || {}),
    controls: null
  };
  elements.workspaceMain.hidden = true;
  elements.editorScreen.hidden = false;
  elements.editorScreen.classList.add('visible');
  elements.editorTitle.textContent = (existing ? 'Edit ' : 'New ') + kindLabel(kind).split(' ').slice(1).join(' ');
  elements.editorTypeLabel.textContent = kindLabel(kind);
  elements.editorLockLabel.textContent = 'Locked by ' + (activeCollaborator?.name || elements.displayName.value);
  elements.editorLastEdited.hidden = !existing;
  elements.editorLastEdited.textContent = existing
    ? 'Last edited by ' + (existing.updatedBy || 'Unknown') +
      (existing.updatedAt ? ' · ' + formatHistoryDate(existing.updatedAt) : '')
    : '';
  elements.editorDeleteButton.hidden = !existing;
  elements.editorSaveButton.disabled = false;
  await ensurePreviewCalculator();
  buildEditorFields(existing, kind);
  updateEditorPreview();
  startEditorHeartbeat(id);
  elements.editorFields.querySelector('input, textarea, select')?.focus();
}

async function closeEditor({ release = true, returnToManager = true } = {}) {
  if (!currentEditor) return;
  const itemId = currentEditor.id;
  stopEditorHeartbeat();
  currentEditor = null;
  elements.editorScreen.hidden = true;
  elements.editorScreen.classList.remove('visible');
  elements.workspaceMain.hidden = false;
  if (release) await releaseItemLock(itemId);
  if (returnToManager) {
    await loadManagerData({ silent: true });
    resizeCalculators();
  }
}

async function saveEditor() {
  if (!currentEditor || editorLockLost) return;
  let draft;
  try {
    draft = currentDraftFromForm();
    if (draft.kind === 'expression' && !draft.content.latex) throw new Error('Expression cannot be empty.');
    if (draft.kind === 'expression' && !(draft.content.lineWidth > 0)) throw new Error('Line thickness must be greater than zero.');
    if (draft.kind === 'expression') {
      for (const [index, rule] of (draft.content.restrictions || []).entries()) {
        if (!['x', 'y'].includes(rule.variable)) {
          throw new Error('Restriction ' + (index + 1) + ': choose x or y.');
        }
        if (!['>', '>=', '<', '<='].includes(rule.operator)) {
          throw new Error('Restriction ' + (index + 1) + ': choose a valid comparison operator.');
        }
        if (rule.value === '' || !Number.isFinite(Number(rule.value))) {
          throw new Error('Restriction ' + (index + 1) + ': enter a valid number.');
        }
        if (!['and', 'or'].includes(rule.join)) {
          throw new Error('Restriction ' + (index + 1) + ': choose AND or OR.');
        }
      }
    }
    if (draft.kind === 'slider') {
      if (!isValidSliderVariable(draft.content.variable)) {
        throw new Error('Use a variable such as k, k_1, k_{12}, or r_{1,1}.');
      }
      if (!(draft.content.max > draft.content.min)) throw new Error('Maximum must be greater than minimum.');
      if (!(draft.content.step > 0)) throw new Error('Step must be greater than zero.');
      if (draft.content.value < draft.content.min || draft.content.value > draft.content.max) throw new Error('Initial value must be inside the slider bounds.');
    }
  } catch (error) {
    showToast(error.message);
    return;
  }

  elements.editorSaveButton.disabled = true;
  elements.editorLockLabel.textContent = 'Saving…';
  try {
    const result = await callRpc('collab_manager_save_item', {
      p_room_id: currentRoomId,
      p_item_id: draft.id,
      p_kind: draft.kind,
      p_title: draft.title,
      p_parent_id: draft.parentId,
      p_content: draft.content,
      p_sort_order: draft.sortOrder,
      p_client_id: clientId,
      p_editor_name: activeCollaborator?.name || elements.displayName.value || 'Teammate'
    });
    const savedId = draft.id;
    const missingSliders = draft.kind === 'expression'
      ? missingSliderVariables(
          draft.content.latex,
          [...managerItems.filter((item) => item.id !== draft.id), draft]
        )
      : [];
    managerRevision = Number(result?.revision || managerRevision);
    stopEditorHeartbeat();
    currentEditor = null;
    elements.editorScreen.hidden = true;
    elements.editorScreen.classList.remove('visible');
    elements.workspaceMain.hidden = false;
    await releaseItemLock(savedId);
    await loadManagerData({ silent: true });
    await channel?.send({ type: 'broadcast', event: 'manager_changed', payload: { itemId: savedId, revision: managerRevision } });
    showToast(missingSliders.length
      ? 'Saved. Create ' + missingSliders.join(', ') + ' slider' + (missingSliders.length === 1 ? '' : 's') + ' manually to display this expression.'
      : 'Saved and synced to the room.');
  } catch (error) {
    console.error(error);
    elements.editorLockLabel.textContent = 'Save failed — your draft is still open';
    showToast('Could not save: ' + error.message);
  } finally {
    elements.editorSaveButton.disabled = false;
  }
}

async function deleteItem(item) {
  if (!item || !currentRoomId) return;
  if (!window.confirm('Delete "' + (item.title || 'this item') + '"?')) return;
  if (!await acquireItemLock(item.id)) return;
  try {
    const result = await callRpc('collab_manager_delete_item', {
      p_room_id: currentRoomId, p_item_id: item.id, p_client_id: clientId,
      p_editor_name: activeCollaborator?.name || elements.displayName.value || 'Teammate'
    });
    managerRevision = Number(result?.revision || managerRevision);
    await releaseItemLock(item.id);
    if (currentFolderId === item.id) currentFolderId = null;
    await loadManagerData({ silent: true });
    await channel?.send({ type: 'broadcast', event: 'manager_changed', payload: { itemId: item.id, deleted: true, revision: managerRevision } });
    showToast('Item deleted.');
  } catch (error) {
    await releaseItemLock(item.id);
    showToast(error.message || 'Could not delete item.');
  }
}

async function startSliderSession(item, input, output) {
  if (sliderSessions.has(item.id)) return sliderSessions.get(item.id);
  const initialValue = Number(input.value);
  const session = {
    lockPromise: acquireItemLock(item.id),
    acquired: false,
    timer: null,
    pending: Promise.resolve(),
    value: initialValue,
    initialValue,
    input,
    output
  };
  sliderSessions.set(item.id, session);
  session.acquired = await session.lockPromise;
  if (!session.acquired) {
    input.disabled = true;
    return session;
  }
  if (session.value !== session.initialValue) queueSliderValue(item, input, output);
  return session;
}

function queueSliderValue(item, input, output) {
  let session = sliderSessions.get(item.id);
  if (!session) {
    void startSliderSession(item, input, output).then((created) => {
      if (created?.acquired) queueSliderValue(item, input, output);
    });
    return;
  }
  session.value = Number(input.value);
  if (!session.acquired) return;
  window.clearTimeout(session.timer);
  session.timer = window.setTimeout(() => {
    session.pending = session.pending.then(() => commitSliderValue(item, session));
  }, 120);
}

async function commitSliderValue(item, session) {
  if (!session.acquired || !Number.isFinite(session.value)) return;
  const value = session.value;
  try {
    const result = await callRpc('collab_manager_update_slider', {
      p_room_id: currentRoomId, p_item_id: item.id, p_value: value, p_client_id: clientId,
      p_editor_name: activeCollaborator?.name || elements.displayName.value || 'Teammate'
    });
    const updated = { ...item, content: result.content };
    const index = managerItems.findIndex((entry) => entry.id === item.id);
    if (index >= 0) managerItems[index] = updated;
    managerRevision = Number(result.revision || managerRevision);
    renderGraph();
    await channel?.send({ type: 'broadcast', event: 'manager_changed', payload: { itemId: item.id, sliderValue: value, revision: managerRevision } });
  } catch (error) {
    showToast('Slider update failed: ' + error.message);
    await loadManagerData({ silent: true });
  }
}

async function endSliderSession(itemId) {
  const session = sliderSessions.get(itemId);
  if (!session) return;
  window.clearTimeout(session.timer);
  if (!session.acquired) await session.lockPromise;
  if (session.acquired) {
    session.pending = session.pending.then(async () => {
      const item = getItem(itemId);
      if (item && Number(item.content?.value) !== session.value) await commitSliderValue(item, session);
    });
    await session.pending;
    await releaseItemLock(itemId);
  }
  sliderSessions.delete(itemId);
  if (session.input) session.input.disabled = false;
}

async function joinRoom(roomId) {
  if (isJoining) return;
  isJoining = true;
  try {
    setConnection('connecting', 'Joining room…');
    setSaveLabel('Loading room…');
    elements.workspace.hidden = false;
    elements.workspaceMain.hidden = false;
    elements.editorScreen.hidden = true;
    elements.orderScreen.hidden = true;
    elements.roomManager.hidden = true;
    elements.welcomePanel.hidden = true;

    const cleanId = String(roomId).trim();
    const savedViewport = getSavedViewport(cleanId);
    const fallbackViewport = defaultViewportBounds || getViewport() || { left: -10, right: 10, bottom: -10, top: 10 };
    if (!defaultViewportBounds) defaultViewportBounds = structuredClone(fallbackViewport);
    roomViewport = savedViewport || defaultViewportBounds;

    const room = await callRpc('get_collab_room', { p_room_id: cleanId });
    currentRoomId = cleanId;
    currentRevision = Number(room.revision || 0);
    currentRoomName = room.room_name || ('Room ' + cleanId.slice(0, 8));
    graphState = structuredClone(room.graph_state || {});
    saveViewport(cleanId, roomViewport);
    elements.roomLabel.textContent = currentRoomName;
    elements.shareButton.disabled = false;
    elements.roomMenuButton.disabled = false;
    elements.footerMessage.textContent = currentRoomName + ' is ready.';
    history.replaceState({}, '', location.pathname + '?room=' + encodeURIComponent(cleanId));

    if (channel) await supabase.removeChannel(channel);
    channel = supabase.channel('collab-room:' + cleanId, {
      config: { private: false, broadcast: { self: false, ack: true }, presence: { key: clientId } }
    });
    channel
      .on('broadcast', { event: 'manager_changed' }, () => {
        void loadManagerData({ silent: true });
        if (!elements.historyModal.hidden) void loadEditHistory({ silent: true });
      })
      .on('broadcast', { event: 'manager_lock_changed' }, () => void loadManagerData({ silent: true }))
      .on('presence', { event: 'sync' }, updatePresence)
      .on('presence', { event: 'join' }, updatePresence)
      .on('presence', { event: 'leave' }, updatePresence);

    await loadManagerData({ silent: true });
    renderGraph();
    resizeCalculators();

    channel.subscribe(async (status) => {
      if (status === 'SUBSCRIBED') {
        setConnection('online', 'Connected');
        try {
          await channel.track({
            user_id: clientId,
            name: activeCollaborator?.name || elements.displayName.value || 'Teammate',
            color: userColor,
            joined_at: new Date().toISOString()
          });
          updatePresence();
          await loadManagerData({ silent: true });
        } catch (error) {
          console.warn('Presence or room refresh failed:', error);
        }
        setSaveLabel('All changes saved');
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        setConnection('offline', 'Connection problem');
      } else if (status === 'CLOSED') {
        setConnection('offline', 'Disconnected');
      }
    });
    localStorage.setItem(RECENT_ROOM_KEY, cleanId);
  } catch (error) {
    console.error(error);
    currentRoomId = null;
    elements.workspace.hidden = true;
    elements.welcomePanel.hidden = false;
    setConnection('offline', 'Could not join');
    showToast(error.message || 'Could not join room.');
    elements.footerMessage.textContent = 'Could not open this room.';
  } finally {
    isJoining = false;
  }
}

async function createRoom() {
  if (!calculator || !supabase) return;
  try {
    elements.createRoomButton.disabled = true;
    elements.newRoomButton.disabled = true;
    setConnection('connecting', 'Creating room…');
    const result = await supabase.rpc('create_collab_room', { p_initial_state: calculator.getState() });
    if (result.error) throw result.error;
    await joinRoom(result.data);
    showToast('Room created. Copy the link to invite others.');
  } catch (error) {
    console.error(error);
    showToast(error.message || 'Could not create a room.');
    setConnection('offline', 'Not connected');
  } finally {
    elements.createRoomButton.disabled = false;
    elements.newRoomButton.disabled = false;
  }
}

async function createNewRoom() {
  if (channel) await supabase.removeChannel(channel);
  channel = null;
  currentRoomId = null;
  currentRevision = 0;
  managerRevision = 0;
  managerItems = [];
  managerLocks = [];
  graphState = null;
  roomViewport = null;
  currentFolderId = null;
  elements.presenceList.replaceChildren();
  elements.presenceCount.textContent = '0 online';
  elements.roomLabel.textContent = 'No room yet';
  elements.shareButton.disabled = true;
  elements.roomMenuButton.disabled = true;
  elements.roomMenu.hidden = true;
  elements.workspace.hidden = true;
  elements.editorScreen.hidden = true;
  elements.orderScreen.hidden = true;
  orderDraft = null;
  elements.welcomePanel.hidden = false;
  history.replaceState({}, '', location.pathname);
  calculator?.setBlank();
  setConnection('offline', 'Not in a room');
  setSaveLabel('Waiting for changes');
  elements.footerMessage.textContent = 'Create a room to begin collaborating.';
  activeCollaborator = null;
}

async function shareRoom() {
  if (!currentRoomId) return;
  const url = location.origin + location.pathname + '?room=' + encodeURIComponent(currentRoomId);
  try {
    await navigator.clipboard.writeText(url);
    showToast('Invitation link copied to clipboard.');
  } catch {
    window.prompt('Copy this invitation link:', url);
  }
}

function identifyCollaborator() {
  const pin = window.prompt('Enter your team PIN to continue:');
  if (pin === null) return null;
  const person = findCollaboratorByPin(pin);
  if (!person) {
    showToast('Incorrect PIN. Returning to the home page.');
    return null;
  }
  activeCollaborator = person;
  elements.displayName.value = person.name;
  try { sessionStorage.setItem('collab-desmos-name', person.name); } catch { /* ignore */ }
  return person;
}

function updatePresence() {
  if (!channel) return;
  const people = [];
  for (const entries of Object.values(channel.presenceState())) {
    for (const entry of entries) {
      if (entry?.user_id && !people.some((person) => person.user_id === entry.user_id)) people.push(entry);
    }
  }
  elements.presenceList.replaceChildren();
  for (const person of people.slice(0, 4)) {
    const avatar = document.createElement('span');
    avatar.className = 'presence-avatar';
    avatar.style.backgroundColor = person.color || colorFor(person.user_id);
    avatar.textContent = String(person.name || 'G').trim().charAt(0).toUpperCase();
    avatar.title = person.name || 'Teammate';
    elements.presenceList.appendChild(avatar);
  }
  if (people.length > 4) {
    const more = document.createElement('span');
    more.className = 'presence-more';
    more.textContent = '+' + (people.length - 4);
    elements.presenceList.appendChild(more);
  }
  elements.presenceCount.textContent = people.length + ' online';
}

function setHomePrimaryLabel() {
  const recent = localStorage.getItem(RECENT_ROOM_KEY);
  elements.homePrimaryButton.textContent = recent ? '↗ Join recent room' : '☷ View open rooms';
}

async function handleHomePrimary() {
  const recent = localStorage.getItem(RECENT_ROOM_KEY);
  if (recent) {
    if (!identifyCollaborator()) return;
    await joinRoom(recent);
  } else {
    await showRoomManager();
  }
}

async function showRoomManager() {
  elements.welcomePanel.hidden = true;
  elements.workspace.hidden = true;
  elements.roomManager.hidden = false;
  elements.roomList.replaceChildren();
  const loading = document.createElement('p');
  loading.className = 'manager-empty';
  loading.textContent = 'Loading rooms…';
  elements.roomList.appendChild(loading);
  try {
    const result = await supabase.rpc('list_collab_rooms');
    if (result.error) throw result.error;
    elements.roomList.replaceChildren();
    if (!result.data?.length) {
      const empty = document.createElement('p');
      empty.className = 'manager-empty';
      empty.textContent = 'No rooms yet. Create a room to get started.';
      elements.roomList.appendChild(empty);
      return;
    }
    for (const room of result.data) {
      const card = document.createElement('article');
      card.className = 'room-card';
      const info = document.createElement('div');
      const title = document.createElement('h3');
      title.textContent = room.room_name || ('Room ' + String(room.room_id).slice(0, 8));
      const meta = document.createElement('p');
      const updated = room.updated_at ? new Date(room.updated_at).toLocaleString() : 'Unknown';
      meta.textContent = (room.expression_count ?? 0) + ' items · Updated ' + updated;
      info.append(title, meta);
      const actions = document.createElement('div');
      actions.className = 'room-card-actions';
      const rename = makeButton('Rename', 'button button-quiet', async () => {
        if (!identifyCollaborator()) return;
        const nextName = window.prompt('Enter a new room name:', room.room_name || 'Untitled room');
        if (nextName !== null) await renameRoom(room.room_id, nextName);
      });
      const open = makeButton('Open', 'button button-primary', async () => {
        if (!identifyCollaborator()) return;
        await joinRoom(room.room_id);
      });
      actions.append(rename, open);
      card.append(info, actions);
      elements.roomList.appendChild(card);
    }
  } catch (error) {
    console.error(error);
    elements.roomList.replaceChildren();
    const failed = document.createElement('p');
    failed.className = 'manager-empty';
    failed.textContent = 'Could not load rooms: ' + error.message;
    elements.roomList.appendChild(failed);
  }
}

async function renameRoom(roomId, proposedName) {
  const roomName = String(proposedName || '').trim().slice(0, 60);
  if (!roomName) return showToast('Room name cannot be empty.');
  try {
    const result = await supabase.rpc('rename_collab_room', { p_room_id: roomId, p_room_name: roomName });
    if (result.error) throw result.error;
    if (!result.data) throw new Error('Room not found.');
    if (currentRoomId === roomId) {
      currentRoomName = roomName;
      elements.roomLabel.textContent = roomName;
    }
    showToast('Room renamed.');
    if (!elements.roomManager.hidden) await showRoomManager();
  } catch (error) {
    showToast('Could not rename room: ' + error.message);
  }
}

function returnHome() {
  elements.roomManager.hidden = true;
  elements.workspace.hidden = true;
  elements.welcomePanel.hidden = false;
  setHomePrimaryLabel();
}

async function exportToDesmos() {
  if (!currentRoomId || !calculator) return;
  try {
    // Start from a private copy of Desmos' own state. Keep the live room's
    // folder expansion choices unchanged, but collapse every folder in the
    // exported copy so Desmos opens with a tidy, folded expression list.
    const exportState = structuredClone(calculator.getState());
    if (!exportState || !exportState.expressions || !Array.isArray(exportState.expressions.list)) {
      throw new Error('The Desmos calculator has not finished loading its graph state. Please wait for the graph to finish rendering, then try again.');
    }
    exportState.expressions.list.forEach((expression) => {
      if (expression?.type === 'folder') expression.collapsed = true;
    });

    const exportCode = 'Calc.setState(' + JSON.stringify(exportState) + ');';
    await navigator.clipboard.writeText(exportCode);
    window.open('https://www.desmos.com/calculator', '_blank', 'noopener');
    showToast('Native Desmos graph state copied. Open Desmos Console and paste the code.');
  } catch (error) {
    console.error('Export to Desmos failed:', error);
    showToast('Export failed: ' + error.message);
  }
  elements.roomMenu.hidden = true;
}
async function deleteCurrentRoom() {
  if (!currentRoomId || !identifyCollaborator()) return;
  if (!window.confirm('Delete ' + (currentRoomName || 'this room') + ' permanently? This cannot be undone.')) return;
  try {
    const deletedId = currentRoomId;
    const result = await supabase.rpc('delete_collab_room', { p_room_id: deletedId });
    if (result.error) throw result.error;
    if (channel) await supabase.removeChannel(channel);
    channel = null;
    currentRoomId = null;
    if (localStorage.getItem(RECENT_ROOM_KEY) === deletedId) localStorage.removeItem(RECENT_ROOM_KEY);
    elements.roomMenu.hidden = true;
    calculator.setBlank();
    returnHome();
    setConnection('offline', 'Not in a room');
    showToast('Room deleted.');
  } catch (error) {
    showToast('Could not delete room: ' + error.message);
  }
}

async function initialise() {
  if (!configReady) {
    setConnection('offline', 'Configuration needed');
    showToast('Check config.js and add your API keys.');
    elements.footerMessage.textContent = 'Configuration required — check config.js.';
    return;
  }
  supabase = createClient(config.SUPABASE_URL, config.SUPABASE_PUBLISHABLE_KEY, {
    realtime: { params: { eventsPerSecond: 20 } }
  });
  try {
    await loadDesmos();
    initialiseCalculators();
    elements.newRoomButton.disabled = false;
    elements.createRoomButton.disabled = false;
    elements.homePrimaryButton.disabled = false;
    setConnection('offline', 'Not in a room');
    if (roomFromUrl) {
      if (identifyCollaborator()) await joinRoom(roomFromUrl);
      else history.replaceState({}, '', location.pathname);
    }
  } catch (error) {
    console.error(error);
    showToast(error.message || 'Initialisation failed.');
    setConnection('offline', 'Setup error');
  }
}

elements.createRoomButton.addEventListener('click', () => {
  if (identifyCollaborator()) void createRoom();
});
elements.homePrimaryButton.addEventListener('click', handleHomePrimary);
elements.manageRoomsButton.addEventListener('click', showRoomManager);
elements.managerBackButton.addEventListener('click', returnHome);
elements.roomMenuButton.addEventListener('click', () => {
  elements.roomMenu.hidden = !elements.roomMenu.hidden;
  elements.roomMenuButton.setAttribute('aria-expanded', String(!elements.roomMenu.hidden));
});
elements.renameRoomMenuButton.addEventListener('click', async () => {
  if (!currentRoomId || !identifyCollaborator()) return;
  const nextName = window.prompt('Enter a new room name:', currentRoomName || 'Untitled room');
  if (nextName !== null) await renameRoom(currentRoomId, nextName);
  elements.roomMenu.hidden = true;
});
elements.exportDesmosButton.addEventListener('click', exportToDesmos);
elements.deleteRoomButton.addEventListener('click', deleteCurrentRoom);
elements.newRoomButton.addEventListener('click', createNewRoom);
elements.shareButton.addEventListener('click', shareRoom);

elements.addExpressionButton.addEventListener('click', () => void openEditor(null, 'expression'));
elements.addNoteButton.addEventListener('click', () => void openEditor(null, 'note'));
elements.addTableButton.addEventListener('click', () => void openEditor(null, 'table'));
elements.addFolderButton.addEventListener('click', () => void openEditor(null, 'folder'));
elements.addSliderButton.addEventListener('click', () => void openEditor(null, 'slider'));
elements.reorderItemsButton.addEventListener('click', openOrderScreen);
elements.orderBackButton.addEventListener('click', closeOrderScreen);
elements.orderCancelButton.addEventListener('click', closeOrderScreen);
elements.orderSaveButton.addEventListener('click', saveItemOrder);
elements.historyButton.addEventListener('click', () => void openHistoryWindow());
elements.historyCloseButton.addEventListener('click', closeHistoryWindow);
elements.historyModal.addEventListener('click', (event) => {
  if (event.target === elements.historyModal) closeHistoryWindow();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !elements.historyModal.hidden) closeHistoryWindow();
});
window.addEventListener('pagehide', releaseClientLocksOnPageExit);
window.addEventListener('beforeunload', releaseClientLocksOnPageExit);
window.addEventListener('pageshow', () => {
  lockCleanupSent = false;
  if (currentEditor) startEditorHeartbeat(currentEditor.id);
});
elements.editorBackButton.addEventListener('click', () => void closeEditor());
elements.editorCancelButton.addEventListener('click', () => void closeEditor());
elements.editorSaveButton.addEventListener('click', saveEditor);
elements.editorDeleteButton.addEventListener('click', async () => {
  if (!currentEditor || !window.confirm('Delete this item?')) return;
  const id = currentEditor.id;
  try {
    await callRpc('collab_manager_delete_item', {
      p_room_id: currentRoomId,
      p_item_id: id,
      p_client_id: clientId,
      p_editor_name: activeCollaborator?.name || elements.displayName.value || 'Teammate'
    });
    stopEditorHeartbeat();
    currentEditor = null;
    elements.editorScreen.hidden = true;
    elements.editorScreen.classList.remove('visible');
    elements.workspaceMain.hidden = false;
    await releaseItemLock(id);
    await loadManagerData({ silent: true });
    await channel?.send({ type: 'broadcast', event: 'manager_changed', payload: { itemId: id, deleted: true } });
    showToast('Item deleted.');
  } catch (error) {
    showToast(error.message || 'Could not delete this item.');
  }
});

setHomePrimaryLabel();
initialise();
