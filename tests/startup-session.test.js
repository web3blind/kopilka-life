const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function harness() {
  const nodes = new Map();
  const el = id => {
    if (!nodes.has(id)) nodes.set(id, { hidden: ['appShell', 'loginScreen', 'dataRecovery'].includes(id), disabled: false,
      textContent: '', value: '', dataset: {}, classList: {add(){},remove(){},toggle(){}}, setAttribute(){}, replaceChildren(){}, focus(){} });
    return nodes.get(id);
  };
  const listeners = {};
  const ctx = vm.createContext({ window: {location: {search:'',hash:'',origin:'https://fixture.invalid',replace(){}},clearInterval(){},localStorage:{getItem(){return null},setItem(){},removeItem(){}},addEventListener(type, fn){listeners[type]=fn}},
    listeners,
    document: {getElementById:el,querySelector(){return null},querySelectorAll(){return []},activeElement:null}, navigator:{},
    URL,URLSearchParams,Intl,Date,console,setTimeout,clearTimeout,AbortController });
  const run = code => vm.runInContext(code,ctx);
  run(fs.readFileSync(path.join(__dirname,'../public/i18n.js'),'utf8'));
  const source = fs.readFileSync(path.join(__dirname,'../public/app.js'),'utf8');
  run(source.slice(0,source.lastIndexOf('\n(async () => {')));
  run(`clientLog=()=>{}; applyStaticI18n=()=>{}; renderAll=()=>{}; rememberRecoveryNotice=()=>{};
    state.token='fixture'; state.user={id:1,locale:'en'};
    globalThis.calls=[]; globalThis.failRead=false;
    api=async p=>{calls.push(p);if(p==='/api/me')return {user:{id:1,locale:'en'}};
      if(p.startsWith('/api/startup-data?')){if(failRead)throw Error('transport unavailable');return new Promise(r=>globalThis.finishSummary=summary=>r({summary,week:{},history:{selectedDate:'2026-11-18'},current:{contract:null},product:{},profile:{profile:{}},artifacts:{artifacts:[]},support:{}}))};
      if(p.startsWith('/api/history'))return {selectedDate:'2026-11-18'};
      return {contract:null,profile:{},artifacts:[]};};`);
  return {ctx,el,run};
}
test('startup/session: the initial read does not fan out across mobile transport slots', async () => {
  const h = harness();
  h.run(`api = async p => {
    calls.push(p);
    if (p === '/api/me') return { user: { id: 1, locale: 'en' } };
    if (p.startsWith('/api/startup-data?')) return {
      summary: { todayLife: 5 }, week: {}, history: { selectedDate: '2026-11-18' },
      current: { contract: null }, product: {}, profile: { profile: {} }, artifacts: { artifacts: [] }, support: {}
    };
    if (p.startsWith('/api/history')) return { selectedDate: '2026-11-18' };
    return { contract: null, profile: {}, artifacts: [] };
  };`);
  assert.equal(await h.run('loadData()'), true);
  assert.equal(h.ctx.calls.length, 2, 'identity verification plus one complete data snapshot');
  assert.equal(h.run('state.summary.todayLife'), 5);
  assert.equal(h.el('appShell').hidden, false);
});

async function waitSummary(h) {
  for(let i=0;i<30 && !h.ctx.finishSummary;i++) await Promise.resolve();
  assert.equal(typeof h.ctx.finishSummary,'function');
}
test('startup/session: data stays hidden until the complete authenticated read batch commits',async()=>{
  const h=harness();const p=h.run('loadData()');await waitSummary(h);
  assert.equal(h.el('appShell').hidden,true);assert.equal(h.el('dataRecovery').hidden,false);
  assert.equal(h.el('dataRetry').hidden,true);
  h.ctx.finishSummary({todayLife:0});assert.equal(await p,true);
  assert.equal(h.el('appShell').hidden,false);assert.equal(h.el('dataRecovery').hidden,true);
  assert.equal(h.run('state.summary.todayLife'),0);
});
test('startup/session: failed read preserves verified data, not a false expired-session screen',async()=>{
  const h=harness();h.run('state.summary={todayLife:7};failRead=true');h.el('appShell').hidden=false;
  await assert.rejects(h.run('loadData()'),/transport unavailable/);
  assert.equal(h.run('state.summary.todayLife'),7);assert.equal(h.el('appShell').hidden,false);
  assert.equal(h.el('loginScreen').hidden,true);assert.equal(h.el('loginRecoveryHint').hidden,true);
  assert.equal(h.el('dataRetry').hidden,false);assert.equal(h.run('dataRetryRead'),true);
});
test('startup/session: retired auth result cannot reveal a shell or commit private data',async()=>{
  const h=harness();const p=h.run('loadData()');await waitSummary(h);
  h.run('authEpoch++;state.token="";setVerifiedUser(null)');h.ctx.finishSummary({todayLife:99});
  assert.equal(await p,false);assert.equal(h.el('appShell').hidden,true);assert.equal(h.run('state.summary'),null);
});
test('startup/session: identity change clears projections, editor and assistant consent; same owner preserves state',()=>{
  const h=harness();h.run('state.summary={todayLife:9};state.settingsDirty=true;setVerifiedUser({id:1,locale:"en"})');
  assert.equal(h.run('state.summary.todayLife'),9);assert.equal(h.run('state.settingsDirty'),true);
  h.run('setVerifiedUser({id:2,locale:"en"})');assert.equal(h.run('state.summary'),null);
  assert.equal(h.run('state.settingsDirty'),false);assert.equal(h.el('appShell').hidden,true);
});
for (const status of [0, 429]) test(`startup/session: auth transport/quota failure (${status}) never labels the session expired or permits cached data retry`,async()=>{
  const h=harness();h.run(`setVkAttributionVisibility=()=>{};isVkMiniApp=()=>true;authenticate=async()=>{const e=Error('fixture failure');e.status=${status};throw e}`);
  await h.run('start()');assert.equal(h.el('loginScreen').hidden,true);assert.equal(h.el('loginRecoveryHint').hidden,true);
  assert.equal(h.el('appShell').hidden,true);assert.equal(h.el('dataRetry').hidden,false);assert.equal(h.run('dataRetryRead'),false);
});
test('startup/session: explicit retry repeats only safe read batch, never authentication or mutations',async()=>{
  const h=harness();h.run('failRead=true');await assert.rejects(h.run('loadData()'));
  h.run('failRead=false;loadPendingMerge=async()=>{};setStatus=()=>{}');const p=h.el('dataRetry').onclick();
  await waitSummary(h);h.ctx.finishSummary({todayLife:5});await p;
  assert(h.ctx.calls.every(p=>!p.startsWith('/api/auth/') && !p.startsWith('/api/entries/')));
  assert.equal(h.el('dataRetry').disabled,false);assert.equal(h.el('dataRecovery').hidden,true);
});
test('startup/session: quota recovery remains actionable through cooldown and only manual expiry retry authenticates',async()=>{
  const h=harness();
  h.run(`setVkAttributionVisibility=()=>{};isVkMiniApp=()=>true;initVkBridge=async()=>{};
    vkLaunchParams=()=>({sign:'fixture'});vkAuthRetryAt=Date.now()+60000;
    showDataRecovery(Error('quota'),false);loadPendingMerge=async()=>{};setStatus=()=>{};`);
  await h.el('dataRetry').onclick();
  assert.equal(h.el('dataRecovery').hidden,false);assert.equal(h.el('dataRetry').hidden,false);
  assert.equal(h.el('dataRetry').disabled,false);assert.equal(h.run('dataRetryRead'),false);
  assert.equal(h.el('appShell').hidden,true);assert.equal(h.ctx.calls.length,0);
  h.run(`vkAuthRetryAt=0;api=async p=>{calls.push(p);return {token:'renewed',user:{id:1,locale:'en'}}};
    loadData=async()=>{$('appShell').hidden=false;$('dataRecovery').hidden=true;return true}`);
  await Promise.resolve();assert.equal(h.ctx.calls.length,0);
  await h.el('dataRetry').onclick();
  assert.equal(h.ctx.calls.filter(p=>p==='/api/auth/vk').length,1);
  assert.equal(h.el('appShell').hidden,false);assert.equal(h.el('dataRecovery').hidden,true);
});
test('startup/session: delayed cached startup then cross-tab logout and late batch keeps newer login without Ready or private data',async()=>{
  const h=harness();
  h.run(`setVkAttributionVisibility=()=>{};isVkMiniApp=()=>false;outsideMiniApp=()=>true;
    clearPendingAuth=()=>{};globalThis.readyCalls=[];setStatus=(...args)=>readyCalls.push(args);
    window.Telegram={WebApp:{}};loadPendingMerge=async()=>{};`);
  const pending=h.run('start()');await waitSummary(h);
  h.run(`listeners.storage({key:'kopilkaLogoutEpoch'});$('dataRecovery').hidden=true;
    $('loginScreen').hidden=false;$('connectionStatus').textContent='newer login';`);
  h.ctx.finishSummary({todayLife:99});await pending;
  assert.equal(h.el('loginScreen').hidden,false);assert.equal(h.el('appShell').hidden,true);
  assert.equal(h.el('connectionStatus').textContent,'newer login');assert.equal(h.run('state.summary'),null);
  assert.equal(h.ctx.readyCalls.length,0);
});
