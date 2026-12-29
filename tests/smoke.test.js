const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DB_PATH = path.join(os.tmpdir(), `kopilka-life-test-${Date.now()}.sqlite`);
process.env.BOT_TOKEN = 'test-bot-token';
process.env.TELEGRAM_WEBHOOK_SECRET = 'smoke_test_webhook_secret_123456';
process.env.SESSION_SECRET = 'test-session-secret';
process.env.VK_APP_ID = '54723764';
process.env.VK_OAUTH_CLIENT_ID = '54723764';
process.env.VK_OAUTH_CLIENT_SECRET = 'test-vk-oauth-secret';
process.env.VK_SECURE_KEY = 'test-vk-secure-key';
process.env.VK_GROUP_ID = '240966481';
process.env.VK_GROUP_TOKEN = 'test-vk-group-token';
process.env.BOT_USERNAME = 'HarborLifeBot';
process.env.DEV_AUTH_ENABLED = 'true';
process.env.SCHEDULER_ENABLED = 'false';
process.env.RATE_LIMIT_API_MAX = '1000';
process.env.RATE_LIMIT_AUTH_MAX = '200';
process.env.RATE_LIMIT_DEV_MAX = '200';
process.env.RECOVERY_BONUS_UNTIL = '2099-01-01T00:00:00.000Z';
// Keep provider enrichment offline; only the loopback HTTP test server uses real fetch.
const localFetch = global.fetch;
global.fetch = async (url, options) => {
  if (String(url) === 'https://api.vk.com/method/users.get') {
    return { ok: true, json: async () => ({ response: [{ id: options.body.get('user_ids'), first_name: 'VK fixture' }] }) };
  }
  const target = new URL(url);
  if (target.protocol === 'http:' && target.hostname === '127.0.0.1') return localFetch(url, options);
  throw new Error('Unexpected external fetch in test');
};
const { createApp } = require('../src/server');
const { closeDb, getDb } = require('../src/db');
const { createOAuthLinkProof } = require('../src/auth/vkOAuth');
const { createToken } = require('../src/auth/session');
const { validateTelegramInitData } = require('../src/auth/validateTelegramInitData');
const { validateTelegramLogin } = require('../src/auth/validateTelegramLogin');
const { validateVkLaunchParams } = require('../src/auth/validateVkLaunchParams');

const { sendDueReminders, nextDueAt } = require('../src/services/remindersService');
const { detectVkTokenGroupMismatch } = require('../src/vkMessages');
const { createRateLimiter } = require('../src/middleware/rateLimit');
const { storyDestination } = require('../src/services/storyCardService');

function makeInitData(user, botToken, authDate = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams();
  params.set('auth_date', String(authDate));
  params.set('query_id', 'test-query');
  params.set('user', JSON.stringify(user));
  const dataCheckString = Array.from(params.entries()).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  params.set('hash', crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex'));
  return params.toString();
}

// Builds a valid Telegram Login Widget callback payload. Secret = SHA256(botToken).
function makeLoginWidget(user, botToken, authDate = Math.floor(Date.now() / 1000)) {
  const fields = { id: String(user.id), first_name: user.first_name, username: user.username || '', auth_date: String(authDate) };
  const dataCheckString = Object.entries(fields).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join('\n');
  const secretKey = crypto.createHash('sha256').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  return { ...fields, hash };
}

function makeVkLaunchParams(vkUserId, secureKey, overrides = {}) {
  const params = new URLSearchParams({
    vk_app_id: '54723764',
    vk_user_id: String(vkUserId),
    vk_language: 'ru',
    vk_ts: String(Math.floor(Date.now() / 1000)),
    ...overrides
  });
  const signParams = Array.from(params.entries()).filter(([key]) => key.startsWith('vk_')).sort(([a], [b]) => a.localeCompare(b));
  const query = new URLSearchParams(signParams).toString();
  const sign = crypto.createHmac('sha256', secureKey).update(query).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  params.set('sign', sign);
  return `?${params.toString()}`;
}

function testRateLimiterUnit() {
  const limiter = createRateLimiter({ windowMs: 60000, max: 2, keyPrefix: 'unit', keyFn: () => 'same' });
  let statusCode = 200;
  const req = { ip: '127.0.0.1', socket: {}, get: () => '' };
  const res = { set() {}, status(code) { statusCode = code; return this; }, json(payload) { this.payload = payload; return this; } };
  limiter(req, res, () => {});
  limiter(req, res, () => {});
  limiter(req, res, () => {});
  assert.equal(statusCode, 429, 'rate limiter blocks after max requests');
}

function testVkTokenOwnerMismatchDetector() {
  const wrongTokenConversations = { response: { items: [{ last_message: { from_id: -240237574 } }] } };
  const rightTokenConversations = { response: { items: [{ last_message: { from_id: -240966481 } }] } };
  assert.equal(detectVkTokenGroupMismatch('240966481', wrongTokenConversations).ok, false, 'VK token owner mismatch is detected');
  assert.equal(detectVkTokenGroupMismatch('240966481', rightTokenConversations).ok, true, 'matching VK token owner is accepted');
  assert.equal(detectVkTokenGroupMismatch('240966481', { response: { items: [{ last_message: { from_id: 103088086 } }] } }).ok, true, 'empty outgoing owner evidence does not produce a false mismatch');
}

function testStaticAccessibility() {
  const html = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(process.cwd(), 'public', 'styles.css'), 'utf8');
  assert(html.includes('class="skip-link"'), 'skip link exists');
  assert(html.includes('role="status"'), 'status region has role=status');
  assert(html.includes('role="tablist"'), 'bottom navigation has tablist role');
  assert(html.includes('id="loginLanding"'), 'plain web login screen includes landing copy');
  assert(html.includes('landing-benefits'), 'landing benefits list exists on site login screen');
  assert(html.includes('login-methods-card'), 'login methods stay on the same landing screen');
  assert(html.includes('Записывай маленькие вещи, которые поддержали день'), 'landing headline is present in the static shell');
  assert(html.includes('Тихий день не считается провалом'), 'landing copy keeps the non-judgment framing');
  assert(css.includes('.login-landing'), 'landing section is styled');
  assert(css.includes('.landing-benefits'), 'landing benefits are styled');
  assert(html.includes('tab-button-support'), 'support actions tab exists');
  assert(html.includes('tab-support'), 'support actions panel exists');
  assert(html.includes('supportNewCount'), 'support tab exposes new action indicator');
  // Seven-tab fit, safe-area spacing and zoom are exercised through the real
  // browser in ai-weekly-browser-qa.py rather than fixed CSS source spellings.
  assert(html.includes('supportActionsList'), 'support actions list exists');
  assert(html.includes('id="shareStory"') && html.includes('data-i18n="shareStory"'), 'profile has a native localized story-share button');
  assert(html.includes('todayContractReminder'), 'today tab can show last-day contract reminder');
  assert(html.includes('recoveryNotice'), 'recovery bonus notice exists');
  assert(html.includes('role="status"') && html.includes('aria-live="polite"'), 'recovery notice is announced without a modal');
  assert(html.includes('gratitudePractice'), 'today tab has a separate gratitude practice block');
  assert(html.includes('gratitudeNote'), 'gratitude practice has its own note field');
  assert(html.includes('data-gratitude-submit'), 'gratitude practice has a dedicated submit button');
  assert(html.includes('<details') && html.includes('gratitudeHints'), 'gratitude hints are hidden behind a details spoiler');
  assert(html.includes('data-gratitude-hint'), 'gratitude hints are clickable buttons');
  assert(!html.includes('supportActionsPreview'), 'support actions are not shown on the main screen');
  assert(html.includes('aria-controls="tab-today"'), 'tabs point to panels');
  assert(html.includes('Подсказка дня'), 'daily hint section exists');
  assert(html.includes('Шаблоны недельных договоров'), 'contract templates section exists');
  assert(html.includes('Недельный разбор'), 'weekly review section exists');
  assert(html.includes('Практики под цель'), 'goal practices section exists');
  assert(html.includes('видимый след жизни и заботы'), 'life asset is framed as visible progress, not a rating');
  assert(html.includes('Не обязательно. Приложение не хранит и не переводит деньги'), 'contract money field is optional and non-custodial');
  assert(html.includes('Быстро пополнить'), 'quick action fieldset exists');
  assert(html.includes('/privacy.html'), 'privacy policy link exists');
  assert(html.includes('/terms.html'), 'terms link exists');
  assert(fs.readFileSync(path.join(process.cwd(), 'public', 'privacy.html'), 'utf8').includes('не хранит банковские карты'), 'privacy policy explains no payment data');
  assert(fs.readFileSync(path.join(process.cwd(), 'public', 'terms.html'), 'utf8').includes('ЖИЗНЬ — не деньги'), 'terms explain LIFE is not money');
  assert(css.includes(':focus-visible'), 'focus-visible styles exist');
  assert(css.includes('prefers-reduced-motion'), 'reduced motion CSS exists');
  assert(css.includes('qa-hint'), 'quick action description styles exist');
  assert(css.includes('language-switch'), 'language switcher styles exist');
  assert(html.includes('artifactsGrid'), 'path artifacts collection exists');
  assert(html.includes('artifactToast'), 'artifact unlock dialog exists');
  assert(html.includes('role="dialog"'), 'artifact unlock uses dialog role');
  assert(html.includes('aria-modal="true"'), 'artifact unlock dialog is modal');
  assert(html.includes('aria-describedby="artifactToastText"'), 'artifact unlock dialog describes the character text');
  assert(html.includes('enableVkReminders'), 'VK reminders opt-in button exists');
  assert(html.includes('id="servicePanel"') && html.includes('servicePanel" class="summary-card" aria-labelledby="serviceHeading" hidden'), 'service/debug panel is hidden by default');
  assert(css.includes('artifact-card'), 'artifact cards are styled');
  assert(css.includes('artifact-dialog-card'), 'artifact unlock dialog card is styled');
  assert(css.includes('place-items:center'), 'artifact unlock dialog is centered as a modal');
  assert(css.includes('artifact-mystery'), 'locked artifact mystery places are styled');
  assert(fs.existsSync(path.join(process.cwd(), 'public', 'assets', 'artifacts', 'cat_life_warmer.webp')), 'cat artifact image exists');
  assert(fs.existsSync(path.join(process.cwd(), 'public', 'assets', 'artifacts', 'nightingale_close_voices.webp')), 'nightingale artifact image exists');
  assert(fs.existsSync(path.join(process.cwd(), 'public', 'assets', 'artifacts', 'hedgehog_small_joy.webp')), 'hedgehog artifact image exists');
  assert(fs.existsSync(path.join(process.cwd(), 'public', 'assets', 'artifacts', 'bee_good_deed_honey.webp')), 'bee artifact image exists');
  assert(fs.existsSync(path.join(process.cwd(), 'public', 'assets', 'artifacts', 'gratitude_helper.webp')), 'gratitude helper artifact image exists');
  assert(fs.existsSync(path.join(process.cwd(), 'public', 'assets', 'artifacts', 'contract_keeper.webp')), 'contract keeper artifact image exists');
  assert(fs.existsSync(path.join(process.cwd(), 'public', 'assets', 'artifacts', 'savoring_beaver.webp')), 'savoring beaver artifact image exists');
  const frontendI18n = fs.readFileSync(path.join(process.cwd(), 'public', 'i18n.js'), 'utf8');
  assert(frontendI18n.includes("weekLifeLabel: { ru: 'За текущую неделю: ', en: 'Current week: ' }"), 'History labels week totals explicitly as the current week');
  assert(frontendI18n.includes('Встреча случилась'), 'artifact dialog uses a clear encounter headline');
  assert(frontendI18n.includes('уже встретил') && frontendI18n.includes('без спешки'), 'artifact intro is concise and keeps encountered characters without pressure');
  assert(frontendI18n.includes('Полезное рядом'), 'support actions tab is localized');
  assert(frontendI18n.includes('Светлячок поддержки'), 'support badge is localized');
  assert(frontendI18n.includes('supportTabNewShort'), 'support tab has short visual new-count copy');
  assert(frontendI18n.includes('Открыть и засчитать'), 'support action CTA is clear');
  assert(frontendI18n.includes('Встреча или звонок'), 'social contact quick action exists');
  assert(frontendI18n.includes('Время с родными'), 'family time quick action exists');
  assert(frontendI18n.includes('Помечтал'), 'dreamed quick action exists');
  assert(frontendI18n.includes('Подарил радость'), 'gifted joy quick action exists');
  assert(frontendI18n.includes('Наслаждение'), 'savoring quick action exists');
  assert(frontendI18n.includes('вкус, тепло, запах, звук или красивый момент'), 'savoring hint names day and senses');
  assert(frontendI18n.includes('Кому или чему ты сегодня благодарен?'), 'gratitude practice asks who or what the user is grateful to');
  const gratitudeContext = { window: {} };
  require('vm').runInNewContext(frontendI18n, gratitudeContext);
  const gratitudeI18n = gratitudeContext.window.KopilkaI18n;
  for (const lang of ['ru', 'en']) {
    for (const key of ['gratitudeNoteHint', 'gratitudeNotePlaceholder', 'gratitudeHintParents', 'gratitudeHintDay', 'gratitudeHintPerson', 'gratitudeHintBody', 'gratitudeHintSelf']) {
      assert(gratitudeI18n.STRINGS[key][lang]?.trim(), `gratitude copy ${key} has an explicit ${lang} translation`);
      assert.notEqual(gratitudeI18n.t(lang, key), key, 'gratitude copy resolves instead of showing a translation key');
    }
  }
  assert(frontendI18n.includes('Подсказки'), 'gratitude hint spoiler has a short summary');
  assert(frontendI18n.includes('родителям — за жизнь'), 'gratitude hints include concrete examples');
  assert(frontendI18n.includes('recoveryNoticeClose'), 'recovery notice close button is localized');
  assert(frontendI18n.includes("kind_trace: { points: 2"), 'kind deed quick action adds 2 LIFE');
  assert(frontendI18n.includes('поддержал человека'), 'kind deed hint includes emotional support');
  assert(frontendI18n.includes('не к мечте, а к порядку'), 'honest step is distinguished from dream step');
  assert(!frontendI18n.includes("kind_trace: { points: 1"), 'kind deed is no longer a 1 LIFE gratitude-like action');
  const frontendApp = fs.readFileSync(path.join(process.cwd(), 'public', 'app.js'), 'utf8');
  assert(frontendApp.includes('qa-icon') && frontendApp.includes('aria-hidden="true"'), 'quick action icons are decorative for screen readers');
  assert(frontendApp.includes('contractLastDayReminder'), 'contract last-day reminder is rendered near close actions');
  assert(frontendApp.includes('artifactReturnFocus'), 'artifact dialog remembers and restores focus');
  assert(frontendApp.includes('restoreQuickActionFocus'), 'quick actions restore focus after mobile re-render');
  assert(frontendApp.includes('data-last-quick-entry-type'), 'quick-action buttons expose stable focus anchors');
  assert(frontendApp.includes('data-used-today'), 'used quick-action buttons stay focusable through aria-disabled');
  assert(frontendApp.includes('b.dataset.usedToday'), 'used quick-action clicks are ignored client-side');
  assert(frontendApp.includes('preventScroll: true'), 'focus restoration avoids jumpy scroll');
  assert(frontendApp.includes('scrollIntoView({ block: \'nearest\', inline: \'nearest\' })'), 'quick-action restoration keeps mobile viewport near the pressed button');
  assert(frontendApp.includes('keepArtifactDialogFocus'), 'artifact dialog traps keyboard focus');
  assert(frontendApp.includes("event.key === 'Escape'"), 'artifact dialog closes with Escape');
  assert(frontendApp.includes('preventScroll: true'), 'artifact dialog focus changes avoid jumpy scroll');
  assert(frontendApp.includes('/api/support/actions'), 'frontend loads support actions');
  assert(frontendApp.includes('async function showLoginScreen(options = {})'), 'site login screen can hide landing for Mini App fallback');
  assert(frontendApp.includes("document.querySelectorAll('[data-login-landing-only]')"), 'recovery hides only promotional landing copy');
  assert(frontendApp.includes("$('loginRecoveryHint').hidden = landing"), 'recovery guidance visibility is controlled explicitly');
  assert(frontendApp.includes('if (looksLikeTelegramLaunch) { await showLoginScreen({ landing: false }); return; }'), 'Telegram-like fallback shows login without marketing landing');
  assert(frontendApp.includes('showLoginScreen({ landing: false })'), 'Mini App auth failures show login without marketing landing');
  assert(frontendApp.includes("loginStatus.textContent = detail || L('connectFailed')"), 'Mini App auth failures surface the sanitized error on the login screen');
  assert(frontendApp.includes('function waitForTelegram'), 'frontend waits for Telegram Mini App initData');
  assert(frontendApp.includes('const telegramReady = looksLikeTelegramLaunch ? await waitForTelegram(200) : hasTelegramInitData'), 'marked Telegram launches wait for delayed SDK without delaying ordinary website startup');
  assert(frontendApp.includes('renderSupportActions'), 'frontend renders support actions');
  assert(frontendApp.includes('renderTodayContractReminder'), 'today tab renders contract last-day reminder');
  assert(frontendApp.includes('renderGratitudePractice'), 'frontend renders gratitude practice separately from quick actions');
  assert(frontendApp.includes('data-gratitude-submit'), 'frontend binds dedicated gratitude submit');
  assert(frontendApp.includes('appendGratitudeHint'), 'frontend appends gratitude hints to the note field');
  assert(frontendApp.includes("join(', ')"), 'gratitude hint values are inserted through comma-separated text');
  assert(frontendApp.includes("createEntry('gratitude'"), 'gratitude practice saves the gratitude entry type');
  assert(frontendApp.includes("note.setAttribute('aria-disabled', String(used))"), 'completed gratitude textarea stays disabled after busy reset');
  assert(frontendApp.includes("L('supportTabNewShort', { count: newCount })") && frontendApp.includes("L('supportTabNew', { count: newCount })"), 'remaining action count has localized visible and accessible labels');
  assert(frontendApp.includes('data-open-contract'), 'today contract reminder can jump to contract tab');
  assert(frontendApp.includes("disabled aria-disabled=\"true\"' : ''} data-support-open"), 'opened support action buttons are disabled like daily actions');
  assert(frontendApp.includes("el.getAttribute('aria-disabled') === 'true'"), 'busy reset preserves permanently disabled action buttons');
  assert(frontendApp.includes('supportDone'), 'opened support actions use completed copy');
  assert(frontendApp.includes('p.vkRefLink'), 'VK Mini App uses VK referral deeplink in profile');
  assert(frontendApp.includes("tg.shareToStory(mediaUrl, { text: L('shareProfileText'), widget_link: { url: destination, name: L('storyWidgetName') } })"), 'Telegram story share uses the official payload with widget link');
  assert(frontendApp.includes("window.vkBridge.send('VKWebAppShowStoryBox'"), 'VK story share uses the official story editor method');
  assert(frontendApp.includes("attachment: { text: 'open', type: 'url', url: destination }"), 'VK story share includes the required URL attachment');
  assert(frontendApp.includes("if (profileCode && state.user) { await renderPublicProfile(profileCode, { readOnly: true })"), 'platform profile deep links render the public owner only after authenticated state.user exists');
  assert(frontendApp.includes('VKWebAppAllowMessagesFromGroup'), 'VK reminders request community message permission');
  assert(frontendApp.includes('function clientLogDetails'), 'VK reminder bridge diagnostics serialize object errors');
  assert(frontendApp.includes('version: CLIENT_VERSION'), 'client logs include frontend version for cache diagnostics');
  assert(frontendApp.includes("typeof value === 'bigint'"), 'client log diagnostics handle non-JSON bridge objects');
  assert(frontendApp.includes('vk_reminder_bridge_error'), 'VK reminder permission errors are logged at the bridge boundary');
  assert(frontendApp.includes('function userSafeErrorMessage'), 'frontend sanitizes user-facing error messages');
  assert(frontendApp.includes("'x-kopilka-surface': supportSurface()"), 'frontend sends current surface with API requests');
  assert(frontendApp.includes('function freshVkBridgeLaunchParams'), 'VK Mini App auth can refresh launch params from VK Bridge');
  assert(frontendApp.includes("VKWebAppGetLaunchParams"), 'VK auth fallback asks VK Bridge for fresh launch params');
  assert(frontendApp.includes('post_vk_auth_bridge_retry'), 'VK auth retries backend verification with bridge launch params');
  assert(frontendApp.includes("setStatus(L('vkOauthExplicitRequired')"), 'invalid VK proof exposes explicit recovery instead of silently starting OAuth');
  assert(frontendApp.includes("window.open('/api/auth/vk-oauth/window'"), 'user-initiated VK OAuth opens the app in a first-party popup before provider navigation');
  assert(frontendApp.includes("event.origin !== window.location.origin") && frontendApp.includes("event.source !== state.vkOAuthWindow"), 'VK OAuth handoff checks exact origin and expected popup source');
  assert(frontendApp.includes("'/api/auth/vk-oauth/finalize-link'") && frontendApp.includes('payload.linkProof'), 'VK OAuth linking completes only through authenticated proof finalization');
  assert(!frontendApp.includes('vk_oauth_token') && !frontendApp.includes("postMessage(payload, '*')"), 'frontend no longer consumes OAuth tokens from URL fragments or wildcard messages');
  assert(!frontendApp.includes('e.stack || e.message'), 'frontend must not render stack traces into status');
  assert(!frontendApp.includes('error?.message || String(error || \'bootstrap failed\')'), 'bootstrap errors are sanitized before display');
  assert(html.includes('data-i18n'), 'static text is i18n-ready');
  assert(/\/i18n\.js\?v=[^"\s]+/.test(html), 'frontend i18n has a nonempty cache-busting version');
  assert(/\/app\.js\?v=[^"\s]+/.test(html), 'frontend app has a nonempty cache-busting version');
  assert(/\/styles\.css\?v=[^"\s]+/.test(html), 'CSS has cache version');
  // The dynamic counter must not sit inside a [data-i18n] element, or the
  // i18n pass would destroy <strong id="todayLife"> and crash renderSummary.
  assert(!/<p[^>]*data-i18n="todayAdded"[^>]*>[^<]*<strong id="todayLife"/.test(html), 'todayLife counter is not inside a data-i18n container');
  assert(html.includes('<span data-i18n="todayAdded">'), 'todayAdded label is its own i18n span');
  const entryDefsBlock = frontendI18n.slice(frontendI18n.indexOf('const ENTRY_DEFS'), frontendI18n.indexOf('const STRINGS'));
  assert(!entryDefsBlock.includes('gratitude:'), 'gratitude is not a regular quick-action button');
  assert(css.includes('color-scheme: only light'), 'app opts out of forced dark-mode recoloring');
  assert(!css.includes('prefers-color-scheme:dark'), 'app does not switch to the previously rejected dark palette');
  assert(css.includes('.summary-card h1,.summary-card h2,.summary-card h3'), 'cards force readable heading color in dark host shells');
}

async function main() {
  testRateLimiterUnit();
  testVkTokenOwnerMismatchDetector();
  testStaticAccessibility();
  assert.equal(nextDueAt('20:00', 'Asia/Novosibirsk', new Date('2026-01-01T12:00:00.000Z')), '2026-01-01T13:00:00.000Z', 'timezone due today works');
  assert.equal(nextDueAt('20:00', 'Asia/Novosibirsk', new Date('2026-01-01T14:00:00.000Z')), '2026-01-02T13:00:00.000Z', 'timezone due tomorrow works');

  const app = createApp();
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  async function request(pathname, options = {}) {
    const res = await fetch(`${baseUrl}${pathname}`, { ...options, headers: { 'content-type': 'application/json', ...(options.headers || {}) } });
    const data = await res.json().catch(() => ({}));
    return { res, data };
  }
  const valid = makeInitData({ id: 123, first_name: 'Telegram', username: 'tg_user' }, 'test-bot-token');
  assert.equal(validateTelegramInitData(valid, 'test-bot-token').user.id, 123, 'valid Telegram initData passes');
  assert.throws(() => validateTelegramInitData(valid.replace(/.$/, 'x'), 'test-bot-token'), /invalid|hash/i, 'tampered initData fails');
  // Telegram Login Widget (site login): same secret scheme (SHA256 botToken), distinct from WebApp.
  const widget = makeLoginWidget({ id: 999, first_name: 'Site', username: 'site_user' }, 'test-bot-token');
  assert.equal(validateTelegramLogin(widget, 'test-bot-token').user.id, 999, 'valid Login Widget payload passes');
  assert.equal(validateTelegramLogin({ ...widget, refCode: 'ABC123', timezone: 'Europe/Moscow' }, 'test-bot-token').user.id, 999, 'app-local fields do not break Login Widget signature');
  assert.throws(() => validateTelegramLogin({ ...widget, hash: widget.hash.slice(0, -1) + (widget.hash.slice(-1) === 'a' ? 'b' : 'a') }, 'test-bot-token'), /invalid|hash/i, 'tampered Login Widget fails');
  assert.throws(() => validateTelegramLogin({ ...makeLoginWidget({ id: 777, first_name: 'Old', username: 'o' }, 'test-bot-token', 100), hash: '' }, 'test-bot-token'), /too old|hash/i, 'stale Login Widget rejected');
  const vkLaunch = makeVkLaunchParams(424242, 'test-vk-secure-key');
  assert.equal(validateVkLaunchParams(vkLaunch, 'test-vk-secure-key', { appId: '54723764' }).vkId, '424242', 'valid VK launch params pass');
  assert.equal(validateVkLaunchParams(`#/settings${vkLaunch}`, 'test-vk-secure-key', { appId: '54723764' }).vkId, '424242', 'VK launch params pass through hash-router URLs');
  assert.throws(() => validateVkLaunchParams(vkLaunch.replace('424242', '424243'), 'test-vk-secure-key', { appId: '54723764' }), /invalid|sign/i, 'tampered VK launch params fail');
  const vk401 = await request('/api/me', { headers: { 'x-kopilka-surface': 'vk' } });
  assert.equal(vk401.res.status, 401, 'missing VK token returns 401');
  assert(vk401.data.error.includes('VK-сессию'), 'VK surface gets VK-specific session copy');
  assert(!vk401.data.error.includes('Telegram'), 'VK surface never gets Telegram session copy');
  const web401 = await request('/api/me');
  assert.equal(web401.res.status, 401, 'missing web token returns 401');
  assert(!web401.data.error.includes('Telegram'), 'generic session copy is neutral, not Telegram-specific');
  const cfgResp = await request('/api/config');
  assert.equal(cfgResp.res.status, 200, 'public config endpoint available');
  assert(typeof cfgResp.data.botUsername === 'string', 'public config exposes botUsername');
  assert.equal(cfgResp.data.vkGroupId, '240966481', 'public config exposes VK community id');
  assert.equal(cfgResp.data.vkMessagesEnabled, true, 'public config reports VK messages enabled when token is configured');
  let oauthStart = await request('/api/auth/vk-oauth/intent', { method: 'POST', body: JSON.stringify({ action: 'auth', refCode: 'ABC123', timezone: 'Europe/Moscow' }) });
  assert.equal(oauthStart.res.status, 200, 'VK OAuth auth intent returns a first-party launch URL');
  assert.equal(oauthStart.res.headers.get('set-cookie'), null, 'iframe intent fetch does not pretend to establish the browser-binding cookie');
  const launchUrl = new URL(oauthStart.data.launchUrl);
  assert.equal(launchUrl.origin, 'http://localhost:3000', 'OAuth launch stays on the configured first-party app origin');
  assert.equal(launchUrl.pathname, '/api/auth/vk-oauth/start', 'OAuth launch enters through the first-party binding route');
  assert.match(oauthStart.data.channel, /^[A-Za-z0-9_-]{20,80}$/, 'OAuth intent returns an opaque handoff channel');
  const oauthWindow = await fetch(`${baseUrl}/api/auth/vk-oauth/window`, { redirect: 'manual' });
  assert.equal(oauthWindow.status, 200, 'user-opened first-party OAuth window is available');
  const bindingCookie = oauthWindow.headers.get('set-cookie');
  assert(bindingCookie && /HttpOnly/i.test(bindingCookie) && /SameSite=Lax/i.test(bindingCookie) && !/SameSite=None/i.test(bindingCookie), 'first-party OAuth window establishes an HttpOnly Lax binding without third-party cookie mode');
  const cookieHeader = bindingCookie.split(';', 1)[0];
  const oauthRedirect = await fetch(`${baseUrl}${launchUrl.pathname}${launchUrl.search}`, { headers: { cookie: cookieHeader }, redirect: 'manual' });
  assert.equal(oauthRedirect.status, 303, 'bound first-party OAuth start redirects to VK ID');
  const oauthUrl = new URL(oauthRedirect.headers.get('location'));
  assert.equal(oauthUrl.origin + oauthUrl.pathname, 'https://id.vk.ru/authorize', 'VK OAuth uses VK ID authorize endpoint');
  assert.equal(oauthUrl.searchParams.get('response_type'), 'code', 'VK OAuth uses code flow');
  assert.equal(oauthUrl.searchParams.get('client_id'), '54723764', 'VK OAuth uses configured app id');
  assert.equal(oauthUrl.searchParams.get('redirect_uri'), 'http://localhost:3000/api/auth/vk-oauth/callback', 'VK OAuth uses backend callback');
  assert.equal(oauthUrl.searchParams.get('code_challenge_method'), 'S256', 'VK OAuth uses PKCE S256');
  const opaqueState = oauthUrl.searchParams.get('state');
  assert(opaqueState && opaqueState.length <= 64 && !opaqueState.includes('ABC123'), 'VK OAuth state is short and opaque');
  assert(!oauthUrl.toString().includes('verifier') && !launchUrl.toString().includes('verifier'), 'VK OAuth URLs never expose the PKCE verifier');
  const originalOauthError = console.error;
  const oauthErrors = [];
  console.error = (...args) => oauthErrors.push(args.join(' '));
  let foreignCallback;
  try {
    foreignCallback = await fetch(`${baseUrl}/api/auth/vk-oauth/callback?${new URLSearchParams({ code: 'foreign', device_id: 'foreign', state: opaqueState })}`, { redirect: 'manual' });
  } finally {
    console.error = originalOauthError;
  }
  assert.equal(foreignCallback.status, 200, 'foreign browser binding receives a closed handoff document rather than an open redirect');
  assert.equal(oauthErrors.length, 0, 'inert callback GET never validates or logs browser credentials');
  assert(!/Max-Age=0/i.test(foreignCallback.headers.get('set-cookie') || ''), 'foreign callback cannot clear an in-progress first-party browser binding');
  assert(foreignCallback.headers.get('content-security-policy').includes("frame-ancestors 'none'"), 'OAuth callback document blocks framing');
  assert(!(await foreignCallback.text()).includes('https://evil.example'), 'OAuth callback never reflects a foreign return URL');
  const directIntent = await request('/api/auth/vk-oauth/intent', { method: 'POST', body: JSON.stringify({ action: 'auth' }) });
  const directLaunch = new URL(directIntent.data.launchUrl);
  const directStart = await fetch(`${baseUrl}${directLaunch.pathname}${directLaunch.search}`, { redirect: 'manual' });
  assert.equal(directStart.status, 303, 'popup-blocked first-party link can establish binding and continue OAuth itself');
  assert(/SameSite=Lax/i.test(directStart.headers.get('set-cookie') || '') && !/SameSite=None/i.test(directStart.headers.get('set-cookie') || ''), 'direct first-party start retains Lax cookie binding');
  const unauthorizedLinkIntent = await request('/api/auth/vk-oauth/intent', { method: 'POST', body: JSON.stringify({ action: 'link', userId: 1 }) });
  assert.equal(unauthorizedLinkIntent.res.status, 401, 'client userId cannot authorize a VK link intent without a valid app session');
  let response = await request('/api/auth/dev', { method: 'POST', body: JSON.stringify({ firstName: 'QA Demo' }) });
  assert.equal(response.res.status, 200, 'dev auth enabled');
  const token = response.data.token;
  const userId = response.data.user.id;
  const auth = { authorization: `Bearer ${token}` };
  let supportResp = await request('/api/support/actions?source=vk', { headers: auth });
  assert.equal(supportResp.res.status, 200, 'support actions endpoint works');
  assert.equal(supportResp.data.badge.title, 'Светлячок поддержки', 'support badge is separate from LIFE');
  assert.equal(supportResp.data.badge.points, 0, 'support badge starts at zero');
  assert(supportResp.data.summary.availableCount >= 2, 'initial support actions are seeded');
  assert(supportResp.data.summary.newCount >= 1, 'new support actions are visible on the tab');
  assert(supportResp.data.actions[0].createdAt >= supportResp.data.actions[supportResp.data.actions.length - 1].createdAt, 'support actions are sorted newest first');
  const vkSupport = supportResp.data.actions.find((action) => action.slug === 'vk-community');
  assert(vkSupport && vkSupport.status === 'available', 'VK community support card is available');
  assert(vkSupport.description.includes('Ваша подписка и реакции помогут проекту стать заметнее'), 'VK community support copy explains what helps');
  assert.equal(vkSupport.rewardLabel, '+1 Светлячок', 'support action reward is not LIFE');
  const openedSupport = await request(`/api/support/actions/${vkSupport.id}/open`, { method: 'POST', headers: auth });
  assert.equal(openedSupport.res.status, 200, 'support action can be opened and credited');
  assert.equal(openedSupport.data.action.status, 'opened', 'opened support action status saved');
  assert.equal(openedSupport.data.badge.points, 1, 'support badge increments once');
  assert(openedSupport.data.openUrl.includes('vk.com/life_harbor_game'), 'support open returns the target URL');
  const openedAgain = await request(`/api/support/actions/${vkSupport.id}/open`, { method: 'POST', headers: auth });
  assert.equal(openedAgain.res.status, 200, 'support action repeated open is idempotent');
  assert.equal(openedAgain.data.badge.points, 1, 'support badge does not double count repeated opens');
  supportResp = await request('/api/support/actions?source=vk', { headers: auth });
  const vkSlugs = supportResp.data.actions.map((action) => action.slug);
  assert(vkSlugs.includes('vk-community'), 'VK surface shows VK community card');
  assert(vkSlugs.includes('vk-author-page'), 'VK surface shows author page card');
  assert(vkSlugs.includes('vk-ai-agents-blog'), 'VK surface shows AI agents blog card');
  assert(vkSlugs.includes('share-kopilka'), 'VK surface shows common share card');
  assert(!vkSlugs.includes('telegram-channel'), 'VK surface hides Telegram-only card');
  const authorCard = supportResp.data.actions.find((action) => action.slug === 'vk-author-page');
  const aiBlogCard = supportResp.data.actions.find((action) => action.slug === 'vk-ai-agents-blog');
  assert.equal(authorCard.url, 'https://vk.com/denis_skripnik', 'VK author card points to Denis personal page');
  assert.equal(aiBlogCard.url, 'https://vk.com/blind_dev', 'VK AI agents blog points to Blind Dev');
  assert(authorCard.description.includes('Подписка помогает автору'), 'author card copy explains how the user helps');
  assert(aiBlogCard.description.includes('находить своих людей'), 'AI agents blog card copy explains benefit');
  supportResp = await request('/api/support/actions?source=telegram', { headers: auth });
  const tgSlugs = supportResp.data.actions.map((action) => action.slug);
  assert(tgSlugs.includes('telegram-channel'), 'Telegram surface shows Telegram card');
  assert(tgSlugs.includes('share-kopilka'), 'Telegram surface shows common share card');
  assert(!tgSlugs.includes('vk-community'), 'Telegram surface hides VK community card');
  assert(!tgSlugs.includes('vk-author-page'), 'Telegram surface hides author VK card');
  assert(!tgSlugs.includes('vk-ai-agents-blog'), 'Telegram surface hides VK AI agents blog card');
  assert.equal(supportResp.data.actions.find((action) => action.slug === 'telegram-channel').url, 'https://t.me/blind_dev', 'Telegram card points to Blind Dev channel');
  assert(supportResp.data.actions.find((action) => action.slug === 'telegram-channel').description.includes('не потерять обновления'), 'Telegram card copy explains user benefit');
  supportResp = await request('/api/support/actions?source=vk', { headers: auth });
  assert.equal(supportResp.data.actions.find((action) => action.id === vkSupport.id).status, 'opened', 'opened card stays marked');
  const enUser = await request('/api/auth/dev', { method: 'POST', body: JSON.stringify({ firstName: 'Support EN', locale: 'en' }) });
  const enSupportAuth = { authorization: `Bearer ${enUser.data.token}` };
  const enSupport = await request('/api/support/actions?source=vk', { headers: enSupportAuth });
  const enCommunity = enSupport.data.actions.find((action) => action.slug === 'vk-community');
  assert.equal(enSupport.data.badge.title, 'Support firefly', 'support badge title is localized to English');
  assert.equal(enCommunity.title, 'Open the VK community', 'VK support card title is localized to English');
  assert(enCommunity.description.includes('Life Harbor news'), 'VK support card description is localized to English');
  assert.equal(enCommunity.buttonLabel, 'Open and count', 'support card CTA is localized to English');
  assert.equal(enCommunity.rewardLabel, '+1 Support firefly', 'support reward label is localized to English');
  // Site login end-to-end: same telegram_id as Mini App -> same account (unified).
  // 1) Mini App login creates/returns the Telegram user (id 123).
  let miniResp = await request('/api/auth/telegram', { method: 'POST', body: JSON.stringify({ initData: valid }) });
  assert.equal(miniResp.res.status, 200, 'mini app telegram auth accepted');
  const miniUserId = miniResp.data.user.id;
  // 2) Site Login Widget with the SAME telegram id resolves to the SAME account.
  let loginResp = await request('/api/auth/telegram-login', { method: 'POST', body: JSON.stringify(makeLoginWidget({ id: 123, first_name: 'Telegram', username: 'tg_user' }, 'test-bot-token')) });
  assert.equal(loginResp.res.status, 200, 'site telegram-login accepted');
  assert.equal(loginResp.data.user.id, miniUserId, 'site login reuses the same account as Mini App (unified by telegram_id)');
  const siteToken = loginResp.data.token;
  const siteAuth = { authorization: `Bearer ${siteToken}` };
  oauthStart = await request('/api/auth/vk-oauth/intent', { method: 'POST', headers: siteAuth, body: JSON.stringify({ action: 'link', timezone: 'UTC', userId: 999999 }) });
  assert.equal(oauthStart.res.status, 200, 'VK OAuth link intent requires and accepts current session');
  const storedIntentContext = JSON.parse(getDb().prepare('SELECT context_json FROM vk_oauth_intents ORDER BY created_at DESC LIMIT 1').get().context_json);
  assert.equal(storedIntentContext.action, 'link', 'VK OAuth link context is retained server-side');
  assert.equal(storedIntentContext.userId, miniUserId, 'VK OAuth link target comes from the verified app session, never client userId');

  const finalizeTarget = await request('/api/auth/dev', { method: 'POST', body: JSON.stringify({ firstName: 'OAuth finalize target' }) });
  const foreignTarget = await request('/api/auth/dev', { method: 'POST', body: JSON.stringify({ firstName: 'OAuth foreign target' }) });
  const finalizeTargetId = finalizeTarget.data.user.id;
  const finalizeAuth = { authorization: `Bearer ${finalizeTarget.data.token}` };
  const foreignAuth = { authorization: `Bearer ${foreignTarget.data.token}` };
  const finalizeProof = createOAuthLinkProof({ targetUserId: finalizeTargetId, vkId: '991122', channel: 'link-finalize-channel-123456', sessionHash: crypto.createHash('sha256').update(finalizeTarget.data.token).digest('hex') });
  const noSessionFinalize = await request('/api/auth/vk-oauth/finalize-link', { method: 'POST', body: JSON.stringify({ proof: finalizeProof }) });
  assert.equal(noSessionFinalize.res.status, 401, 'OAuth link finalize requires the original app session');
  const foreignFinalize = await request('/api/auth/vk-oauth/finalize-link', { method: 'POST', headers: foreignAuth, body: JSON.stringify({ proof: finalizeProof }) });
  assert.equal(foreignFinalize.res.status, 403, 'foreign app session cannot finalize a transferred OAuth link proof');
  assert.equal(getDb().prepare('SELECT vk_id FROM users WHERE id = ?').get(finalizeTargetId).vk_id, null, 'foreign finalize attempt cannot mutate the immutable target account');
  const legitimateFinalize = await request('/api/auth/vk-oauth/finalize-link', { method: 'POST', headers: finalizeAuth, body: JSON.stringify({ proof: finalizeProof }) });
  assert.equal(legitimateFinalize.res.status, 200, 'original target session can finalize the verified VK result');
  assert.equal(getDb().prepare('SELECT vk_id FROM users WHERE id = ?').get(finalizeTargetId).vk_id, '991122', 'legitimate finalize links the verified VK identity to the target account');
  const replayFinalize = await request('/api/auth/vk-oauth/finalize-link', { method: 'POST', headers: finalizeAuth, body: JSON.stringify({ proof: finalizeProof }) });
  assert.equal(replayFinalize.res.status, 400, 'consumed OAuth link proof cannot be replayed');

  const expiredSessionTarget = await request('/api/auth/dev', { method: 'POST', body: JSON.stringify({ firstName: 'Expired OAuth target' }) });
  const expiredSessionProof = createOAuthLinkProof({ targetUserId: expiredSessionTarget.data.user.id, vkId: '991123', channel: 'expired-session-channel-123', sessionHash: crypto.createHash('sha256').update(expiredSessionTarget.data.token).digest('hex') });
  const expiredSessionAuth = { authorization: `Bearer ${createToken(expiredSessionTarget.data.user.id, Date.now() - (require('../src/config').sessionMaxAgeSeconds + 1) * 1000)}` };
  const expiredSessionFinalize = await request('/api/auth/vk-oauth/finalize-link', { method: 'POST', headers: expiredSessionAuth, body: JSON.stringify({ proof: expiredSessionProof }) });
  assert.equal(expiredSessionFinalize.res.status, 401, 'expired target app session cannot finalize OAuth linking');
  assert.equal(getDb().prepare('SELECT consumed_at FROM vk_oauth_link_proofs ORDER BY created_at DESC LIMIT 1').get().consumed_at, null, 'expired target session does not consume or mutate its link proof');

  const mergeSource = await request('/api/auth/vk', { method: 'POST', body: JSON.stringify({ launchParams: makeVkLaunchParams(991124, 'test-vk-secure-key') }) });
  getDb().prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date) VALUES (?, 'joy', 'Радость', 'merge consent fixture', 1, '2026-09-05')").run(mergeSource.data.user.id);
  const oauthMergeTarget = await request('/api/auth/dev', { method: 'POST', body: JSON.stringify({ firstName: 'OAuth merge target' }) });
  const mergeProof = createOAuthLinkProof({ targetUserId: oauthMergeTarget.data.user.id, vkId: '991124', channel: 'merge-finalize-channel-12345', sessionHash: crypto.createHash('sha256').update(oauthMergeTarget.data.token).digest('hex') });
  assert.equal(getDb().prepare('SELECT vk_id FROM users WHERE id = ?').get(oauthMergeTarget.data.user.id).vk_id, null, 'OAuth callback proof creation does not mutate a merge target');
  const mergeFinalize = await request('/api/auth/vk-oauth/finalize-link', { method: 'POST', headers: { authorization: `Bearer ${oauthMergeTarget.data.token}` }, body: JSON.stringify({ proof: mergeProof }) });
  assert.equal(mergeFinalize.res.status, 409, 'authenticated target finalize preserves explicit existing-account merge consent');
  assert.equal(mergeFinalize.data.mergeRequired, true, 'merge offer is returned only by authenticated finalize');
  assert(mergeFinalize.data.mergeToken, 'authenticated finalize emits the merge token for explicit consent');
  let meResp = await request('/api/me', { headers: siteAuth });
  assert.equal(meResp.data.user.id, miniUserId, 'site session token is valid');
  assert.equal(meResp.data.recoveryNotice.type, 'recovery_bonus', 'empty Telegram user receives recovery bonus on app load');

  const recoveryResp = await request('/api/auth/telegram', { method: 'POST', body: JSON.stringify({ initData: makeInitData({ id: 126, first_name: 'Recovery', username: 'recovery_user' }, 'test-bot-token') }) });
  assert.equal(recoveryResp.res.status, 200, 'recovery test user can sign in');
  const recoveryAuth = { authorization: `Bearer ${recoveryResp.data.token}` };
  const recoveryMe = await request('/api/me', { headers: recoveryAuth });
  assert.equal(recoveryMe.res.status, 200, 'recovery me endpoint works');
  assert.equal(recoveryMe.data.recoveryNotice.type, 'recovery_bonus', 'empty user receives recovery notice');
  const recoverySummary = await request('/api/summary/today', { headers: recoveryAuth });
  assert.equal(recoverySummary.data.totalLife, 20, 'recovery bonus grants exactly 20 LIFE total');
  assert.equal(getDb().prepare("SELECT COUNT(*) AS count FROM entries WHERE user_id = ? AND type = 'food_water'").get(recoveryResp.data.user.id).count, 4, 'recovery bonus adds 4 food/water marks');
  assert.equal(getDb().prepare("SELECT life_points AS points FROM entries WHERE user_id = ? AND type = 'recovery_bonus'").get(recoveryResp.data.user.id).points, 16, 'recovery bonus entry tops up the four marks to 20 LIFE');
  const recoveryMeAgain = await request('/api/me', { headers: recoveryAuth });
  assert.equal(recoveryMeAgain.data.recoveryNotice, null, 'recovery bonus is granted once');
  assert.equal(getDb().prepare('SELECT COALESCE(SUM(life_points), 0) AS total FROM entries WHERE user_id = ?').get(recoveryResp.data.user.id).total, 20, 'repeat /me does not double-count recovery');

  const vkOnlyResp = await request('/api/auth/vk', { method: 'POST', body: JSON.stringify({ launchParams: makeVkLaunchParams(9001, 'test-vk-secure-key'), timezone: 'Europe/Moscow' }) });
  assert.equal(vkOnlyResp.res.status, 200, 'VK Mini App auth accepted');
  assert.equal(vkOnlyResp.data.user.vkLinked, true, 'VK user is marked linked');
  assert.equal(vkOnlyResp.data.user.timezone, 'Europe/Moscow', 'VK auth saves detected timezone');
  const vkOnlyAuth = { authorization: `Bearer ${vkOnlyResp.data.token}` };
  const vkMessageOptIn = await request('/api/settings/vk-messages', { method: 'POST', headers: vkOnlyAuth, body: JSON.stringify({ allowed: true, enableReminders: true }) });
  assert.equal(vkMessageOptIn.res.status, 200, 'VK message opt-in saved');
  assert.equal(vkMessageOptIn.data.user.vkMessagesAllowed, true, 'VK message opt-in is exposed');
  assert.equal(vkMessageOptIn.data.user.remindersEnabled, true, 'VK opt-in enables reminders');
  const vkScheduled = getDb().prepare("SELECT id FROM reminders WHERE user_id = ? AND status = 'scheduled'").get(vkOnlyResp.data.user.id);
  assert(vkScheduled?.id, 'VK opt-in schedules an evening reminder');
  getDb().prepare("UPDATE reminders SET due_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(vkScheduled.id);
  assert.equal(await sendDueReminders(), 1, 'VK due reminder is sent through dry-run community messages');
  const vkLinkResp = await request('/api/settings/link-vk', { method: 'POST', headers: siteAuth, body: JSON.stringify({ launchParams: makeVkLaunchParams(9002, 'test-vk-secure-key') }) });
  assert.equal(vkLinkResp.res.status, 200, 'Telegram account can link verified VK id');
  assert.equal(vkLinkResp.data.user.vkLinked, true, 'linked Telegram account reports vkLinked');
  const linkedVkOptIn = await request('/api/settings/vk-messages', { method: 'POST', headers: siteAuth, body: JSON.stringify({ allowed: true, enableReminders: true }) });
  assert.equal(linkedVkOptIn.res.status, 200, 'linked Telegram+VK account can opt in to VK messages');
  const linkedReminder = getDb().prepare("SELECT id FROM reminders WHERE user_id = ? AND status = 'scheduled' ORDER BY id DESC LIMIT 1").get(miniUserId);
  assert(linkedReminder?.id, 'linked account has a scheduled reminder');
  getDb().prepare("INSERT INTO weekly_contracts (user_id, title, target_value, week_start, week_end, status) VALUES (?, 'last-day contract', 'check result', '1999-12-25', '2000-01-01', 'active')").run(miniUserId);
  getDb().prepare("UPDATE reminders SET due_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(linkedReminder.id);
  const originalLog = console.log;
  const deliveryLogs = [];
  console.log = (...args) => { deliveryLogs.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')); originalLog(...args); };
  try {
    assert.equal(await sendDueReminders(), 1, 'linked Telegram+VK due reminder is processed once');
  } finally {
    console.log = originalLog;
  }
  assert(deliveryLogs.some((line) => line.includes('[telegram:dry] sendMessage')), 'linked account reminder sends to Telegram');
  assert(deliveryLogs.some((line) => line.includes('[vk:dry] messages.send')), 'linked account reminder also sends to VK');
  assert(deliveryLogs.some((line) => line.includes('Недельный договор ждёт итога') && line.includes('выполнен он или нет')), 'last-day contract reminder is included in evening notifications');
  assert(deliveryLogs.some((line) => line.includes('keyboard') && line.includes('open_link') && line.includes('Открыть Копилку жизни') && line.includes('https://vk.com/app')), 'VK reminder includes an open-app keyboard button');
  assert(!deliveryLogs.some((line) => line.includes('keyboard') && line.includes('open_link') && line.includes('color')), 'VK open-link keyboard button does not use color, which VK rejects for open_link');
  getDb().prepare('UPDATE users SET vk_messages_allowed = 1, vk_messages_allowed_at = CURRENT_TIMESTAMP WHERE id = ?').run(miniUserId);
  getDb().prepare("INSERT INTO reminders (user_id, type, due_at, status) VALUES (?, 'evening', '2000-01-02T00:00:00.000Z', 'scheduled')").run(miniUserId);
  const vkMessagesPath = require.resolve('../src/vkMessages');
  const remindersPath = require.resolve('../src/services/remindersService');
  const originalVkSend = require.cache[vkMessagesPath].exports.sendVkReminder;
  require.cache[vkMessagesPath].exports.sendVkReminder = async () => { const error = new Error('VK API error: 901'); error.code = 901; throw error; };
  delete require.cache[remindersPath];
  const { sendDueReminders: sendDueRemindersWithVkFailure } = require('../src/services/remindersService');
  try {
    assert.equal(await sendDueRemindersWithVkFailure(), 1, 'Telegram delivery still completes when VK permission is stale');
  } finally {
    require.cache[vkMessagesPath].exports.sendVkReminder = originalVkSend;
    delete require.cache[remindersPath];
    require('../src/services/remindersService');
  }
  assert.equal(getDb().prepare('SELECT vk_messages_allowed FROM users WHERE id = ?').get(miniUserId).vk_messages_allowed, 0, 'VK 901 disables stale VK message permission flag');
  const mergeTarget = await request('/api/auth/telegram', { method: 'POST', body: JSON.stringify({ initData: makeInitData({ id: 124, first_name: 'Merge Target', username: 'merge_target' }, 'test-bot-token') }) });
  const mergeTargetAuth = { authorization: `Bearer ${mergeTarget.data.token}` };
  const disposableVk = await request('/api/auth/vk', { method: 'POST', body: JSON.stringify({ launchParams: makeVkLaunchParams(9003, 'test-vk-secure-key'), timezone: 'Europe/Moscow' }) });
  assert.equal(disposableVk.res.status, 200, 'disposable VK-only user can be created by VK login');
  const mergeLinkResp = await request('/api/settings/link-vk', { method: 'POST', headers: mergeTargetAuth, body: JSON.stringify({ launchParams: makeVkLaunchParams(9003, 'test-vk-secure-key') }) });
  assert.equal(mergeLinkResp.res.status, 200, 'Telegram account can claim an empty VK-only account');
  assert.equal(mergeLinkResp.data.user.vkLinked, true, 'merged Telegram account reports vkLinked');

  const primaryMerge = await request('/api/auth/telegram', { method: 'POST', body: JSON.stringify({ initData: makeInitData({ id: 125, first_name: 'Primary Merge', username: 'primary_merge' }, 'test-bot-token') }) });
  const primaryAuth = { authorization: `Bearer ${primaryMerge.data.token}` };
  const sourceVk = await request('/api/auth/vk', { method: 'POST', body: JSON.stringify({ launchParams: makeVkLaunchParams(9010, 'test-vk-secure-key'), timezone: 'Europe/Moscow' }) });
  assert.equal(sourceVk.res.status, 200, 'source VK account created for data merge');
  const primaryId = primaryMerge.data.user.id;
  const sourceId = sourceVk.data.user.id;
  const dbForMerge = getDb();
  dbForMerge.prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date) VALUES (?, 'joy', 'Радость', 'primary joy', 1, '2026-08-10')").run(primaryId);
  dbForMerge.prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date) VALUES (?, 'sleep', 'Сон', 'primary sleep', 3, '2026-08-11')").run(primaryId);
  dbForMerge.prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date) VALUES (?, 'joy', 'Радость', 'source joy', 1, '2026-08-10')").run(sourceId);
  dbForMerge.prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date) VALUES (?, 'movement', 'Движение', 'source move', 2, '2026-08-10')").run(sourceId);
  dbForMerge.prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date) VALUES (?, 'referral', 'Активный приглашённый человек', '', 1, '2026-08-10')").run(sourceId);
  dbForMerge.prepare("INSERT INTO weekly_contracts (user_id, title, target_value, week_start, week_end, status) VALUES (?, 'old contract', '3 days', '2026-08-03', '2026-08-09', 'completed')").run(sourceId);
  dbForMerge.prepare("INSERT INTO reminders (user_id, type, due_at, status) VALUES (?, 'evening', '2099-01-01T20:00:00.000Z', 'scheduled')").run(sourceId);
  const mergeOffer = await request('/api/settings/link-vk', { method: 'POST', headers: primaryAuth, body: JSON.stringify({ launchParams: makeVkLaunchParams(9010, 'test-vk-secure-key') }) });
  assert.equal(mergeOffer.res.status, 409, 'linking VK with data returns merge offer');
  assert.equal(mergeOffer.data.mergeRequired, true, 'merge offer is explicit');
  assert.equal(mergeOffer.data.preview.result.dedupedQuickEntries, 0, 'independent quick-actions are preserved');
  assert.equal(mergeOffer.data.preview.result.movedEntries, 3, 'all historical entries will move');
  const mergeConfirm = await request('/api/account/merge-vk/confirm', { method: 'POST', headers: primaryAuth, body: JSON.stringify({ mergeToken: mergeOffer.data.mergeToken }) });
  assert.equal(mergeConfirm.res.status, 200, 'merge can be confirmed');
  assert.equal(mergeConfirm.data.user.vkLinked, true, 'primary account is linked to VK after merge');
  const mergedSummary = await request('/api/summary/today', { headers: { authorization: `Bearer ${mergeConfirm.data.token}` } });
  const mergedTotal = dbForMerge.prepare('SELECT COALESCE(SUM(life_points), 0) AS total FROM entries WHERE user_id = ?').get(primaryId).total;
  assert.equal(mergedTotal, 8, 'merged total preserves each account historical LIFE');
  const mergedJoy = dbForMerge.prepare("SELECT note FROM entries WHERE user_id = ? AND entry_date = '2026-08-10' AND type = 'joy'").all(primaryId);
  assert.deepEqual(mergedJoy.map(row => row.note).sort(), ['primary joy', 'source joy'], 'independent notes are retained');
  assert.equal(dbForMerge.prepare('SELECT COUNT(*) AS count FROM users WHERE id = ?').get(sourceId).count, 0, 'source account is removed after merge');
  assert.equal(dbForMerge.prepare('SELECT COUNT(*) AS count FROM weekly_contracts WHERE user_id = ?').get(primaryId).count, 1, 'source contract moved');
  assert.equal(dbForMerge.prepare("SELECT COUNT(*) AS count FROM reminders WHERE user_id = ? AND status = 'scheduled'").get(primaryId).count, 1, 'future source reminder is retained');
  assert(mergedSummary.res.status === 200, 'merged account remains usable');

  loginResp = await request('/api/auth/telegram-login', { method: 'POST', body: JSON.stringify({ ...makeLoginWidget({ id: 123, first_name: 'Telegram', username: 'tg_user' }, 'test-bot-token'), hash: 'deadbeef' }) });
  assert.equal(loginResp.res.status, 401, 'forged site login rejected');
  response = await request('/api/entries', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'sleep', note: 'smoke' }) });
  assert.equal(response.res.status, 201, 'entry created');
  assert.equal(response.data.summary.todayLife, 3, 'today balance updated');
  assert(response.data.summary.todayEntryTypes.includes('sleep'), 'summary exposes used quick-action types');
  response = await request('/api/entries', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'sleep', note: 'duplicate' }) });
  assert.equal(response.res.status, 400, 'same quick-action type cannot be added twice per local day');
  response = await request('/api/summary/today', { headers: auth });
  assert.equal(response.data.todayLife, 3, 'duplicate quick-action does not increase today balance');
  response = await request('/api/entries', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'honest_step', note: 'честный миллиметр' }) });
  assert.equal(response.res.status, 201, 'honest step entry created');
  assert.equal(response.data.summary.todayLife, 5, 'honest step adds visible progress');
  response = await request('/api/entries', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'social_contact', note: 'созвон с давним другом' }) });
  assert.equal(response.res.status, 201, 'social contact entry created');
  assert.equal(response.data.summary.todayLife, 7, 'social contact adds life');
  response = await request('/api/entries', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'family_time', note: 'вечер с родными' }) });
  assert.equal(response.res.status, 201, 'family time entry created');
  assert.equal(response.data.summary.todayLife, 9, 'family time adds life');
  assert(!response.data.awardedArtifacts.some((artifact) => artifact.id === 'nightingale_close_voices'), 'one social contact plus one family time does not unlock nightingale too early');
  const recentSocialDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  getDb().prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date) VALUES (?, 'social_contact', 'Встреча или звонок', '', 2, ?)").run(userId, recentSocialDate);
  response = await request('/api/entries', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'movement', note: 'короткая прогулка' }) });
  assert(response.data.awardedArtifacts.some((artifact) => artifact.id === 'nightingale_close_voices'), 'several close-people traces in the week unlock nightingale artifact');
  assert(response.data.awardedArtifacts.some((artifact) => artifact.id === 'cat_life_warmer'), '12 LIFE unlocks cat artifact when the threshold is crossed');
  response = await request('/api/entries', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'family_time', note: 'duplicate family' }) });
  assert.equal(response.res.status, 400, 'family time is still limited to once per local day');
  let artifactsResp = await request('/api/artifacts', { headers: auth });
  assert.equal(artifactsResp.res.status, 200, 'artifacts endpoint works');
  assert.equal(artifactsResp.data.artifacts.length, 11, 'artifact catalog returned');
  assert(artifactsResp.data.artifacts.some((artifact) => artifact.id === 'nightingale_close_voices' && artifact.unlocked), 'unlocked artifact appears in collection');
  assert(artifactsResp.data.artifacts.some((artifact) => artifact.id.startsWith('mystery_') && !artifact.unlocked), 'locked artifacts are returned as mystery slots');
  assert(!artifactsResp.data.artifacts.some((artifact) => !artifact.unlocked && /Пёс|Ленивец|Ёжик|Бобр|Пчела|Медведь|Дракон|Благодарчик|Черепаха/.test(artifact.title)), 'locked artifact titles are not revealed');
  assert(!artifactsResp.data.artifacts.some((artifact) => !artifact.unlocked && artifact.image), 'locked artifact images are not revealed');
  for (const artifact of artifactsResp.data.artifacts.filter((item) => item.unlocked && item.image)) {
    const imageResp = await fetch(`${baseUrl}${artifact.image}`);
    assert.equal(imageResp.status, 200, `${artifact.id} image is served over HTTP`);
    assert.equal(imageResp.headers.get('content-type'), 'image/webp', `${artifact.id} image is served as WebP`);
  }
  const dbForArtifacts = getDb();
  dbForArtifacts.prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date) VALUES (?, 'important_task', 'Важное дело', '', 3, '2026-08-01')").run(userId);
  response = await request('/api/entries', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'food_water' }) });
  assert(artifactsResp.data.artifacts.some((artifact) => artifact.id === 'cat_life_warmer' && artifact.unlocked), 'cat artifact stays unlocked in collection');
  dbForArtifacts.prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date) VALUES (?, 'rest', 'Отдых', '', 1, '2026-08-02')").run(userId);
  dbForArtifacts.prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date) VALUES (?, 'rest', 'Отдых', '', 1, '2026-08-03')").run(userId);
  response = await request('/api/entries', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'rest' }) });
  assert(response.data.awardedArtifacts.some((artifact) => artifact.id === 'sloth_rest_blessing'), 'third rest unlocks sloth artifact');
  dbForArtifacts.prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date) VALUES (?, 'joy', 'Радость', '', 1, '2026-08-05')").run(userId);
  dbForArtifacts.prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date) VALUES (?, 'joy', 'Радость', '', 1, '2026-08-06')").run(userId);
  dbForArtifacts.prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date) VALUES (?, 'joy', 'Радость', '', 1, '2026-08-07')").run(userId);
  response = await request('/api/entries', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'joy' }) });
  assert(response.data.awardedArtifacts.some((artifact) => artifact.id === 'hedgehog_small_joy'), 'four joy days unlock hedgehog artifact');
  dbForArtifacts.prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date) VALUES (?, 'kind_trace', 'Доброе дело', '', 1, '2026-08-08')").run(userId);
  dbForArtifacts.prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date) VALUES (?, 'kind_trace', 'Доброе дело', '', 1, '2026-08-09')").run(userId);
  response = await request('/api/entries', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'kind_trace' }) });
  assert(response.data.awardedArtifacts.some((artifact) => artifact.id === 'bee_good_deed_honey'), 'third kind deed unlocks bee artifact');
  dbForArtifacts.prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date, created_at) VALUES (?, 'hard_day', 'Сложный день', '', 1, '2026-08-04', '2026-08-04 10:00:00')").run(userId);
  response = await request('/api/entries', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'gratitude' }) });
  assert(!response.data.awardedArtifacts.some((artifact) => artifact.id === 'bear_warm_shelter'), 'one hard day does not unlock bear artifact');
  assert(!response.data.awardedArtifacts.some((artifact) => artifact.id === 'gratitude_helper'), 'first gratitude does not unlock gratitude helper');
  const gratitudeUser = await request('/api/auth/dev', { method: 'POST', body: JSON.stringify({ firstName: 'Gratitude Helper QA' }) });
  const gratitudeAuth = { authorization: `Bearer ${gratitudeUser.data.token}` };
  const gratitudeUserId = gratitudeUser.data.user.id;
  for (let day = 10; day <= 16; day += 1) {
    dbForArtifacts.prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date) VALUES (?, 'gratitude', 'Благодарность', 'ручная благодарность', 1, ?)").run(gratitudeUserId, `2026-08-${String(day).padStart(2, '0')}`);
  }
  response = await request('/api/entries', { method: 'POST', headers: gratitudeAuth, body: JSON.stringify({ type: 'gratitude', note: 'восьмая благодарность' }) });
  assert(response.data.awardedArtifacts.some((artifact) => artifact.id === 'gratitude_helper'), 'eighth gratitude entry unlocks gratitude helper');
  const gratitudeHelper = response.data.awardedArtifacts.find((artifact) => artifact.id === 'gratitude_helper');
  assert(gratitudeHelper.unlockedText.includes('Благодарчик тихо появился рядом и принёс вам тепло'), 'gratitude helper uses the approved encounter text');
  assert(gratitudeHelper.unlockedText.includes('Будьте счастливы'), 'gratitude helper says the approved wish');

  const savoringUser = await request('/api/auth/dev', { method: 'POST', body: JSON.stringify({ firstName: 'Savoring Beaver QA' }) });
  const savoringAuth = { authorization: `Bearer ${savoringUser.data.token}` };
  const savoringUserId = savoringUser.data.user.id;
  for (let day = 1; day <= 4; day += 1) {
    dbForArtifacts.prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date) VALUES (?, 'savoring', 'Наслаждение', 'прошлое наслаждение', 1, ?)").run(savoringUserId, `2026-08-${String(day).padStart(2, '0')}`);
  }
  let savoringArtifactsResp = await request('/api/artifacts', { headers: savoringAuth });
  assert(!savoringArtifactsResp.data.artifacts.some((artifact) => artifact.id === 'savoring_beaver' && artifact.unlocked), 'four savoring entries do not unlock beaver');
  response = await request('/api/entries', { method: 'POST', headers: savoringAuth, body: JSON.stringify({ type: 'savoring' }) });
  assert(response.data.awardedArtifacts.some((artifact) => artifact.id === 'savoring_beaver'), 'fifth savoring entry unlocks beaver');
  const savoringBeaver = response.data.awardedArtifacts.find((artifact) => artifact.id === 'savoring_beaver');
  assert.equal(savoringBeaver.title, 'Бобр Наслаждения', 'savoring beaver uses approved title');
  assert(savoringBeaver.unlockedText.includes('пять тёплых капель'), 'savoring beaver encounter mentions five savoring marks');
  dbForArtifacts.prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date, created_at) VALUES (?, 'hard_day', 'Сложный день', '', 1, '2026-08-05', '2026-08-05 10:00:00')").run(userId);
  dbForArtifacts.prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date, created_at) VALUES (?, 'hard_day', 'Сложный день', '', 1, '2026-08-06', '2026-08-06 10:00:00')").run(userId);
  response = await request('/api/entries', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'dreamed' }) });
  assert(response.data.awardedArtifacts.some((artifact) => artifact.id === 'bear_warm_shelter'), 'third hard day plus a later entry unlocks bear artifact');
  response = await request('/api/summary/today', { headers: auth });
  assert(response.data.totalLife >= 14, 'SQLite persistence visible after artifact scenario');

  const newActionUser = await request('/api/auth/dev', { method: 'POST', body: JSON.stringify({ firstName: 'New Actions QA' }) });
  const newActionAuth = { authorization: `Bearer ${newActionUser.data.token}` };
  let newActionResp = await request('/api/entries', { method: 'POST', headers: newActionAuth, body: JSON.stringify({ type: 'dreamed' }) });
  assert.equal(newActionResp.res.status, 201, 'dreamed quick action can be created');
  assert.equal(newActionResp.data.entry.title, 'Помечтал', 'dreamed quick action title is localized');
  assert.equal(newActionResp.data.entry.life_points, 1, 'dreamed quick action grants 1 LIFE');
  newActionResp = await request('/api/entries', { method: 'POST', headers: newActionAuth, body: JSON.stringify({ type: 'gifted_joy' }) });
  assert.equal(newActionResp.res.status, 201, 'gifted joy quick action can be created');
  assert.equal(newActionResp.data.entry.life_points, 2, 'gifted joy grants 2 LIFE');
  newActionResp = await request('/api/entries', { method: 'POST', headers: newActionAuth, body: JSON.stringify({ type: 'savoring' }) });
  assert.equal(newActionResp.res.status, 201, 'savoring quick action can be created');
  assert.equal(newActionResp.data.entry.title, 'Наслаждение', 'savoring quick action title is localized');
  assert.equal(newActionResp.data.entry.life_points, 1, 'savoring grants 1 LIFE');

  response = await request('/api/product?goal=sleep', { headers: auth });
  assert(response.data.dailyHint?.title, 'daily hint returned');
  assert(response.data.dailyHint.title !== 'Достаточно на сегодня', 'enough-for-today is not used as an action-like hint title');
  assert(response.data.contractTemplates.some((template) => template.id === 'kind-trace-3-of-7' && template.title === 'Доброе дело 3 из 7'), 'kind trace contract template returned with clear name');
  assert(response.data.contractTemplates.some((template) => template.id === 'honest-step-4-of-7' && template.title === 'Честный шаг 4 из 7'), 'honest step contract template returned with clear name');
  assert(response.data.contractTemplates.length >= 5, 'contract templates returned');
  assert(response.data.weeklyReview.summaryText.includes('ЖИЗНЬ'), 'weekly review returned');
  assert.equal(response.data.practices.goal, 'sleep', 'goal practices selected');
  response = await request('/api/product/practices?goal=dream', { headers: auth });
  assert(response.data.practices.some((text) => text.includes('мечт')), 'dream practices returned');
  response = await request('/api/product/practices?goal=kindness', { headers: auth });
  assert(response.data.practices.some((text) => text.includes('тёплое') || text.includes('добро')), 'kindness practices returned');
  response = await request('/api/product/practices?goal=honesty', { headers: auth });
  assert(response.data.practices.some((text) => text.includes('сигнал') && text.includes('шум')), 'honesty/compass practices returned');
  // i18n: create an EN demo user and verify localized product content + entry title.
  let enResp = await request('/api/auth/dev', { method: 'POST', body: JSON.stringify({ firstName: 'EN Demo', locale: 'en' }) });
  assert.equal(enResp.res.status, 200, 'dev auth en enabled');
  const enToken = enResp.data.token;
  const enAuth = { authorization: `Bearer ${enToken}` };
  assert.equal(enResp.data.user.locale, 'en', 'en locale persisted');
  enResp = await request('/api/entries', { method: 'POST', headers: enAuth, body: JSON.stringify({ type: 'kind_trace' }) });
  assert.equal(enResp.res.status, 201, 'en entry created');
  assert.equal(enResp.data.summary.todayEntries[0].title, 'Kind deed', 'en entry title localized');
  enResp = await request('/api/product?goal=sleep', { headers: enAuth });
  assert.equal(enResp.data.contractTemplates.find((t) => t.id === 'kind-trace-3-of-7').title, 'Kind deed 3 of 7', 'en contract template localized');
  assert(enResp.data.dailyHint?.title, 'en daily hint returned');
  assert(!/[А-Яа-яЁё]/.test(enResp.data.weeklyReview.summaryText), 'en weekly review has no Russian');
  enResp = await request('/api/product/practices?goal=kindness', { headers: enAuth });
  assert(enResp.data.practices.some((text) => /warm|kind|thank/i.test(text)), 'en kindness practices returned');
  response = await request('/api/contracts', { method: 'POST', headers: auth, body: JSON.stringify({ title: 'Сон', targetValue: '5 дней из 7', stakeAmount: '500', stakeCurrency: 'RUB', rewardDescription: 'чай', fundDescription: 'фонд' }) });
  assert.equal(response.res.status, 201, 'contract created');
  const contractId = response.data.contract.id;
  assert.equal(typeof response.data.contract.isLastDay, 'boolean', 'contract exposes isLastDay flag');
  assert.equal(typeof response.data.contract.isOver, 'boolean', 'contract exposes isOver flag');
  const beforeContractCloseSummary = await request('/api/summary/today', { headers: auth });
  const beforeContractCloseLife = beforeContractCloseSummary.data.totalLife;
  response = await request(`/api/contracts/${contractId}/close`, { method: 'POST', headers: auth, body: JSON.stringify({ status: 'completed' }) });
  assert.equal(response.res.status, 200, 'contract closed');
  assert(response.data.summary.totalLife > beforeContractCloseLife, 'contract points added after artifact smoke entries');

  const contractArtifactUser = await request('/api/auth/dev', { method: 'POST', body: JSON.stringify({ firstName: 'Contract Keeper QA' }) });
  const contractArtifactAuth = { authorization: `Bearer ${contractArtifactUser.data.token}` };
  const contractArtifactUserId = contractArtifactUser.data.user.id;
  const contractDb = getDb();
  for (let i = 1; i <= 3; i += 1) {
    contractDb.prepare("INSERT INTO weekly_contracts (user_id, title, target_value, week_start, week_end, status, closed_at) VALUES (?, ?, '4 недели', ?, ?, 'completed', CURRENT_TIMESTAMP)").run(contractArtifactUserId, `done contract ${i}`, `2026-07-0${i}`, `2026-07-0${i + 1}`);
  }
  let contractArtifactsResp = await request('/api/artifacts', { headers: contractArtifactAuth });
  assert(!contractArtifactsResp.data.artifacts.some((artifact) => artifact.id === 'contract_keeper' && artifact.unlocked), 'three completed contracts do not unlock contract keeper');
  const createdContract = await request('/api/contracts', { method: 'POST', headers: contractArtifactAuth, body: JSON.stringify({ title: 'Четвёртый договор', targetValue: 'держу неделю' }) });
  contractDb.prepare("UPDATE weekly_contracts SET week_end = '2000-01-01' WHERE id = ?").run(createdContract.data.contract.id);
  response = await request(`/api/contracts/${createdContract.data.contract.id}/close`, { method: 'POST', headers: contractArtifactAuth, body: JSON.stringify({ status: 'completed' }) });
  assert(response.data.awardedArtifacts.some((artifact) => artifact.id === 'contract_keeper'), 'fourth completed contract unlocks contract keeper');
  const contractKeeper = response.data.awardedArtifacts.find((artifact) => artifact.id === 'contract_keeper');
  assert.equal(contractKeeper.title, 'Черепаха Тихого Договора', 'contract keeper uses the turtle character');
  assert(contractKeeper.unlockedText.includes('панцире'), 'contract keeper encounter text mentions the turtle shell');

  const realDate = global.Date;
  const frozenSunday = new realDate('2026-08-30T09:00:00.000Z');
  global.Date = class extends realDate {
    constructor(...args) { return args.length ? new realDate(...args) : new realDate(frozenSunday); }
    static now() { return frozenSunday.getTime(); }
    static parse(value) { return realDate.parse(value); }
    static UTC(...args) { return realDate.UTC(...args); }
  };
  try {
    const sundayUser = await request('/api/auth/dev', { method: 'POST', body: JSON.stringify({ firstName: 'Sunday Contract QA', timezone: 'Europe/Moscow' }) });
    const sundayAuth = { authorization: `Bearer ${sundayUser.data.token}` };
    const sundayUserId = sundayUser.data.user.id;
    const sundayDb = getDb();
    const oldContract = sundayDb.prepare("INSERT INTO weekly_contracts (user_id, title, target_value, week_start, week_end, status) VALUES (?, 'Прошлый договор', 'закрыть неделю', '2026-08-24', '2026-08-30', 'active')").run(sundayUserId);
    response = await request(`/api/contracts/${oldContract.lastInsertRowid}/close`, { method: 'POST', headers: sundayAuth, body: JSON.stringify({ status: 'completed' }) });
    assert.equal(response.res.status, 200, 'sunday contract can be closed');
    response = await request('/api/contracts', { method: 'POST', headers: sundayAuth, body: JSON.stringify({ title: 'Новый договор', targetValue: 'на следующую неделю' }) });
    assert.equal(response.res.status, 201, 'new contract can be created after closing on Sunday');
    const sundayCurrent = await request('/api/contracts/current', { headers: sundayAuth });
    assert.equal(sundayCurrent.data.contract.week_start, '2026-08-31', 'Sunday replacement contract starts next week');
    assert.equal(sundayCurrent.data.contract.week_end, '2026-09-06', 'Sunday replacement contract ends next Sunday');
    assert.equal(sundayCurrent.data.contract.isLastDay, false, 'Sunday replacement contract is not immediately waiting for result');
  } finally {
    global.Date = realDate;
  }

  response = await request('/api/settings/reminders', { method: 'POST', headers: auth, body: JSON.stringify({ remindersEnabled: true, eveningReminderTime: '20:00', timezone: 'Asia/Novosibirsk' }) });
  assert.equal(response.res.status, 200, 'settings saved');
  const db = getDb();
  const scheduled = db.prepare("SELECT due_at FROM reminders WHERE user_id = ? AND status = 'scheduled'").get(userId);
  assert(scheduled?.due_at, 'timezone reminder scheduled');
  db.prepare("INSERT OR IGNORE INTO reminders (user_id, type, due_at, status) VALUES (?, 'evening', ?, 'scheduled')").run(userId, '2000-01-01T00:00:00.000Z');
  assert.equal(await sendDueReminders(), 1, 'due reminder sent once');
  assert.equal(await sendDueReminders(), 0, 'duplicate reminder not sent');
  // ---- Referral program ----
  // Referrer A (real Telegram user) creates an account and gets a ref code.
  const refA = await request('/api/auth/telegram', { method: 'POST', body: JSON.stringify({ initData: makeInitData({ id: 7001, first_name: 'Referrer A', username: 'ref_a' }, 'test-bot-token') }) });
  const refAToken = refA.data.token; const refAId = refA.data.user.id;
  // Timezone auto-detection: a provided zone is saved, and the default becomes UTC (not a hardcoded Novosibirsk).
  const tzUser = await request('/api/auth/telegram', { method: 'POST', body: JSON.stringify({ initData: makeInitData({ id: 7009, first_name: 'TZ', username: 'tz_user' }, 'test-bot-token'), timezone: 'Europe/London' }) });
  assert.equal(tzUser.data.user.timezone, 'Europe/London', 'detected timezone saved on signup');
  const tzDefault = await request('/api/auth/telegram', { method: 'POST', body: JSON.stringify({ initData: makeInitData({ id: 7010, first_name: 'TZ2', username: 'tz_user2' }, 'test-bot-token') }) });
  assert.equal(tzDefault.data.user.timezone, 'UTC', 'default timezone is UTC when not provided');
  const refAProfile = await request('/api/profile', { headers: { authorization: `Bearer ${refAToken}` } });
  const refCodeA = refAProfile.data.profile.refCode;
  assert(refCodeA && refCodeA.length >= 4, 'referrer gets a ref code');
  assert(refAProfile.data.profile.refLink.includes('ref='), 'profile exposes ref link');
  assert(refAProfile.data.profile.vkRefLink.includes('vk.com/app54723764#ref='), 'profile exposes VK Mini App ref link');
  assert(refAProfile.data.profile.vkProfileLink.includes('vk.com/app54723764#profile='), 'profile exposes VK Mini App profile link');
  assert.equal(refAProfile.data.profile.telegramProfileLink, `https://t.me/HarborLifeBot?startapp=profile-${refCodeA}`, 'profile exposes a Telegram profile deep link distinct from referral startapp');
  assert.equal(refAProfile.data.profile.telegramStoryCardUrl, `http://localhost:3000/api/story-card/${refCodeA}.png?platform=telegram&locale=ru&v=4`, 'profile exposes canonical Telegram story-card URL');
  assert.equal(refAProfile.data.profile.vkStoryCardUrl, `http://localhost:3000/api/story-card/${refCodeA}.png?platform=vk&locale=ru&v=4`, 'profile exposes canonical VK story-card URL');
  assert.equal(storyDestination(refCodeA, 'telegram'), refAProfile.data.profile.telegramProfileLink, 'Telegram QR destination is the distinct profile start parameter');
  assert.equal(storyDestination(refCodeA, 'vk'), refAProfile.data.profile.vkProfileLink, 'VK QR destination is the profile hash deep link');
  const publicShell = await fetch(`${baseUrl}/p/${refCodeA}`);
  assert.equal(publicShell.status, 200, 'public profile path serves SPA shell without auth');
  assert((await publicShell.text()).includes('/app.js'), 'public profile shell loads app script');
  // Referred B (real Telegram user) signs up with A's code, then makes a first entry -> A gets +1 LIFE.
  const refB = await request('/api/auth/telegram', { method: 'POST', body: JSON.stringify({ initData: makeInitData({ id: 7002, first_name: 'Referred B', username: 'ref_b' }, 'test-bot-token'), refCode: refCodeA }) });
  const refBToken = refB.data.token; const refBId = refB.data.user.id;
  const refBEntry = await request('/api/entries', { method: 'POST', headers: { authorization: `Bearer ${refBToken}` }, body: JSON.stringify({ type: 'sleep' }) });
  assert.equal(refBEntry.res.status, 201, 'referred user first entry ok');
  const refASummary = await request('/api/summary/today', { headers: { authorization: `Bearer ${refAToken}` } });
  assert(refASummary.data.totalLife >= 1, 'referrer credited +1 LIFE after first referred action');
  // Second entry by B must NOT grant again (bonus once).
  await request('/api/entries', { method: 'POST', headers: { authorization: `Bearer ${refBToken}` }, body: JSON.stringify({ type: 'movement' }) });
  const refAProfile2 = await request('/api/profile', { headers: { authorization: `Bearer ${refAToken}` } });
  assert.equal(refAProfile2.data.profile.activeReferred, 1, 'active referred count = 1');
  // Public profile exposes aggregates but NEVER personal notes.
  const publicResp = await request(`/api/public/${refCodeA}`);
  assert.equal(publicResp.res.status, 200, 'public profile reachable by code');
  assert(publicResp.data.profile.today && typeof publicResp.data.profile.today.todayLife === 'number', 'public profile has today stats');
  assert(publicResp.data.profile.week && typeof publicResp.data.profile.week.activeDays === 'number', 'public profile has week stats');
  const publicBody = JSON.stringify(publicResp.data);
  assert(!publicBody.includes('"note"'), 'public profile never leaks personal notes');
  db.prepare("INSERT INTO entries (user_id, type, title, note, life_points, entry_date) VALUES (?, 'joy', 'Private category title', 'PRIVATE_STORY_NOTE', 1, date('now'))").run(refAId);
  for (const platform of ['telegram', 'vk']) {
    const storyResponse = await fetch(`${baseUrl}/api/story-card/${refCodeA}.png?platform=${platform}`);
    assert.equal(storyResponse.status, 200, `${platform} story card is reachable`);
    assert.equal(storyResponse.headers.get('content-type'), 'image/png', `${platform} story card is PNG`);
    assert.match(storyResponse.headers.get('cache-control') || '', /public.*max-age/i, `${platform} story card has bounded public cache`);
    assert.equal(storyResponse.headers.get('x-content-type-options'), 'nosniff', `${platform} story card prevents MIME sniffing`);
    const storyBuffer = Buffer.from(await storyResponse.arrayBuffer());
    assert.equal(storyBuffer.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${platform} story card has PNG signature`);
    assert.equal(storyBuffer.readUInt32BE(16), 1080, `${platform} story card width is 1080`);
    assert.equal(storyBuffer.readUInt32BE(20), 1920, `${platform} story card height is 1920`);
    const sharp = require('sharp');
    const expectedQr = await require('qrcode').toBuffer(storyDestination(refCodeA, platform), {
      type: 'png', errorCorrectionLevel: 'H', margin: 2, width: 420,
      color: { dark: '#25362f', light: '#fffaf0' }
    });
    const actualQr = await sharp(storyBuffer).extract({ left: 330, top: platform === 'telegram' ? 995 : 1290, width: 420, height: 420 }).removeAlpha().raw().toBuffer();
    assert.deepEqual(actualQr, await sharp(expectedQr).removeAlpha().raw().toBuffer(), `${platform} complete QR stays in its safe area`);
    assert(!storyBuffer.includes(Buffer.from('PRIVATE_STORY_NOTE')), `${platform} story card does not contain private note bytes`);
    assert(!storyBuffer.includes(Buffer.from('Private category title')), `${platform} story card does not contain category/history text bytes`);
  }
  const invalidStoryPlatform = await fetch(`${baseUrl}/api/story-card/${refCodeA}.png?platform=other`);
  assert.equal(invalidStoryPlatform.status, 400, 'story card rejects invalid platform');
  const badStoryCode = await fetch(`${baseUrl}/api/story-card/ZZZZ9999.png?platform=vk`);
  assert.equal(badStoryCode.status, 404, 'story card returns 404 for unknown valid code');
  const malformedStoryCode = await fetch(`${baseUrl}/api/story-card/BAD%20CODE.png?platform=vk`);
  assert.equal(malformedStoryCode.status, 400, 'story card rejects malformed code');
  const badPublic = await request('/api/public/NO_SUCH_CODE_ZZZZ');
  assert.equal(badPublic.res.status, 404, 'unknown public profile code -> 404');
  db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(refAId, refBId);
  // Sanitization: XSS/script and URL/spam in notes are neutralized server-side.
  const xssEntry = await request('/api/entries', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'dream_step', note: '<script>alert(1)</script> https://spam.example/buy' }) });
  assert.equal(xssEntry.res.status, 201, 'xss entry accepted');
  assert(!xssEntry.data.entry.note.includes('<script>'), 'script tag stripped from stored note');
  assert(!/https?:\/\//i.test(xssEntry.data.entry.note), 'url neutralized in stored note');
  const webhookAuth = { 'x-telegram-bot-api-secret-token': process.env.TELEGRAM_WEBHOOK_SECRET };
  response = await request('/telegram/webhook', { method: 'POST', headers: webhookAuth, body: JSON.stringify({ update_id: 1001, message: { text: '/start', chat: { id: 555 } } }) });
  assert.equal(response.res.status, 200, 'webhook /start smoke ok');
  // Inline mode (switchInlineQuery share): bot answers with an article.
  const inlineResp = await request('/telegram/webhook', { method: 'POST', headers: webhookAuth, body: JSON.stringify({ update_id: 1002, inline_query: { id: 'iq1', query: 'Текст https://life.blinddev.xyz?ref=X', from: { language_code: 'ru' } } }) });
  assert.equal(inlineResp.res.status, 200, 'inline_query answered ok');
  response = await request(`/api/dev/demo-user/${userId}`, { method: 'DELETE' });
  assert.equal(response.data.deleted, true, 'demo cleanup deleted user');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM entries WHERE user_id = ?').get(userId).count, 0, 'demo entries cleaned via cascade');
  await new Promise((resolve) => server.close(resolve));
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${process.env.DB_PATH}${suffix}`, { force: true });
  console.log('smoke tests passed');
}
main().catch((error) => { console.error(error); closeDb(); process.exit(1); });
