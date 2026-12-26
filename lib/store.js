// What the server has to remember between requests: the newest reading, a waiting
// command and the log. On Vercel several copies of the server can run at once, so
// it is kept in Vercel's Runtime Cache as well as in memory. Anywhere else (your
// own computer, Render) there is one copy, and memory is enough.
const memory = new Map();
let cache = null;

if (process.env.VERCEL) {
  try {
    cache = require('@vercel/functions').getCache({ namespace: 'restocksense-live' });
  } catch (err) {
    console.error('[Store] Runtime Cache unavailable:', err.message);
  }
}

function remember(key, value) {
  memory.set(key, value);
}

function recall(key) {
  return memory.get(key) ?? null;
}

async function share(key, value, ttlSeconds) {
  memory.set(key, value);
  if (!cache) return;
  try {
    await cache.set(key, value, { ttl: ttlSeconds });
  } catch (err) {
    console.error('[Store] write failed:', err.message);
  }
}

async function readShared(key) {
  if (!cache) return recall(key);
  try {
    return (await cache.get(key)) ?? null;
  } catch (err) {
    console.error('[Store] read failed:', err.message);
    return recall(key);
  }
}

module.exports = { remember, recall, share, readShared };
