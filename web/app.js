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
  let color = '#64748b';
  let desc = 'Device unreachable';

  if (t.online && !t.hx711Ready) {
    status = 'error';
    label = 'SENSOR ERROR';
    color = '#ef4444';
    desc = 'HX711 not detected — check wiring';
  } else if (t.online) {
    const tier = getGranularTier(pct);
    label = tier.label;
    desc = pct <= emptyThreshold ? `${tier.desc} (LOW SUPPLY ≤ ${emptyThreshold}%)` : tier.desc;

    if (pct <= emptyThreshold) {
      status = 'empty';
      color = '#ef4444';
    } else if (pct <= halfThreshold) {
      status = 'half';
      color = '#f59e0b';
    } else {
      status = 'full';
      color = '#22c55e';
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
  document.getElementById('pollingDot').className = globalPaused ? 'dot warn' : 'dot ok';
  document.getElementById('pollingText').textContent = globalPaused ? 'Paused' : `Polling ${POLL_MS}ms`;
  if (!globalPaused) pollAllDispensers();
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

  document.getElementById('kpiTotal').textContent = dispensers.length;
  document.getElementById('kpiOnlineMeta').textContent = `${online} online`;
  document.getElementById('kpiEmpty').textContent = empty;
  document.getElementById('kpiHalf').textContent = half;
  document.getElementById('kpiFull').textContent = full;

  const alertCount = empty + half;
  const badge = document.getElementById('alertNavBadge');
  badge.textContent = alertCount;
  badge.hidden = alertCount === 0;
}

function setFleetFilter(filter) {
  fleetFilter = filter;
  document.querySelectorAll('.filter-tab').forEach(b => {
    b.classList.toggle('active', b.dataset.filter === filter);
  });
  renderFleet();
}

function renderFleet() {
  const grid = document.getElementById('fleetGrid');
  const query = (document.getElementById('fleetSearch').value || '').trim().toLowerCase();

  const filtered = dispensers.filter(d => {
    const m = getDispenserMetrics(d);
    if (fleetFilter !== 'all' && m.status !== fleetFilter) return false;
    if (query) {
      const hay = `${d.name} ${d.location} ${d.url}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    grid.innerHTML = `<div class="empty-state" style="grid-column: 1 / -1;">No dispensers match the current filter.</div>`;
    return;
  }

  grid.innerHTML = filtered.map(d => {
    const m = getDispenserMetrics(d);
    const isSim = globalDemo || d.simulated;
    const fillH = ((m.pct / 100) * 98).toFixed(1);
    const fillY = (143 - parseFloat(fillH)).toFixed(1);
    const connDotClass = !d.telemetry.online ? 'err' : (isSim ? 'demo' : 'ok');
    const connLabel = !d.telemetry.online ? 'Offline' : (isSim ? 'Demo' : 'Live');

    return `
      <article class="dispenser-card">
        <div class="dc-top">
          <div>
            <div class="dc-name">${escapeHtml(d.name)}</div>
            <div class="dc-loc">${escapeHtml(d.location || 'Unassigned')}</div>
          </div>
          <span class="level-badge level-${m.status}">${m.label}</span>
        </div>

        <div class="dc-body">
          <svg class="dc-bottle" viewBox="0 0 100 155" aria-hidden="true">
            <defs><clipPath id="clip-${d.id}"><rect x="20" y="45" width="60" height="98" rx="14"/></clipPath></defs>
            <rect x="44" y="8" width="12" height="18" rx="2" fill="#94a3b8"/>
            <path d="M44 10L72 10L76 16L56 16Z" fill="#cbd5e1"/>
            <rect x="38" y="26" width="24" height="12" rx="3" fill="#64748b"/>
            <rect x="34" y="38" width="32" height="8" rx="2" fill="#475569"/>
            <g clip-path="url(#clip-${d.id})">
              <rect x="20" y="45" width="60" height="98" fill="#0f172a"/>
              <rect x="20" y="${fillY}" width="60" height="${fillH}" fill="${m.color}"/>
            </g>
            <rect x="20" y="45" width="60" height="98" rx="14" fill="none" stroke="#94a3b8" stroke-width="2.5"/>
            <text x="50" y="102" text-anchor="middle" fill="#f8fafc" font-size="16" font-weight="800">${(d.telemetry.online && d.telemetry.hx711Ready) ? m.pct + '%' : '--'}</text>
          </svg>

          <div class="dc-metrics">
            <div class="dc-grams">${(d.telemetry.online && d.telemetry.hx711Ready) ? m.netSoap.toFixed(1) : '--'} <span>g soap</span></div>
            <div class="dc-sub">
              <span class="dot ${connDotClass}" style="display:inline-block;vertical-align:middle;margin-right:4px;"></span>
              ${connLabel} · ${escapeHtml(d.url)}
            </div>
          </div>
        </div>

        <div class="progress-track">
          <div class="progress-fill" style="width:${d.telemetry.online ? m.pct : 0}%;background:${m.color};"></div>
        </div>

        <div class="dc-actions">
          <button class="btn-secondary btn-sm" onclick="inspectDispenser('${d.id}')">Inspect</button>
          <button class="btn-primary btn-sm" onclick="markRestocked('${d.id}')">Restocked</button>
        </div>
      </article>
    `;
  }).join('');
}

function inspectDispenser(id) {
  activeDetailId = id;
  switchView('detail');
}

function renderDetailSelectors() {
  const detailSel = document.getElementById('detailSelect');
  const calSel = document.getElementById('calSelect');

  const opts = dispensers.map(d => `<option value="${d.id}">${escapeHtml(d.name)}</option>`).join('');
  if (detailSel.innerHTML !== opts) detailSel.innerHTML = opts;
  if (calSel.innerHTML !== opts) calSel.innerHTML = opts;

  if (activeDetailId && dispensers.some(d => d.id === activeDetailId)) {
    detailSel.value = activeDetailId;
  } else if (dispensers.length > 0) {
    activeDetailId = dispensers[0].id;
    detailSel.value = activeDetailId;
  }
}

function selectDetailDispenser(id) {
  activeDetailId = id;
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

function renderDetailView() {
  const d = dispensers.find(item => item.id === activeDetailId);
  if (!d) return;

  // Ensure config inputs stay synced if user just switched tabs
  if (document.activeElement?.closest('#view-detail .form-grid') == null) {
    populateDetailConfigForm();
  }

  const m = getDispenserMetrics(d);
  const t = d.telemetry;
  const isSim = globalDemo || d.simulated;
  const base = (d.url || '').trim().replace(/\/+$/, '');

  document.getElementById('dName').textContent = d.name;
  document.getElementById('dLocation').textContent = d.location ? `· ${d.location}` : '';
  document.getElementById('dModeTag').textContent = isSim ? 'DEMO' : 'LIVE ESP32';
  document.getElementById('simUseBtn').disabled = !isSim;

  document.getElementById('dWifiLink').href = base + '/wifi';
  document.getElementById('dRawLink').href = base + '/data';

  const connDot = document.getElementById('dConnDot');
  const connText = document.getElementById('dConnText');
  if (t.online) {
    connDot.className = isSim ? 'dot demo' : 'dot ok';
    connText.textContent = isSim ? 'Simulated Online' : `Online (${t.ip})`;
  } else {
    connDot.className = 'dot err';
    connText.textContent = 'Offline / Unreachable';
  }

  document.getElementById('dHxDot').className = t.hx711Ready ? 'dot ok' : 'dot warn';
  document.getElementById('dHxText').textContent = t.hx711Ready ? 'HX711: Ready' : 'HX711: Not Ready';

  const validReading = t.online && t.hx711Ready;
  document.getElementById('dNetGrams').textContent = validReading ? m.netSoap.toFixed(1) : '--';
  document.getElementById('dTotalGrams').textContent = validReading ? `${t.weightGrams.toFixed(1)} g` : '--';
  document.getElementById('dRawVal').textContent = validReading ? t.raw : '--';
  document.getElementById('dCalFactor').textContent = t.online ? t.calibrationFactor : '--';
  document.getElementById('dBottlePct').textContent = validReading ? `${m.pct}%` : '--';

  const fillH = validReading ? (m.pct / 100) * 98 : 0;
  const liq = document.getElementById('dSoapLiquid');
  liq.setAttribute('y', (143 - fillH).toFixed(1));
  liq.setAttribute('height', fillH.toFixed(1));
  liq.setAttribute('fill', m.color);

  const bar = document.getElementById('dSoapBar');
  bar.style.width = (validReading ? m.pct : 0) + '%';
  bar.style.background = m.color;

  const badge = document.getElementById('dLevelBadge');
  badge.className = `level-badge level-${m.status}`;
  badge.textContent = m.label;

  document.getElementById('dLblEmpty').textContent = d.emptyPct;
  document.getElementById('dLblHalfLow').textContent = d.emptyPct;
  document.getElementById('dLblHalfHigh').textContent = d.halfPct;
  document.getElementById('dLblFull').textContent = d.halfPct;
  document.getElementById('dNetInfo').textContent = `Wi-Fi: ${t.ssid} · IP: ${t.ip}`;

  renderDetailChart(t.history, m.color);
}

function renderDetailChart(history, strokeColor) {
  const line = document.getElementById('dChartLine');
  const area = document.getElementById('dChartArea');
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
  line.setAttribute('stroke', strokeColor || '#38bdf8');
  line.setAttribute('points', pts.join(' '));
  area.setAttribute('points', `0,145 ${pts.join(' ')} ${lastX},145`);
}

function renderAlertsView() {
  const queueEl = document.getElementById('restockQueue');
  const queueItems = dispensers
    .map(d => ({ d, m: getDispenserMetrics(d) }))
    .filter(({ m }) => m.status === 'empty' || m.status === 'half' || m.status === 'offline');

  document.getElementById('queueCount').textContent = `${queueItems.length} items`;

  if (queueItems.length === 0) {
    queueEl.innerHTML = `<div class="empty-state">All dispensers are healthy and stocked.</div>`;
  } else {
    queueEl.innerHTML = queueItems.map(({ d, m }) => `
      <div class="queue-item">
        <div>
          <div style="font-weight:700;font-size:14px;">${escapeHtml(d.name)}</div>
          <div style="font-size:12px;color:var(--muted);">${escapeHtml(d.location || '')} · ${m.desc} (${m.pct}%)</div>
        </div>
        <div class="inline-btns">
          <span class="level-badge level-${m.status}">${m.label}</span>
          <button class="btn-primary btn-sm" onclick="markRestocked('${d.id}')">Restock</button>
        </div>
      </div>
    `).join('');
  }

  const logEl = document.getElementById('eventLogList');
  if (eventLogs.length === 0) {
    logEl.innerHTML = `<div class="empty-state">No restock or alert events recorded yet.</div>`;
  } else {
    logEl.innerHTML = eventLogs.map(log => `
      <div class="log-item">
        <div>
          <div style="font-weight:600;font-size:13px;">${escapeHtml(log.dispenserName)}</div>
          <div style="font-size:12.5px;color:var(--muted);">${escapeHtml(log.message)}</div>
        </div>
        <span class="log-time">${escapeHtml(log.time)}</span>
      </div>
    `).join('');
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
    url: document.getElementById('newUrl').value.trim() || 'http://192.168.0.106',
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
  closeAddModal();
  e.target.reset();
  pollSingleDispenser(newDisp.id);
}

function deleteDispenser(id) {
  if (dispensers.length <= 1) {
    alert('At least one dispenser must remain in the fleet.');
    return;
  }
  const d = dispensers.find(item => item.id === id);
  dispensers = dispensers.filter(item => item.id !== id);
  saveDispensers();
  if (d) addLog('info', d.name, 'Dispenser removed from fleet.');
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
fetchCloudLogs();
pollAllDispensers();
const effectivePollMs = POLL_MS;
document.getElementById('pollingText').textContent = `Polling ${effectivePollMs}ms`;
setInterval(pollAllDispensers, effectivePollMs);
