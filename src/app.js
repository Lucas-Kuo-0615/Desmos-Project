import { createClient } from '@supabase/supabase-js';
import { config } from '../config.js';
import { findCollaboratorByPin } from '../collaborators.js';
import './style.css';

const $ = (id) => document.getElementById(id);
const roomFromUrl = new URLSearchParams(window.location.search).get('room');

const elements = {
  roomLabel: $('room-label'),
  presenceList: $('presence-list'),
  presenceCount: $('presence-count'),
  displayName: $('display-name'),
  connectionStatus: $('connection-status'),
  connectionLabel: $('connection-label'),
  shareButton: $('share-button'),
  newRoomButton: $('new-room-button'),
  manageRoomsButton: $('manage-rooms-button'),
  managerBackButton: $('manager-back-button'),
  roomManager: $('room-manager'),
  roomList: $('room-list'),
  homePrimaryButton: $('home-primary-button'),
  roomMenuButton: $('room-menu-button'),
  roomMenu: $('room-menu'),
  exportDesmosButton: $('export-desmos-button'),
  renameRoomMenuButton: $('rename-room-menu-button'),
  deleteRoomButton: $('delete-room-button'),
  createRoomButton: $('create-room-button'),
  welcomePanel: $('welcome-panel'),
  workspace: $('workspace'),
  calculator: $('calculator'),
  saveStatus: $('save-status'),
  editorStatus: $('editor-status'),
  footerMessage: $('footer-message'),
  toast: $('toast')
};

const hasPlaceholder = (value) => !value || value.includes('YOUR_');
const configReady =
  !hasPlaceholder(config.DESMOS_API_KEY) &&
  !hasPlaceholder(config.SUPABASE_URL) &&
  !hasPlaceholder(config.SUPABASE_PUBLISHABLE_KEY);

let supabase = null;
let calculator = null;
let channel = null;
let currentRoomId = null;
let currentRevision = 0;
let isApplyingRemote = false;
let isJoining = false;
let localChangeTimer = null;
let viewSaveTimer = null;
let sendQueue = Promise.resolve();
let lastExpressions = new Map();
let lastExpressionRevisions = new Map();
let lastViewFingerprint = '';
let lastExpressionStructureFingerprint = '';
let structureSyncTimer = null;
let pendingViewport = null;
let toastTimer = null;
let activeCollaborator = null;
let currentRoomName = '';
let roomEditorMap = {};
const RECENT_ROOM_KEY = 'collab-desmos-recent-room';
const LOCAL_VIEWPORT_KEY_PREFIX = 'collab-desmos-viewport:';
let defaultViewportBounds = null;

const safeRandomId = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `client-${Date.now()}-${Math.random().toString(36).slice(2)}`);
const clientId = getSessionValue('collab-desmos-client-id', safeRandomId());
const displayName = getSessionValue('collab-desmos-name', `Guest ${Math.floor(100 + Math.random() * 900)}`);
const userColor = colorFor(clientId);
elements.displayName.value = displayName;

function getSessionValue(key, fallback) {
  try {
    const existing = sessionStorage.getItem(key);
    if (existing) return existing;
    sessionStorage.setItem(key, fallback);
  } catch {
    // Storage can be unavailable in private browsing; use the in-memory fallback.
  }
  return fallback;
}

function colorFor(value) {
  const palette = ['#3976d7', '#2d9a75', '#d47a36', '#8a65c7', '#c45b75', '#368eaa'];
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  return palette[hash % palette.length];
}

function setConnection(state, label) {
  elements.connectionStatus.dataset.state = state;
  elements.connectionLabel.textContent = label;
}

function showToast(message) {
  elements.toast.textContent = message;
  elements.toast.classList.add('visible');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => elements.toast.classList.remove('visible'), 2800);
}

function setSaveLabel(label) {
  elements.saveStatus.textContent = label;
}

function renderEditorStatus() {
  const entries = Object.entries(roomEditorMap || {});
  if (!entries.length) { elements.editorStatus.textContent = ''; return; }
  const latest = entries.sort((a, b) => String(b[1]?.updated_at || '').localeCompare(String(a[1]?.updated_at || '')))[0];
  elements.editorStatus.textContent = `Last edit: ${latest[1]?.name || 'Unknown'}`;
  elements.editorStatus.title = `${entries.length} expression(s) have editor attribution`;
}

// Desmos was initialized while the workspace was hidden on first page load.
// Ask it to recalculate its layout after the workspace becomes visible.
function resizeCalculator() {
  if (!calculator) return;

  // The calculator is created while its workspace is hidden. Once the room
  // becomes visible, give the Desmos root a measurable height before asking
  // the API to recalculate its layout.
  const resize = () => {
    const container = elements.calculator.querySelector('.dcg-container');
    if (container) {
      container.style.setProperty('height', '100%', 'important');
      container.style.setProperty('min-height', '360px', 'important');
      container.style.setProperty('max-height', 'none', 'important');
    }
    calculator.resize();
  };

  requestAnimationFrame(() => {
    resize();
    window.setTimeout(resize, 150);
    window.setTimeout(resize, 500);
  });
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function mapExpressions(expressions) {
  const result = new Map();
  for (const expression of expressions || []) {
    if (expression && typeof expression.id === 'string') {
      result.set(expression.id, expression);
    }
  }
  return result;
}

function stripExpressions(state) {
  const copy = structuredClone(state || {});
  delete copy.expressions;
  return copy;
}

// Convert the database graph state into the format
// expected by the Desmos Calculator API.
function toDesmosApiState(state) {
  const copy = structuredClone(state || {});
  const expressions = copy.expressions;

  if (Array.isArray(expressions)) {
    copy.expressions = { list: expressions };
  } else if (expressions && typeof expressions === 'object') {
    copy.expressions = {
      ...expressions,
      list: Array.isArray(expressions.list) ? expressions.list : []
    };
  } else {
    copy.expressions = { list: [] };
  }

  return copy;
}

function getExpressionStructureFingerprint(state) {
  const expressions = Array.isArray(state?.expressions)
    ? state.expressions
    : state?.expressions?.list || [];

  // Preserve array order and folder hierarchy.
  // Deliberately exclude equation contents such as latex.
  const structure = expressions.map(item => ({
    id: item.id ?? null,
    type: item.type ?? 'expression',
    folderId: item.folderId ?? null,
    title: item.title ?? null,
    collapsed: item.collapsed ?? null,
    hidden: item.hidden ?? null,
    secret: item.secret ?? null,
    memberIds: item.memberIds ?? null
  }));

  return stableStringify(structure);
}

function isValidViewportBounds(bounds) {
  if (!bounds) return false;

  const values = [
    bounds.left,
    bounds.right,
    bounds.bottom,
    bounds.top
  ];

  return values.every(Number.isFinite) &&
    bounds.right > bounds.left &&
    bounds.top > bounds.bottom;
}

function getCurrentViewportBounds() {
  const bounds = calculator?.graphpaperBounds?.mathCoordinates;

  if (!bounds) return null;

  const result = {
    left: bounds.left,
    right: bounds.right,
    bottom: bounds.bottom,
    top: bounds.top
  };

  return isValidViewportBounds(result) ? result : null;
}

function getSavedLocalViewport(roomId) {
  try {
    const saved = localStorage.getItem(
      `${LOCAL_VIEWPORT_KEY_PREFIX}${roomId}`
    );

    if (!saved) return null;

    const bounds = JSON.parse(saved);

    return isValidViewportBounds(bounds) ? bounds : null;
  } catch {
    return null;
  }
}

function saveLocalViewport(roomId, bounds) {
  if (!roomId || !isValidViewportBounds(bounds)) return;

  try {
    localStorage.setItem(
      `${LOCAL_VIEWPORT_KEY_PREFIX}${roomId}`,
      JSON.stringify(bounds)
    );
  } catch (error) {
    console.warn('Could not save local viewport:', error);
  }
}

function refreshBaselines() {
  if (!calculator) return;

  const state = calculator.getState();

  lastExpressions = mapExpressions(calculator.getExpressions());

  lastExpressionRevisions = new Map(
    [...lastExpressions.keys()].map(id => [id, currentRevision])
  );

  lastViewFingerprint = stableStringify(stripExpressions(state));

  lastExpressionStructureFingerprint =
    getExpressionStructureFingerprint(state);
}

function applyFullState(
  state,
  viewportToRestore = getCurrentViewportBounds()
) {
  if (!calculator || !state) return;

  isApplyingRemote = true;

  try {
    const desmosState = toDesmosApiState(state);

    calculator.setState(desmosState, { allowUndo: true });

    // Restore this browser's own viewport instead of the shared one.
    if (isValidViewportBounds(viewportToRestore)) {
      calculator.setMathBounds(viewportToRestore);
    }

    refreshBaselines();
  } finally {
    window.setTimeout(() => {
      isApplyingRemote = false;
      refreshBaselines();
    }, 120);
  }
}

function applyCanonicalSnapshotPreservingLocal(state) {
  if (!calculator || !state) return;
  const localViewport = getCurrentViewportBounds();

  // Keep local edits that have not reached the database yet while reconciling
  // a missed-event/reconnect snapshot from the canonical server state.
  const localNow = mapExpressions(calculator.getExpressions());
  const dirtyOperations = [];
  for (const [id, expression] of localNow.entries()) {
    const baseline = lastExpressions.get(id);
    if (!baseline || stableStringify(baseline) !== stableStringify(expression)) {
      dirtyOperations.push({ type: 'upsert', id, expression });
    }
  }
  for (const id of lastExpressions.keys()) {
    if (!localNow.has(id)) dirtyOperations.push({ type: 'delete', id });
  }

  isApplyingRemote = true;
  try {
    // calculator.setState(state, { allowUndo: true });
    // const serverExpressions = mapExpressions(state.expressions?.list || []);
    const desmosState = toDesmosApiState(state);

    calculator.setState(desmosState, { allowUndo: true });

    // Keep the receiving user's own graph window.
    if (isValidViewportBounds(localViewport)) {
      calculator.setMathBounds(localViewport);
    }
    const serverExpressions = mapExpressions(desmosState.expressions.list);
    lastExpressions = serverExpressions;
    lastExpressionRevisions = new Map([...serverExpressions.keys()].map((id) => [id, currentRevision]));
    lastViewFingerprint = stableStringify(
      stripExpressions(calculator.getState())
    );

    // Re-apply the unsent local expression changes on top of the snapshot.
    for (const operation of dirtyOperations) {
      if (operation.type === 'delete') calculator.removeExpression({ id: operation.id });
      else calculator.setExpression(operation.expression);
    }
  } finally {
    window.setTimeout(() => {
      isApplyingRemote = false;
      if (dirtyOperations.length) {
        window.setTimeout(() => void flushLocalChanges(), 40);
      }
    }, 120);
  }
}

function enqueue(task) {
  sendQueue = sendQueue
    .then(async () => {
      await task();
      return true;
    })
    .catch(async (error) => {
      console.error('Collaboration queue error:', error);
      setSaveLabel('Sync issue — reconnect or make another edit to retry');
      await recoverRoomState();
      return false;
    });
  return sendQueue;
}

async function rpcRoomState() {
  const { data, error } = await supabase.rpc('get_collab_room', { p_room_id: currentRoomId });
  if (error) throw error;
  if (!data) throw new Error('Room not found. Check the invitation link.');
  return data;
}

async function recoverRoomState() {
  if (!currentRoomId || !supabase) return;
  try {
    const latest = await rpcRoomState();
    if (Number(latest.revision) > currentRevision) {
      currentRevision = Number(latest.revision);
      applyCanonicalSnapshotPreservingLocal(latest.graph_state);
      setSaveLabel('All changes saved');
    }
  } catch (error) {
    console.error('Could not recover room state:', error);
    setConnection('offline', 'Reconnect needed');
  }
}

async function loadDesmos() {
  if (window.Desmos) return;
  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = `https://www.desmos.com/api/v1.13/calculator.js?apiKey=${encodeURIComponent(config.DESMOS_API_KEY)}`;
    script.async = true;
    script.onload = resolve;
    script.onerror = () => reject(new Error('Unable to load Desmos. Check your API key and internet connection.'));
    document.head.appendChild(script);
  });
}

const DESMOS_IMAGE_BUCKET = 'desmos-images';
const MAX_IMAGE_SIZE = 5 * 1024 * 1024;

const IMAGE_EXTENSIONS = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif'
};

async function uploadDesmosImage(file, callback) {
  try {
    if (!supabase) {
      throw new Error('Supabase is not connected.');
    }

    if (!currentRoomId) {
      throw new Error('Please join a room before uploading images.');
    }

    const extension = IMAGE_EXTENSIONS[file.type];

    if (!extension) {
      throw new Error('Only PNG, JPG, WebP and GIF images are supported.');
    }

    if (file.size > MAX_IMAGE_SIZE) {
      throw new Error('Image size must not exceed 5 MB.');
    }

    // Keep images grouped by room, with a unique filename.
    const filePath = `${currentRoomId}/${safeRandomId()}.${extension}`;

    const { data, error } = await supabase.storage
      .from(DESMOS_IMAGE_BUCKET)
      .upload(filePath, file, {
        cacheControl: '3600',
        contentType: file.type,
        upsert: false
      });

    if (error) throw error;

    const { data: publicData } = supabase.storage
      .from(DESMOS_IMAGE_BUCKET)
      .getPublicUrl(data.path);

    if (!publicData?.publicUrl) {
      throw new Error('Could not generate the image URL.');
    }

    // Tell Desmos to use the remote image URL.
    callback(null, publicData.publicUrl);

    showToast('Image uploaded. Syncing to room...');
    void syncUploadedImageToRoom(publicData.publicUrl);
  } catch (error) {
    console.error('Desmos image upload failed:', error);
    showToast(`Image upload failed: ${error.message}`);
    callback(error);
  }
}

async function syncUploadedImageToRoom(imageUrl) {
  // Desmos updates its graph state after the upload callback returns.
  // Wait until the uploaded URL actually appears in that state.
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await new Promise(resolve => window.setTimeout(resolve, 100));

    if (!calculator || !currentRoomId || !channel) return;

    const state = calculator.getState();

    if (JSON.stringify(state).includes(imageUrl)) {
      const success = await persistAndBroadcastGraphState(state);

      if (success) {
        showToast('Image synced to all collaborators.');
      } else {
        showToast('Image uploaded, but synchronization failed.');
      }

      return;
    }
  }

  showToast(
    'Image uploaded, but Desmos state was not detected. Please try again.'
  );
}

async function initialise() {
  if (!configReady) {
    setConnection('offline', 'Configuration needed');
    showToast('First copy config.example.js to config.js and add your API keys.');
    elements.footerMessage.textContent = 'Configuration required — see README.md.';
    return;
  }

  supabase = createClient(config.SUPABASE_URL, config.SUPABASE_PUBLISHABLE_KEY, {
    realtime: { params: { eventsPerSecond: 20 } }
  });

  try {
    await loadDesmos();
    calculator = window.Desmos.GraphingCalculator(elements.calculator, {
      expressions: true,
      settingsMenu: true,
      zoomButtons: true,
      keypad: true,
      expressionsTopbar: true,
      pointsOfInterest: true,
      trace: true,
      folders: true,
      notes: true,
      sliders: true,
      images: true,
      imageUploadCallback: uploadDesmosImage,
      autosize: true
    });

    calculator.observeEvent('change', onCalculatorChange);
    calculator.observe('graphpaperBounds', onViewportChange);
    refreshBaselines();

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

function onCalculatorChange(eventName, event) {
  if (!calculator) return;

  if (isApplyingRemote || !event?.isUserInitiated) return;

  if (!currentRoomId) {
    refreshBaselines();
    return;
  }

  const currentState = calculator.getState();

  // Detect reordering, folder movement, and folder changes.
  const currentStructureFingerprint =
    getExpressionStructureFingerprint(currentState);

  const structureChanged =
    currentStructureFingerprint !== lastExpressionStructureFingerprint;

  if (structureChanged) {
    // Structural changes must use full-state synchronization.
    // Do not send separate expression operations for the same change.
    window.clearTimeout(localChangeTimer);
    window.clearTimeout(viewSaveTimer);
    window.clearTimeout(structureSyncTimer);

    setSaveLabel('Saving folder / expression layout…');

    structureSyncTimer = window.setTimeout(async () => {
      const latestState = calculator.getState();

      await persistAndBroadcastGraphState(latestState);
    }, 250);

    return;
  }

  // Normal equation edits continue using incremental synchronization.
  window.clearTimeout(localChangeTimer);
  localChangeTimer = window.setTimeout(
    () => void flushLocalChanges(),
    90
  );

  const currentViewFingerprint =
    stableStringify(stripExpressions(currentState));

  if (currentViewFingerprint !== lastViewFingerprint) {
    window.clearTimeout(viewSaveTimer);
    viewSaveTimer = window.setTimeout(
      () => persistViewState(),
      180
    );
  }
}

function onViewportChange() {
  if (!currentRoomId || isApplyingRemote || !calculator) return;

  const bounds = getCurrentViewportBounds();

  if (!bounds) return;

  // Save only in this browser. Never broadcast viewport changes.
  saveLocalViewport(currentRoomId, bounds);

  lastViewFingerprint = stableStringify(
    stripExpressions(calculator.getState())
  );
}

async function flushLocalChanges() {
  if (!calculator || !currentRoomId) return;
  const nextMap = mapExpressions(calculator.getExpressions());
  const operations = [];

  for (const [id, expression] of nextMap.entries()) {
    const previous = lastExpressions.get(id);
    if (!previous || stableStringify(previous) !== stableStringify(expression)) {
      operations.push({ type: 'upsert', id, expression });
    }
  }
  for (const id of lastExpressions.keys()) {
    if (!nextMap.has(id)) operations.push({ type: 'delete', id });
  }

  if (operations.length === 0) return;

  setSaveLabel('Saving changes…');
  let allSucceeded = true;
  for (const operation of operations) {
    const succeeded = await enqueue(async () => {
      const { data, error } = await supabase.rpc('apply_collab_expression_op', {
        p_room_id: currentRoomId,
        p_op_type: operation.type,
        p_expression_id: operation.id,
        p_expression: operation.expression || null,
        p_editor_name: activeCollaborator?.name || elements.displayName.value.trim() || 'Guest'
      });
      roomEditorMap = data.expression_editors || roomEditorMap;
      renderEditorStatus();
      if (error) throw error;

      const operationRevision = Number(data.revision);
      currentRevision = Math.max(currentRevision, operationRevision);

      // Only advance this expression's acknowledged baseline if this commit is
      // newer than the last operation already observed for that expression.
      const knownRevision = lastExpressionRevisions.get(operation.id) ?? -1;
      if (operationRevision >= knownRevision) {
        if (operation.type === 'delete') lastExpressions.delete(operation.id);
        else lastExpressions.set(operation.id, operation.expression);
        lastExpressionRevisions.set(operation.id, operationRevision);
      }

      const payload = { clientId, revision: operationRevision, operation, editorName: activeCollaborator?.name || 'Unknown' };
      await channel?.send({ type: 'broadcast', event: 'expression_op', payload });
      setSaveLabel('All changes saved');
    });
    if (!succeeded) {
      allSucceeded = false;
      break;
    }
  }

  // If the user typed again while a previous write was in flight, queue the
  // newest value as a follow-up operation. Failed writes wait for a new edit
  // or reconnection instead of entering an uncontrolled retry loop.
  const latestMap = mapExpressions(calculator.getExpressions());
  if (allSucceeded && !sameExpressionMaps(latestMap, lastExpressions)) {
    window.clearTimeout(localChangeTimer);
    localChangeTimer = window.setTimeout(() => void flushLocalChanges(), 80);
  }
}

function sameExpressionMaps(left, right) {
  if (left.size !== right.size) return false;
  for (const [id, expression] of left.entries()) {
    if (!right.has(id) || stableStringify(expression) !== stableStringify(right.get(id))) return false;
  }
  return true;
}

async function persistViewState() {
  if (!calculator || !currentRoomId || !channel) return;
  const state = calculator.getState();
  const viewFingerprint = stableStringify(stripExpressions(state));
  if (viewFingerprint === lastViewFingerprint && !pendingViewport) return;

  const viewport = pendingViewport;
  pendingViewport = null;
  setSaveLabel('Saving graph view…');

  await enqueue(async () => {
    const { data, error } = await supabase.rpc('save_collab_room_state', {
      p_room_id: currentRoomId,
      p_state: state
    });
    if (error) throw error;
    currentRevision = Math.max(currentRevision, Number(data.revision));
    lastViewFingerprint = viewFingerprint;

    if (viewport) {
      await channel.send({
        type: 'broadcast',
        event: 'viewport',
        payload: { clientId, revision: Number(data.revision), bounds: viewport }
      });
    }
    setSaveLabel('All changes saved');
  });
}


async function persistAndBroadcastGraphState(state) {
  if (!calculator || !currentRoomId || !channel) return false;

  const snapshot = structuredClone(state || calculator.getState());

  return await enqueue(async () => {
    // Save the complete Desmos state to Supabase.
    const { data, error } = await supabase.rpc(
      'save_collab_room_graph_state',
      {
        p_room_id: currentRoomId,
        p_state: snapshot
      }
    );

    if (error) throw error;

    const revision = Number(data.revision);
    currentRevision = Math.max(currentRevision, revision);

    // Update local synchronization baselines.
    lastExpressions = mapExpressions(calculator.getExpressions());
    lastExpressionRevisions = new Map(
      [...lastExpressions.keys()].map(id => [id, revision])
    );
    lastViewFingerprint = stableStringify(stripExpressions(snapshot));
    lastExpressionStructureFingerprint =
      getExpressionStructureFingerprint(snapshot);

    // Broadcast the complete graph to other collaborators.
    await channel.send({
      type: 'broadcast',
      event: 'graph_state',
      payload: {
        clientId,
        revision,
        state: snapshot
      }
    });

    setSaveLabel('All changes saved');
  });
}


async function handleExpressionBroadcast(payload) {
  if (!payload || payload.clientId === clientId) return;
  const revision = Number(payload.revision);
  if (!Number.isFinite(revision) || revision <= currentRevision) return;

  if (revision !== currentRevision + 1) {
    await recoverRoomState();
    return;
  }

  const operation = payload.operation;
  if (!operation || !calculator) return;
  isApplyingRemote = true;
  try {
    if (operation.type === 'delete') {
      calculator.removeExpression({ id: operation.id });
    } else if (operation.type === 'upsert') {
      calculator.setExpression(operation.expression);
    }
    currentRevision = revision;
    if (operation.type === 'delete') { delete roomEditorMap[operation.id]; }
    else { roomEditorMap[operation.id] = { name: payload.editorName || 'Unknown', updated_at: new Date().toISOString() }; }
    renderEditorStatus();
    if (operation.type === 'delete') lastExpressions.delete(operation.id);
    else lastExpressions.set(operation.id, operation.expression);
    lastExpressionRevisions.set(operation.id, revision);
    setSaveLabel('Live — changes received');
  } catch (error) {
    console.warn('Expression operation could not be applied incrementally; loading canonical state.', error);
    await recoverRoomState();
  } finally {
    window.setTimeout(() => {
      isApplyingRemote = false;
    }, 100);
  }
}


async function handleGraphStateBroadcast(payload) {
  if (!payload || payload.clientId === clientId || !calculator) {
    return;
  }

  const revision = Number(payload.revision);

  if (!Number.isFinite(revision) || revision <= currentRevision) {
    return;
  }

  // If an event was missed, retrieve the latest state from Supabase.
  if (revision !== currentRevision + 1) {
    await recoverRoomState();
    return;
  }

  if (!payload.state) return;

  try {
    currentRevision = revision;

    // Load the complete graph, including uploaded images.
    applyCanonicalSnapshotPreservingLocal(payload.state);

    setSaveLabel('Live — graph state received');
  } catch (error) {
    console.error('Could not apply graph state:', error);
    await recoverRoomState();
  }
}


// async function handleViewportBroadcast(payload) {
//   if (!payload || payload.clientId === clientId) return;
//   const revision = Number(payload.revision);
//   if (!Number.isFinite(revision) || revision <= currentRevision) return;
//   if (revision !== currentRevision + 1) {
//     await recoverRoomState();
//     return;
//   }

//   const b = payload.bounds;
//   if (!b || !(b.right > b.left) || !(b.top > b.bottom)) return;
//   isApplyingRemote = true;
//   try {
//     calculator.setMathBounds(b);
//     currentRevision = revision;
//     lastViewFingerprint = stableStringify(stripExpressions(calculator.getState()));
//     setSaveLabel('Live — view synced');
//   } finally {
//     window.setTimeout(() => {
//       isApplyingRemote = false;
//     }, 100);
//   }
// }

function updatePresence() {
  if (!channel) return;
  const state = channel.presenceState();
  const people = [];
  for (const entries of Object.values(state)) {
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
    avatar.title = person.name || 'Guest';
    elements.presenceList.appendChild(avatar);
  }
  if (people.length > 4) {
    const more = document.createElement('span');
    more.className = 'presence-more';
    more.textContent = `+${people.length - 4}`;
    elements.presenceList.appendChild(more);
  }
  elements.presenceCount.textContent = `${people.length} online`;
}

async function joinRoom(roomId) {
  if (isJoining) return;
  isJoining = true;
  try {
    setConnection('connecting', 'Joining room…');
    setSaveLabel('Loading room…');
    elements.workspace.hidden = false;
    elements.welcomePanel.hidden = true;
    elements.shareButton.disabled = true;
    elements.roomMenuButton.disabled = true;

    const cleanId = String(roomId).trim();
    const savedViewport = getSavedLocalViewport(cleanId);

    const fallbackViewport =
      defaultViewportBounds || getCurrentViewportBounds();

    if (!defaultViewportBounds && fallbackViewport) {
      defaultViewportBounds = fallbackViewport;
    }

    const localViewport = savedViewport || fallbackViewport;
    const firstState = await supabase.rpc('get_collab_room', { p_room_id: cleanId });
    if (firstState.error) throw firstState.error;
    if (!firstState.data) throw new Error('Room not found. The invitation link may be invalid.');

    currentRoomId = cleanId;
    currentRevision = Number(firstState.data.revision);
    applyFullState(
      firstState.data.graph_state,
      localViewport
    );

    if (localViewport) {
      saveLocalViewport(cleanId, localViewport);
    }
    elements.workspace.classList.add('ready');
    resizeCalculator();
    elements.roomLabel.textContent = `Room ${cleanId.slice(0, 8)}`;
    elements.shareButton.disabled = false;
    elements.roomMenuButton.disabled = false;
    currentRoomName = firstState.data.room_name || `Room ${cleanId.slice(0, 8)}`;
    roomEditorMap = firstState.data.expression_editors || {};
    renderEditorStatus();
    localStorage.setItem(RECENT_ROOM_KEY, cleanId);
    elements.roomLabel.textContent = currentRoomName;
    elements.footerMessage.textContent = `Room ${cleanId.slice(0, 8)} is ready.`;
    history.replaceState({}, '', `${location.pathname}?room=${encodeURIComponent(cleanId)}`);

    if (channel) await supabase.removeChannel(channel);
    channel = supabase.channel(`collab-room:${cleanId}`, {
      config: {
        private: false,
        broadcast: { self: false, ack: true },
        presence: { key: clientId }
      }
    });

    channel
      .on('broadcast', { event: 'expression_op' },
        ({ payload }) => void handleExpressionBroadcast(payload))
      .on('broadcast', { event: 'graph_state' },
        ({ payload }) => void handleGraphStateBroadcast(payload))
      .on('presence', { event: 'sync' }, updatePresence)
      .on('presence', { event: 'join' }, updatePresence)
      .on('presence', { event: 'leave' }, updatePresence);

    let firstSubscription = true;
    channel.subscribe(async (status) => {
      if (status === 'SUBSCRIBED') {
        setConnection('online', 'Connected');
        try {
          await channel.track({
            user_id: clientId,
            name: activeCollaborator?.name || elements.displayName.value.trim() || 'Guest',
            color: userColor,
            joined_at: new Date().toISOString()
          });
          updatePresence();
          // Fetch once after subscribing so edits made between the initial read and
          // WebSocket subscription are not missed.
          await recoverRoomState();
          if (currentRoomId) {
            const currentMap = mapExpressions(calculator.getExpressions());
            if (!sameExpressionMaps(currentMap, lastExpressions)) void flushLocalChanges();
            if (stableStringify(stripExpressions(calculator.getState())) !== lastViewFingerprint) {
              void persistViewState();
            }
          }
        } catch (error) {
          console.error('Presence/re-sync failed:', error);
        }
        if (firstSubscription) {
          firstSubscription = false;
          elements.workspace.classList.add('ready');
          resizeCalculator();
          setSaveLabel('All changes saved');
        }
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        setConnection('offline', 'Connection problem');
      } else if (status === 'CLOSED') {
        setConnection('offline', 'Disconnected');
      }
    });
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
    const { data, error } = await supabase.rpc('create_collab_room', {
      p_initial_state: calculator.getState()
    });
    if (error) throw error;
    await joinRoom(data);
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
  if (channel) {
    await supabase.removeChannel(channel);
    channel = null;
  }
  currentRoomId = null;
  currentRevision = 0;
  elements.presenceList.replaceChildren();
  elements.presenceCount.textContent = '0 online';
  elements.roomLabel.textContent = 'No room yet';
  elements.shareButton.disabled = true;
  elements.roomMenuButton.disabled = true;
  elements.roomMenu.hidden = true;
  elements.workspace.hidden = true;
  elements.welcomePanel.hidden = false;
  elements.workspace.classList.remove('ready');
  history.replaceState({}, '', location.pathname);
  calculator.setBlank();
  refreshBaselines();
  setConnection('offline', 'Not in a room');
  setSaveLabel('Waiting for changes');
  elements.footerMessage.textContent = 'Create a room to begin collaborating.';
  activeCollaborator = null;
}

async function shareRoom() {
  if (!currentRoomId) return;
  const url = `${location.origin}${location.pathname}?room=${encodeURIComponent(currentRoomId)}`;
  try {
    await navigator.clipboard.writeText(url);
    showToast('Invitation link copied to clipboard.');
  } catch {
    window.prompt('Copy this invitation link:', url);
  }
}

function updateDisplayName() {
  const name = elements.displayName.value.trim().slice(0, 24) || 'Guest';
  elements.displayName.value = name;
  try { sessionStorage.setItem('collab-desmos-name', name); } catch { /* ignore */ }
  if (channel) {
    void channel.track({ user_id: clientId, name: activeCollaborator?.name || name, color: userColor, joined_at: new Date().toISOString() });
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
    const { data, error } = await supabase.rpc('list_collab_rooms');
    if (error) throw error;
    elements.roomList.replaceChildren();
    if (!data?.length) {
      const empty = document.createElement('p');
      empty.className = 'manager-empty';
      empty.textContent = 'No rooms yet. Create a room to get started.';
      elements.roomList.appendChild(empty);
      return;
    }
    for (const room of data) {
      const card = document.createElement('article');
      card.className = 'room-card';
      const info = document.createElement('div');
      const title = document.createElement('h3');
      title.textContent = room.room_name || `Room ${String(room.room_id).slice(0, 8)}`;
      const meta = document.createElement('p');
      const updated = room.updated_at ? new Date(room.updated_at).toLocaleString() : 'Unknown';
      meta.textContent = `${room.expression_count ?? 0} expressions · Updated ${updated}`;
      info.append(title, meta);
      const actions = document.createElement('div');
      actions.className = 'room-card-actions';
      const rename = document.createElement('button');
      rename.className = 'button button-quiet';
      rename.textContent = 'Rename';
      rename.addEventListener('click', async () => {
        if (!identifyCollaborator()) return;
        const nextName = window.prompt('Enter a new room name:', room.room_name || 'Untitled room');
        if (nextName === null) return;
        await renameRoom(room.room_id, nextName);
      });
      const edit = document.createElement('button');
      edit.className = 'button button-primary';
      edit.textContent = 'Edit';
      edit.addEventListener('click', async () => {
        if (!identifyCollaborator()) return;
        elements.roomManager.hidden = true;
        await joinRoom(room.room_id);
      });
      actions.append(rename, edit);
      card.append(info, actions);
      elements.roomList.appendChild(card);
    }
  } catch (error) {
    console.error(error);
    elements.roomList.replaceChildren();
    const failed = document.createElement('p');
    failed.className = 'manager-empty';
    failed.textContent = `Could not load rooms: ${error.message}`;
    elements.roomList.appendChild(failed);
  }
}

async function renameRoom(roomId, proposedName) {
  const roomName = String(proposedName || '').trim().slice(0, 60);
  if (!roomName) {
    showToast('Room name cannot be empty.');
    return;
  }
  try {
    const { data, error } = await supabase.rpc('rename_collab_room', {
      p_room_id: roomId,
      p_room_name: roomName
    });
    if (error) throw error;
    if (!data) throw new Error('Room not found.');
    if (currentRoomId === roomId) {
      currentRoomName = roomName;
      elements.roomLabel.textContent = roomName;
    }
    showToast('Room renamed.');
    if (!elements.roomManager.hidden) await showRoomManager();
  } catch (error) {
    console.error(error);
    showToast(`Could not rename room: ${error.message}`);
  }
}

function returnHome() {
  elements.roomManager.hidden = true;
  elements.workspace.hidden = true;
  elements.welcomePanel.hidden = false;
  setHomePrimaryLabel();
}

async function exportToDesmos() {
  if (!currentRoomId || !supabase) return;
  try {
    const { data, error } = await supabase.rpc('get_collab_room', { p_room_id: currentRoomId });
    if (error) throw error;
    if (!data?.graph_state || typeof data.graph_state !== 'object') {
      throw new Error('The saved room does not contain a valid Desmos graph state.');
    }

    // Supabase stores expressions as a plain array for collaborative updates.
    // Desmos Calc.setState() expects the API state shape: expressions: { list: [...] }.
    const exportState = structuredClone(data.graph_state);
    const storedExpressions = exportState.expressions;
    if (Array.isArray(storedExpressions)) {
      exportState.expressions = { list: storedExpressions };
    } else if (storedExpressions && typeof storedExpressions === 'object') {
      exportState.expressions = {
        ...storedExpressions,
        list: Array.isArray(storedExpressions.list) ? storedExpressions.list : []
      };
    } else {
      exportState.expressions = { list: [] };
    }

    const serialized = JSON.stringify(exportState);
    const code = `Calc.setState(${serialized});`;
    await navigator.clipboard.writeText(code);
    window.open('https://www.desmos.com/calculator/pudx9wtney', '_blank', 'noopener');
    showToast('Graph state copied. Open Desmos Console and paste the code.');
  } catch (error) {
    console.error(error);
    showToast(`Export failed: ${error.message}`);
  }
  elements.roomMenu.hidden = true;
}

async function deleteCurrentRoom() {
  if (!currentRoomId) return;
  const person = identifyCollaborator();
  if (!person) return;
  if (!window.confirm(`Delete ${currentRoomName || 'this room'} permanently? This cannot be undone.`)) return;
  try {
    const { error } = await supabase.rpc('delete_collab_room', { p_room_id: currentRoomId });
    if (error) throw error;
    const deletedId = currentRoomId;
    if (channel) await supabase.removeChannel(channel);
    channel = null;
    currentRoomId = null;
    if (localStorage.getItem(RECENT_ROOM_KEY) === deletedId) localStorage.removeItem(RECENT_ROOM_KEY);
    elements.roomMenu.hidden = true;
    calculator.setBlank();
    refreshBaselines();
    returnHome();
    setConnection('offline', 'Not in a room');
    showToast('Room deleted.');
  } catch (error) {
    console.error(error);
    showToast(`Could not delete room: ${error.message}`);
  }
}


elements.createRoomButton.addEventListener('click', () => { if (identifyCollaborator()) void createRoom(); });
elements.homePrimaryButton.addEventListener('click', handleHomePrimary);
elements.manageRoomsButton.addEventListener('click', showRoomManager);
elements.managerBackButton.addEventListener('click', returnHome);
elements.roomMenuButton.addEventListener('click', () => { elements.roomMenu.hidden = !elements.roomMenu.hidden; elements.roomMenuButton.setAttribute('aria-expanded', String(!elements.roomMenu.hidden)); });
elements.renameRoomMenuButton.addEventListener('click', async () => {
  if (!currentRoomId) return;
  const person = identifyCollaborator();
  if (!person) return;
  const nextName = window.prompt('Enter a new room name:', currentRoomName || 'Untitled room');
  if (nextName !== null) await renameRoom(currentRoomId, nextName);
  elements.roomMenu.hidden = true;
});
elements.exportDesmosButton.addEventListener('click', exportToDesmos);
elements.deleteRoomButton.addEventListener('click', deleteCurrentRoom);
elements.newRoomButton.addEventListener('click', createNewRoom);
elements.shareButton.addEventListener('click', shareRoom);

setHomePrimaryLabel();
initialise();
