const http = require('http');
const fs = require('fs');
const path = require('path');
const { handleApi } = require('./lib/api');

// The same headers Vercel sends, so both places are equally safe.
const HEADERS = Object.fromEntries(require('./vercel.json').headers[0].headers.map(h => [h.key, h.value]));

const PORT = process.env.PORT || 3000;
const WEB_DIR = path.join(__dirname, 'web');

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

const server = http.createServer(async (req, res) => {
  for (const [key, value] of Object.entries(HEADERS)) res.setHeader(key, value);
  const reqPath = (req.url || '/').split('?')[0];
  const action = reqPath === '/health' ? 'health' : reqPath.match(/^\/api\/([a-z]+)$/)?.[1];
  if ((action || req.method === 'OPTIONS') && (await handleApi(action, req, res))) return;

  const safePath = path.normalize(reqPath === '/' ? '/index.html' : reqPath).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(WEB_DIR, safePath);

  if (filePath !== WEB_DIR && !filePath.startsWith(WEB_DIR + path.sep)) {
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
