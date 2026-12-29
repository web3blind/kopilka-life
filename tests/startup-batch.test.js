const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const originalCwd = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kopilka-startup-batch-'));
for (const name of ['public', 'migrations']) fs.symlinkSync(path.join(root, name), path.join(tmp, name));
process.chdir(tmp);
Object.assign(process.env, {
  NODE_ENV: 'test', DB_PATH: path.join(tmp, 'qa.sqlite'), SCHEDULER_ENABLED: 'false',
  SESSION_SECRET: 'isolated-startup-batch-session-secret', BOT_TOKEN: 'fixture-bot-token',
  TELEGRAM_WEBHOOK_SECRET: 'fixture_startup_batch_webhook_secret', VK_GROUP_TOKEN: '',
  RESEND_API_KEY: '', AI_WEEKLY_OPENROUTER_API_KEY: '', AI_WEEKLY_PAID_ENABLED: 'false',
  APP_BASE_URL: 'http://127.0.0.1:3189', WEBAPP_URL: 'http://127.0.0.1:3189',
  RATE_LIMIT_API_MAX: '1000', RECOVERY_BONUS_UNTIL: '2000-01-01T00:00:00Z'
});
const realFetch = global.fetch;
global.fetch = (url, options) => {
  const target = new URL(url);
  assert.equal(target.hostname, '127.0.0.1', 'no external requests in isolated regression');
  return realFetch(url, options);
};
const { createApp } = require('../src/server');
const { createDemoUser } = require('../src/services/usersService');
const { createToken } = require('../src/auth/session');
const { closeDb } = require('../src/db');

test('startup snapshot preserves all authenticated projections in one uncached read', async () => {
  let transportTail = Promise.resolve();
  let slowTransport = false;
  const { createApp: makeApp } = require('../src/server');
  const baseApp = makeApp();
  const express = require('express');
  const transport = express();
  transport.use('/api', (req, res, next) => {
    if (req.method !== 'GET' || !slowTransport) return next();
    const previous = transportTail;
    transportTail = previous.then(() => new Promise(resolve => {
      setTimeout(() => {
        res.once('finish', resolve);
        res.once('close', resolve);
        next();
      }, 2200);
    }));
  });
  transport.use(baseApp);
  const server = transport.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const read = (route, token, extra = {}) => fetch(base + route, {
    ...extra, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra.headers }
  });
  try {
    const owner = createDemoUser('Startup owner', 'ru', '', 'UTC');
    const other = createDemoUser('Other owner', 'en', '', 'UTC');
    const token = createToken(owner.id);
    const created = await read('/api/entries', token, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'joy', note: 'private fixture note' }) });
    assert.equal(created.status, 201);
    const response = await read('/api/startup-data?days=7&goal=calm&source=web', token);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control') || '', /private.*no-store/);
    const batch = await response.json();
    for (const [key, route] of Object.entries({
      summary: '/api/summary/today', week: '/api/entries?range=week', history: '/api/history?days=7',
      current: '/api/contracts/current', product: '/api/product?goal=calm', profile: '/api/profile',
      artifacts: '/api/artifacts', support: '/api/support/actions?source=web'
    })) {
      const existing = await read(route, token);
      assert.equal(existing.status, 200, route);
      assert.deepEqual(batch[key], await existing.json(), key);
    }
    assert.equal((await read('/api/startup-data', '')).status, 401);
    assert.equal((await read('/api/startup-data', 'invalid')).status, 401);
    const foreign = await (await read(`/api/startup-data?userId=${owner.id}`, createToken(other.id))).json();
    assert.equal(foreign.profile.profile.id, other.id);
    assert.equal(JSON.stringify(foreign).includes('private fixture note'), false);
    const selected = batch.history.selectedDate;
    assert.equal((await read(`/api/startup-data?date=${selected}&days=7`, token)).status, 200);
    assert.equal((await read('/api/startup-data?date=invalid&days=7', token)).status, 400);
    assert.equal((await read('/api/startup-data?days=invalid', token)).status, 400);
    const repeated = await read('/api/startup-data', token, { headers: { 'if-none-match': response.headers.get('etag') || '"fixture"' } });
    assert.equal(repeated.status, 200, 'a private snapshot must deliver a body even after a cached read');
    // Real HTTP/SQLite, with one slow transport lane. No API response is fabricated.
    // Keep the application's actual 15-second abort; eight queued reads exceeded it.
    const vm = require('node:vm');
    const nodes = new Map();
    const element = id => {
      if (!nodes.has(id)) nodes.set(id, { hidden: ['appShell', 'loginScreen'].includes(id), disabled: false,
        textContent: '', value: '', dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
        setAttribute() {}, replaceChildren() {}, focus() {} });
      return nodes.get(id);
    };
    const context = vm.createContext({
      window: { location: { search: '', hash: '', origin: base, replace() {} }, clearInterval() {},
        localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} }, addEventListener() {} },
      document: { getElementById: element, querySelector() { return null; }, querySelectorAll() { return []; }, activeElement: null },
      navigator: {}, URL, URLSearchParams, Intl, Date, console, setTimeout, clearTimeout, AbortController,
      fetch: (route, options) => fetch(base + route, options)
    });
    vm.runInContext(fs.readFileSync(path.join(root, 'public/i18n.js'), 'utf8'), context);
    const source = fs.readFileSync(process.env.KOPILKA_TRANSPORT_APP_SOURCE || path.join(root, 'public/app.js'), 'utf8');
    vm.runInContext(source.slice(0, source.lastIndexOf('\n(async () => {')), context);
    vm.runInContext(`clientLog=()=>{};renderAll=()=>{};rememberRecoveryNotice=()=>{};
      state.token=${JSON.stringify(token)};state.user=${JSON.stringify({ id: owner.id, locale: 'ru' })};`, context);
    slowTransport = true;
    assert.equal(await vm.runInContext('loadData()', context), true, 'valid records must load through a constrained transport');
    assert.equal(element('appShell').hidden, false);
    assert.equal(vm.runInContext('state.summary.todayLife', context), batch.summary.todayLife);
    assert.equal(vm.runInContext('state.history.selectedEntries[0].note', context), 'private fixture note');
  } finally {
    await new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    closeDb();
    process.chdir(originalCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
