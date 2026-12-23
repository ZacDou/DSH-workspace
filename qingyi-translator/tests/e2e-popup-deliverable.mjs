import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { targets, connect, evaluate, waitFor } from './cdp-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DOCS = path.join(ROOT, 'docs', 'screenshots');
const PORT = Number(process.env.QY_CDP_PORT || 9333);
const EXT_ID = 'bkmfoalacjpckmblokfimgjfgljmekog';
const DEMO = 'http://127.0.0.1:8765/demo/';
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
  if (!worker) throw new Error('Deliverable worker not found');
  return connect(worker.webSocketDebuggerUrl);
}

async function shot(client, filename) {
  const height = await evaluate(client, `Math.ceil(document.querySelector('.popup').getBoundingClientRect().height)`);
  const result = await client.send('Page.captureScreenshot', {
    format: 'png', fromSurface: true, captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: 368, height: height, scale: 1 }
  });
  fs.mkdirSync(DOCS, { recursive: true });
  fs.writeFileSync(path.join(DOCS, filename), Buffer.from(result.data, 'base64'));
  console.log('screenshot:', filename, '368x' + height);
}

async function popupView(client) {
  return evaluate(client, `(() => {
    const q = id => document.getElementById(id);
    return {
      chip: q('stateChip').textContent.trim(), title: q('pageTitle').textContent.trim(),
      host: q('pageHost').textContent.trim(), label: q('primaryLabel').textContent.trim(),
      kind: q('primaryBtn').dataset.kind, provider: q('providerSelect').value,
      success: !q('successLine').hidden ? q('successText').textContent.trim() : '',
      notice: !q('notice').hidden ? q('noticeText').textContent.trim() : ''
    };
  })()`);
}

async function main() {
  const worker = await ensureWorker();
  let popupClient = null;
  let popupTabId = null;
  try {
    await evaluate(worker, `chrome.storage.local.set({
      qy_settings: {target:'zh-Hans', mode:'bilingual', provider:'smart', selectionEnabled:true, selectionBlocklist:[]},
      qy_api_settings: {endpoint:'https://api.deepseek.com/v1', model:'deepseek-chat'}, qy_api_key: ''
    }).then(() => true)`);
    const permissions = await evaluate(worker, `chrome.permissions.getAll().then(p => JSON.stringify(p.permissions))`);
    assert.ok(!permissions.includes('"tabs"'), 'deliverable must not request the broad tabs permission');
    console.log('Deliverable permissions:', permissions);

    const demo = await evaluate(worker, `(async () => {
      const tabs = await chrome.tabs.query({});
      for (const tab of tabs) {
        try {
          const info = await chrome.tabs.sendMessage(tab.id, {type:'QY_PING'});
          if (info && info.ok && info.url && info.url.startsWith(${JSON.stringify(DEMO)})) return { id: tab.id, windowId: tab.windowId };
        } catch (error) {}
      }
      return null;
    })()`);
    assert.ok(demo && demo.id, 'demo tab should be discoverable via content-script PING');
    await evaluate(worker, `chrome.tabs.update(${demo.id}, {active:true}).then(() => true)`);
    const demoClient = await connect((await listTargets()).find(function (t) { return t.type === 'page' && t.url.startsWith(DEMO); }).webSocketDebuggerUrl);
    await demoClient.send('Page.bringToFront');
    await demoClient.send('Page.reload', { ignoreCache: true });
    await sleep(700);
    await evaluate(worker, `chrome.tabs.update(${demo.id}, {active:true}).then(() => true)`);
    await evaluate(worker, `chrome.tabs.sendMessage(${demo.id}, {type:'QY_RESTORE_PAGE'}).then(() => true)`);
    assert.equal(await evaluate(demoClient, `document.querySelectorAll('.qy-bilingual-translation').length`), 0);

    const before = new Set((await listTargets()).map(function (t) { return t.id; }));
    const tab = await evaluate(worker, `chrome.tabs.create({url: chrome.runtime.getURL('popup/popup.html'), active:false}).then(t => ({id:t.id}))`);
    popupTabId = tab.id;
    const popupTarget = await waitFor(async function () {
      return (await listTargets()).find(function (t) { return t.type === 'page' && !before.has(t.id) && t.url.includes(EXT_ID + '/popup/popup.html'); }) || null;
    }, { timeoutMs: 8000, intervalMs: 200 });
    popupClient = await connect(popupTarget.webSocketDebuggerUrl);
    await popupClient.send('Page.enable');
    await popupClient.send('Runtime.enable');
    await popupClient.send('Emulation.setDeviceMetricsOverride', { width: 368, height: 760, deviceScaleFactor: 1, mobile: false });
    await popupClient.send('Page.reload', { ignoreCache: true });
    await sleep(350);
    const idle = await waitFor(async function () {
      const v = await popupView(popupClient);
      return v.chip === '待翻译' ? v : null;
    }, { timeoutMs: 10000, intervalMs: 200 });
    console.log('Deliverable popup idle (no tabs permission):', idle);
    assert.equal(idle.title, 'The Quiet Craft of Reading in a Second Language — Lumen Journal');
    assert.equal(idle.host, '127.0.0.1');
    assert.equal(idle.kind, 'translate');
    await shot(popupClient, 'popup-idle.png');

    await evaluate(popupClient, `document.getElementById('primaryBtn').click(); true`);
    const translated = await waitFor(async function () {
      const v = await popupView(popupClient);
      return v.chip === '已翻译' ? v : null;
    }, { timeoutMs: 60000, intervalMs: 300 });
    console.log('Deliverable popup translated:', translated);
    assert.equal(translated.kind, 'restore');
    assert.ok(translated.success.includes('微软翻译'));
    const contentState = await evaluate(worker, `chrome.tabs.sendMessage(${demo.id}, {type:'QY_GET_STATE'})`);
    assert.equal(contentState.status, 'translated');
    assert.equal(contentState.failedCount, 0);
    assert.equal(contentState.translatedCount, 44);
    assert.ok((await demoClient.send('Runtime.evaluate', { expression: `document.querySelectorAll('.qy-bilingual-translation').length`, returnByValue: true })).result.value >= 20);
    await shot(popupClient, 'popup-translated.png');

    await evaluate(popupClient, `document.getElementById('primaryBtn').click(); true`);
    await waitFor(async function () { return (await popupView(popupClient)).chip === '待翻译'; }, { timeoutMs: 10000 });
    assert.equal(await evaluate(demoClient, `document.querySelectorAll('.qy-bilingual-translation').length`), 0);
    assert.ok((await evaluate(demoClient, `document.getElementById('article-title').textContent.trim()`)).startsWith('The Quiet Craft'));

    console.log('E2E_POPUP_DELIVERABLE_PASS');
    demoClient.close();
  } finally {
    if (popupClient) { try { popupClient.close(); } catch (error) {} }
    if (popupTabId) { try { await evaluate(worker, `chrome.tabs.remove(${popupTabId}).then(() => true)`); } catch (error) {} }
    worker.close();
  }
}

main().then(function () { process.exit(0); }).catch(function (error) { console.error(error); process.exit(1); });
