importScripts('lib/constants.js', 'lib/translate-service.js');

const QY = globalThis.QY;
const STORAGE_SETTINGS = 'qy_settings';
const STORAGE_API = 'qy_api_settings';
const STORAGE_API_KEY = 'qy_api_key';
const BADGE_COLOR = '#2563EB';
const BILIBILI_ORIGIN_RULE_ID = 2300001;
let bilibiliOriginRulePromise = null;

function withLastError(callback) {
  try {
    callback();
  } catch (error) {
    // The tab may already be gone; badge errors are non-critical.
  }
}

function setBadge(tabId, text) {
  if (!Number.isInteger(tabId)) return;
  withLastError(function () {
    chrome.action.setBadgeText({ tabId: tabId, text: text }, function () { void chrome.runtime.lastError; });
    if (text) {
      chrome.action.setBadgeBackgroundColor({ tabId: tabId, color: BADGE_COLOR }, function () { void chrome.runtime.lastError; });
    }
  });
}

async function ensureInitialStorage() {
  const stored = await chrome.storage.local.get([STORAGE_SETTINGS, STORAGE_API, STORAGE_API_KEY]);
  const updates = {};
  updates[STORAGE_SETTINGS] = QY.mergeSettings(stored[STORAGE_SETTINGS]);
  updates[STORAGE_API] = Object.assign({}, QY.DEFAULT_API, stored[STORAGE_API] || {});
  if (typeof stored[STORAGE_API_KEY] !== 'string') updates[STORAGE_API_KEY] = '';
  await chrome.storage.local.set(updates);
}

async function readConfig() {
  const stored = await chrome.storage.local.get([STORAGE_SETTINGS, STORAGE_API, STORAGE_API_KEY]);
  const settings = QY.mergeSettings(stored[STORAGE_SETTINGS]);
  settings.api = Object.assign({}, QY.DEFAULT_API, stored[STORAGE_API] || {});
  settings.apiKey = typeof stored[STORAGE_API_KEY] === 'string' ? stored[STORAGE_API_KEY] : '';
  return settings;
}

// Bilibili's gateway rejects any request carrying an extension Origin with
// HTTP 412. Remove only that header from this extension's own requests to the
// exact translation endpoint; ordinary web pages and other domains are not
// affected. The rule uses the extension ID as its initiator scope.
function ensureBilibiliOriginRule() {
  if (bilibiliOriginRulePromise) return bilibiliOriginRulePromise;
  bilibiliOriginRulePromise = (async function () {
    const dnr = chrome.declarativeNetRequest;
    if (!dnr || typeof dnr.updateDynamicRules !== 'function') {
      throw new Error('declarativeNetRequest is unavailable');
    }
    const rule = {
      id: BILIBILI_ORIGIN_RULE_ID,
      priority: 2,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [{ header: 'Origin', operation: 'remove' }]
      },
      condition: {
        regexFilter: '^https?://index-translate\\.bilibili\\.com(?::[0-9]+)?/',
        initiatorDomains: [chrome.runtime.id],
        resourceTypes: ['xmlhttprequest']
      }
    };
    await dnr.updateDynamicRules({
      removeRuleIds: [BILIBILI_ORIGIN_RULE_ID],
      addRules: [rule]
    });
  })();
  bilibiliOriginRulePromise = bilibiliOriginRulePromise.catch(function (error) {
    bilibiliOriginRulePromise = null;
    throw error;
  });
  return bilibiliOriginRulePromise;
}

void ensureBilibiliOriginRule().catch(function () {});

function registerContextMenus() {
  chrome.contextMenus.removeAll(function () {
    void chrome.runtime.lastError;
    chrome.contextMenus.create({
      id: 'qy-translate-page',
      title: '用「轻译」翻译此页面',
      contexts: ['page']
    }, function () { void chrome.runtime.lastError; });
    chrome.contextMenus.create({
      id: 'qy-translate-selection',
      title: '用「轻译」翻译所选文字',
      contexts: ['selection']
    }, function () { void chrome.runtime.lastError; });
  });
}

chrome.runtime.onInstalled.addListener(function () {
  ensureInitialStorage().catch(function () {});
  registerContextMenus();
});

chrome.runtime.onStartup.addListener(function () {
  registerContextMenus();
});

async function pingTab(tabId) {
  try {
    const result = await chrome.tabs.sendMessage(tabId, { type: 'QY_PING' });
    return Boolean(result && result.ok);
  } catch (error) {
    return false;
  }
}

async function ensureContentScript(tabId) {
  if (await pingTab(tabId)) return true;
  try {
    await chrome.scripting.insertCSS({
      target: { tabId: tabId },
      files: ['content/content.css']
    });
    await chrome.scripting.executeScript({
      target: { tabId: tabId },
      files: ['lib/constants.js', 'content/content.js']
    });
    return await pingTab(tabId);
  } catch (error) {
    return false;
  }
}

async function sendPageAction(tabId, command) {
  const injected = await ensureContentScript(tabId);
  if (!injected) {
    setBadge(tabId, '!');
    setTimeout(function () { setBadge(tabId, ''); }, 2200);
    return;
  }

  try {
    if (command === 'translate') {
      const config = await readConfig();
      await chrome.tabs.sendMessage(tabId, {
        type: 'QY_TRANSLATE_PAGE',
        options: {
          target: config.target,
          mode: config.mode,
          provider: config.provider
        }
      });
    } else if (command === 'restore') {
      await chrome.tabs.sendMessage(tabId, { type: 'QY_RESTORE_PAGE' });
    }
  } catch (error) {
    // The page may have navigated or become restricted between checks.
  }
}

chrome.contextMenus.onClicked.addListener(function (info, tab) {
  if (!tab || !Number.isInteger(tab.id)) return;
  if (info.menuItemId === 'qy-translate-page') {
    sendPageAction(tab.id, 'translate').catch(function () {});
  } else if (info.menuItemId === 'qy-translate-selection') {
    const text = String(info.selectionText || '').trim();
    if (!text) return;
    ensureContentScript(tab.id).then(function (ok) {
      if (!ok) return;
      return chrome.tabs.sendMessage(tab.id, { type: 'QY_SHOW_SELECTION', text: text });
    }).catch(function () {});
  }
});

async function getCommandTargetTab() {
  // 360 can return the first window for `tabs.query({lastFocusedWindow:true})`
  // even after a new window is focused. `windows.getAll()` reports the correct
  // focused flag, so choose the active tab from that window explicitly.
  try {
    const windows = await chrome.windows.getAll({ populate: true });
    const candidates = windows.filter(function (item) { return item && Array.isArray(item.tabs); });
    const focusedWindow = candidates.find(function (item) { return item.focused; });
    if (focusedWindow) {
      const activeTab = focusedWindow.tabs.find(function (tab) { return tab.active; });
      if (activeTab && Number.isInteger(activeTab.id)) return activeTab;
    }
  } catch (error) {
    // Fall through to the browser's last-focused query.
  }

  try {
    const lastFocused = await chrome.windows.getLastFocused({ populate: true });
    if (lastFocused && Array.isArray(lastFocused.tabs)) {
      const activeTab = lastFocused.tabs.find(function (tab) { return tab.active; });
      if (activeTab && Number.isInteger(activeTab.id)) return activeTab;
    }
  } catch (error) {
    // Fall through to the legacy query.
  }

  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tabs && tabs[0] ? tabs[0] : null;
  } catch (error) {
    return null;
  }
}

chrome.commands.onCommand.addListener(function (command) {
  if (command !== 'translate-page' && command !== 'restore-page') return;
  getCommandTargetTab().then(function (tab) {
    if (!tab || !Number.isInteger(tab.id)) return;
    return sendPageAction(tab.id, command === 'translate-page' ? 'translate' : 'restore');
  }).catch(function () {});
});

chrome.tabs.onUpdated.addListener(function (tabId, changeInfo) {
  if (changeInfo.status === 'loading') setBadge(tabId, '');
});

function normalizeServiceError(raw) {
  if (raw instanceof QY.ProviderError) return raw;
  return new QY.ProviderError(
    raw && typeof raw.message === 'string' && raw.message
      ? raw.message
      : '翻译失败，请稍后重试。',
    { code: 'UNKNOWN', fatal: true }
  );
}

async function assertApiPermissionFor(config) {
  const endpoint = QY.providerInternals.normalizeChatEndpoint(config.api.endpoint);
  let origin;
  try {
    const parsed = new URL(endpoint);
    origin = parsed.origin + '/*';
  } catch (error) {
    throw new QY.ProviderError('AI 接口地址格式不正确，请在设置中检查。', {
      code: 'CONFIG', fatal: true
    });
  }
  const granted = await chrome.permissions.contains({ origins: [origin] });
  if (!granted) {
    throw new QY.ProviderError('尚未授权访问该 AI 接口地址。请打开扩展设置，点击“保存并测试”完成授权。', {
      code: 'CONFIG', fatal: true
    });
  }
}

function publicError(error) {
  return {
    message: error && error.message ? error.message : '翻译失败，请稍后重试。',
    code: error && error.code ? error.code : 'UNKNOWN',
    fatal: Boolean(error && error.fatal)
  };
}

async function handleTranslateBatch(message) {
  try {
    const config = await readConfig();
    // Give a missing key/model error before asking about the optional host
    // permission. The service adapter produces the precise configuration message.
    if (config.provider === 'openai' && String(config.apiKey || '').trim() && String(config.api.model || '').trim()) {
      await assertApiPermissionFor(config);
    }

    if (config.provider === 'bilibili' || config.provider === 'smart') {
      try {
        await ensureBilibiliOriginRule();
      } catch (error) {
        if (config.provider === 'bilibili') {
          return {
            ok: false,
            error: {
              message: '哔哩哔哩翻译需要浏览器支持网络请求头兼容规则。请重新加载最新版扩展，或改用“智能免费”和其他翻译服务。',
              code: 'CONFIG',
              fatal: true
            }
          };
        }
      }
    }

    const result = await QY.translateBatch(message.texts, message.target, config);
    return {
      ok: true,
      translations: result.translations,
      provider: result.provider,
      providerLabel: result.providerLabel,
      detected: result.detected || null
    };
  } catch (raw) {
    const error = normalizeServiceError(raw);
    console.warn('[轻译] 翻译请求失败：' + error.code);
    return { ok: false, error: publicError(error) };
  }
}

function isTrustedExtensionPage(sender) {
  if (!sender || sender.id !== chrome.runtime.id || typeof sender.url !== 'string') return false;
  // Options pages normally live in a tab, so check the URL instead of
  // assuming that trusted extension pages have no tab. Content scripts report
  // the web page URL here and are therefore rejected.
  return sender.url.startsWith(chrome.runtime.getURL('')) && (sender.frameId == null || sender.frameId === 0);
}

async function handleTestProvider(message, sender) {
  if (!isTrustedExtensionPage(sender)) {
    return { ok: false, error: { message: '无权执行此测试。', code: 'FORBIDDEN', fatal: true } };
  }

  try {
    const config = await readConfig();
    const provider = QY.PROVIDER_META[message.provider] ? message.provider : 'edge';
    const target = QY.getLanguage(message.target) ? message.target : config.target;
    const override = message.config && typeof message.config === 'object' ? message.config : {};

    if (provider === 'openai' || override.endpoint || override.model || override.apiKey != null) {
      config.api = {
        endpoint: override.endpoint != null ? String(override.endpoint) : config.api.endpoint,
        model: override.model != null ? String(override.model) : config.api.model
      };
      config.apiKey = override.apiKey != null ? String(override.apiKey) : config.apiKey;
    }

    if (provider === 'openai') await assertApiPermissionFor(config);
    if (provider === 'bilibili') {
      try {
        await ensureBilibiliOriginRule();
      } catch (error) {
        throw new QY.ProviderError('哔哩哔哩翻译需要浏览器支持网络请求头兼容规则。请重新加载最新版扩展，或换一个翻译服务。', {
          code: 'CONFIG', fatal: true
        });
      }
    }

    const result = await QY.testProvider(provider, target, config);
    return {
      ok: true,
      translation: result.translations[0],
      provider: result.provider,
      providerLabel: result.providerLabel
    };
  } catch (raw) {
    return { ok: false, error: publicError(normalizeServiceError(raw)) };
  }
}

async function handleConfigStatus() {
  const config = await readConfig();
  let apiHost = '';
  try { apiHost = new URL(config.api.endpoint).host; } catch (error) { apiHost = ''; }
  return {
    ok: true,
    provider: config.provider,
    apiConfigured: Boolean(String(config.apiKey || '').trim() && String(config.api.model || '').trim() && apiHost),
    apiHost: apiHost,
    apiModel: config.api.model
  };
}

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || typeof message.type !== 'string' || message.type.indexOf('QY_') !== 0) return;

  if (message.type === 'QY_TRANSLATE_BATCH') {
    handleTranslateBatch(message).then(sendResponse).catch(function () {
      sendResponse({ ok: false, error: { message: '翻译失败，请稍后重试。', code: 'UNKNOWN', fatal: true } });
    });
    return true;
  }

  if (message.type === 'QY_TEST_PROVIDER') {
    handleTestProvider(message, sender).then(sendResponse).catch(function () {
      sendResponse({ ok: false, error: { message: '测试失败，请稍后重试。', code: 'UNKNOWN', fatal: true } });
    });
    return true;
  }

  if (message.type === 'QY_GET_CONFIG_STATUS') {
    handleConfigStatus().then(sendResponse).catch(function () {
      sendResponse({ ok: false, apiConfigured: false });
    });
    return true;
  }

  if (message.type === 'QY_BADGE') {
    if (sender && sender.tab && Number.isInteger(sender.tab.id)) {
      const text = message.text === '译' || message.text === '…' ? message.text : '';
      setBadge(sender.tab.id, text);
    }
    return;
  }
});
