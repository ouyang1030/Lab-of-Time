// Runs the real workspace route on an in-memory D1. Feeds, DNS and Turnstile are
// stubbed, so it covers what the integration tests cannot: feed contents,
// failing writes, full labs and exact concurrency.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const origin = 'http://localhost';
const human = { turnstileToken: 'stubbed' };
const realFetch = globalThis.fetch;
let mf, vite, db, POST, GET;
let feed = '';
let failBatches = false;

before(async () => {
  mf = new Miniflare({ modules: true, script: 'export default {}', d1Databases: ['DB'] });
  db = await mf.getD1Database('DB');
  for (const file of readdirSync(`${root}/drizzle`).filter((name) => name.endsWith('.sql')).sort())
    for (const statement of readFileSync(`${root}/drizzle/${file}`, 'utf8').split('--> statement-breakpoint'))
      await db.prepare(statement).run();
  globalThis.testEnv = {
    TURNSTILE_SECRET_KEY: 'stubbed',
    DB: {
      prepare: (query) => db.prepare(query),
      // Appending a broken statement makes D1 itself roll the batch back.
      batch: (statements) => db.batch(failBatches ? [...statements, db.prepare('INSERT INTO groups (id) VALUES (NULL)')] : statements),
    },
  };
  vite = await createServer({
    root, configFile: false, logLevel: 'error', appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true },
    resolve: { alias: { '@': root } },
    plugins: [{
      name: 'workers-env', enforce: 'pre',
      resolveId: (id) => (id === 'cloudflare:workers' ? '\0workers-env' : undefined),
      load: (id) => (id === '\0workers-env' ? 'export const env = globalThis.testEnv;' : undefined),
    }],
  });
  ({ POST, GET } = await vite.ssrLoadModule('/app/api/workspace/route.ts'));
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'challenges.cloudflare.com') return Response.json({ success: true });
    if (url.hostname === 'cloudflare-dns.com')
      return Response.json({ Answer: url.searchParams.get('type') === 'A' ? [{ type: 1, data: '93.184.216.34' }] : [] });
    return new Response(feed);
  };
});
after(async () => {
  globalThis.fetch = realFetch;
  await vite?.close();
  await mf?.dispose();
});

const sha256 = async (text) =>
  Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('hex');
async function req(client, body, status = 200) {
  const text = JSON.stringify(body);
  const response = await POST(new Request(`${origin}/api/workspace`, {
    method: 'POST', body: text,
    headers: { origin, 'content-length': String(Buffer.byteLength(text)), cookie: client.cookie ?? '' },
  }));
  const data = await response.json();
  if (status) assert.equal(response.status, status, JSON.stringify(data).slice(0, 300));
  const cookie = response.headers.get('set-cookie');
  if (cookie) client.cookie = cookie.split(';')[0];
  return { ...data, httpStatus: response.status };
}
/** Signed-in accounts are written directly; bcrypt would dominate the run time. */
async function signedIn() {
  const id = crypto.randomUUID(), token = crypto.randomUUID();
  await db.batch([
    db.prepare("INSERT INTO accounts (id,email,password_hash,name) VALUES (?,?,'unused','Test')").bind(id, `${id}@example.test`),
    db.prepare('INSERT INTO sessions (token_hash,account_id,expires_at) VALUES (?,?,?)').bind(await sha256(token), id, Date.now() + 60_000),
  ]);
  return { id, email: `${id}@example.test`, cookie: `lot_member=${token}` };
}
async function newLab() {
  const owner = await signedIn();
  const { group } = await req(owner, { action: 'createGroup', name: 'Lab', displayName: 'Owner', color: 'blue' });
  return { ...owner, group };
}
async function newMember(owner) {
  const member = await signedIn();
  await req(member, { action: 'joinGroup', code: owner.group.inviteCode, displayName: 'Member', color: 'red' });
  return member;
}
async function fillLab({ id, group }, total) {
  await db.prepare(`WITH RECURSIVE n(i) AS (SELECT (SELECT COUNT(*) FROM items WHERE group_id=?1)+1 UNION ALL SELECT i+1 FROM n WHERE i<?2)
    INSERT INTO items (id,group_id,title,type,owner_id,date,time,end_time,cycle,status,priority,description,location)
    SELECT ?1||i,?1,'Filler','task',?3,'2020-01-01','09:00','','week','todo','normal','','' FROM n`).bind(group.id, total, id).run();
}
const countItems = ({ group }) => db.prepare('SELECT COUNT(*) FROM items WHERE group_id=?').bind(group.id).first('COUNT(*)');

// Sync covers one month back to one year ahead, so feed dates follow the clock.
const soon = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
const calendar = (...uids) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...uids.flatMap((uid) => [
  'BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${uid}`, `DTSTART:${soon.replaceAll('-', '')}T100000`, `DTEND:${soon.replaceAll('-', '')}T110000`, 'END:VEVENT',
]), 'END:VCALENDAR'].join('\r\n');
const sourceName = 'External calendar';
const titles = ({ items }) => items.map((item) => item.title).sort();
const importFile = (client, ...uids) =>
  req(client, { action: 'importCalendar', sourceName, from: soon, to: soon, text: calendar(...uids), keys: uids });
const subscribe = (client, ...uids) => {
  feed = calendar(...uids);
  return req(client, { action: 'subscribeCalendar', url: 'https://feed.example.com/a.ics', sourceName });
};
async function sync(client, ...uids) {
  feed = calendar(...uids);
  const { id } = await db.prepare('UPDATE calendar_subscriptions SET last_sync_at=0 WHERE member_id=? RETURNING id').bind(client.id).first();
  return req(client, { action: 'syncSubscription', id });
}
const unsubscribe = (client, { subscriptions: [{ id }] }, removeEvents) =>
  req(client, { action: 'unsubscribeCalendar', id, removeEvents });

test('a subscription never removes file imports or kept meetings with the same name', async () => {
  const before = await newLab();
  await importFile(before, 'file');
  assert.deepEqual(titles(await subscribe(before, 'feed')), ['feed', 'file']);

  const afterwards = await newLab();
  const subscribed = await subscribe(afterwards, 'feed');
  await importFile(afterwards, 'file');
  assert.deepEqual(titles(await sync(afterwards, 'other')), ['file', 'other'], 'its own meetings still follow the feed');
  assert.deepEqual(titles(await unsubscribe(afterwards, subscribed, true)), ['file']);

  const kept = await newLab();
  await unsubscribe(kept, await subscribe(kept, 'old feed'), false);
  assert.deepEqual(titles(await subscribe(kept, 'new feed')), ['new feed', 'old feed']);
});

test('a subscription updates matching file imports without duplicating or removing them', async () => {
  const lab = await newLab();
  await importFile(lab, 'shared');
  assert.deepEqual(titles(await subscribe(lab, 'shared', 'feed')), ['feed', 'shared']);
  assert.deepEqual(titles(await sync(lab, 'feed')), ['feed', 'shared']);
});

test('meetings synced before ownership was stored become tracked once the feed lists them', async () => {
  const lab = await newLab();
  await subscribe(lab, 'listed', 'gone', 'stays');
  await db.prepare("UPDATE items SET subscription_id='' WHERE group_id=?").bind(lab.group.id).run();
  assert.deepEqual(titles(await sync(lab, 'listed', 'stays')), ['gone', 'listed', 'stays'], 'unproven ownership removes nothing');
  assert.deepEqual(titles(await sync(lab, 'stays')), ['gone', 'stays']);
});

test('stopping a subscription keeps meetings with any local edit', async () => {
  const lab = await newLab();
  const edits = {
    link: { url: 'https://example.org' }, done: { status: 'done' }, urgent: { priority: 'high' },
    converted: { type: 'task' }, monthly: { cycle: 'month' }, renamed: { title: 'renamed' }, moved: { time: '09:30' },
  };
  const subscribed = await subscribe(lab, ...Object.keys(edits), 'repeated', 'untouched');
  const byTitle = Object.fromEntries(subscribed.items.map((item) => [item.title, item]));
  edits.renamed.title = 'renamed locally';
  for (const [title, edit] of Object.entries(edits)) await req(lab, { action: 'saveItem', item: { ...byTitle[title], ...edit } });
  await req(lab, { action: 'saveItem', item: byTitle.repeated, repeat: { every: 'day', until: soon } });
  const left = titles(await unsubscribe(lab, subscribed, true));
  assert.deepEqual(left, ['converted', 'done', 'link', 'monthly', 'moved', 'renamed locally', 'repeated', 'urgent']);
});

test('a full lab still syncs changes and removals, and reports meetings it cannot add', async () => {
  const lab = await newLab();
  await subscribe(lab, 'one', 'two');
  await fillLab(lab, 10_000);
  const full = await sync(lab, 'two', 'three', 'four');
  assert.match(full.notice, /0 added · 0 updated · 1 removed · 2 not added because a lab can hold at most 10000 items/);
  assert.equal(full.subscriptions[0].lastOk, false);
  assert.equal(await countItems(lab), 9_999);
  const fits = await sync(lab, 'two', 'three');
  assert.match(fits.notice, /1 added/);
  assert.equal(fits.subscriptions[0].lastOk, true);
  assert.equal(await countItems(lab), 10_000);
});

const task = { title: 'Daily', type: 'task', date: '2026-12-01', time: '09:00', endTime: '', endDate: '', cycle: 'week', status: 'todo', priority: 'normal', description: '', location: '' };
const daily = async (client, until) => {
  const { items } = await req(client, { action: 'saveItem', item: { ...task, ownerId: client.id }, repeat: { every: 'day', until } });
  return items.filter((item) => item.title === task.title).sort((a, b) => a.date.localeCompare(b.date));
};
const seriesRows = async ({ group }) =>
  (await db.prepare("SELECT * FROM items WHERE group_id=? AND title!='Filler' ORDER BY date").bind(group.id).all()).results;

test('changing a repeat saves the whole series or nothing', async (t) => {
  const lab = await newLab();
  const [first, second] = await daily(lab, '2026-12-04');
  const weekly = { every: 'week', until: '2026-12-31' };
  const original = await seriesRows(lab);

  t.mock.method(console, 'error', () => {});
  failBatches = true;
  try {
    await req(lab, { action: 'saveItem', item: second, repeat: weekly }, 500);
  } finally {
    failBatches = false;
  }
  assert.deepEqual(await seriesRows(lab), original, 'a failed write changes nothing');

  await req(lab, { action: 'saveItem', item: { ...second, version: second.version + 1 }, repeat: weekly }, 409);
  assert.deepEqual(await seriesRows(lab), original, 'a conflict changes nothing');

  const saved = await req(lab, { action: 'saveItem', item: second, repeat: weekly });
  assert.equal(saved.notice, 'Repeat updated: replaced 2 later items with 4');
  const rows = await seriesRows(lab);
  assert.deepEqual(rows.map((row) => `${row.date} ${row.repeat_every} ${row.repeat_until}`), [
    '2026-12-01 day 2026-12-01',
    ...['02', '09', '16', '23', '30'].map((day) => `2026-12-${day} week 2026-12-31`),
  ]);
  assert.equal(new Set(rows.map((row) => row.series_id)).size, 1);
  // New occurrences are built column by column, so compare them with the edited item.
  const shared = (row) => ({ ...row, id: '', date: '', version: 0 });
  for (const row of rows.slice(2)) {
    assert.deepEqual(shared(row), shared(rows[1]));
    assert.equal(row.version, 1);
  }
  assert.equal(rows[0].id, first.id);
});

test('concurrent repeat changes apply exactly one of them', async () => {
  const lab = await newLab();
  const [first] = await daily(lab, '2026-12-04');
  const results = await Promise.all(['week', 'biweek'].map((every) =>
    req(lab, { action: 'saveItem', item: first, repeat: { every, until: '2026-12-31' } }, 0)));
  assert.deepEqual(results.map((result) => result.httpStatus).sort(), [200, 409]);
  assert.equal(new Set((await seriesRows(lab)).map((row) => row.repeat_every)).size, 1);
});

test('adding a repeat to a single item creates the later items with it', async () => {
  const lab = await newLab();
  const { items: [single] } = await req(lab, { action: 'saveItem', item: { ...task, endDate: '2026-12-02', ownerId: lab.id } });
  const { notice } = await req(lab, { action: 'saveItem', item: single, repeat: { every: 'week', until: '2026-12-15' } });
  assert.equal(notice, 'Created 2 repeating items');
  assert.deepEqual((await seriesRows(lab)).map((row) => row.end_date), ['2026-12-02', '2026-12-09', '2026-12-16']);
});

test('a full lab can shorten a repeat but not extend it', async () => {
  const lab = await newLab();
  const [first] = await daily(lab, '2026-12-03');
  await fillLab(lab, 10_000);
  await req(lab, { action: 'saveItem', item: first, repeat: { every: 'day', until: '2026-12-04' } }, 400);
  await req(lab, { action: 'saveItem', item: first, repeat: { every: 'day', until: '2026-12-02' } });
  assert.equal(await countItems(lab), 9_999);
});

test('capacity counts only the later items a member may replace', async () => {
  const lab = await newLab();
  const member = await newMember(lab);
  const [first, , third] = await daily(member, '2026-12-03');
  await req(lab, { action: 'saveItem', item: { ...third, ownerId: lab.id } });
  await fillLab(lab, 10_000);
  // One of the two later items now belongs to the owner, so two new ones need an extra place.
  await req(member, { action: 'saveItem', item: first, repeat: { every: 'week', until: '2026-12-15' } }, 400);
  await req(member, { action: 'saveItem', item: first, repeat: { every: 'week', until: '2026-12-08' } });
  assert.equal(await countItems(lab), 10_000);
});

const reset = (client, email, code, password) => req(client, { action: 'resetPassword', ...human, email, code, password }, 0);

test('dissolving a lab revokes the reset codes it issued', async () => {
  const lab = await newLab();
  const member = await newMember(lab);
  const { resetCode } = await req(lab, { action: 'issueReset', id: member.id });
  await req(lab, { action: 'dissolveGroup', name: 'Lab' });
  assert.equal((await reset({}, member.email, resetCode, 'Another-password-2026')).httpStatus, 400);
});

test('concurrent requests can use a reset code only once', async () => {
  const lab = await newLab();
  const member = await newMember(lab);
  const { resetCode } = await req(lab, { action: 'issueReset', id: member.id });
  const attempts = ['First-password-2026', 'Second-password-2026'].map((password) => ({ password, client: {} }));
  for (const [i, result] of (await Promise.all(attempts.map(({ client, password }) => reset(client, member.email, resetCode, password)))).entries())
    attempts[i].status = result.httpStatus;
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [200, 400]);
  for (const { client, password, status } of attempts) {
    const login = await req({}, { action: 'login', ...human, email: member.email, password }, 0);
    assert.equal(login.httpStatus, status === 200 ? 200 : 401);
    assert.equal(!!client.cookie, status === 200, 'only the successful request is signed in');
  }
  const old = await (await GET(new Request(`${origin}/api/workspace`, { headers: { cookie: member.cookie } }))).json();
  assert.equal(old.user, null, 'earlier sessions end');
});
