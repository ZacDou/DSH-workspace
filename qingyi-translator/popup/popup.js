(function () {
  'use strict';

  const QY = globalThis.QY;
  const $ = function (id) { return document.getElementById(id); };

  const els = {
    settingsBtn: $('settingsBtn'),
    stateChip: $('stateChip'),
    pageTitle: $('pageTitle'),
    pageHost: $('pageHost'),
    primaryBtn: $('primaryBtn'),
    primaryIcon: $('primaryIcon'),
    primaryLabel: $('primaryLabel'),
    progressWrap: $('progressWrap'),
    progressText: $('progressText'),
    progressTrack: $('progressTrack'),
    progressBar: $('progressBar'),
    successLine: $('successLine'),
    successText: $('successText'),
    retranslateBtn: $('retranslateBtn'),
    notice: $('notice'),
    noticeText: $('noticeText'),
    noticeAction: $('noticeAction'),
    targetSelect: $('targetSelect'),
    modeGroup: $('modeGroup'),
    providerSelect: $('providerSelect'),
    configHint: $('configHint'),
    configLink: $('configLink'),
    selectionDot: $('selectionDot'),
    selectionStatus: $('selectionStatus'),
    privacyBtn: $('privacyBtn'),
    liveRegion: $('liveRegion')
  };

  let settings = QY.mergeSettings(null);
  let activeTab = null;
  let pageState = { status: 'loading', progress: { done: 0, total: 0 } };
  let pollTimer = 0;
  let pollBusy = false;
  let busy = false;
  let configLoaded = false;
  let configStatus = { apiConfigured: false, apiHost: '', apiModel: '' };
  let lastLiveMessage = '';

  function populateSelects() {
    QY.LANGUAGES.forEach(function (lang) {
      const option = document.createElement('option');
      option.value = lang.code;
      option.textContent = lang.label;
      els.targetSelect.appendChild(option);
    });

    QY.PROVIDER_ORDER.forEach(function (id) {
      const meta = QY.PROVIDER_META[id];
      const option = document.createElement('option');
      option.value = id;
      let suffix = '';
      if (id === 'smart') suffix = '（推荐）';
      if (id === 'openai') suffix = '（OpenAI 兼容）';
      option.textContent = meta.label + suffix;
      els.providerSelect.appendChild(option);
    });
  }

  function readSettingsFromStorage() {
    return chrome.storage.local.get('qy_settings').then(function (stored) {
      settings = QY.mergeSettings(stored.qy_settings);
    }).catch(function () {
      settings = QY.mergeSettings(null);
    });
  }

  function saveSettings() {
    return chrome.storage.local.set({ qy_settings: settings }).catch(function () {});
  }

  function applySettingsToUI() {
    els.targetSelect.value = settings.target;
    els.providerSelect.value = settings.provider;
    els.modeGroup.querySelectorAll('.mode-option').forEach(function (button) {
      button.setAttribute('aria-pressed', button.dataset.mode === settings.mode ? 'true' : 'false');
    });
  }

  function isTranslatableUrl(url) {
    if (!url) return false;
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'file:';
    } catch (error) {
      return false;
    }
  }

  function pageHost(url) {
    if (!url) return '未知页面';
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'file:') return '本地文件';
      return parsed.hostname || '未知页面';
    } catch (error) {
      return '未知页面';
    }
  }

  function unsupportedMessage(url) {
    if (url && String(url).indexOf('file:') === 0) {
      return '无法读取本地文件。请在扩展详情中开启“允许访问文件网址”，然后刷新页面。';
    }
    return '浏览器内置页面、扩展商店等受保护页面不能翻译。请切换到普通网页后重试。';
  }

  async function pingTab(tabId) {
    try {
      const response = await chrome.tabs.sendMessage(tabId, { type: 'QY_PING' });
      return response && response.ok ? response : null;
    } catch (error) {
      return null;
    }
  }

  async function ensureContentScript(tabId) {
    if (await pingTab(tabId)) return true;
    try {
      await chrome.scripting.insertCSS({ target: { tabId: tabId }, files: ['content/content.css'] });
      await chrome.scripting.executeScript({
        target: { tabId: tabId },
        files: ['lib/constants.js', 'content/content.js']
      });
      return Boolean(await pingTab(tabId));
    } catch (error) {
      return false;
    }
  }

  async function refreshConfigStatus() {
    try {
      const response = await chrome.runtime.sendMessage({ type: 'QY_GET_CONFIG_STATUS' });
      if (response && response.ok) {
        configStatus = response;
        configLoaded = true;
      }
    } catch (error) {
      configLoaded = true;
    }
  }

  function needsApiConfig() {
    return configLoaded && settings.provider === 'openai' && !configStatus.apiConfigured;
  }

  function setPageInfo() {
    if (pageState.status === 'loading') {
      els.pageTitle.textContent = activeTab && activeTab.title ? activeTab.title : '正在读取页面…';
      els.pageHost.textContent = pageHost(activeTab && activeTab.url);
    } else {
      els.pageTitle.textContent = activeTab && activeTab.title ? activeTab.title : (activeTab ? pageHost(activeTab.url) : '当前页面');
      els.pageHost.textContent = pageHost(activeTab && activeTab.url);
    }
  }

  function announce(message) {
    if (!message || message === lastLiveMessage) return;
    lastLiveMessage = message;
    els.liveRegion.textContent = message;
  }

  function render() {
    const status = pageState.status || 'idle';
    const translating = status === 'translating';
    const unsupported = status === 'unsupported';
    const error = pageState.error || null;
    const controlsDisabled = translating || unsupported || status === 'loading' || busy;

    setPageInfo();

    let chipText = '待翻译';
    const chipMap = {
      loading: '读取中',
      translating: '翻译中',
      translated: '已翻译',
      error: '未完成',
      unsupported: '不可用'
    };
    if (status === 'translated' && error) chipText = '部分完成';
    else if (chipMap[status]) chipText = chipMap[status];
    els.stateChip.textContent = chipText;
    els.stateChip.dataset.status = status === 'idle' ? 'idle' : status;

    els.primaryBtn.disabled = false;
    let kind = 'translate';
    let label = error ? '重试翻译' : '翻译此页';
    let icon = '译';

    if (status === 'loading') {
      kind = 'loading';
      label = '正在读取…';
      icon = '…';
      els.primaryBtn.disabled = true;
    } else if (unsupported) {
      kind = 'disabled';
      label = '无法翻译此页';
      icon = '—';
      els.primaryBtn.disabled = true;
    } else if (translating) {
      kind = 'cancel';
      label = '停止翻译';
      icon = '■';
    } else if (status === 'translated') {
      kind = 'restore';
      label = '恢复原文';
      icon = '↩';
    } else if (needsApiConfig()) {
      kind = 'config';
      label = '配置翻译服务';
      icon = '⚙';
    }

    els.primaryBtn.dataset.kind = kind;
    els.primaryLabel.textContent = label;
    els.primaryIcon.textContent = icon;
    els.primaryBtn.setAttribute('aria-busy', translating ? 'true' : 'false');

    els.targetSelect.disabled = controlsDisabled;
    els.providerSelect.disabled = controlsDisabled;
    els.modeGroup.querySelectorAll('.mode-option').forEach(function (button) {
      button.disabled = controlsDisabled;
    });

    els.progressWrap.hidden = !translating;
    if (translating) {
      const done = pageState.progress && Number.isFinite(pageState.progress.done) ? pageState.progress.done : 0;
      const total = pageState.progress && Number.isFinite(pageState.progress.total) ? pageState.progress.total : 0;
      const percent = total > 0 ? Math.max(0, Math.min(100, Math.round((done / total) * 100))) : 0;
      els.progressText.textContent = total > 0 ? done + ' / ' + total + ' 段' : '正在准备文字…';
      els.progressBar.style.width = percent + '%';
      els.progressTrack.setAttribute('aria-valuenow', String(percent));
      els.progressTrack.setAttribute('aria-valuetext', total > 0 ? '已完成 ' + done + ' / ' + total + ' 段' : '正在准备文字');
    }

    const showSuccess = status === 'translated' && !error && Number(pageState.translatedCount) > 0;
    els.successLine.hidden = !showSuccess;
    if (showSuccess) {
      const provider = pageState.providerLabel ? ' · ' + pageState.providerLabel : '';
      els.successText.textContent = '已翻译 ' + pageState.translatedCount + ' 段' + provider;
      els.retranslateBtn.disabled = busy;
    }

    const showNotice = Boolean(error) && !translating && !showSuccess;
    els.notice.hidden = !showNotice;
    if (showNotice) {
      els.notice.dataset.type = status === 'translated' ? 'warning' : 'error';
      els.noticeText.textContent = error.message || '翻译失败，请稍后重试。';
      const actionCodes = ['CONFIG', 'AUTH', 'QUOTA', 'RATE_LIMIT', 'ALL_FAILED', 'SERVER', 'NETWORK', 'TIMEOUT', 'WORKER', 'INJECT', 'DISCONNECTED', 'UNKNOWN', 'HTTP'];
      const showAction = !unsupported && actionCodes.indexOf(error.code) !== -1;
      els.noticeAction.hidden = !showAction;
    }

    els.configHint.hidden = !(configLoaded && !unsupported && status !== 'loading' && settings.provider === 'openai' && !configStatus.apiConfigured);
    els.configHint.querySelector('span:nth-child(2)').textContent = configLoaded && configStatus.apiModel
      ? '尚未完成 AI 大模型配置（模型：' + configStatus.apiModel + '）。'
      : '尚未配置 AI 大模型。';

    if (!settings.selectionEnabled) {
      els.selectionStatus.textContent = '划词翻译已关闭';
      els.selectionDot.className = 'status-dot off';
    } else if (pageState.siteExcluded) {
      els.selectionStatus.textContent = '此网站已停用划词按钮';
      els.selectionDot.className = 'status-dot warn';
    } else {
      els.selectionStatus.textContent = '划词翻译已开启';
      els.selectionDot.className = 'status-dot';
    }
    els.selectionStatus.parentElement.title = pageState.siteExcluded
      ? '此网站位于“划词按钮停用网站”名单，仍可通过工具栏按钮翻译。'
      : '在网页中选中文字，点击浮出的“翻译”按钮即可。';

    if (status === 'translated' && !error) announce('翻译完成，共 ' + pageState.translatedCount + ' 段。');
    else if (status === 'error') announce('翻译未完成：' + (error ? error.message : '请稍后重试'));
    else if (unsupported) announce('当前页面无法翻译。');
  }

  function startPolling() {
    if (pollTimer || !activeTab || pageState.status !== 'translating') return;
    pollTimer = setInterval(pollPageState, 260);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = 0;
    }
  }

  async function pollPageState() {
    if (pollBusy || !activeTab) return;
    pollBusy = true;
    try {
      const fresh = await chrome.tabs.sendMessage(activeTab.id, { type: 'QY_GET_STATE' });
      if (fresh) {
        pageState = fresh;
        render();
        if (fresh.status !== 'translating') stopPolling();
      }
    } catch (error) {
      stopPolling();
      pageState = {
        status: 'error',
        progress: { done: 0, total: 0 },
        error: { message: '页面已刷新或关闭，翻译状态已丢失。请关闭弹窗后重新打开。', code: 'DISCONNECTED' }
      };
      render();
    } finally {
      pollBusy = false;
    }
  }

  function createOptionsTab(url, windowId) {
    const properties = { url: url, active: true };
    if (Number.isInteger(windowId)) properties.windowId = windowId;
    try {
      const pending = chrome.tabs.create(properties);
      if (pending && typeof pending.catch === 'function') {
        return pending.catch(function () {
          // The original window may have closed; omit windowId and let the
          // browser choose the popup's current window.
          if (Number.isInteger(windowId)) {
            try { return chrome.tabs.create({ url: url, active: true }).catch(function () {}); } catch (error) {}
          }
        });
      }
    } catch (error) {
      // Very old implementations without Promise support still create the tab.
    }
    return undefined;
  }

  function openOptions(hash) {
    const url = chrome.runtime.getURL('options/options.html' + (hash ? '#' + hash : ''));
    // runtime.openOptionsPage() may activate an existing settings tab in the
    // first window. Always create the settings tab in the popup's own window.
    const windowId = activeTab && Number.isInteger(activeTab.windowId) ? activeTab.windowId : null;
    createOptionsTab(url, windowId);
  }

  async function translatePage() {
    if (busy || !activeTab) return;
    if (needsApiConfig()) {
      openOptions('provider');
      return;
    }
    busy = true;
    render();
    try {
      await saveSettings();
      let response;
      try {
        response = await chrome.tabs.sendMessage(activeTab.id, {
          type: 'QY_TRANSLATE_PAGE',
          options: { target: settings.target, mode: settings.mode, provider: settings.provider }
        });
      } catch (firstError) {
        if (!(await ensureContentScript(activeTab.id))) throw firstError;
        response = await chrome.tabs.sendMessage(activeTab.id, {
          type: 'QY_TRANSLATE_PAGE',
          options: { target: settings.target, mode: settings.mode, provider: settings.provider }
        });
      }
      if (response && response.status) pageState = response;
    } catch (error) {
      pageState = {
        status: 'error',
        progress: { done: 0, total: 0 },
        error: { message: '无法连接当前页面，请刷新页面后重试。', code: 'INJECT' }
      };
    } finally {
      busy = false;
      render();
      if (pageState.status === 'translating') startPolling();
      else stopPolling();
    }
  }

  async function restorePage() {
    if (busy || !activeTab) return;
    busy = true;
    try {
      const response = await chrome.tabs.sendMessage(activeTab.id, { type: 'QY_RESTORE_PAGE' });
      if (response && response.status) {
        pageState = response;
      } else {
        pageState = { status: 'idle', progress: { done: 0, total: 0 } };
      }
    } catch (error) {
      pageState = { status: 'idle', progress: { done: 0, total: 0 } };
    } finally {
      busy = false;
      stopPolling();
      render();
    }
  }

  async function onPrimaryClick() {
    const kind = els.primaryBtn.dataset.kind;
    if (kind === 'config') {
      openOptions('provider');
    } else if (kind === 'translate') {
      await translatePage();
    } else if (kind === 'restore' || kind === 'cancel') {
      await restorePage();
    }
  }

  async function changeTargetOrMode(patch) {
    if (pageState.status === 'translating') {
      applySettingsToUI();
      return;
    }
    settings = Object.assign({}, settings, patch);
    applySettingsToUI();
    await saveSettings();
    render();
    if (pageState.status === 'translated') await translatePage();
  }

  async function onProviderChange() {
    if (pageState.status === 'translating') {
      applySettingsToUI();
      return;
    }
    settings = Object.assign({}, settings, { provider: els.providerSelect.value });
    await saveSettings();
    await refreshConfigStatus();
    render();
    if (pageState.status === 'translated' && !needsApiConfig()) await translatePage();
  }

  function bindEvents() {
    els.settingsBtn.addEventListener('click', function () { openOptions(''); });
    els.primaryBtn.addEventListener('click', function () { void onPrimaryClick(); });
    els.retranslateBtn.addEventListener('click', function () { void translatePage(); });
    els.noticeAction.addEventListener('click', function () { openOptions('provider'); });
    els.configLink.addEventListener('click', function () { openOptions('provider'); });
    els.privacyBtn.addEventListener('click', function () { openOptions('privacy'); });
    els.targetSelect.addEventListener('change', function () {
      void changeTargetOrMode({ target: els.targetSelect.value });
    });
    els.modeGroup.addEventListener('click', function (event) {
      const button = event.target.closest('.mode-option');
      if (!button || button.disabled || button.getAttribute('aria-pressed') === 'true') return;
      void changeTargetOrMode({ mode: button.dataset.mode });
    });
    els.providerSelect.addEventListener('change', function () { void onProviderChange(); });
  }

  async function init() {
    populateSelects();
    bindEvents();
    await readSettingsFromStorage();
    applySettingsToUI();
    await refreshConfigStatus();
    render();

    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      activeTab = tabs && tabs[0] ? tabs[0] : null;
    } catch (error) {
      activeTab = null;
    }

    // activeTab normally exposes url/title after a real toolbar click. If the
    // browser does not surface them (or the popup was opened programmatically),
    // fall back to the already-injected content script for the active page.
    if (activeTab && Number.isInteger(activeTab.id) && !isTranslatableUrl(activeTab.url)) {
      const info = await pingTab(activeTab.id);
      if (info && isTranslatableUrl(info.url)) {
        activeTab = Object.assign({}, activeTab, {
          url: info.url,
          title: activeTab.title || info.title || ''
        });
      }
    }

    if (!activeTab || !isTranslatableUrl(activeTab.url)) {
      pageState = {
        status: 'unsupported',
        progress: { done: 0, total: 0 },
        error: { message: unsupportedMessage(activeTab && activeTab.url), code: 'UNSUPPORTED' }
      };
      render();
      return;
    }

    const ready = await ensureContentScript(activeTab.id);
    if (!ready) {
      pageState = {
        status: 'unsupported',
        progress: { done: 0, total: 0 },
        error: { message: unsupportedMessage(activeTab.url), code: 'INJECT' }
      };
      render();
      return;
    }

    try {
      const fresh = await chrome.tabs.sendMessage(activeTab.id, { type: 'QY_GET_STATE' });
      if (fresh && fresh.status) pageState = fresh;
    } catch (error) {
      pageState = {
        status: 'error',
        progress: { done: 0, total: 0 },
        error: { message: '无法读取当前页面的翻译状态，请刷新页面后重试。', code: 'INJECT' }
      };
    }
    render();
    startPolling();
  }

  void init();
})();
