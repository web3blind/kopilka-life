const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Real app/SQLite/auth, with no dotenv, external transport or scheduler start.
require('dotenv').config = () => ({});
const root = path.resolve(__dirname, '..');
const cwd = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kopilka-performance-'));
for (const name of ['public', 'migrations']) fs.symlinkSync(path.join(root, name), path.join(tmp, name));
process.chdir(tmp);
Object.assign(process.env, {
  NODE_ENV: 'test', DB_PATH: path.join(tmp, 'qa.sqlite'), SCHEDULER_ENABLED: 'false',
  SESSION_SECRET: 'isolated-performance-session-secret', BOT_TOKEN: '', VK_GROUP_TOKEN: '',
  RESEND_API_KEY: '', AI_WEEKLY_OPENROUTER_API_KEY: '', AI_WEEKLY_PAID_ENABLED: 'false',
  RATE_LIMIT_API_MAX: '10000', RECOVERY_BONUS_UNTIL: '2000-01-01T00:00:00Z'
});
const realFetch = global.fetch;
global.fetch = (url, options) => {
  assert.equal(new URL(url).hostname, '127.0.0.1', 'no provider transport');
  return realFetch(url, options);
};
const { getDb, closeDb } = require('../src/db');
const reminders = require('../src/services/remindersService');
const product = require('../src/services/productContentService');
const { getWeekSummary } = require('../src/services/entriesService');
const { createToken } = require('../src/auth/session');
const { createApp } = require('../src/server');
const app = createApp();
const db = getDb();
const prepare = db.prepare;
const past = '2020-01-01T00:00:00.000Z';
const future = '2099-01-01T00:00:00.000Z';
function user(id, telegram = String(id)) {
  db.prepare('INSERT INTO users (id,telegram_id,ref_code,timezone,locale,reminders_enabled) VALUES (?,?,?,?,?,1)')
    .run(id, telegram, `PERF${id}`, 'UTC', 'ru');
}
function observe(fn, hook = () => {}) {
  const prepared = [], executed = [];
  db.prepare = function (sql) {
    prepared.push(sql);
    const statement = prepare.call(db, sql);
    return new Proxy(statement, { get(target, key) {
      if (!['get', 'all', 'run'].includes(key)) return Reflect.get(target, key);
      return (...args) => { executed.push([sql, key, args]); hook(sql, args); return target[key](...args); };
    } });
  };
  try { return { value: fn(), prepared, executed }; } finally { db.prepare = prepare; }
}
function reset() { db.exec('DELETE FROM users'); }
after(() => {
  db.prepare = prepare;
  closeDb(); global.fetch = realFetch; process.chdir(cwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('discovery prepares each SQL once per tick but keeps every per-user read and refreshes next tick', () => {
  reset();
  for (let id = 1; id <= 4; id++) {
    user(id);
    db.prepare('INSERT INTO reminders(user_id,due_at) VALUES (?,?)').run(id, future);
  }
  const sqlUser = 'SELECT * FROM users WHERE id = ?';
  const existing = "SELECT * FROM reminders WHERE user_id = ? AND type = 'evening' AND status = 'scheduled' AND sent_at IS NULL ORDER BY due_at LIMIT 1";
  for (let tick = 0; tick < 2; tick++) {
    const seen = observe(() => reminders.scheduleRemindersForEnabledUsers());
    assert.equal(seen.value, 4);
    assert.deepEqual(seen.executed, [
      ['SELECT id FROM users WHERE reminders_enabled = 1', 'all', []],
      ...[1, 2, 3, 4].flatMap(id => [[sqlUser, 'get', [id]], [existing, 'get', [id]]])
    ]);
    assert.equal(seen.prepared.filter(sql => sql === sqlUser).length, 1);
    assert.equal(seen.prepared.filter(sql => sql === existing).length, 1);
  }
  db.exec('UPDATE users SET reminders_enabled=0 WHERE id=2');
  assert.equal(reminders.scheduleRemindersForEnabledUsers(), 3);
});

test('tick rereads disable/delete/revision/retry/registration and prunes only future unsent rows', () => {
  reset();
  for (let id = 1; id <= 8; id++) user(id, id <= 5 ? `email:${id}` : String(id));
  db.exec("UPDATE users SET vk_id='1',vk_messages_allowed=1 WHERE id=1");
  for (const id of [2, 3]) db.prepare('INSERT INTO push_subscriptions(user_id,endpoint,endpoint_hash,p256dh,auth,session_revision) VALUES (?,?,?,?,?,0)')
    .run(id, `https://fixture.invalid/${id}`, `hash${id}`, 'x', 'x');
  for (let id = 1; id <= 6; id++) {
    db.prepare('INSERT INTO reminders(user_id,due_at) VALUES (?,?)').run(id, future);
    db.prepare('INSERT INTO reminders(user_id,due_at,attempts,retry_after) VALUES (?,?,1,?)').run(id, past, future);
  }
  const result = observe(() => reminders.scheduleRemindersForEnabledUsers(), (sql, args) => {
    if (sql === 'SELECT * FROM users WHERE id = ?') {
      const raw = sql => prepare.call(db, sql);
      if (args[0] === 1) raw('UPDATE users SET vk_messages_allowed=0 WHERE id=1').run();
      if (args[0] === 2) raw('UPDATE users SET session_revision=1 WHERE id=2').run();
      if (args[0] === 3) raw('DELETE FROM users WHERE id=3').run();
      if (args[0] === 4) raw('UPDATE users SET reminders_enabled=0 WHERE id=4').run();
      if (args[0] === 7) raw('INSERT INTO reminders(user_id,due_at,attempts,retry_after) VALUES (7,?,2,?)').run(past, future);
      if (args[0] === 8) raw("INSERT INTO users(id,telegram_id,reminders_enabled) VALUES(99,'99',1)").run();
    }
  });
  assert.equal(result.value, 8);
  for (const id of [1, 2, 4, 5]) {
    assert.deepEqual(db.prepare('SELECT due_at,attempts,retry_after FROM reminders WHERE user_id=?').all(id), [{ due_at: past, attempts: 1, retry_after: future }]);
  }
  assert.equal(db.prepare('SELECT count(*) n FROM reminders WHERE user_id=3').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM reminders WHERE user_id=7').get().n, 1);
  assert.equal(db.prepare('SELECT attempts FROM reminders WHERE user_id=7').get().attempts, 2);
  assert.equal(db.prepare('SELECT count(*) n FROM reminders WHERE user_id=99').get().n, 0);
  assert.equal(reminders.scheduleRemindersForEnabledUsers(), 7);
  assert.equal(db.prepare('SELECT count(*) n FROM reminders WHERE user_id=99').get().n, 1);
});

test('standalone replace deletes future first, rereads retry, and discovery retains revision-bound push', () => {
  reset(); user(1); user(2, 'email:2');
  db.prepare('INSERT INTO reminders(user_id,due_at,attempts,retry_after) VALUES (1,?,2,?)').run(past, future);
  db.prepare('INSERT INTO reminders(user_id,due_at) VALUES (1,?)').run(future);
  const seen = observe(() => reminders.scheduleNextReminderForUser(1, { replace: true }));
  assert.equal(seen.value.due_at, past); assert.equal(seen.value.attempts, 2);
  assert.match(seen.executed[1][0], /^DELETE/); assert.match(seen.executed[2][0], /^SELECT \* FROM reminders/);
  db.prepare('INSERT INTO push_subscriptions(user_id,endpoint,endpoint_hash,p256dh,auth,session_revision) VALUES (2,?,?,?, ?,0)')
    .run('https://fixture.invalid/2', 'hash2', 'x', 'x');
  reminders.scheduleRemindersForEnabledUsers();
  assert.equal(db.prepare('SELECT count(*) n FROM reminders WHERE user_id=2').get().n, 1);
  db.exec('UPDATE users SET session_revision=1 WHERE id=2');
  reminders.scheduleRemindersForEnabledUsers();
  assert.equal(db.prepare('SELECT count(*) n FROM reminders WHERE user_id=2').get().n, 0);
});

test('weekly review honors explicit null without rereading active contract; standalone remains fresh', () => {
  reset(); user(1);
  db.exec("INSERT INTO weekly_contracts(user_id,title,target_value,week_start,week_end) VALUES(1,'Active','x','2026-12-28','2027-01-03')");
  const week = getWeekSummary(1);
  const seen = observe(() => product.getProductLayer(1, 'calm', 'en', { week, currentContract: null }));
  assert.equal(seen.executed.some(([sql]) => sql.includes("status = 'active'")), false);
  assert.equal(seen.executed.some(([sql]) => sql.includes('FROM entries')), false);
  assert.match(seen.value.weeklyReview.summaryText, /last contract/i);
  assert.match(product.getProductLayer(1, 'calm', 'en').weeklyReview.summaryText, /active contract/i);
});

test('connected startup reuses reads, preserves HTTP/auth/SQLite RU/EN projections and request freshness at day/week boundaries', async t => {
  reset(); user(1); user(2);
  for (const [date, points] of [['2026-12-27', 2], ['2026-12-28', 3]]) {
    db.prepare('INSERT INTO entries(user_id,type,title,note,life_points,entry_date) VALUES(1,?,?,?,?,?)')
      .run('movement', 'Boundary fixture', `note-${date}`, points, date);
  }
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const read = async (route, token = createToken(1), options = {}) => {
    const response = await fetch(base + '/api' + route, { ...options, headers: { authorization: `Bearer ${token}`, ...options.headers } });
    return { response, body: await response.json() };
  };
  const routes = { summary: '/summary/today', week: '/entries?range=week', history: '/history?days=7', current: '/contracts/current', product: '/product?goal=calm', profile: '/profile', artifacts: '/artifacts', support: '/support/actions?source=web' };
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-27T23:59:59Z') });
  try {
    assert.equal((await read('/startup-data', '')).response.status, 401);
    assert.equal((await read('/startup-data', 'invalid')).response.status, 401);
    for (const now of ['2026-12-27T23:59:59Z', '2026-12-28T00:00:01Z']) {
      t.mock.timers.setTime(Date.parse(now));
      for (const timezone of ['UTC', 'Pacific/Kiritimati', 'America/Los_Angeles']) for (const locale of ['ru', 'en']) for (const status of [null, 'active', 'completed']) {
        db.prepare('UPDATE users SET timezone=?,locale=? WHERE id=1').run(timezone, locale);
        db.exec('DELETE FROM weekly_contracts');
        if (status) db.prepare('INSERT INTO weekly_contracts(user_id,title,target_value,week_start,week_end,status) VALUES(1,?,?,?,?,?)')
          .run('Fixture contract', 'x', '2026-12-21', '2026-12-27', status);
        const queries = [];
        db.prepare = function (sql) { queries.push(sql); return prepare.call(db, sql); };
        let result;
        try { result = await read('/startup-data?days=7&goal=calm&source=web'); } finally { db.prepare = prepare; }
        assert.equal(result.response.status, 200);
        const localMonday = timezone === 'Pacific/Kiritimati' || (timezone === 'UTC' && now.includes('28T'));
        // Internal week is start-bounded only; retain its existing future-row semantics.
        assert.equal(result.body.week.weekLife, localMonday ? 3 : 5);
        assert.equal(result.body.product.weeklyReview.weekLife, localMonday ? 3 : 5);
        if (status === 'active') {
          assert.equal(result.body.current.contract.isLastDay, true);
          assert.equal(result.body.current.contract.isOver, localMonday);
        }
        assert.match(result.response.headers.get('cache-control'), /private.*no-store/);
        assert.equal(queries.filter(sql => sql.includes("status = 'active'") && sql.includes('weekly_contracts')).length, 1);
        for (const [key, route] of Object.entries(routes)) assert.deepEqual(result.body[key], (await read(route)).body, `${now}/${timezone}/${locale}/${status}/${key}`);
      }
    }
    db.exec("UPDATE users SET timezone='UTC',locale='ru' WHERE id=1; DELETE FROM weekly_contracts");
    const before = (await read('/startup-data')).body;
    const saved = await read('/entries', createToken(1), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'joy', note: 'PRIVATE_PERF_NOTE' }) });
    assert.equal(saved.response.status, 201);
    const afterSave = (await read('/startup-data')).body;
    assert(afterSave.week.weekLife > before.week.weekLife);
    assert.equal(afterSave.product.weeklyReview.weekLife, afterSave.week.weekLife);
    assert.equal(afterSave.history.selectedEntries[0].note, 'PRIVATE_PERF_NOTE');
    assert.equal(JSON.stringify((await read('/startup-data?userId=1', createToken(2))).body).includes('PRIVATE_PERF_NOTE'), false);
    const created = await read('/contracts', createToken(1), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Fresh contract', targetValue: 'One evening' }) });
    assert.equal(created.response.status, 201);
    const afterContract = (await read('/startup-data')).body;
    assert.equal(afterContract.current.contract.title, 'Fresh contract');
    assert.equal(afterContract.product.weeklyReview.contract.id, afterContract.current.contract.id);
  } finally {
    db.prepare = prepare; t.mock.timers.reset();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
});
