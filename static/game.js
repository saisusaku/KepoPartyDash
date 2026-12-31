const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

const canvas = document.getElementById('game-canvas');
const ctx = (IS_IOS
  ? canvas.getContext('2d', { alpha: false })
  : canvas.getContext('2d', { alpha: false, desynchronized: true })) || canvas.getContext('2d');

const MAX_PARTICIPANTS = 30;
const MAX_BOTS = 30;
const ROOMS_PER_PAGE = 5;
const CULL_MARGIN = IS_IOS ? 100 : 160;
const SESSION_STORAGE_KEY = 'partydash2d_active_session_v3';
const CLIENT_KEY_STORAGE = 'partydash2d_client_session_key_v1';

function getOrCreateClientSessionKey() {
  try {
    let key = localStorage.getItem(CLIENT_KEY_STORAGE);
    if (!key) {
      key = (crypto && crypto.randomUUID)
        ? crypto.randomUUID().replace(/-/g, '').slice(0, 24)
        : `ck_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(CLIENT_KEY_STORAGE, key);
    }
    return key;
  } catch (_) {
    return '';
  }
}

const CLIENT_SESSION_KEY = getOrCreateClientSessionKey();

// Cache teks nama pemain agar WebKit iOS tidak melakukan fillText 30x per frame
const labelSpriteCache = new Map();
const MAX_LABEL_CACHE_SIZE = 120;

function getPlayerLabelCanvas(text, isMe, isSlipped) {
  const key = `${isMe ? 1 : 0}_${isSlipped ? 1 : 0}_${text}`;
  const cached = labelSpriteCache.get(key);
  if (cached) return cached;

  if (labelSpriteCache.size >= MAX_LABEL_CACHE_SIZE) {
    const firstKey = labelSpriteCache.keys().next().value;
    labelSpriteCache.delete(firstKey);
  }

  const off = document.createElement('canvas');
  const oCtx = off.getContext('2d');
  const fontStr = isMe ? '900 13px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif'
                       : '800 12px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif';
  oCtx.font = fontStr;
  const measured = Math.ceil(oCtx.measureText(text).width);
  const padX = isMe ? 14 : 8;
  const w = Math.max(24, measured + padX);
  const h = 22;

  off.width = w;
  off.height = h;

  oCtx.font = fontStr;
  oCtx.textAlign = 'center';
  oCtx.textBaseline = 'middle';

  if (isMe) {
    oCtx.fillStyle = 'rgba(29, 45, 68, 0.92)';
    oCtx.fillRect(0, 1, w, h - 2);
  } else if (IS_IOS) {
    oCtx.fillStyle = 'rgba(11, 19, 43, 0.42)';
    oCtx.fillRect(1, 2, w - 2, h - 4);
  }

  oCtx.fillStyle = isSlipped ? '#00F5D4' : (isMe ? '#FFCA3A' : '#FFFFFF');
  oCtx.fillText(text, w * 0.5, h * 0.5 + 0.5);

  labelSpriteCache.set(key, off);
  return off;
}

// ============================================================================
// STATE & UI GAME (DIDEKLARASIKAN DI AWAL AGAR AMAN DARI TDZ)
// ============================================================================
let myId = null;
let myNameFallback = 'Player';
let isAdminMode = false;
let isObserverMode = false;
let isHostMode = false;
let fullMapView = false;
let spectatorIndex = 0;
let pendingJoinPayload = null;
let ws = null;
window.ws = null;
let wsHeartbeatTimer = null;
let wsReconnectTimer = null;
let lastStateReceivedAt = Date.now();

let world = { width: 4200, height: 760, startPos: 150, finishPos: 3960, trackMin: 115, trackMax: 645 };
let serverState = null;
let renderEntities = {};
let renderBalls = [];
let particles = [];
let waterSplashes = [];
let floatingTexts = [];
let scoreRings = [];
let prevEliminatedIds = new Set();
let prevScoredBallIds = new Set();
let camera = { x: 0, y: 0, zoom: 1.1, shake: 0 };
let animClock = 0;
let lastTime = performance.now();

let latestRoomsList = [];
let latestOnlineRoster = [];
let roomsPage = 1;
let desiredLobbyBotCount = 0;
let desiredJoinAsAdmin = false;

const STAGE_LOADING_DURATION_SEC = 10;
const ELIMINATED_BANNER_DURATION_SEC = 3;

let stageLoadingState = {
  active: false,
  stageKey: null,
  sessionKey: null,
  endAt: 0,
  remaining: 0,
  doneSent: false,
  preloadedDone: false,
  shownSessions: new Set()
};

let eliminatedBannerState = {
  active: false,
  remaining: 0,
  wasEliminated: false,
  lastPos: null
};

function isPrivilegedView() {
  return Boolean(isAdminMode || isObserverMode);
}

(function enforceMobileViewportFit() {
  let vpMeta = document.querySelector('meta[name="viewport"]');
  if (!vpMeta) {
    vpMeta = document.createElement('meta');
    vpMeta.name = 'viewport';
    document.head.appendChild(vpMeta);
  }
  vpMeta.content = 'width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover';

  const styleFix = document.createElement('style');
  styleFix.textContent = `
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100dvh;
      overflow: hidden;
      overscroll-behavior: none;
      touch-action: none;
      user-select: none;
      -webkit-user-select: none;
      -webkit-touch-callout: none;
    }
    #game-canvas {
      display: block;
      width: 100vw;
      height: 100dvh;
      touch-action: none;
      transform: translateZ(0);
      -webkit-transform: translateZ(0);
    }
    #join-screen {
      overflow-y: auto !important;
      touch-action: pan-y !important;
      -webkit-overflow-scrolling: touch;
    }
    #lobby-overlay {
      overflow-y: auto !important;
      touch-action: pan-y !important;
      -webkit-overflow-scrolling: touch;
    }
  `;
  document.head.appendChild(styleFix);
})();

const joinScreen = document.getElementById('join-screen');
const joinForm = document.getElementById('join-form');
const playerNameInput = document.getElementById('player-name');
const playBotBtn = document.getElementById('play-bot-btn');
const roomCodeInput = document.getElementById('room-code');
const roomTitleInput = document.getElementById('room-title');
const adminToggle = document.getElementById('admin-toggle');
const createBtn = document.getElementById('create-btn');
const refreshRoomsBtn = document.getElementById('refresh-rooms-btn');
const roomsContainer = document.getElementById('rooms-container');

const lobbyOverlay = document.getElementById('lobby-overlay');
const lobbyRoomCode = document.getElementById('lobby-room-code');
const lobbyRoomName = document.getElementById('lobby-room-name');
const lobbyStatusText = document.getElementById('lobby-status-text');
const lobbyModeSelect = document.getElementById('lobby-mode-select');
const lobbyPlayerCount = document.getElementById('lobby-player-count');
const lobbyPlayerList = document.getElementById('lobby-player-list');
const startGameBtn = document.getElementById('start-game-btn');

const hud = document.getElementById('hud');
const hudRoom = document.getElementById('hud-room');
const hudMode = document.getElementById('hud-mode');
const hudScore = document.getElementById('hud-score');
const hudTimer = document.getElementById('hud-timer');
const orientBtn = document.getElementById('orient-btn');
const fullmapBtn = document.getElementById('fullmap-btn');

if (orientBtn) {
  orientBtn.style.display = 'none';
  orientBtn.classList.add('hidden');
}

const sequenceHud = document.getElementById('sequence-hud');
const podiumOverlay = document.getElementById('podium-overlay');
const podiumStage = document.getElementById('podium-stage');
const standingsList = document.getElementById('standings-list');

const onlinePanel = document.getElementById('online-panel');
const onlineCount = document.getElementById('online-count');
const onlineList = document.getElementById('online-list');

if (onlinePanel) {
  onlinePanel.classList.add('hidden');
}

const spectatorBar = document.getElementById('spectator-bar');
const spectatorLabel = document.getElementById('spectator-label');
const specPrevBtn = document.getElementById('spec-prev');
const specNextBtn = document.getElementById('spec-next');

const dashBarWrap = document.getElementById('dash-bar-wrap');
const dashFill = document.getElementById('dash-fill');
const centerBanner = document.getElementById('center-banner');
const mobileControls = document.getElementById('mobile-controls');
const punchBtnEl = document.getElementById('btn-punch');
const jumpBtnEl = document.getElementById('btn-jump');
const dashBtnEl = document.getElementById('btn-dash');

if (dashBarWrap) {
  dashBarWrap.classList.add('hidden');
  dashBarWrap.style.display = 'none';
}

if (playBotBtn) {
  playBotBtn.style.display = 'none';
}

function isStageLoadingActive() {
  return Boolean(stageLoadingState && stageLoadingState.active);
}

function isPlayerMe(ent) {
  if (!ent || isPrivilegedView() || ent.isObserver || ent.isAdmin) return false;
  if (myId && ent.id === myId) return true;
  const humans = Object.values(renderEntities).filter(e => !e.isBot && !e.isObserver && !e.isAdmin);
  return !ent.isBot && humans.length === 1;
}

function isRound1Finished(ent) {
  if (!ent) return false;
  if (ent.hiddenAfterFinish) return true;
  const isMode1 = serverState && serverState.modeIndex === 1;
  const markedFinished = Boolean(
    ent.finished ||
    ent.hasFinished ||
    ent.isFinished ||
    ent.finishRank ||
    ent.rank
  );
  if (isMode1 && markedFinished) return true;
  if (isMode1 && typeof ent.x === 'number' && ent.x >= (world.finishPos || 3960) + 12 && ent.finished !== false) {
    return Boolean(ent.finished || ent.hasFinished);
  }
  return false;
}

function saveActiveSession(data) {
  try {
    sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({
      roomCode: data.roomCode || '',
      name: data.name || 'Player',
      sessionKey: CLIENT_SESSION_KEY,
      isAdmin: Boolean(data.isAdmin),
      isObserver: Boolean(data.isObserver || data.isAdmin),
      savedAt: Date.now()
    }));
  } catch (_) {}
}

function loadActiveSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.roomCode) return null;
    if (Date.now() - (parsed.savedAt || 0) > 1000 * 60 * 30) {
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
      return null;
    }
    return parsed;
  } catch (_) {
    return null;
  }
}

function clearActiveSession() {
  try {
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
  } catch (_) {}
}

const CONTROLLER_SIDE_MARGIN = 92;
const CONTROLLER_BOTTOM_MARGIN = 92;

const analogState = {
  active: false,
  touchId: null,
  originX: CONTROLLER_SIDE_MARGIN,
  originY: 0,
  knobX: CONTROLLER_SIDE_MARGIN,
  knobY: 0,
  maxRadius: 54
};

function syncAnalogAnchor() {
  if (!canvas) return;
  analogState.originX = CONTROLLER_SIDE_MARGIN;
  analogState.originY = Math.max(150, (canvas.height || 600) - CONTROLLER_BOTTOM_MARGIN);
  if (!analogState.active) {
    analogState.knobX = analogState.originX;
    analogState.knobY = analogState.originY;
  }
}

function applyMobaControllerLayout() {
  if (!mobileControls || isPrivilegedView()) return;

  const boxSize = 164;
  const edgeOffset = Math.max(8, CONTROLLER_SIDE_MARGIN - boxSize * 0.5);
  const bottomOffset = Math.max(8, CONTROLLER_BOTTOM_MARGIN - boxSize * 0.5);

  mobileControls.style.cssText = `
    position: fixed;
    bottom: calc(env(safe-area-inset-bottom, 0px) + ${bottomOffset}px);
    right: calc(env(safe-area-inset-right, 0px) + ${edgeOffset}px);
    top: auto;
    left: auto;
    width: ${boxSize}px;
    height: ${boxSize}px;
    z-index: 32;
    pointer-events: none;
    background: transparent;
    border: none;
    box-shadow: none;
  `;

  if (punchBtnEl) {
    punchBtnEl.classList.remove('hidden');
    punchBtnEl.textContent = 'PUKUL';
    punchBtnEl.style.cssText = `
      position: absolute;
      right: 45px;
      bottom: 45px;
      width: 74px;
      height: 74px;
      border-radius: 50%;
      border: 3.5px solid #1D2D44;
      background: radial-gradient(circle at 32% 30%, #FF8FA3, #FF595E 72%);
      color: #FFFFFF;
      font: 900 12.5px/1 'Segoe UI', sans-serif;
      letter-spacing: 0.4px;
      box-shadow: ${IS_IOS ? '0 4px 0 #1D2D44' : '0 5px 0 #1D2D44, 0 8px 18px rgba(0, 0, 0, 0.35)'};
      display: flex;
      align-items: center;
      justify-content: center;
      pointer-events: auto;
      touch-action: none;
      padding: 0;
    `;
  }

  if (jumpBtnEl) {
    jumpBtnEl.classList.remove('hidden');
    jumpBtnEl.textContent = 'LOMPAT';
    jumpBtnEl.style.cssText = `
      position: absolute;
      right: 6px;
      top: 6px;
      width: 52px;
      height: 52px;
      border-radius: 50%;
      border: 3px solid #1D2D44;
      background: radial-gradient(circle at 32% 30%, #FFE66D, #FFCA3A 75%);
      color: #1D2D44;
      font: 900 10px/1 'Segoe UI', sans-serif;
      box-shadow: ${IS_IOS ? '0 3px 0 #1D2D44' : '0 4px 0 #1D2D44, 0 6px 14px rgba(0, 0, 0, 0.3)'};
      display: flex;
      align-items: center;
      justify-content: center;
      pointer-events: auto;
      touch-action: none;
      padding: 0;
    `;
  }

  if (dashBtnEl) {
    dashBtnEl.classList.remove('hidden');
    dashBtnEl.textContent = 'DASH';
    dashBtnEl.style.cssText = `
      position: absolute;
      left: 6px;
      bottom: 6px;
      width: 52px;
      height: 52px;
      border-radius: 50%;
      border: 3px solid #1D2D44;
      background: radial-gradient(circle at 32% 30%, #72EFDD, #00BBF9 75%);
      color: #1D2D44;
      font: 900 10.5px/1 'Segoe UI', sans-serif;
      box-shadow: ${IS_IOS ? '0 3px 0 #1D2D44' : '0 4px 0 #1D2D44, 0 6px 14px rgba(0, 0, 0, 0.3)'};
      display: flex;
      align-items: center;
      justify-content: center;
      pointer-events: auto;
      touch-action: none;
      padding: 0;
    `;
  }
}

function shouldShowOnScreenControls() {
  if (!myId || !serverState) return false;
  if (isPrivilegedView()) return false;
  if (isStageLoadingActive()) return false;
  if (serverState.phase === 'PODIUM' || serverState.phase === 'LOBBY') return false;

  const meEnt = Object.values(renderEntities).find(e => isPlayerMe(e));
  const isElim = Boolean((meEnt && meEnt.eliminated) || serverState.myEliminated);
  if (isElim || isRound1Finished(meEnt)) return false;

  return true;
}

function syncMobileControlsVisibility() {
  if (!mobileControls) return;
  if (shouldShowOnScreenControls()) {
    mobileControls.classList.remove('hidden');
    mobileControls.style.display = 'block';
    applyMobaControllerLayout();
  } else {
    mobileControls.classList.add('hidden');
    mobileControls.style.display = 'none';
    if (analogState.active) {
      analogState.active = false;
      analogState.touchId = null;
      syncAnalogAnchor();
    }
  }
}

function resizeCanvas() {
  const vv = window.visualViewport;
  const w = vv ? Math.round(vv.width) : window.innerWidth;
  const h = vv ? Math.round(vv.height) : window.innerHeight;
  canvas.width = w || window.innerWidth || 800;
  canvas.height = h || window.innerHeight || 600;
  if (ctx) {
    ctx.imageSmoothingEnabled = !IS_IOS;
  }
  syncAnalogAnchor();
  if (!isPrivilegedView()) {
    applyMobaControllerLayout();
  }
  syncMobileControlsVisibility();
}
window.addEventListener('resize', resizeCanvas);
window.addEventListener('orientationchange', () => setTimeout(resizeCanvas, 80));
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', resizeCanvas);
}
resizeCanvas();

const popupBackdrop = document.createElement('div');
popupBackdrop.id = 'custom-popup-modal';
popupBackdrop.style.cssText = `
  position: fixed;
  inset: 0;
  z-index: 90;
  display: none;
  align-items: center;
  justify-content: center;
  padding: 18px;
  background: ${IS_IOS ? 'rgba(11, 19, 43, 0.88)' : 'rgba(11, 19, 43, 0.78)'};
  ${IS_IOS ? '' : 'backdrop-filter: blur(4px);'}
`;
popupBackdrop.innerHTML = `
  <div style="
    width: min(380px, 92vw);
    background: #1D2D44;
    border: 3.5px solid #FF595E;
    border-radius: 18px;
    padding: 20px;
    text-align: center;
    color: #F8FAFC;
    box-shadow: 0 14px 36px rgba(0,0,0,0.55);
    font-family: 'Segoe UI', sans-serif;
  ">
    <div id="custom-popup-title" style="font-size:17px;font-weight:900;color:#FFCA3A;margin-bottom:8px;">PEMBERITAHUAN</div>
    <div id="custom-popup-message" style="font-size:13.5px;line-height:1.45;color:#E2E8F0;margin-bottom:16px;">Room tidak ditemukan</div>
    <button id="custom-popup-ok-btn" type="button" style="
      padding: 9px 24px;
      border-radius: 10px;
      border: 2.5px solid #1D2D44;
      background: #FFCA3A;
      color: #1D2D44;
      font: 900 12.5px/1 'Segoe UI', sans-serif;
      cursor: pointer;
      box-shadow: 0 3px 0 #1D2D44;
    ">OK</button>
  </div>
`;
document.body.appendChild(popupBackdrop);

function showPopupAlert(message, title = 'ROOM TIDAK DITEMUKAN') {
  const titleEl = document.getElementById('custom-popup-title');
  const msgEl = document.getElementById('custom-popup-message');
  if (titleEl) titleEl.textContent = title;
  if (msgEl) msgEl.textContent = message;
  popupBackdrop.style.display = 'flex';
}

function hidePopupAlert() {
  popupBackdrop.style.display = 'none';
}

document.getElementById('custom-popup-ok-btn').addEventListener('click', hidePopupAlert);
popupBackdrop.addEventListener('click', (e) => {
  if (e.target === popupBackdrop) hidePopupAlert();
});

const menuNoticeEl = document.createElement('div');
menuNoticeEl.id = 'menu-notice-banner';
menuNoticeEl.style.cssText = `
  display: none;
  margin: 8px 0 10px;
  padding: 8px 12px;
  border-radius: 10px;
  background: rgba(255, 89, 94, 0.16);
  border: 2px solid #FF595E;
  color: #FFCA3A;
  font: 800 12px/1.35 'Segoe UI', sans-serif;
`;

function showMenuNotice(msg) {
  menuNoticeEl.textContent = msg;
  menuNoticeEl.style.display = msg ? 'block' : 'none';
}

const serverPaginationBar = document.createElement('div');
serverPaginationBar.id = 'server-list-pagination';
serverPaginationBar.style.cssText = `
  display: none;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 10px;
  font-family: 'Segoe UI', sans-serif;
`;
serverPaginationBar.innerHTML = `
  <button id="rooms-prev-page" type="button" style="
    padding: 6px 12px;
    border-radius: 8px;
    border: 2px solid #1D2D44;
    background: #FFCA3A;
    color: #1D2D44;
    font: 900 11px/1 'Segoe UI', sans-serif;
    cursor: pointer;
  ">&lt; PREV</button>
  <span id="rooms-page-info" style="font-size:12px;font-weight:800;color:#E2E8F0;">Hal 1 / 1</span>
  <button id="rooms-next-page" type="button" style="
    padding: 6px 12px;
    border-radius: 8px;
    border: 2px solid #1D2D44;
    background: #FFCA3A;
    color: #1D2D44;
    font: 900 11px/1 'Segoe UI', sans-serif;
    cursor: pointer;
  ">NEXT &gt;</button>
`;

function restyleMainMenuClean() {
  if (!joinScreen) return;

  if (roomTitleInput) {
    roomTitleInput.value = '';
    roomTitleInput.style.display = 'none';
    if (roomTitleInput.parentElement && roomTitleInput.parentElement.tagName === 'LABEL') {
      roomTitleInput.parentElement.style.display = 'none';
    }
  }
  if (adminToggle) {
    adminToggle.checked = false;
    adminToggle.style.display = 'none';
    if (adminToggle.parentElement && adminToggle.parentElement.tagName === 'LABEL') {
      adminToggle.parentElement.style.display = 'none';
    }
  }

  if (roomCodeInput) {
    if (roomCodeInput.value.trim().toUpperCase() === 'MAIN') {
      roomCodeInput.value = '';
    }
    roomCodeInput.placeholder = 'Masukkan nama room';
  }
  if (playerNameInput) {
    playerNameInput.disabled = false;
    playerNameInput.required = true;
    playerNameInput.placeholder = 'Masukkan nama kamu';
  }

  const submitBtn = joinForm ? joinForm.querySelector('button[type="submit"]') : null;
  if (submitBtn) {
    submitBtn.textContent = 'MASUK ROOM';
  }
  if (createBtn) {
    createBtn.type = 'button';
    createBtn.textContent = 'BUAT ROOM BARU';
  }

  if (joinForm && submitBtn && createBtn && createBtn.parentElement !== submitBtn.parentElement) {
    const actionRow = document.createElement('div');
    actionRow.id = 'main-menu-room-actions';
    actionRow.style.cssText = `
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
      margin-top: 12px;
    `;
    submitBtn.parentElement.insertBefore(actionRow, submitBtn);
    actionRow.appendChild(submitBtn);
    actionRow.appendChild(createBtn);
  }

  if (joinForm && joinForm.parentElement && !joinForm.parentElement.contains(menuNoticeEl)) {
    joinForm.parentElement.insertBefore(menuNoticeEl, joinForm);
  }

  if (roomsContainer && roomsContainer.parentElement && !roomsContainer.parentElement.contains(serverPaginationBar)) {
    roomsContainer.parentElement.appendChild(serverPaginationBar);
  }
}

restyleMainMenuClean();

document.getElementById('rooms-prev-page').addEventListener('click', () => {
  if (roomsPage > 1) {
    roomsPage--;
    renderRoomList(latestRoomsList);
  }
});

document.getElementById('rooms-next-page').addEventListener('click', () => {
  const totalPages = Math.max(1, Math.ceil((latestRoomsList || []).length / ROOMS_PER_PAGE));
  if (roomsPage < totalPages) {
    roomsPage++;
    renderRoomList(latestRoomsList);
  }
});

function getTakenOnlineNames(targetRoomCode = '') {
  const names = new Set();
  const codeUpper = (targetRoomCode || (roomCodeInput && roomCodeInput.value) || '').trim().toUpperCase();

  for (const r of latestRoomsList || []) {
    if (!codeUpper || (r.roomCode || '').toUpperCase() === codeUpper) {
      for (const n of r.playerNames || []) {
        if (n) names.add(String(n).trim().toLowerCase());
      }
    }
  }

  for (const p of latestOnlineRoster || []) {
    if (p && p.name && p.id !== myId) {
      names.add(String(p.name).trim().toLowerCase());
    }
  }

  if (serverState && Array.isArray(serverState.entities)) {
    for (const ent of serverState.entities) {
      if (ent && ent.name && ent.id !== myId && !ent.isBot) {
        names.add(String(ent.name).trim().toLowerCase());
      }
    }
  }

  return names;
}

function resolveUniqueOnlineName(rawName, targetRoomCode = '') {
  const base = (rawName || 'Player').trim().slice(0, 18) || 'Player';
  const taken = getTakenOnlineNames(targetRoomCode);

  if (!taken.has(base.toLowerCase())) {
    return { name: base, adjusted: false };
  }

  let counter = 2;
  while (counter < 999) {
    const candidate = `${base}_${counter}`.slice(0, 18);
    if (!taken.has(candidate.toLowerCase())) {
      return { name: candidate, adjusted: true };
    }
    counter++;
  }

  return { name: `${base}_${Math.floor(Math.random() * 900 + 100)}`.slice(0, 18), adjusted: true };
}

function roomExistsByName(targetRoomName) {
  const norm = String(targetRoomName || '').trim().toLowerCase();
  if (!norm) return false;
  return (latestRoomsList || []).some(r => {
    const code = String(r.roomCode || '').trim().toLowerCase();
    const rName = String(r.roomName || '').trim().toLowerCase();
    return code === norm || rName === norm;
  });
}

let lobbyBotCountInput = null;
let lobbyApplyBotBtn = null;
let lobbyJoinAsAdminCheckbox = null;

function applyLocalAdminState(asAdmin) {
  desiredJoinAsAdmin = Boolean(asAdmin);
  isAdminMode = Boolean(asAdmin);
  isObserverMode = Boolean(asAdmin);

  if (lobbyJoinAsAdminCheckbox) {
    lobbyJoinAsAdminCheckbox.checked = Boolean(asAdmin);
  }

  if (myId && serverState && serverState.roomCode) {
    saveActiveSession({
      roomCode: serverState.roomCode,
      name: myNameFallback,
      isAdmin: isAdminMode,
      isObserver: isObserverMode
    });
  }

  if (isAdminMode) {
    clearAllInputs();
    if (myId && renderEntities[myId]) {
      delete renderEntities[myId];
    }
  } else {
    fullMapView = false;
  }

  if (fullmapBtn) {
    if (isPrivilegedView()) {
      fullmapBtn.classList.remove('hidden');
    } else {
      fullmapBtn.classList.add('hidden');
    }
  }

  syncOnlinePanelVisibility(serverState);
  syncMobileControlsVisibility();
  syncLeaveGameButton();
  lastLobbySig = '';
  if (serverState) {
    renderLobby(serverState);
  }
}

function initLobbyControls() {
  if (!lobbyOverlay) return;
  if (document.getElementById('lobby-host-controls-box')) return;

  const box = document.createElement('div');
  box.id = 'lobby-host-controls-box';
  box.style.cssText = `
    margin: 10px 0 12px;
    padding: 10px 12px;
    border-radius: 12px;
    background: rgba(11, 19, 43, 0.72);
    border: 2px solid rgba(255, 202, 58, 0.45);
    display: flex;
    flex-direction: column;
    gap: 10px;
  `;

  box.innerHTML = `
    <label id="lobby-join-as-admin-wrap" style="
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 7px 10px;
      border-radius: 9px;
      background: rgba(29, 45, 68, 0.85);
      border: 1.5px solid rgba(0, 245, 212, 0.4);
      cursor: pointer;
      font: 800 12px/1.3 'Segoe UI', sans-serif;
      color: #00F5D4;
    ">
      <span>JOIN AS ADMIN (UNCHECK = JADI PLAYER)</span>
      <input
        id="lobby-join-as-admin-checkbox"
        type="checkbox"
        style="width:18px;height:18px;accent-color:#00F5D4;cursor:pointer;"
      />
    </label>

    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
      <div style="font:800 12px/1.3 'Segoe UI',sans-serif;color:#FFCA3A;">
        JUMLAH BOT (DEFAULT 0 · MAX ${MAX_BOTS})
        <div id="lobby-bot-hint" style="font-size:11px;font-weight:600;color:#CBD5E1;">0 - ${MAX_BOTS} bot</div>
      </div>
      <div style="display:flex;align-items:center;gap:8px;">
        <input
          id="lobby-bot-count-input"
          type="number"
          min="0"
          max="${MAX_BOTS}"
          value="${desiredLobbyBotCount}"
          style="
            width: 74px;
            padding: 7px 9px;
            border-radius: 9px;
            border: 2px solid #FFCA3A;
            background: #1D2D44;
            color: #FFFFFF;
            font: 900 13px/1 'Segoe UI',sans-serif;
            text-align: center;
          "
        />
        <button
          id="lobby-apply-bot-btn"
          type="button"
          style="
            padding: 8px 12px;
            border-radius: 9px;
            border: 2px solid #1D2D44;
            background: #00F5D4;
            color: #1D2D44;
            font: 900 11.5px/1 'Segoe UI',sans-serif;
            cursor: pointer;
          "
        >SET BOT</button>
      </div>
    </div>
  `;

  if (startGameBtn && startGameBtn.parentElement) {
    startGameBtn.parentElement.insertBefore(box, startGameBtn);
  } else {
    lobbyOverlay.appendChild(box);
  }

  lobbyJoinAsAdminCheckbox = document.getElementById('lobby-join-as-admin-checkbox');
  lobbyBotCountInput = document.getElementById('lobby-bot-count-input');
  lobbyApplyBotBtn = document.getElementById('lobby-apply-bot-btn');

  if (lobbyJoinAsAdminCheckbox) {
    lobbyJoinAsAdminCheckbox.checked = desiredJoinAsAdmin;
    lobbyJoinAsAdminCheckbox.addEventListener('change', () => {
      const checked = Boolean(lobbyJoinAsAdminCheckbox.checked);
      applyLocalAdminState(checked);
      sendWs({
        type: 'set_role',
        isAdmin: checked,
        isObserver: checked,
        forcePlayer: !checked
      });
    });
  }

  const commitBotCount = () => {
    if (!lobbyBotCountInput) return;
    const raw = parseInt(lobbyBotCountInput.value, 10);
    const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(MAX_BOTS, raw)) : 0;
    desiredLobbyBotCount = clamped;
    lobbyBotCountInput.value = String(clamped);
    sendWs({
      type: 'set_bot_count',
      botCount: clamped
    });
  };

  if (lobbyApplyBotBtn) {
    lobbyApplyBotBtn.addEventListener('click', commitBotCount);
  }
  if (lobbyBotCountInput) {
    lobbyBotCountInput.addEventListener('change', commitBotCount);
  }
}

initLobbyControls();

// ============================================================================
// SISTEM MUSIK LOOPING (BGM)
// ============================================================================
const BGM_TRACKS = {
  menu: '/static/menuutama.mp3',
  stage1: '/static/stage1.mp3',
  stage2: '/static/stage2.mp3',
  stage3: '/static/stage3.mp3',
  stage4: '/static/stage4.mp3'
};

const bgmPlayer = new Audio();
bgmPlayer.loop = true;
bgmPlayer.preload = IS_IOS ? 'metadata' : 'auto';
bgmPlayer.muted = false;
bgmPlayer.volume = 0.5;
bgmPlayer.setAttribute('playsinline', '');

let currentBgmKey = null;
const bgmPreloadCache = {};

function preloadBgmTrack(trackKey) {
  if (IS_IOS) return;
  const src = BGM_TRACKS[trackKey];
  if (!src) return;
  if (!bgmPreloadCache[trackKey]) {
    const aud = new Audio();
    aud.preload = 'auto';
    aud.src = src;
    aud.load();
    bgmPreloadCache[trackKey] = aud;
  }
}

function isAppInBackground() {
  return Boolean(document.hidden || document.visibilityState === 'hidden');
}

function stopBgmForAway() {
  if (!bgmPlayer.paused) {
    bgmPlayer.pause();
  }
}

bgmPlayer.addEventListener('error', () => {
  console.warn('Gagal memuat file BGM:', bgmPlayer.src, bgmPlayer.error);
});

function startBgmPlayback() {
  if (isAppInBackground()) {
    stopBgmForAway();
    return;
  }
  if (!bgmPlayer.src) return;
  bgmPlayer.muted = false;
  const playPromise = bgmPlayer.play();
  if (playPromise && typeof playPromise.catch === 'function') {
    playPromise.catch((err) => {
      console.warn('BGM tertahan autoplay atau error:', err.message || err);
    });
  }
}

function setBgmTrack(trackKey) {
  const targetSrc = BGM_TRACKS[trackKey];
  if (!targetSrc) return;

  if (currentBgmKey === trackKey) {
    if (!isAppInBackground() && bgmPlayer.paused) {
      startBgmPlayback();
    }
    return;
  }

  currentBgmKey = trackKey;
  bgmPlayer.pause();
  bgmPlayer.src = targetSrc;
  bgmPlayer.currentTime = 0;
  bgmPlayer.load();

  if (!isAppInBackground()) {
    startBgmPlayback();
  }
}

function resolveDesiredBgmKey() {
  if (isStageLoadingActive()) {
    return 'menu';
  }
  if (!myId || !serverState) {
    return 'menu';
  }
  if (serverState.phase === 'LOBBY') {
    return 'menu';
  }
  const modeNum = Number(serverState.modeIndex);
  if (modeNum === 1) return 'stage1';
  if (modeNum === 2) return 'stage2';
  if (modeNum === 3) return 'stage3';
  if (modeNum === 4) return 'stage4';
  return 'menu';
}

function syncBgmWithGameState() {
  if (isAppInBackground()) {
    stopBgmForAway();
    return;
  }
  setBgmTrack(resolveDesiredBgmKey());
}

let iosAudioUnlocked = false;
function unlockBgmOnInteraction() {
  if (isAppInBackground()) return;
  if (!iosAudioUnlocked) {
    iosAudioUnlocked = true;
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      const buf = audioCtx.createBuffer(1, 1, 22050);
      const src = audioCtx.createBufferSource();
      src.buffer = buf;
      src.connect(audioCtx.destination);
      src.start(0);
    } catch (_) {}
  }
  if (!currentBgmKey) {
    syncBgmWithGameState();
  } else if (bgmPlayer.paused) {
    startBgmPlayback();
  }
}

['pointerdown', 'touchstart', 'keydown', 'click'].forEach((ev) => {
  window.addEventListener(ev, unlockBgmOnInteraction, { passive: true });
});

// ============================================================================
// PANDUAN, PRELOAD ASET & SCREENSHOT TIAP STAGE (LOADING 10 DETIK)
// ============================================================================
function createStagePreviewDataUri(stageNum) {
  const palettes = {
    1: { bg1: '#2ec4b6', bg2: '#1982c4', accent: '#ffca3a', label: 'STAGE 1 · OBSTACLE COURSE + CHECKPOINT' },
    2: { bg1: '#1d3557', bg2: '#2b5876', accent: '#ff9f1c', label: 'STAGE 2 · BALL TOSS ARENA' },
    3: { bg1: '#3a0ca3', bg2: '#240046', accent: '#00f5d4', label: 'STAGE 3 · MEMORY CARD MATCH' },
    4: { bg1: '#590d22', bg2: '#800f2f', accent: '#ff595e', label: 'STAGE 4 · 5-RING CIRCULAR ARENA' }
  };
  const p = palettes[stageNum] || palettes[1];
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
      <defs>
        <linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${p.bg1}"/>
          <stop offset="100%" stop-color="${p.bg2}"/>
        </linearGradient>
      </defs>
      <rect width="640" height="360" fill="url(#g)"/>
      <rect x="36" y="88" width="568" height="210" rx="22" fill="#fff3b0" stroke="#1d2d44" stroke-width="6"/>
      <rect x="520" y="94" width="24" height="198" fill="#1d2d44"/>
      <circle cx="145" cy="190" r="24" fill="${p.accent}" stroke="#1d2d44" stroke-width="5"/>
      <circle cx="240" cy="175" r="24" fill="#4cc9f0" stroke="#1d2d44" stroke-width="5"/>
      <rect x="340" y="135" width="18" height="110" rx="8" fill="#ff595e" stroke="#1d2d44" stroke-width="4"/>
      <rect x="24" y="22" width="380" height="42" rx="10" fill="#1d2d44" stroke="${p.accent}" stroke-width="3"/>
      <text x="40" y="50" fill="${p.accent}" font-family="Segoe UI, Arial, sans-serif" font-weight="900" font-size="18">${p.label}</text>
    </svg>
  `.trim();
  return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
}

const STAGE_GUIDES = {
  1: {
    title: 'STAGE 1 · LINTASAN 5 RINTANGAN & CHECKPOINT',
    screenshot: '/static/stage1.png',
    fallbackImg: createStagePreviewDataUri(1),
    controls: 'Gerak: WASD / Panah / Analog · Lompat: Spasi · Dash: Shift / E · Pukul: F / J',
    tips: [
      'Lewati 5 rintangan: palang berputar, tembok menjepit, jembatan kecil, tanjakan batu jatuh menyebar, dan lantai berputar tiang.',
      'Checkpoint aktif otomatis setelah rintangan ke-2, ke-3, dan ke-4 agar tidak perlu ulang dari awal.',
      'Segera capai garis finish untuk mengamankan poin dan lolos ke ronde berikutnya.'
    ]
  },
  2: {
    title: 'STAGE 2 · LEMPAR BOLA KE KERANJANG (BALL TOSS)',
    screenshot: '/static/stage2.png',
    fallbackImg: createStagePreviewDataUri(2),
    controls: 'Gerak: WASD / Panah / Analog · Pukul/Lempar: F / J · Dash: Shift / E',
    tips: [
      'Ambil bola yang muncul di arena lalu arahkan ke keranjang target.',
      'Kamu bisa memukul atau menjatuhkan lawan yang sedang membawa bola.',
      'Kumpulkan poin terbanyak sebelum waktu ronde habis.'
    ]
  },
  3: {
    title: 'STAGE 3 · COCOKKAN KARTU INGATAN (UKURAN BESAR)',
    screenshot: '/static/stage3.png',
    fallbackImg: createStagePreviewDataUri(3),
    controls: 'Gerak: WASD / Panah / Analog · Dash: Shift / E · Pukul: F / J',
    tips: [
      'Perhatikan dan hafalkan posisi gambar kartu berukuran besar saat terbuka.',
      'Setelah kartu tertutup, datangi lokasi ikon yang diminta pada banner atas.',
      'Temukan pasangan ikon yang tepat secepat mungkin sebelum waktu habis.'
    ]
  },
  4: {
    title: 'STAGE 4 · ARENA LINGKARAN 5 PLATFORM MENYUSUT',
    screenshot: '/static/stage4.png',
    fallbackImg: createStagePreviewDataUri(4),
    controls: 'Gerak: WASD / Panah / Analog · Lompat: Spasi · Dash: Shift / E · Pukul: F / J',
    tips: [
      'Arena berbentuk lingkaran ber-platform (5 ring) dan setiap 5 detik 1 platform/ring terluar jatuh.',
      'Tetap berada di atas platform yang masih tersisa hingga menyusut ke bagian tengah.',
      'Gunakan pukul dan dash untuk menjatuhkan lawan dari platform.'
    ]
  }
};

const stageLoadingOverlay = document.createElement('div');
stageLoadingOverlay.id = 'stage-loading-overlay';
stageLoadingOverlay.style.cssText = `
  position: fixed;
  inset: 0;
  z-index: 60;
  display: none;
  align-items: center;
  justify-content: center;
  padding: 18px;
  background: ${IS_IOS ? 'rgba(11, 19, 43, 0.98)' : 'rgba(11, 19, 43, 0.96)'};
  ${IS_IOS ? '' : 'backdrop-filter: blur(6px);'}
`;
stageLoadingOverlay.innerHTML = `
  <div style="
    width: min(760px, 96vw);
    max-height: 92vh;
    overflow-y: auto;
    background: #1D2D44;
    border: 4px solid #FFCA3A;
    border-radius: 20px;
    padding: 20px 22px;
    color: #F8FAFC;
    box-shadow: 0 18px 45px rgba(0,0,0,0.55);
    font-family: 'Segoe UI', sans-serif;
  ">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:12px;">
      <div>
        <div id="stage-loading-status" style="font-size:12px;font-weight:800;letter-spacing:1px;color:#00F5D4;">MEMUAT STAGE & PRELOAD ASET...</div>
        <h2 id="stage-guide-title" style="margin:4px 0 0;font-size:20px;font-weight:900;color:#FFCA3A;">STAGE</h2>
      </div>
      <div id="stage-loading-countdown" style="
        padding: 8px 14px;
        border-radius: 999px;
        background: #FFCA3A;
        color: #1D2D44;
        font-size: 14px;
        font-weight: 900;
        border: 2px solid #0B132B;
      ">10.0s</div>
    </div>

    <div style="
      width: 100%;
      height: 10px;
      border-radius: 999px;
      background: rgba(255,255,255,0.14);
      overflow: hidden;
      margin-bottom: 16px;
    ">
      <div id="stage-loading-bar" style="
        width: 100%;
        height: 100%;
        background: linear-gradient(90deg, #00F5D4, #FFCA3A);
        transition: width 0.1s linear;
      "></div>
    </div>

    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px;align-items:start;">
      <div>
        <img
          id="stage-guide-screenshot"
          src=""
          alt="Screenshot Stage"
          style="
            width: 100%;
            aspect-ratio: 16 / 9;
            object-fit: cover;
            border-radius: 14px;
            border: 3px solid #FFCA3A;
            background: #0B132B;
            display: block;
          "
        />
        <div style="
          margin-top: 10px;
          padding: 10px 12px;
          border-radius: 12px;
          background: rgba(11, 19, 43, 0.72);
          border: 1px solid rgba(255, 202, 58, 0.35);
          font-size: 12px;
          font-weight: 700;
          color: #00F5D4;
        " id="stage-guide-controls"></div>
      </div>

      <div style="
        background: rgba(11, 19, 43, 0.65);
        border-radius: 14px;
        padding: 14px 16px;
        border: 2px solid rgba(255,255,255,0.12);
      ">
        <div style="font-size:14px;font-weight:900;color:#FFCA3A;margin-bottom:10px;">PANDUAN & CARA BERMAIN</div>
        <ul id="stage-guide-tips" style="margin:0;padding-left:18px;display:grid;gap:8px;font-size:13.5px;line-height:1.45;color:#E2E8F0;"></ul>
      </div>
    </div>
  </div>
`;
document.body.appendChild(stageLoadingOverlay);

const eliminatedBigBanner = document.createElement('div');
eliminatedBigBanner.id = 'eliminated-big-banner';
eliminatedBigBanner.style.cssText = `
  position: fixed;
  inset: 0;
  z-index: 55;
  display: none;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  background: rgba(55, 6, 23, 0.58);
  text-align: center;
  padding: 20px;
`;
eliminatedBigBanner.innerHTML = `
  <div style="
    font-family: 'Segoe UI', Impact, sans-serif;
    font-size: clamp(46px, 11vw, 108px);
    font-weight: 900;
    letter-spacing: 5px;
    color: #FF595E;
    text-shadow:
      0 6px 0 #1D2D44,
      0 0 28px rgba(255, 89, 94, 0.75);
    line-height: 1;
  ">ELIMINATED</div>
  <div id="eliminated-sub-timer" style="
    margin-top: 12px;
    padding: 6px 16px;
    border-radius: 999px;
    background: rgba(29, 45, 68, 0.92);
    border: 2px solid #FFCA3A;
    color: #FFCA3A;
    font: 800 14px/1.2 'Segoe UI', sans-serif;
  ">Beralih memantau pemain lain dalam 3.0s...</div>
`;
document.body.appendChild(eliminatedBigBanner);

function getStageNumberFromState(state) {
  if (!state || !myId) return null;
  if (state.phase === 'LOBBY' || state.phase === 'PODIUM') return null;
  const num = Number(state.modeIndex);
  if ([1, 2, 3, 4].includes(num)) return num;
  return null;
}

function preloadStageAssets(stageNum) {
  if (spriteSheetImg && !spriteSheetImg.complete) {
    spriteSheetImg.src = SPRITE_SHEET_URL;
  }
  preloadBgmTrack(`stage${stageNum}`);
  preloadBgmTrack('menu');

  const guide = STAGE_GUIDES[stageNum] || STAGE_GUIDES[1];
  const preImg = new Image();
  preImg.src = guide.screenshot;

  if (spriteBank.loaded && !isPrivilegedView()) {
    getColoredSpriteFrame('walk', 0, 0);
  }
}

function triggerStageLoadingIfNeeded(state) {
  const stageNum = getStageNumberFromState(state);
  if (!stageNum) return;

  const roundNum = state.roundNumber || stageNum;
  const sessionKey = state.loadingSessionKey || `${state.roomCode || 'ROOM'}_r${roundNum}_stage${stageNum}`;
  if (stageLoadingState.shownSessions.has(sessionKey)) return;

  preloadStageAssets(stageNum);

  if (
    state.phase !== 'STAGE_LOADING' ||
    (isAppInBackground() && state.phase === 'PLAYING') ||
    (state.phase === 'PLAYING' && typeof state.timer === 'number' && state.timer < 55)
  ) {
    stageLoadingState.shownSessions.add(sessionKey);
    stageLoadingState.active = false;
    stageLoadingOverlay.style.display = 'none';
    sendWs({ type: 'loading_done', sessionKey });
    return;
  }

  stageLoadingState.shownSessions.add(sessionKey);
  stageLoadingState.active = true;
  stageLoadingState.stageKey = stageNum;
  stageLoadingState.sessionKey = sessionKey;
  stageLoadingState.endAt = performance.now() + STAGE_LOADING_DURATION_SEC * 1000;
  stageLoadingState.remaining = STAGE_LOADING_DURATION_SEC;
  stageLoadingState.doneSent = false;
  stageLoadingState.preloadedDone = false;

  eliminatedBannerState.active = false;
  eliminatedBannerState.remaining = 0;
  eliminatedBannerState.wasEliminated = false;
  eliminatedBannerState.lastPos = null;
  eliminatedBigBanner.style.display = 'none';

  if (typeof clearAllInputs === 'function') {
    clearAllInputs();
    if (typeof sendInput === 'function') sendInput();
  }

  const guide = STAGE_GUIDES[stageNum] || STAGE_GUIDES[1];
  document.getElementById('stage-guide-title').textContent = guide.title;
  document.getElementById('stage-guide-controls').textContent = guide.controls;
  document.getElementById('stage-loading-status').textContent = 'MEMUAT STAGE & PRELOAD ASET...';

  const tipsEl = document.getElementById('stage-guide-tips');
  tipsEl.innerHTML = guide.tips.map(t => `<li>${t}</li>`).join('');

  const imgEl = document.getElementById('stage-guide-screenshot');
  imgEl.onerror = () => {
    imgEl.onerror = null;
    imgEl.src = guide.fallbackImg;
  };
  imgEl.src = guide.screenshot;

  stageLoadingOverlay.style.display = 'flex';
  syncBgmWithGameState();
}

function updateStageLoadingAndEliminated(dt, meEnt) {
  if (stageLoadingState.active) {
    if (!stageLoadingState.preloadedDone && spriteBank.loaded) {
      stageLoadingState.preloadedDone = true;
      preloadStageAssets(stageLoadingState.stageKey || 1);
      const stEl = document.getElementById('stage-loading-status');
      if (stEl) stEl.textContent = 'ASET SIAP · MENUNGGU WAKTU LOADING SELESAI';
    }

    if (serverState && serverState.phase !== 'STAGE_LOADING') {
      stageLoadingState.active = false;
      stageLoadingOverlay.style.display = 'none';
      if (!stageLoadingState.doneSent) {
        stageLoadingState.doneSent = true;
        sendWs({ type: 'loading_done', sessionKey: stageLoadingState.sessionKey });
      }
      syncBgmWithGameState();
    } else if (serverState && serverState.phase === 'PLAYING' && isAppInBackground()) {
      stageLoadingState.active = false;
      stageLoadingOverlay.style.display = 'none';
      if (!stageLoadingState.doneSent) {
        stageLoadingState.doneSent = true;
        sendWs({ type: 'loading_done', sessionKey: stageLoadingState.sessionKey });
      }
    } else {
      const rem = Math.max(0, (stageLoadingState.endAt - performance.now()) / 1000);
      stageLoadingState.remaining = rem;
      const pct = Math.max(0, Math.min(100, (rem / STAGE_LOADING_DURATION_SEC) * 100));

      document.getElementById('stage-loading-countdown').textContent = `${rem.toFixed(1)}s`;
      document.getElementById('stage-loading-bar').style.width = `${pct}%`;
      if (centerBanner) centerBanner.classList.add('hidden');
      eliminatedBigBanner.style.display = 'none';
      setBgmTrack('menu');

      if (rem <= 0 && !stageLoadingState.doneSent) {
        stageLoadingState.doneSent = true;
        sendWs({ type: 'loading_done', sessionKey: stageLoadingState.sessionKey });
      }

      if (serverState && ['PLAYING', 'COUNTDOWN', 'PODIUM'].includes(serverState.phase) && rem <= 0) {
        stageLoadingState.active = false;
        stageLoadingOverlay.style.display = 'none';
        syncBgmWithGameState();
      }
    }
  } else {
    stageLoadingOverlay.style.display = 'none';
  }

  if (meEnt && !meEnt.eliminated) {
    eliminatedBannerState.lastPos = {
      x: meEnt.rx ?? meEnt.x,
      y: meEnt.ry ?? meEnt.y
    };
  }

  const isAdminObserver = Boolean(isPrivilegedView() || (meEnt && (meEnt.isObserver || meEnt.isAdmin)));
  const isNowEliminated = Boolean(
    !isAdminObserver &&
    !stageLoadingState.active &&
    serverState &&
    serverState.phase === 'PLAYING' &&
    ((meEnt && meEnt.eliminated) || serverState.myEliminated || serverState.justEliminated)
  );

  if (isNowEliminated && !eliminatedBannerState.wasEliminated) {
    eliminatedBannerState.active = true;
    eliminatedBannerState.remaining = ELIMINATED_BANNER_DURATION_SEC;
    clearAllInputs();
    sendInput();
  }
  eliminatedBannerState.wasEliminated = isNowEliminated;

  if (!isNowEliminated) {
    eliminatedBannerState.active = false;
    eliminatedBannerState.remaining = 0;
    eliminatedBigBanner.style.display = 'none';
    return false;
  }

  if (eliminatedBannerState.active) {
    eliminatedBannerState.remaining = Math.max(0, eliminatedBannerState.remaining - dt);
    eliminatedBigBanner.style.display = 'flex';
    document.getElementById('eliminated-sub-timer').textContent =
      `Beralih memantau pemain lain dalam ${eliminatedBannerState.remaining.toFixed(1)}s...`;

    if (eliminatedBannerState.remaining <= 0) {
      eliminatedBannerState.active = false;
      eliminatedBigBanner.style.display = 'none';
      return false;
    }
    return true;
  }

  eliminatedBigBanner.style.display = 'none';
  return false;
}

// ============================================================================
// KONFIGURASI & SLICER SPRITE SHEET + SINKRONISASI WARNA DARI SERVER
// ============================================================================
const SPRITE_SHEET_URL = '/static/lantern_sheet.png';

const PLAYER_COLOR_PALETTES = [
  { name: 'Original',  hex: '#FFCA3A', atop: null,                        multiply: null,                        badge: '#FFCA3A' },
  { name: 'Merah',     hex: '#FF595E', atop: 'rgba(255, 59, 68, 0.45)',   multiply: 'rgba(255, 95, 109, 0.45)',  badge: '#FF595E' },
  { name: 'Cyan',      hex: '#00BBF9', atop: 'rgba(0, 229, 255, 0.42)',   multiply: 'rgba(0, 200, 255, 0.42)',   badge: '#00BBF9' },
  { name: 'Hijau',     hex: '#8AC926', atop: 'rgba(76, 217, 100, 0.44)',  multiply: 'rgba(110, 231, 106, 0.42)', badge: '#8AC926' },
  { name: 'Ungu',      hex: '#6A4C93', atop: 'rgba(175, 82, 222, 0.46)',  multiply: 'rgba(191, 90, 242, 0.44)',  badge: '#6A4C93' },
  { name: 'Oranye',    hex: '#FF924C', atop: 'rgba(255, 149, 0, 0.45)',   multiply: 'rgba(255, 159, 10, 0.44)',  badge: '#FF924C' },
  { name: 'Pink',      hex: '#F15BB5', atop: 'rgba(255, 45, 149, 0.44)',  multiply: 'rgba(255, 105, 180, 0.42)', badge: '#F15BB5' },
  { name: 'Biru Tua',  hex: '#1982C4', atop: 'rgba(30, 110, 255, 0.46)',  multiply: 'rgba(50, 130, 255, 0.44)',  badge: '#1982C4' },
  { name: 'Mint',      hex: '#00F5D4', atop: 'rgba(29, 233, 182, 0.42)',  multiply: 'rgba(64, 224, 208, 0.40)',  badge: '#00F5D4' }
];

const SERVER_HEX_TO_SLOT = {
  '#FF595E': 1,
  '#1982C4': 7,
  '#6A4C93': 4,
  '#FF924C': 5,
  '#00BBF9': 2,
  '#F15BB5': 6,
  '#8AC926': 3,
  '#FFCA3A': 0,
  '#00F5D4': 8
};

const DEFAULT_CARD_BOUNDS = {
  minX: 202.0,
  maxX: 1298.0,
  minY: 238.0,
  maxY: 657.0
};

const spriteBank = {
  loaded: false,
  walk: [],
  run: [],
  punch: [],
  tintedCache: new Map()
};

function extractRowFrames(srcCanvas, yStart, yEnd) {
  const sCtx = srcCanvas.getContext('2d');
  const w = srcCanvas.width;
  const h = yEnd - yStart;
  if (h <= 4 || w <= 4) return [];

  const imgData = sCtx.getImageData(0, yStart, w, h);
  const data = imgData.data;

  const colHasContent = new Array(w).fill(false);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      const idx = (y * w + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const a = data[idx + 3];
      const isBg = a < 25 || (r > 242 && g > 242 && b > 242);
      if (!isBg) {
        colHasContent[x] = true;
        break;
      }
    }
  }

  const rawSegments = [];
  let inSeg = false;
  let segStart = 0;
  let gapCount = 0;

  for (let x = 0; x < w; x++) {
    if (colHasContent[x]) {
      if (!inSeg) {
        inSeg = true;
        segStart = x;
      }
      gapCount = 0;
    } else if (inSeg) {
      gapCount++;
      if (gapCount > 6) {
        const segEnd = x - gapCount + 1;
        if (segEnd - segStart >= 14) {
          rawSegments.push({ x1: segStart, x2: segEnd });
        }
        inSeg = false;
        gapCount = 0;
      }
    }
  }
  if (inSeg && w - segStart >= 14) {
    rawSegments.push({ x1: segStart, x2: w });
  }

  let segments = rawSegments;
  if (segments.length > 4 && segments[0].x2 < w * 0.22) {
    segments = segments.slice(1);
  }

  const frames = [];
  for (const seg of segments) {
    let top = h;
    let bottom = 0;
    for (let y = 0; y < h; y++) {
      for (let x = seg.x1; x < seg.x2; x++) {
        const idx = (y * w + x) * 4;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        const a = data[idx + 3];
        const isBg = a < 25 || (r > 242 && g > 242 && b > 242);
        if (!isBg) {
          if (y < top) top = y;
          if (y > bottom) bottom = y;
        }
      }
    }
    if (bottom <= top) continue;

    const pad = 4;
    const fx = Math.max(0, seg.x1 - pad);
    const fy = Math.max(0, yStart + top - pad);
    const fw = Math.min(w - fx, (seg.x2 - seg.x1) + pad * 2);
    const fh = Math.min(srcCanvas.height - fy, (bottom - top) + pad * 2);

    const frameCanvas = document.createElement('canvas');
    frameCanvas.width = fw;
    frameCanvas.height = fh;
    const fCtx = frameCanvas.getContext('2d');
    fCtx.drawImage(srcCanvas, fx, fy, fw, fh, 0, 0, fw, fh);

    const fImg = fCtx.getImageData(0, 0, fw, fh);
    const fData = fImg.data;
    for (let i = 0; i < fData.length; i += 4) {
      if (fData[i] > 242 && fData[i + 1] > 242 && fData[i + 2] > 242) {
        fData[i + 3] = 0;
      }
    }
    fCtx.putImageData(fImg, 0, 0);
    frames.push(frameCanvas);
    if (frames.length >= 4) break;
  }

  return frames;
}

function sliceSpriteSheet(img) {
  const temp = document.createElement('canvas');
  temp.width = img.naturalWidth || img.width;
  temp.height = img.naturalHeight || img.height;
  const tCtx = temp.getContext('2d');
  tCtx.drawImage(img, 0, 0);

  const H = temp.height;
  const rowH = Math.floor(H / 3);

  spriteBank.walk = extractRowFrames(temp, 0, rowH);
  spriteBank.run = extractRowFrames(temp, rowH, rowH * 2);
  spriteBank.punch = extractRowFrames(temp, rowH * 2, H);
  spriteBank.tintedCache.clear();
  spriteBank.loaded =
    spriteBank.walk.length > 0 &&
    spriteBank.run.length > 0 &&
    spriteBank.punch.length > 0;

  if (IS_IOS && spriteBank.loaded) {
    for (let s = 1; s < PLAYER_COLOR_PALETTES.length; s++) {
      for (let f = 0; f < spriteBank.walk.length; f++) getColoredSpriteFrame('walk', f, s);
      for (let f = 0; f < spriteBank.run.length; f++) getColoredSpriteFrame('run', f, s);
      for (let f = 0; f < spriteBank.punch.length; f++) getColoredSpriteFrame('punch', f, s);
    }
  }

  renderPodium(serverState);
}

const spriteSheetImg = new Image();
spriteSheetImg.crossOrigin = 'anonymous';
spriteSheetImg.onload = () => sliceSpriteSheet(spriteSheetImg);
spriteSheetImg.src = SPRITE_SHEET_URL;

function hexToRgb(hex) {
  if (!hex || typeof hex !== 'string') return null;
  const clean = hex.trim().replace('#', '');
  if (clean.length !== 6) return null;
  const n = parseInt(clean, 16);
  if (Number.isNaN(n)) return null;
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function getColorSlotForEntity(ent) {
  const rawColor = ent && typeof ent.color === 'string' ? ent.color.trim().toUpperCase() : '';
  if (rawColor && Object.prototype.hasOwnProperty.call(SERVER_HEX_TO_SLOT, rawColor)) {
    return SERVER_HEX_TO_SLOT[rawColor];
  }
  const seedStr = String((ent && (ent.id || ent.name)) || '0');
  let hash = 0;
  for (let i = 0; i < seedStr.length; i++) {
    hash = ((hash << 5) - hash + seedStr.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % PLAYER_COLOR_PALETTES.length;
}

function getPaletteForSlot(slotIdx) {
  const idx = ((Number(slotIdx) || 0) % PLAYER_COLOR_PALETTES.length + PLAYER_COLOR_PALETTES.length) % PLAYER_COLOR_PALETTES.length;
  return PLAYER_COLOR_PALETTES[idx];
}

function getColoredSpriteFrame(animType, frameIdx, slotIdx = 0, customHex = null) {
  const list = spriteBank[animType] && spriteBank[animType].length > 0
    ? spriteBank[animType]
    : (spriteBank.walk.length > 0 ? spriteBank.walk : null);
  if (!list) return null;

  const safeIdx = ((frameIdx % list.length) + list.length) % list.length;
  const baseFrame = list[safeIdx];

  const normHex = (typeof customHex === 'string' && /^#[0-9A-Fa-f]{6}$/.test(customHex.trim()))
    ? customHex.trim().toUpperCase()
    : null;
  const palette = getPaletteForSlot(slotIdx);

  let atopStyle = palette ? palette.atop : null;
  let multiplyStyle = palette ? palette.multiply : null;
  let cacheTag = `slot${slotIdx}`;

  if (normHex && !Object.prototype.hasOwnProperty.call(SERVER_HEX_TO_SLOT, normHex)) {
    const rgb = hexToRgb(normHex);
    if (rgb) {
      atopStyle = `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.44)`;
      multiplyStyle = `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.42)`;
      cacheTag = `hex_${normHex}`;
    }
  }

  if (!atopStyle) return baseFrame;

  const cacheKey = `${animType}_${safeIdx}_${cacheTag}`;
  if (spriteBank.tintedCache.has(cacheKey)) {
    return spriteBank.tintedCache.get(cacheKey);
  }

  const out = document.createElement('canvas');
  out.width = baseFrame.width;
  out.height = baseFrame.height;
  const oCtx = out.getContext('2d');

  oCtx.drawImage(baseFrame, 0, 0);

  oCtx.globalCompositeOperation = 'source-atop';
  oCtx.fillStyle = atopStyle;
  oCtx.fillRect(0, 0, out.width, out.height);

  if (multiplyStyle) {
    oCtx.globalCompositeOperation = 'multiply';
    oCtx.fillStyle = multiplyStyle;
    oCtx.fillRect(0, 0, out.width, out.height);
  }

  oCtx.globalCompositeOperation = 'destination-in';
  oCtx.drawImage(baseFrame, 0, 0);
  oCtx.globalCompositeOperation = 'source-over';

  spriteBank.tintedCache.set(cacheKey, out);
  return out;
}

setBgmTrack('menu');

function getVisibleWorldRect() {
  if (isPrivilegedView() && fullMapView) {
    return {
      minX: -world.width,
      maxX: world.width * 2,
      minY: -world.height,
      maxY: world.height * 2
    };
  }
  const z = camera.zoom || 1;
  const left = camera.x - CULL_MARGIN;
  const right = camera.x + canvas.width / z + CULL_MARGIN;
  const top = camera.y - CULL_MARGIN;
  const bottom = camera.y + canvas.height / z + CULL_MARGIN;
  return { minX: left, maxX: right, minY: top, maxY: bottom };
}

function isRectVisible(x, y, halfW, halfH = halfW) {
  const vr = getVisibleWorldRect();
  return (x + halfW) >= vr.minX && (x - halfW) <= vr.maxX &&
         (y + halfH) >= vr.minY && (y - halfH) <= vr.maxY;
}

function canShowOnlinePanel(state = serverState) {
  if (!myId) return false;
  if (state && typeof state.showOnlineRoster === 'boolean') {
    return state.showOnlineRoster;
  }
  return isPrivilegedView();
}

function syncOnlinePanelVisibility(state = serverState) {
  if (!onlinePanel) return;
  if (!canShowOnlinePanel(state)) {
    onlinePanel.classList.add('hidden');
    return;
  }
  if (canvas.width < 820 && state && state.modeIndex === 3 && state.phase === 'PLAYING') {
    onlinePanel.classList.add('hidden');
  } else {
    onlinePanel.classList.remove('hidden');
  }
}

function eliminateAndLeaveToMainMenu() {
  const wasPlayingMatch = Boolean(
    myId &&
    !isPrivilegedView() &&
    serverState &&
    serverState.phase !== 'LOBBY' &&
    serverState.phase !== 'PODIUM'
  );

  if (typeof clearAllInputs === 'function') {
    clearAllInputs();
  }
  if (typeof analogState !== 'undefined') {
    analogState.active = false;
    analogState.touchId = null;
    if (typeof syncAnalogAnchor === 'function') syncAnalogAnchor();
  }

  if (myId && renderEntities[myId]) {
    renderEntities[myId].eliminated = true;
    renderEntities[myId].vx = 0;
    renderEntities[myId].vy = 0;
  }
  if (serverState) {
    serverState.myEliminated = true;
    serverState.justEliminated = wasPlayingMatch;
  }

  if (wasPlayingMatch) {
    sendWs({
      type: 'input',
      up: false,
      down: false,
      left: false,
      right: false,
      jump: false,
      dash: false,
      punch: false,
      eliminated: true,
      selfEliminate: true
    });
    sendWs({ type: 'leave_game', autoEliminate: true });
  } else {
    sendWs({ type: 'leave_game', autoEliminate: false });
  }

  returnToMainMenu();
}

const backToMenuBtn = document.createElement('button');
backToMenuBtn.id = 'back-to-menu-btn';
backToMenuBtn.type = 'button';
backToMenuBtn.textContent = 'KEMBALI KE MENU UTAMA';
backToMenuBtn.style.cssText = `
  margin-top: 14px;
  width: 100%;
  padding: 12px 22px;
  border-radius: 12px;
  border: 3px solid #1D2D44;
  background: #FFCA3A;
  color: #1D2D44;
  font: 900 13px/1 'Segoe UI', sans-serif;
  cursor: pointer;
  box-shadow: 0 4px 0 #1D2D44;
`;
backToMenuBtn.addEventListener('click', () => {
  eliminateAndLeaveToMainMenu();
});

const leaveGameFloatingBtn = document.createElement('button');
leaveGameFloatingBtn.id = 'leave-game-menu-btn';
leaveGameFloatingBtn.type = 'button';
leaveGameFloatingBtn.textContent = 'LEAVE · MENU';
leaveGameFloatingBtn.title = 'Eliminated otomatis & kembali ke Menu Utama';
leaveGameFloatingBtn.style.cssText = `
  position: fixed;
  top: 12px;
  right: 12px;
  z-index: 65;
  display: none;
  padding: 8px 13px;
  border-radius: 10px;
  border: 2.5px solid #1D2D44;
  background: #FF595E;
  color: #FFFFFF;
  font: 900 11.5px/1 'Segoe UI', sans-serif;
  letter-spacing: 0.3px;
  cursor: pointer;
  box-shadow: 0 3px 0 #1D2D44, 0 6px 14px rgba(0, 0, 0, 0.35);
  touch-action: manipulation;
`;
leaveGameFloatingBtn.addEventListener('click', (e) => {
  e.preventDefault();
  e.stopPropagation();
  eliminateAndLeaveToMainMenu();
});
document.body.appendChild(leaveGameFloatingBtn);

function syncLeaveGameButton() {
  const inSession = Boolean(myId || serverState);
  const onPodium = Boolean(serverState && serverState.phase === 'PODIUM');
  if (inSession && !onPodium) {
    const isActiveMatch = Boolean(serverState && serverState.phase !== 'LOBBY' && !isPrivilegedView());
    leaveGameFloatingBtn.textContent = isActiveMatch ? 'LEAVE GAME · MENU' : 'MENU UTAMA';
    leaveGameFloatingBtn.style.display = 'inline-flex';
    leaveGameFloatingBtn.style.alignItems = 'center';
    leaveGameFloatingBtn.style.justifyContent = 'center';
  } else {
    leaveGameFloatingBtn.style.display = 'none';
  }
}

function returnToMainMenu() {
  clearActiveSession();
  sendWs({ type: 'leave_to_menu' });
  myId = null;
  isAdminMode = false;
  isObserverMode = false;
  isHostMode = false;
  desiredJoinAsAdmin = false;
  pendingJoinPayload = null;
  serverState = null;
  renderEntities = {};
  renderBalls = [];
  particles = [];
  fullMapView = false;
  lastOnlineRosterSig = '';
  lastLobbySig = '';
  stageLoadingState.active = false;
  stageLoadingState.shownSessions.clear();
  stageLoadingOverlay.style.display = 'none';
  eliminatedBannerState.active = false;
  eliminatedBannerState.wasEliminated = false;
  eliminatedBannerState.lastPos = null;
  eliminatedBigBanner.style.display = 'none';
  if (podiumOverlay) podiumOverlay.classList.add('hidden');
  if (lobbyOverlay) lobbyOverlay.classList.add('hidden');
  if (sequenceHud) sequenceHud.classList.add('hidden');
  if (spectatorBar) spectatorBar.classList.add('hidden');
  if (hud) hud.classList.add('hidden');
  if (onlinePanel) onlinePanel.classList.add('hidden');
  if (dashBarWrap) {
    dashBarWrap.classList.add('hidden');
    dashBarWrap.style.display = 'none';
  }
  syncMobileControlsVisibility();
  syncLeaveGameButton();
  playerMarkerBadge.style.display = 'none';
  restyleMainMenuClean();
  if (joinScreen) joinScreen.classList.remove('hidden');
  setBgmTrack('menu');
  sendWs({ type: 'list_rooms' });
}

const playerMarkerBadge = document.createElement('div');
playerMarkerBadge.id = 'player-marker-badge';
playerMarkerBadge.style.cssText = `
  position: fixed;
  top: 64px;
  left: 14px;
  z-index: 35;
  display: none;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-radius: 999px;
  background: rgba(29, 45, 68, 0.92);
  border: 2px solid #FFCA3A;
  color: #FFCA3A;
  font: 800 12px/1.2 'Segoe UI', sans-serif;
  box-shadow: 0 4px 12px rgba(0,0,0,0.25);
  pointer-events: none;
`;
playerMarkerBadge.innerHTML = `<span id="player-marker-dot" style="width:12px;height:12px;border-radius:50%;background:#FFCA3A;border:2px solid #00F5D4;display:inline-block;"></span><span id="player-marker-text">KAMU</span>`;
document.body.appendChild(playerMarkerBadge);

let lastMarkerText = '';
let lastMarkerVisible = false;

function updatePlayerMarkerBadge(meEnt) {
  const txtEl = document.getElementById('player-marker-text');
  const dotEl = document.getElementById('player-marker-dot');
  if (!txtEl) return;
  if (!myId || (serverState && serverState.phase === 'PODIUM')) {
    if (lastMarkerVisible) {
      playerMarkerBadge.style.display = 'none';
      lastMarkerVisible = false;
    }
    return;
  }

  if (dotEl && meEnt && meEnt.color) {
    dotEl.style.background = meEnt.color;
  }

  let nextText = '';
  if (isPrivilegedView()) {
    nextText = `ADMIN: ${myNameFallback} (PENGAWAS · M = FULL MAP)`;
  } else {
    const hostPrefix = isHostMode ? 'HOST · ' : '';
    const isSelfElim = Boolean((meEnt && meEnt.eliminated) || (serverState && serverState.myEliminated));
    if (meEnt) {
      const elimTag = isSelfElim ? ' · TERELIMINASI' : '';
      const finTag = isRound1Finished(meEnt) ? ' · FINISH (MENGHILANG)' : '';
      const holdingBall = renderBalls.some(b => !b.scored && b.holderId === meEnt.id);
      const holdTag = serverState && serverState.modeIndex === 2 && holdingBall ? ' · PEGANG BOLA (LEMPAR)' : '';
      nextText = `${hostPrefix}KAMU: ${meEnt.name} (${meEnt.score}p)${elimTag}${finTag}${holdTag}`;
    } else {
      nextText = isSelfElim ? `${hostPrefix}KAMU: ${myNameFallback} · TERELIMINASI` : `${hostPrefix}KAMU: ${myNameFallback}`;
    }
  }

  if (!lastMarkerVisible) {
    playerMarkerBadge.style.display = 'flex';
    lastMarkerVisible = true;
  }
  if (nextText !== lastMarkerText) {
    lastMarkerText = nextText;
    txtEl.textContent = nextText;
  }
}

function getRound3CardBounds(state) {
  if (state && state.cardBounds) {
    return state.cardBounds;
  }
  if (state && state.panels && state.panels.length > 0) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const pn of state.panels) {
      minX = Math.min(minX, pn.x);
      maxX = Math.max(maxX, pn.x + pn.w);
      minY = Math.min(minY, pn.y);
      maxY = Math.max(maxY, pn.y + pn.h);
    }
    if (isFinite(minX) && isFinite(maxX) && isFinite(minY) && isFinite(maxY)) {
      return { minX, maxX, minY, maxY };
    }
  }
  return DEFAULT_CARD_BOUNDS;
}

function clampEntityToRound3Bounds(ent, state) {
  if (!ent || !state || state.modeIndex !== 3) return;
  const b = getRound3CardBounds(state);
  const rad = ent.radius || 20;
  ent.x = Math.max(b.minX + rad, Math.min(b.maxX - rad, ent.x));
  ent.y = Math.max(b.minY + rad, Math.min(b.maxY - rad, ent.y));
  ent.rx = Math.max(b.minX + rad, Math.min(b.maxX - rad, ent.rx));
  ent.ry = Math.max(b.minY + rad, Math.min(b.maxY - rad, ent.ry));
}

function getStage4ActiveRadius(state) {
  const s4 = (state && state.stage4Arena) || {
    cx: 500,
    cy: 500,
    maxRadius: 380,
    totalRings: 5,
    activeRings: 5
  };
  const totalRings = s4.totalRings || 5;
  const activeRings = Math.max(1, Math.min(totalRings, s4.activeRings || totalRings));
  return {
    cx: s4.cx,
    cy: s4.cy,
    radius: (s4.maxRadius / totalRings) * activeRings
  };
}

function clampEntityToStage4ActiveRing(ent, state) {
  if (!ent || !state || state.modeIndex !== 4 || ent.eliminated) return;
  const s4 = getStage4ActiveRadius(state);
  const rad = ent.radius || 20;
  const maxDist = Math.max(10, s4.radius - rad * 0.5);

  const dx = ent.x - s4.cx;
  const dy = ent.y - s4.cy;
  const dist = Math.hypot(dx, dy);
  if (dist > maxDist && dist > 0.001) {
    const scale = maxDist / dist;
    ent.x = s4.cx + dx * scale;
    ent.y = s4.cy + dy * scale;
  }

  const rdx = (ent.rx ?? ent.x) - s4.cx;
  const rdy = (ent.ry ?? ent.y) - s4.cy;
  const rdist = Math.hypot(rdx, rdy);
  if (rdist > maxDist && rdist > 0.001) {
    const rscale = maxDist / rdist;
    ent.rx = s4.cx + rdx * rscale;
    ent.ry = s4.cy + rdy * rscale;
  }
}


function toViewPos(wx, wy) {
  return { vx: wx, vy: wy };
}

function getViewBounds() {
  return { w: world.width || 4200, h: world.height || 760 };
}

function getBaseZoom() {
  const isMobileScreen = ('ontouchstart' in window) || canvas.width <= 960;
  if (!isMobileScreen) {
    return 1.2;
  }
  if (canvas.height >= canvas.width) {
    return Math.max(0.88, Math.min(1.18, canvas.width / 420));
  }
  return Math.max(0.95, Math.min(1.25, canvas.height / 540));
}

function getSpectatorZoom() {
  const isMobileScreen = ('ontouchstart' in window) || canvas.width <= 960;
  if (!isMobileScreen) {
    return 0.78;
  }
  if (canvas.height >= canvas.width) {
    return Math.max(0.54, Math.min(0.72, canvas.width / 640));
  }
  return Math.max(0.62, Math.min(0.82, canvas.height / 820));
}

function getSpectatableEntities() {
  const active = Object.values(renderEntities).filter(
    e => !e.isObserver && !e.isAdmin && (isPrivilegedView() ? true : (!e.eliminated && !isRound1Finished(e) && !isPlayerMe(e)))
  );
  if (active.length > 0) return active;
  return Object.values(renderEntities).filter(e => !e.isObserver && !e.isAdmin);
}

function cycleSpectator(delta) {
  const targets = getSpectatableEntities();
  if (targets.length === 0) return;
  spectatorIndex = (spectatorIndex + delta + targets.length) % targets.length;
}

if (specPrevBtn) specPrevBtn.addEventListener('click', () => cycleSpectator(-1));
if (specNextBtn) specNextBtn.addEventListener('click', () => cycleSpectator(1));

function roundRectPath(targetCtx, x, y, w, h, r) {
  const rad = Math.min(r, Math.abs(w) * 0.5, Math.abs(h) * 0.5);
  targetCtx.beginPath();
  targetCtx.moveTo(x + rad, y);
  targetCtx.lineTo(x + w - rad, y);
  targetCtx.quadraticCurveTo(x + w, y, x + w, y + rad);
  targetCtx.lineTo(x + w, y + h - rad);
  targetCtx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  targetCtx.lineTo(x + rad, y + h);
  targetCtx.quadraticCurveTo(x, y + h, x, y + h - rad);
  targetCtx.lineTo(x, y + rad);
  targetCtx.quadraticCurveTo(x, y, x + rad, y);
  targetCtx.closePath();
}

function drawIconArt(targetCtx, iconName, cx, cy, size) {
  targetCtx.save();
  targetCtx.translate(cx, cy);
  const s = size / 24;
  targetCtx.scale(s, s);
  targetCtx.lineWidth = 2.4;
  targetCtx.strokeStyle = '#1D2D44';

  if (iconName === 'AWAN') {
    targetCtx.fillStyle = '#E0FBFC';
    targetCtx.beginPath();
    targetCtx.arc(-6, 3, 7, 0, Math.PI * 2);
    targetCtx.arc(5, 3, 7, 0, Math.PI * 2);
    targetCtx.arc(0, -3, 8, 0, Math.PI * 2);
    targetCtx.fill();
    targetCtx.stroke();
  } else if (iconName === 'PETIR') {
    targetCtx.fillStyle = '#FFCA3A';
    targetCtx.beginPath();
    targetCtx.moveTo(3, -11);
    targetCtx.lineTo(-7, 1);
    targetCtx.lineTo(0, 1);
    targetCtx.lineTo(-3, 11);
    targetCtx.lineTo(7, -1);
    targetCtx.lineTo(0, -1);
    targetCtx.closePath();
    targetCtx.fill();
    targetCtx.stroke();
  } else if (iconName === 'HUJAN') {
    targetCtx.fillStyle = '#4CC9F0';
    targetCtx.beginPath();
    targetCtx.moveTo(0, -11);
    targetCtx.quadraticCurveTo(9, 2, 0, 10);
    targetCtx.quadraticCurveTo(-9, 2, 0, -11);
    targetCtx.fill();
    targetCtx.stroke();
  } else if (iconName === 'BUNGA') {
    targetCtx.fillStyle = '#FF595E';
    for (let i = 0; i < 6; i++) {
      const a = (Math.PI * 2 * i) / 6;
      targetCtx.beginPath();
      targetCtx.arc(Math.cos(a) * 6.5, Math.sin(a) * 6.5, 4.8, 0, Math.PI * 2);
      targetCtx.fill();
      targetCtx.stroke();
    }
    targetCtx.fillStyle = '#FFCA3A';
    targetCtx.beginPath();
    targetCtx.arc(0, 0, 4.5, 0, Math.PI * 2);
    targetCtx.fill();
    targetCtx.stroke();
  } else if (iconName === 'LEBAH') {
    targetCtx.fillStyle = '#FFCA3A';
    targetCtx.beginPath();
    targetCtx.ellipse(0, 1, 9, 6.5, 0, 0, Math.PI * 2);
    targetCtx.fill();
    targetCtx.stroke();
    targetCtx.fillStyle = '#1D2D44';
    targetCtx.fillRect(-3, -5, 3, 12);
    targetCtx.fillRect(3, -5, 3, 12);
    targetCtx.fillStyle = 'rgba(255,255,255,0.85)';
    targetCtx.beginPath();
    targetCtx.ellipse(-3, -8, 4, 3, -0.3, 0, Math.PI * 2);
    targetCtx.ellipse(3, -8, 4, 3, 0.3, 0, Math.PI * 2);
    targetCtx.fill();
    targetCtx.stroke();
  } else if (iconName === 'DAUN') {
    targetCtx.fillStyle = '#8AC926';
    targetCtx.beginPath();
    targetCtx.ellipse(0, 0, 10, 5.5, -0.6, 0, Math.PI * 2);
    targetCtx.fill();
    targetCtx.stroke();
    targetCtx.beginPath();
    targetCtx.moveTo(-6, 5);
    targetCtx.lineTo(6, -5);
    targetCtx.stroke();
  } else if (iconName === 'MATAHARI') {
    targetCtx.strokeStyle = '#FF924C';
    for (let i = 0; i < 8; i++) {
      const a = (Math.PI * 2 * i) / 8;
      targetCtx.beginPath();
      targetCtx.moveTo(Math.cos(a) * 8.5, Math.sin(a) * 8.5);
      targetCtx.lineTo(Math.cos(a) * 12, Math.sin(a) * 12);
      targetCtx.stroke();
    }
    targetCtx.fillStyle = '#FFCA3A';
    targetCtx.strokeStyle = '#1D2D44';
    targetCtx.beginPath();
    targetCtx.arc(0, 0, 6.8, 0, Math.PI * 2);
    targetCtx.fill();
    targetCtx.stroke();
  } else if (iconName === 'BULAN') {
    targetCtx.fillStyle = '#FFE066';
    targetCtx.beginPath();
    targetCtx.arc(0, 0, 9, 0.35 * Math.PI, 1.65 * Math.PI);
    targetCtx.quadraticCurveTo(2, 0, 0, 8.6);
    targetCtx.closePath();
    targetCtx.fill();
    targetCtx.stroke();
  } else if (iconName === 'BINTANG') {
    targetCtx.fillStyle = '#FFCA3A';
    targetCtx.beginPath();
    for (let i = 0; i < 10; i++) {
      const r = i % 2 === 0 ? 11 : 4.8;
      const a = -Math.PI * 0.5 + (Math.PI * i) / 5;
      const x = Math.cos(a) * r;
      const y = Math.sin(a) * r;
      if (i === 0) targetCtx.moveTo(x, y);
      else targetCtx.lineTo(x, y);
    }
    targetCtx.closePath();
    targetCtx.fill();
    targetCtx.stroke();
  }

  targetCtx.restore();
}

function drawCardClueBanner(state) {
  if (!state || state.modeIndex !== 3 || state.phase !== 'PLAYING' || isStageLoadingActive()) return;

  const isCompact = canvas.width < 820;
  const tw = isCompact
    ? Math.min(360, canvas.width - 24)
    : Math.min(540, Math.max(340, canvas.width - 44));
  const th = isCompact ? 76 : 92;
  const tx = (canvas.width - tw) * 0.5;
  const ty = isCompact ? 104 : 58;

  ctx.save();
  ctx.fillStyle = 'rgba(29, 45, 68, 0.96)';
  roundRectPath(ctx, tx, ty, tw, th, 16);
  ctx.fill();

  ctx.lineWidth = 3.5;
  ctx.strokeStyle = '#FFCA3A';
  ctx.stroke();

  if (state.cardPhase === 'SEARCH_5S' && state.targetIcon) {
    const iconSize = isCompact ? 42 : 56;
    const iconX = tx + (isCompact ? 38 : 50);
    const textX = tx + (isCompact ? 72 : 96);

    drawIconArt(ctx, state.targetIcon, iconX, ty + th * 0.5, iconSize);

    ctx.fillStyle = '#FFCA3A';
    ctx.font = isCompact ? '900 14.5px Segoe UI, sans-serif' : '900 19px Segoe UI, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(`CARI: ${state.targetIcon} (2 LOKASI)`, textX, ty + (isCompact ? 30 : 36));

    ctx.fillStyle = '#00F5D4';
    ctx.font = isCompact ? '800 12px Segoe UI, sans-serif' : '800 14px Segoe UI, sans-serif';
    ctx.fillText(`WAKTU MENCARI · SISA: ${Number(state.cardTimer || 0).toFixed(1)}s`, textX, ty + (isCompact ? 54 : 64));
  } else {
    ctx.fillStyle = '#FFCA3A';
    ctx.font = isCompact ? '900 14px Segoe UI, sans-serif' : '900 17px Segoe UI, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(`HAFALKAN GAMBAR KARTU (${state.cardRound || 1}/${state.maxCardRounds || 5})`, tx + tw * 0.5, ty + (isCompact ? 30 : 35));

    ctx.fillStyle = '#E2E8F0';
    ctx.font = isCompact ? '800 12px Segoe UI, sans-serif' : '800 14px Segoe UI, sans-serif';
    ctx.fillText(`KARTU TERTUTUP DALAM ${Number(state.cardTimer || 0).toFixed(1)}s`, tx + tw * 0.5, ty + (isCompact ? 54 : 62));
  }

  ctx.restore();
}

function drawCardPanels(state) {
  if (!state || !state.panels) return;
  const bounds = getRound3CardBounds(state);

  ctx.save();
  ctx.strokeStyle = 'rgba(255, 202, 58, 0.75)';
  ctx.lineWidth = 4;
  if (!IS_IOS) ctx.setLineDash([12, 8]);
  roundRectPath(
    ctx,
    bounds.minX - 8,
    bounds.minY - 8,
    (bounds.maxX - bounds.minX) + 16,
    (bounds.maxY - bounds.minY) + 16,
    18
  );
  ctx.stroke();
  if (!IS_IOS) ctx.setLineDash([]);
  ctx.restore();

  state.panels.forEach((pn, idx) => {
    if (!isRectVisible(pn.x + pn.w * 0.5, pn.y + pn.h * 0.5, pn.w * 0.6, pn.h * 0.6)) return;

    const isClosed = Boolean(pn.flipped);
    roundRectPath(ctx, pn.x, pn.y, pn.w, pn.h, 14);
    ctx.fillStyle = isClosed ? '#3B28CC' : '#FFFFFF';
    ctx.fill();
    ctx.lineWidth = 4;
    ctx.strokeStyle = isClosed ? '#1D2D44' : (pn.icon === state.targetIcon ? '#8AC926' : '#FFCA3A');
    ctx.stroke();

    if (isClosed) {
      roundRectPath(ctx, pn.x + 8, pn.y + 8, pn.w - 16, pn.h - 16, 10);
      ctx.fillStyle = '#4361EE';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
      ctx.stroke();

      ctx.fillStyle = '#FFCA3A';
      ctx.font = '900 34px Segoe UI, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('?', pn.x + pn.w * 0.5, pn.y + pn.h * 0.54);

      ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
      ctx.font = '800 12px Segoe UI, sans-serif';
      ctx.fillText(`KARTU #${idx + 1}`, pn.x + pn.w * 0.5, pn.y + pn.h - 12);
    } else {
      drawIconArt(ctx, pn.icon, pn.x + pn.w * 0.5, pn.y + pn.h * 0.42, 56);
      ctx.fillStyle = '#1D2D44';
      ctx.font = '900 16px Segoe UI, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(pn.icon, pn.x + pn.w * 0.5, pn.y + pn.h - 13);
    }
  });
}

function drawFancyBasket(bk) {
  if (!isRectVisible(bk.x, bk.y, bk.r + 60, bk.r + 60)) return;
  const pulse = (isPrivilegedView() || IS_IOS) ? 0 : Math.sin(animClock * 5) * 3;
  const r = bk.r;

  ctx.save();
  ctx.translate(bk.x, bk.y);

  ctx.fillStyle = 'rgba(255, 159, 28, 0.18)';
  ctx.beginPath();
  ctx.arc(0, 0, r + pulse, 0, Math.PI * 2);
  ctx.fill();
  ctx.lineWidth = 3;
  if (!IS_IOS) ctx.setLineDash([10, 7]);
  ctx.strokeStyle = '#FF9F1C';
  ctx.stroke();
  if (!IS_IOS) ctx.setLineDash([]);

  ctx.fillStyle = '#FFFFFF';
  roundRectPath(ctx, -46, -r - 22, 92, 34, 6);
  ctx.fill();
  ctx.lineWidth = 3.5;
  ctx.strokeStyle = '#1D2D44';
  ctx.stroke();

  ctx.strokeStyle = '#FF595E';
  ctx.lineWidth = 2.5;
  ctx.strokeRect(-18, -r - 12, 36, 18);

  if (!isPrivilegedView() && !IS_IOS) {
    ctx.strokeStyle = '#F8FAFC';
    ctx.lineWidth = 2.2;
    const netTopY = -r + 6;
    const netBotY = r * 0.55;
    for (let i = -3; i <= 3; i++) {
      const topX = i * 10;
      const botX = i * 6.5;
      ctx.beginPath();
      ctx.moveTo(topX, netTopY);
      ctx.lineTo(botX, netBotY);
      ctx.stroke();
    }
    for (let row = 1; row <= 3; row++) {
      const ry = netTopY + ((netBotY - netTopY) * row) / 3.5;
      const halfW = 30 - row * 3.5;
      ctx.beginPath();
      ctx.moveTo(-halfW, ry);
      ctx.lineTo(halfW, ry);
      ctx.stroke();
    }
  }

  ctx.fillStyle = '#FF595E';
  roundRectPath(ctx, -34, -r - 2, 68, 10, 5);
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#1D2D44';
  ctx.stroke();

  ctx.fillStyle = '#FFCA3A';
  ctx.font = '900 11px Segoe UI, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('LEMPAR BOLA', 0, r * 0.82);

  ctx.restore();
}

let lastLobbySig = '';
let lastOnlineRosterSig = '';

function renderLobby(state) {
  if (!lobbyOverlay) return;
  initLobbyControls();

  if (!myId || state.phase !== 'LOBBY') {
    lobbyOverlay.classList.add('hidden');
    return;
  }

  lobbyOverlay.classList.remove('hidden');

  const roster = state.onlinePlayers || [];
  const humanCount = typeof state.activePlayerCount === 'number'
    ? state.activePlayerCount
    : roster.filter(p => !p.isObserver && !p.isAdmin && !p.isBot).length;

  const serverBotCount = typeof state.botCount === 'number'
    ? Math.max(0, Math.min(MAX_BOTS, state.botCount))
    : Math.max(0, Math.min(MAX_BOTS, desiredLobbyBotCount));

  desiredLobbyBotCount = serverBotCount;

  const maxBotsAllowed = Math.max(0, Math.min(MAX_BOTS, MAX_PARTICIPANTS - humanCount));
  const totalParticipants = humanCount + serverBotCount;
  const minReq = state.minPlayers || 1;
  const enoughParticipants = totalParticipants >= minReq;
  const isHost = Boolean((myId && state.hostId && myId === state.hostId) || isHostMode);
  const canManage = Boolean(isHost || isPrivilegedView());

  const lobbySig = JSON.stringify({
    code: state.roomCode,
    name: state.roomName,
    hostId: state.hostId,
    humanCount,
    serverBotCount,
    canManage,
    isHost,
    desiredJoinAsAdmin,
    enoughParticipants,
    roster: roster.map(p => [p.id, p.name, p.isAdmin, p.isHost, p.color])
  });

  if (lobbySig !== lastLobbySig) {
    lastLobbySig = lobbySig;
    if (lobbyRoomCode) lobbyRoomCode.textContent = state.roomCode;
    if (lobbyRoomName) lobbyRoomName.textContent = state.roomName;

    if (lobbyPlayerCount) {
      lobbyPlayerCount.textContent = `${totalParticipants}/${MAX_PARTICIPANTS} (${humanCount} player + ${serverBotCount} bot)`;
    }

    if (lobbyPlayerList) {
      lobbyPlayerList.innerHTML = roster.length > 0
        ? roster
          .map(p => `
            <li class="lobby-player-row">
              <span style="display:inline-flex;align-items:center;gap:6px;">
                <span style="width:10px;height:10px;border-radius:50%;background:${p.color || '#FFCA3A'};border:1.5px solid #1D2D44;display:inline-block;"></span>
                ${p.name}${p.id === myId ? ' (KAMU)' : ''}
              </span>
              <span class="host-badge">${p.isAdmin ? 'ADMIN' : (p.isHost ? 'HOST' : 'PLAYER')}</span>
            </li>
          `)
          .join('')
        : `<li class="lobby-player-row"><span>${humanCount} player + ${serverBotCount} bot siap</span><span class="host-badge">LOBBY</span></li>`;
    }

    const adminWrapEl = document.getElementById('lobby-join-as-admin-wrap');
    if (adminWrapEl) {
      adminWrapEl.style.display = canManage ? 'flex' : 'none';
    }
    if (lobbyJoinAsAdminCheckbox) {
      lobbyJoinAsAdminCheckbox.checked = desiredJoinAsAdmin;
      lobbyJoinAsAdminCheckbox.disabled = !canManage;
    }

    if (lobbyBotCountInput) {
      lobbyBotCountInput.max = String(maxBotsAllowed);
      lobbyBotCountInput.disabled = !canManage;
      if (document.activeElement !== lobbyBotCountInput) {
        lobbyBotCountInput.value = String(Math.min(serverBotCount, maxBotsAllowed));
      }
    }
    if (lobbyApplyBotBtn) {
      lobbyApplyBotBtn.disabled = !canManage;
      lobbyApplyBotBtn.style.opacity = canManage ? '1' : '0.5';
    }
    const botHintEl = document.getElementById('lobby-bot-hint');
    if (botHintEl) {
      botHintEl.textContent = canManage
        ? `Default 0 · Maks ${maxBotsAllowed} bot`
        : `Diatur Host: ${serverBotCount} bot aktif`;
    }

    if (startGameBtn && lobbyModeSelect && lobbyStatusText) {
      if (canManage) {
        startGameBtn.classList.remove('hidden');
        lobbyModeSelect.disabled = false;
        if (enoughParticipants) {
          startGameBtn.disabled = false;
          lobbyStatusText.textContent = `Siap dimulai (${humanCount} player + ${serverBotCount} bot). Tekan START!`;
        } else {
          startGameBtn.disabled = true;
          lobbyStatusText.textContent = `Tambah minimal ${minReq} peserta (player atau bot) untuk mulai.`;
        }
      } else {
        startGameBtn.classList.add('hidden');
        lobbyModeSelect.disabled = true;
        lobbyStatusText.textContent = `Menunggu Host menekan START (${serverBotCount} bot aktif)...`;
      }
    }
  }
}

if (startGameBtn) {
  startGameBtn.addEventListener('click', () => {
    if (startGameBtn.disabled) return;
    const val = lobbyModeSelect ? Number(lobbyModeSelect.value) : 0;
    const botVal = lobbyBotCountInput
      ? Math.max(0, Math.min(MAX_BOTS, parseInt(lobbyBotCountInput.value, 10) || 0))
      : desiredLobbyBotCount;
    desiredLobbyBotCount = botVal;
    sendWs({
      type: 'start_game',
      modeIndex: val > 0 ? val : null,
      botCount: botVal,
      joinAsAdmin: desiredJoinAsAdmin,
      isAdmin: desiredJoinAsAdmin,
      isObserver: desiredJoinAsAdmin
    });
  });
}

function renderSequenceHud(state) {
  if (sequenceHud) sequenceHud.classList.add('hidden');
}

function getWinnerAvatarHtml(winnerItem) {
  if (!winnerItem) {
    return `<div style="width:96px;height:96px;border-radius:50%;background:#FFCA3A;border:4px solid #1D2D44;display:flex;align-items:center;justify-content:center;font-size:36px;font-weight:900;color:#1D2D44;">1</div>`;
  }
  const slotIdx = getColorSlotForEntity(winnerItem);
  const frame = getColoredSpriteFrame('walk', 0, slotIdx, winnerItem.color);
  if (frame) {
    return `<img src="${frame.toDataURL()}" alt="${winnerItem.name}" style="width:112px;height:112px;object-fit:contain;filter:drop-shadow(0 6px 0 rgba(29,45,68,0.35));" />`;
  }
  const badgeColor = winnerItem.color || getPaletteForSlot(slotIdx).badge;
  return `<div style="width:104px;height:104px;border-radius:50%;background:${badgeColor};border:4px solid #1D2D44;display:flex;align-items:center;justify-content:center;font-size:34px;font-weight:900;color:#1D2D44;">${(winnerItem.name || 'W')[0].toUpperCase()}</div>`;
}

function renderPodium(state) {
  if (!podiumOverlay || !podiumStage || !standingsList) return;
  if (!state || state.phase !== 'PODIUM') {
    podiumOverlay.classList.add('hidden');
    return;
  }
  podiumOverlay.classList.remove('hidden');

  const isFinalMatchEnd = Boolean(state.stayOnPodium || Number(state.modeIndex) === 4 || Number(state.roundNumber) >= 4);
  const list = [...(state.standings || [])].sort((a, b) => {
    const scoreDiff = (b.score || 0) - (a.score || 0);
    if (scoreDiff !== 0) return scoreDiff;
    const aElim = Boolean(a.eliminated);
    const bElim = Boolean(b.eliminated);
    if (aElim !== bElim) return aElim ? 1 : -1;
    return (a.rank || 999) - (b.rank || 999);
  });

  const winner = list[0] || { name: '-', score: 0, eliminated: false };
  const second = list[1] || null;
  const third = list[2] || null;

  podiumStage.style.height = 'auto';
  podiumStage.style.alignItems = 'center';
  podiumStage.style.flexDirection = 'column';
  podiumStage.style.gap = '10px';

  const runnerUpHtml = (second || third)
    ? `<div style="display:flex;gap:10px;width:100%;justify-content:center;flex-wrap:wrap;">
        ${second ? `<div style="flex:1;min-width:120px;background:#E2E8F0;border:3px solid #1D2D44;border-radius:12px;padding:6px 10px;font-weight:900;color:#1D2D44;font-size:12px;">#2 ${second.name} · ${second.score} POIN</div>` : ''}
        ${third ? `<div style="flex:1;min-width:120px;background:#F4A261;border:3px solid #1D2D44;border-radius:12px;padding:6px 10px;font-weight:900;color:#1D2D44;font-size:12px;">#3 ${third.name} · ${third.score} POIN</div>` : ''}
      </div>`
    : '';

  podiumStage.innerHTML = `
    <div style="width:100%;background:linear-gradient(180deg,#FFF3B0,#FFCA3A);border:3px solid #1D2D44;border-radius:16px;padding:14px 12px;display:flex;flex-direction:column;align-items:center;gap:6px;box-shadow:0 5px 0 #1D2D44;">
      <div style="background:#FF595E;color:#FFFFFF;border:2px solid #1D2D44;border-radius:999px;padding:3px 12px;font-size:11px;font-weight:900;">JUARA UTAMA</div>
      ${getWinnerAvatarHtml(winner)}
      <div style="font-size:18px;font-weight:900;color:#1D2D44;">${winner.name}</div>
      <div style="font-size:14px;font-weight:900;color:#1D2D44;">${winner.score} POIN${!winner.eliminated ? ' · BERTAHAN SAMPAI AKHIR' : ''}</div>
    </div>
    ${runnerUpHtml}
  `;

  const titleEl = podiumOverlay.querySelector('.standings-title');
  if (titleEl) {
    titleEl.textContent = 'URUTAN PEMENANG & POIN (TERTINGGI KE TERENDAH)';
  }

  standingsList.innerHTML = list
    .map((item, idx) => {
      const survived = !item.eliminated;
      const statusText = survived ? 'BERTAHAN SAMPAI AKHIR' : 'TERELIMINASI';
      const badgeBg = survived ? '#8AC926' : '#E2E8F0';
      const badgeColor = survived ? '#FFFFFF' : '#1D2D44';
      return `
        <div class="stand-row" style="gap:8px;">
          <span style="min-width:28px;font-weight:900;">#${idx + 1}</span>
          <span style="flex:1;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${item.name}</span>
          <span style="background:${badgeBg};color:${badgeColor};border:2px solid #1D2D44;border-radius:999px;padding:2px 8px;font-size:10px;font-weight:900;white-space:nowrap;">${statusText}</span>
          <span style="font-weight:900;white-space:nowrap;">${item.score} POIN</span>
        </div>
      `;
    })
    .join('');

  if (isFinalMatchEnd && standingsList.parentElement && !standingsList.parentElement.contains(backToMenuBtn)) {
    standingsList.parentElement.appendChild(backToMenuBtn);
  } else if (!isFinalMatchEnd && standingsList.parentElement && standingsList.parentElement.contains(backToMenuBtn)) {
    backToMenuBtn.remove();
  }
}

let audioCtx = null;
let lastToneTime = 0;
function playTone(type) {
  if (isStageLoadingActive() || isAppInBackground() || isPrivilegedView()) return;
  const nowMs = performance.now();
  if (IS_IOS && nowMs - lastToneTime < 75) return;
  lastToneTime = nowMs;

  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    const now = audioCtx.currentTime;

    if (type === 'jump') {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(280, now);
      osc.frequency.exponentialRampToValueAtTime(620, now + 0.14);
      gain.gain.setValueAtTime(0.14, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.15);
      osc.start(now);
      osc.stop(now + 0.15);
    } else if (type === 'dash' || type === 'punch') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(520, now);
      osc.frequency.exponentialRampToValueAtTime(160, now + 0.16);
      gain.gain.setValueAtTime(0.16, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
      osc.start(now);
      osc.stop(now + 0.16);
    } else if (type === 'hit') {
      osc.type = 'square';
      osc.frequency.setValueAtTime(160, now);
      osc.frequency.exponentialRampToValueAtTime(65, now + 0.16);
      gain.gain.setValueAtTime(0.16, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
      osc.start(now);
      osc.stop(now + 0.16);
    } else if (type === 'splash') {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(360, now);
      osc.frequency.exponentialRampToValueAtTime(110, now + 0.22);
      gain.gain.setValueAtTime(0.18, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.24);
      osc.start(now);
      osc.stop(now + 0.24);
    } else if (type === 'scored') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(523.25, now);
      osc.frequency.exponentialRampToValueAtTime(659.25, now + 0.1);
      osc.frequency.exponentialRampToValueAtTime(783.99, now + 0.2);
      osc.frequency.exponentialRampToValueAtTime(1046.5, now + 0.32);
      gain.gain.setValueAtTime(0.2, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.42);
      osc.start(now);
      osc.stop(now + 0.42);
    } else if (type === 'finish') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(440, now);
      osc.frequency.exponentialRampToValueAtTime(554, now + 0.1);
      osc.frequency.exponentialRampToValueAtTime(659, now + 0.2);
      gain.gain.setValueAtTime(0.18, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.4);
      osc.start(now);
      osc.stop(now + 0.4);
    }
  } catch (_) {}
}

const input = { up: false, down: false, left: false, right: false, jump: false, dash: false, punch: false };

function clearDirectionalInputs() {
  input.up = false;
  input.down = false;
  input.left = false;
  input.right = false;
}

function clearAllInputs() {
  clearDirectionalInputs();
  input.jump = false;
  input.dash = false;
  input.punch = false;
}

function sendWs(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(obj));
    } catch (_) {}
  }
}

let lastInputPacket = '';
function sendInput() {
  if (!myId || isPrivilegedView()) return;
  const meEnt = Object.values(renderEntities).find(e => isPlayerMe(e));
  if (isRound1Finished(meEnt) || isStageLoadingActive() || (serverState && serverState.phase === 'PODIUM')) {
    clearAllInputs();
  }
  const pkt = JSON.stringify({ type: 'input', ...input });
  if (pkt === lastInputPacket) return;
  lastInputPacket = pkt;
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(pkt);
    } catch (_) {}
  }
}

function applyDirectionalKey(dir, pressed) {
  if (isPrivilegedView()) return;
  const meEnt = Object.values(renderEntities).find(e => isPlayerMe(e));
  if (isRound1Finished(meEnt) || isStageLoadingActive() || (serverState && serverState.phase === 'PODIUM')) {
    clearDirectionalInputs();
    return;
  }
  input[dir] = pressed;
}

function buildJoinPayload(actionType, extra = {}) {
  const codeVal = extra.roomCode !== undefined
    ? String(extra.roomCode).trim().toUpperCase()
    : ((roomCodeInput && roomCodeInput.value.trim()) || '').toUpperCase();

  const rawName = (playerNameInput && playerNameInput.value.trim()) || 'Player';
  const { name: nameVal, adjusted } = resolveUniqueOnlineName(rawName, codeVal);
  if (playerNameInput) playerNameInput.value = nameVal;
  myNameFallback = nameVal;

  if (adjusted) {
    showMenuNotice(`Nama "${rawName}" sudah dipakai, otomatis diganti menjadi "${nameVal}".`);
  } else {
    showMenuNotice('');
  }

  desiredJoinAsAdmin = false;

  return {
    type: actionType,
    name: nameVal,
    sessionKey: CLIENT_SESSION_KEY,
    roomName: codeVal,
    isAdmin: false,
    isObserver: false,
    joinAsAdmin: false,
    forcePlayer: true,
    maxParticipants: MAX_PARTICIPANTS,
    botCount: 0,
    ...extra,
    roomCode: codeVal
  };
}

function renderRoomList(roomsArr) {
  if (!roomsContainer) return;
  latestRoomsList = Array.isArray(roomsArr) ? roomsArr : [];

  if (!latestRoomsList.length) {
    roomsPage = 1;
    roomsContainer.innerHTML = '<div>Belum ada server/room aktif. Ketik nama room lalu klik Buat Room Baru.</div>';
    serverPaginationBar.style.display = 'none';
    return;
  }

  const totalPages = Math.max(1, Math.ceil(latestRoomsList.length / ROOMS_PER_PAGE));
  if (roomsPage > totalPages) roomsPage = totalPages;
  if (roomsPage < 1) roomsPage = 1;

  const startIdx = (roomsPage - 1) * ROOMS_PER_PAGE;
  const pageRooms = latestRoomsList.slice(startIdx, startIdx + ROOMS_PER_PAGE);

  roomsContainer.innerHTML = pageRooms
    .map(
      (r) => `
      <div class="room-item">
        <span><b>${r.roomCode}</b> · ${r.phase} (${r.onlinePlayers} player${typeof r.botCount === 'number' ? `, ${r.botCount} bot` : ''})</span>
        <button type="button" class="room-join-mini" data-code="${r.roomCode}">Masuk</button>
      </div>`
    )
    .join('');

  roomsContainer.querySelectorAll('.room-join-mini').forEach((btn) => {
    btn.addEventListener('click', () => {
      const code = btn.getAttribute('data-code');
      if (roomCodeInput) roomCodeInput.value = code;
      if (!roomExistsByName(code)) {
        showPopupAlert(`Room "${code}" tidak ditemukan.`, 'ROOM TIDAK DITEMUKAN');
        return;
      }
      pendingJoinPayload = buildJoinPayload('join', { roomCode: code, roomName: code });
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        connectSocket();
      } else {
        sendWs(pendingJoinPayload);
        pendingJoinPayload = null;
      }
    });
  });

  if (latestRoomsList.length > ROOMS_PER_PAGE) {
    serverPaginationBar.style.display = 'flex';
    const infoEl = document.getElementById('rooms-page-info');
    const prevBtn = document.getElementById('rooms-prev-page');
    const nextBtn = document.getElementById('rooms-next-page');
    if (infoEl) infoEl.textContent = `Hal ${roomsPage} / ${totalPages} (${latestRoomsList.length} server)`;
    if (prevBtn) prevBtn.disabled = roomsPage <= 1;
    if (nextBtn) nextBtn.disabled = roomsPage >= totalPages;
  } else {
    serverPaginationBar.style.display = 'none';
  }
}

function renderOnlinePlayers(roster) {
  latestOnlineRoster = Array.isArray(roster) ? roster : [];
  if (!canShowOnlinePanel()) {
    if (onlinePanel) onlinePanel.classList.add('hidden');
    return;
  }
  if (!roster || !onlineCount || !onlineList) return;

  const sig = JSON.stringify(roster.map(p => [p.id, p.name, p.status, p.isHost, p.score, p.color]));
  if (sig === lastOnlineRosterSig) return;
  lastOnlineRosterSig = sig;

  onlineCount.textContent = roster.length;
  onlineList.innerHTML = roster
    .map((p) => {
      const badgeClass = p.status === 'AFK!' ? 'tag-afk' : 'tag-online';
      const badgeText = p.isHost ? `HOST·${p.score}p` : `${p.score}p`;
      const meTag = p.id === myId ? '*' : '';
      return `
        <li class="online-item">
          <span style="display:inline-flex;align-items:center;gap:6px;">
            <span style="width:9px;height:9px;border-radius:50%;background:${p.color || '#FFCA3A'};border:1px solid #1D2D44;display:inline-block;"></span>
            ${p.name}${meTag}
          </span>
          <span class="${badgeClass}">${badgeText}</span>
        </li>`;
    })
    .join('');
}

function startWsHeartbeat() {
  if (wsHeartbeatTimer) clearInterval(wsHeartbeatTimer);
  wsHeartbeatTimer = setInterval(() => {
    if (!ws) return;
    if (ws.readyState === WebSocket.OPEN) {
      sendWs({ type: 'ping' });
      if (!isAppInBackground() && myId && Date.now() - lastStateReceivedAt > 5000) {
        forceReconnectSocket();
      }
    } else if (!isAppInBackground() && ws.readyState === WebSocket.CLOSED) {
      connectSocket();
    }
  }, 2500);
}

function forceReconnectSocket() {
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (ws) {
    try {
      ws.onclose = null;
      ws.onerror = null;
      ws.onmessage = null;
      ws.close();
    } catch (_) {}
    ws = null;
    window.ws = null;
  }
  connectSocket();
}

function connectSocket() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${window.location.host}/ws`;

  if (roomsContainer && latestRoomsList.length === 0) {
    roomsContainer.innerHTML = '<div>Menghubungkan ke server...</div>';
  }

  try {
    ws = new WebSocket(wsUrl);
  } catch (err) {
    if (roomsContainer) {
      roomsContainer.innerHTML = `<div style="color:#FF595E;">Gagal membuat WebSocket: ${err.message}</div>`;
    }
    return;
  }

  window.ws = ws;
  lastStateReceivedAt = Date.now();

  const connectTimeout = setTimeout(() => {
    if (ws && ws.readyState !== WebSocket.OPEN) {
      if (roomsContainer && latestRoomsList.length === 0) {
        roomsContainer.innerHTML = '<div style="color:#FFCA3A;">Koneksi /ws lambat atau terputus. Mencoba ulang...</div>';
      }
      try { ws.close(); } catch (_) {}
    }
  }, 6000);

  ws.onopen = () => {
    clearTimeout(connectTimeout);
    lastStateReceivedAt = Date.now();
    lastInputPacket = '';
    if (joinScreen && joinScreen.classList.contains('hidden') && !myId) {
      joinScreen.classList.remove('hidden');
    }

    if (pendingJoinPayload) {
      sendWs(pendingJoinPayload);
      pendingJoinPayload = null;
      return;
    }

    const saved = loadActiveSession();
    if (saved && saved.roomCode && !myId) {
      const forceAdmin = Boolean(saved.isAdmin && desiredJoinAsAdmin);
      sendWs({
        type: 'reconnect_room',
        roomCode: saved.roomCode,
        name: saved.name,
        sessionKey: saved.sessionKey || CLIENT_SESSION_KEY,
        isAdmin: forceAdmin,
        isObserver: forceAdmin,
        forcePlayer: !forceAdmin
      });
    } else {
      sendWs({ type: 'list_rooms' });
    }
  };

  ws.onmessage = (event) => {
    lastStateReceivedAt = Date.now();
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (_) {
      return;
    }

    if (msg.type === 'pong') {
      return;
    } else if (msg.type === 'rooms') {
      renderRoomList(msg.rooms);
    } else if (msg.type === 'left_to_menu') {
      clearActiveSession();
      renderRoomList(msg.rooms);
    } else if (msg.type === 'room_not_found') {
      if (!myId && joinScreen) {
        joinScreen.classList.remove('hidden');
      }
      showPopupAlert(msg.message || 'Room tidak ditemukan.', 'ROOM TIDAK DITEMUKAN');
    } else if (msg.type === 'reconnect_failed') {
      clearActiveSession();
      myId = null;
      isAdminMode = false;
      isObserverMode = false;
      isHostMode = false;
      desiredJoinAsAdmin = false;
      serverState = null;
      renderEntities = {};
      stageLoadingState.active = false;
      stageLoadingOverlay.style.display = 'none';
      if (podiumOverlay) podiumOverlay.classList.add('hidden');
      if (lobbyOverlay) lobbyOverlay.classList.add('hidden');
      if (hud) hud.classList.add('hidden');
      if (joinScreen) joinScreen.classList.remove('hidden');
      syncMobileControlsVisibility();
      syncLeaveGameButton();
      playerMarkerBadge.style.display = 'none';
      restyleMainMenuClean();
      sendWs({ type: 'list_rooms' });
    } else if (msg.type === 'name_taken' || msg.type === 'error') {
      if (msg.assignedName && playerNameInput) {
        playerNameInput.value = msg.assignedName;
        myNameFallback = msg.assignedName;
      }
      if (!myId && joinScreen) {
        joinScreen.classList.remove('hidden');
      }
      const errText = msg.message || 'Room tidak ditemukan';
      if (/tidak ditemukan|not found/i.test(errText)) {
        showPopupAlert(errText, 'ROOM TIDAK DITEMUKAN');
      } else {
        showMenuNotice(errText);
      }
    } else if (msg.type === 'joined') {
      myId = msg.id;
      isHostMode = Boolean(msg.isHost);
      const activeAdmin = Boolean(desiredJoinAsAdmin && msg.isAdmin);
      isAdminMode = activeAdmin;
      isObserverMode = activeAdmin;

      if (msg.name) {
        myNameFallback = msg.name;
        if (playerNameInput) {
          playerNameInput.value = msg.name;
        }
      }

      saveActiveSession({
        roomCode: msg.roomCode,
        name: myNameFallback,
        isAdmin: isAdminMode,
        isObserver: isObserverMode
      });

      showMenuNotice('');
      hidePopupAlert();
      world = msg.world || world;
      if (!msg.isReconnect) {
        fullMapView = false;
        stageLoadingState.shownSessions.clear();
      }
      stageLoadingState.active = false;
      stageLoadingOverlay.style.display = 'none';
      eliminatedBannerState.active = false;
      eliminatedBannerState.wasEliminated = false;
      eliminatedBannerState.lastPos = null;
      eliminatedBigBanner.style.display = 'none';

      preloadStageAssets(1);

      if (hudRoom) hudRoom.textContent = `${msg.roomCode}`;
      if (joinScreen) joinScreen.classList.add('hidden');
      if (hud) hud.classList.remove('hidden');
      syncOnlinePanelVisibility();
      resizeCanvas();

      if (dashBarWrap) {
        dashBarWrap.classList.add('hidden');
        dashBarWrap.style.display = 'none';
      }

      syncMobileControlsVisibility();
      syncLeaveGameButton();

      if (fullmapBtn) {
        if (isPrivilegedView()) {
          fullmapBtn.classList.remove('hidden');
        } else {
          fullmapBtn.classList.add('hidden');
        }
      }
      syncBgmWithGameState();
    } else if (msg.type === 'state') {
      handleState(msg);
    }
  };

  ws.onerror = () => {
    clearTimeout(connectTimeout);
    if (roomsContainer && latestRoomsList.length === 0) {
      roomsContainer.innerHTML = '<div style="color:#FF595E;">Koneksi WebSocket (/ws) gagal. Mencoba menghubungkan ulang...</div>';
    }
    try { ws.close(); } catch (_) {}
  };

  ws.onclose = () => {
    clearTimeout(connectTimeout);
    if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
    wsReconnectTimer = setTimeout(connectSocket, 900);
  };
}
connectSocket();
startWsHeartbeat();

function resumeFromBackgroundOrFocus() {
  lastTime = performance.now();
  clearAllInputs();
  analogState.active = false;
  analogState.touchId = null;
  syncAnalogAnchor();

  if (serverState && serverState.phase !== 'STAGE_LOADING') {
    stageLoadingState.active = false;
    stageLoadingOverlay.style.display = 'none';
  }

  if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
    forceReconnectSocket();
  } else if (ws.readyState === WebSocket.OPEN) {
    sendWs({ type: 'ping' });
  }
  syncBgmWithGameState();
}

document.addEventListener('visibilitychange', () => {
  if (isAppInBackground()) {
    clearAllInputs();
    sendInput();
    stopBgmForAway();
  } else {
    resumeFromBackgroundOrFocus();
  }
});

window.addEventListener('pageshow', () => {
  if (!isAppInBackground()) {
    resumeFromBackgroundOrFocus();
  }
});

window.addEventListener('pagehide', () => {
  clearAllInputs();
  stopBgmForAway();
});

window.addEventListener('blur', () => {
  clearAllInputs();
  stopBgmForAway();
});

window.addEventListener('focus', () => {
  if (!isAppInBackground()) {
    resumeFromBackgroundOrFocus();
  }
});

if (refreshRoomsBtn) {
  refreshRoomsBtn.addEventListener('click', () => {
    sendWs({ type: 'list_rooms' });
  });
}

if (fullmapBtn) {
  fullmapBtn.addEventListener('click', () => {
    fullMapView = !fullMapView;
  });
}

function triggerHitOrThrownShake(strength = 8) {
  if (isStageLoadingActive() || isPrivilegedView()) return;
  camera.shake = Math.min(12, Math.max(camera.shake, strength));
}

const MAX_ACTIVE_PARTICLES = IS_IOS ? 24 : 60;

function spawnWaterSplash(x, y) {
  if (isStageLoadingActive() || isPrivilegedView()) return;
  playTone('splash');

  waterSplashes.push({
    x,
    y,
    life: 0.75,
    maxLife: 0.75,
    r: 14,
    maxR: 92
  });

  const dropCount = IS_IOS ? 8 : 16;
  for (let i = 0; i < dropCount; i++) {
    const angle = (Math.PI * 2 * i) / dropCount + (Math.random() - 0.5) * 0.35;
    const speed = 75 + Math.random() * 145;
    particles.push({
      x,
      y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - 95,
      size: 4 + Math.random() * 5,
      color: i % 2 === 0 ? '#E0FBFC' : '#00BBF9',
      life: 0.45 + Math.random() * 0.25,
      maxLife: 0.7,
      gravity: 340
    });
  }
}

function spawnScoredEffect(x, y, text = 'SCORED! +100') {
  if (isStageLoadingActive() || isPrivilegedView()) return;
  playTone('scored');

  scoreRings.push({
    x,
    y,
    r: 22,
    maxR: 130,
    life: 0.65,
    maxLife: 0.65,
    color: '#FFCA3A'
  });

  floatingTexts.push({
    x,
    y: y - 28,
    text,
    color: '#FFCA3A',
    stroke: '#1D2D44',
    life: 1.05,
    maxLife: 1.05,
    vy: -68
  });

  const burstCount = IS_IOS ? 8 : 18;
  const colors = ['#FFCA3A', '#00F5D4', '#8AC926', '#FFFFFF'];
  for (let i = 0; i < burstCount; i++) {
    const angle = (Math.PI * 2 * i) / burstCount + Math.random() * 0.25;
    const speed = 110 + Math.random() * 170;
    particles.push({
      x,
      y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - 40,
      size: 5 + Math.random() * 4,
      color: colors[i % colors.length],
      life: 0.55 + Math.random() * 0.2,
      maxLife: 0.75,
      gravity: 160
    });
  }
}

function spawnParticles(fx) {
  if (isStageLoadingActive() || isPrivilegedView()) return;
  if (!isRectVisible(fx.x || 0, fx.y || 0, 140, 140)) return;
  if (particles.length >= MAX_ACTIVE_PARTICLES) return;

  if (fx.type === 'splash' || fx.type === 'eliminated') { spawnWaterSplash(fx.x, fx.y); return; }
  if (fx.type === 'score' || fx.type === 'scored') { spawnScoredEffect(fx.x, fx.y, fx.text || 'SCORED! +100'); return; }
  if (fx.type === 'jump' || fx.type === 'dash' || fx.type === 'punch' || fx.type === 'hit' || fx.type === 'finish') {
    playTone(fx.type);
  }
  const count = IS_IOS ? (fx.type === 'finish' ? 6 : 3) : (fx.type === 'finish' ? 10 : 5);
  for (let i = 0; i < count; i++) {
    const angle = (Math.PI * 2 * i) / count + Math.random() * 0.4;
    const speed = 70 + Math.random() * 180;
    particles.push({
      x: fx.x,
      y: fx.y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      size: 4 + Math.random() * 4,
      color: fx.color || '#FFFFFF',
      life: 0.32 + Math.random() * 0.14,
      maxLife: 0.46
    });
  }
}

function syncBallsState(ballsArr) {
  const incoming = ballsArr || [];
  const updated = [];

  for (let i = 0; i < incoming.length; i++) {
    const b = incoming[i];
    const prev = renderBalls[i];
    let spawnPop = prev ? (prev.spawnPop || 0) : 1.0;
    let spin = prev ? (prev.spin || 0) : 0;

    if (prev && Math.hypot(b.x - prev.x, b.y - prev.y) > 180 && !b.holderId) {
      spawnPop = 1.0;
    }

    updated.push({
      ...b,
      rx: prev ? prev.rx : b.x,
      ry: prev ? prev.ry : b.y,
      spin,
      spawnPop
    });
  }
  renderBalls = updated;
}

let lastHudModeText = '';
let lastHudTimerText = '';
let lastHudScoreText = '';
let lastBannerState = '';

function handleState(state) {
  serverState = state;
  if (state.world) {
    world = state.world;
  }
  if (typeof state.hostId === 'string' && myId) {
    isHostMode = (state.hostId === myId);
  }
  if (myId && joinScreen && !joinScreen.classList.contains('hidden')) {
    joinScreen.classList.add('hidden');
    if (hud) hud.classList.remove('hidden');
  }
  triggerStageLoadingIfNeeded(state);
  syncBgmWithGameState();

  const humanCount = typeof state.activePlayerCount === 'number'
    ? state.activePlayerCount
    : (state.onlinePlayers || []).filter(p => !p.isObserver && !p.isAdmin && !p.isBot).length;
  const botCount = typeof state.botCount === 'number'
    ? state.botCount
    : (Array.isArray(state.entities) ? state.entities.filter(e => e.isBot).length : 0);

  if (hudMode) {
    const modeTxt = state.phase === 'LOBBY'
      ? `LOBBY (${humanCount + botCount}/${MAX_PARTICIPANTS})`
      : state.modeName;
    if (modeTxt !== lastHudModeText) {
      lastHudModeText = modeTxt;
      hudMode.textContent = modeTxt;
    }
  }
  if (hudTimer) {
    const timerTxt = state.phase === 'LOBBY' ? '-' : String(state.timer);
    if (timerTxt !== lastHudTimerText) {
      lastHudTimerText = timerTxt;
      hudTimer.textContent = timerTxt;
    }
  }

  syncOnlinePanelVisibility(state);
  renderOnlinePlayers(state.onlinePlayers);
  renderLobby(state);
  renderSequenceHud(state);
  renderPodium(state);
  syncBallsState(state.balls);

  for (const ent of state.entities || []) {
    if (ent.eliminated && !prevEliminatedIds.has(ent.id)) {
      spawnWaterSplash(ent.x, ent.y);
      prevEliminatedIds.add(ent.id);
    } else if (!ent.eliminated && prevEliminatedIds.has(ent.id)) {
      prevEliminatedIds.delete(ent.id);
    }
  }

  if (state.modeIndex === 2 && Array.isArray(state.balls)) {
    const bk = state.basket;
    for (const b of state.balls) {
      const bKey = b.id || `${Math.round(b.x)}_${Math.round(b.y)}`;
      if (b.scored && !prevScoredBallIds.has(bKey)) {
        prevScoredBallIds.add(bKey);
        spawnScoredEffect(bk ? bk.x : b.x, bk ? bk.y : b.y, 'SCORED! +100');
      } else if (!b.scored && prevScoredBallIds.has(bKey)) {
        prevScoredBallIds.delete(bKey);
      }
    }
  }

  if (!isPrivilegedView() && state.fx && state.fx.length > 0 && !isStageLoadingActive()) {
    const meEntity = state.entities.find(e => isPlayerMe(e));
    for (const item of state.fx) {
      spawnParticles(item);
      if (meEntity && !isRound1Finished(meEntity) && (item.type === 'hit' || item.type === 'thrown')) {
        const distToMe = Math.hypot((item.x || 0) - (meEntity.x || 0), (item.y || 0) - (meEntity.y || 0));
        if (distToMe <= 70) {
          triggerHitOrThrownShake(8);
        }
      }
    }
  }

  if (centerBanner) {
    const showCountdown = state.phase === 'COUNTDOWN' && !isStageLoadingActive();
    const nextBannerTxt = showCountdown ? (state.timer > 0 ? `${state.modeName}\n${state.timer}` : 'MULAI!') : '';
    const sig = `${showCountdown ? 1 : 0}_${nextBannerTxt}`;
    if (sig !== lastBannerState) {
      lastBannerState = sig;
      if (showCountdown) {
        centerBanner.classList.remove('hidden');
        centerBanner.textContent = nextBannerTxt;
      } else {
        centerBanner.classList.add('hidden');
      }
    }
  }

  const activeIds = new Set();
  for (const ent of state.entities || []) {
    if (ent.isObserver || ent.isAdmin) continue;
    if (!isPrivilegedView()) {
      if (isRound1Finished(ent) && state.phase !== 'PODIUM') {
        continue;
      }
      if (state.modeIndex >= 2 && ent.eliminated && state.phase !== 'PODIUM') {
        continue;
      }
    }
    activeIds.add(ent.id);
  }

  for (const ent of state.entities || []) {
    if (!activeIds.has(ent.id)) continue;

    const syncedSlot = getColorSlotForEntity(ent);

    if (!renderEntities[ent.id]) {
      renderEntities[ent.id] = {
        ...ent,
        rx: ent.x,
        ry: ent.y,
        rz: ent.z || 0,
        animTimer: Math.random() * 10,
        punchProgress: 0,
        punchActive: false,
        colorSlot: syncedSlot
      };
    } else {
      const re = renderEntities[ent.id];
      const finishedR1 = isRound1Finished(ent);
      const startedPunch = !isPrivilegedView() && !finishedR1 && Boolean(ent.punchAnimTimer) && !re.punchActive;
      if (startedPunch) {
        re.punchProgress = 1.0;
      }
      re.punchActive = (isPrivilegedView() || finishedR1) ? false : Boolean(ent.punchAnimTimer);

      if (isPlayerMe(ent) && !finishedR1 && !isStageLoadingActive()) {
        const prevSpeed = Math.hypot(re.vx || 0, re.vy || 0);
        const currSpeed = Math.hypot(ent.vx || 0, ent.vy || 0);
        const gotSlipped = Boolean(ent.slipTimer) && !re.slipTimer;
        const gotLaunched = currSpeed > 420 && currSpeed - prevSpeed > 180;
        const gotKnockedUp = (ent.vz || 0) > 180 || ((ent.z || 0) - (re.rz || 0) > 14);

        if (gotSlipped || gotLaunched || gotKnockedUp) {
          triggerHitOrThrownShake(8);
        }
      }

      re.colorSlot = syncedSlot;
      Object.assign(re, ent);
      clampEntityToRound3Bounds(re, state);
      clampEntityToStage4ActiveRing(re, state);
    }

    if (isPlayerMe(ent)) {
      if (hudScore) {
        const sTxt = String(ent.score);
        if (sTxt !== lastHudScoreText) {
          lastHudScoreText = sTxt;
          hudScore.textContent = sTxt;
        }
      }
      if (isRound1Finished(ent)) {
        clearAllInputs();
      }
    }
  }

  for (const id of Object.keys(renderEntities)) {
    if (!activeIds.has(id)) delete renderEntities[id];
  }

  syncMobileControlsVisibility();
  syncLeaveGameButton();
}

function triggerPunchVisual() {
  if (isStageLoadingActive() || isPrivilegedView()) return;
  const meEnt = Object.values(renderEntities).find(e => isPlayerMe(e));
  if (meEnt && !meEnt.eliminated && !isRound1Finished(meEnt)) {
    const holdingBall = serverState && serverState.modeIndex === 2 && renderBalls.some(b => !b.scored && b.holderId === meEnt.id);
    if (!holdingBall) {
      meEnt.punchProgress = 1.0;
      meEnt.animTimer = 0;
    }
  }
}

window.addEventListener('keydown', (e) => {
  if (
    document.activeElement === playerNameInput ||
    document.activeElement === roomCodeInput ||
    document.activeElement === roomTitleInput ||
    document.activeElement === lobbyBotCountInput
  ) return;

  if (e.code === 'KeyM' && isPrivilegedView()) {
    fullMapView = !fullMapView;
    return;
  }

  if (isStageLoadingActive() || (serverState && serverState.phase === 'PODIUM')) {
    clearAllInputs();
    return;
  }

  const meEnt = Object.values(renderEntities).find(e => isPlayerMe(e));
  const isSelfElim = Boolean((meEnt && meEnt.eliminated) || (serverState && serverState.myEliminated));
  if (isPrivilegedView() || isSelfElim || isRound1Finished(meEnt)) {
    if (e.code === 'KeyQ' || e.code === 'ArrowLeft') { cycleSpectator(-1); return; }
    if (e.code === 'KeyE' || e.code === 'ArrowRight') { cycleSpectator(1); return; }
    clearAllInputs();
    return;
  }

  let changed = false;
  if (e.code === 'KeyW' || e.code === 'ArrowUp') { applyDirectionalKey('up', true); changed = true; }
  if (e.code === 'KeyS' || e.code === 'ArrowDown') { applyDirectionalKey('down', true); changed = true; }
  if (e.code === 'KeyA' || e.code === 'ArrowLeft') { applyDirectionalKey('left', true); changed = true; }
  if (e.code === 'KeyD' || e.code === 'ArrowRight') { applyDirectionalKey('right', true); changed = true; }
  if (e.code === 'Space') { if (!input.jump) { input.jump = true; changed = true; } }
  if (e.code === 'ShiftLeft' || e.code === 'ShiftRight' || e.code === 'KeyE') {
    if (!input.dash) { input.dash = true; changed = true; }
  }
  if (e.code === 'KeyF' || e.code === 'KeyJ') {
    if (!input.punch) {
      input.punch = true;
      changed = true;
      triggerPunchVisual();
    }
  }
  if (changed) sendInput();
});

window.addEventListener('keyup', (e) => {
  if (isPrivilegedView()) return;
  let changed = false;
  if (e.code === 'KeyW' || e.code === 'ArrowUp') { applyDirectionalKey('up', false); changed = true; }
  if (e.code === 'KeyS' || e.code === 'ArrowDown') { applyDirectionalKey('down', false); changed = true; }
  if (e.code === 'KeyA' || e.code === 'ArrowLeft') { applyDirectionalKey('left', false); changed = true; }
  if (e.code === 'KeyD' || e.code === 'ArrowRight') { applyDirectionalKey('right', false); changed = true; }
  if (e.code === 'Space') { input.jump = false; changed = true; }
  if (e.code === 'ShiftLeft' || e.code === 'ShiftRight' || e.code === 'KeyE') { input.dash = false; changed = true; }
  if (e.code === 'KeyF' || e.code === 'KeyJ') { input.punch = false; changed = true; }
  if (changed) sendInput();
});

function handlePunchPress(e) {
  if (e) e.preventDefault();
  if (!shouldShowOnScreenControls()) return;
  input.punch = true;
  triggerPunchVisual();
  sendInput();
}

function handlePunchRelease() {
  input.punch = false;
  sendInput();
}

if (punchBtnEl) {
  punchBtnEl.addEventListener('touchstart', handlePunchPress, { passive: false });
  punchBtnEl.addEventListener('touchend', handlePunchRelease, { passive: true });
  punchBtnEl.addEventListener('touchcancel', handlePunchRelease, { passive: true });
  punchBtnEl.addEventListener('mousedown', handlePunchPress);
  punchBtnEl.addEventListener('mouseup', handlePunchRelease);
  punchBtnEl.addEventListener('mouseleave', handlePunchRelease);
}

if (jumpBtnEl) {
  jumpBtnEl.addEventListener('touchstart', (e) => {
    e.preventDefault();
    if (!shouldShowOnScreenControls()) return;
    input.jump = true;
    sendInput();
  }, { passive: false });
  jumpBtnEl.addEventListener('touchend', () => {
    input.jump = false;
    sendInput();
  }, { passive: true });
  jumpBtnEl.addEventListener('touchcancel', () => {
    input.jump = false;
    sendInput();
  }, { passive: true });
}

if (dashBtnEl) {
  dashBtnEl.addEventListener('touchstart', (e) => {
    e.preventDefault();
    if (!shouldShowOnScreenControls()) return;
    input.dash = true;
    sendInput();
  }, { passive: false });
  dashBtnEl.addEventListener('touchend', () => {
    input.dash = false;
    sendInput();
  }, { passive: true });
  dashBtnEl.addEventListener('touchcancel', () => {
    input.dash = false;
    sendInput();
  }, { passive: true });
}

function updateAnalogDirection(dx, dy) {
  if (!shouldShowOnScreenControls()) {
    clearAllInputs();
    sendInput();
    return;
  }

  clearDirectionalInputs();
  const dist = Math.hypot(dx, dy);
  const deadzone = 12;
  if (dist < deadzone) {
    sendInput();
    return;
  }

  const nx = dx / dist;
  const ny = dy / dist;
  const threshold = 0.32;

  if (nx < -threshold) input.left = true;
  if (nx > threshold) input.right = true;
  if (ny < -threshold) input.up = true;
  if (ny > threshold) input.down = true;
  sendInput();
}

function applyAnalogTouchPoint(clientX, clientY) {
  const rawDx = clientX - analogState.originX;
  const rawDy = clientY - analogState.originY;
  const dist = Math.hypot(rawDx, rawDy);
  const clamped = Math.min(dist, analogState.maxRadius);
  const angle = Math.atan2(rawDy, rawDx);

  analogState.knobX = analogState.originX + Math.cos(angle) * clamped;
  analogState.knobY = analogState.originY + Math.sin(angle) * clamped;
  updateAnalogDirection(rawDx, rawDy);
}

canvas.addEventListener('touchstart', (e) => {
  if (analogState.active || !shouldShowOnScreenControls()) return;

  syncAnalogAnchor();
  for (const t of e.changedTouches) {
    const distFromAnchor = Math.hypot(t.clientX - analogState.originX, t.clientY - analogState.originY);
    if (distFromAnchor <= analogState.maxRadius + 50) {
      e.preventDefault();
      analogState.active = true;
      analogState.touchId = t.identifier;
      applyAnalogTouchPoint(t.clientX, t.clientY);
      break;
    }
  }
}, { passive: false });

canvas.addEventListener('touchmove', (e) => {
  if (!analogState.active) return;
  for (const t of e.changedTouches) {
    if (t.identifier === analogState.touchId) {
      e.preventDefault();
      applyAnalogTouchPoint(t.clientX, t.clientY);
      break;
    }
  }
}, { passive: false });

function releaseAnalog(e) {
  if (!analogState.active) return;
  for (const t of e.changedTouches) {
    if (t.identifier === analogState.touchId) {
      analogState.active = false;
      analogState.touchId = null;
      syncAnalogAnchor();
      clearDirectionalInputs();
      sendInput();
      break;
    }
  }
}

canvas.addEventListener('touchend', releaseAnalog, { passive: true });
canvas.addEventListener('touchcancel', releaseAnalog, { passive: true });

function drawTouchAnalog() {
  if (!shouldShowOnScreenControls()) return;

  const showHint = ('ontouchstart' in window) || canvas.width <= 960;
  if (!showHint && !analogState.active) return;

  syncAnalogAnchor();
  const baseX = analogState.originX;
  const baseY = analogState.originY;
  const knobX = analogState.active ? analogState.knobX : baseX;
  const knobY = analogState.active ? analogState.knobY : baseY;

  ctx.save();
  ctx.globalAlpha = analogState.active ? 0.88 : 0.56;

  ctx.fillStyle = '#1D2D44';
  ctx.beginPath();
  ctx.arc(baseX, baseY, analogState.maxRadius, 0, Math.PI * 2);
  ctx.fill();
  ctx.lineWidth = 3.5;
  ctx.strokeStyle = '#FFCA3A';
  ctx.stroke();

  ctx.globalAlpha = analogState.active ? 0.96 : 0.78;
  ctx.fillStyle = '#FFCA3A';
  ctx.beginPath();
  ctx.arc(knobX, knobY, 23, 0, Math.PI * 2);
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#1D2D44';
  ctx.stroke();

  ctx.restore();
}

if (joinForm) {
  joinForm.addEventListener('submit', (e) => {
    e.preventDefault();
    clearActiveSession();
    const codeVal = ((roomCodeInput && roomCodeInput.value.trim()) || '').toUpperCase();
    if (!codeVal) {
      showPopupAlert('Silakan masukkan nama room terlebih dahulu.', 'ROOM TIDAK DITEMUKAN');
      return;
    }
    if (!roomExistsByName(codeVal)) {
      showPopupAlert(`Room "${codeVal}" tidak ditemukan.`, 'ROOM TIDAK DITEMUKAN');
      return;
    }
    if (roomCodeInput) roomCodeInput.value = codeVal;
    pendingJoinPayload = buildJoinPayload('join', { roomCode: codeVal, roomName: codeVal });
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      connectSocket();
    } else {
      sendWs(pendingJoinPayload);
      pendingJoinPayload = null;
    }
  });
}

if (createBtn) {
  createBtn.addEventListener('click', () => {
    clearActiveSession();
    const codeVal = ((roomCodeInput && roomCodeInput.value.trim()) || '').toUpperCase();
    if (roomCodeInput) roomCodeInput.value = codeVal;
    pendingJoinPayload = buildJoinPayload('create_and_join', {
      roomCode: codeVal,
      roomName: codeVal
    });
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      connectSocket();
    } else {
      sendWs(pendingJoinPayload);
      pendingJoinPayload = null;
    }
  });
}

function applyWorldTransform() {
  ctx.save();
  ctx.scale(camera.zoom, camera.zoom);
  ctx.translate(-camera.x, -camera.y);
}

let cachedBgMode = null;
let cachedBgW = 0;
let cachedBgH = 0;
let cachedBgGrad = null;

function getArenaGradient(activeMode) {
  if (
    cachedBgGrad &&
    cachedBgMode === activeMode &&
    cachedBgW === canvas.width &&
    cachedBgH === canvas.height
  ) {
    return cachedBgGrad;
  }

  const grad = ctx.createLinearGradient(0, 0, 0, canvas.height);
  if (activeMode === 1) {
    grad.addColorStop(0, '#2ec4b6');
    grad.addColorStop(0.55, '#1982c4');
    grad.addColorStop(1, '#145da0');
  } else if (activeMode === 2) {
    grad.addColorStop(0, '#1d3557');
    grad.addColorStop(0.55, '#2b5876');
    grad.addColorStop(1, '#162447');
  } else if (activeMode === 3) {
    grad.addColorStop(0, '#3a0ca3');
    grad.addColorStop(0.55, '#240046');
    grad.addColorStop(1, '#10002b');
  } else {
    grad.addColorStop(0, '#590d22');
    grad.addColorStop(0.55, '#800f2f');
    grad.addColorStop(1, '#370617');
  }

  cachedBgMode = activeMode;
  cachedBgW = canvas.width;
  cachedBgH = canvas.height;
  cachedBgGrad = grad;
  return grad;
}

function drawArena() {
  const activeMode = serverState ? serverState.modeIndex : 1;
  const adminLite = isPrivilegedView();

  ctx.fillStyle = getArenaGradient(activeMode);
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  applyWorldTransform();
  const bounds = getViewBounds();
  const vr = getVisibleWorldRect();

  if (!adminLite && !IS_IOS) {
    const startGx = Math.max(40, Math.floor(vr.minX / 220) * 220);
    const endGx = Math.min(bounds.w, vr.maxX);
    const startGy = Math.max(30, Math.floor(vr.minY / 170) * 170);
    const endGy = Math.min(bounds.h, vr.maxY);

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.18)';
    ctx.lineWidth = 3;
    for (let gx = startGx; gx < endGx; gx += 220) {
      for (let gy = startGy; gy < endGy; gy += 170) {
        const wave = Math.sin(animClock * 2.2 + gx * 0.015 + gy * 0.02) * 10;
        ctx.beginPath();
        ctx.arc(gx + wave, gy, 20, 0.2 * Math.PI, 0.8 * Math.PI);
        ctx.stroke();
      }
    }

    const startBx = Math.max(240, Math.floor(vr.minX / 640) * 640);
    const endBx = Math.min(bounds.w - 120, vr.maxX);
    for (let bx = startBx; bx < endBx; bx += 640) {
      const bobTop = Math.sin(animClock * 3 + bx) * 4;
      ctx.fillStyle = '#FF595E';
      ctx.beginPath();
      ctx.arc(bx, 52 + bobTop, 11, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = '#1D2D44';
      ctx.stroke();

      const bobBot = Math.sin(animClock * 3 + bx + 1.5) * 4;
      ctx.fillStyle = '#FF595E';
      ctx.beginPath();
      ctx.arc(bx + 120, world.trackMax + 64 + bobBot, 11, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  const trackH = world.trackMax - world.trackMin;

  if (activeMode === 1) {
    const br = (serverState && serverState.bridge) || { xStart: 1740, xEnd: 2280, yMin: 275, yMax: 485 };
    const tt = (serverState && serverState.turntable) || { x: 3560, y: 380, radius: 255, angle: 0 };

    if (vr.maxX >= 60 && vr.minX <= br.xStart) {
      ctx.fillStyle = '#C68228';
      roundRectPath(ctx, 60, world.trackMin + 16, br.xStart - 60, trackH, 20);
      ctx.fill();
      ctx.lineWidth = 4.5;
      ctx.strokeStyle = '#1D2D44';
      ctx.stroke();

      ctx.fillStyle = '#FFF3B0';
      roundRectPath(ctx, 60, world.trackMin, br.xStart - 60, trackH, 20);
      ctx.fill();
      ctx.stroke();
    }

    if (vr.maxX >= br.xStart && vr.minX <= br.xEnd) {
      const bridgeW = br.xEnd - br.xStart;
      const bridgeH = br.yMax - br.yMin;
      ctx.fillStyle = '#8D5524';
      roundRectPath(ctx, br.xStart, br.yMin + 12, bridgeW, bridgeH, 12);
      ctx.fill();
      ctx.lineWidth = 4;
      ctx.strokeStyle = '#1D2D44';
      ctx.stroke();

      ctx.fillStyle = '#E09F3E';
      roundRectPath(ctx, br.xStart, br.yMin, bridgeW, bridgeH, 12);
      ctx.fill();
      ctx.stroke();

      if (!adminLite && !IS_IOS) {
        ctx.strokeStyle = '#1D2D44';
        ctx.lineWidth = 2.5;
        const plankStart = Math.max(br.xStart + 28, Math.floor(vr.minX / 28) * 28);
        const plankEnd = Math.min(br.xEnd - 10, vr.maxX);
        for (let px = plankStart; px < plankEnd; px += 28) {
          ctx.beginPath();
          ctx.moveTo(px, br.yMin + 2);
          ctx.lineTo(px, br.yMax - 2);
          ctx.stroke();
        }
      }
    }

    const rightStart = br.xEnd;
    const rightEnd = world.width - 60;
    if (vr.maxX >= rightStart && vr.minX <= rightEnd) {
      const rightW = rightEnd - rightStart;
      ctx.fillStyle = '#C68228';
      roundRectPath(ctx, rightStart, world.trackMin + 16, rightW, trackH, 20);
      ctx.fill();
      ctx.lineWidth = 4.5;
      ctx.strokeStyle = '#1D2D44';
      ctx.stroke();

      ctx.fillStyle = '#FFF3B0';
      roundRectPath(ctx, rightStart, world.trackMin, rightW, trackH, 20);
      ctx.fill();
      ctx.stroke();
    }

    if (vr.maxX >= 2420 && vr.minX <= 3120) {
      ctx.fillStyle = 'rgba(255, 159, 28, 0.18)';
      ctx.fillRect(2420, world.trackMin + 6, 700, trackH - 12);
      ctx.fillStyle = '#1D2D44';
      ctx.font = '900 13px Segoe UI, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('TANJAKAN BATU JATUH (RINGAN)', 2770, world.trackMin + 24);
    }

    if (isRectVisible(tt.x, tt.y, tt.radius + 40, tt.radius + 40)) {
      ctx.save();
      ctx.translate(tt.x, tt.y);
      ctx.rotate(tt.angle || 0);
      ctx.fillStyle = '#4CC9F0';
      ctx.beginPath();
      ctx.arc(0, 0, tt.radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 4.5;
      ctx.strokeStyle = '#1D2D44';
      ctx.stroke();

      if (!adminLite && !IS_IOS) {
        ctx.strokeStyle = 'rgba(29, 45, 68, 0.45)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(-tt.radius + 14, 0);
        ctx.lineTo(tt.radius - 14, 0);
        ctx.moveTo(0, -tt.radius + 14);
        ctx.lineTo(0, tt.radius - 14);
        ctx.stroke();
      }
      ctx.restore();
    }

    const cps = (serverState && serverState.checkpoints) || [
      { x: 1680, label: 'CP 1' },
      { x: 2360, label: 'CP 2' },
      { x: 3180, label: 'CP 3' }
    ];
    for (let i = 0; i < cps.length; i++) {
      const cp = cps[i];
      if (!isRectVisible(cp.x, world.trackMin + trackH * 0.5, 60, trackH)) continue;
      ctx.save();
      ctx.strokeStyle = '#00BBF9';
      ctx.lineWidth = 3.5;
      ctx.beginPath();
      ctx.moveTo(cp.x, world.trackMin + 8);
      ctx.lineTo(cp.x, world.trackMax - 8);
      ctx.stroke();

      ctx.fillStyle = '#1D2D44';
      roundRectPath(ctx, cp.x - 36, world.trackMin - 28, 72, 22, 8);
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#00F5D4';
      ctx.stroke();

      ctx.fillStyle = '#00F5D4';
      ctx.font = '900 11px Segoe UI, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(`CHECKPOINT ${i + 1}`, cp.x, world.trackMin - 13);
      ctx.restore();
    }

    if (isRectVisible(world.startPos + 36, world.trackMin + trackH * 0.5, 30, trackH)) {
      ctx.fillStyle = '#1982C4';
      ctx.fillRect(world.startPos + 30, world.trackMin + 4, 12, trackH - 8);
    }

    if (isRectVisible(world.finishPos + 22, world.trackMin + trackH * 0.5, 50, trackH)) {
      const sq = IS_IOS ? 32 : 22;
      for (let fy = world.trackMin + 4; fy < world.trackMax - 4; fy += sq) {
        for (let col = 0; col < 2; col++) {
          ctx.fillStyle = ((Math.floor(fy / sq) + col) % 2 === 0) ? '#1D2D44' : '#FFFFFF';
          ctx.fillRect(world.finishPos + col * sq, fy, sq, Math.min(sq, world.trackMax - 4 - fy));
        }
      }
    }
  } else if (activeMode === 2) {
    ctx.fillStyle = '#0F2537';
    roundRectPath(ctx, 60, world.trackMin + 16, world.width - 120, trackH, 24);
    ctx.fill();
    ctx.lineWidth = 4.5;
    ctx.strokeStyle = '#1D2D44';
    ctx.stroke();

    ctx.fillStyle = '#2A9D8F';
    roundRectPath(ctx, 60, world.trackMin, world.width - 120, trackH, 24);
    ctx.fill();
    ctx.strokeStyle = '#FFCA3A';
    ctx.stroke();

    const midX = world.width * 0.5;
    const midY = (world.trackMin + world.trackMax) * 0.5;
    if (isRectVisible(midX, midY, 120, trackH)) {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(midX, world.trackMin + 8);
      ctx.lineTo(midX, world.trackMax - 8);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(midX, midY, 92, 0, Math.PI * 2);
      ctx.stroke();
    }

    if (serverState && serverState.basket) {
      drawFancyBasket(serverState.basket);
    }
  } else if (activeMode === 3) {
    ctx.fillStyle = '#1A0933';
    roundRectPath(ctx, 60, world.trackMin + 16, world.width - 120, trackH, 24);
    ctx.fill();
    ctx.lineWidth = 4.5;
    ctx.strokeStyle = '#1D2D44';
    ctx.stroke();

    ctx.fillStyle = '#241B4B';
    roundRectPath(ctx, 60, world.trackMin, world.width - 120, trackH, 24);
    ctx.fill();
    ctx.stroke();

    drawCardPanels(serverState);
  } else if (activeMode === 4) {
    const s4 = (serverState && serverState.stage4Arena) || {
      cx: 500,
      cy: 500,
      maxRadius: 380,
      currentRadius: 380,
      totalRings: 5,
      activeRings: 5,
      nextCollapseIn: 5.0
    };

    const totalRings = s4.totalRings || 5;
    const activeRings = Math.max(1, Math.min(totalRings, s4.activeRings || totalRings));
    const stepR = s4.maxRadius / totalRings;
    const ringColors = ['#FF595E', '#FF924C', '#FFCA3A', '#8AC926', '#4CC9F0'];

    for (let rIdx = activeRings; rIdx >= 1; rIdx--) {
      const rad = stepR * rIdx;
      const isOutermostActive = !adminLite && (rIdx === activeRings) && activeRings > 1;
      const pulse = (isOutermostActive && !IS_IOS) ? Math.sin(animClock * 12) * 3 : 0;

      ctx.save();
      ctx.fillStyle = ringColors[(rIdx - 1) % ringColors.length];
      ctx.beginPath();
      ctx.arc(s4.cx, s4.cy, Math.max(20, rad + pulse), 0, Math.PI * 2);
      ctx.fill();

      ctx.lineWidth = isOutermostActive ? 4.5 : 3.5;
      ctx.strokeStyle = isOutermostActive ? '#FFFFFF' : '#1D2D44';
      ctx.stroke();
      ctx.restore();
    }

    if (!adminLite && activeRings > 1 && Number(s4.nextCollapseIn || 99) <= 1.5) {
      const blinkAlpha = 0.35 + 0.65 * Math.abs(Math.sin(animClock * 18));
      ctx.save();
      ctx.globalAlpha = blinkAlpha;
      ctx.strokeStyle = '#FF595E';
      ctx.lineWidth = 8;
      ctx.beginPath();
      ctx.arc(s4.cx, s4.cy, stepR * activeRings, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    ctx.save();
    ctx.fillStyle = '#1D2D44';
    ctx.font = '900 13px Segoe UI, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(
      `PLATFORM AKTIF: ${activeRings}/${totalRings} RING · JATUH DALAM ${Number(s4.nextCollapseIn || 0).toFixed(1)}s`,
      s4.cx,
      s4.cy - s4.maxRadius - 18
    );
    ctx.restore();
  }

  ctx.restore();
}

function drawObstaclesAndBalls(dt) {
  if (!serverState) return;
  const adminLite = isPrivilegedView();
  applyWorldTransform();

  for (const sw of serverState.sweepers || []) {
    if (!isRectVisible(sw.x, sw.y, (sw.length || 90) + 30, (sw.length || 90) + 30)) continue;
    const pos = toViewPos(sw.x, sw.y);
    ctx.save();
    ctx.translate(pos.vx, pos.vy);
    ctx.rotate(sw.angle);
    ctx.fillStyle = sw.color;
    roundRectPath(ctx, -sw.length, -sw.thickness * 0.5, sw.length * 2, sw.thickness, sw.thickness * 0.5);
    ctx.fill();
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = '#1D2D44';
    ctx.stroke();
    ctx.restore();
  }

  for (const sq of serverState.squeezeWalls || []) {
    if (!isRectVisible(sq.cx, sq.cy, (sq.width || 40) + 40, 320)) continue;
    const halfGap = (sq.currentGap || 120) * 0.5;
    const topH = Math.max(20, (sq.cy - world.trackMin) - halfGap);
    const botTop = sq.cy + halfGap;
    const botH = Math.max(20, (world.trackMax - botTop));

    ctx.save();
    ctx.fillStyle = '#FF595E';
    ctx.strokeStyle = '#1D2D44';
    ctx.lineWidth = 3.5;

    roundRectPath(ctx, sq.cx - sq.width * 0.5, world.trackMin + 4, sq.width, topH, 8);
    ctx.fill();
    ctx.stroke();

    roundRectPath(ctx, sq.cx - sq.width * 0.5, botTop, sq.width, botH - 4, 8);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  const boulders = serverState.fallingBoulders || [];
  const boulderStep = adminLite ? 2 : 1;
  for (let i = 0; i < boulders.length; i += boulderStep) {
    if (!adminLite && i % 2 === 1 && boulders.length > 8) continue;
    const bld = boulders[i];
    if (!isRectVisible(bld.x, bld.y, (bld.r || 18) + 20, (bld.r || 18) + 20)) continue;

    ctx.save();
    ctx.translate(bld.x, bld.y);
    if (!adminLite && !IS_IOS) ctx.rotate(bld.angle || 0);
    ctx.fillStyle = '#6C757D';
    ctx.beginPath();
    ctx.arc(0, 0, bld.r, 0, Math.PI * 2);
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#1D2D44';
    ctx.stroke();
    ctx.restore();
  }

  const tt = serverState.turntable;
  if (tt && Array.isArray(tt.pillars)) {
    const pillarStep = adminLite ? 2 : 1;
    for (let i = 0; i < tt.pillars.length; i += pillarStep) {
      if (!adminLite && i % 2 === 1 && tt.pillars.length > 4) continue;
      const pil = tt.pillars[i];
      if (!isRectVisible(pil.x, pil.y, (pil.r || 20) + 24, (pil.r || 20) + 24)) continue;

      ctx.save();
      ctx.fillStyle = '#7209B7';
      ctx.beginPath();
      ctx.arc(pil.x, pil.y, pil.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#1D2D44';
      ctx.stroke();

      if (!adminLite && !IS_IOS) {
        ctx.fillStyle = '#FFCA3A';
        ctx.beginPath();
        ctx.arc(pil.x - pil.r * 0.25, pil.y - pil.r * 0.25, pil.r * 0.35, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }

  for (const b of renderBalls) {
    if (b.scored) continue;

    if (adminLite) {
      b.rx = b.x;
      b.ry = b.y;
    } else {
      b.rx += (b.x - b.rx) * Math.min(1, dt * 18);
      b.ry += (b.y - b.ry) * Math.min(1, dt * 18);
      if (b.spawnPop > 0) {
        b.spawnPop = Math.max(0, b.spawnPop - dt * 3.5);
      }
      if (!IS_IOS) {
        const ballSpeed = Math.hypot(b.vx || 0, b.vy || 0);
        b.spin += dt * (2.5 + ballSpeed * 0.035);
      }
    }

    if (!isRectVisible(b.rx, b.ry, (b.r || 16) + 24, (b.r || 16) + 24)) continue;

    const pos = toViewPos(b.rx, b.ry);
    const popScale = (adminLite || IS_IOS) ? 1 : (1 + Math.sin(b.spawnPop * Math.PI) * 0.45);
    const bounceOffset = adminLite ? 0 : (b.holderId ? 10 : Math.abs(Math.sin(animClock * 7 + b.x * 0.02)) * 4);

    if (!adminLite && !IS_IOS) {
      ctx.fillStyle = 'rgba(29, 45, 68, 0.25)';
      ctx.beginPath();
      ctx.ellipse(pos.vx, pos.vy + b.r * 0.75, b.r * 0.85, b.r * 0.45, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.save();
    ctx.translate(pos.vx, pos.vy - bounceOffset);
    if (!adminLite && !IS_IOS) {
      ctx.scale(popScale, popScale);
      ctx.rotate(b.spin);
    }

    ctx.fillStyle = '#FF9F1C';
    ctx.beginPath();
    ctx.arc(0, 0, b.r, 0, Math.PI * 2);
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#1D2D44';
    ctx.stroke();

    if (!adminLite && !IS_IOS) {
      ctx.strokeStyle = '#FFF3B0';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(-b.r * 0.65, 0);
      ctx.lineTo(b.r * 0.65, 0);
      ctx.stroke();
    }

    ctx.restore();
  }

  ctx.restore();
}

function drawCharacter(ent, dt) {
  if (ent.isObserver || ent.isAdmin) return;
  if (!isPrivilegedView() && (ent.eliminated || isRound1Finished(ent))) return;

  const adminLite = isPrivilegedView();

  if (adminLite) {
    ent.rx = ent.x;
    ent.ry = ent.y;
    ent.rz = ent.z || 0;
  } else {
    ent.rx = typeof ent.rx === 'number' ? ent.rx + (ent.x - ent.rx) * Math.min(1, dt * 16) : ent.x;
    ent.ry = typeof ent.ry === 'number' ? ent.ry + (ent.y - ent.ry) * Math.min(1, dt * 16) : ent.y;
    ent.rz = typeof ent.rz === 'number' ? ent.rz + ((ent.z || 0) - ent.rz) * Math.min(1, dt * 20) : (ent.z || 0);
  }

  clampEntityToRound3Bounds(ent, serverState);
  clampEntityToStage4ActiveRing(ent, serverState);

  if (ent.punchProgress > 0) {
    ent.punchProgress = Math.max(0, ent.punchProgress - dt * 3.4);
  }

  const isMe = isPlayerMe(ent);
  if (!isMe && !isRectVisible(ent.rx, ent.ry, 95, 110)) {
    return;
  }

  const speed = Math.hypot(ent.vx || 0, ent.vy || 0);
  const isPunching = !adminLite && (ent.punchProgress > 0.02 || Boolean(ent.punchAnimTimer));
  const isRunning = !adminLite && (speed > 185 || Boolean(ent.dashCooldown && ent.dashCooldown > 1.15));
  const isWalking = !adminLite && speed > 15;

  let animState = 'walk';
  let animFps = 0;

  if (adminLite) {
    animState = 'walk';
    animFps = 0;
  } else if (isPunching) {
    animState = 'punch';
    animFps = 16;
  } else if (isRunning) {
    animState = 'run';
    animFps = 12;
  } else if (isWalking) {
    animState = 'walk';
    animFps = 9;
  } else {
    animState = 'walk';
    animFps = IS_IOS ? 2 : 3;
  }

  if (animFps > 0) {
    ent.animTimer = (ent.animTimer || 0) + dt * animFps;
  }

  let frameIndex = adminLite ? 0 : Math.floor(ent.animTimer);
  if (!adminLite && isPunching && spriteBank.punch.length > 0) {
    const pLen = spriteBank.punch.length;
    const pRatio = 1 - ent.punchProgress;
    frameIndex = Math.min(pLen - 1, Math.floor(pRatio * pLen));
  }

  const pos = toViewPos(ent.rx, ent.ry);
  const bodyY = -ent.rz * 0.85;

  ctx.save();
  ctx.scale(camera.zoom, camera.zoom);
  ctx.translate(pos.vx - camera.x, pos.vy - camera.y);

  const slotIdx = getColorSlotForEntity(ent);
  const palette = getPaletteForSlot(slotIdx);

  if (!adminLite) {
    const shadowScale = Math.max(0.45, 1 - ent.rz / 130);
    ctx.fillStyle = 'rgba(29, 45, 68, 0.28)';
    ctx.beginPath();
    if (IS_IOS) {
      ctx.arc(0, 8, (ent.radius || 22) * 0.72 * shadowScale, 0, Math.PI * 2);
    } else {
      ctx.ellipse(0, 8, (ent.radius || 22) * shadowScale, (ent.radius || 22) * 0.55 * shadowScale, 0, 0, Math.PI * 2);
    }
    ctx.fill();
  }

  if (isMe) {
    const pulse = 1 + Math.sin(animClock * 8) * 0.1;
    ctx.strokeStyle = ent.color || '#FFCA3A';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(0, bodyY + 4, ((ent.radius || 22) + 18) * pulse, 0, Math.PI * 2);
    ctx.stroke();
  }

  const spriteFrame = getColoredSpriteFrame(animState, frameIndex, slotIdx, ent.color);
  const targetHeight = 66;
  const movingLeft = (ent.vx || 0) < -10 || (Math.cos(ent.facing || 0) < -0.25 && (ent.vx || 0) <= 10);
  const dirSign = movingLeft ? -1 : 1;
  const lungeX = isPunching ? Math.sin(ent.punchProgress * Math.PI) * 10 * dirSign : 0;

  if (spriteFrame) {
    const aspect = spriteFrame.width / Math.max(1, spriteFrame.height);
    const drawH = targetHeight;
    const drawW = drawH * aspect;

    ctx.save();
    ctx.translate(lungeX, bodyY - drawH * 0.35);
    if (movingLeft) {
      ctx.scale(-1, 1);
    }
    ctx.drawImage(spriteFrame, -drawW * 0.5, -drawH * 0.5, drawW, drawH);
    ctx.restore();
  } else {
    ctx.fillStyle = ent.color || palette.badge || '#4CC9F0';
    ctx.beginPath();
    ctx.arc(lungeX, bodyY, ent.radius || 22, 0, Math.PI * 2);
    ctx.fill();
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = '#1D2D44';
    ctx.stroke();
  }

  const topHeadY = bodyY - targetHeight * 0.72 - 10;

  if (isMe) {
    const bobArrow = Math.sin(animClock * 7) * 3;
    ctx.fillStyle = ent.color || '#FFCA3A';
    ctx.strokeStyle = '#1D2D44';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(0, topHeadY - 16 + bobArrow);
    ctx.lineTo(-7, topHeadY - 25 + bobArrow);
    ctx.lineTo(7, topHeadY - 25 + bobArrow);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  const suffix = isMe ? ' (KAMU)' : '';
  const slipTag = (!adminLite && ent.slipTimer) ? ' [TERPLESET]' : '';
  const label = `${ent.name}${suffix}${slipTag} · ${ent.score}p`;

  const labelCanvas = getPlayerLabelCanvas(label, isMe, Boolean(!adminLite && ent.slipTimer));
  ctx.drawImage(labelCanvas, -labelCanvas.width * 0.5, topHeadY - 15);

  if (!adminLite && ent.idleWarning) {
    const afkCanvas = getPlayerLabelCanvas('GERAK! AFK!', false, false);
    ctx.drawImage(afkCanvas, -afkCanvas.width * 0.5, topHeadY - 34);
  }

  ctx.restore();
}

function drawPodiumSideWalkers(dt) {
  if (!serverState || serverState.phase !== 'PODIUM') return;
  const standings = serverState.standings || [];
  if (standings.length === 0) return;

  const adminLite = isPrivilegedView();
  const leftEnt = standings[0];
  const rightEnt = standings[1] || standings[0];
  const walkFrame = adminLite ? 0 : Math.floor(animClock * 9);

  const drawSideWalker = (item, xPos, yPos, flipHoriz) => {
    const slotIdx = getColorSlotForEntity(item);
    const frame = getColoredSpriteFrame('walk', walkFrame, slotIdx, item.color);
    const bob = adminLite ? 0 : Math.abs(Math.sin(animClock * 9)) * 4;

    ctx.save();
    ctx.translate(xPos, yPos - bob);

    ctx.fillStyle = 'rgba(29, 45, 68, 0.85)';
    roundRectPath(ctx, -46, 26, 92, 14, 7);
    ctx.fill();

    if (frame) {
      const h = 68;
      const w = h * (frame.width / Math.max(1, frame.height));
      ctx.save();
      if (flipHoriz) ctx.scale(-1, 1);
      ctx.drawImage(frame, -w * 0.5, -h * 0.5, w, h);
      ctx.restore();
    }

    const txtCanvas = getPlayerLabelCanvas(`${item.name} (${item.score}p)`, true, false);
    ctx.drawImage(txtCanvas, -txtCanvas.width * 0.5, -56);
    ctx.restore();
  };

  const baseY = Math.min(canvas.height - 110, Math.max(240, canvas.height * 0.62));
  drawSideWalker(leftEnt, 110, baseY, false);
  drawSideWalker(rightEnt, canvas.width - 110, baseY, true);
}

function updateAndDrawParticles(dt) {
  if (isPrivilegedView()) {
    particles.length = 0;
    return;
  }
  if (particles.length === 0) return;

  applyWorldTransform();
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.vx *= 0.92;
    if (p.gravity) p.vy += p.gravity * dt;
    p.vy *= 0.92;
    p.life -= dt;
    if (p.life <= 0) {
      particles.splice(i, 1);
      continue;
    }
    if (!isRectVisible(p.x, p.y, 30, 30)) continue;

    const pos = toViewPos(p.x, p.y);
    ctx.globalAlpha = Math.max(0, p.life / p.maxLife);
    ctx.fillStyle = p.color;
    if (IS_IOS) {
      ctx.fillRect(pos.vx - p.size * 0.5, pos.vy - p.size * 0.5, p.size, p.size);
    } else {
      ctx.beginPath();
      ctx.arc(pos.vx, pos.vy, p.size, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  for (let i = waterSplashes.length - 1; i >= 0; i--) {
    const ws = waterSplashes[i];
    ws.life -= dt;
    if (ws.life <= 0) {
      waterSplashes.splice(i, 1);
      continue;
    }
    const prog = 1 - ws.life / ws.maxLife;
    const rad = ws.r + (ws.maxR - ws.r) * prog;
    const pos = toViewPos(ws.x, ws.y);
    ctx.save();
    ctx.globalAlpha = Math.max(0, 1 - prog);
    ctx.strokeStyle = '#E0FBFC';
    ctx.lineWidth = 4 * (1 - prog * 0.5);
    ctx.beginPath();
    ctx.ellipse(pos.vx, pos.vy, rad, rad * 0.55, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = '#00BBF9';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.ellipse(pos.vx, pos.vy, rad * 0.65, rad * 0.36, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  for (let i = scoreRings.length - 1; i >= 0; i--) {
    const sr = scoreRings[i];
    sr.life -= dt;
    if (sr.life <= 0) {
      scoreRings.splice(i, 1);
      continue;
    }
    const prog = 1 - sr.life / sr.maxLife;
    const rad = sr.r + (sr.maxR - sr.r) * prog;
    const pos = toViewPos(sr.x, sr.y);
    ctx.save();
    ctx.globalAlpha = Math.max(0, 1 - prog);
    ctx.strokeStyle = sr.color;
    ctx.lineWidth = 6 * (1 - prog * 0.6);
    ctx.beginPath();
    ctx.arc(pos.vx, pos.vy, rad, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  for (let i = floatingTexts.length - 1; i >= 0; i--) {
    const ft = floatingTexts[i];
    ft.life -= dt;
    if (ft.life <= 0) {
      floatingTexts.splice(i, 1);
      continue;
    }
    ft.y += ft.vy * dt;
    ft.vy *= 0.94;
    const prog = 1 - ft.life / ft.maxLife;
    const pop = prog < 0.18 ? 0.6 + (prog / 0.18) * 0.65 : 1.0;
    const pos = toViewPos(ft.x, ft.y);
    ctx.save();
    ctx.globalAlpha = prog > 0.65 ? Math.max(0, (1 - prog) / 0.35) : 1;
    ctx.translate(pos.vx, pos.vy);
    ctx.scale(pop, pop);
    ctx.font = '900 28px Segoe UI, Impact, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 6;
    ctx.strokeStyle = ft.stroke;
    ctx.strokeText(ft.text, 0, 0);
    ctx.fillStyle = ft.color;
    ctx.fillText(ft.text, 0, 0);
    ctx.restore();
  }
  ctx.globalAlpha = 1;
  ctx.restore();
}

function loop(now) {
  const dt = Math.min(0.05, Math.max(0, (now - lastTime) / 1000));
  lastTime = now;
  animClock += dt;

  const adminLite = isPrivilegedView();
  const bounds = getViewBounds();
  const activeZoomBase = getBaseZoom();
  const spectatorZoomBase = getSpectatorZoom();
  const me = adminLite
    ? null
    : (Object.values(renderEntities).find(e => isPlayerMe(e)) ||
      (serverState && serverState.entities ? serverState.entities.find(e => isPlayerMe(e)) : null));

  updatePlayerMarkerBadge(me);
  const holdingEliminatedBanner = updateStageLoadingAndEliminated(dt, me);
  syncMobileControlsVisibility();
  syncLeaveGameButton();

  const isSelfEliminated = Boolean((me && me.eliminated) || (serverState && serverState.myEliminated));
  const isDeadOrFinishedR1 = Boolean(adminLite || isSelfEliminated || (me && isRound1Finished(me)));
  const specTargets = getSpectatableEntities();
  const isSpectatingOpponents = Boolean(
    !isStageLoadingActive() &&
    !holdingEliminatedBanner &&
    isDeadOrFinishedR1 &&
    specTargets.length > 0 &&
    serverState &&
    serverState.phase !== 'PODIUM'
  );

  if (adminLite && fullMapView) {
    if (spectatorBar) spectatorBar.classList.add('hidden');
    const targetZoom = Math.min(canvas.width / bounds.w, canvas.height / bounds.h);
    camera.zoom += (targetZoom - camera.zoom) * Math.min(1, dt * 8);
    const viewW = canvas.width / camera.zoom;
    const viewH = canvas.height / camera.zoom;
    const targetCamX = -(viewW - bounds.w) * 0.5;
    const targetCamY = -(viewH - bounds.h) * 0.5;
    camera.x += (targetCamX - camera.x) * Math.min(1, dt * 8);
    camera.y += (targetCamY - camera.y) * Math.min(1, dt * 8);
  } else {
    const desiredZoom = isSpectatingOpponents ? spectatorZoomBase : activeZoomBase;
    camera.zoom += (desiredZoom - camera.zoom) * Math.min(1, dt * 8);
    const activeZoom = camera.zoom || desiredZoom;
    const viewW = canvas.width / activeZoom;
    const viewH = canvas.height / activeZoom;
    const maxCamX = Math.max(0, bounds.w - viewW);
    const maxCamY = Math.max(0, bounds.h - viewH);

    if (isSpectatingOpponents) {
      if (spectatorBar) spectatorBar.classList.remove('hidden');
      const safeIdx = spectatorIndex % specTargets.length;
      const focusEnt = specTargets[safeIdx];
      if (spectatorLabel) {
        spectatorLabel.textContent = adminLite
          ? `ADMIN PANTAU: ${focusEnt.name} (${safeIdx + 1}/${specTargets.length})`
          : `MENONTON: ${focusEnt.name} (${safeIdx + 1}/${specTargets.length})`;
      }

      const fPos = toViewPos(focusEnt.rx ?? focusEnt.x, focusEnt.ry ?? focusEnt.y);
      const targetCamX = maxCamX > 0 ? Math.max(0, Math.min(maxCamX, fPos.vx - viewW * 0.5)) : -(viewW - bounds.w) * 0.5;
      const targetCamY = maxCamY > 0 ? Math.max(0, Math.min(maxCamY, fPos.vy - viewH * 0.5)) : -(viewH - bounds.h) * 0.5;
      camera.x += (targetCamX - camera.x) * Math.min(1, dt * 9);
      camera.y += (targetCamY - camera.y) * Math.min(1, dt * 9);
    } else {
      if (spectatorBar) spectatorBar.classList.add('hidden');
      const followPos = (me && !me.eliminated && !isRound1Finished(me))
        ? { x: me.rx ?? me.x, y: me.ry ?? me.y }
        : (holdingEliminatedBanner
          ? (me ? { x: me.rx ?? me.x, y: me.ry ?? me.y } : eliminatedBannerState.lastPos)
          : (specTargets[0] ? { x: specTargets[0].rx ?? specTargets[0].x, y: specTargets[0].ry ?? specTargets[0].y } : null));
      if (followPos) {
        const mPos = toViewPos(followPos.x, followPos.y);
        const targetCamX = maxCamX > 0 ? Math.max(0, Math.min(maxCamX, mPos.vx - viewW * 0.45)) : -(viewW - bounds.w) * 0.5;
        const targetCamY = maxCamY > 0 ? Math.max(0, Math.min(maxCamY, mPos.vy - viewH * 0.52)) : -(viewH - bounds.h) * 0.5;
        camera.x += (targetCamX - camera.x) * Math.min(1, dt * 10);
        camera.y += (targetCamY - camera.y) * Math.min(1, dt * 10);
      }
    }
  }

  if (!adminLite && camera.shake > 0) {
    camera.x += (Math.random() - 0.5) * camera.shake;
    camera.y += (Math.random() - 0.5) * camera.shake;
    camera.shake = Math.max(0, camera.shake - dt * 38);
  }

  drawArena();
  drawObstaclesAndBalls(dt);

  const sorted = Object.values(renderEntities)
    .filter(e => !e.isObserver && !e.isAdmin)
    .sort((a, b) => ((a.ry ?? a.y) + (a.rz ?? 0)) - ((b.ry ?? b.y) + (b.rz ?? 0)));
  for (const ent of sorted) {
    drawCharacter(ent, dt);
  }

  updateAndDrawParticles(dt);
  drawCardClueBanner(serverState);
  drawPodiumSideWalkers(dt);
  drawTouchAnalog();
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
