import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { targets, connect, evaluate, waitFor } from './cdp-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DOCS = path.join(ROOT, 'docs', 'screenshots');
const PORT = Number(process.env.QY_CDP_PORT || 9334);
const EXT_ID = 'fcdkpojfgedfdcgaladbkoibfihjahbl';
const DEMO_PREFIX = 'http://127.0.0.1:8765/demo';
const MOCK = 'http://127.0.0.1:8766';
const sleep = function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };

async function listTargets() { return targets(PORT); }

async function ensureWorker() {
  let list = await listTargets();
  let worker = list.find(function (t) { return t.type === 'service_worker' && t.url.includes(EXT_ID); });
  if (!worker) {
    await fetch('http://127.0.0.1:' + PORT + '/json/new?' + encodeURIComponent('chrome-extension://' + EXT_ID + '/popup/popup.html'), { method: 'PUT' });
    await sleep(900);
    list = await listTargets();
    worker = list.find(function (t) { return t.type === 'service_worker' && t.url.includes(EXT_ID); });
  }
  if (!worker) throw new Error('QA worker not found');
  return connect(worker.webSocketDebuggerUrl);
}

function pageEval(client, expression, options) { return evaluate(client, expression, options); }

async function shot(client, filename, options) {
  const opts = options || {};
  const width = opts.width || 368;
  let height = opts.height;
  if (!height) {
    height = await pageEval(client, `(() => {
      const popup = document.querySelector('.popup');
      if (popup) return Math.ceil(popup.getBoundingClientRect().height);
      return Math.ceil(Math.max(document.documentElement.scrollHeight, document.body.scrollHeight));
    })()`);
  }
  height = Math.max(1, Math.min(height, 5000));
  const result = await client.send('Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
    captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: width, height: height, scale: 1 }
  });
  fs.mkdirSync(DOCS, { recursive: true });
  const file = path.join(DOCS, filename);
  fs.writeFileSync(file, Buffer.from(result.data, 'base64'));
  console.log('screenshot:', filename, width + 'x' + height);
}

async function clickAt(client, x, y) {
  await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x, y: y });
  await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x, y: y, button: 'left', clickCount: 1 });
  await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x, y: y, button: 'left', clickCount: 1 });
}

async function trustedClick(client, selector) {
  const point = await pageEval(client, `(async () => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const previous = document.documentElement.style.scrollBehavior;
    document.documentElement.style.scrollBehavior = 'auto';
    el.scrollIntoView({block:'center', inline:'nearest', behavior:'instant'});
    document.documentElement.style.scrollBehavior = previous;
    await new Promise(r => setTimeout(r, 120));
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, top: r.top, bottom: r.bottom, vw: innerWidth, vh: innerHeight };
  })()`);
  if (!point) throw new Error('trustedClick: element missing ' + selector);
  if (point.x < 0 || point.y < 0 || point.x > point.vw || point.y > point.vh) {
    throw new Error('trustedClick: element off-screen ' + selector + ' ' + JSON.stringify(point));
  }
  await clickAt(client, point.x, point.y);
  return point;
}

async function demoAndTab(worker) {
  const result = await evaluate(worker, `(async () => {
    const tabs = await chrome.tabs.query({});
    const demo = tabs.find(t => t.url && t.url.startsWith(${JSON.stringify(DEMO_PREFIX)}));
    return demo ? { id: demo.id, windowId: demo.windowId } : null;
  })()`);
  if (!result) throw new Error('demo tab not found');
  return result;
}

async function contentState(worker, tabId) {
  return evaluate(worker, `chrome.tabs.sendMessage(${JSON.stringify(tabId)}, {type:'QY_GET_STATE'})`);
}

async function restoreDemo(worker) {
  const demo = await demoAndTab(worker);
  return evaluate(worker, `chrome.tabs.sendMessage(${JSON.stringify(demo.id)}, {type:'QY_RESTORE_PAGE'})`);
}

async function resetSettings(worker) {
  await evaluate(worker, `chrome.storage.local.set({
    qy_settings: ${JSON.stringify({
      target: 'zh-Hans', mode: 'bilingual', provider: 'smart', selectionEnabled: true, selectionBlocklist: []
    })},
    qy_api_settings: { endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    qy_api_key: ''
  }).then(() => true)`);
}

async function waitContent(worker, tabId, predicateSource, timeoutMs) {
  return waitFor(async function () {
    const state = await contentState(worker, tabId);
    return predicateSource(state) ? state : null;
  }, { timeoutMs: timeoutMs || 75000, intervalMs: 320 });
}

async function openPopupHarness(worker) {
  const demo = await demoAndTab(worker);
  await evaluate(worker, `chrome.tabs.update(${demo.id}, {active:true}).then(() => true)`);
  await sleep(250);
  const before = new Set((await listTargets()).map(function (t) { return t.id; }));
  const created = await evaluate(worker, `(async () => {
    const tab = await chrome.tabs.create({ url: chrome.runtime.getURL('popup/popup.html'), active: false });
    return { id: tab.id };
  })()`);
  await sleep(700);
  const target = await waitFor(async function () {
    const fresh = (await listTargets()).find(function (t) {
      return t.type === 'page' && !before.has(t.id) && t.url.includes(EXT_ID + '/popup/popup.html');
    });
    return fresh || null;
  }, { timeoutMs: 8000, intervalMs: 200 });
  const client = await connect(target.webSocketDebuggerUrl);
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  await client.send('Emulation.setDeviceMetricsOverride', { width: 368, height: 760, deviceScaleFactor: 1, mobile: false });
  await client.send('Page.reload', { ignoreCache: true });
  await sleep(350);
  await waitFor(async function () {
    try {
      return await pageEval(client, `document.readyState === 'complete' && !!document.getElementById('stateChip') && document.getElementById('stateChip').textContent !== '读取中'`);
    } catch (error) { return false; }
  }, { timeoutMs: 10000, intervalMs: 150 });
  return { tabId: created.id, target: target, client: client, demo: demo };
}

async function closeHarness(worker, harness) {
  try { harness.client.close(); } catch (error) {}
  try { await evaluate(worker, `chrome.tabs.remove(${harness.tabId}).then(() => true)`); } catch (error) {}
  await sleep(200);
}

async function mockStats() {
  return (await fetch(MOCK + '/__stats')).json();
}

async function readPopup(client) {
  return pageEval(client, `(() => {
    const q = id => document.getElementById(id);
    return {
      chip: q('stateChip').textContent.trim(),
      chipStatus: q('stateChip').dataset.status,
      title: q('pageTitle').textContent.trim(),
      host: q('pageHost').textContent.trim(),
      primaryLabel: q('primaryLabel').textContent.trim(),
      primaryKind: q('primaryBtn').dataset.kind,
      primaryDisabled: q('primaryBtn').disabled,
      target: q('targetSelect').value,
      provider: q('providerSelect').value,
      mode: Array.from(document.querySelectorAll('.mode-option')).find(b => b.getAttribute('aria-pressed') === 'true')?.dataset.mode || '',
      successVisible: !q('successLine').hidden,
      successText: q('successText').textContent.trim(),
      progressVisible: !q('progressWrap').hidden,
      progressText: q('progressText').textContent.trim(),
      noticeVisible: !q('notice').hidden,
      noticeText: q('noticeText').textContent.trim(),
      noticeActionVisible: !q('noticeAction').hidden,
      configHintVisible: !q('configHint').hidden,
      selectionStatus: q('selectionStatus').textContent.trim(),
      selectDisabled: q('targetSelect').disabled,
      bodyHeight: Math.ceil(document.documentElement.scrollHeight)
    };
  })()`);
}

async function waitPopupChip(client, chip, timeoutMs) {
  return waitFor(async function () {
    const state = await readPopup(client);
    return state.chip === chip ? state : null;
  }, { timeoutMs: timeoutMs || 30000, intervalMs: 250 });
}

async function setInputValue(client, selector, value) {
  return pageEval(client, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    el.focus();
    el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.value;
  })()`);
}

async function main() {
  const worker = await ensureWorker();
  const report = {};
  let harness = null;
  let optionsClient = null;
  let optionsTabId = null;
  try {
    await resetSettings(worker);
    await restoreDemo(worker);
    const demo = await demoAndTab(worker);
    const demoClient = await connect((await listTargets()).find(function (t) { return t.type === 'page' && t.url.startsWith(DEMO_PREFIX); }).webSocketDebuggerUrl);
    await demoClient.send('Page.enable');
    await demoClient.send('Page.bringToFront');
    await sleep(250);

    // ----- Standard popup harness -----
    harness = await openPopupHarness(worker);
    let popup = harness.client;
    let view = await waitPopupChip(popup, '待翻译');
    console.log('Popup idle:', view);
    assert.equal(view.title, 'The Quiet Craft of Reading in a Second Language — Lumen Journal');
    assert.equal(view.host, '127.0.0.1');
    assert.equal(view.primaryLabel, '翻译此页');
    assert.equal(view.primaryKind, 'translate');
    assert.equal(view.target, 'zh-Hans');
    assert.equal(view.mode, 'bilingual');
    assert.equal(view.provider, 'smart');
    assert.equal(view.selectionStatus, '划词翻译已开启');
    await shot(popup, 'popup-idle.png');

    await pageEval(popup, `document.getElementById('primaryBtn').click(); true`);
    const translatingView = await waitFor(async function () {
      const v = await readPopup(popup);
      return v.chip === '翻译中' || v.chip === '已翻译' ? v : null;
    }, { timeoutMs: 5000, intervalMs: 50 });
    if (translatingView.chip === '翻译中') {
      await shot(popup, 'popup-translating.png');
    } else {
      console.log('Translation completed before a progress screenshot could be taken.');
    }
    const translatedView = await waitPopupChip(popup, '已翻译', 60000);
    console.log('Popup translated:', translatedView);
    assert.equal(translatedView.primaryLabel, '恢复原文');
    assert.equal(translatedView.primaryKind, 'restore');
    assert.equal(translatedView.successVisible, true);
    assert.ok(translatedView.successText.includes('微软翻译'));
    assert.equal(translatedView.progressVisible, false);
    assert.equal(translatedView.noticeVisible, false);
    const demoTabId = demo.id;
    const translatedState = await contentState(worker, demoTabId);
    assert.equal(translatedState.status, 'translated');
    assert.equal(translatedState.translatedCount, 44);
    assert.equal(translatedState.failedCount, 0);
    assert.equal(translatedState.provider, 'edge');
    await shot(popup, 'popup-translated.png');

    await pageEval(popup, `document.getElementById('primaryBtn').click(); true`);
    view = await waitPopupChip(popup, '待翻译', 10000);
    assert.equal(view.primaryLabel, '翻译此页');
    assert.equal(view.successVisible, false);
    assert.equal((await contentState(worker, demoTabId)).status, 'idle');

    // Mode change while idle is persisted.
    await pageEval(popup, `document.querySelector('.mode-option[data-mode="replace"]').click(); true`);
    await waitFor(async function () { return (await readPopup(popup)).mode === 'replace'; });
    assert.equal(await evaluate(worker, `chrome.storage.local.get('qy_settings').then(x => x.qy_settings.mode)`), 'replace');
    await pageEval(popup, `document.getElementById('primaryBtn').click(); true`);
    await waitPopupChip(popup, '已翻译', 60000);
    const replaceState = await contentState(worker, demoTabId);
    assert.equal(replaceState.mode, 'replace');
    assert.equal(replaceState.failedCount, 0);
    const replaceTitle = await pageEval(demoClient, `document.getElementById('article-title').textContent.trim()`);
    assert.ok(/[\u4e00-\u9fff]/.test(replaceTitle));
    assert.equal(await pageEval(demoClient, `document.querySelectorAll('.qy-bilingual-translation').length`), 0);
    await shot(popup, 'popup-replace.png');

    // Changing the target language while translated automatically retranslates.
    await pageEval(popup, `(() => { const el = document.getElementById('targetSelect'); el.value = 'ja'; el.dispatchEvent(new Event('change', {bubbles:true})); return true; })()`);
    const japaneseState = await waitContent(worker, demoTabId, function (s) { return s.target === 'ja' && s.status === 'translated'; }, 60000);
    assert.equal(japaneseState.failedCount, 0);
    await waitPopupChip(popup, '已翻译', 15000);
    const japaneseTitle = await pageEval(demoClient, `document.getElementById('article-title').textContent.trim()`);
    assert.notEqual(japaneseTitle, replaceTitle);
    await shot(popup, 'popup-japanese.png');
    report.japaneseTitle = japaneseTitle;

    await pageEval(popup, `(() => { const el = document.getElementById('targetSelect'); el.value = 'zh-Hans'; el.dispatchEvent(new Event('change', {bubbles:true})); return true; })()`);
    await waitContent(worker, demoTabId, function (s) { return s.target === 'zh-Hans' && s.status === 'translated'; }, 60000);
    await waitPopupChip(popup, '已翻译', 15000);
    await pageEval(popup, `document.getElementById('primaryBtn').click(); true`);
    await waitPopupChip(popup, '待翻译', 10000);
    await pageEval(popup, `document.querySelector('.mode-option[data-mode="bilingual"]').click(); true`);
    await waitFor(async function () { return (await readPopup(popup)).mode === 'bilingual'; });

    // Selecting unconfigured OpenAI makes the configuration call-to-action visible.
    await pageEval(popup, `(() => { const el = document.getElementById('providerSelect'); el.value = 'openai'; el.dispatchEvent(new Event('change', {bubbles:true})); return true; })()`);
    const configView = await waitFor(async function () {
      const v = await readPopup(popup);
      return v.provider === 'openai' && v.configHintVisible ? v : null;
    }, { timeoutMs: 8000, intervalMs: 150 });
    assert.equal(configView.primaryKind, 'config');
    assert.equal(configView.primaryLabel, '配置翻译服务');
    await shot(popup, 'popup-config-needed.png');
    await pageEval(popup, `(() => { const el = document.getElementById('providerSelect'); el.value = 'smart'; el.dispatchEvent(new Event('change', {bubbles:true})); return true; })()`);
    await waitFor(async function () {
      const v = await readPopup(popup);
      return v.provider === 'smart' && !v.configHintVisible && v.primaryKind === 'translate';
    }, { timeoutMs: 8000, intervalMs: 150 });
    await closeHarness(worker, harness);
    harness = null;

    // ----- Options page: optional host permission + OpenAI-compatible test -----
    await resetSettings(worker);
    await restoreDemo(worker);
    await evaluate(worker, `chrome.tabs.update(${demo.id}, {active:true}).then(() => true)`);
    const beforeOptions = new Set((await listTargets()).map(function (t) { return t.id; }));
    const optionsTab = await evaluate(worker, `chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html'), active: true }).then(t => ({id:t.id}))`);
    optionsTabId = optionsTab.id;
    const optionsTarget = await waitFor(async function () {
      const t = (await listTargets()).find(function (t) { return t.type === 'page' && !beforeOptions.has(t.id) && t.url.includes(EXT_ID + '/options/options.html'); });
      return t || null;
    }, { timeoutMs: 8000, intervalMs: 200 });
    optionsClient = await connect(optionsTarget.webSocketDebuggerUrl);
    await optionsClient.send('Page.enable');
    await optionsClient.send('Runtime.enable');
    await optionsClient.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor(async function () { return pageEval(optionsClient, `document.readyState === 'complete' && document.querySelectorAll('.provider-card').length === 5`); }, { timeoutMs: 8000 });
    assert.equal(await pageEval(optionsClient, `document.querySelector('.provider-card[data-provider="smart"]').getAttribute('aria-checked')`), 'true');

    await pageEval(optionsClient, `document.querySelector('.provider-card[data-provider="openai"]').click(); true`);
    await waitFor(async function () { return pageEval(optionsClient, `!document.getElementById('apiConfig').hidden`); });
    await setInputValue(optionsClient, '#apiEndpoint', MOCK + '/v1');
    await setInputValue(optionsClient, '#apiModel', 'mock-model');
    await setInputValue(optionsClient, '#apiKey', 'test-key');
    await trustedClick(optionsClient, '#saveApiBtn');
    const apiResult = await waitFor(async function () {
      return pageEval(optionsClient, `(() => { const s = document.getElementById('apiStatus'); if (s.dataset.type !== 'success' && s.dataset.type !== 'error') return null; if (document.getElementById('saveApiBtn').disabled) return null; return {text:s.textContent.trim(), type:s.dataset.type}; })()`);
    }, { timeoutMs: 25000, intervalMs: 200 });
    console.log('Options API test:', apiResult);
    assert.equal(apiResult.type, 'success');
    assert.ok(apiResult.text.startsWith('连接成功'));
    const storedAfterApi = await evaluate(worker, `chrome.storage.local.get(['qy_settings','qy_api_settings','qy_api_key']).then(x => JSON.stringify(x))`);
    const storedObj = JSON.parse(storedAfterApi);
    assert.equal(storedObj.qy_settings.provider, 'openai');
    assert.equal(storedObj.qy_api_settings.endpoint, MOCK + '/v1');
    assert.equal(storedObj.qy_api_settings.model, 'mock-model');
    assert.equal(storedObj.qy_api_key, 'test-key');
    const statsAfterSuccess = await mockStats();
    assert.ok(statsAfterSuccess.count >= 1);
    assert.equal(statsAfterSuccess.requests[statsAfterSuccess.requests.length - 1].model, 'mock-model');
    assert.equal(statsAfterSuccess.requests[statsAfterSuccess.requests.length - 1].authAccepted, true);
    console.log('Mock stats after success:', statsAfterSuccess.count);
    report.apiSuccess = apiResult.text;
    await pageEval(optionsClient, `window.scrollTo(0,0); true`);
    await sleep(150);
    await shot(optionsClient, 'options-api.png', { width: 1280, height: 0 });

    // Wrong key should surface a clear error without crashing the options page.
    await setInputValue(optionsClient, '#apiKey', 'wrong-key');
    await trustedClick(optionsClient, '#saveApiBtn');
    const badKeyResult = await waitFor(async function () {
      return pageEval(optionsClient, `(() => { const s = document.getElementById('apiStatus'); if (document.getElementById('saveApiBtn').disabled) return null; if (s.dataset.type !== 'error') return null; return {text:s.textContent.trim(), type:s.dataset.type}; })()`);
    }, { timeoutMs: 25000, intervalMs: 200 });
    console.log('Options bad key:', badKeyResult);
    assert.ok(badKeyResult.text.includes('已保存，但测试失败'));
    assert.ok(badKeyResult.text.includes('API Key 无效'));
    assert.ok(!badKeyResult.text.includes('wrong-key'), 'bad key text should not leak into the UI message');
    report.apiBadKey = badKeyResult.text;

    await setInputValue(optionsClient, '#apiKey', 'test-key');
    await trustedClick(optionsClient, '#saveApiBtn');
    await waitFor(async function () {
      return pageEval(optionsClient, `(() => { const s = document.getElementById('apiStatus'); return !document.getElementById('saveApiBtn').disabled && s.dataset.type === 'success' && s.textContent.includes('连接成功'); })()`);
    }, { timeoutMs: 20000, intervalMs: 200 });
    const statsAfterRetry = await mockStats();
    assert.ok(statsAfterRetry.count > statsAfterSuccess.count);

    // Close options tab, then verify the popup drives the configured AI provider.
    optionsClient.close();
    optionsClient = null;
    await evaluate(worker, `chrome.tabs.remove(${optionsTabId}).then(() => true)`);
    optionsTabId = null;
    await sleep(250);

    harness = await openPopupHarness(worker);
    popup = harness.client;
    view = await waitPopupChip(popup, '待翻译');
    assert.equal(view.provider, 'openai');
    assert.equal(view.primaryKind, 'translate');
    assert.equal(view.primaryLabel, '翻译此页');
    assert.equal(view.configHintVisible, false);
    await shot(popup, 'popup-ai-idle.png');
    const statsBeforeAi = await mockStats();
    await pageEval(popup, `document.getElementById('primaryBtn').click(); true`);
    await waitPopupChip(popup, '已翻译', 60000);
    const aiView = await readPopup(popup);
    console.log('Popup AI translated:', aiView);
    assert.ok(aiView.successText.includes('AI 大模型'));
    const aiState = await contentState(worker, demo.id);
    assert.equal(aiState.provider, 'openai');
    assert.equal(aiState.providerLabel, 'AI 大模型');
    assert.equal(aiState.failedCount, 0);
    assert.ok(aiState.translatedCount >= 20);
    const statsAfterAi = await mockStats();
    assert.ok(statsAfterAi.count > statsBeforeAi.count);
    const aiTitle = await pageEval(demoClient, `document.getElementById('article-title').textContent.trim()`);
    assert.ok(aiTitle.includes('模拟译文'));
    await shot(popup, 'popup-ai.png');
    await pageEval(popup, `document.getElementById('primaryBtn').click(); true`);
    await waitPopupChip(popup, '待翻译', 10000);
    await closeHarness(worker, harness);
    harness = null;
    await restoreDemo(worker);
    await resetSettings(worker);

    // Restore deliverable-like defaults in the QA profile.
    demoClient.close();
    fs.mkdirSync(DOCS, { recursive: true });
    fs.writeFileSync(path.join(DOCS, 'e2e-ui-qa-report.json'), JSON.stringify(report, null, 2));
    console.log('E2E_UI_QA_PASS');
  } finally {
    if (harness) { try { await closeHarness(worker, harness); } catch (error) {} }
    if (optionsClient) { try { optionsClient.close(); } catch (error) {} }
    worker.close();
  }
}

main().then(function () { process.exit(0); }).catch(function (error) { console.error(error); process.exit(1); });
