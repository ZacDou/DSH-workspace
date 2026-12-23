import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { targets, connect, evaluate, waitFor } from './cdp-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DOCS = path.join(ROOT, 'docs', 'screenshots');
const PORT = Number(process.env.QY_CDP_PORT || 9338);
const EXT_ID = 'bkmfoalacjpckmblokfimgjfgljmekog';
const sleep = function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };

async function main() {
  let list = await targets(PORT);
  let worker = list.find(function (t) { return t.type === 'service_worker' && t.url.includes(EXT_ID); });
  if (!worker) {
    await fetch('http://127.0.0.1:' + PORT + '/json/new?' + encodeURIComponent('chrome-extension://' + EXT_ID + '/popup/popup.html'), { method: 'PUT' });
    await sleep(900);
    list = await targets(PORT);
    worker = list.find(function (t) { return t.type === 'service_worker' && t.url.includes(EXT_ID); });
  }
  if (!worker) throw new Error('Qingyi worker not found');
  const sw = await connect(worker.webSocketDebuggerUrl);
  let popup = null;
  let popupTabId = null;
  try {
    const demo = await evaluate(sw, `(async () => {
      const tabs = await chrome.tabs.query({});
      for (const tab of tabs) {
        try {
          const info = await chrome.tabs.sendMessage(tab.id, {type:'QY_PING'});
          if (info && info.ok && info.url && info.url.includes('127.0.0.1:8765/demo')) return {id:tab.id, windowId:tab.windowId};
        } catch (error) {}
      }
      return null;
    })()`);
    assert.ok(demo && demo.id, 'demo tab should be present');
    await evaluate(sw, `chrome.storage.local.set({qy_settings:{target:'zh-Hans',mode:'bilingual',provider:'bilibili',selectionEnabled:true,selectionBlocklist:[]}}).then(() => true)`);
    await evaluate(sw, `chrome.tabs.update(${demo.id}, {active:true}).then(() => true)`);
    await evaluate(sw, `chrome.tabs.sendMessage(${demo.id}, {type:'QY_RESTORE_PAGE'}).then(() => true)`);
    await sleep(250);

    const before = new Set((await targets(PORT)).map(function (t) { return t.id; }));
    const tab = await evaluate(sw, `chrome.tabs.create({url:chrome.runtime.getURL('popup/popup.html'), active:false}).then(t => ({id:t.id}))`);
    popupTabId = tab.id;
    const popupTarget = await waitFor(async function () {
      return (await targets(PORT)).find(function (t) { return t.type === 'page' && !before.has(t.id) && t.url.includes(EXT_ID + '/popup/popup.html'); }) || null;
    }, { timeoutMs: 8000, intervalMs: 200 });
    popup = await connect(popupTarget.webSocketDebuggerUrl);
    await popup.send('Page.enable');
    await popup.send('Runtime.enable');
    await popup.send('Emulation.setDeviceMetricsOverride', { width: 368, height: 760, deviceScaleFactor: 1, mobile: false });
    await popup.send('Page.reload', { ignoreCache: true });
    await sleep(400);

    const view = async function () {
      return evaluate(popup, `(() => {
        const q = id => document.getElementById(id);
        return {
          chip:q('stateChip').textContent.trim(), provider:q('providerSelect').value,
          label:q('primaryLabel').textContent.trim(), kind:q('primaryBtn').dataset.kind,
          success:!q('successLine').hidden ? q('successText').textContent.trim() : '',
          notice:!q('notice').hidden ? q('noticeText').textContent.trim() : '',
          progress:!q('progressWrap').hidden ? q('progressText').textContent.trim() : ''
        };
      })()`);
    };
    const idle = await waitFor(async function () {
      const v = await view();
      return v.chip === '待翻译' ? v : null;
    }, { timeoutMs: 10000, intervalMs: 200 });
    assert.equal(idle.provider, 'bilibili');
    console.log('Popup idle with Bilibili:', idle);
    await evaluate(popup, `document.getElementById('primaryBtn').click(); true`);
    const started = Date.now();
    let final = null;
    let lastProgress = '';
    while (Date.now() - started < 180000) {
      await sleep(1200);
      const current = await view();
      if (current.progress && current.progress !== lastProgress) {
        lastProgress = current.progress;
        console.log('Popup progress:', current.progress);
      }
      if (current.chip === '已翻译' || current.chip === '未完成') { final = current; break; }
    }
    assert.ok(final, 'popup should finish translation');
    console.log('Popup final with Bilibili:', final);
    assert.equal(final.chip, '已翻译');
    assert.equal(final.notice, '');
    assert.ok(final.success.includes('B站翻译'));
    assert.equal(final.kind, 'restore');
    const contentState = await evaluate(sw, `chrome.tabs.sendMessage(${demo.id}, {type:'QY_GET_STATE'})`);
    console.log('Content final with Bilibili:', contentState);
    assert.equal(contentState.provider, 'bilibili');
    assert.equal(contentState.failedCount, 0);
    assert.equal(contentState.translatedCount, 44);
    const height = await evaluate(popup, `Math.ceil(document.querySelector('.popup').getBoundingClientRect().height)`);
    const image = await popup.send('Page.captureScreenshot', {
      format: 'png', fromSurface: true, captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: 368, height: height, scale: 1 }
    });
    fs.mkdirSync(DOCS, { recursive: true });
    fs.writeFileSync(path.join(DOCS, 'popup-bilibili.png'), Buffer.from(image.data, 'base64'));
    console.log('screenshot: popup-bilibili.png 368x' + height);
    console.log('Bilibili translation elapsed:', Math.round((Date.now() - started) / 1000) + 's');
    await evaluate(popup, `document.getElementById('primaryBtn').click(); true`);
    await waitFor(async function () { return (await view()).chip === '待翻译'; }, { timeoutMs: 10000 });
    await evaluate(sw, `chrome.storage.local.get('qy_settings').then(s => chrome.storage.local.set({qy_settings:Object.assign({}, s.qy_settings, {provider:'smart'})})).then(() => true)`);
    console.log('E2E_BILIBILI_360_PASS');
  } finally {
    if (popup) { try { popup.close(); } catch (error) {} }
    if (popupTabId) { try { await evaluate(sw, `chrome.tabs.remove(${popupTabId}).then(() => true)`); } catch (error) {} }
    sw.close();
  }
}

main().then(function () { process.exit(0); }).catch(function (error) { console.error(error); process.exit(1); });
