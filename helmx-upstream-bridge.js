'use strict';

const http = require('node:http');
const net = require('node:net');

// Use a second loopback address so helm-x does not classify its own bridge as
// its localhost listener. The ports are explicit argv values so the monitor
// can verify that the process owns the exact endpoint it expects.
const LISTEN_HOST = '127.0.0.2';
const LISTEN_PORT = Number(process.argv[2] || 17891);
const UPSTREAM_HOST = '127.0.0.1';
const UPSTREAM_PORT = Number(process.argv[3] || 17890);

if (!Number.isInteger(LISTEN_PORT) || LISTEN_PORT < 1 || LISTEN_PORT > 65535 ||
    !Number.isInteger(UPSTREAM_PORT) || UPSTREAM_PORT < 1 || UPSTREAM_PORT > 65535 ||
    (LISTEN_PORT === UPSTREAM_PORT && LISTEN_HOST === UPSTREAM_HOST)) {
  throw new Error('bridge ports must be integers in the range 1..65535');
}

const upstreamAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 64,
  maxFreeSockets: 16,
});

function upstreamHeaders(headers) {
  return { ...headers, host: `${UPSTREAM_HOST}:${UPSTREAM_PORT}` };
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    const health = http.get({ hostname: UPSTREAM_HOST, port: UPSTREAM_PORT, path: '/health', timeout: 2500 }, (upstreamResponse) => {
      const chunks = [];
      upstreamResponse.on('data', (chunk) => chunks.push(chunk));
      upstreamResponse.on('end', () => {
        const body = Buffer.concat(chunks);
        let upstreamHealth;
        try { upstreamHealth = JSON.parse(body.toString('utf8')); } catch { upstreamHealth = { raw: body.toString('utf8') }; }
        const upstreamOk = upstreamResponse.statusCode === 200 && upstreamHealth.ok === true;
        res.writeHead(upstreamOk ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ bridge: true, upstreamOk, upstreamStatus: upstreamResponse.statusCode, upstream: upstreamHealth }));
      });
    });
    health.on('timeout', () => health.destroy(new Error('upstream health request timed out')));
    health.on('error', (error) => {
      if (!res.headersSent) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ bridge: true, upstreamOk: false, error: error.code || error.message }));
      }
    });
    return;
  }

  const upstream = http.request({
    hostname: UPSTREAM_HOST,
    port: UPSTREAM_PORT,
    method: req.method,
    path: req.url,
    headers: upstreamHeaders(req.headers),
    agent: upstreamAgent,
  }, (upstreamResponse) => {
    res.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.statusMessage, upstreamResponse.headers);
    res.flushHeaders?.();
    upstreamResponse.pipe(res);
  });
  upstream.on('socket', (socket) => socket.setNoDelay(true));

  upstream.on('error', (error) => {
    if (res.headersSent) {
      res.destroy(error);
      return;
    }
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'hot-switch upstream unavailable', code: error.code || 'UPSTREAM_ERROR' }));
  });

  req.on('aborted', () => upstream.destroy(new Error('client aborted')));
  res.on('close', () => {
    if (!res.writableEnded) upstream.destroy(new Error('client disconnected'));
  });
  req.pipe(upstream);
});

server.on('connection', (socket) => {
  socket.setNoDelay(true);
});

server.on('upgrade', (req, clientSocket, head) => {
  clientSocket.setNoDelay(true);
  const upstreamSocket = net.connect(UPSTREAM_PORT, UPSTREAM_HOST, () => {
    upstreamSocket.setNoDelay(true);
    const headers = { ...req.headers, host: `${UPSTREAM_HOST}:${UPSTREAM_PORT}` };
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
    for (const [name, value] of Object.entries(headers)) {
      if (Array.isArray(value)) {
        for (const item of value) lines.push(`${name}: ${item}`);
      } else if (value !== undefined) {
        lines.push(`${name}: ${value}`);
      }
    }
    upstreamSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length) upstreamSocket.write(head);
    clientSocket.pipe(upstreamSocket);
    upstreamSocket.pipe(clientSocket);
  });
  upstreamSocket.on('error', () => clientSocket.destroy());
  clientSocket.on('error', () => upstreamSocket.destroy());
});

server.on('clientError', (_error, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  process.stdout.write(`helmx upstream bridge ${LISTEN_HOST}:${LISTEN_PORT} -> ${UPSTREAM_HOST}:${UPSTREAM_PORT}\n`);
});

server.on('error', (error) => {
  process.stderr.write(`helmx upstream bridge error: ${error.stack || error.message}\n`);
  process.exitCode = 1;
  server.close();
});
