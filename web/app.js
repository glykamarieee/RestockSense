const STORAGE_KEY = 'rs_v4_dispensers';
const LOGS_KEY = 'rs_v4_logs';
const DEMO_KEY = 'rs_v4_global_demo';
const HISTORY_MAX = 50;
const POLL_MS = 100;

let dispensers = [];
let eventLogs = [];
let globalDemo = false;
let globalPaused = false;
let currentView = 'fleet';
let fleetFilter = 'all';
let activeDetailId = null;

// ---------- Initialization & Persistence ----------
function createDefaultDispensers() {
  const isHttps = window.location.protocol === 'https:';
  const defaultUrl = isHttps ? window.location.origin : (localStorage.getItem('rs_url') || window.location.origin);
  const legacyName = localStorage.getItem('rs_soap_itemName') || 'RestockSense Dispenser';
  const legacyFull = parseFloat(localStorage.getItem('rs_soap_fullGrams')) || 500;
  const legacyBottle = parseFloat(localStorage.getItem('rs_soap_bottleGrams')) || 0;
  const legacyHalf = parseFloat(localStorage.getItem('rs_soap_halfPct')) || 50;
  const legacyEmpty = parseFloat(localStorage.getItem('rs_soap_emptyPct')) || 20;

  return [
    {
      id: 'disp-1',
      name: legacyName,
      location: 'Main Dispenser',
      url: defaultUrl,
      fullGrams: legacyFull,
      bottleGrams: legacyBottle,
      halfPct: legacyHalf,
      emptyPct: legacyEmpty,
      simulated: false,
      simWeight: 420,
      telemetry: makeEmptyTelemetry()
    }
  ];
}

function makeEmptyTelemetry() {
  return {
    online: false,
    hx711Ready: false,
    weightGrams: 0,
    raw: 0,
    calibrationFactor: -7050,
    ssid: '--',
    ip: '--',
    lastUpdated: null,
    lastStatus: null,
    failCount: 0,
    history: []
  };
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      dispensers = parsed.map(d => ({ ...d, telemetry: makeEmptyTelemetry() }));
    } else {
      dispensers = createDefaultDispensers();
      saveDispensers();
    }
  } catch {
    dispensers = createDefaultDispensers();
  }

  try {
    eventLogs = JSON.parse(localStorage.getItem(LOGS_KEY) || '[]');
  } catch {
    eventLogs = [];
  }

  globalDemo = localStorage.getItem(DEMO_KEY) === 'true';
  document.getElementById('demoModeToggle').checked = globalDemo;

  if (dispensers.length > 0) {
    activeDetailId = dispensers[0].id;
  }
}

function saveDispensers() {
  const serializable = dispensers.map(({ telemetry, ...rest }) => rest);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(serializable));
}

function saveLogs() {
  localStorage.setItem(LOGS_KEY, JSON.stringify(eventLogs.slice(0, 150)));
}

function addLog(type, dispenserName, message) {
  eventLogs.unshift({
    id: Date.now() + Math.random().toString(16).slice(2, 6),
    time: new Date().toLocaleTimeString(),
    iso: new Date().toISOString(),
    type,
    dispenserName,
    message
  });
  if (eventLogs.length > 150) eventLogs.length = 150;
  saveLogs();
  renderAlertsView();
}

const LEVEL_TIERS = [
  { min: 95, label: 'FULL', desc: '100% — Full' },
  { min: 85, label: 'ALMOST FULL', desc: '~90% — Almost full' },
  { min: 75, label: 'MOSTLY FULL', desc: '~80% — Mostly full' },
  { min: 65, label: 'WELL STOCKED', desc: '~70% — Well stocked' },
  { min: 55, label: 'ABOVE HALF', desc: '~60% — Above half' },
  { min: 45, label: 'HALF FULL', desc: '~50% — Half full' },
  { min: 35, label: 'BELOW HALF', desc: '~40% — Below half' },
  { min: 25, label: 'GETTING LOW', desc: '~30% — Getting low' },
  { min: 15, label: 'NEED REFILL', desc: '~20% — Need refill' },
  { min: 5, label: 'REALLY NEEDS A REFILL', desc: '~10% — Really needs a refill' },
  { min: 0, label: 'REFILL NOW', desc: '0% — Refill now' }
];

function getGranularTier(pct) {
  return LEVEL_TIERS.find(tier => pct >= tier.min) || LEVEL_TIERS[LEVEL_TIERS.length - 1];
}

// ---------- Computed Metrics ----------
function getDispenserMetrics(d) {
  const t = d.telemetry;
  const full = Math.max(1, Number(d.fullGrams) || 500);
  const bottle = Math.max(0, Number(d.bottleGrams) || 0);
  const capacity = Math.max(1, full - bottle);
  const halfThreshold = Number(d.halfPct) || 50;
  const emptyThreshold = Number(d.emptyPct) || 20;

  const netSoap = Math.max(0, t.weightGrams - bottle);
  const pct = Math.min(100, Math.max(0, Math.round((netSoap / capacity) * 100)));

  let status = 'offline';
  let label = 'OFFLINE';
  let color = '#9AA3A0';
  let desc = 'Device unreachable';

  if (t.online && !t.hx711Ready) {
    status = 'error';
    label = 'SENSOR ERROR';
    color = '#E5654B';
    desc = 'HX711 not detected — check wiring';
  } else if (t.online) {
    const tier = getGranularTier(pct);
    label = tier.label;
    desc = pct <= emptyThreshold ? `${tier.desc} (LOW SUPPLY ≤ ${emptyThreshold}%)` : tier.desc;

    if (pct <= emptyThreshold) {
      status = 'empty';
      color = '#E5654B';
    } else if (pct <= halfThreshold) {
      status = 'half';
      color = '#E8A33D';
    } else {
      status = 'full';
      color = '#3BAA6E';
    }
  }

  return { netSoap, pct, status, label, color, desc };
}

let isPolling = false;

// ---------- Polling & Simulation ----------
async function pollAllDispensers() {
  if (globalPaused || isPolling) return;
  isPolling = true;
  try {
    await Promise.all(dispensers.map(d => pollSingleDispenser(d.id, true)));
    renderAll();
  } finally {
    isPolling = false;
  }
}

async function pollSingleDispenser(id, skipRender = false) {
  const d = dispensers.find(item => item.id === id);
  if (!d) return;

  const isSim = globalDemo || d.simulated;
  const prevStatus = d.telemetry.lastStatus;

  if (isSim) {
    // Gentle simulated soap usage + micro-jitter
    if (Math.random() < 0.04 && d.simWeight > d.bottleGrams + 5) {
      d.simWeight = Math.max(d.bottleGrams, d.simWeight - (1.5 + Math.random() * 2.5));
    }
    const noise = (Math.random() - 0.5) * 0.4;
    d.telemetry.online = true;
    d.telemetry.hx711Ready = true;
    d.telemetry.weightGrams = Math.max(0, d.simWeight + noise);
    d.telemetry.raw = Math.round(d.telemetry.weightGrams * -70.5);
    d.telemetry.calibrationFactor = -7050.0;
    d.telemetry.ssid = 'RestockSense-Demo';
    d.telemetry.ip = d.url.replace(/^https?:\/\//, '');
    d.telemetry.lastUpdated = Date.now();
  } else {
    const base = (d.url || '').trim().replace(/\/+$/, '');
    const isCloud = !base || base === window.location.origin || base === 'cloud';
    const dataUrl = isCloud ? '/api/data' : (base + '/data');
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), isCloud ? 5000 : 1500);
      const res = await fetch(dataUrl, { cache: 'no-store', signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();

      const isOnline = isCloud ? Boolean(data.online) : true;
      d.telemetry.failCount = isOnline ? 0 : (d.telemetry.failCount + 1);
      d.telemetry.online = isOnline;
      d.telemetry.hx711Ready = isOnline ? Boolean(data.hx711Ready) : false;
      d.telemetry.weightGrams = Number(data.weightGrams || 0);
      d.telemetry.raw = data.raw ?? 0;
      d.telemetry.calibrationFactor = data.calibrationFactor ?? -7050;
      d.telemetry.ssid = data.ssid || '--';
      d.telemetry.ip = data.ip || base || '--';
      d.telemetry.lastUpdated = Date.now();
    } catch {
      d.telemetry.failCount = (d.telemetry.failCount || 0) + 1;
      if (d.telemetry.failCount >= 3) {
        d.telemetry.online = false;
        d.telemetry.hx711Ready = false;
      }
    }
  }

  const m = getDispenserMetrics(d);
  if (d.telemetry.online && d.telemetry.hx711Ready) {
    d.telemetry.history.push(m.netSoap);
    if (d.telemetry.history.length > HISTORY_MAX) d.telemetry.history.shift();
  }

  if (prevStatus && prevStatus !== m.status) {
    if (m.status === 'error') {
      addLog('offline', d.name, 'HX711 sensor communication error — check wiring.');
    } else if (m.status === 'empty') {
      addLog('empty', d.name, `LOW SUPPLY: Dropped to ${m.pct}% (${m.netSoap.toFixed(1)} g). Refill needed.`);
    } else if (m.status === 'half' && prevStatus === 'full') {
      addLog('half', d.name, `Reached HALF threshold (${m.pct}%, ${m.netSoap.toFixed(1)} g).`);
    } else if (m.status === 'offline') {
      addLog('offline', d.name, `Device went OFFLINE (${d.url}).`);
    }
  }
  d.telemetry.lastStatus = m.status;

  if (!skipRender) renderAll();
}

// ---------- Navigation ----------
const VIEW_META = {
  fleet: ['Fleet Overview', 'Real-time handsoap levels across all monitored dispensers'],
  detail: ['Live Dispenser', 'High-frequency telemetry, thresholds, and bottle configuration'],
  alerts: ['Restock Alerts', 'Actionable refill queue and facility restock history'],
  calibrate: ['Calibration & Setup', 'HX711 load cell calibration wizard and ESP32 reference']
};

function switchView(view) {
  currentView = view;
  document.querySelectorAll('.view').forEach(el => el.classList.remove('active'));
  document.getElementById('view-' + view).classList.add('active');

  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === view);
  });

  const [title, sub] = VIEW_META[view];
  document.getElementById('pageTitle').textContent = title;
  document.getElementById('pageSubtitle').textContent = sub;
  document.getElementById('sidebar').classList.remove('open');

  renderAll();
  if (view === 'fleet') requestAnimationFrame(positionTabInk);
}

function toggleSidebar() {
  document.getElementById('sidebar').classList.toggle('open');
}

function toggleGlobalDemo(checked) {
  globalDemo = checked;
  localStorage.setItem(DEMO_KEY, String(checked));
  addLog('info', 'System', checked ? 'Global Demo Simulation enabled.' : 'Global Demo Simulation disabled.');
  pollAllDispensers();
}

function toggleGlobalPause() {
  globalPaused = !globalPaused;
  document.getElementById('globalPauseBtn').textContent = globalPaused ? 'Resume' : 'Pause';
  toast(globalPaused ? 'Live updates paused' : 'Live updates resumed');
  document.getElementById('pollingDot').className = globalPaused ? 'dot warn' : 'dot ok';
  document.getElementById('pollingText').textContent = globalPaused ? 'Paused' : `Polling ${POLL_MS}ms`;
  if (!globalPaused) pollAllDispensers();
}

// ---------- Motion helpers ----------
const REDUCED_MOTION = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const tweening = new Set();
let tweenFrame = null;

// Smoothly roll a number toward its latest target. Readings arrive every 100ms,
// so this eases continuously instead of restarting a fixed-length tween.
function setNum(el, value, decimals = 0, suffix = '') {
  if (!el) return;
  if (value == null || !Number.isFinite(value)) {
    tweening.delete(el);
    el._cur = undefined;
    el.textContent = '--';
    return;
  }
  el._target = value;
  el._dec = decimals;
  el._suffix = suffix;
  if (el._cur === undefined || REDUCED_MOTION) {
    el._cur = value;
    el.textContent = value.toFixed(decimals) + suffix;
    return;
  }
  tweening.add(el);
  if (!tweenFrame) tweenFrame = requestAnimationFrame(stepTweens);
}

function stepTweens() {
  tweenFrame = null;
  tweening.forEach(el => {
    const diff = el._target - el._cur;
    const snap = Math.pow(10, -el._dec) / 2;
    if (Math.abs(diff) <= snap) {
      el._cur = el._target;
      tweening.delete(el);
    } else {
      el._cur += diff * 0.16;
    }
    el.textContent = el._cur.toFixed(el._dec) + el._suffix;
  });
  if (tweening.size) tweenFrame = requestAnimationFrame(stepTweens);
}

function replay(el, cls) {
  if (!el || REDUCED_MOTION) return;
  el.classList.remove(cls);
  void el.getBoundingClientRect();
  el.classList.add(cls);
}

function toast(message, kind = 'ok') {
  const stack = document.getElementById('toastStack');
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.innerHTML = `<svg class="ic"><use href="#${kind === 'err' ? 'i-x' : 'i-check'}"/></svg><span></span>`;
  t.querySelector('span').textContent = message;
  stack.appendChild(t);
  setTimeout(() => {
    t.classList.add('out');
    setTimeout(() => t.remove(), 320);
  }, 2600);
}

const STATUS_ICONS = {
  full: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  half: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="7.5"/><path d="M12 4.5v15" /><path d="M12 12h7.5"/></svg>',
  empty: '<svg viewBox="0 0 24 24"><path d="M12 4.5L21 19.5H3z"/><path d="M12 10.5v4M12 17.2v.1"/></svg>',
  error: '<svg viewBox="0 0 24 24"><rect x="6.5" y="6.5" width="11" height="11" rx="2"/><path d="M10 10l4 4M14 10l-4 4"/></svg>',
  offline: '<svg viewBox="0 0 24 24"><path d="M3.5 9.5a12 12 0 0 1 17 0M9.5 16a3.4 3.4 0 0 1 5 0M4 4l16 16"/></svg>'
};

function badgeHtml(m) {
  return `${STATUS_ICONS[m.status] || ''}<span>${escapeHtml(m.label)}</span>`;
}

function setBadge(el, m) {
  const key = m.status + '|' + m.label;
  if (el._key === key) return;
  el._key = key;
  el.className = `level-badge level-${m.status}`;
  el.innerHTML = badgeHtml(m);
}

// Bottle body spans y=38..148 (110 units). The level group's origin sits on the soap surface.
function levelY(m, valid) {
  if (!valid) return 156;
  return 148 - (m.pct / 100) * 110;
}

const WAVE_D = 'M-14 0q8-3.5 16 0t16 0t16 0t16 0t16 0t16 0t16 0t16 0t16 0t16 0V130H-14z';

function bottleSvg(clipId) {
  return `
    <svg class="bottle dc-bottle" viewBox="0 0 100 160" aria-hidden="true">
      <defs><clipPath id="${clipId}"><rect x="18" y="38" width="64" height="110" rx="16"/></clipPath></defs>
      <path class="b-pump" d="M50 24V12h24a3 3 0 0 1 3 3v3M42 12h8"/>
      <rect class="b-neck" x="40" y="24" width="20" height="14" rx="3"/>
      <rect class="b-glass" x="18" y="38" width="64" height="110" rx="16"/>
      <g clip-path="url(#${clipId})">
        <g class="b-level" style="transform: translateY(156px)">
          <g class="b-slosh">
            <path class="wave wave-back" d="${WAVE_D}"/>
            <path class="wave wave-front" d="${WAVE_D}"/>
            <circle class="bubble" cx="34" cy="70" r="2.4"/>
            <circle class="bubble" cx="52" cy="80" r="1.7"/>
            <circle class="bubble" cx="64" cy="66" r="2.8"/>
            <circle class="bubble" cx="43" cy="90" r="1.5"/>
            <circle class="bubble" cx="58" cy="96" r="2"/>
          </g>
        </g>
      </g>
      <path class="b-shine" d="M28 54v58"/>
      <path class="b-ticks" d="M74 120.5h6M74 93h6M74 65.5h6"/>
      <rect class="b-outline" x="18" y="38" width="64" height="110" rx="16"/>
    </svg>`;
}

// Shared visual update for any bottle + its card wrapper.
function updateBottle(wrap, levelEl, sloshEl, d, m, valid) {
  wrap.style.setProperty('--lvl', m.color);
  wrap.classList.toggle('is-offline', !d.telemetry.online);
  ['full', 'half', 'empty', 'error', 'offline'].forEach(s => wrap.classList.toggle('st-' + s, m.status === s));
  levelEl.style.transform = `translateY(${levelY(m, valid).toFixed(1)}px)`;

  const prevPct = wrap._pct;
  const pct = valid ? m.pct : null;
  if (prevPct != null && pct != null && Math.abs(pct - prevPct) >= 2) replay(sloshEl, 'go');
  wrap._pct = pct;

  const prevStatus = wrap._status;
  if (prevStatus && prevStatus !== m.status && m.status === 'empty') replay(wrap, 'nudge');
  wrap._status = m.status;
}

const EMPTY_ART = {
  search: `<svg viewBox="0 0 64 64"><circle cx="28" cy="28" r="14"/><path d="M38.5 38.5L50 50"/><path class="accent" d="M21 29c2.4-2 4.6-2 7 0s4.6 2 7 0"/></svg>`,
  happy: `<svg viewBox="0 0 64 64"><path d="M26 14V8h12M22 8h4"/><path d="M24 18v-4h12v4M22 18h20a5 5 0 0 1 5 5v26a7 7 0 0 1-7 7H24a7 7 0 0 1-7-7V23a5 5 0 0 1 5-5z"/><path class="accent" d="M17 30c4-3 8-3 12 0s8 3 12 0s5-2 6-1"/><path class="accent" d="M27 42c2.5 2.5 7.5 2.5 10 0"/></svg>`,
  quiet: `<svg viewBox="0 0 64 64"><path d="M14 46V22a4 4 0 0 1 4-4h28a4 4 0 0 1 4 4v24"/><path d="M10 46h44"/><path class="accent" d="M22 30h20M22 37h12"/></svg>`
};

function emptyState(art, title, text) {
  return `<div class="empty-state">${EMPTY_ART[art]}<div><strong>${title}</strong>${text}</div></div>`;
}

function setHtmlIfChanged(el, html) {
  if (el._html === html) return;
  el._html = html;
  el.innerHTML = html;
}

// ---------- Renderers ----------
function renderAll() {
  renderKpis();
  renderFleet();
  renderDetailSelectors();
  if (currentView === 'detail') renderDetailView();
  if (currentView === 'alerts') renderAlertsView();
  if (currentView === 'calibrate') updateCalPreview();
}

function renderKpis() {
  let online = 0, empty = 0, half = 0, full = 0;
  dispensers.forEach(d => {
    const m = getDispenserMetrics(d);
    if (d.telemetry.online) online++;
    if (m.status === 'empty') empty++;
    else if (m.status === 'half') half++;
    else if (m.status === 'full') full++;
  });

  setNum(document.getElementById('kpiTotal'), dispensers.length);
  document.getElementById('kpiOnlineMeta').textContent = `${online} online`;
  const emptyEl = document.getElementById('kpiEmpty');
  setNum(emptyEl, empty);
  emptyEl.classList.toggle('has', empty > 0);
  setNum(document.getElementById('kpiHalf'), half);
  setNum(document.getElementById('kpiFull'), full);

  const alertCount = empty + half;
  const badge = document.getElementById('alertNavBadge');
  if (badge.textContent !== String(alertCount)) badge.textContent = alertCount;
  badge.hidden = alertCount === 0;
}

function setFleetFilter(filter) {
  fleetFilter = filter;
  document.querySelectorAll('.filter-tab').forEach(b => {
    b.classList.toggle('active', b.dataset.filter === filter);
  });
  positionTabInk();
  renderFleet();
}

function positionTabInk() {
  const active = document.querySelector('.filter-tab.active');
  const ink = document.getElementById('tabInk');
  if (!active || !ink || !active.offsetWidth) return;
  ink.style.width = active.offsetWidth - 16 + 'px';
  ink.style.transform = `translateX(${active.offsetLeft + 8}px)`;
}

// Restock-worthy dispensers float to the top.
const STATUS_ORDER = { empty: 0, error: 1, half: 2, offline: 3, full: 4 };
const cardEls = new Map();

function buildCard(d, index) {
  const el = document.createElement('article');
  el.className = 'dispenser-card enter';
  el.style.animationDelay = `${index * 40}ms`;
  el.addEventListener('animationend', e => {
    if (e.target !== el) return;
    el.classList.remove('enter', 'nudge');
    el.style.animationDelay = '';
  });
  el.innerHTML = `
    <div class="dc-top">
      <div>
        <div class="dc-name"></div>
        <div class="dc-loc"></div>
      </div>
      <span class="level-badge"></span>
    </div>
    <div class="dc-body">
      ${bottleSvg('clip-' + d.id)}
      <div class="dc-metrics">
        <div class="dc-pct"><span class="pct-num">--</span><small>%</small></div>
        <div class="dc-grams"><b class="g-num">--</b> <span>g left</span></div>
        <div class="dc-sub"><span class="dot"></span><span class="conn"></span><span class="url"></span></div>
      </div>
    </div>
    <div class="dc-actions">
      <button class="btn-ghost btn-sm" data-act="inspect">Inspect<svg class="ic"><use href="#i-arrow"/></svg></button>
      <button class="btn-primary btn-sm" data-act="restock"><svg class="ic"><use href="#i-check"/></svg>Restocked</button>
    </div>`;
  el.querySelector('[data-act="inspect"]').addEventListener('click', () => inspectDispenser(el._id));
  el.querySelector('[data-act="restock"]').addEventListener('click', () => markRestocked(el._id));
  el._id = d.id;
  el._refs = {
    name: el.querySelector('.dc-name'),
    loc: el.querySelector('.dc-loc'),
    badge: el.querySelector('.level-badge'),
    level: el.querySelector('.b-level'),
    slosh: el.querySelector('.b-slosh'),
    pct: el.querySelector('.pct-num'),
    grams: el.querySelector('.g-num'),
    dot: el.querySelector('.dc-sub .dot'),
    conn: el.querySelector('.dc-sub .conn'),
    url: el.querySelector('.dc-sub .url')
  };
  return el;
}

function updateCard(el, d, m) {
  const r = el._refs;
  const t = d.telemetry;
  const isSim = globalDemo || d.simulated;
  const valid = t.online && t.hx711Ready;

  if (r.name.textContent !== d.name) r.name.textContent = d.name;
  const loc = d.location || 'Unassigned';
  if (r.loc.textContent !== loc) r.loc.textContent = loc;
  setBadge(r.badge, m);
  updateBottle(el, r.level, r.slosh, d, m, valid);

  setNum(r.pct, valid ? m.pct : null, 0);
  setNum(r.grams, valid ? m.netSoap : null, 1);

  const dotCls = !t.online ? 'dot err' : (isSim ? 'dot demo' : 'dot ok');
  if (r.dot.className !== dotCls) r.dot.className = dotCls;
  const conn = !t.online ? 'Offline ·' : (isSim ? 'Demo ·' : 'Live ·');
  if (r.conn.textContent !== conn) r.conn.textContent = conn;
  const url = (d.url || '').replace(/^https?:\/\//, '') || 'cloud';
  if (r.url.textContent !== url) r.url.textContent = url;
}

function renderFleet() {
  const grid = document.getElementById('fleetGrid');
  const query = (document.getElementById('fleetSearch').value || '').trim().toLowerCase();

  const rows = dispensers
    .map((d, i) => ({ d, m: getDispenserMetrics(d), i }))
    .filter(({ d, m }) => {
      if (fleetFilter !== 'all' && m.status !== fleetFilter) return false;
      if (query) {
        const hay = `${d.name} ${d.location} ${d.url}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    })
    .sort((a, b) => (STATUS_ORDER[a.m.status] - STATUS_ORDER[b.m.status]) || (a.i - b.i));

  if (rows.length === 0) {
    cardEls.clear();
    const html = query
      ? emptyState('search', 'Nothing by that name', 'Try a different word, or clear the search.')
      : fleetFilter === 'all'
        ? emptyState('quiet', 'No dispensers yet', 'Add one to start watching its soap level.')
        : emptyState('happy', 'Nothing here', `No dispensers are ${fleetFilter} right now.`);
    setHtmlIfChanged(grid, html);
    return;
  }

  if (grid._html) {
    grid._html = null;
    grid.innerHTML = '';
  }

  const keep = new Set(rows.map(r => r.d.id));
  cardEls.forEach((el, id) => {
    if (!keep.has(id)) {
      el.remove();
      cardEls.delete(id);
    }
  });

  let fresh = 0;
  rows.forEach(({ d, m }) => {
    let el = cardEls.get(d.id);
    if (!el) {
      el = buildCard(d, fresh++);
      cardEls.set(d.id, el);
    }
    updateCard(el, d, m);
  });

  // Re-append only when the order actually changed: moving nodes restarts their animations.
  const current = Array.from(grid.children);
  const wanted = rows.map(r => cardEls.get(r.d.id));
  const same = current.length === wanted.length && current.every((el, i) => el === wanted[i]);
  if (!same) wanted.forEach(el => grid.appendChild(el));
}

function inspectDispenser(id) {
  activeDetailId = id;
  switchView('detail');
}

function renderDetailSelectors() {
  const detailSel = document.getElementById('detailSelect');
  const calSel = document.getElementById('calSelect');

  const opts = dispensers.map(d => `<option value="${d.id}">${escapeHtml(d.name)}</option>`).join('');
  if (detailSel._opts !== opts) { detailSel._opts = opts; detailSel.innerHTML = opts; }
  if (calSel._opts !== opts) {
    const keepVal = calSel.value;
    calSel._opts = opts;
    calSel.innerHTML = opts;
    if (keepVal && dispensers.some(d => d.id === keepVal)) calSel.value = keepVal;
  }

  if (activeDetailId && dispensers.some(d => d.id === activeDetailId)) {
    if (detailSel.value !== activeDetailId) detailSel.value = activeDetailId;
  } else if (dispensers.length > 0) {
    activeDetailId = dispensers[0].id;
    detailSel.value = activeDetailId;
  }
}

function selectDetailDispenser(id) {
  activeDetailId = id;
  const hero = document.getElementById('detailHero');
  hero._pct = undefined;
  hero._status = undefined;
  populateDetailConfigForm();
  renderDetailView();
}

function populateDetailConfigForm() {
  const d = dispensers.find(item => item.id === activeDetailId);
  if (!d) return;
  document.getElementById('cfgName').value = d.name;
  document.getElementById('cfgLocation').value = d.location || '';
  document.getElementById('cfgUrl').value = d.url || '';
  document.getElementById('cfgFullGrams').value = d.fullGrams;
  document.getElementById('cfgBottleGrams').value = d.bottleGrams;
  document.getElementById('cfgHalfPct').value = d.halfPct;
  document.getElementById('cfgEmptyPct').value = d.emptyPct;
  document.getElementById('cfgSimulated').checked = Boolean(d.simulated);
}

function saveDetailConfig() {
  const d = dispensers.find(item => item.id === activeDetailId);
  if (!d) return;
  d.name = document.getElementById('cfgName').value || 'Handsoap Dispenser';
  d.location = document.getElementById('cfgLocation').value || '';
  d.url = document.getElementById('cfgUrl').value.trim();
  d.fullGrams = Math.max(1, parseFloat(document.getElementById('cfgFullGrams').value) || 500);
  d.bottleGrams = Math.max(0, parseFloat(document.getElementById('cfgBottleGrams').value) || 0);
  d.halfPct = Math.min(99, Math.max(1, parseFloat(document.getElementById('cfgHalfPct').value) || 50));
  d.emptyPct = Math.min(98, Math.max(0, parseFloat(document.getElementById('cfgEmptyPct').value) || 15));
  d.simulated = document.getElementById('cfgSimulated').checked;
  saveDispensers();
  renderDetailSelectors();
  renderDetailView();
}

function setText(id, value) {
  const el = document.getElementById(id);
  const v = String(value);
  if (el.textContent !== v) el.textContent = v;
}

function renderDetailView() {
  const d = dispensers.find(item => item.id === activeDetailId);
  if (!d) return;

  // Keep config inputs in sync unless the user is typing in them
  if (document.activeElement?.closest('#view-detail .form-grid') == null) {
    populateDetailConfigForm();
  }

  const m = getDispenserMetrics(d);
  const t = d.telemetry;
  const isSim = globalDemo || d.simulated;
  const base = (d.url || '').trim().replace(/\/+$/, '');

  setText('dName', d.name);
  setText('dLocation', d.location ? `· ${d.location}` : '');
  setText('dModeTag', isSim ? 'Demo' : 'Live ESP32');
  document.getElementById('simUseBtn').disabled = !isSim;

  document.getElementById('dWifiLink').href = base + '/wifi';
  document.getElementById('dRawLink').href = base + '/data';

  const connDot = document.getElementById('dConnDot');
  if (t.online) {
    connDot.className = isSim ? 'dot demo' : 'dot ok';
    setText('dConnText', isSim ? 'Simulated' : `Online · ${t.ip}`);
  } else {
    connDot.className = 'dot err';
    setText('dConnText', "Can't reach it");
  }

  document.getElementById('dHxDot').className = t.hx711Ready ? 'dot ok' : 'dot warn';
  setText('dHxText', t.hx711Ready ? 'HX711 ready' : 'HX711 not ready');

  const validReading = t.online && t.hx711Ready;
  setNum(document.getElementById('dNetGrams'), validReading ? m.netSoap : null, 1);
  setNum(document.getElementById('dTotalGrams'), validReading ? t.weightGrams : null, 1, ' g');
  setText('dRawVal', validReading ? t.raw : '--');
  setText('dCalFactor', t.online ? t.calibrationFactor : '--');
  setNum(document.getElementById('dBottlePct'), validReading ? m.pct : null, 0, '%');

  updateBottle(
    document.getElementById('detailHero'),
    document.getElementById('dSoapLiquid'),
    document.getElementById('dSlosh'),
    d, m, validReading
  );

  const bar = document.getElementById('dSoapBar');
  bar.style.width = (validReading ? m.pct : 0) + '%';
  bar.style.background = m.color;

  setBadge(document.getElementById('dLevelBadge'), m);

  setText('dLblEmpty', d.emptyPct);
  setText('dLblHalfLow', d.emptyPct);
  setText('dLblHalfHigh', d.halfPct);
  setText('dLblFull', d.halfPct);
  setText('dNetInfo', `Wi-Fi: ${t.ssid} · IP: ${t.ip}`);

  renderDetailChart(t.history, m.color);
}

function renderDetailChart(history, strokeColor) {
  const line = document.getElementById('dChartLine');
  const area = document.getElementById('dChartArea');
  document.querySelector('.chart-wrap').style.color = strokeColor || '#14B8A6';
  if (!history || history.length < 2) {
    line.setAttribute('points', '0,145 800,145');
    area.setAttribute('points', '0,145 800,145');
    return;
  }
  const minVal = Math.min(...history, 0);
  const maxVal = Math.max(...history, 10);
  const span = Math.max(1, maxVal - minVal);
  const pts = history.map((v, i) => {
    const x = (i / (HISTORY_MAX - 1)) * 800;
    const y = 145 - ((v - minVal) / span) * 125;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const lastX = (((history.length - 1) / (HISTORY_MAX - 1)) * 800).toFixed(1);
  line.setAttribute('stroke', strokeColor || '#14B8A6');
  line.setAttribute('points', pts.join(' '));
  area.setAttribute('points', `0,145 ${pts.join(' ')} ${lastX},145`);
}

function renderAlertsView() {
  const queueEl = document.getElementById('restockQueue');
  const queueItems = dispensers
    .map(d => ({ d, m: getDispenserMetrics(d) }))
    .filter(({ m }) => m.status === 'empty' || m.status === 'half' || m.status === 'offline' || m.status === 'error')
    .sort((a, b) => STATUS_ORDER[a.m.status] - STATUS_ORDER[b.m.status]);

  setText('queueCount', `${queueItems.length} ${queueItems.length === 1 ? 'item' : 'items'}`);

  if (queueItems.length === 0) {
    setHtmlIfChanged(queueEl, emptyState('happy', 'All stocked up', 'Every dispenser has plenty of soap.'));
  } else {
    setHtmlIfChanged(queueEl, queueItems.map(({ d, m }) => {
      const reachable = m.status !== 'offline';
      return `
      <div class="queue-item">
        <div>
          <div class="q-name">${escapeHtml(d.name)}</div>
          <div class="q-desc">${escapeHtml(d.location || 'Unassigned')} · ${reachable ? `${m.pct}% left` : "can't reach it, check its Wi-Fi"}</div>
          ${reachable ? `<div class="q-meter"><i style="width:${m.pct}%;background:${m.color}"></i></div>` : ''}
        </div>
        <div class="inline-btns">
          <span class="level-badge level-${m.status}">${badgeHtml(m)}</span>
          <button class="btn-primary btn-sm" onclick="markRestocked('${d.id}')">Restock</button>
        </div>
      </div>`;
    }).join(''));
  }

  const logEl = document.getElementById('eventLogList');
  if (eventLogs.length === 0) {
    setHtmlIfChanged(logEl, emptyState('quiet', 'Quiet so far', 'Refills and alerts will show up here as they happen.'));
  } else {
    setHtmlIfChanged(logEl, eventLogs.map(log => `
      <div class="log-item t-${escapeHtml(log.type)}">
        <div>
          <div class="log-name">${escapeHtml(log.dispenserName)}</div>
          <div class="log-msg">${escapeHtml(log.message)}</div>
        </div>
        <span class="log-time">${escapeHtml(log.time)}</span>
      </div>`).join(''));
  }
}

// ---------- Actions ----------
async function fetchCloudLogs() {
  try {
    const res = await fetch('/api/logs', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    if (Array.isArray(data.logs) && data.logs.length > 0) {
      eventLogs = data.logs;
      saveLogs();
      renderAlertsView();
    }
  } catch {}
}

async function markRestocked(id) {
  const d = dispensers.find(item => item.id === id);
  if (!d) return;
  if (globalDemo || d.simulated) {
    d.simWeight = Math.max(d.bottleGrams, d.fullGrams);
  }
  const msg = `Staff confirmed refill (full dispenser weight: ${d.fullGrams} g).`;
  addLog('restocked', d.name, msg);
  toast(`${d.name} marked as restocked`);
  try {
    await fetch('/api/restock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dispenserName: d.name,
        eventType: 'restocked',
        message: msg
      })
    });
  } catch {}
  pollSingleDispenser(id);
}

function simulateDispense(id) {
  const d = dispensers.find(item => item.id === id);
  if (!d) return;
  d.simWeight = Math.max(d.bottleGrams, d.simWeight - 15);
  pollSingleDispenser(id);
}

async function tareActiveDispenser() {
  const d = dispensers.find(item => item.id === activeDetailId);
  if (!d) return;
  const msg = document.getElementById('dActionMsg');
  const btn = document.getElementById('dTareBtn');
  btn.disabled = true;
  msg.className = 'notice';
  msg.textContent = 'Sending tare command...';

  if (globalDemo || d.simulated) {
    d.simWeight = 0;
    msg.className = 'notice ok';
    msg.textContent = 'Simulated scale tared to 0.0 g.';
    addLog('info', d.name, 'Scale tared (Demo mode).');
    await pollSingleDispenser(d.id);
    btn.disabled = false;
    return;
  }

  try {
    const base = (d.url || '').trim().replace(/\/+$/, '');
    const isCloud = !base || base === window.location.origin || base === 'cloud';
    const tareUrl = isCloud ? '/api/tare' : (base + '/tare');
    const res = await fetch(tareUrl, { method: 'POST' });
    const j = await res.json();
    msg.className = j.success ? 'notice ok' : 'notice err';
    msg.textContent = j.message || (j.success ? 'Scale tared.' : 'Tare failed.');
    if (j.success) addLog('info', d.name, isCloud ? 'Tare command queued via cloud.' : 'Scale tared via ESP32.');
    await pollSingleDispenser(d.id);
  } catch {
    msg.className = 'notice err';
    msg.textContent = 'Could not reach ESP32 to tare.';
  }
  btn.disabled = false;
}

// ---------- Calibration Wizard ----------
function updateCalPreview() {
  const id = document.getElementById('calSelect').value || activeDetailId;
  const d = dispensers.find(item => item.id === id);
  if (!d) return;
  document.getElementById('calLiveWeight').textContent = d.telemetry.online ? `${d.telemetry.weightGrams.toFixed(1)} g` : '-- g';
  document.getElementById('calLiveRaw').textContent = d.telemetry.online ? d.telemetry.raw : '--';
  document.getElementById('calLiveFactor').textContent = d.telemetry.online ? d.telemetry.calibrationFactor : '--';
}

async function runCalTare() {
  const id = document.getElementById('calSelect').value;
  const d = dispensers.find(item => item.id === id);
  const msg = document.getElementById('calMsg');
  if (!d) return;

  if (globalDemo || d.simulated) {
    d.simWeight = 0;
    msg.className = 'notice ok';
    msg.textContent = 'Demo scale tared. Place known weight for Step 2.';
    pollSingleDispenser(id);
    return;
  }

  try {
    msg.className = 'notice';
    msg.textContent = 'Taring ESP32 load cell...';
    const base = (d.url || '').trim().replace(/\/+$/, '');
    const isCloud = !base || base === window.location.origin || base === 'cloud';
    const tareUrl = isCloud ? '/api/tare' : (base + '/tare');
    const res = await fetch(tareUrl, { method: 'POST' });
    const j = await res.json();
    msg.className = j.success ? 'notice ok' : 'notice err';
    msg.textContent = j.message || 'Done';
    pollSingleDispenser(id);
  } catch {
    msg.className = 'notice err';
    msg.textContent = 'Failed to reach ESP32 for /tare.';
  }
}

async function runCalibrate() {
  const id = document.getElementById('calSelect').value;
  const d = dispensers.find(item => item.id === id);
  const grams = parseFloat(document.getElementById('calKnownGrams').value);
  const msg = document.getElementById('calMsg');
  if (!d || !(grams > 0)) {
    msg.className = 'notice err';
    msg.textContent = 'Enter a valid known weight (> 0 g).';
    return;
  }

  if (globalDemo || d.simulated) {
    d.simWeight = grams;
    msg.className = 'notice ok';
    msg.textContent = `Demo calibrated to ${grams.toFixed(1)} g.`;
    pollSingleDispenser(id);
    return;
  }

  try {
    msg.className = 'notice';
    msg.textContent = `Calibrating to ${grams} g...`;
    const base = (d.url || '').trim().replace(/\/+$/, '');
    const isCloud = !base || base === window.location.origin || base === 'cloud';
    const calUrl = isCloud
      ? `/api/calibrate?grams=${encodeURIComponent(grams)}`
      : `${base}/calibrate?grams=${encodeURIComponent(grams)}`;
    const res = await fetch(calUrl, { method: 'POST' });
    const j = await res.json();
    msg.className = j.success ? 'notice ok' : 'notice err';
    msg.textContent = j.message || (j.success ? 'Calibration saved!' : 'Calibration failed.');
    if (j.success) addLog('info', d.name, `Calibrated HX711 with ${grams} g.`);
    pollSingleDispenser(id);
  } catch {
    msg.className = 'notice err';
    msg.textContent = 'Failed to reach ESP32 for /calibrate.';
  }
}

// ---------- Add / Delete / Reset / Export ----------
function openAddModal() {
  document.getElementById('addModal').hidden = false;
  document.getElementById('sidebar').classList.remove('open');
  setTimeout(() => document.getElementById('newName').focus(), 60);
}

function closeAddModal() {
  document.getElementById('addModal').hidden = true;
}

function submitAddDispenser(e) {
  e.preventDefault();
  const newDisp = {
    id: 'disp-' + Date.now(),
    name: document.getElementById('newName').value.trim(),
    location: document.getElementById('newLocation').value.trim(),
    url: document.getElementById('newUrl').value.trim() || 'http://192.168.1.24',
    fullGrams: Math.max(1, parseFloat(document.getElementById('newFull').value) || 500),
    bottleGrams: Math.max(0, parseFloat(document.getElementById('newBottle').value) || 0),
    halfPct: 50,
    emptyPct: 15,
    simulated: document.getElementById('newSimulated').checked,
    simWeight: 480,
    telemetry: makeEmptyTelemetry()
  };
  dispensers.push(newDisp);
  saveDispensers();
  addLog('info', newDisp.name, 'Dispenser added to fleet.');
  toast(`${newDisp.name} added`);
  closeAddModal();
  e.target.reset();
  pollSingleDispenser(newDisp.id);
}

function deleteDispenser(id) {
  if (dispensers.length <= 1) {
    toast('Keep at least one dispenser in the fleet', 'err');
    return;
  }
  const d = dispensers.find(item => item.id === id);
  dispensers = dispensers.filter(item => item.id !== id);
  saveDispensers();
  if (d) {
    addLog('info', d.name, 'Dispenser removed from fleet.');
    toast(`${d.name} removed`);
  }
  activeDetailId = dispensers[0].id;
  switchView('fleet');
}

function resetDemoData() {
  localStorage.removeItem(STORAGE_KEY);
  localStorage.removeItem(LOGS_KEY);
  loadState();
  pollAllDispensers();
}

function clearLogs() {
  eventLogs = [];
  saveLogs();
  renderAlertsView();
}

function exportLogsCsv() {
  const rows = [['Timestamp', 'Type', 'Dispenser', 'Message']];
  eventLogs.forEach(l => rows.push([l.iso, l.type, l.dispenserName, l.message]));
  const csv = rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `restocksense-logs-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------- Boot ----------
loadState();
renderAll();
requestAnimationFrame(positionTabInk);
if (document.fonts) document.fonts.ready.then(positionTabInk);
window.addEventListener('resize', positionTabInk);
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !document.getElementById('addModal').hidden) closeAddModal();
});
document.getElementById('addModal').addEventListener('click', e => {
  if (e.target.id === 'addModal') closeAddModal();
});
document.addEventListener('click', e => {
  const sb = document.getElementById('sidebar');
  if (sb.classList.contains('open') && !sb.contains(e.target) && !e.target.closest('.mobile-menu-btn')) sb.classList.remove('open');
});
fetchCloudLogs();
pollAllDispensers();
const effectivePollMs = POLL_MS;
document.getElementById('pollingText').textContent = `Polling ${effectivePollMs}ms`;
setInterval(pollAllDispensers, effectivePollMs);
