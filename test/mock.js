// Fake Seerr: 5 lists x 20 titles. POST /_down and /_up toggle a 503 outage;
// GET /_calls lists the requests that change something (requests, deletes).
const http = require('http');
let down = false;
const calls = [];
const PREEXISTING = new Set([1005]); // already in Radarr: undo must only take the request back
// Seerr accounts: permissions 2 = admin, 32 = may request.
const USERS = {
  1: { id: 1, displayName: 'Admin', email: 'admin@mock', password: 'pw', permissions: 2 },
  2: { id: 2, displayName: 'Alice', email: 'alice@mock', password: 'pw', permissions: 32 },
};
const API_KEY = 'mock-key';
const sessionUser = (req) => USERS[/connect\.sid=s-(\d+)/.exec(req.headers.cookie || '')?.[1]];
const publicUser = ({ password, ...u }) => u;
const LISTS = { '/discover/trending': [1000, 'movie'], '/discover/movies': [2000, 'movie'], '/discover/tv': [3000, 'tv'], '/discover/movies/upcoming': [4000, 'movie'], '/discover/tv/upcoming': [5000, 'tv'] };
const send = (res, s, d) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(d === undefined ? '' : JSON.stringify(d)); };
let nextRequest = 900;
http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const p = req.url.split('?')[0].replace('/api/v1', '');
    if (p === '/_down') { down = true; return send(res, 200, {}); }
    if (p === '/_up') { down = false; return send(res, 200, {}); }
    if (p === '/_calls') return send(res, 200, calls);
    if (down) return send(res, 503, { message: 'down' });
    if (req.method !== 'GET') calls.push({ method: req.method, path: p, body: body ? JSON.parse(body) : null });
    if (p === '/status') return send(res, 200, { version: 'mock' });
    if (p === '/auth/local' && req.method === 'POST') {
      const b = JSON.parse(body);
      const u = Object.values(USERS).find((x) => x.email === b.email && x.password === b.password);
      if (!u) return send(res, 401, { message: 'Unauthorized' });
      res.setHeader('Set-Cookie', `connect.sid=s-${u.id}; Path=/; HttpOnly`);
      return send(res, 200, publicUser(u));
    }
    if (p === '/auth/logout') return send(res, 200, { status: 'ok' });
    const who = sessionUser(req);
    if (p === '/auth/me') return who ? send(res, 200, publicUser(who)) : req.headers['x-api-key'] ? send(res, 200, publicUser(USERS[1])) : send(res, 403, {});
    if (p === '/settings/main') {
      if (who && !(who.permissions & 2)) return send(res, 403, { message: 'Forbidden' });
      return send(res, 200, { streamingRegion: 'US', ...(who ? { apiKey: API_KEY } : {}) });
    }
    if (p === '/request' && req.method === 'POST') {
      const b = JSON.parse(body);
      return send(res, 201, { id: nextRequest++, media: { id: 7000 + b.mediaId } });
    }
    if (p === '/request') return send(res, 200, { results: [] });
    if (req.method === 'DELETE') return send(res, 204);
    if (p.startsWith('/service/')) return send(res, 200, []);
    if (LISTS[p]) { const [base, mediaType] = LISTS[p]; return send(res, 200, { page: 1, totalPages: 1, results: Array.from({ length: 20 }, (_, i) => ({ id: base + i, mediaType })) }); }
    const m = /^\/(movie|tv)\/(\d+)$/.exec(p);
    if (m) {
      const id = +m[2];
      const mediaInfo = PREEXISTING.has(id) ? { id: 7000 + id, status: 1, externalServiceId: 55, requests: [] } : undefined;
      return send(res, 200, { id, title: `T${id}`, name: `T${id}`, releaseDate: '2025-01-01', firstAirDate: '2025-01-01', overview: 'x', genres: [], mediaInfo, relatedVideos: [{ site: 'YouTube', key: `k${id}`, type: 'Trailer', size: 1080 }] });
    }
    if (/ratings/.test(p)) return send(res, 404, {});
    if (/recommendations/.test(p)) return send(res, 200, { results: [] });
    send(res, 404, {});
  });
}).listen(Number(process.env.MOCK_PORT) || 5098);
