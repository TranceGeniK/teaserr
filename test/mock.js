// Fake Seerr: 5 lists x 20 titles. POST /_down and /_up toggle a 503 outage;
// GET /_calls lists the requests that change something (requests, deletes).
// Replies follow Seerr 3.4.1's source where the app depends on their shape.
const http = require('http');
let down = false;
const calls = [];
const PREEXISTING = new Set([1005]); // already in Radarr: undo must only take the request back
const STATUS = { 1016: 6, 1017: 7 }; // blocklisted, deleted
const NO_SEASONS = new Set([3009]); // every season already requested: 202, nothing created
// Ten billed actors; the second has no photo.
const CAST = Array.from({ length: 10 }, (_, i) => ({ id: 100 + i, name: `Actor ${i}`, character: `Role ${i}`, profilePath: i === 1 ? null : `/p${i}.jpg`, order: i }));
// Seerr accounts: permissions 2 = admin, 32 = may request, 8192 = advanced requests.
const USERS = {
  1: { id: 1, displayName: 'Admin', email: 'admin@mock', password: 'pw', permissions: 2 },
  2: { id: 2, displayName: 'Alice', email: 'alice@mock', password: 'pw', permissions: 32 },
  3: { id: 3, displayName: 'Bob', email: 'bob@mock', password: 'pw', permissions: 0 }, // may not request
  4: { id: 4, displayName: 'Carol', email: 'carol@mock', password: 'pw', permissions: 32 | 8192 },
};
const requests = []; // { id, mediaId } of the requests made, until deleted
const fail = { mediaFile: false, service: false, me: false, user: false }; // GET /_fail?what=mediaFile|service|me|user&on=1[&mode=drop]
let slowStatus = 0; // GET /_slow?ms=400: /status answers that late (a settings save's connection check)
let slowUser = 0; // GET /_slow?ms=400&what=user: /user/:id does (a sign-in in flight)
const API_KEY = 'mock-key';
// GET /_expire?uid=2 ends that user's sessions, as Seerr does after 30 days.
const expired = new Set();
let nextSession = 1;
function sessionUser(req) {
  const m = /connect\.sid=(s-(\d+)-\d+)/.exec(req.headers.cookie || '');
  return m && !expired.has(m[1]) ? USERS[m[2]] : undefined;
}
const sessionsOf = new Map(); // uid -> session ids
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
    if (p === '/_fail') {
      const q = new URL(req.url, 'http://x').searchParams;
      fail[q.get('what')] = q.get('on') === '1' && (q.get('mode') || true);
      return send(res, 200, {});
    }
    if (p === '/_slow') {
      const q = new URL(req.url, 'http://x').searchParams;
      if (q.get('what') === 'user') slowUser = Number(q.get('ms')); else slowStatus = Number(q.get('ms'));
      return send(res, 200, {});
    }
    if (p === '/_remove') { delete USERS[new URL(req.url, 'http://x').searchParams.get('uid')]; return send(res, 200, {}); } // GET /_remove?uid=4: deleted in Seerr
    if (p === '/_perms') { // GET /_perms?uid=4&p=32: an admin changes that user's permissions
      const q = new URL(req.url, 'http://x').searchParams;
      USERS[q.get('uid')].permissions = Number(q.get('p'));
      return send(res, 200, {});
    }
    if (p === '/_expire') {
      for (const sid of sessionsOf.get(new URL(req.url, 'http://x').searchParams.get('uid')) || []) expired.add(sid);
      return send(res, 200, {});
    }
    if (down) return send(res, 503, { message: 'down' });
    const who = sessionUser(req);
    const asKey = req.headers['x-api-key'] === API_KEY || req.headers['x-api-key'] === 'secret-key';
    if (req.method !== 'GET') calls.push({ method: req.method, path: p, body: body ? JSON.parse(body) : null, as: who ? who.id : asKey ? 'key' : null });
    if (p === '/status') return setTimeout(() => send(res, 200, { version: 'mock' }), slowStatus);
    if (p === '/settings/public') return send(res, 200, { applicationTitle: 'MockSeerr', localLogin: true, mediaServerType: 2, mediaServerLogin: true });
    if (p === '/auth/local' && req.method === 'POST') {
      const b = JSON.parse(body);
      const u = Object.values(USERS).find((x) => x.email === b.email && x.password === b.password);
      if (!u) return send(res, 403, { message: 'Access denied.' });
      const sid = `s-${u.id}-${nextSession++}`;
      sessionsOf.set(String(u.id), [...(sessionsOf.get(String(u.id)) || []), sid]);
      res.setHeader('Set-Cookie', `connect.sid=${sid}; Path=/; HttpOnly`);
      // Seerr selects only these columns here: no permissions, and the name falls back to the email.
      return send(res, 200, { id: u.id, email: u.email, plexId: null, permissions: 0, displayName: u.email });
    }
    if (p === '/auth/logout') return send(res, 200, { status: 'ok' });
    const denied = () => send(res, 403, { status: 403, error: 'You do not have permission to access this endpoint' });
    if (p === '/auth/me' && fail.me) return fail.me === 'drop' ? req.socket.destroy() : send(res, 500, { message: 'boom' });
    if (p === '/auth/me') return who ? send(res, 200, publicUser(who)) : asKey ? send(res, 200, publicUser(USERS[1])) : denied();
    const um = /^\/user\/(\d+)$/.exec(p);
    if (um && fail.user) return send(res, 500, { message: 'boom' });
    if (um) return setTimeout(() => (!asKey ? denied() : USERS[um[1]] ? send(res, 200, publicUser(USERS[um[1]])) : send(res, 404, { message: 'User not found.' })), slowUser);
    if (p === '/settings/main') {
      if (who && !(who.permissions & 2)) return send(res, 403, { message: 'Forbidden' });
      return send(res, 200, { streamingRegion: 'US', ...(who ? { apiKey: API_KEY } : {}) });
    }
    if (p === '/request' && req.method === 'POST') {
      if (!who && !asKey) return denied();
      if (who && !(who.permissions & (2 | 32))) return send(res, 403, { message: 'You do not have permission to make movie requests.' });
      const b = JSON.parse(body);
      if (NO_SEASONS.has(b.mediaId)) return send(res, 202, { message: 'No seasons available to request' });
      const r = { id: nextRequest++, mediaId: b.mediaId };
      requests.push(r);
      return send(res, 201, { id: r.id, media: { id: 7000 + b.mediaId } });
    }
    if (p === '/request') return send(res, 200, { results: [] });
    if (req.method === 'DELETE') {
      if (fail.mediaFile && /^\/media\/\d+\/file$/.test(p)) return send(res, 500, { message: 'Radarr unreachable' });
      const dm = /^\/(media|request)\/(\d+)$/.exec(p);
      if (dm) for (let i = requests.length - 1; i >= 0; i--) if (dm[1] === 'media' ? requests[i].mediaId === +dm[2] - 7000 : requests[i].id === +dm[2]) requests.splice(i, 1);
      return send(res, 204);
    }
    if (p.startsWith('/service/')) {
      if (fail.service) return send(res, 500, { message: 'Radarr unreachable' });
      return /\/\d+$/.test(p) ? send(res, 200, { profiles: [{ id: 1, name: 'HD' }, { id: 2, name: 'UHD' }] }) : send(res, 200, [{ id: 0, isDefault: true, is4k: false, activeProfileId: 1 }]);
    }
    if (LISTS[p]) { const [base, mediaType] = LISTS[p]; return send(res, 200, { page: 1, totalPages: 1, results: Array.from({ length: 20 }, (_, i) => ({ id: base + i, mediaType })) }); }
    const m = /^\/(movie|tv)\/(\d+)$/.exec(p);
    if (m) {
      const id = +m[2];
      const own = requests.filter((r) => r.mediaId === id).map((r) => ({ id: r.id }));
      const mediaInfo = PREEXISTING.has(id) ? { id: 7000 + id, status: 1, externalServiceId: 55, requests: [] }
        : STATUS[id] ? { id: 7000 + id, status: STATUS[id], requests: [] }
          : own.length ? { id: 7000 + id, status: 2, requests: own } : undefined;
      return send(res, 200, { id, title: `T${id}`, name: `T${id}`, releaseDate: '2025-01-01', firstAirDate: '2025-01-01', overview: 'x', genres: [], mediaInfo, credits: { cast: CAST }, relatedVideos: [{ site: 'YouTube', key: `k${id}`, type: 'Trailer', size: 1080 }] });
    }
    if (/^\/genres\/(movie|tv)$/.test(p)) return send(res, 200, [{ id: 28, name: 'Action' }, { id: 35, name: 'Comedy' }]);
    if (/ratings/.test(p)) return send(res, 404, {});
    if (/recommendations/.test(p)) return send(res, 200, { results: [] });
    send(res, 404, {});
  });
}).listen(Number(process.env.MOCK_PORT) || 5098);
