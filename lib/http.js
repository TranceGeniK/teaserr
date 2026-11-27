'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { SeerrError } = require('./seerr');

const PUBLIC = path.join(__dirname, '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2' };

function send(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}

async function readJson(req) {
  if (!(req.headers['content-type'] || '').startsWith('application/json')) throw new SeerrError(415, 'expected application/json');
  // Decode once at the end: a character split across chunks must not be mangled.
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1e5) throw new SeerrError(413, 'body too large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  let data;
  try {
    data = JSON.parse(raw || '{}');
  } catch {
    throw new SeerrError(400, 'invalid JSON');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SeerrError(400, 'expected a JSON object');
  return data;
}

async function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 404, { error: 'not found' });
  try {
    const [data, st] = await Promise.all([fsp.readFile(file), fsp.stat(file)]);
    // Revalidate every time, so an upgrade (or a new icon) shows up on reload.
    const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
    if (res.req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', ETag: etag, 'Cache-Control': 'no-cache' });
    res.end(data);
  } catch {
    send(res, 404, { error: 'not found' });
  }
}

module.exports = { send, readJson, serveStatic };
