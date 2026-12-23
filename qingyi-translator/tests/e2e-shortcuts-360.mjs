import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { targets, connect, evaluate, waitFor } from './cdp-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DOCS = path.join(ROOT, 'docs', 'screenshots');
const PORT = Number(process.env.QY_CDP_PORT || 9337);
const EXT_ID = 'bkmfoalacjpckmblokfimgjfgljmekog';
const OPTIONS_URL = 'chrome-extension://' + EXT_ID + '/options/options.html';
const SHORTCUTS_URL = 'chrome://extensions/shortcuts';
const sleep = function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };

async function getTarget(urlPart) {
  const list = await targets(PORT);
  return list.find(function (t) { return t.type === 'page' && t.url.includes(urlPart); }) || null;
}

async function openIfMissing(url) {
  let target = await getTarget(url);
  if (target) return target;
  const response = await fetch('http://127.0.0.1:' + PORT + '/json/new?' + encodeURIComponent(url), { method: 'PUT' });
  target = await response.json();
  await sleep(1200);
  return target;
}

function findShortcutExpression(descriptionPart, action) {
  return `(() => {
    const manager = document.querySelector('extensions-manager').shadowRoot;
    const shortcuts = manager.querySelector('extensions-keyboard-shortcuts');
    const item = Array.from(shortcuts.shadowRoot.querySelectorAll('cr-shortcut-input')).find(function (el) {
      return (el.getAttribute('input-aria-label') || '').includes(${JSON.stringify(descriptionPart)});
    });
    if (!item) return { found: false };
    const crInput = item.shadowRoot.querySelector('cr-input');
    const input = crInput.shadowRoot.querySelector('input');
    ${action}
  })()`;
}

async function readShortcutItem(client, descriptionPart) {
  return evaluate(client, findShortcutExpression(descriptionPart, `
    return {
      found: true,
      value: input.value,
      readonly: input.readOnly,
      placeholder: input.placeholder,
      error: crInput.shadowRoot.querySelector('#error').textContent,
      clearDisabled: item.shadowRoot.querySelector('#clear').disabled
    };
  `));
}

async function clearShortcut(shortcutsClient, descriptionPart) {
  await shortcutsClient.send('Page.bringToFront');
  await sleep(300);
  const before = await readShortcutItem(shortcutsClient, descriptionPart);
  if (!before.found) throw new Error('Shortcut input not found: ' + descriptionPart);
  if (before.clearDisabled) return before;
  await evaluate(shortcutsClient, findShortcutExpression(descriptionPart, `
    item.shadowRoot.querySelector('#clear').click();
    return true;
  `));
  await sleep(350);
  const after = await readShortcutItem(shortcutsClient, descriptionPart);
  assert.equal(after.clearDisabled, true, 'shortcut should be clear after clicking the clear button');
  return after;
}

async function assignShortcut(shortcutsClient, descriptionPart, key, code, virtualKeyCode, modifiers) {
  await shortcutsClient.send('Page.bringToFront');
  await sleep(300);
  const before = await readShortcutItem(shortcutsClient, descriptionPart);
  if (!before.found) throw new Error('Shortcut input not found: ' + descriptionPart);
  if (before.readonly) {
    await evaluate(shortcutsClient, findShortcutExpression(descriptionPart, `
      item.shadowRoot.querySelector('#edit').click();
      return true;
    `));
    await sleep(250);
  }
  await shortcutsClient.send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: key, code: code,
    windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode, modifiers: modifiers
  });
  await shortcutsClient.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: key, code: code,
    windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode, modifiers: modifiers
  });
  await sleep(380);
  const after = await readShortcutItem(shortcutsClient, descriptionPart);
  assert.equal(after.readonly, true, 'shortcut input should finish editing');
  assert.equal(after.error, '', 'shortcut assignment should not report a conflict');
  return after;
}

async function readOptionsRows(optionsClient) {
  return evaluate(optionsClient, `(() => Array.from(document.querySelectorAll('.shortcut-row')).map(function (row) {
    return {
      command: row.dataset.command,
      state: row.dataset.shortcutState,
      keys: Array.from(row.querySelectorAll('.shortcut-keys kbd')).map(function (k) { return k.textContent; }),
      label: row.querySelector('.shortcut-keys').getAttribute('aria-label'),
      text: row.querySelector('.shortcut-keys').innerText.replace(/\\s+/g, ' ').trim(),
      defaultHint: row.querySelector('.shortcut-default').hidden ? '' : row.querySelector('.shortcut-default').textContent
    };
  }))()`);
}

async function returnToOptions(optionsClient) {
  await optionsClient.send('Page.bringToFront');
  await sleep(450);
}

async function waitOptions(optionsClient, predicate, timeoutMs) {
  return waitFor(async function () {
    const rows = await readOptionsRows(optionsClient);
    return predicate(rows) ? rows : null;
  }, { timeoutMs: timeoutMs || 5000, intervalMs: 120 });
}

async function screenshotOptions(optionsClient, filename, options) {
  const opts = options || {};
  await evaluate(optionsClient, `window.scrollTo(0, 0); true`);
  await sleep(200);
  fs.mkdirSync(DOCS, { recursive: true });
  let clip;
  if (opts.section) {
    clip = await evaluate(optionsClient, `(() => {
      const rect = document.querySelector(${JSON.stringify(opts.section)}).getBoundingClientRect();
      const pad = 10;
      return { x: Math.max(0, rect.left + scrollX - pad), y: Math.max(0, rect.top + scrollY - pad), width: rect.width + pad * 2, height: rect.height + pad * 2, scale: 1 };
    })()`);
  } else {
    const metrics = await optionsClient.send('Page.getLayoutMetrics');
    const size = metrics.cssContentSize || metrics.contentSize;
    clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 };
  }
  const result = await optionsClient.send('Page.captureScreenshot', {
    format: 'png', fromSurface: true, captureBeyondViewport: true, clip: clip
  });
  fs.writeFileSync(path.join(DOCS, filename), Buffer.from(result.data, 'base64'));
  console.log('screenshot:', filename, clip.width + 'x' + Math.round(clip.height));
}

async function main() {
  const optionsTarget = await openIfMissing(OPTIONS_URL);
  const shortcutsTarget = await openIfMissing(SHORTCUTS_URL);
  const options = await connect(optionsTarget.webSocketDebuggerUrl);
  const shortcuts = await connect(shortcutsTarget.webSocketDebuggerUrl);
  const report = {};
  try {
    await options.send('Page.enable');
    await options.send('Runtime.enable');
    await options.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await shortcuts.send('Page.enable');
    await shortcuts.send('Runtime.enable');
    await waitFor(async function () {
      return evaluate(options, `document.querySelectorAll('.shortcut-row').length === 2 && document.querySelectorAll('.shortcut-keys .shortcut-placeholder').length === 0`);
    }, { timeoutMs: 8000, intervalMs: 150 });

    // A. Start from no assigned shortcuts.
    await clearShortcut(shortcuts, '翻译当前页面 / 重新翻译');
    await clearShortcut(shortcuts, '恢复当前页面的原文');
    await returnToOptions(options);
    let rows = await waitOptions(options, function (r) {
      return r.length === 2 && r.every(function (x) { return x.state === 'unset'; });
    });
    assert.deepEqual(rows.map(function (r) { return r.text; }), ['未设置', '未设置']);
    assert.deepEqual(rows.map(function (r) { return r.defaultHint; }), ['默认：Alt+Shift+T', '默认：Alt+Shift+R']);
    report.unset = rows;

    // B. Real browser changes: both commands get custom shortcuts.
    await assignShortcut(shortcuts, '翻译当前页面 / 重新翻译', 'Y', 'KeyY', 89, 9);
    await assignShortcut(shortcuts, '恢复当前页面的原文', 'U', 'KeyU', 85, 9);
    await returnToOptions(options);
    rows = await waitOptions(options, function (r) {
      return r[0].keys.join('+') === 'Alt+Shift+Y' && r[1].keys.join('+') === 'Alt+Shift+U' && r.every(function (x) { return x.state === 'set'; });
    });
    assert.deepEqual(rows.map(function (r) { return r.defaultHint; }), ['默认：Alt+Shift+T', '默认：Alt+Shift+R']);
    assert.equal(rows[0].label, '当前快捷键：Alt + Shift + Y');
    report.custom = rows;
    await screenshotOptions(options, 'options-shortcuts-custom.png', { section: '#shortcuts' });

    // C. Clearing one shortcut updates only that row and keeps the other custom value.
    await clearShortcut(shortcuts, '翻译当前页面 / 重新翻译');
    await returnToOptions(options);
    rows = await waitOptions(options, function (r) {
      return r[0].state === 'unset' && r[1].keys.join('+') === 'Alt+Shift+U';
    });
    assert.equal(rows[0].defaultHint, '默认：Alt+Shift+T');
    assert.equal(rows[1].defaultHint, '默认：Alt+Shift+R');
    report.oneCleared = rows;
    await clearShortcut(shortcuts, '恢复当前页面的原文');
    await returnToOptions(options);
    rows = await waitOptions(options, function (r) { return r.every(function (x) { return x.state === 'unset'; }); });
    report.bothCleared = rows;

    // D. Assign the manifest defaults: default hints disappear because actual == default.
    await assignShortcut(shortcuts, '翻译当前页面 / 重新翻译', 'T', 'KeyT', 84, 9);
    await assignShortcut(shortcuts, '恢复当前页面的原文', 'R', 'KeyR', 82, 9);
    await returnToOptions(options);
    rows = await waitOptions(options, function (r) {
      return r[0].keys.join('+') === 'Alt+Shift+T' && r[1].keys.join('+') === 'Alt+Shift+R' && r.every(function (x) { return x.state === 'set' && !x.defaultHint; });
    });
    report.defaultsAssigned = rows;
    await screenshotOptions(options, 'options.png');
    fs.mkdirSync(DOCS, { recursive: true });
    fs.writeFileSync(path.join(DOCS, 'e2e-shortcuts-report.json'), JSON.stringify(report, null, 2));
    console.log('E2E_SHORTCUTS_360_PASS');
  } finally {
    options.close();
    shortcuts.close();
  }
}

main().then(function () { process.exit(0); }).catch(function (error) { console.error(error); process.exit(1); });
