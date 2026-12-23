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
const DEMO_PREFIX = 'http://127.0.0.1:8765/demo';
const sleep = function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };

async function ensureDemoClient() {
  const list = await targets(PORT);
  const demo = list.find(function (t) { return t.type === 'page' && t.url.startsWith(DEMO_PREFIX); });
  if (!demo) throw new Error('Demo page target not found');
  return { target: demo, client: await connect(demo.webSocketDebuggerUrl) };
}

async function ensureWorker() {
  let list = await targets(PORT);
  let worker = list.find(function (t) { return t.type === 'service_worker' && t.url.includes(EXT_ID); });
  if (!worker) {
    await fetch('http://127.0.0.1:' + PORT + '/json/new?' + encodeURIComponent('chrome-extension://' + EXT_ID + '/popup/popup.html'), { method: 'PUT' });
    await sleep(900);
    list = await targets(PORT);
    worker = list.find(function (t) { return t.type === 'service_worker' && t.url.includes(EXT_ID); });
  }
  if (!worker) throw new Error('Qingyi service worker target not found');
  return connect(worker.webSocketDebuggerUrl);
}

async function pageEval(client, expression) {
  return evaluate(client, expression);
}

async function screenshot(client, filename, options) {
  const opts = options || {};
  fs.mkdirSync(DOCS, { recursive: true });
  if (opts.scrollTop !== false) {
    await pageEval(client, 'window.scrollTo(0, 0); true');
    await sleep(150);
  }
  const params = { format: 'png', fromSurface: true, captureBeyondViewport: Boolean(opts.fullPage) };
  if (opts.fullPage) {
    const metrics = await client.send('Page.getLayoutMetrics');
    const size = metrics.cssContentSize || metrics.contentSize;
    params.clip = { x: 0, y: 0, width: Math.min(size.width, 1280), height: Math.min(size.height, 5000), scale: 1 };
  }
  const result = await client.send('Page.captureScreenshot', params);
  const file = path.join(DOCS, filename);
  fs.writeFileSync(file, Buffer.from(result.data, 'base64'));
  console.log('screenshot:', file);
  return file;
}

async function findDemoTab(worker) {
  return evaluate(worker, `(async () => {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      try {
        const response = await chrome.tabs.sendMessage(tab.id, { type: 'QY_PING' });
        if (response && response.ok) return tab.id;
      } catch (error) {}
    }
    return null;
  })()`);
}

async function sendToDemo(worker, tabId, message) {
  return evaluate(worker, `(async () => {
    return await chrome.tabs.sendMessage(${JSON.stringify(tabId)}, ${JSON.stringify(message)});
  })()`);
}

async function translateAndWait(worker, tabId, options) {
  return evaluate(worker, `(async () => {
    const tabId = ${JSON.stringify(tabId)};
    const options = ${JSON.stringify(options)};
    const first = await chrome.tabs.sendMessage(tabId, { type: 'QY_TRANSLATE_PAGE', options });
    const started = Date.now();
    let current = first;
    while (current && current.status === 'translating' && Date.now() - started < 85000) {
      await new Promise(r => setTimeout(r, 300));
      current = await chrome.tabs.sendMessage(tabId, { type: 'QY_GET_STATE' });
    }
    return current;
  })()`);
}

async function readInventory(page) {
  return pageEval(page, `(() => {
    const q = (selector) => document.querySelector(selector);
    const all = (selector) => Array.from(document.querySelectorAll(selector));
    const holders = all('.qy-bilingual-translation');
    const holderParents = holders.map(h => ({
      tag: h.parentElement ? h.parentElement.tagName : '',
      id: h.parentElement ? h.parentElement.id : '',
      text: h.textContent.trim()
    }));
    const textOf = (selector) => q(selector) ? q(selector).textContent.trim() : null;
    const split = q('#split');
    const inline = q('#inline-p');
    return {
      holderCount: holders.length,
      titleHolder: q('#article-title .qy-bilingual-translation')?.textContent.trim() || '',
      titleText: textOf('#article-title'),
      inlineHolder: q('#inline-p .qy-bilingual-translation')?.textContent.trim() || '',
      inlineStrong: textOf('#inline-p strong'),
      inlineEm: textOf('#inline-p em'),
      inlineLink: textOf('#inline-p a'),
      inlineLinkHref: q('#inline-p a')?.getAttribute('href') || '',
      splitHolder: q('#split .qy-bilingual-translation')?.textContent.trim() || '',
      quoteHolder: q('#quote .qy-bilingual-translation')?.textContent.trim() || '',
      listHolders: q('#list')?.querySelectorAll('.qy-bilingual-translation').length || 0,
      tableHolders: q('#benefits')?.querySelectorAll('.qy-bilingual-translation').length || 0,
      asideHolder: q('.aside-note .qy-bilingual-translation')?.textContent.trim() || '',
      subscribeText: textOf('#subscribeBtn'),
      saveButtonText: textOf('#saveBtn'),
      subscribeHolderInside: q('#subscribeBtn .qy-bilingual-translation') !== null,
      saveHolderInside: q('#saveBtn .qy-bilingual-translation') !== null,
      codeText: textOf('#code'),
      codeHolderCount: q('#code')?.querySelectorAll('.qy-bilingual-translation').length || 0,
      hiddenText: textOf('#hidden'),
      hiddenHolderCount: q('#hidden')?.querySelectorAll('.qy-bilingual-translation').length || 0,
      notranslateText: textOf('#notranslate'),
      notranslateHolderCount: q('#notranslate')?.querySelectorAll('.qy-bilingual-translation').length || 0,
      commentPlaceholder: q('#comment')?.getAttribute('placeholder') || '',
      commentValue: q('#comment')?.value || '',
      lead: textOf('#lead'),
      headerText: textOf('.site-head-inner'),
      bodyHasOriginalTitle: document.body.innerText.includes('The Quiet Craft of Reading in a Second Language'),
      selectionHostCount: all('#qy-selection-root').length,
      holderSamples: holderParents.slice(0, 8)
    };
  })()`);
}

async function assertCleanOriginal(page) {
  const original = await readInventory(page);
  assert.equal(original.holderCount, 0, 'no bilingual holders should remain');
  assert.ok(original.titleText.startsWith('The Quiet Craft of Reading in a Second Language'));
  assert.equal(original.titleText, 'The Quiet Craft of Reading in a Second Language');
  assert.equal(original.subscribeText, 'Subscribe');
  assert.equal(original.saveButtonText, 'Save this article');
  assert.equal(original.inlineStrong, 'remarkably durable');
  assert.equal(original.inlineEm, 'living, breathing');
  assert.equal(original.inlineLink, 'steady reading habit');
  assert.equal(original.inlineLinkHref, '#practice');
  assert.equal(original.codeHolderCount, 0);
  assert.ok(original.codeText.includes('const attention = focus + patience;'));
  assert.equal(original.hiddenText, 'This hidden paragraph must never be extracted or translated.');
  assert.ok(original.notranslateText.startsWith('Lumen Journal · Brand names'));
  assert.equal(original.notranslateHolderCount, 0);
  assert.equal(original.commentPlaceholder, 'Add a reading note…');
}

async function main() {
  const worker = await ensureWorker();
  const demo = await ensureDemoClient();
  const page = demo.client;
  let tabId;
  const report = {};
  try {
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    tabId = await findDemoTab(worker);
    assert.ok(Number.isInteger(tabId), 'demo tab id should be found through content-script ping');
    report.tabId = tabId;
    report.environment = await pageEval(page, 'JSON.stringify({ua:navigator.userAgent,url:location.href,title:document.title})');
    console.log('Environment:', report.environment);

    // Return to a known original state first.
    await sendToDemo(worker, tabId, { type: 'QY_RESTORE_PAGE' });
    await assertCleanOriginal(page);
    await screenshot(page, 'demo-original.png');

    // 1) Full-page bilingual translation through the real extension pipeline.
    const bilingual = await translateAndWait(worker, tabId, { target: 'zh-Hans', mode: 'bilingual', provider: 'smart' });
    console.log('Bilingual final state:', bilingual);
    report.bilingualState = bilingual;
    assert.equal(bilingual.status, 'translated');
    assert.equal(bilingual.failedCount, 0);
    assert.ok(bilingual.translatedCount >= 20);
    const translated = await readInventory(page);
    report.bilingualInventory = translated;
    assert.ok(translated.holderCount >= 20, 'bilingual holders should be present');
    assert.ok(/[\u4e00-\u9fff]/.test(translated.titleHolder), 'title translation should contain Chinese');
    assert.ok(translated.titleText.startsWith('The Quiet Craft of Reading in a Second Language'), 'original heading should remain');
    assert.ok(/[\u4e00-\u9fff]/.test(translated.inlineHolder), 'paragraph translation should contain Chinese');
    assert.equal(translated.inlineStrong, 'remarkably durable', 'inline strong must remain intact');
    assert.equal(translated.inlineEm, 'living, breathing', 'inline em must remain intact');
    assert.equal(translated.inlineLinkHref, '#practice', 'inline link and href must remain intact');
    assert.ok(/[\u4e00-\u9fff]/.test(translated.splitHolder), 'multi-text-node paragraph should be translated');
    assert.ok(/[\u4e00-\u9fff]/.test(translated.quoteHolder));
    assert.equal(translated.listHolders, 3);
    assert.equal(translated.tableHolders, 12);
    assert.ok(/[\u4e00-\u9fff]/.test(translated.asideHolder));
    assert.equal(translated.subscribeHolderInside, false);
    assert.equal(translated.saveHolderInside, false);
    assert.ok(/[\u4e00-\u9fff]/.test(translated.subscribeText), 'button text should be translated in place');
    assert.ok(/[\u4e00-\u9fff]/.test(translated.saveButtonText), 'save button should be translated in place');
    assert.equal(translated.codeHolderCount, 0);
    assert.equal(translated.codeText, 'const attention = focus + patience;\nfor (const page of library) {\n  read(page);\n}');
    assert.equal(translated.hiddenText, 'This hidden paragraph must never be extracted or translated.');
    assert.equal(translated.notranslateText, 'Lumen Journal · Brand names and technical tokens such as LUMEN-2026 stay as they are.');
    assert.equal(translated.notranslateHolderCount, 0);
    assert.equal(translated.commentPlaceholder, 'Add a reading note…');
    assert.equal(translated.selectionHostCount, 0, 'selection UI should not open automatically');
    await screenshot(page, 'demo-bilingual.png');
    await screenshot(page, 'demo-bilingual-full.png', { fullPage: true });

    // 2) Restore original page.
    const restored = await sendToDemo(worker, tabId, { type: 'QY_RESTORE_PAGE' });
    console.log('Restored state:', restored);
    assert.equal(restored.status, 'idle');
    await assertCleanOriginal(page);

    // 3) Replace-only mode preserves inline elements and skips code/form fields.
    const replace = await translateAndWait(worker, tabId, { target: 'zh-Hans', mode: 'replace', provider: 'edge' });
    console.log('Replace final state:', replace);
    report.replaceState = replace;
    assert.equal(replace.status, 'translated');
    assert.equal(replace.failedCount, 0);
    const replaced = await readInventory(page);
    report.replaceInventory = replaced;
    assert.equal(replaced.holderCount, 0);
    assert.ok(/[\u4e00-\u9fff]/.test(replaced.titleText));
    assert.ok(/[\u4e00-\u9fff]/.test(replaced.inlineStrong));
    assert.ok(/[\u4e00-\u9fff]/.test(replaced.inlineEm));
    assert.ok(/[\u4e00-\u9fff]/.test(replaced.inlineLink));
    assert.equal(replaced.inlineLinkHref, '#practice');
    assert.ok(/[\u4e00-\u9fff]/.test(replaced.subscribeText));
    assert.ok(/[\u4e00-\u9fff]/.test(replaced.saveButtonText));
    assert.equal(replaced.codeHolderCount, 0);
    assert.equal(replaced.codeText, 'const attention = focus + patience;\nfor (const page of library) {\n  read(page);\n}');
    assert.equal(replaced.hiddenText, 'This hidden paragraph must never be extracted or translated.');
    assert.equal(replaced.notranslateHolderCount, 0);
    assert.ok(replaced.notranslateText.startsWith('Lumen Journal · Brand names'));
    assert.equal(replaced.commentPlaceholder, 'Add a reading note…');
    await screenshot(page, 'demo-replace.png');

    // 4) Restore, then exercise selection translation in the Shadow DOM UI.
    await sendToDemo(worker, tabId, { type: 'QY_RESTORE_PAGE' });
    await assertCleanOriginal(page);
    const selectionStart = await pageEval(page, `(() => {
      const el = document.querySelector('#inline-p');
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const node = walker.nextNode();
      const range = document.createRange();
      range.setStart(node, 0);
      range.setEnd(node, Math.min(node.nodeValue.length, 90));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      const rect = range.getBoundingClientRect();
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0, clientX: rect.right, clientY: rect.bottom }));
      return { text: sel.toString(), rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } };
    })()`);
    report.selectionStart = selectionStart;
    const triggerInfo = await waitFor(async function () {
      return pageEval(page, `(() => {
        const host = document.querySelector('#qy-selection-root');
        if (!host || !host.shadowRoot) return null;
        const trigger = host.shadowRoot.querySelector('.qy-trigger');
        if (!trigger || trigger.hidden) return null;
        return { text: trigger.textContent.trim(), left: trigger.style.left, top: trigger.style.top, visible: true };
      })()`);
    }, { timeoutMs: 5000 });
    console.log('Selection trigger:', triggerInfo);
    report.selectionTrigger = triggerInfo;
    assert.ok(triggerInfo.text.includes('翻译'));

    await pageEval(page, `(() => {
      const host = document.querySelector('#qy-selection-root');
      host.shadowRoot.querySelector('.qy-trigger').click();
      return true;
    })()`);
    const selectionResult = await waitFor(async function () {
      return pageEval(page, `(() => {
        const host = document.querySelector('#qy-selection-root');
        if (!host || !host.shadowRoot) return null;
        const root = host.shadowRoot;
        const panel = root.querySelector('.qy-panel');
        const loading = root.querySelector('.qy-loading');
        const result = root.querySelector('.qy-result-text');
        const error = root.querySelector('.qy-error-text');
        if (!panel || panel.hidden || !loading.hidden) return null;
        if (!result.hidden) return {
          translated: result.textContent.trim(),
          provider: root.querySelector('.qy-provider')?.textContent.trim() || '',
          width: panel.getBoundingClientRect().width,
          height: panel.getBoundingClientRect().height,
          left: panel.style.left,
          top: panel.style.top,
          copyDisabled: root.querySelector('.qy-copy').disabled,
          error: ''
        };
        if (!error.hidden) return { error: error.textContent.trim() };
        return null;
      })()`);
    }, { timeoutMs: 60000, intervalMs: 300 });
    console.log('Selection result:', selectionResult);
    report.selectionResult = selectionResult;
    assert.ok(!selectionResult.error, 'selection translation should succeed: ' + selectionResult.error);
    assert.ok(/[\u4e00-\u9fff]/.test(selectionResult.translated));
    assert.equal(selectionResult.copyDisabled, false);
    await screenshot(page, 'demo-selection.png');

    // Closing the panel is UI-only and must leave the page text intact.
    await pageEval(page, `(() => {
      const root = document.querySelector('#qy-selection-root').shadowRoot;
      root.querySelector('.qy-close').click();
      return true;
    })()`);
    const panelHidden = await pageEval(page, `(() => {
      const root = document.querySelector('#qy-selection-root').shadowRoot;
      return root.querySelector('.qy-panel').hidden && root.querySelector('.qy-trigger').hidden;
    })()`);
    assert.equal(panelHidden, true);
    await assertCleanOriginal(page);

    // 5) Missing AI credentials should produce a clear, non-destructive error state.
    await evaluate(worker, `(async () => {
      const stored = await chrome.storage.local.get(['qy_settings', 'qy_api_key']);
      await chrome.storage.local.set({
        qy_settings: Object.assign({}, stored.qy_settings, { provider: 'openai' }),
        qy_api_key: ''
      });
      return true;
    })()`);
    const errorState = await translateAndWait(worker, tabId, { target: 'zh-Hans', mode: 'bilingual', provider: 'openai' });
    console.log('OpenAI missing-key state:', errorState);
    report.errorState = errorState;
    assert.equal(errorState.status, 'error');
    assert.equal(errorState.error.code, 'CONFIG');
    assert.ok(errorState.error.message.includes('API Key'));
    const afterError = await readInventory(page);
    assert.equal(afterError.holderCount, 0, 'failed translation must not alter the page');
    await assertCleanOriginal(page);

    // 6) Selection trigger respects the per-site blocklist and the global switch.
    await evaluate(worker, `(async () => {
      const stored = await chrome.storage.local.get('qy_settings');
      await chrome.storage.local.set({ qy_settings: Object.assign({}, stored.qy_settings, {
        provider: 'smart', selectionEnabled: true, selectionBlocklist: ['127.0.0.1']
      }) });
      return true;
    })()`);
    const excludedState = await waitFor(async function () {
      const current = await sendToDemo(worker, tabId, { type: 'QY_GET_STATE' });
      return current.siteExcluded ? current : null;
    }, { timeoutMs: 5000, intervalMs: 100 });
    assert.equal(excludedState.siteExcluded, true);
    await pageEval(page, `(() => {
      window.getSelection().removeAllRanges();
      const walker = document.createTreeWalker(document.querySelector('#inline-p'), NodeFilter.SHOW_TEXT);
      const node = walker.nextNode();
      const range = document.createRange();
      range.setStart(node, 0);
      range.setEnd(node, Math.min(node.nodeValue.length, 40));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      const rect = range.getBoundingClientRect();
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: rect.right, clientY: rect.bottom }));
      return true;
    })()`);
    await sleep(220);
    const triggerVisibleWhenBlocked = await pageEval(page, `(() => {
      const root = document.querySelector('#qy-selection-root')?.shadowRoot;
      const trigger = root?.querySelector('.qy-trigger');
      return Boolean(trigger && !trigger.hidden);
    })()`);
    assert.equal(triggerVisibleWhenBlocked, false, 'blocklisted site must not show the selection trigger');

    await evaluate(worker, `(async () => {
      const stored = await chrome.storage.local.get('qy_settings');
      await chrome.storage.local.set({ qy_settings: Object.assign({}, stored.qy_settings, {
        selectionEnabled: false, selectionBlocklist: []
      }) });
      return true;
    })()`);
    const disabledState = await waitFor(async function () {
      const current = await sendToDemo(worker, tabId, { type: 'QY_GET_STATE' });
      return current.selectionEnabled === false && current.siteExcluded === false ? current : null;
    }, { timeoutMs: 5000, intervalMs: 100 });
    assert.equal(disabledState.selectionEnabled, false);
    await pageEval(page, `(() => {
      window.getSelection().removeAllRanges();
      const walker = document.createTreeWalker(document.querySelector('#inline-p'), NodeFilter.SHOW_TEXT);
      const node = walker.nextNode();
      const range = document.createRange();
      range.setStart(node, 0);
      range.setEnd(node, Math.min(node.nodeValue.length, 40));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      const rect = range.getBoundingClientRect();
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: rect.right, clientY: rect.bottom }));
      return true;
    })()`);
    await sleep(220);
    const triggerVisibleWhenDisabled = await pageEval(page, `(() => {
      const root = document.querySelector('#qy-selection-root')?.shadowRoot;
      const trigger = root?.querySelector('.qy-trigger');
      return Boolean(trigger && !trigger.hidden);
    })()`);
    assert.equal(triggerVisibleWhenDisabled, false, 'disabled selection mode must not show the selection trigger');
    await pageEval(page, `window.getSelection().removeAllRanges(); true`);

    // Restore the default smart provider for subsequent tests and manual inspection.
    await evaluate(worker, `(async () => {
      const stored = await chrome.storage.local.get('qy_settings');
      await chrome.storage.local.set({ qy_settings: Object.assign({}, stored.qy_settings, {
        provider: 'smart', selectionEnabled: true, selectionBlocklist: []
      }) });
      return true;
    })()`);
    await sendToDemo(worker, tabId, { type: 'QY_RESTORE_PAGE' });

    fs.mkdirSync(DOCS, { recursive: true });
    fs.writeFileSync(path.join(DOCS, 'e2e-360-report.json'), JSON.stringify(report, null, 2));
    console.log('E2E_360_PASS');
  } finally {
    page.close();
    worker.close();
  }
}

main().then(function () { process.exit(0); }).catch(function (error) { console.error(error); process.exit(1); });
