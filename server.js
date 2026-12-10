const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const WEB_DIR = path.join(__dirname, 'web');
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const OFFLINE_TIMEOUT_MS = 15000;

let latestTelemetry = {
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

let lastSupabaseWriteMs = 0;
let pendingCommand = null;
let cloudLogs = [];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon'
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(JSON.stringify(data));
}

async function syncToSupabase(payload) {
  if (!SUPABASE_URL || !SUPABASE_KEY) return;
  const now = Date.now();
  if (now - lastSupabaseWriteMs < 5000) return; // Throttle DB writes to every 5s
  lastSupabaseWriteMs = now;

  try {
    const headers = {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation'
    };

    const key = payload.deviceKey || 'restocksense-01';
    const lookupRes = await fetch(
      `${SUPABASE_URL}/rest/v1/dispensers?device_key=eq.${encodeURIComponent(key)}&select=id,full_grams,bottle_grams,half_pct,empty_pct`,
      { headers }
    );
    if (!lookupRes.ok) return;
    const rows = await lookupRes.json();
    let dispenser = rows[0];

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
      const created = await createRes.json();
      dispenser = created[0];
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

const server = http.createServer((req, res) => {
  const reqPath = (req.url || '/').split('?')[0];

  if (req.method === 'OPTIONS') {
    sendJson(res, 204, {});
    return;
  }

  if (reqPath === '/health') {
    sendJson(res, 200, { status: 'ok', service: 'restocksense-web' });
    return;
  }

  if (reqPath === '/api/data' && req.method === 'GET') {
    const isOnline = latestTelemetry.receivedAt > 0 && (Date.now() - latestTelemetry.receivedAt) < OFFLINE_TIMEOUT_MS;
    sendJson(res, 200, { ...latestTelemetry, online: isOnline });
    return;
  }

  if (reqPath === '/api/logs' && req.method === 'GET') {
    if (SUPABASE_URL && SUPABASE_KEY) {
      fetch(`${SUPABASE_URL}/rest/v1/restock_logs?select=id,event_type,message,created_at,dispensers(name)&order=created_at.desc&limit=100`, {
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` }
      })
        .then(r => (r.ok ? r.json() : []))
        .then(rows => {
          const formatted = rows.map(row => ({
            id: String(row.id),
            iso: row.created_at,
            time: new Date(row.created_at).toLocaleTimeString(),
            type: row.event_type,
            dispenserName: row.dispensers?.name || 'RestockSense Dispenser',
            message: row.message
          }));
          sendJson(res, 200, { logs: formatted });
        })
        .catch(() => sendJson(res, 200, { logs: cloudLogs }));
    } else {
      sendJson(res, 200, { logs: cloudLogs });
    }
    return;
  }

  if (reqPath === '/api/restock' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 8192) req.destroy();
    });
    req.on('end', async () => {
      try {
        const data = JSON.parse(body || '{}');
        const deviceKey = String(data.deviceKey || latestTelemetry.deviceKey || 'restocksense-01');
        const dispenserName = String(data.dispenserName || 'RestockSense Dispenser');
        const eventType = String(data.eventType || 'restocked');
        const message = String(data.message || 'Staff confirmed soap dispenser restocked.');
        const entry = {
          id: String(Date.now()),
          iso: new Date().toISOString(),
          time: new Date().toLocaleTimeString(),
          type: eventType,
          dispenserName,
          message
        };
        cloudLogs.unshift(entry);
        if (cloudLogs.length > 150) cloudLogs.length = 150;

        if (SUPABASE_URL && SUPABASE_KEY) {
          const headers = {
            apikey: SUPABASE_KEY,
            Authorization: `Bearer ${SUPABASE_KEY}`,
            'Content-Type': 'application/json'
          };
          const lookupRes = await fetch(
            `${SUPABASE_URL}/rest/v1/dispensers?device_key=eq.${encodeURIComponent(deviceKey)}&select=id`,
            { headers }
          );
          if (lookupRes.ok) {
            const rows = await lookupRes.json();
            if (rows[0]) {
              await fetch(`${SUPABASE_URL}/rest/v1/restock_logs`, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                  dispenser_id: rows[0].id,
                  event_type: eventType,
                  message
                })
              });
            }
          }
        }
        sendJson(res, 200, { success: true, entry });
      } catch {
        sendJson(res, 400, { success: false, message: 'Invalid JSON payload' });
      }
    });
    return;
  }

  if (reqPath === '/api/tare' && req.method === 'POST') {
    pendingCommand = { type: 'tare', queuedAt: Date.now() };
    sendJson(res, 200, { success: true, message: 'Tare command queued for ESP32 (applies within ~1s).' });
    return;
  }

  if (reqPath === '/api/calibrate' && req.method === 'POST') {
    const urlObj = new URL(req.url, 'http://localhost');
    const grams = parseFloat(urlObj.searchParams.get('grams') || '0');
    if (!(grams > 0)) {
      sendJson(res, 400, { success: false, message: 'grams must be > 0' });
      return;
    }
    pendingCommand = { type: 'calibrate', grams, queuedAt: Date.now() };
    sendJson(res, 200, { success: true, message: `Calibration (${grams} g) queued for ESP32 (applies within ~1s).` });
    return;
  }

  if (reqPath === '/api/telemetry' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 16384) req.destroy();
    });
    req.on('end', () => {
      try {
        const data = JSON.parse(body || '{}');
        latestTelemetry = {
          deviceKey: String(data.deviceKey || 'restocksense-01'),
          weightGrams: Number(data.weightGrams || 0),
          raw: Number(data.raw || 0),
          calibrationFactor: Number(data.calibrationFactor ?? -7050),
          hx711Ready: Boolean(data.hx711Ready),
          wifiConnected: Boolean(data.wifiConnected),
          ssid: String(data.ssid || '--'),
          ip: String(data.ip || '--'),
          receivedAt: Date.now()
        };
        syncToSupabase(latestTelemetry);
        const cmdToSend = pendingCommand;
        pendingCommand = null;
        sendJson(res, 200, { success: true, command: cmdToSend });
      } catch {
        sendJson(res, 400, { success: false, message: 'Invalid JSON payload' });
      }
    });
    return;
  }

  const safePath = path.normalize(reqPath === '/' ? '/index.html' : reqPath).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(WEB_DIR, safePath);

  if (!filePath.startsWith(WEB_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      filePath = path.join(WEB_DIR, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    fs.readFile(filePath, (readErr, content) => {
      if (readErr) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Internal Server Error');
        return;
      }
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(content);
    });
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`RestockSense web service listening on http://0.0.0.0:${PORT}`);
});
