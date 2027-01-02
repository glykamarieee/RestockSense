// Who may do what, and how often. Both keys are optional environment variables:
//   DEVICE_KEY  the same text as "Device Key" in the device's Wi-Fi setup page.
//               With it set, readings from anything else are refused.
//   STAFF_PIN   asked for once in the browser before a tare, a calibration or a
//               refill is accepted. It also shows the Wi-Fi name and local address.
const { createHash, timingSafeEqual } = require('crypto');

const MINUTE = 60000;
const DEVICE_KEY = (process.env.DEVICE_KEY || '').trim();
const STAFF_PIN = (process.env.STAFF_PIN || '').trim();

/** Compares in the same time whether the first or the last letter is wrong. */
function same(given, right) {
  const hash = text => createHash('sha256').update(String(text)).digest();
  return timingSafeEqual(hash(given), hash(right));
}

function limiter(max, ms = MINUTE) {
  const seen = new Map();
  return (who, now = Date.now()) => {
    const spot = seen.get(who);
    if (!spot || now - spot.since >= ms) {
      if (seen.size > 5000) seen.delete(seen.keys().next().value);
      seen.set(who, { since: now, count: 1 });
      return true;
    }
    return ++spot.count <= max;
  };
}

// The device sends about 200 readings a minute while the weight is changing.
const LIMITS = {
  'POST telemetry': limiter(400),
  'POST restock': limiter(20),
  'POST tare': limiter(20),
  'POST calibrate': limiter(20)
};
const reads = limiter(900);
const wrongPins = new Map();

/** The caller's address. Vercel sets x-real-ip itself, so it cannot be made up. */
function caller(req) {
  return (process.env.VERCEL && req.headers['x-real-ip']) || req.socket?.remoteAddress || 'unknown';
}

const withinLimit = (name, req) => (LIMITS[name] || reads)(caller(req));

const isDevice = key => !DEVICE_KEY || same(key || '', DEVICE_KEY);

/** 'ok', 'pin' when it is missing or wrong, 'wait' after too many wrong ones. */
function staff(req, now = Date.now()) {
  if (!STAFF_PIN) return 'ok';
  const who = caller(req);
  const wrong = wrongPins.get(who);
  if (wrong && now - wrong.since < 10 * MINUTE && wrong.count >= 8) return 'wait';
  const given = req.headers['x-staff-pin'];
  if (given && same(given, STAFF_PIN)) return 'ok';
  if (given) {
    const fresh = wrong && now - wrong.since < 10 * MINUTE ? wrong : { since: now, count: 0 };
    fresh.count++;
    if (wrongPins.size > 5000) wrongPins.delete(wrongPins.keys().next().value);
    wrongPins.set(who, fresh);
    console.warn(`[Security] wrong staff PIN, try ${fresh.count}`);
  }
  return 'pin';
}

/** Wi-Fi name and local address are for staff who have proved it, never for everyone. */
const maySeeNetwork = req => Boolean(STAFF_PIN) && Boolean(req.headers['x-staff-pin']) && staff(req) === 'ok';

/** Another website may not send commands from a visitor's browser. Devices send no Origin. */
function fromThisSite(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === (req.headers['x-forwarded-host'] || req.headers.host);
  } catch {
    return false;
  }
}

module.exports = { withinLimit, isDevice, staff, maySeeNetwork, fromThisSite, limiter };
