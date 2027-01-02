// The RestockSense API. server.js uses it on a normal Node server, and
// api/[action].js uses it on Vercel, so both behave the same.
const { remember, recall, share, readShared } = require('./store');
const { withinLimit, isDevice, staff, maySeeNetwork, fromThisSite } = require('./guard');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const HAS_DB = Boolean(SUPABASE_URL && SUPABASE_KEY);

const OFFLINE_TIMEOUT_MS = 15000;
const SHARE_EVERY_MS = 1000;      // how often a reading is shared with the other copies
const FRESH_MS = 1000;            // a reading in memory this new needs no second look
const COMMAND_EXPIRES_MS = 60000; // a tare the device never collected must not run later
const MAX_BODY = 16384;
const DAY = 86400;

const EMPTY_TELEMETRY = {
  deviceKey: '',
  weightGrams: 0,
  raw: 0,
  calibrationFactor: -7050,
  hx711Ready: false,
  wifiConnected: false,
  ssid: '--',
  ip: '--',
  receivedAt: 0
};

let lastShareMs = 0;
let lastSupabaseWriteMs = 0;

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(status === 204 ? undefined : JSON.stringify(data));
}

/** A number within limits. Anything else becomes the fallback. */
const number = (value, low, high, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(high, Math.max(low, n)) : fallback;
};
const text = (value, fallback, length) => (typeof value === 'string' && value.trim() ? value.slice(0, length) : fallback);

async function readJson(req) {
  // Vercel has already read the body; a plain Node server has not.
  if (process.env.VERCEL && req.body !== undefined) {
    const sent = typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? JSON.stringify(req.body || {}) : String(req.body);
    if (sent.length > MAX_BODY) throw new Error('Body too large');
    return asObject(JSON.parse(sent || '{}'));
  }
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY) throw new Error('Body too large');
  }
  return asObject(JSON.parse(body || '{}'));
}

function asObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Not an object');
  return value;
}

const dbHeaders = () => ({
  apikey: SUPABASE_KEY,
  Authorization: `Bearer ${SUPABASE_KEY}`,
  'Content-Type': 'application/json'
});

async function syncToSupabase(payload) {
  if (!HAS_DB) return;
  const now = Date.now();
  if (now - lastSupabaseWriteMs < 5000) return; // Throttle DB writes to every 5s
  lastSupabaseWriteMs = now;

  try {
    const headers = { ...dbHeaders(), Prefer: 'return=representation' };
    const key = payload.deviceKey || 'restocksense-01';
    const lookupRes = await fetch(
      `${SUPABASE_URL}/rest/v1/dispensers?device_key=eq.${encodeURIComponent(key)}&select=id,full_grams,bottle_grams,half_pct,empty_pct`,
      { headers }
    );
    if (!lookupRes.ok) return;
    let dispenser = (await lookupRes.json())[0];

    if (!dispenser) {
      const createRes = await fetch(`${SUPABASE_URL}/rest/v1/dispensers`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          device_key: key,
          name: 'RestockSense Dispenser',
          location: 'Main Dispenser',
          ip_address: payload.ip || '',
          ssid: payload.ssid || '',
          calibration_factor: payload.calibrationFactor ?? -7050
        })
      });
      if (!createRes.ok) return;
      dispenser = (await createRes.json())[0];
    }
    if (!dispenser) return;

    const full = Math.max(1, Number(dispenser.full_grams) || 500);
    const bottle = Math.max(0, Number(dispenser.bottle_grams) || 0);
    const capacity = Math.max(1, full - bottle);
    const netSoap = Math.max(0, Number(payload.weightGrams || 0) - bottle);
    const pct = Math.min(100, Math.max(0, Math.round((netSoap / capacity) * 100)));
    const status = pct <= (Number(dispenser.empty_pct) || 20)
      ? 'empty'
      : pct <= (Number(dispenser.half_pct) || 50)
        ? 'half'
        : 'full';

    await fetch(`${SUPABASE_URL}/rest/v1/telemetry_readings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        dispenser_id: dispenser.id,
        weight_grams: Number(payload.weightGrams || 0),
        net_soap_grams: netSoap,
        fill_pct: pct,
        raw_adc: payload.raw ?? 0,
        hx711_ready: Boolean(payload.hx711Ready),
        status
      })
    });
  } catch (err) {
    console.error('[Supabase] Sync error:', err.message);
  }
}

async function latestTelemetry() {
  const mine = recall('telemetry');
  if (mine && Date.now() - mine.receivedAt < FRESH_MS) return mine;
  const shared = await readShared('telemetry');
  if (shared && (!mine || shared.receivedAt > mine.receivedAt)) {
    remember('telemetry', shared);
    return shared;
  }
  return mine || EMPTY_TELEMETRY;
}

/** The log, newest first. A new entry can take a moment to reach the shared copy, so memory is added in. */
async function readLogs() {
  const byId = new Map();
  for (const entry of [...((await readShared('logs')) || []), ...(recall('logs') || [])]) byId.set(entry.id, entry);
  return [...byId.values()].sort((a, b) => b.iso.localeCompare(a.iso)).slice(0, 150);
}

async function queueCommand(command) {
  const queuedAt = Date.now();
  await share('command', { ...command, id: `${queuedAt}-${Math.random().toString(36).slice(2, 8)}`, queuedAt }, 120);
}

/** The waiting command, handed out once. */
async function takeCommand() {
  const command = await readShared('command');
  if (!command || Date.now() - command.queuedAt > COMMAND_EXPIRES_MS) return null;
  if (recall('delivered') === command.id || (await readShared('delivered')) === command.id) return null;
  await share('delivered', command.id, 300);
  return command;
}

const routes = {
  'GET health': async (req, res) => sendJson(res, 200, { status: 'ok', service: 'restocksense-web' }),

  'GET data': async (req, res) => {
    const latest = await latestTelemetry();
    // The device key is a secret, so it never goes out. The network details are for staff only.
    const { deviceKey, ssid, ip, ...reading } = latest;
    const network = maySeeNetwork(req) ? { ssid, ip } : { ssid: '--', ip: '--' };
    sendJson(res, 200, { ...reading, ...network, online: latest.receivedAt > 0 && Date.now() - latest.receivedAt < OFFLINE_TIMEOUT_MS });
  },

  'GET logs': async (req, res) => {
    if (HAS_DB) {
      try {
        const r = await fetch(
          `${SUPABASE_URL}/rest/v1/restock_logs?select=id,event_type,message,created_at,dispensers(name)&order=created_at.desc&limit=100`,
          { headers: dbHeaders() }
        );
        const rows = r.ok ? await r.json() : [];
        sendJson(res, 200, {
          logs: rows.map(row => ({
            id: String(row.id),
            iso: row.created_at,
            time: new Date(row.created_at).toLocaleTimeString(),
            type: row.event_type,
            dispenserName: row.dispensers?.name || 'RestockSense Dispenser',
            message: row.message
          }))
        });
        return;
      } catch (err) {
        console.error('[Supabase] Logs error:', err.message);
      }
    }
    sendJson(res, 200, { logs: await readLogs() });
  },

  'POST restock': async (req, res) => {
    const data = await readJson(req);
    const deviceKey = text(data.deviceKey, (await latestTelemetry()).deviceKey || 'restocksense-01', 80);
    const now = new Date();
    const entry = {
      id: String(now.getTime()),
      iso: now.toISOString(),
      time: now.toLocaleTimeString(),
      type: text(data.eventType, 'restocked', 40),
      dispenserName: text(data.dispenserName, 'RestockSense Dispenser', 120),
      message: text(data.message, 'Staff confirmed soap dispenser restocked.', 500)
    };
    await share('logs', [entry, ...(await readLogs())].slice(0, 150), 30 * DAY);

    if (HAS_DB) {
      const headers = dbHeaders();
      const lookupRes = await fetch(
        `${SUPABASE_URL}/rest/v1/dispensers?device_key=eq.${encodeURIComponent(deviceKey)}&select=id`,
        { headers }
      );
      const row = lookupRes.ok ? (await lookupRes.json())[0] : null;
      if (row) {
        await fetch(`${SUPABASE_URL}/rest/v1/restock_logs`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ dispenser_id: row.id, event_type: entry.type, message: entry.message })
        });
      }
    }
    sendJson(res, 200, { success: true, entry });
  },

  'POST tare': async (req, res) => {
    await queueCommand({ type: 'tare' });
    sendJson(res, 200, { success: true, message: 'Tare command sent. The ESP32 applies it within a few seconds.' });
  },

  'POST calibrate': async (req, res) => {
    const grams = parseFloat(new URL(req.url, 'http://localhost').searchParams.get('grams') || '0');
    if (!(grams > 0 && grams <= 50000)) {
      sendJson(res, 400, { success: false, message: 'grams must be between 0 and 50000' });
      return;
    }
    await queueCommand({ type: 'calibrate', grams });
    sendJson(res, 200, { success: true, message: `Calibration (${grams} g) sent. The ESP32 applies it within a few seconds.` });
  },

  'POST telemetry': async (req, res) => {
    const data = await readJson(req);
    if (!isDevice(data.deviceKey)) {
      console.warn('[Security] reading refused: wrong device key');
      sendJson(res, 401, { success: false, message: 'Unknown device' });
      return;
    }
    const now = Date.now();
    const telemetry = {
      deviceKey: text(data.deviceKey, 'restocksense-01', 80),
      weightGrams: number(data.weightGrams, -100000, 100000),
      raw: number(data.raw, -2147483648, 2147483647),
      calibrationFactor: number(data.calibrationFactor ?? -7050, -10000000, 10000000, -7050),
      hx711Ready: Boolean(data.hx711Ready),
      wifiConnected: Boolean(data.wifiConnected),
      ssid: text(data.ssid, '--', 64),
      ip: text(data.ip, '--', 45),
      receivedAt: now
    };
    remember('telemetry', telemetry);
    const jobs = [takeCommand(), syncToSupabase(telemetry)];
    if (now - lastShareMs >= SHARE_EVERY_MS) {
      lastShareMs = now;
      jobs.push(share('telemetry', telemetry, DAY));
    }
    const [command] = await Promise.all(jobs);
    sendJson(res, 200, { success: true, command });
  }
};

const STAFF_ONLY = new Set(['POST restock', 'POST tare', 'POST calibrate']);

/** Answers an API request. False when there is no such address. */
async function handleApi(action, req, res) {
  if (req.method === 'OPTIONS') {
    sendJson(res, 204);
    return true;
  }
  const name = `${req.method === 'HEAD' ? 'GET' : req.method} ${action}`;
  const route = Object.hasOwn(routes, name) ? routes[name] : null;
  if (!route) return false;
  if (!withinLimit(name, req)) {
    sendJson(res, 429, { success: false, message: 'Too many requests. Try again in a minute.' });
    return true;
  }
  if (req.method === 'POST' && !fromThisSite(req)) {
    sendJson(res, 403, { success: false, message: 'Not allowed from another website' });
    return true;
  }
  if (STAFF_ONLY.has(name)) {
    const answer = staff(req);
    if (answer !== 'ok') {
      sendJson(res, answer === 'wait' ? 429 : 401, { success: false, needsPin: answer === 'pin', message: answer === 'wait' ? 'Too many wrong PINs. Try again in 10 minutes.' : 'Enter the staff PIN to do this.' });
      return true;
    }
  }
  try {
    await route(req, res);
  } catch (err) {
    console.error(`[API] ${action}:`, err.message);
    if (!res.headersSent) sendJson(res, 400, { success: false, message: 'Invalid request' });
  }
  return true;
}

module.exports = { handleApi, sendJson };
