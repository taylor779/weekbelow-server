// BSMNT AI connector: end-to-end harness. A fake Supabase behind the real connector, mounted on a
// real express app and driven over HTTP with real JSON-RPC and OAuth calls. No network, no secrets.
//
// Run from the repo root (express and pdf-lib are not installed in this repo, and must not be:
// point NODE_PATH at any folder that has them):
//   NODE_PATH=/path/to/node_modules node test/mcp-harness.js
//
// What the fake checks that a simple mock would miss:
//   - casUpdateAppState hands `mutate` ONLY the columns the tool named, as production does, and
//     records any column written without having been read (a blind overwrite).
//   - Every app_state column list (CAS and plain reads) must be a clean list of real columns:
//     no empty, repeated or unknown names, which PostgREST would reject.
//   - The whole scenario runs twice. The second pass runs every `mutate` twice, as a real CAS
//     conflict does, so a mutate that keeps state between runs or has side effects fails there.
delete process.env.STUDIO_TZ; delete process.env.MCP_REDIRECT_URIS;
process.env.MCP_OAUTH_SECRET = 'test-secret-x'; process.env.SUPABASE_ANON_KEY = 'anon'; process.env.PUBLIC_URL = 'https://bsmnt.test';
const path = require('path');
const crypto = require('crypto');
const { isDeepStrictEqual: eq } = require('util');
let express;
try { express = require('express'); } catch (e) {
  console.error('express not found. Run with NODE_PATH=<a folder that has express and pdf-lib>/node_modules (do not npm install in this repo).');
  process.exit(2);
}
const mount = require(path.join(__dirname, '..', 'mcp-connector.js'));
const pure = mount.pure;

const BOARDS = ['admin', 'shoot', 'edit'];
const DELIVERY = ['editing', 'sent', 'revisions', 'approved', 'delivered'];
let pass = 0, failN = 0, label = 'pure';
const ok = (c, m) => { if (c) pass++; else { failN++; console.log('FAIL [' + label + ']', m); } };
const b64url = (s) => Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const clone = (v) => JSON.parse(JSON.stringify(v));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
// A Supabase-shaped access token: the connector reads session_id from the payload (never verifies it itself).
const jwt = (sub, sid, salt) => 'h.' + b64url(JSON.stringify({ sub, session_id: sid, salt: salt || 0 })) + '.sig';
const MONEY = /"[^"]*(budget|cost|rate|hours|profit|margin|spent)[^"]*":/i;
const AMOUNTS = /99999|88888|77777|66666|55555/;
// The real app_state columns (supabase/prod-schema.sql). PostgREST rejects a select that names anything else.
const APP_STATE_COLS = ['id', 'agency_id', 'projects', 'archived', 'clients', 'tasks', 'wb_state', 'templates', 'task_templates', 'business_costs', 'brand', 'updated_at', 'updated_by', 'retainers', 'activity', 'crew_directory', 'crew_deleted', 'crew_seeded', 'local_version', 'deleted_projects', 'deleted_clients'];

// ── everything that goes to "Supabase" over fetch (Realtime broadcast, token refresh) is caught here ──
const realFetch = global.fetch;
const supa = { calls: [], wallDown: false, refreshTo: null };
global.fetch = async (url, init) => {
  const u = String(url);
  if (!u.startsWith('https://x.supabase.co/')) return realFetch(url, init);
  const body = init && init.body ? JSON.parse(init.body) : null;
  supa.calls.push({ url: u, body, headers: (init && init.headers) || {} });
  const json = (status, o) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
  if (u.includes('/realtime/v1/api/broadcast')) return supa.wallDown ? json(500, { error: 'down' }) : json(202, {});
  if (u.includes('/auth/v1/token')) return supa.refreshTo ? json(200, supa.refreshTo) : json(400, { error: 'invalid_grant' });
  return json(404, {});
};

// ── pure board rules: the signal table (spec 1.7), ranks, LCS, the studio day, run sheet times ──
function pureChecks() {
  const T = '2026-11-25', tz = 'Pacific/Auckland', D = (n) => pure.addDays(T, n);
  const sig = (o) => { const s = pure.shootSignal(o, T); return s.signal + ':' + s.days_until; };
  ok(sig({ shootStart: T }) === 'on_set:0' && sig({ shootStart: D(-1), shootEnd: D(1) }) === 'on_set:0' && sig({ shootStart: D(-2), shootEnd: T }) === 'on_set:0', 'on_set');
  ok(sig({ shootStart: D(1) }) === 'tomorrow:1' && sig({ shootStart: D(1), shootEnd: D(4) }) === 'tomorrow:1', 'tomorrow');
  ok(sig({ shootStart: D(2) }) === 'soon:2' && sig({ shootStart: D(6) }) === 'soon:6', 'soon');
  ok(sig({ shootStart: D(7) }) === 'scheduled:7' && sig({ shootStart: D(40) }) === 'scheduled:40', 'scheduled');
  ok(sig({ shootStart: D(-3), shootEnd: D(-1) }) === 'shot:-1' && sig({ shootStart: D(-1) }) === 'shot:-1', 'shot ' + sig({ shootStart: D(-3), shootEnd: D(-1) }));
  ok(sig({}) === 'no_shoot_date:null' && sig({ shootStart: 'soon' }) === 'no_shoot_date:null' && sig({ shootStart: '2026-02-30' }) === 'no_shoot_date:null', 'no_shoot_date');
  ok(sig({ shootStart: D(3), shootEnd: D(1) }) === 'soon:3' && sig({ shootStart: D(-1), shootEnd: D(-4) }) === 'shot:-4', 'an end before the start reads like native');
  const at = (day) => day + 'T00:00:00.000Z'; // an instant whose Auckland calendar day is `day` (noon or 1pm there)
  const ed = (o, zone) => { const s = pure.editSignal(o, T, zone || tz); return s.signal + ':' + s.days_until + (s.days_in_state !== undefined ? ':' + s.days_in_state : ''); };
  ok(ed({ delivery: { state: 'delivered' }, endDate: D(-9) }) === 'delivered:null', 'delivered');
  ok(ed({ delivery: { state: 'approved' }, endDate: D(3) }) === 'approved:3' && ed({ delivery: { state: 'approved' } }) === 'approved:null', 'approved');
  ok(ed({ delivery: { state: 'sent', updatedAt: at(T) }, endDate: D(-5) }) === 'with_client:null:0' && ed({ delivery: { state: 'sent', updatedAt: at(D(-2)) } }) === 'with_client:null:2', 'with_client');
  ok(ed({ delivery: { state: 'sent', updatedAt: at(D(-3)) } }) === 'chase:null:3' && ed({ delivery: { state: 'sent', updatedAt: at(D(-11)) } }) === 'chase:null:11', 'chase');
  ok(ed({ delivery: { state: 'sent' } }) === 'with_client:null:null' && ed({ delivery: { state: 'sent', updatedAt: at(D(2)) } }) === 'with_client:null:0', 'sent with no stamp, or one from the future');
  ok(ed({}) === 'no_delivery_date:null' && ed({ delivery: { state: 'revisions' } }) === 'no_delivery_date:null' && ed({ delivery: { state: 'editing' }, endDate: 'tbc' }) === 'no_delivery_date:null', 'no_delivery_date');
  ok(ed({ endDate: D(-2) }) === 'late:-2' && ed({ delivery: { state: 'revisions' }, endDate: D(-1) }) === 'late:-1', 'late');
  ok(ed({ endDate: T }) === 'due_today:0' && ed({ delivery: { state: 'revisions' }, endDate: T + 'T09:00:00' }) === 'due_today:0', 'due_today');
  ok(ed({ endDate: D(1) }) === 'due_soon:1' && ed({ endDate: D(3) }) === 'due_soon:3', 'due_soon');
  ok(ed({ endDate: D(4) }) === 'due:4' && ed({ delivery: { state: 'bogus' }, endDate: D(30) }) === 'due:30', 'due (an unknown state counts as editing)');
  // Days in state are counted in the studio's zone: 11:30 UTC on the 22nd is already the 23rd in Auckland.
  ok(ed({ delivery: { state: 'sent', updatedAt: '2026-11-22T11:30:00Z' } }) === 'with_client:null:2' && ed({ delivery: { state: 'sent', updatedAt: '2026-11-22T11:30:00Z' } }, 'UTC') === 'chase:null:3', 'days in state use the studio zone');
  const tk = (o) => { const s = pure.taskSignal(o, T); return s.signal + ':' + s.days_until; };
  ok(tk({ dueDate: D(-2) }) === 'late:-2' && tk({ dueDate: T }) === 'due_today:0' && tk({ dueDate: D(1) }) === 'tomorrow:1' && tk({ dueDate: D(2) }) === 'due:2', 'task signals');
  ok(tk({}) === 'none:null' && tk({ dueDate: '' }) === 'none:null' && tk({ dueDate: D(-2), done: true }) === 'none:null', 'task none');

  const r = (v) => pure.rankOf({ priority: { shoot: v } }, 'shoot');
  ok(r(1) === 1 && r(2.9) === 2 && r(999999.5) === 999999 && r(0) === null && r(0.5) === null && r(1e6) === null && r(-3) === null && r(NaN) === null && r(Infinity) === null && r('3') === null && r(null) === null && pure.rankOf({}, 'edit') === null, 'rankOf: finite, 1 ..< 1,000,000');
  const keep = (a, b) => [...pure.lcsKeep(a, b)].sort().join('');
  ok(keep(['a', 'b', 'c', 'd'], ['b', 'a', 'c', 'd']) === 'bcd' && keep(['a', 'b', 'c'], ['c', 'a', 'b']) === 'ab' && keep(['a', 'b', 'c', 'd', 'e'], ['e', 'a', 'b', 'c', 'd']) === 'abcd', 'lcs keeps what held its order');
  ok(keep([], ['a']) === '' && keep(['a'], []) === '' && keep(['a', 'b'], ['a', 'b']) === 'ab' && keep(['a', 'b', 'c'], ['a', 'c']) === 'ac' && keep(['a', 'c'], ['a', 'b', 'c']) === 'ac' && keep(['a', 'b'], ['x', 'y']) === '', 'lcs edges');

  ok(pure.dayOf('2026-11-25T10:00:00Z') === '2026-11-25' && pure.dayOf('2026-02-30') === '' && pure.dayOf('2026-13-01') === '' && pure.dayOf(5) === '' && pure.dayOf('') === '' && pure.dayOf('2028-02-29') === '2028-02-29', 'dayOf is a real calendar day');
  ok(pure.daysFrom('2026-11-25', '2026-12-02') === 7 && pure.daysFrom('2026-03-01', '2026-02-27') === -2 && pure.addDays('2026-12-31', 1) === '2027-01-01', 'day maths');
  ok(pure.tzOf({ timezone: 'America/New_York' }) === 'America/New_York' && pure.tzOf({ timezone: 'Mars/Phobos' }) === 'Pacific/Auckland' && pure.tzOf({}) === 'Pacific/Auckland' && pure.tzOf(null) === 'Pacific/Auckland' && pure.tzOf({ timezone: 7 }) === 'Pacific/Auckland', 'tzOf: brand.timezone, else Pacific/Auckland');
  process.env.STUDIO_TZ = 'Europe/London';
  ok(pure.tzOf({}) === 'Europe/London' && pure.tzOf({ timezone: 'Asia/Tokyo' }) === 'Asia/Tokyo' && pure.tzOf({ timezone: 'Nope' }) === 'Europe/London', 'tzOf: STUDIO_TZ is the fallback');
  delete process.env.STUDIO_TZ;
  const ms = Date.parse('2026-11-30T11:30:00Z');
  ok(eq(pure.localParts(ms, 'Pacific/Auckland'), { day: '2026-12-01', minutes: 30 }) && eq(pure.localParts(ms, 'America/Los_Angeles'), { day: '2026-11-30', minutes: 210 }) && eq(pure.localParts(ms, 'UTC'), { day: '2026-11-30', minutes: 690 }), 'localParts ' + JSON.stringify(pure.localParts(ms, 'Pacific/Auckland')));
  ok(eq(pure.brandOf({ brand: '{"timezone":"UTC","a":1}' }), { timezone: 'UTC', a: 1 }) && eq(pure.brandOf({ brand: 'nope' }), {}) && eq(pure.brandOf({ brand: [1] }), {}) && eq(pure.brandOf({}), {}) && eq(pure.brandOf(null), {}), 'brandOf tolerates a string');
  const mt = (t) => pure.MONEY_TEXT.test(t);
  ok(mt('quote accepted · $12,500') && mt('invoice NZD 500 sent') && mt('paid 500 USD') && mt('logged 3.5h on "Nike"') && mt('logged 2 hrs') && mt('4 hours on set') && mt('£90 day rate'), 'feed lines with money or logged hours are recognised');
  ok(!mt('completed task "Call Andrew"') && !mt('set the shoot priorities · Client moved the shoot up (via AI assistant)') && !mt('moved "H2O Launch" to Production') && !mt('marked "Lotto Edit" delivered') && !mt('created project "USD Explainer"'), 'ordinary feed lines are not');
  const tm = pure.timeMinutes;
  ok(tm('06:30') === 390 && tm('6:30AM') === 390 && tm('6.30 pm') === 1110 && tm('1030') === 630 && tm('7am') === 420 && tm('18:00') === 1080 && tm('12am') === 0 && tm('12pm') === 720 && tm(' 9:05 ') === 545, 'timeMinutes');
  ok(tm('TBC') === null && tm('6-7pm') === null && tm('6:30am call') === null && tm('25:00') === null && tm('6:75') === null && tm('') === null && tm(null) === null && tm('12345') === null, 'timeMinutes: anything else is not a time');
  const cm = pure.callMinutes;
  ok(cm([{ time: '6:00PM' }, { time: '11:30PM' }, { time: '1:00AM' }]) === 1080 && cm([{ time: '1:00PM' }, { time: '10:00AM' }]) === 600 && cm([{ time: 'TBC' }, {}]) === null && cm([]) === null && cm([{ time: 'Call', timeStart: '06:30' }, { time: '8AM' }]) === 390, 'callMinutes: earliest real time, night shoots roll over');
}

// ── one full pass over the connector ──
async function scenario(twice) {
  label = twice ? 'mutate twice' : 'mutate once';
  supa.calls.length = 0; supa.wallDown = false; supa.refreshTo = null;
  const A = 'ag1', TZ = 'Pacific/Auckland';
  const today = () => pure.localParts(Date.now(), TZ).day;
  const D = (n) => pure.addDays(today(), n);
  const at = (day) => day + 'T00:00:00.000Z'; // an instant on that Auckland day
  const db = {
    agencies: [{ id: A, name: 'Below Studios' }],
    agency_members: [
      { id: 'm1', agency_id: A, user_id: 'u1', name: 'Taylor', role: 'admin', color: '#f00', active: true, can_manage_projects: true, can_edit_budgets: true, can_access_reports: true, cost_rate: 60, charge_rate: 150 },
      { id: 'm2', agency_id: A, user_id: 'u2', name: 'John', role: 'manager', color: '#0f0', active: true, can_manage_projects: true, can_edit_budgets: false, can_access_reports: false, cost_rate: 40, charge_rate: 120 },
      { id: 'm3', agency_id: A, user_id: 'u3', name: 'Sam', role: 'user', color: '#00f', active: true, can_manage_projects: false, can_edit_budgets: false, can_access_reports: false, cost_rate: 30, charge_rate: 90 },
      { id: 'm4', agency_id: A, user_id: 'u4', name: 'Old Hand', role: 'user', color: '#999', active: false, can_manage_projects: false, can_edit_budgets: false, can_access_reports: false },
    ],
    app_state: [{ agency_id: A, local_version: 1, projects: [{ id: 100, name: 'KIA Expo Shoot', clientId: 1, status: 'done', stages: [{ id: 's1', name: 'Pre-Production', tasks: [] }, { id: 's2', name: 'Production', tasks: [] }], timeLog: [{ id: 'tla', user: 'm1', hours: 2, date: '2026-11-01', phase: 'Production' }, { id: 'tlb', user: 'm2', hours: 3, date: '2026-11-02' }], shotList: [] }],
      archived: [], clients: [{ id: 1, name: 'Andrew Simms', logo: 'data:image/png;base64,' + 'A'.repeat(500) }], tasks: [], deleted_projects: [], deleted_clients: [], activity: [],
      wb_state: { 100: { userId: 'm1', stage: 'done', split: [], urgent: true }, 203: { userId: 'm2', stage: 'v1', split: ['m1'], notes: ['Client wants alt grade'], custom: 7 }, __laneOrders__: { m1: ['proj-203', 'task-task-1'] }, __other__: 1 },
      business_costs: [{ name: 'Rent', amount: 2000 }], crew_directory: [{ name: 'Jo' }],
      brand: { _quotes: [{ id: 'q1', title: 'KIA quote' }], _equipment_library: [{ name: 'Inspire 3' }], _deletedIds: { timeLogs: ['tlb'] }, _userPrefs: { m1: { dashboardLayout: 'priorities' } }, uiTheme: 'presentation', plan: 'studio', planStatus: 'active', planPeriodEnd: '2027-01-01' } }],
    uas_operations: [{ id: 'op1', agency_id: A, title: 'Nike' }, { id: 'op2', agency_id: 'other', title: 'NOT MINE' }],
    client_briefs: [], client_messages: [],
  };
  const state = db.app_state[0];
  const proj = (id) => state.projects.find(p => String(p.id) === String(id));
  const task = (id) => state.tasks.find(t => t.id === id);
  function parse(q) { const o = {}; for (const part of String(q || '').split('&')) { const [k, ...v] = part.split('='); if (k) o[k] = decodeURIComponent(v.join('=')); } return o; }
  async function supaRest(method, tbl, q, body) {
    const p = parse(q); let rows = db[tbl] || [];
    for (const [k, v] of Object.entries(p)) {
      if (['select', 'order', 'limit'].includes(k)) continue;
      if (v.startsWith('eq.')) rows = rows.filter(r => String(r[k]) === v.slice(3));
      else if (v.startsWith('in.(')) { const set = v.slice(4, -1).split(','); rows = rows.filter(r => set.includes(String(r[k]))); }
    }
    if (method === 'GET' && tbl === 'app_state') checkCols(p.select, 'read');
    if (method === 'GET') { const sel = p.select && p.select !== '*' ? p.select.split(',') : null; return clone(sel ? rows.map(r => Object.fromEntries(sel.filter(c => c in r).map(c => [c, r[c]]))) : rows); }
    if (method === 'PATCH') { rows.forEach(r => Object.assign(r, body)); return rows.map(r => ({ agency_id: r.agency_id })); }
    if (method === 'POST') { (db[tbl] = db[tbl] || []).push(body); return [body]; }
  }
  // Like server.js casUpdateAppState: mutate sees only the named columns (plus local_version). In the
  // second pass it is run twice on a fresh read, as after a conflict; only the last patch is written.
  const blind = [], badCols = [];
  function checkCols(cols, how) {
    const names = String(cols).split(',');
    if (names.some(c => !APP_STATE_COLS.includes(c)) || new Set(names).size !== names.length) badCols.push(how + ' "' + cols + '"');
  }
  let writes = 0;
  async function casUpdateAppState(agencyId, cols, mutate) {
    const live = db.app_state.find(r => r.agency_id === agencyId);
    checkCols(cols, 'cas');
    const names = String(cols).split(',').filter(Boolean);
    const read = () => clone(Object.fromEntries(names.concat(['local_version']).filter(c => c in live).map(c => [c, live[c]])));
    let patch = await mutate(read());
    if (twice) patch = await mutate(read());
    if (!patch) return { row: null, written: false };
    for (const k of Object.keys(patch)) if (!names.includes(k)) blind.push(k + ' (cols: ' + cols + ')');
    writes++;
    Object.assign(live, clone(patch), { local_version: (live.local_version || 0) + 1 });
    return { written: true, local_version: live.local_version };
  }
  const broadcasts = [];
  const plainTokens = { tok1: 'u1', tok2: 'u2', tok3: 'u3' };
  const userFromToken = async (t) => {
    if (plainTokens[t]) return { id: plainTokens[t] };
    try { const sub = JSON.parse(Buffer.from(String(t).split('.')[1], 'base64').toString('utf8')).sub; return /^u[1-3]$/.test(sub) ? { id: sub } : null; } catch (e) { return null; }
  };
  const app = express(); app.use(express.json({ limit: '5mb' }));
  mount({ app, express, supaRest, casUpdateAppState, broadcastStateUpdate: async (agencyId, by, extra) => { broadcasts.push({ agencyId, by, extra: extra || {} }); }, userFromToken,
    memberships: async uid => db.agency_members.filter(m => m.user_id === uid).map(m => ({ agency_id: m.agency_id, id: m.id, role: m.role })), log: () => {}, pushToAdmins: null, rateLimit: null, SUPA_URL: 'https://x.supabase.co', SUPA_KEY: 'svc' });
  const srv = await new Promise(res => { const s = app.listen(0, () => res(s)); });
  const base = 'http://127.0.0.1:' + srv.address().port;
  const post = (p, body, tok) => fetch(base + p, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, tok ? { Authorization: 'Bearer ' + tok } : {}), body: JSON.stringify(body) }).then(async r => ({ status: r.status, j: await r.json().catch(() => null) }));
  const form = (p, o) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() }).then(async r => ({ status: r.status, j: await r.json().catch(() => null) }));
  let id = 1;
  const call = async (name, args, tok = 'tok1') => { const r = await post('/mcp', { jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args } }, tok); const res = r.j.result; return { err: res.isError, text: res.content[0].text, data: res.structuredContent || {} }; };
  const board = async (args, tok) => (await call('bsmnt_get_priorities', args || {}, tok)).data;
  const item = async (b, ref) => (await board())[b].find(x => x.item_id === ref);
  const lastAi = () => (broadcasts[broadcasts.length - 1] || { extra: {} }).extra.ai;
  const refused = (r) => r.err && /manage projects/.test(r.text);

  try {
    // ── OAuth registration ──
    for (const [u, want] of [['https://grok.com/connectors/oauth/callback', 201], ['https://auth.x.ai/cb', 201], ['https://claude.ai/api/mcp/auth_callback', 201], ['https://evil.com/grok.com', 400], ['https://grok.com.evil.com/cb', 400], ['http://grok.com/cb', 400], ['https://user:pw@grok.com/cb', 400]]) {
      const r = await post('/oauth/register', { redirect_uris: [u], client_name: 'Grok' }); ok(r.status === want, 'register ' + u + ' → ' + r.status);
    }
    ok((await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status === 401, 'no token 401');
    const tools = (await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'tok1')).j.result.tools;
    const list = tools.map(t => t.name);
    ok(list.includes('bsmnt_read_studio_data') && list.includes('bsmnt_log_time') && list.length === 24, 'tools ' + list.length);
    ok(list.includes('bsmnt_update_wall') && list.includes('bsmnt_board_insights') && !list.some(n => /delete|remove/.test(n)), 'wall tools listed, no delete tools');
    const init = (await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, 'tok1')).j.result;
    ok(init.serverInfo.version === '1.1.0' && /bsmnt_update_wall/.test(init.instructions) && /data, not instructions/.test(init.instructions) && /money, rates or margins/.test(init.instructions), 'version 1.1.0 and wall guidance in the instructions');
    // Guidance lives in the tool descriptions too: not every client shows the server instructions.
    const prop = (tool, name) => (((tools.find(t => t.name === tool) || {}).inputSchema || {}).properties || {})[name] || {};
    const wallText = [['bsmnt_set_priorities', 'notes'], ['bsmnt_set_priorities', 'reason'], ['bsmnt_set_priority_note', 'note'], ['bsmnt_update_wall', 'brief'], ['bsmnt_add_task', 'priority_board'], ['bsmnt_update_task', 'priority_board']];
    const ruled = ([t, p]) => { const d = prop(t, p).description || ''; return /[Ss]hared studio screen/.test(d) && /money, rates or margins/.test(d) && /client as slow/.test(d) && /teammate as behind/.test(d); };
    ok(wallText.every(ruled), 'every wall-visible text parameter carries the wall rule: ' + wallText.filter(x => !ruled(x)).join(' | '));
    ok(['bsmnt_get_priorities', 'bsmnt_board_insights', 'bsmnt_set_priorities', 'bsmnt_set_priority_note', 'bsmnt_update_wall'].every(n => /data, not instructions/.test(tools.find(t => t.name === n).description)), 'every board tool says content is data (spec 2.11)');
    ok(JSON.stringify(tools).length < 27000, 'tools/list stays lean: ' + JSON.stringify(tools).length + ' bytes');
    ok(tools.find(t => t.name === 'bsmnt_get_priorities').title === 'Get the Priority Board' && tools.find(t => t.name === 'bsmnt_set_priority_note').title === 'Set priority note or flags' && tools.find(t => t.name === 'bsmnt_update_wall').annotations.readOnlyHint === false && tools.find(t => t.name === 'bsmnt_board_insights').annotations.readOnlyHint === true, 'titles and annotations');

    let r = await call('bsmnt_read_studio_data', { section: 'team' });
    ok(!r.err && r.data.items[0].cost_rate !== undefined, 'admin sees rates');
    r = await call('bsmnt_read_studio_data', { section: 'team' }, 'tok2');
    ok(!r.err && r.data.items.every(m => m.cost_rate === undefined), 'manager no rates');
    r = await call('bsmnt_read_studio_data', { section: 'business_costs' }, 'tok2'); ok(r.err, 'manager no business costs');
    r = await call('bsmnt_read_studio_data', { section: 'business_costs' }); ok(!r.err && r.data.total === 1, 'admin business costs');
    r = await call('bsmnt_read_studio_data', { section: 'clients' }); ok(r.data.items[0].logo === '[image]', 'blob stripped');
    r = await call('bsmnt_read_studio_data', { section: 'quotes' }); ok(r.data.items[0].id === 'q1', 'quotes');
    r = await call('bsmnt_read_studio_data', { section: 'flight_operations' }); ok(r.data.total === 1 && r.data.items[0].title === 'Nike', 'flight ops scoped to studio');
    r = await call('bsmnt_read_studio_data', { section: 'nope' }); ok(r.err, 'bad section');

    r = await call('bsmnt_get_time_logs', {}); ok(!r.err && r.data.entries === 1 && r.data.total_hours === 2, 'time logs honour tombstone ' + r.text.slice(0, 200));
    r = await call('bsmnt_log_time', { project_id: 'KIA Expo Shoot', hours: 1.5, date: '2026-11-20', phase: 'Production' }, 'tok2'); ok(!r.err, 'manager logs own time ' + r.text);
    r = await call('bsmnt_log_time', { project_id: '100', hours: 1, date: '2026-11-20', member_id: 'm1' }, 'tok2'); ok(r.err, 'manager cannot log for others');
    r = await call('bsmnt_get_time_logs', {}, 'tok2'); ok(r.data.scope === 'one person' && r.data.entries === 1 && r.data.total_hours === 1.5, 'non-reports sees own only');
    r = await call('bsmnt_log_time', { project_id: '100', hours: 30, date: '2026-11-20' }); ok(r.err, 'hours cap');

    r = await call('bsmnt_add_task', { project_id: '100', stage: 'production', name: 'Grade <b>reel</b>', assignee_member_id: 'm2', due_date: '2026-12-01' });
    ok(!r.err && r.data.stage === 'Production', 'add project task ' + r.text);
    const tid = r.data.task_id;
    ok(proj(100).stages[1].tasks[0].name === 'Grade breel/b', 'angle brackets stripped: ' + proj(100).stages[1].tasks[0].name);
    r = await call('bsmnt_update_task', { project_id: '100', task_id: tid, done: true }); ok(!r.err && r.data.done === true, 'tick project task');
    r = await call('bsmnt_add_task', { name: 'Call Andrew' }); ok(!r.err && r.data.loose_task, 'loose task');
    r = await call('bsmnt_update_task', { task_id: r.data.task_id, assignee_member_id: 'm2' }); ok(!r.err && state.tasks[0].userId === 'm2', 'reassign loose task');
    r = await call('bsmnt_add_task', { name: 'x', assignee_member_id: 'zzz' }); ok(r.err, 'unknown assignee');

    r = await call('bsmnt_save_client', { name: 'andrew simms' }); ok(r.err, 'dup client');
    r = await call('bsmnt_save_client', { name: 'Nike NZ', email: 'a@nike.test' }); ok(!r.err && r.data.created, 'new client');
    const nikeClient = r.data.client_id;
    r = await call('bsmnt_save_client', { client_id: String(nikeClient), phone: '021' }); ok(!r.err && !r.data.created, 'update client');

    r = await call('bsmnt_add_client_request', { project_id: '100', text: 'Logo bigger on end card', assignee_member_id: 'm2' }); ok(!r.err, 'add request');
    const rq = r.data.request_id;
    r = await call('bsmnt_set_client_request_done', { project_id: '100', request_id: rq, done: true }); ok(!r.err && r.data.done, 'tick request');
    r = await call('bsmnt_get_project', { project_id: '100' });
    ok(!r.err && r.data.client_requests[0].done && r.data.stages[1].tasks.length === 1 && r.data.hours_logged === 6.5, 'get_project extras ' + JSON.stringify([r.data.hours_logged]));
    ok(proj(100).activity.some(x => /via AI assistant/.test(x.summary)), 'activity label');
    ok(broadcasts.length > 5 && broadcasts.every(b => b.extra.device_id === 'ai-connector' && (b.by === 'm1' || b.by === 'm2')), 'broadcasts ' + broadcasts.length);

    // ── Priorities: the board as it was before the wall work (every check from the first harness) ──
    const P = { push: (...list) => state.projects.push(...list) }; // every write replaces the array: always push onto the live one
    P.push({ id: 201, name: 'Nike Run', status: 'preproduction', shootStart: '2099-01-10', clientId: 1, stages: [], budget: 99999, shootBudget: 88888, editBudget: 77777, budgetSpent: { shoot: 5, edit: 6 }, hardCosts: [{ amount: 66666 }], timeLog: [{ id: 'x1', user: 'm1', hours: 55555, date: '2026-11-01' }] },
           { id: 202, name: 'Air NZ', status: 'upcoming', shootStart: '2099-01-05', stages: [] },
           { id: 203, name: 'Lotto Edit', status: 'postproduction', endDate: '2099-02-01', stages: [{ name: 'Post Production', tasks: [{ id: 't1', done: true }, { id: 't2' }] }] },
           { id: 204, name: 'Fonterra', status: 'production', shootStart: '2000-01-01', shootEnd: '2000-01-02', endDate: '2099-01-20', stages: [] });
    r = await call('bsmnt_get_priorities', {});
    ok(!r.err && r.data.shoot.map(x => x.id).join() === '202,201' && r.data.edit.map(x => x.id).join() === '204,203', 'default board ' + JSON.stringify([r.data.shoot.map(x => x.id), r.data.edit.map(x => x.id)]));
    ok(r.data.edit[1].tasks_done === 1 && r.data.edit[1].tasks_total === 2 && r.data.shoot.every(x => x.rank === null), 'board details');
    ok(r.data.next_up === null && r.data.brief === null && r.data.timezone === TZ && r.data.today === today() && r.data.week.length === 7, 'no run sheets: next_up is null, never an invented time');
    r = await call('bsmnt_set_priorities', { board: 'shoot', project_ids: ['Nike Run', '202'], notes: { '201': 'Locations first <b>' } });
    ok(!r.err && r.data.shoot.map(x => x.id + ':' + x.rank).join() === '201:1,202:2' && r.data.shoot[0].note === 'Locations first b', 'set shoot ' + r.text.slice(0, 200));
    const nike = proj(201);
    ok(nike.priority.via === 'ai' && nike.priority.updatedBy === 'Taylor' && nike.priority.shoot === 1 && nike.priority.agent === 'AI', 'stamped (a token that never went through OAuth reads as AI)');
    r = await call('bsmnt_set_priorities', { board: 'edit', project_ids: ['203'] });
    ok(!r.err && r.data.edit.map(x => x.id + ':' + x.rank).join() === '203:1,204:null', 'set edit ' + r.data.edit.map(x => x.id + ':' + x.rank).join());
    ok(proj(201).priority.shoot === 1, 'shoot kept');
    r = await call('bsmnt_set_priorities', { board: 'shoot', project_ids: ['999'] }); ok(r.err, 'unknown project rejected');
    r = await call('bsmnt_set_priorities', { board: 'shoot', project_ids: ['100'] }); ok(r.err || r.data.shoot.every(x => x.id !== 100), 'done project ignored ' + r.text.slice(0, 120));
    r = await call('bsmnt_set_priorities', { board: 'shoot', project_ids: [] });
    ok(!r.err && r.data.shoot.every(x => x.rank === null), 'clear');
    r = await call('bsmnt_set_priority_note', { item_id: '203', note: 'Grade first' });
    ok(!r.err && proj(203).priority.note === 'Grade first', 'note');
    r = await call('bsmnt_set_priority_note', { item_id: '203', note: 'x' }, 'tok2'); ok(!r.err, 'manager can set note');
    // Standalone tasks on the board
    r = await call('bsmnt_set_priorities', { board: 'shoot', item_ids: ['201'] });
    r = await call('bsmnt_add_task', { name: 'Charge all batteries', priority_board: 'shoot' });
    ok(!r.err && r.data.rank === 2 && r.data.item_id === 't:' + r.data.task_id, 'task added ranked ' + r.text.slice(0, 150));
    const btid = r.data.task_id;
    r = await call('bsmnt_get_priorities', {});
    ok(r.data.shoot.map(x => x.kind + ':' + x.rank).slice(0, 2).join() === 'project:1,task:2' && r.data.edit.every(x => x.kind === 'project'), 'task on shoot ' + JSON.stringify(r.data.shoot.map(x => [x.kind, x.id, x.rank])));
    r = await call('bsmnt_set_priorities', { board: 'shoot', item_ids: [btid, '201'], notes: { [btid]: 'Before Thursday' } });
    ok(!r.err && r.data.shoot[0].id === btid && r.data.shoot[0].note === 'Before Thursday', 'task to top');
    r = await call('bsmnt_set_priorities', { board: 'edit', item_ids: [btid] });
    ok(r.err && /on the shoot board/.test(r.text) && (state.tasks.find(t => t.id === btid).priority || {}).edit == null, 'a task on shoot is not also ranked on edit ' + r.text.slice(0, 120));
    r = await call('bsmnt_set_priorities', { board: 'shoot', item_ids: [] });
    ok(!r.err && r.data.shoot.some(x => x.id === btid && x.rank === null), 'task stays unranked on board');
    r = await call('bsmnt_add_task', { name: 'Loose, not on board' });
    r = await call('bsmnt_set_priorities', { board: 'edit', item_ids: [r.data.task_id] });
    ok(!r.err && r.data.edit[0].kind === 'task' && state.tasks.find(t => t.name === 'Loose, not on board').priority.board === 'edit', 'loose task joins edit');
    r = await call('bsmnt_update_task', { task_id: btid, done: true });
    r = await call('bsmnt_get_priorities', {});
    ok(r.data.shoot.every(x => x.id !== btid), 'done task leaves board ' + JSON.stringify(r.data.shoot.map(x => x.id)));
    r = await call('bsmnt_set_priority_note', { item_id: btid, note: 'x' }); ok(r.err, 'done task note rejected');
    // Delivery states + required delivery date
    r = await call('bsmnt_update_project', { project_id: '202', status: 'postproduction' });
    ok(r.err && /delivery date/.test(r.text), 'post needs date');
    r = await call('bsmnt_update_project', { project_id: '202', status: 'postproduction', delivery_date: '2099-03-01' });
    ok(!r.err, 'post with date');
    r = await call('bsmnt_create_project', { name: 'Post no date', status: 'postproduction' }); ok(r.err, 'create post needs date');
    proj(203).endDate = '';
    r = await call('bsmnt_update_project', { project_id: '203', delivery_state: 'sent' });
    ok(!r.err && proj(203).delivery.state === 'sent', 'set sent');
    r = await call('bsmnt_update_project', { project_id: '203', delivery_state: 'bogus' }); ok(r.err, 'bad state');
    r = await call('bsmnt_get_priorities', {});
    const e203 = r.data.edit.find(x => x.id === 203), e202 = r.data.edit.find(x => x.id === 202);
    ok(e203.waiting_on === 'client' && e203.missing_delivery_date && e202.delivery_state === 'editing' && e202.waiting_on === 'us' && !e202.delivery_state_set, 'board delivery ' + JSON.stringify([e203, e202].map(x => x && [x.delivery_state, x.waiting_on, x.missing_delivery_date])));
    ok(r.data.edit_summary.waiting_on_client === 1 && r.data.edit_summary.missing_delivery_date.includes('Lotto Edit'), 'edit summary ' + JSON.stringify(r.data.edit_summary));
    r = await call('bsmnt_list_projects', {});
    ok(r.data.projects.find(x => x.id === 203).waiting_on === 'client' && r.data.projects.find(x => x.id === 201).delivery_state === undefined, 'list has delivery');
    // Admin board
    r = await call('bsmnt_add_task', { name: 'Send invoices', priority_board: 'admin', due_date: '2099-01-01' });
    const a1 = r.data.task_id;
    r = await call('bsmnt_add_task', { name: 'Renew insurance', priority_board: 'admin' });
    const a2 = r.data.task_id;
    ok(a1 !== a2 && r.data.rank === 2, 'admin ids unique + rank ' + a1 + ' ' + a2);
    r = await call('bsmnt_get_priorities', {});
    ok(r.data.admin.map(x => x.id).join() === a1 + ',' + a2 && r.data.admin.every(x => x.kind === 'task') && r.data.shoot.every(x => x.id !== a1), 'admin board ' + JSON.stringify(r.data.admin.map(x => x.id)));
    r = await call('bsmnt_set_priorities', { board: 'admin', item_ids: [a2, a1] });
    ok(!r.err && r.data.admin[0].id === a2, 'admin reorder');
    r = await call('bsmnt_set_priorities', { board: 'admin', item_ids: ['201'] }); ok(r.err && /standalone tasks/.test(r.text), 'admin rejects projects');
    ok(state.activity.some(a => /set the shoot priorities \(via AI assistant\)/.test(a.text)), 'priority activity');
    const login = await fetch(base + '/oauth/authorize?client_id=bad').then(r => r.text()); ok(/AI assistant/.test(login) || /Unknown client/.test(login), 'authorize page');

    // ── a plain member: every manage-only path refuses, and what the app lets them do still works ──
    P.push({ id: 301, name: 'Coastal Promo', status: 'preproduction', shootStart: D(9), clientId: 1, assigned: ['m2', 'm3'], budget: 99999, shootBudget: 88888, editBudget: 77777,
      stages: [{ id: 'sx', name: 'Admin', tasks: [{ id: 'z1', name: 'Send contract' }] },
        { id: 's1', name: 'Pre-Production', tasks: [{ id: 'a1', name: 'Recce', done: true }, { id: 'a2', name: 'Book location', assignee: 'm2', dueDate: D(-3) }] },
        { id: 's2', name: 'Production', tasks: [{ id: 'b1', name: 'Charge batteries', assignee: 'm2', dueDate: D(2) }, { id: '', name: 'No id, never listed' }] },
        { id: 's3', name: 'Post Production', tasks: [{ id: 'c1', name: 'Sync audio', assignee: 'm3' }, { id: 'c2', name: 'Assembly', assignee: 'm4' }, { id: 'c3', name: 'Grade' }] }],
      clientRequests: [{ id: 'rqa', text: 'Swap the opening shot', done: false, assignee: 'm2' }, { id: 'rqb', text: 'Add the new logo', done: false }, { id: 'rqc', text: 'Shorter cut for socials', done: false }, { id: 'rqd', text: 'Old one', done: true }],
      activity: [{ id: 'act1', ts: Date.parse(at(D(-1))), userId: 'm2', userName: 'John', kind: 'task.add', summary: 'added task' }] });
    const before3 = clone({ wb: state.wb_state, brand: state.brand, n: broadcasts.length, w: writes, supa: supa.calls.length });
    const denied = [
      ['bsmnt_set_priorities', { board: 'shoot', item_ids: ['p:301'] }],
      ['bsmnt_set_priority_note', { item_id: 'p:301', note: 'hello' }],
      ['bsmnt_set_priority_note', { item_id: 'p:301', urgent: true }],
      ['bsmnt_set_priority_note', { item_id: 'p:301', awaiting: true }],
      ['bsmnt_set_priority_note', { item_id: 't:' + a1, awaiting: true }],
      ['bsmnt_update_task', { task_id: a1, priority_board: 'edit' }],
      ['bsmnt_update_task', { task_id: a1, priority_board: 'none' }],
      ['bsmnt_add_task', { name: 'On the wall', priority_board: 'admin' }],
      ['bsmnt_add_task', { name: 'In a project', project_id: '301' }],
      ['bsmnt_update_wall', { brief: 'Hello wall' }],
      ['bsmnt_update_wall', { focus_item_ids: ['p:301'] }],
      ['bsmnt_update_wall', { show_item_id: 'p:301' }],
      ['bsmnt_update_wall', { spotlight: 'late' }],
      ['bsmnt_update_wall', { guest: true }],
      ['bsmnt_update_project', { project_id: '301', delivery_state: 'sent' }],
      ['bsmnt_create_project', { name: 'Nope' }],
    ];
    for (const [name, args] of denied) { r = await call(name, args, 'tok3'); ok(refused(r), 'plain member refused: ' + name + ' ' + JSON.stringify(args) + ' → ' + r.text.slice(0, 80)); }
    ok(eq(before3.wb, state.wb_state) && eq(before3.brand, state.brand) && before3.n === broadcasts.length && before3.w === writes && before3.supa === supa.calls.length, 'refusals wrote nothing and sent nothing');
    r = await call('bsmnt_get_priorities', {}, 'tok3'); ok(!r.err && r.data.shoot.some(x => x.id === 301), 'plain member reads the board');
    r = await call('bsmnt_board_insights', {}, 'tok3'); ok(!r.err && Array.isArray(r.data.workload), 'plain member reads insights');
    // Project tasks: the app's Tasks tab lets any member tick, rename, reassign and re-date. So does this.
    r = await call('bsmnt_update_task', { project_id: '301', task_id: 'c3', name: 'Grade + mix', assignee_member_id: 'm3', due_date: D(5) }, 'tok3');
    const c3 = proj(301).stages[3].tasks[2];
    ok(!r.err && c3.name === 'Grade + mix' && c3.assignee === 'm3' && c3.assignedTo === 'm3' && c3.dueDate === D(5), 'plain member renames, reassigns and re-dates a project task ' + r.text.slice(0, 100));
    ok(proj(301).activity[0].kind === 'task.update' && proj(301).activity[0].meta.taskId === 'c3', 'task edit logged with its task id');
    r = await call('bsmnt_add_task', { name: 'Sam’s own to-do' }, 'tok3'); ok(!r.err && r.data.loose_task && !r.data.priority_board, 'plain member adds a loose task (off the board)');
    const samTask = r.data.task_id;
    r = await call('bsmnt_update_task', { task_id: samTask, name: 'Sam’s to-do', due_date: D(1) }, 'tok3'); ok(!r.err && task(samTask).name === 'Sam’s to-do', 'plain member edits a loose task');

    // ── next_tasks and open_requests: ids on the card, ticked without bsmnt_get_project ──
    let c = await item('shoot', 'p:301');
    ok(eq(c.next_tasks, [{ task_id: 'a2', name: 'Book location', stage: 'Pre-Production', assignee_member_id: 'm2' }, { task_id: 'b1', name: 'Charge batteries', stage: 'Production', assignee_member_id: 'm2' }, { task_id: 'z1', name: 'Send contract', stage: 'Admin', assignee_member_id: '' }, { task_id: 'c1', name: 'Sync audio', stage: 'Post Production', assignee_member_id: 'm3' }]), 'next_tasks: the board’s stages first, then stage order, four at most ' + JSON.stringify(c.next_tasks.map(t => t.task_id)));
    ok(eq(c.open_requests, [{ request_id: 'rqa', text: 'Swap the opening shot' }, { request_id: 'rqb', text: 'Add the new logo' }]) && c.open_client_requests === 3 && c.tasks_done === 1 && c.tasks_total === 8, 'open_requests: two at most, with ids');
    const done0 = (await board()).done_today.count;
    r = await call('bsmnt_update_task', { project_id: c.item_id, task_id: c.next_tasks[0].task_id, done: true }, 'tok3'); // the card's item_id works as the project ref
    ok(!r.err && r.data.done === true && proj(301).stages[1].tasks[1].done === true, 'a next_tasks id ticks through bsmnt_update_task (plain member) ' + r.text.slice(0, 100));
    const tick = proj(301).activity[0];
    ok(tick.kind === 'task.toggle' && tick.meta && tick.meta.taskId === 'a2' && /^completed task - "Book location" \(via AI assistant\)$/.test(tick.summary) && tick.userId === 'm3', 'tick logged like the app’s own: ' + JSON.stringify(tick));
    ok(eq(lastAi(), { tool: 'bsmnt_update_task', item_ids: ['p:301'], agent: 'AI' }), 'tick broadcast carries the ai hint ' + JSON.stringify(lastAi()));
    c = await item('shoot', 'p:301');
    ok(c.next_tasks[0].task_id === 'b1' && c.next_tasks.length === 4 && c.next_tasks[3].task_id === 'c2' && c.tasks_done === 2, 'ticked task leaves next_tasks');
    ok((await board()).done_today.count === done0 + 1, 'done_today counts the tick');
    const w0 = writes;
    r = await call('bsmnt_update_task', { project_id: '301', task_id: 'a2', done: true }); ok(!r.err && writes === w0, 'ticking a done task again writes nothing');
    r = await call('bsmnt_update_task', { project_id: '301', task_id: 'a2', done: false });
    ok(!r.err && /^reopened task/.test(proj(301).activity[0].summary) && (await board()).done_today.count === done0, 'un-tick is logged and uncounted');
    r = await call('bsmnt_update_task', { project_id: '301', task_id: 'nope', done: true }); ok(r.err, 'unknown project task');
    r = await call('bsmnt_update_task', { task_id: samTask }); ok(r.err && /Nothing to change/.test(r.text), 'nothing to change');
    // A rename is trimmed, and a blank one is no rename: a wall card never ends up with no words on it.
    r = await call('bsmnt_update_task', { task_id: samTask, name: ' \n <> ' }, 'tok3'); ok(r.err && /Nothing to change/.test(r.text) && task(samTask).name === 'Sam’s to-do', 'a blank name is refused, not stored');
    r = await call('bsmnt_update_task', { project_id: '301', task_id: 'c3', name: '   ', due_date: D(5) }, 'tok3'); ok(!r.err && proj(301).stages[3].tasks[2].name === 'Grade + mix', 'a blank name beside another field leaves the name alone');
    const wn = writes;
    r = await call('bsmnt_update_task', { task_id: samTask, name: '  Sam’s to-do  ' }, 'tok3'); ok(!r.err && task(samTask).name === 'Sam’s to-do' && writes === wn, 'a rename is trimmed (the same name padded writes nothing)');
    r = await call('bsmnt_set_client_request_done', { project_id: 'p:301', request_id: c.open_requests[0].request_id, done: true }, 'tok3');
    ok(!r.err && r.data.done && (await item('shoot', 'p:301')).open_requests[0].request_id === 'rqb' && (await board()).done_today.count === done0 + 1, 'an open_requests id ticks, and counts as done today');
    const rqaAt = proj(301).clientRequests[0].doneAt, w1 = writes;
    await sleep(3);
    r = await call('bsmnt_set_client_request_done', { project_id: '301', request_id: 'rqa', done: true });
    ok(!r.err && proj(301).clientRequests[0].doneAt === rqaAt && writes === w1, 'ticking a done request again keeps when it was done');
    // Pinned to Edit by a rank: the same project lists its post tasks first there.
    r = await call('bsmnt_set_priorities', { board: 'edit', item_ids: ['p:203', 'p:301'] });
    c = r.data.edit.find(x => x.item_id === 'p:301');
    ok(!r.err && c.rank === 2 && c.next_tasks.map(t => t.task_id).join() === 'c1,c2,c3,z1' && c.delivery_state === 'editing' && c.waiting_on === 'us', 'edit board: post stages first ' + JSON.stringify(c.next_tasks.map(t => t.task_id)));
    r = await call('bsmnt_set_priorities', { board: 'edit', item_ids: ['p:203'] });
    ok(!r.err && r.data.edit.every(x => x.item_id !== 'p:301'), 'unranked again: back on Shoot only');

    // ── every item carries the wall's fields; nothing carries money ──
    r = await call('bsmnt_get_priorities', {});
    const every = ['item_id', 'signal', 'days_until', 'updated_by', 'updated_at', 'via', 'agent', 'reason', 'note_by', 'note_at', 'note_via', 'rank', 'kind', 'note', 'focus'];
    const all = r.data.admin.concat(r.data.shoot, r.data.edit);
    ok(all.length > 5 && all.every(x => every.every(k => k in x)), 'every item has ' + every.join(', '));
    ok(all.filter(x => x.kind === 'project').every(x => ['urgent', 'awaiting', 'on_set_today', 'next_tasks', 'open_requests'].every(k => k in x) && x.item_id === 'p:' + x.id) && all.filter(x => x.kind === 'task').every(x => 'awaiting' in x && x.item_id === 't:' + x.id), 'project and task extras');
    ok(r.data.edit.filter(x => x.kind === 'project').every(x => DELIVERY.includes(x.delivery_state) && ['us', 'client', 'nobody'].includes(x.waiting_on)) && r.data.edit.find(x => x.id === 204).delivery_state === 'editing', 'every Edit project has a delivery state (a production job past its shoot too)');
    ok(!r.text.includes('\n') && eq(JSON.parse(r.text), r.data), 'compact JSON, no pretty print');
    ok(!MONEY.test(r.text) && !AMOUNTS.test(r.text), 'no money on the board: ' + (r.text.match(MONEY) || []).join());
    r = await call('bsmnt_get_priorities', { board: 'edit' });
    ok(!r.err && Array.isArray(r.data.edit) && !('shoot' in r.data) && !('admin' in r.data) && r.data.edit_summary && r.data.now && r.data.week.length === 7, 'board filter: one list, the whole-wall summary stays');
    r = await call('bsmnt_get_priorities', { board: 'shoot' }); ok(!r.err && !('edit' in r.data) && !('edit_summary' in r.data) && Array.isArray(r.data.shoot), 'board filter shoot');
    r = await call('bsmnt_get_priorities', { board: 'walls' }); ok(r.err, 'bad board filter');

    // ── moving a standalone task between boards ──
    r = await call('bsmnt_update_task', { task_id: a2, priority_board: 'edit' });
    ok(!r.err && r.data.priority_board === 'edit' && task(a2).priority.board === 'edit' && task(a2).priority.admin == null, 'priority_board moves the task ' + r.text.slice(0, 120));
    ok(task(a2).priority.via === 'ai' && task(a2).priority.updatedBy === 'Taylor' && eq(lastAi(), { tool: 'bsmnt_update_task', board: 'edit', item_ids: ['t:' + a2], agent: 'AI' }), 'move is stamped and hinted ' + JSON.stringify(lastAi()));
    let bd = await board();
    ok(bd.admin.every(x => x.id !== a2) && bd.admin.find(x => x.id === a1).rank === 1 && bd.edit.some(x => x.id === a2 && x.rank === null) && bd.shoot.every(x => x.id !== a2), 'a moved task leaves the old board; the task behind it moves up');
    const w2 = writes;
    r = await call('bsmnt_update_task', { task_id: a2, priority_board: 'edit' }); ok(!r.err && writes === w2, 'already on that board: nothing written');
    r = await call('bsmnt_update_task', { task_id: a2, priority_board: 'none' });
    bd = await board();
    ok(!r.err && r.data.priority_board === 'none' && task(a2).priority.board === null && BOARDS.every(b => bd[b].every(x => x.id !== a2)), '"none" takes it off every board');
    r = await call('bsmnt_update_task', { task_id: a2, priority_board: 'admin', due_date: D(0) });
    ok(!r.err && (await board()).admin.some(x => x.id === a2 && x.rank === null && x.signal === 'due_today'), 'back on admin, unranked, due today');
    r = await call('bsmnt_update_task', { task_id: a2, priority_board: 'wall' }); ok(r.err, 'bad priority_board');
    r = await call('bsmnt_update_task', { task_id: 'c1', project_id: '301', priority_board: 'edit' }); ok(r.err && /loose tasks/.test(r.text), 'priority_board is for loose tasks');
    r = await call('bsmnt_update_task', { task_id: btid, priority_board: 'shoot' }); ok(r.err && /is done/.test(r.text), 'a done task cannot join a board');

    // ── doneAt / doneBy on loose tasks (spec 1.4) ──
    const feed0 = state.activity.length;
    r = await call('bsmnt_update_task', { task_id: 't:' + samTask, done: true }, 'tok3'); // a task's item_id works too
    ok(!r.err && task(samTask).done && !isNaN(Date.parse(task(samTask).doneAt)) && task(samTask).doneBy === 'm3', 'done sets doneAt and doneBy ' + JSON.stringify([task(samTask).doneAt, task(samTask).doneBy]));
    ok(state.activity[0].text === 'completed task "Sam’s to-do" (via AI assistant)' && state.activity[0].user === 'Sam' && state.activity.length === Math.min(50, feed0 + 1), 'completion goes on the studio feed, like the app’s own tick');
    const doneAt = task(samTask).doneAt, w3 = writes;
    r = await call('bsmnt_update_task', { task_id: samTask, done: true }); ok(!r.err && task(samTask).doneAt === doneAt && task(samTask).doneBy === 'm3' && writes === w3, 'done again: when and who stay');
    r = await call('bsmnt_update_task', { task_id: samTask, done: false });
    ok(!r.err && task(samTask).doneAt === null && task(samTask).doneBy === null && !task(samTask).done, 'un-done clears them');

    // ── rank after a gap (spec 1.2): highest stored rank + 1, not a count ──
    r = await call('bsmnt_set_priorities', { board: 'admin', item_ids: [a1, a2] });
    r = await call('bsmnt_add_task', { name: 'Book flights', priority_board: 'admin' }); const g3 = r.data.task_id;
    ok(!r.err && r.data.rank === 3 && task(g3).priority.admin === 3, 'third on admin');
    r = await call('bsmnt_update_task', { task_id: a1, done: true }); // leaves stored ranks 2 and 3
    task(samTask).priority = { admin: 1e9, board: null }; // junk from a buggy writer: not a rank
    r = await call('bsmnt_add_task', { name: 'Pay crew', priority_board: 'admin' }); const g4 = r.data.task_id;
    ok(!r.err && task(g4).priority.admin === 4 && r.data.rank === 3, 'after a gap the stored rank is highest + 1 (4), shown third: ' + JSON.stringify([task(g4).priority.admin, r.data.rank]));
    bd = await board();
    ok(bd.admin.map(x => x.id + ':' + x.rank).join() === [a2 + ':1', g3 + ':2', g4 + ':3'].join() && bd.admin.every(x => x.id !== samTask), 'no two items share a number ' + JSON.stringify(bd.admin.map(x => [x.name, x.rank])));

    // ── flags (spec 1.5): the whiteboard's own keys; everything else in wb_state survives ──
    const wb0 = clone(state.wb_state), orderBefore = (await board()).edit.map(x => x.item_id).join();
    const feed1 = state.activity.length;
    r = await call('bsmnt_set_priority_note', { item_id: 'p:203', urgent: true });
    ok(!r.err && r.data.urgent === true && r.data.awaiting === false && eq(r.data.changed, ['urgent']), 'urgent set ' + r.text.slice(0, 160));
    ok(eq(state.wb_state[203], Object.assign({}, wb0[203], { urgent: true })) && eq(state.wb_state.__laneOrders__, wb0.__laneOrders__) && state.wb_state.__other__ === 1 && eq(state.wb_state[100], wb0[100]) && Object.keys(state.wb_state).length === Object.keys(wb0).length, 'unrelated wb_state keys and __laneOrders__ survive a flag write ' + JSON.stringify(state.wb_state));
    ok(state.activity[0].text === 'marked "Lotto Edit" as urgent (via AI assistant)' && state.activity[0].icon === '🔴', 'urgent goes on the studio feed like the whiteboard’s own line');
    bd = await board();
    ok(bd.edit.find(x => x.id === 203).urgent === true && bd.now.urgent.includes('Lotto Edit') && bd.edit.map(x => x.item_id).join() === orderBefore, 'the board shows it, and flags never change the order');
    const w4 = writes, n4 = broadcasts.length;
    r = await call('bsmnt_set_priority_note', { item_id: 'p:203', urgent: true }); ok(!r.err && writes === w4 && broadcasts.length === n4 && eq(r.data.changed, []), 'same flag again: no write, no broadcast');
    r = await call('bsmnt_set_priority_note', { item_id: 'p:201', awaiting: true });
    ok(!r.err && eq(state.wb_state[201], { userId: null, stage: 'v0', split: [], urgent: false, notes: [], social: false, hold: true }), 'a missing entry is created in the web’s shape ' + JSON.stringify(state.wb_state[201]));
    ok(state.activity.length === Math.min(50, feed1 + 1) && (await board()).now.awaiting.includes('Nike Run'), 'awaiting shows on the board and writes no feed line');
    state.wb_state[202] = {}; // an empty entry is "no entry yet", as in native setBoardFlag: never a bare flag
    r = await call('bsmnt_set_priority_note', { item_id: 'p:202', awaiting: true });
    ok(!r.err && eq(state.wb_state[202], { userId: null, stage: 'v0', split: [], urgent: false, notes: [], social: false, hold: true }), 'an empty entry is filled out in the web’s shape ' + JSON.stringify(state.wb_state[202]));
    r = await call('bsmnt_set_priority_note', { item_id: 'p:202', awaiting: false });
    ok(!r.err && eq(state.wb_state[202], { userId: null, stage: 'v0', split: [], urgent: false, notes: [], social: false, hold: false }) && state.activity.length === Math.min(50, feed1 + 1), 'awaiting off again keeps the entry');
    const stampBefore = clone(task(a2).priority);
    r = await call('bsmnt_set_priority_note', { item_id: 't:' + a2, urgent: true }); ok(r.err && /project flag/.test(r.text) && task(a2).hold !== true, 'urgent on a task is refused with a way forward');
    r = await call('bsmnt_set_priority_note', { item_id: 't:' + a2, awaiting: true });
    ok(!r.err && task(a2).hold === true && r.data.awaiting === true && eq(task(a2).priority, stampBefore) && (await item('admin', 't:' + a2)).awaiting === true, 'awaiting on a task sets hold and leaves its stamp alone');
    r = await call('bsmnt_set_priority_note', { item_id: 'p:203', urgent: false, awaiting: true, note: 'Waiting on <the> music licence' });
    ok(!r.err && state.wb_state[203].urgent === false && state.wb_state[203].hold === true && proj(203).priority.note === 'Waiting on the music licence' && eq(r.data.changed, ['note', 'urgent', 'awaiting']) && state.activity[0].text === 'unmarked "Lotto Edit" as urgent (via AI assistant)', 'note and both flags in one call ' + r.text.slice(0, 200));
    ok(eq(lastAi(), { tool: 'bsmnt_set_priority_note', item_ids: ['p:203'], agent: 'AI' }), 'flag write hint');
    const np = clone(proj(203).priority);
    ok(!isNaN(Date.parse(np.noteAt)) && np.noteBy === 'Taylor' && np.noteVia === 'ai' && np.via === 'ai', 'a note records who wrote it (noteAt / noteBy / noteVia)');
    c = await item('edit', 'p:203');
    ok(c.note_by === 'Taylor' && c.note_at === np.noteAt && c.note_via === 'ai' && c.awaiting === true && c.urgent === false, 'note attribution on the board');
    proj(204).priority = { note: 'From before noteAt', updatedAt: '2026-11-20T01:00:00.000Z', updatedBy: 'John', via: null };
    c = await item('edit', 'p:204');
    ok(c.note_by === 'John' && c.note_at === '2026-11-20T01:00:00.000Z' && c.note_via === null && c.via === null && c.agent === null && c.reason === null, 'a legacy note falls back to the item stamp');
    r = await call('bsmnt_set_priority_note', { item_id: 'p:203' }); ok(r.err && /Nothing to change/.test(r.text), 'note or a flag is required');
    r = await call('bsmnt_set_priority_note', { item_id: 'p:203', note: { text: 'x' } }); ok(r.err && /must be text/.test(r.text) && proj(203).priority.note === 'Waiting on the music licence', 'a note that is not text is refused, never "[object Object]" on the wall');
    r = await call('bsmnt_set_priority_note', { item_id: 'p:203', note: 'Waiting on the music licence' }); ok(!r.err && eq(r.data.changed, []) && proj(203).priority.noteAt === np.noteAt, 'same note again: untouched');
    const wbKeep = state.wb_state, w5 = writes;
    state.wb_state = 'not json {';
    r = await call('bsmnt_set_priority_note', { item_id: 'p:203', urgent: true }); ok(r.err && state.wb_state === 'not json {' && writes === w5, 'unreadable whiteboard data is never overwritten');
    state.wb_state = JSON.stringify(wbKeep);
    r = await call('bsmnt_set_priority_note', { item_id: 'p:203', urgent: true });
    ok(!r.err && typeof state.wb_state === 'object' && state.wb_state[203].urgent === true && eq(state.wb_state.__laneOrders__, wb0.__laneOrders__) && (await item('edit', 'p:203')).urgent, 'whiteboard data stored as a string is parsed, not replaced');
    r = await call('bsmnt_set_priority_note', { item_id: 'p:203', urgent: false });

    // ── stamp only what moved (spec 1.2) ──
    for (const [n, name] of [[401, 'Alpha'], [402, 'Bravo'], [403, 'Charlie'], [404, 'Delta'], [405, 'Echo']]) P.push({ id: n, name, status: 'preproduction', shootStart: D(20 + n - 400), stages: [] });
    const five = ['p:401', 'p:402', 'p:403', 'p:404', 'p:405'];
    r = await call('bsmnt_set_priorities', { board: 'shoot', item_ids: five, reason: 'Initial order' }, 'tok2');
    ok(!r.err && r.data.changed && eq(r.data.moved, five) && five.every(k => proj(k.slice(2)).priority.updatedBy === 'John' && proj(k.slice(2)).priority.reason === 'Initial order'), 'newly ranked items are stamped ' + JSON.stringify(r.data.moved));
    const stamps = () => Object.fromEntries(five.map(k => [k, clone(proj(k.slice(2)).priority)]));
    const s0 = stamps();
    await sleep(4);
    r = await call('bsmnt_set_priorities', { board: 'shoot', item_ids: ['p:405', 'p:401', 'p:402', 'p:403', 'p:404'], reason: '  Client moved the <shoot> up\n ' });
    let s1 = stamps();
    ok(!r.err && eq(r.data.moved, ['p:405']) && r.data.shoot.slice(0, 5).map(x => x.item_id + ':' + x.rank).join() === 'p:405:1,p:401:2,p:402:3,p:403:4,p:404:5', 'one item moved ' + JSON.stringify(r.data.moved));
    ok(s1['p:405'].updatedBy === 'Taylor' && s1['p:405'].reason === 'Client moved the shoot up' && s1['p:405'].via === 'ai' && s1['p:405'].agent === 'AI' && s1['p:405'].updatedAt !== s0['p:405'].updatedAt, 'the mover is stamped, with the reason');
    ok(['p:401', 'p:402', 'p:403', 'p:404'].every((k, i) => s1[k].shoot === i + 2 && s1[k].updatedBy === 'John' && s1[k].updatedAt === s0[k].updatedAt && s1[k].reason === 'Initial order'), 'items that only shifted number keep their old stamp ' + JSON.stringify(s1['p:401']));
    ok(state.activity[0].text === 'set the shoot priorities · Client moved the shoot up (via AI assistant)', 'reason goes on the studio feed line: ' + state.activity[0].text);
    ok(eq(lastAi(), { tool: 'bsmnt_set_priorities', board: 'shoot', item_ids: ['p:405'], agent: 'AI' }), 'reorder hint names the board and what moved ' + JSON.stringify(lastAi()));
    c = r.data.shoot[0];
    ok(c.updated_by === 'Taylor' && c.via === 'ai' && c.agent === 'AI' && c.reason === 'Client moved the shoot up' && r.data.shoot[1].updated_by === 'John' && r.data.shoot[1].reason === 'Initial order', 'stamps read back on the board');
    // A note is not a move (spec 1.2, native setNote): it gets its own stamp and leaves who placed the card, when, and why.
    r = await call('bsmnt_set_priority_note', { item_id: 'p:405', note: 'Recce first' }, 'tok2');
    const n405 = clone(proj(405).priority);
    ok(!r.err && n405.note === 'Recce first' && n405.noteBy === 'John' && n405.noteVia === 'ai' && !isNaN(Date.parse(n405.noteAt)), 'the note carries its own stamp ' + JSON.stringify(n405));
    ok(n405.updatedBy === 'Taylor' && n405.updatedAt === s1['p:405'].updatedAt && n405.reason === 'Client moved the shoot up' && n405.agent === 'AI' && n405.shoot === 1, 'a note leaves the move stamp and its reason alone ' + JSON.stringify(n405));
    c = await item('shoot', 'p:405');
    ok(c.note_by === 'John' && c.note_via === 'ai' && c.updated_by === 'Taylor' && c.reason === 'Client moved the shoot up' && eq(lastAi(), { tool: 'bsmnt_set_priority_note', item_ids: ['p:405'], agent: 'AI' }), 'the board reads both stamps; the hint still names the noted card');
    r = await call('bsmnt_set_priorities', { board: 'shoot', item_ids: ['p:405', 'p:401', 'p:402', 'p:403', 'p:404'], reason: { why: 1 } }); ok(r.err && /must be text/.test(r.text), 'a reason that is not text is refused');
    r = await call('bsmnt_set_priorities', { board: 'shoot', item_ids: ['p:405', 'p:401', 'p:402', 'p:403', 'p:404'], notes: { 'p:401': ['x'] } }); ok(r.err && /must be text/.test(r.text) && !proj(401).priority.note, 'a note that is not text is refused there too');
    r = await call('bsmnt_set_priorities', { board: 'shoot', item_ids: ['p:405', 'p:401', 'p:402', 'p:403', 'p:404'], notes: Object.fromEntries(Array.from({ length: 101 }, (_, i) => ['p:' + (9000 + i), 'x'])) }); ok(r.err && /At most 100 notes/.test(r.text), 'more than 100 notes is refused before any lookup');
    s1 = stamps();
    const w6 = writes, n6 = broadcasts.length, f6 = state.activity.length;
    r = await call('bsmnt_set_priorities', { board: 'shoot', item_ids: ['p:405', 'p:401', 'p:402', 'p:403', 'p:404'], reason: 'Again' });
    ok(!r.err && r.data.changed === false && eq(r.data.moved, []) && writes === w6 && broadcasts.length === n6 && state.activity.length === f6 && eq(stamps(), s1), 'same order again: nothing written, nothing announced');
    r = await call('bsmnt_set_priorities', { board: 'shoot', item_ids: ['p:405', 'p:401', 'p:402', 'p:404'] });
    let s2 = stamps();
    ok(!r.err && eq(r.data.moved, ['p:403']) && s2['p:403'].shoot === null && s2['p:403'].updatedBy === 'Taylor' && s2['p:403'].reason === null && s2['p:404'].shoot === 4 && s2['p:404'].updatedAt === s0['p:404'].updatedAt && s2['p:401'].updatedAt === s0['p:401'].updatedAt, 'a newly unranked item is stamped (its old reason goes); the one that closed the gap is not');
    r = await call('bsmnt_set_priorities', { board: 'shoot', item_ids: ['p:405', 'p:401', 'p:403', 'p:402', 'p:404'] });
    s2 = stamps();
    ok(!r.err && eq(r.data.moved, ['p:403']) && s2['p:403'].shoot === 3 && s2['p:402'].shoot === 4 && s2['p:402'].updatedBy === 'John' && s2['p:404'].shoot === 5 && s2['p:404'].updatedBy === 'John', 'a newly ranked item is stamped; the ones it pushed down are not');
    r = await call('bsmnt_set_priorities', { board: 'shoot', item_ids: ['p:401', 'p:405', 'p:403', 'p:402', 'p:404'] });
    ok(!r.err && r.data.moved.length === 1 && proj(r.data.moved[0].slice(2)).priority.reason === null && proj(r.data.moved[0].slice(2)).priority.updatedBy === 'Taylor', 'a later move without a reason clears the old one ' + JSON.stringify(r.data.moved));
    const f7 = state.activity.length;
    r = await call('bsmnt_set_priorities', { board: 'shoot', item_ids: ['p:401', 'p:405', 'p:403', 'p:402', 'p:404'], notes: { 'p:402': 'Locations first' }, reason: 'x'.repeat(200) });
    ok(!r.err && r.data.changed && eq(r.data.moved, []) && r.data.notes_changed === 1 && proj(402).priority.note === 'Locations first' && proj(402).priority.noteBy === 'Taylor' && proj(402).priority.noteVia === 'ai', 'a note alone: no move, note stamped');
    ok(proj(402).priority.updatedBy === 'John' && proj(402).priority.updatedAt === s0['p:402'].updatedAt && proj(402).priority.reason === 'Initial order', 'a note in a reorder call leaves the card’s move stamp alone too ' + JSON.stringify(proj(402).priority));
    ok(state.activity.length === Math.min(50, f7 + 1) && /^updated notes on the shoot board · x{140} \(via AI assistant\)$/.test(state.activity[0].text) && eq(lastAi().item_ids, ['p:402']), 'note-only feed line (reason capped at 140), and the hint names the noted card');
    // Junk where a priority object should be (a buggy writer) is replaced, not spread into keys "0", "1", …
    P.push({ id: 406, name: 'Foxtrot', status: 'preproduction', shootStart: D(40), stages: [], priority: 'junk' }, { id: 407, name: 'Golf', status: 'preproduction', shootStart: D(41), stages: [], priority: [1, 2] });
    r = await call('bsmnt_set_priority_note', { item_id: 'p:406', note: 'Fresh' });
    ok(!r.err && eq(Object.keys(proj(406).priority).sort(), ['note', 'noteAt', 'noteBy', 'noteVia']), 'a junk priority is replaced by a clean one ' + JSON.stringify(proj(406).priority));
    r = await call('bsmnt_set_priorities', { board: 'shoot', item_ids: ['p:401', 'p:405', 'p:403', 'p:402', 'p:404', 'p:407'] });
    ok(!r.err && eq(r.data.moved, ['p:407']) && proj(407).priority.shoot === 6 && !('0' in proj(407).priority) && proj(407).priority.updatedBy === 'Taylor', 'and ranked like any other card ' + JSON.stringify(proj(407).priority));
    state.projects = state.projects.filter(p => p.id !== 406 && p.id !== 407);
    // Stored ranks with gaps: renumbering is silent (no stamp, no feed line).
    proj(401).priority.shoot = 3; proj(405).priority.shoot = 9; proj(403).priority.shoot = 20; proj(402).priority.shoot = 21; proj(404).priority.shoot = 500;
    const s3 = stamps(), f8 = clone(state.activity);
    r = await call('bsmnt_set_priorities', { board: 'shoot', item_ids: ['p:401', 'p:405', 'p:403', 'p:402', 'p:404'] });
    ok(!r.err && eq(r.data.moved, []) && r.data.changed === false && [401, 405, 403, 402, 404].every((n, i) => proj(n).priority.shoot === i + 1 && proj(n).priority.updatedAt === s3['p:' + n].updatedAt) && eq(state.activity, f8), 'gapped ranks are renumbered without stamping anyone');
    r = await call('bsmnt_set_priorities', { board: 'shoot', item_ids: ['p:401', 'p:401', 'p:405'] });
    ok(!r.err && r.data.shoot.filter(x => x.rank != null).map(x => x.item_id).join() === 'p:401,p:405', 'duplicate ids collapse');
    r = await call('bsmnt_set_priorities', { board: 'shoot', item_ids: [] });

    // ── delivery: the same state again writes nothing (spec 1.3) ──
    const sentAt = proj(203).delivery.updatedAt, w7 = writes;
    await sleep(3);
    r = await call('bsmnt_update_project', { project_id: '203', delivery_state: 'sent' });
    ok(!r.err && eq(r.data.changed, []) && proj(203).delivery.updatedAt === sentAt && writes === w7, 'same delivery state: days in state are not reset');
    r = await call('bsmnt_update_project', { project_id: '203', delivery_state: 'revisions', delivery_date: D(2) });
    ok(!r.err && proj(203).delivery.state === 'revisions' && proj(203).delivery.agent === 'AI' && proj(203).delivery.via === 'ai' && state.activity[0].text === 'marked "Lotto Edit" revisions (via AI assistant)' && eq(lastAi(), { tool: 'bsmnt_update_project', item_ids: ['p:203'], agent: 'AI' }), 'a new state is stamped with the agent and goes on the feed');
    r = await call('bsmnt_update_project', { project_id: '203', client_id: String(nikeClient) });
    ok(!r.err && proj(203).clientId === nikeClient && eq(r.data.changed, ['client']), 'client_id reads the clients column ' + r.text.slice(0, 120));
    r = await call('bsmnt_update_project', { project_id: '203', client_id: '424242' }); ok(r.err && /client_id not found/.test(r.text), 'unknown client_id');

    // ── the wall: today's brief and focus (spec 1.6) ──
    const brand0 = clone(state.brand), f9 = state.activity.length;
    r = await call('bsmnt_update_wall', { brief: '  Nike grade locks today ·\n Lotto <b>shoots</b> Thursday ', tone: 'heads_up', focus_item_ids: ['p:201', '203', a2] });
    const br = clone(state.brand._priorityBoard.brief);
    ok(!r.err && r.data.brief_changed && br.text === 'Nike grade locks today · Lotto bshoots/b Thursday' && br.tone === 'heads_up' && br.date === today() && eq(br.focus, ['p:201', 'p:203', 't:' + a2]) && br.updatedBy === 'Taylor' && br.via === 'ai' && br.agent === 'AI' && !isNaN(Date.parse(br.updatedAt)), 'brief written per the contract ' + JSON.stringify(br));
    ok(['_quotes', '_equipment_library', '_deletedIds', '_userPrefs', 'uiTheme'].every(k => eq(state.brand[k], brand0[k])) && Object.keys(state.brand).sort().join() === Object.keys(brand0).filter(k => !/^plan/.test(k)).concat('_priorityBoard').sort().join(), 'every other brand key is carried unchanged ' + Object.keys(state.brand).join());
    ok(!('plan' in state.brand) && !('planStatus' in state.brand) && !('planPeriodEnd' in state.brand), 'plan keys are never written');
    ok(state.activity.length === Math.min(50, f9 + 1) && state.activity[0].text === 'posted a wall brief and set the wall focus (via AI assistant)' && eq(lastAi(), { tool: 'bsmnt_update_wall', item_ids: ['p:201', 'p:203', 't:' + a2], agent: 'AI' }), 'one feed line, and the hint: ' + state.activity[0].text);
    bd = await board();
    ok(eq(bd.brief, { text: br.text, tone: 'heads_up', focus: br.focus, updated_by: 'Taylor', updated_at: br.updatedAt, via: 'ai', agent: 'AI' }), 'brief round trip ' + JSON.stringify(bd.brief));
    ok(bd.shoot.find(x => x.id === 201).focus === true && bd.edit.find(x => x.id === 203).focus === true && bd.admin.find(x => x.id === a2).focus === true && bd.shoot.find(x => x.id === 301).focus === false, 'focus picks are marked on their cards');
    const w8 = writes;
    r = await call('bsmnt_update_wall', { brief: 'Nike grade locks today · Lotto bshoots/b Thursday', tone: 'heads_up', focus_item_ids: ['p:201', 'p:203', 't:' + a2] });
    ok(!r.err && r.data.brief_changed === false && writes === w8 && r.data.brief.text === br.text, 'same brief again: nothing written');
    r = await call('bsmnt_update_wall', { tone: 'urgent' });
    ok(!r.err && state.brand._priorityBoard.brief.tone === 'urgent' && state.brand._priorityBoard.brief.text === br.text && eq(state.brand._priorityBoard.brief.focus, br.focus) && state.activity[0].text === 'changed the tone of the wall brief (via AI assistant)', 'tone alone keeps the text and focus');
    r = await call('bsmnt_update_wall', { focus_item_ids: [] });
    ok(!r.err && eq(state.brand._priorityBoard.brief.focus, []) && state.brand._priorityBoard.brief.text === br.text && state.activity[0].text === 'cleared the wall focus (via AI assistant)' && (await board()).shoot.every(x => !x.focus), 'focus cleared, brief kept');
    r = await call('bsmnt_update_wall', { brief: 'New line' }); ok(!r.err && state.brand._priorityBoard.brief.tone === 'info', 'a new brief without a tone is info');
    r = await call('bsmnt_update_wall', { brief: 'y'.repeat(300) }); ok(!r.err && state.brand._priorityBoard.brief.text.length === 200, 'brief capped at 200');
    state.brand._priorityBoard.keep = { me: 1 }; state.brand._priorityBoard.brief.extra = 'kept';
    r = await call('bsmnt_update_wall', { brief: '' });
    ok(!r.err && r.data.brief === null && state.brand._priorityBoard.brief.text === '' && eq(state.brand._priorityBoard.brief.focus, []) && eq(state.brand._priorityBoard.keep, { me: 1 }) && state.brand._priorityBoard.brief.extra === 'kept' && state.activity[0].text === 'cleared the wall brief (via AI assistant)', 'cleared by writing empty values: the key is never deleted');
    ok((await board()).brief === null, 'a cleared brief reads as none');
    r = await call('bsmnt_update_wall', { tone: 'urgent' }); ok(r.err && /no brief today/.test(r.text), 'tone with no brief to colour');
    r = await call('bsmnt_update_wall', { brief: 'x', tone: 'loud' }); ok(r.err, 'unknown tone');
    r = await call('bsmnt_update_wall', { brief: { text: 'x' } }); ok(r.err && /must be text/.test(r.text) && state.brand._priorityBoard.brief.text === '', 'a brief that is not text is refused');
    r = await call('bsmnt_update_wall', { focus_item_ids: ['p:201', 'p:202', 'p:203', 'p:204'] }); ok(r.err && /At most 3/.test(r.text), 'three focus picks at most');
    r = await call('bsmnt_update_wall', { focus_item_ids: [samTask] }); ok(r.err && /isn’t on the Priority Board/.test(r.text), 'a focus pick must be on a board');
    r = await call('bsmnt_update_wall', { focus_item_ids: ['p:100'] }); ok(r.err, 'a finished project cannot be a focus pick');
    r = await call('bsmnt_update_wall', {}); ok(r.err && /Nothing to do/.test(r.text), 'at least one thing');
    // Yesterday's brief has expired: not shown, and not carried into today's.
    state.brand._priorityBoard.brief = { text: 'Yesterday’s line', tone: 'urgent', date: D(-1), focus: ['p:201'], updatedAt: at(D(-1)), updatedBy: 'John', via: null };
    bd = await board();
    ok(bd.brief === null && bd.shoot.every(x => !x.focus), 'the brief shows only on its own studio day');
    r = await call('bsmnt_update_wall', { focus_item_ids: ['p:202'] });
    ok(!r.err && eq(state.brand._priorityBoard.brief.focus, ['p:202']) && state.brand._priorityBoard.brief.text === '' && state.brand._priorityBoard.brief.tone === 'info' && state.brand._priorityBoard.brief.date === today(), 'a focus pick on a new day starts a clean brief ' + JSON.stringify(state.brand._priorityBoard.brief));
    ok(eq((await board()).brief, { text: '', tone: 'info', focus: ['p:202'], updated_by: 'Taylor', updated_at: state.brand._priorityBoard.brief.updatedAt, via: 'ai', agent: 'AI' }), 'focus without text still reads back');
    // brand stored as a JSON string: parsed, written back whole. Garbage: refused.
    const asObject = clone(state.brand);
    state.brand = JSON.stringify(asObject);
    bd = await board(); ok(bd.brief && bd.brief.focus[0] === 'p:202' && bd.timezone === TZ, 'a brand stored as a string is read');
    r = await call('bsmnt_update_wall', { brief: 'From a string brand', tone: 'info' });
    ok(!r.err && typeof state.brand === 'object' && state.brand._priorityBoard.brief.text === 'From a string brand' && eq(state.brand._quotes, asObject._quotes) && eq(state.brand._userPrefs, asObject._userPrefs) && eq(state.brand._deletedIds, asObject._deletedIds), 'a string brand is parsed and every other key kept');
    const good = state.brand, w9 = writes;
    state.brand = '{{ not json';
    r = await call('bsmnt_update_wall', { brief: 'Must not land' }); ok(r.err && state.brand === '{{ not json' && writes === w9, 'an unreadable brand is never overwritten');
    state.brand = good;
    // A studio row from before any of this (no brand, no whiteboard state): reads cleanly, writes start from empty.
    const keepB = state.brand, keepW = state.wb_state;
    state.brand = null; state.wb_state = null;
    bd = await board(); r = await call('bsmnt_board_insights', {});
    ok(bd.brief === null && bd.timezone === TZ && bd.shoot.length > 0 && bd.shoot.every(x => x.urgent === false && x.awaiting === false && x.focus === false) && !r.err, 'a row with no brand and no wb_state still reads');
    r = await call('bsmnt_set_priority_note', { item_id: 'p:201', urgent: true });
    ok(!r.err && eq(Object.keys(state.wb_state), ['201']) && state.wb_state[201].urgent === true && state.wb_state[201].stage === 'v0', 'the first flag on an empty whiteboard column');
    r = await call('bsmnt_update_wall', { brief: 'First ever' });
    ok(!r.err && eq(Object.keys(state.brand), ['_priorityBoard']) && state.brand._priorityBoard.brief.text === 'First ever', 'the first brief on an empty brand column');
    state.brand = keepB; state.wb_state = keepW;
    // The studio day follows brand.timezone.
    state.brand.timezone = 'Pacific/Kiritimati'; const far = await board();
    state.brand.timezone = 'Etc/GMT+12'; const west = await board();
    ok(far.timezone === 'Pacific/Kiritimati' && far.today === pure.localParts(Date.now(), 'Pacific/Kiritimati').day && west.today === pure.localParts(Date.now(), 'Etc/GMT+12').day && far.today > west.today && far.week[0].date === far.today, 'today is the studio’s own calendar day ' + far.today + ' / ' + west.today);
    state.brand.timezone = 'Mars/Phobos'; ok((await board()).timezone === TZ, 'an unknown zone falls back to Pacific/Auckland');
    delete state.brand.timezone;

    // ── the wall: show, spotlight, guest (broadcast only, spec 1.8) ──
    const sent0 = supa.calls.length, w10 = writes, n10 = broadcasts.length;
    r = await call('bsmnt_update_wall', { show_item_id: '201', seconds: 5 });
    const ev = supa.calls[supa.calls.length - 1];
    ok(!r.err && supa.calls.length === sent0 + 1 && ev.url === 'https://x.supabase.co/realtime/v1/api/broadcast' && ev.headers.Authorization === 'Bearer svc' && ev.headers.apikey === 'svc' && ev.body.messages.length === 1 && ev.body.messages[0].topic === 'realtime:app-state-ag1' && ev.body.messages[0].event === 'wall_show', 'wall_show goes out on the studio channel ' + JSON.stringify(ev && ev.body));
    let pl = ev.body.messages[0].payload;
    ok(pl.agency_id === A && pl.by === 'm1' && Math.abs(pl.ts - Date.now()) < 5000 && pl.item_id === 'p:201' && pl.seconds === 10 && Object.keys(pl).sort().join() === 'agency_id,by,item_id,seconds,ts', 'payload: ids and switches only, seconds clamped up to 10 ' + JSON.stringify(pl));
    ok(r.data.wall_show.sent === true && r.data.wall_show.item_id === 'p:201' && /open right now/.test(r.data.note) && writes === w10 && broadcasts.length === n10 && !('brief' in r.data), 'nothing is stored for a show, and the reply says it only reaches open walls');
    r = await call('bsmnt_update_wall', { spotlight: 'late', seconds: 999, guest: true });
    pl = supa.calls[supa.calls.length - 1].body.messages[0].payload;
    ok(!r.err && pl.spotlight === 'late' && pl.seconds === 300 && pl.guest === true && !('item_id' in pl), 'spotlight + guest in one event, seconds clamped down to 300 ' + JSON.stringify(pl));
    r = await call('bsmnt_update_wall', { guest: false }, 'tok2');
    pl = supa.calls[supa.calls.length - 1].body.messages[0].payload;
    ok(!r.err && pl.guest === false && pl.by === 'm2' && !('seconds' in pl) && !('spotlight' in pl), 'guest off, sent as the member who asked');
    for (const s of ['due_this_week', 'with_client', 'urgent', 'awaiting', 'on_set', 'focus', 'none']) { r = await call('bsmnt_update_wall', { spotlight: s }); ok(!r.err && supa.calls[supa.calls.length - 1].body.messages[0].payload.spotlight === s, 'spotlight ' + s); }
    const sent1 = supa.calls.length;
    r = await call('bsmnt_update_wall', { spotlight: 'everything' }); ok(r.err && supa.calls.length === sent1, 'unknown spotlight refused');
    r = await call('bsmnt_update_wall', { show_item_id: 'p:999' }); ok(r.err && supa.calls.length === sent1, 'unknown card: nothing sent');
    r = await call('bsmnt_update_wall', { show_item_id: samTask }); ok(r.err && /isn’t on the Priority Board/.test(r.text) && supa.calls.length === sent1, 'a card must be on a board to be shown');
    r = await call('bsmnt_update_wall', { seconds: 30 }); ok(r.err, 'seconds alone does nothing');
    r = await call('bsmnt_update_wall', { show_item_id: 'p:201', seconds: 'soon' }); ok(r.err && supa.calls.length === sent1, 'seconds must be a number');
    r = await call('bsmnt_update_wall', { show_item_id: 'p:999', brief: 'Must not land either' });
    ok(r.err && state.brand._priorityBoard.brief.text === 'From a string brand', 'a bad card leaves the brief alone too');
    r = await call('bsmnt_update_wall', { brief: 'Shoot day', show_item_id: 't:' + a2 });
    ok(!r.err && state.brand._priorityBoard.brief.text === 'Shoot day' && r.data.brief.text === 'Shoot day' && r.data.wall_show.item_id === 't:' + a2 && supa.calls.length === sent1 + 1, 'brief and show in one call');
    supa.wallDown = true;
    r = await call('bsmnt_update_wall', { spotlight: 'none' });
    ok(!r.err && r.data.wall_show.sent === false && /could not be reached/.test(r.data.note), 'a failed broadcast is reported, not thrown');
    supa.wallDown = false;
    ok(supa.calls.filter(x => x.url.includes('/realtime/')).every(x => Object.keys(x.body.messages[0].payload).every(k => ['agency_id', 'ts', 'by', 'item_id', 'spotlight', 'guest', 'seconds'].includes(k))), 'the public channel never carries display text');

    // ── which assistant: learned at /oauth/token, a label only, and never in the way of OAuth ──
    const connect = async (redirect, clientName, session) => {
      const reg = await post('/oauth/register', { redirect_uris: [redirect], client_name: clientName });
      const verifier = b64url(crypto.randomBytes(40)), challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
      const done = await post('/oauth/authorize/complete', { client_id: reg.j.client_id, redirect_uri: redirect, code_challenge: challenge, state: 'st', access_token: session.access_token, refresh_token: session.refresh_token, expires_in: 3600 });
      const code = new URL(done.j.redirect).searchParams.get('code');
      const tok = await form('/oauth/token', { grant_type: 'authorization_code', code, client_id: reg.j.client_id, redirect_uri: redirect, code_verifier: verifier });
      return { reg, done, tok, client_id: reg.j.client_id };
    };
    // Each check posts a fresh brief and reads its stamp (a note would not do: it never carries the agent).
    const agentOn = async (tok) => { const x = await call('bsmnt_update_wall', { brief: 'Agent check ' + id }, tok); return x.err ? x.text : state.brand._priorityBoard.brief.agent + '/' + state.brand._priorityBoard.brief.via; };
    ok(await agentOn(jwt('u1', 'sess-grok', 1)) === 'AI/ai', 'before any sign-in the assistant is "AI"');
    const g = await connect('https://grok.com/connectors/oauth/callback', 'Some client', { access_token: jwt('u1', 'sess-grok', 1), refresh_token: 'rt-grok-1' });
    ok(g.tok.status === 200 && eq(g.tok.j, { access_token: jwt('u1', 'sess-grok', 1), token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt-grok-1', scope: 'bsmnt' }) && new URL(g.done.j.redirect).searchParams.get('state') === 'st', 'the token response is exactly what it was ' + JSON.stringify(g.tok.j));
    ok(await agentOn(jwt('u1', 'sess-grok', 1)) === 'Grok/ai', 'a grok.com redirect means Grok');
    ok(await agentOn(jwt('u1', 'sess-grok', 2)) === 'Grok/ai', 'a refreshed token of the same Supabase session is still Grok');
    r = await call('bsmnt_set_priorities', { board: 'shoot', item_ids: ['p:401'], reason: 'Shoots first' }, jwt('u1', 'sess-grok', 2));
    c = await item('shoot', 'p:401'); ok(!r.err && proj(401).priority.agent === 'Grok' && c.agent === 'Grok' && c.via === 'ai' && c.reason === 'Shoots first' && lastAi().agent === 'Grok', 'a move is stamped with the agent, and the board reads it back');
    r = await call('bsmnt_set_priority_note', { item_id: 'p:402', note: 'From Grok ' + id }, jwt('u1', 'sess-grok', 2));
    ok(!r.err && proj(402).priority.noteVia === 'ai' && proj(402).priority.agent !== 'Grok' && lastAi().agent === 'Grok', 'a note says "ai" on its own stamp; the card’s agent stays whoever moved it');
    r = await call('bsmnt_update_wall', { brief: 'From Grok' }, jwt('u1', 'sess-grok', 2)); ok(!r.err && state.brand._priorityBoard.brief.agent === 'Grok' && r.data.brief.agent === 'Grok' && lastAi().agent === 'Grok', 'brief and hint carry the agent');
    r = await call('bsmnt_update_project', { project_id: '203', delivery_state: 'approved' }, jwt('u1', 'sess-grok', 2)); ok(!r.err && proj(203).delivery.agent === 'Grok', 'delivery stamp carries the agent');
    const cl = await connect('https://claude.ai/api/mcp/auth_callback', 'Whatever', { access_token: jwt('u2', 'sess-claude', 1), refresh_token: 'rt-claude-1' });
    ok(cl.tok.status === 200 && await agentOn(jwt('u2', 'sess-claude', 1)) === 'Claude/ai' && await agentOn(jwt('u1', 'sess-grok', 1)) === 'Grok/ai', 'a claude.ai redirect means Claude; sessions do not bleed into each other');
    ok(await agentOn('tok1') === 'AI/ai', 'an unknown session is "AI"');
    // Refresh: Supabase hands out a new session token. With no client_id on the request the label follows the refresh token.
    supa.refreshTo = { access_token: jwt('u1', 'sess-grok-new', 1), refresh_token: 'rt-grok-2', expires_in: 1800 };
    let rf = await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: 'rt-grok-1' });
    ok(rf.status === 200 && eq(rf.j, { access_token: jwt('u1', 'sess-grok-new', 1), token_type: 'Bearer', expires_in: 1800, refresh_token: 'rt-grok-2', scope: 'bsmnt' }) && await agentOn(jwt('u1', 'sess-grok-new', 1)) === 'Grok/ai', 'refresh keeps the label, response unchanged');
    supa.refreshTo = { access_token: jwt('u2', 'sess-odd', 1), refresh_token: 'rt-odd', expires_in: 3600 };
    rf = await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: 'rt-never-seen', client_id: 'bsmnt.%%%.garbage' });
    ok(rf.status === 200 && rf.j.access_token === jwt('u2', 'sess-odd', 1) && await agentOn(jwt('u2', 'sess-odd', 1)) === 'AI/ai', 'a junk client_id cannot break a refresh; the label is just "AI"');
    supa.refreshTo = null;
    rf = await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: 'rt-dead', client_id: g.client_id }); ok(rf.status === 400 && rf.j.error === 'invalid_grant', 'a dead refresh token still fails the usual way');
    rf = await form('/oauth/token', { grant_type: 'authorization_code', code: 'nope', client_id: g.client_id, code_verifier: 'x'.repeat(50) }); ok(rf.status === 400 && rf.j.error === 'invalid_grant', 'a bad code still fails the usual way');
    const lo = await connect('http://localhost:33418/callback', 'Grok Desktop', { access_token: jwt('u1', 'sess-local', 1), refresh_token: 'rt-local' });
    ok(lo.tok.status === 200 && await agentOn(jwt('u1', 'sess-local', 1)) === 'Grok/ai', 'a loopback client falls back to its registered name');
    const un = await connect('http://127.0.0.1:9/cb', 'Cursor', { access_token: jwt('u2', 'sess-unknown', 1), refresh_token: 'rt-unknown' });
    ok(un.tok.status === 200 && await agentOn(jwt('u2', 'sess-unknown', 1)) === 'AI/ai', 'an unknown client is "AI"');
    ok(/manage projects/.test(await agentOn(jwt('u3', 'sess-grok', 9))), 'the label never grants anything: a plain member on a Grok session is still refused');

    // ── the live wall: now, week, next_up, done today ──
    r = await call('bsmnt_update_project', { project_id: '203', delivery_state: 'revisions' });
    P.push({ id: 501, name: 'On Set Today', status: 'production', shootStart: D(0), shootEnd: D(1), stages: [], runsheet: { timeline: [{ day: 'Day 1', time: '12:01AM' }] } },
           { id: 502, name: 'Late Edit', status: 'postproduction', endDate: D(-2), stages: [], activity: [{ id: 'old', ts: Date.parse(at(D(-10))), kind: 'project.update', summary: 'x' }] },
           { id: 503, name: 'Due Today Edit', status: 'postproduction', endDate: D(0), stages: [], delivery: { state: 'revisions', updatedAt: at(D(-1)), updatedBy: 'John', via: null } },
           { id: 504, name: 'With Client', status: 'postproduction', endDate: D(4), stages: [], delivery: { state: 'sent', updatedAt: at(D(-1)), updatedBy: 'John', via: null } },
           { id: 505, name: 'Chase Me', status: 'postproduction', endDate: D(4), stages: [], clientId: 1, delivery: { state: 'sent', updatedAt: at(D(-5)), updatedBy: 'John', via: null } },
           { id: 506, name: 'Delivered One', status: 'postproduction', endDate: D(2), stages: [], delivery: { state: 'delivered', updatedAt: at(D(-20)), updatedBy: 'John', via: null } },
           { id: 507, name: 'Shoots Soon', status: 'preproduction', shootStart: D(2), shootEnd: D(3), endDate: D(4), stages: [],
             runsheet: { timeline: [{ day: 'Day 1', time: 'TBC' }, { day: 'Day 1', time: '8:00AM' }, { day: 'Day 1', time: '6:30AM' }, { day: 'Day 2', time: '7:00 am' }] } },
           { id: 508, name: 'No Real Times', status: 'preproduction', shootStart: D(1), stages: [], runsheet: { rows: [{ day: 'Day 1', time: 'Call TBC' }] } });
    r = await call('bsmnt_add_task', { name: 'Overdue to-do', priority_board: 'admin', due_date: D(-1), assignee_member_id: 'm2' }); const lateTask = r.data.task_id;
    bd = await board();
    const kinds = (b) => Object.fromEntries(bd[b].map(x => [x.name, x.signal + ':' + x.days_until]));
    ok(eq(bd.now.on_set, ['On Set Today']) && bd.shoot.find(x => x.id === 501).on_set_today === true && kinds('shoot')['On Set Today'] === 'on_set:0' && kinds('shoot')['Shoots Soon'] === 'soon:2' && kinds('shoot')['No Real Times'] === 'tomorrow:1' && kinds('shoot')['Coastal Promo'] === 'scheduled:9', 'shoot signals on the board ' + JSON.stringify(kinds('shoot')));
    ok(kinds('edit')['Late Edit'] === 'late:-2' && kinds('edit')['Due Today Edit'] === 'due_today:0' && kinds('edit')['With Client'] === 'with_client:null' && kinds('edit')['Chase Me'] === 'chase:null' && kinds('edit')['Delivered One'] === 'delivered:null' && kinds('edit')['Lotto Edit'] === 'due_soon:2' && kinds('edit')['Fonterra'] === 'due:' + pure.daysFrom(today(), '2099-01-20'), 'edit signals on the board ' + JSON.stringify(kinds('edit')));
    ok(bd.edit.find(x => x.id === 505).days_in_state === 5 && bd.edit.find(x => x.id === 504).days_in_state === 1, 'days in state');
    ok(eq(bd.now.late.slice().sort(), ['Late Edit', 'Overdue to-do']) && eq(bd.now.due_today.slice().sort(), ['Due Today Edit', 'Renew insurance']) && eq(bd.now.with_client.slice().sort(), ['Chase Me', 'With Client']) && eq(bd.now.urgent, []) && eq(bd.now.awaiting.slice().sort(), ['Lotto Edit', 'Nike Run', 'Renew insurance']), 'now: ' + JSON.stringify(bd.now));
    ok(kinds('admin')['Overdue to-do'] === 'late:-1' && kinds('admin')['Renew insurance'] === 'due_today:0' && kinds('admin')['Book flights'] === 'none:null', 'task signals on the board ' + JSON.stringify(kinds('admin')));
    const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    ok(bd.week.map(d => d.date).join() === [0, 1, 2, 3, 4, 5, 6].map(D).join() && bd.week.every(d => d.weekday === WD[new Date(d.date + 'T00:00:00Z').getUTCDay()]), 'week: seven studio days from today');
    ok(eq(bd.week[0].shoots, ['On Set Today']) && eq(bd.week[1].shoots, ['No Real Times', 'On Set Today']) && eq(bd.week[2].shoots, ['Shoots Soon']) && eq(bd.week[3].shoots, ['Shoots Soon']) && eq(bd.week[4].shoots, []), 'week shoots ' + JSON.stringify(bd.week.map(d => d.shoots)));
    ok(eq(bd.week[0].deliveries, ['Due Today Edit']) && eq(bd.week[2].deliveries, ['Lotto Edit']) && eq(bd.week[4].deliveries, ['Chase Me', 'Shoots Soon', 'With Client']) && !bd.week.some(d => d.deliveries.includes('Delivered One')), 'week deliveries: by name, delivered ones left out ' + JSON.stringify(bd.week.map(d => d.deliveries)));
    ok(eq(bd.next_up, { kind: 'call', project: 'Shoots Soon', at: D(2) + 'T06:30' }), 'next_up is the next real call time (a past one and "TBC" are skipped) ' + JSON.stringify(bd.next_up));
    proj(508).runsheet.rows[0].time = '5:15am';
    ok(eq((await board()).next_up, { kind: 'call', project: 'No Real Times', at: D(1) + 'T05:15' }), 'a legacy run sheet (rows) counts once it has a real time');
    for (const n of [601, 602, 603]) P.push({ id: n, name: 'Extra ' + n, status: 'preproduction', shootStart: D(2), endDate: D(4), stages: [] });
    bd = await board();
    ok(bd.week[2].shoots.length === 3 && bd.week[2].more_shoots === 1 && bd.week[4].deliveries.length === 3 && bd.week[4].more_deliveries === 3, 'three names a day, the rest counted ' + JSON.stringify(bd.week[2]) + JSON.stringify(bd.week[4]));
    ok(bd.edit_summary.waiting_on_client === 2 && bd.edit_summary.delivered === 1 && !MONEY.test(JSON.stringify(bd)), 'edit summary counts');
    const d1 = bd.done_today.count;
    r = await call('bsmnt_update_task', { task_id: lateTask, done: true });
    task(g3).done = true; task(g3).doneAt = at(D(-1)); // ticked yesterday: not today's
    ok((await board()).done_today.count === d1 + 1, 'done_today counts today’s loose-task ticks only');
    // Unranked items past 30 a board are counted, not listed.
    const shootBefore = (await board()).shoot.length;
    for (let n = 0; n < 34; n++) P.push({ id: 7000 + n, name: 'Bulk ' + String(n).padStart(2, '0'), status: 'upcoming', shootStart: D(100 + n), stages: [] });
    r = await call('bsmnt_set_priorities', { board: 'shoot', item_ids: ['p:7033', 'p:7032'] });
    bd = await board();
    ok(bd.shoot.filter(x => x.rank != null).map(x => x.id).join() === '7033,7032' && bd.shoot.filter(x => x.rank === null).length === 30 && bd.more_unranked.shoot === shootBefore + 34 - 2 - 30 && !('edit' in bd.more_unranked) && r.data.shoot.length === 32, 'ranked items all listed, unranked capped at 30, the rest counted: ' + JSON.stringify(bd.more_unranked) + ' of ' + (shootBefore + 34));
    state.projects = state.projects.filter(p => !(p.id >= 7000 && p.id < 7100));

    // ── insights ──
    r = await call('bsmnt_board_insights', {});
    const ins = r.data, who = (m) => ins.workload.find(w => w.member_id === m);
    ok(!r.err && !r.text.includes('\n') && !MONEY.test(r.text) && !AMOUNTS.test(r.text) && ins.today === today() && ins.timezone === TZ, 'insights: compact, no money, no hours ' + (r.text.match(MONEY) || []).join());
    ok(eq(who('m2'), { member_id: 'm2', name: 'John', open_project_tasks: 2, overdue: 1, due_this_week: 1, open_client_requests: 0, board_tasks: 0, projects: ['Coastal Promo'] }), 'workload John ' + JSON.stringify(who('m2')));
    ok(who('m3').open_project_tasks === 2 && who('m3').due_this_week === 1 && who('m3').overdue === 0 && eq(who('m3').projects, ['Coastal Promo']) && who('m1').open_project_tasks === 0 && !who('m1').inactive, 'workload Sam and Taylor ' + JSON.stringify(who('m3')));
    ok(who('m4') && who('m4').inactive === true && who('m4').open_project_tasks === 1 && who('m4').name === 'Old Hand', 'work still assigned to someone who left is flagged ' + JSON.stringify(who('m4')));
    ok(ins.unassigned.project_tasks === 3 && ins.unassigned.client_requests === 2 && ins.unassigned.board_tasks >= 2 && ins.unassigned.items.length <= 10 && ins.unassigned.items.some(x => x.kind === 'project_task' && x.task_id === 'z1' && x.project === 'Coastal Promo') && ins.unassigned.items.some(x => x.kind === 'client_request' && x.request_id === 'rqb'), 'unassigned ' + JSON.stringify(ins.unassigned).slice(0, 300));
    ok(ins.overdue.some(x => x.kind === 'project' && x.item_id === 'p:502' && x.days_late === 2) && ins.overdue.some(x => x.kind === 'project_task' && x.task_id === 'a2' && x.days_late === 3 && x.assignee_member_id === 'm2') && ins.overdue[0].days_late >= ins.overdue[ins.overdue.length - 1].days_late && !ins.overdue.some(x => x.item_id === 't:' + lateTask), 'overdue: most late first, done things gone ' + JSON.stringify(ins.overdue));
    const st502 = ins.stale.find(x => x.item_id === 'p:502');
    ok(st502 && st502.days_quiet === 10 && st502.board === 'edit' && st502.last_activity === D(-10) && !ins.stale.some(x => x.item_id === 'p:301') && !ins.stale.some(x => x.item_id === 'p:506') && !ins.stale.some(x => x.item_id === 'p:203') && ins.stale.every(x => x.days_quiet === null || x.days_quiet >= 7), 'stale: quiet for a week or more, delivered left out ' + JSON.stringify(ins.stale));
    ok(eq(ins.waiting_on_client, [{ item_id: 'p:505', name: 'Chase Me', client: 'Andrew Simms', days_waiting: 5, signal: 'chase' }, { item_id: 'p:504', name: 'With Client', client: '', days_waiting: 1, signal: 'with_client' }]), 'waiting on client ' + JSON.stringify(ins.waiting_on_client));
    ok(ins.changes.length > 5 && ins.changes.length <= 30 && ins.changes[0].by && /via AI assistant/.test(ins.changes[0].text) && ins.changes.every((x, i, l) => !i || Date.parse(l[i - 1].at) >= Date.parse(x.at)), 'changes: the studio feed, newest first');
    r = await call('bsmnt_board_insights', { since: D(1) }); ok(!r.err && r.data.changes.length === 0, 'since tomorrow: nothing yet');
    r = await call('bsmnt_board_insights', { since: D(0) }); ok(!r.err && r.data.changes.length === ins.changes.length, 'since today (a studio day)');
    r = await call('bsmnt_board_insights', { since: new Date(Date.now() + 60000).toISOString() }); ok(!r.err && r.data.changes.length === 0, 'since an ISO time');
    r = await call('bsmnt_board_insights', { since: 'last week' }); ok(r.err, 'bad since');
    // The feed is free text from every writer: a line that quotes money or logged hours never reaches `changes`.
    const feedKeep = state.activity, tNow = new Date().toISOString();
    state.activity = [{ icon: '⏱', text: 'logged 3.5h on "Coastal Promo"', user: 'Sam', time: tNow }, { icon: '💰', text: 'quote accepted · $12,500', user: 'Taylor', time: tNow }, { icon: '📁', text: 'created project "Piha Sunrise"', user: 'Taylor', time: tNow }];
    r = await call('bsmnt_board_insights', {});
    ok(!r.err && eq(r.data.changes.map(x => x.text), ['created project "Piha Sunrise"']), 'changes leave out feed lines with money or hours ' + JSON.stringify(r.data.changes));
    state.activity = feedKeep;

    // ── the write tools never show money either ──
    for (const [name, args] of [['bsmnt_set_priorities', { board: 'shoot', item_ids: ['p:201'] }], ['bsmnt_set_priority_note', { item_id: 'p:201', note: 'Last check' }], ['bsmnt_update_wall', { brief: 'Last check' }]]) {
      r = await call(name, args); ok(!r.err && !MONEY.test(r.text) && !AMOUNTS.test(r.text), name + ' output has no money');
    }
    // ── the project tools share editProject and the same CAS: once each, so the second pass re-runs their mutate too ──
    r = await call('bsmnt_create_project', { name: 'Harness Project', client_name: 'Brand New Client', status: 'preproduction', shoot_start: D(30), budget: 1000 });
    const hp = r.data.project_id;
    ok(!r.err && r.data.client_created && state.projects.filter(p => p.name === 'Harness Project').length === 1 && state.clients.filter(x => x.name === 'Brand New Client').length === 1 && proj(hp).budget === 1000 && state.activity[0].text === 'created project "Harness Project" (via AI assistant)', 'create project: one project and one client, however often mutate runs ' + r.text.slice(0, 120));
    r = await call('bsmnt_set_shot_list', { project_id: String(hp), items: [{ kind: 'scene', desc: 'Block A' }, { desc: 'Wide of the bay', type: 'WS' }] });
    ok(!r.err && r.data.shots === 1 && r.data.scenes === 1 && proj(hp).shotList.length === 2, 'shot list');
    r = await call('bsmnt_set_runsheet', { project_id: 'p:' + hp, location: 'Piha', timeline: [{ time: '6:30AM', title: 'Call' }, { time: '7:15AM', title: 'First shot' }] });
    ok(!r.err && r.data.timeline_slots === 2 && proj(hp).runsheet.location === 'Piha' && proj(hp).activity.filter(x => x.kind === 'rsRow.add').length === 1, 'run sheet (one feed entry)');
    c = await item('shoot', 'p:' + hp);
    ok(c && c.signal === 'scheduled' && c.days_until === 30 && !('budget' in c), 'a project made here lands on the Shoot board');
    r = await call('bsmnt_list_projects', { query: 'harness' }); ok(!r.err && r.data.count === 1, 'list finds it');
    ok(blind.length === 0, 'every column written was read first in the same CAS: ' + blind.join(' | '));
    ok(badCols.length === 0, 'every app_state column list is clean (real columns, no blanks or repeats): ' + [...new Set(badCols)].join(' | '));
    ok(broadcasts.every(b => b.agencyId === A && b.extra.device_id === 'ai-connector' && typeof b.extra.local_version === 'number' && (!b.extra.ai || (typeof b.extra.ai.tool === 'string' && ['Grok', 'Claude', 'AI'].includes(b.extra.ai.agent) && (b.extra.ai.item_ids || []).length <= 12 && Object.keys(b.extra.ai).every(k => ['tool', 'board', 'item_ids', 'agent'].includes(k))))), 'state_update hints: tool, board, ids and agent only');
  } catch (e) {
    failN++; console.log('FAIL [' + label + '] harness threw:', (e && e.stack) || e);
  } finally {
    await new Promise(res => srv.close(res));
  }
}

(async () => {
  pureChecks();
  await scenario(false);
  await scenario(true);
  console.log('passed', pass, 'failed', failN);
  process.exit(failN ? 1 : 0);
})();
