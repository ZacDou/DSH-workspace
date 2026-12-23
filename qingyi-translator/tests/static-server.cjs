'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.QY_TEST_PORT || 8765);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

const server = http.createServer(function (request, response) {
  try {
    const parsed = new URL(request.url, 'http://127.0.0.1');
    let relative = decodeURIComponent(parsed.pathname);
    if (relative === '/') relative = '/demo/index.html';
    if (relative === '/demo' || relative === '/demo/') relative = '/demo/index.html';
    const target = path.resolve(ROOT, '.' + relative);
    if (!target.startsWith(ROOT + path.sep) && target !== ROOT) {
      response.writeHead(403);
      response.end('Forbidden');
      return;
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Not found');
      return;
    }
    response.writeHead(200, {
      'Content-Type': TYPES[path.extname(target)] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    });
    fs.createReadStream(target).pipe(response);
  } catch (error) {
    response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Server error');
  }
});

server.listen(PORT, '127.0.0.1', function () {
  console.log('QY_STATIC_SERVER_READY http://127.0.0.1:' + PORT + '/demo/');
});
