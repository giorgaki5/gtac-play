// The one program on our server (Cloudflare Pages; tools/deploy.mjs --public writes it as _worker.js, and _routes.json sends it /report only): takes a
// "Fix this spot" report (ui/fix-spot.js) and puts it in the database bound as DB. It keeps the report and the time, nothing about who sent it.
const KINDS = ['', 'Building', 'Street', 'Sign or name', 'Missing', 'Bug', 'Idea'], say = (status, text) => new Response(text, { status, headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const MAX = 520000, HOUR = 200, ALL = 5000;   // a report's size, reports an hour and in all (the free database holds 500 MB)
const pic = (v, n) => typeof v === 'string' && v.length <= n && /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+=*$/.test(v) ? v : '';
const str = (v, n) => typeof v === 'string' ? v.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, n) : '';
// Chicago's weather for the game (render/season.js): what the National Weather Service (public domain, no key) reports for Midway Airport, asked at most every
// ten minutes for everybody together, and O'Hare's daily report for the snow on the ground (Midway's has none). Nothing about the player goes there.
const NWS = 'https://api.weather.gov/', ASK = { headers: { 'User-Agent': 'chicago-weather-cache/1.0', Accept: 'application/geo+json' } }, KEEP = 600, DAY = 3 * 3600;
// what the sky does, from the report's own codes (-SN, RA, FG...), how many miles one can see and whether clouds cover most of it
const sky = (codes, miles, cover) => /TS/.test(codes) ? 'storm' : /SN|SG|PL|GS/.test(codes) && !/VCSH/.test(codes) ? 'snow' : /RA|DZ/.test(codes) ? 'rain' : /FG/.test(codes) && miles <= 1 ? 'fog' : cover ? 'cloudy' : 'clear';
// the raw airport report: its friendlier fields are sometimes empty
export function readMetar(raw) { const m = String(raw || '').split(' RMK')[0], t = / (M?)(\d\d)\/(?:M?\d\d)?(?: |$)/.exec(m); if (!t) return null; const w = / (?:\d{3}|VRB)(\d{2,3})(?:G\d{2,3})?KT/.exec(m), codes = m.split(' ').slice(2).filter(q => /^(?:\+|-|VC)?(?:MI|PR|BC|DR|BL|SH|TS|FZ|DZ|RA|SN|SG|IC|PL|GR|GS|UP|BR|FG|FU|HZ)+$/.test(q)).join(' ');
  const v = / (?:(\d+) )?(M?)(\d+)(?:\/(\d+))?SM/.exec(m), miles = v ? (+(v[1] || 0)) + (v[4] ? v[3] / v[4] : +v[3]) : 10, type = sky(codes, miles, / (?:BKN|OVC|VV)\d{3}/.test(m));
  return { type, temp: (t[1] ? -1 : 1) * t[2], wind: w ? Math.round(w[1] * 5.144) / 10 : 0 }; }
// one reading of the airport: its raw report, or (Midway goes hours without one, Dec 30) its fields, where a reading without any cloud entry is only half a reading
export function readObs(p) { if (p.rawMessage) return readMetar(p.rawMessage); const t = p.temperature && p.temperature.value, L = p.cloudLayers || []; if (typeof t !== 'number' || !L.length) return null;
  const codes = (p.presentWeather || []).filter(w => !w.inVicinity).map(w => w.rawString || '').join(' '), see = p.visibility && p.visibility.value, wind = p.windSpeed && p.windSpeed.value;
  return { type: sky(codes, typeof see === 'number' ? see / 1609.34 : 10, L.some(c => /BKN|OVC|VV/.test(c.amount))), temp: Math.round(t) || 0, wind: typeof wind === 'number' ? Math.round(wind / 0.36) / 10 : 0 }; }
// inches in the daily report -> cm; T (a trace) or missing = 0 or null
export function readDepth(text) { const m = /SNOW DEPTH\s+(\d+|T|MM)/.exec(String(text || '')); return !m || m[1] === 'MM' ? null : m[1] === 'T' ? 0 : Math.round(m[1] * 25.4) / 10; }
const kept = async (key, secs, make) => { const C = globalThis.caches && caches.default, k = new Request('https://kept.invalid/' + key), hit = C && await C.match(k); if (hit) return hit.json(); const v = await make(); if (C && v !== undefined) await C.put(k, new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${secs}` } })); return v; };
const ask = async u => { const r = await fetch(u.startsWith('http') ? u : NWS + u, ASK); if (!r.ok) throw new Error('no answer'); return r.json(); };
async function weather() { try {
  const d = await kept('weather', KEEP, async () => { let p, w = null; for (const f of (await ask('stations/KMDW/observations?limit=40')).features || []) { p = f.properties || {}; if (Date.now() - new Date(p.timestamp) < 3 * 3600e3 && (w = readObs(p))) break; } if (!w) return { none: true };
    const snow = await kept('snow', DAY, async () => { try { const L = (await ask('products/types/CLI/locations/ORD'))['@graph'] || []; return L.length ? readDepth((await ask(NWS + 'products/' + String(L[0].id).replace(/[^\w-]/g, ''))).productText) : null; } catch { return null; } });
    return { ...w, snow, at: p.timestamp }; });
  if (d.none) return say(503, 'no weather'); return new Response(JSON.stringify(d), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' } }); } catch { return say(503, 'no weather'); } }
// the leaderboard (ui/best-times.js): one best time for each board and browser (id: a random number it made up, never shown). A time nobody can drive is refused:
// LEAST = the fewest seconds a race can take. Without an account a determined cheat gets in; what is odd can be deleted from the table
const LEAST = { 'lakefront-north': 60, 'old-town-loop': 25, 'lake-shore-sprint': 24, 'clark-street-dash': 25 }, BOARD = /^(?:m-)?[a-z0-9][a-z0-9-]{1,38}$/, BOARDS = 60;
const RUDE = /f+u+c+k|s+h+[i1]+t|n+[i1]+g+[e3a]|c+u+n+t|f+a+g|r+a+p+[e3]|h+[i1]+t+l+[e3]+r|n+a+z+[i1]/i;
async function score(req, env, url) { if (!env.DB) return say(503, 'no database'); await env.DB.prepare('CREATE TABLE IF NOT EXISTS scores (k TEXT, id TEXT, n TEXT, t REAL, at TEXT, PRIMARY KEY (k, id))').run();
  if (req.method === 'GET') { const L = (await env.DB.prepare('SELECT k, n, t FROM (SELECT k, n, t, ROW_NUMBER() OVER (PARTITION BY k ORDER BY t) AS r FROM scores) WHERE r <= 10 ORDER BY k, t').all()).results || [], out = {}; for (const q of L) (out[q.k] ||= []).push({ n: q.n, t: q.t });
    return new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=15', 'X-Content-Type-Options': 'nosniff' } }); }
  if (req.method !== 'POST') return say(405, 'GET or POST'); if (req.headers.get('Origin') !== url.origin) return say(403, 'not from here'); const body = await req.text(); if (body.length > 400) return say(413, 'too big'); let d; try { d = JSON.parse(body); } catch { return say(400, 'not readable'); }
  let n = str(d && d.n, 12).replace(/[^A-Za-z0-9 _.\-]/g, '').trim() || 'Player'; if (RUDE.test(n.replace(/[ _.\-]/g, ''))) n = 'Player';
  if (!d || !BOARD.test(d.k || '') || !/^[a-z0-9]{16}$/.test(d.id || '') || !Number.isFinite(d.t) || d.t < (LEAST[d.k] || 3) || d.t > 36000) return say(400, 'incomplete');
  const kinds = (await env.DB.prepare('SELECT COUNT(DISTINCT k) AS c, MAX(k = ?) AS has FROM scores').bind(d.k).first()) || {}; if (!kinds.has && kinds.c >= BOARDS) return say(400, 'unknown');
  await env.DB.prepare('INSERT INTO scores (k, id, n, t, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (k, id) DO UPDATE SET n = excluded.n, t = MIN(t, excluded.t), at = excluded.at').bind(d.k, d.id, n, Math.round(d.t * 100) / 100, new Date().toISOString()).run();
  return say(200, 'ok'); }
export default { async fetch(req, env) {
  const url = new URL(req.url); if (url.pathname === '/weather') return req.method === 'GET' ? weather() : say(405, 'GET only');
  if (url.pathname === '/score') return score(req, env, url);
  if (url.pathname !== '/report') return env.ASSETS.fetch(req);
  if (req.method !== 'POST') return say(405, 'POST only'); if (req.headers.get('Origin') !== url.origin) return say(403, 'not from here'); if (!env.DB) return say(503, 'no database');
  if (+(req.headers.get('Content-Length') || 0) > MAX) return say(413, 'too big'); const body = await req.text(); if (body.length > MAX) return say(413, 'too big');
  let d; try { d = JSON.parse(body); } catch { return say(400, 'not readable'); }
  const text = str(d && d.text, 1000); if (!d || text.length < 3 || !Number.isFinite(d.x) || !Number.isFinite(d.z) || Math.abs(d.x) > 20000 || Math.abs(d.z) > 20000) return say(400, 'incomplete');
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY, at TEXT NOT NULL, place TEXT, kind TEXT, text TEXT NOT NULL, x REAL, z REAL, build TEXT, view TEXT, photo TEXT, look TEXT)').run();
  // the newest HOUR reports: if the oldest of them is younger than an hour, that is enough for now. id = how many there have been
  const now = new Date(), last = await env.DB.prepare('SELECT at, id FROM reports ORDER BY id DESC LIMIT ?').bind(HOUR).all(), L = last.results || [];
  if (L.length >= HOUR && now - new Date(L[L.length - 1].at) < 3600000 || L.length && L[0].id >= ALL) return say(429, 'too many just now');
  await env.DB.prepare('INSERT INTO reports (at, place, kind, text, x, z, build, view, photo, look) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(now.toISOString(), str(d.at, 120), KINDS.includes(d.kind) ? d.kind : '', text, d.x, d.z, str(d.build, 40), pic(d.view, 120000), pic(d.photo, 380000), str(d.look, 80)).run();
  return say(200, 'ok'); } };
