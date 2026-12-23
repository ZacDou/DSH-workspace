(function () {
  'use strict';

  const QY = globalThis.QY;
  const $ = function (id) { return document.getElementById(id); };

  const els = {
    providerGrid: $('providerGrid'),
    apiConfig: $('apiConfig'),
    apiEndpoint: $('apiEndpoint'),
    apiModel: $('apiModel'),
    apiKey: $('apiKey'),
    apiKeyToggle: $('apiKeyToggle'),
    saveApiBtn: $('saveApiBtn'),
    apiStatus: $('apiStatus'),
    optTarget: $('optTarget'),
    optMode: $('optMode'),
    optSelectionEnabled: $('optSelectionEnabled'),
    optBlocklist: $('optBlocklist'),
    savePrefsBtn: $('savePrefsBtn'),
    prefsStatus: $('prefsStatus'),
    shortcutBtn: $('shortcutBtn'),
    shortcutRows: Array.from(document.querySelectorAll('.shortcut-row[data-command]')),
    toast: $('toast')
  };

  const state = {
    settings: QY.mergeSettings(null),
    api: Object.assign({}, QY.DEFAULT_API),
    apiKey: '',
    savingApi: false
  };

  let toastTimer = 0;
  let shortcutRefreshSeq = 0;
  let shortcutRefreshTimer = 0;
  const manifestCommands = chrome.runtime.getManifest().commands || {};

  const DEFAULT_SHORTCUTS = {};
  Object.keys(manifestCommands).forEach(function (name) {
    const suggested = manifestCommands[name] && manifestCommands[name].suggested_key;
    if (suggested && typeof suggested.default === 'string' && suggested.default) {
      DEFAULT_SHORTCUTS[name] = suggested.default;
    }
  });

  const PRESETS = {
    deepseek: { endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    openai: { endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini' }
  };

  const PROVIDER_TAGS = {
    smart: { text: '推荐', className: 'tag-recommend' },
    edge: { text: '免费' },
    bilibili: { text: '免费' },
    mymemory: { text: '免费 · 有限额' },
    openai: { text: '自备 Key', className: 'tag-configure' }
  };

  function populateTargets() {
    QY.LANGUAGES.forEach(function (lang) {
      const option = document.createElement('option');
      option.value = lang.code;
      option.textContent = lang.label;
      els.optTarget.appendChild(option);
    });
  }

  function renderProviderCards() {
    els.providerGrid.textContent = '';
    QY.PROVIDER_ORDER.forEach(function (id) {
      const meta = QY.PROVIDER_META[id];
      const tagInfo = PROVIDER_TAGS[id] || { text: '' };

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'provider-card provider-' + id;
      button.dataset.provider = id;
      button.setAttribute('role', 'radio');
      button.setAttribute('aria-checked', state.settings.provider === id ? 'true' : 'false');

      const logo = document.createElement('span');
      logo.className = 'provider-logo';
      logo.dataset.provider = id;
      logo.setAttribute('aria-hidden', 'true');
      logo.textContent = meta.badge;

      const copy = document.createElement('span');
      copy.className = 'provider-copy';
      const title = document.createElement('span');
      title.className = 'provider-title';
      const strong = document.createElement('strong');
      strong.textContent = meta.label;
      title.appendChild(strong);
      if (tagInfo.text) {
        const tag = document.createElement('span');
        tag.className = 'provider-tag' + (tagInfo.className ? ' ' + tagInfo.className : '');
        tag.textContent = tagInfo.text;
        title.appendChild(tag);
      }
      const desc = document.createElement('span');
      desc.className = 'provider-desc';
      desc.textContent = meta.description;
      copy.appendChild(title);
      copy.appendChild(desc);

      const check = document.createElement('span');
      check.className = 'provider-check';
      check.setAttribute('aria-hidden', 'true');

      button.appendChild(logo);
      button.appendChild(copy);
      button.appendChild(check);
      button.addEventListener('click', function () { void selectProvider(id); });
      els.providerGrid.appendChild(button);
    });
  }

  function updateProviderSelection() {
    els.providerGrid.querySelectorAll('.provider-card').forEach(function (card) {
      card.setAttribute('aria-checked', card.dataset.provider === state.settings.provider ? 'true' : 'false');
    });
    els.apiConfig.hidden = state.settings.provider !== 'openai';
  }

  function showToast(message, type) {
    els.toast.textContent = message;
    els.toast.dataset.type = type || 'success';
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { els.toast.hidden = true; }, 2600);
  }

  function setStatus(element, text, type) {
    element.textContent = text || '';
    element.hidden = !text;
    if (type) element.dataset.type = type;
    else delete element.dataset.type;
  }

  async function loadState() {
    try {
      const stored = await chrome.storage.local.get(['qy_settings', 'qy_api_settings', 'qy_api_key']);
      state.settings = QY.mergeSettings(stored.qy_settings);
      state.api = Object.assign({}, QY.DEFAULT_API, stored.qy_api_settings || {});
      state.apiKey = typeof stored.qy_api_key === 'string' ? stored.qy_api_key : '';
    } catch (error) {
      state.settings = QY.mergeSettings(null);
      state.api = Object.assign({}, QY.DEFAULT_API);
      state.apiKey = '';
    }
  }

  function applyStateToForm() {
    updateProviderSelection();
    els.apiEndpoint.value = state.api.endpoint || '';
    els.apiModel.value = state.api.model || '';
    els.apiKey.value = state.apiKey;
    els.optTarget.value = state.settings.target;
    els.optMode.value = state.settings.mode;
    els.optSelectionEnabled.checked = state.settings.selectionEnabled;
    els.optBlocklist.value = state.settings.selectionBlocklist.join('\n');
  }

  async function persistSettings() {
    state.settings = QY.mergeSettings(state.settings);
    await chrome.storage.local.set({ qy_settings: state.settings }).catch(function () {});
  }

  async function selectProvider(id) {
    if (!QY.PROVIDER_META[id] || state.settings.provider === id) {
      updateProviderSelection();
      return;
    }
    state.settings.provider = id;
    updateProviderSelection();
    await persistSettings();
    setStatus(els.apiStatus, '', '');
    showToast('翻译服务已切换为“' + QY.PROVIDER_META[id].label + '”');
    if (id === 'openai') {
      setTimeout(function () {
        els.apiConfig.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, 80);
    }
  }

  function apiOriginPattern(endpoint) {
    const normalized = QY.providerInternals.normalizeChatEndpoint(endpoint);
    let url;
    try {
      url = new URL(normalized);
    } catch (error) {
      throw new Error('API 地址格式不正确，请检查后重试。');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error('API 地址必须以 https:// 或 http:// 开头。');
    }
    if (url.protocol === 'http:' && !QY.providerInternals.isLocalHost(url.hostname)) {
      throw new Error('为保证 API Key 安全，远程接口必须使用 HTTPS。');
    }
    return url.origin + '/*';
  }

  function readApiPayload() {
    return {
      endpoint: els.apiEndpoint.value.trim(),
      model: els.apiModel.value.trim(),
      key: els.apiKey.value.trim()
    };
  }

  function validateApiPayload(payload) {
    if (!payload.endpoint) throw new Error('请填写 API 地址。');
    const originPattern = apiOriginPattern(payload.endpoint);
    if (!payload.model) throw new Error('请填写模型名称。');
    if (!payload.key) throw new Error('请填写 API Key。');
    return { originPattern: originPattern };
  }

  function setApiBusy(working) {
    state.savingApi = working;
    els.saveApiBtn.disabled = working;
    els.saveApiBtn.textContent = working ? '正在测试…' : '保存并测试连接';
  }

  async function saveAndTestApi(payload) {
    setApiBusy(true);
    setStatus(els.apiStatus, '正在保存并测试连接…', 'info');
    try {
      state.settings.provider = 'openai';
      state.api = { endpoint: payload.endpoint, model: payload.model };
      state.apiKey = payload.key;
      await chrome.storage.local.set({
        qy_settings: QY.mergeSettings(state.settings),
        qy_api_settings: state.api,
        qy_api_key: state.apiKey
      });
      updateProviderSelection();

      let response = null;
      try {
        response = await chrome.runtime.sendMessage({
          type: 'QY_TEST_PROVIDER',
          provider: 'openai',
          target: QY.getLanguage(els.optTarget.value) ? els.optTarget.value : state.settings.target,
          config: { endpoint: payload.endpoint, model: payload.model, apiKey: payload.key }
        });
      } catch (error) {
        response = { ok: false, error: { message: '扩展后台暂时不可用，请关闭设置页后重试。' } };
      }

      if (response && response.ok) {
        const sample = String(response.translation || '').replace(/\s+/g, ' ').slice(0, 56);
        setStatus(els.apiStatus, '连接成功' + (sample ? '：“' + sample + '”' : ''), 'success');
        showToast('AI 大模型已保存，连接测试成功');
      } else {
        const message = response && response.error && response.error.message ? response.error.message : '请稍后重试。';
        setStatus(els.apiStatus, '已保存，但测试失败：' + message, 'error');
        showToast('配置已保存，但连接测试未通过', 'error');
      }
    } catch (error) {
      setStatus(els.apiStatus, '保存失败：' + (error && error.message ? error.message : '请稍后重试。'), 'error');
    } finally {
      setApiBusy(false);
    }
  }

  function onSaveApiClick() {
    if (state.savingApi) return;
    let payload;
    let validation;
    try {
      payload = readApiPayload();
      validation = validateApiPayload(payload);
    } catch (error) {
      setStatus(els.apiStatus, error.message, 'error');
      return;
    }

    setStatus(els.apiStatus, '正在请求访问接口域名的权限…', 'info');
    let permissionPromise;
    try {
      permissionPromise = chrome.permissions.request({ origins: [validation.originPattern] });
    } catch (error) {
      setStatus(els.apiStatus, '无法请求接口域名权限：' + (error && error.message ? error.message : '请稍后重试。'), 'error');
      return;
    }

    Promise.resolve(permissionPromise).then(function (granted) {
      if (!granted) {
        setStatus(els.apiStatus, '未获得访问该接口域名的授权，配置没有保存。', 'error');
        return;
      }
      return saveAndTestApi(payload);
    }).catch(function (error) {
      setApiBusy(false);
      setStatus(els.apiStatus, '权限请求失败：' + (error && error.message ? error.message : '请稍后重试。'), 'error');
    });
  }

  async function onSavePreferences() {
    const target = QY.getLanguage(els.optTarget.value) ? els.optTarget.value : QY.DEFAULT_SETTINGS.target;
    const mode = els.optMode.value === 'replace' ? 'replace' : 'bilingual';
    const blocklist = QY.parseBlocklist(els.optBlocklist.value);
    state.settings = QY.mergeSettings(Object.assign({}, state.settings, {
      target: target,
      mode: mode,
      selectionEnabled: els.optSelectionEnabled.checked,
      selectionBlocklist: blocklist
    }));
    els.optBlocklist.value = blocklist.join('\n');
    try {
      await chrome.storage.local.set({ qy_settings: state.settings });
      setStatus(els.prefsStatus, '已保存，新的默认设置会在下次翻译时生效。', 'success');
      showToast('偏好设置已保存');
    } catch (error) {
      setStatus(els.prefsStatus, '保存失败，请稍后重试。', 'error');
      showToast('保存失败，请稍后重试', 'error');
    }
  }

  function makeKeycap(token) {
    const keycap = document.createElement('kbd');
    keycap.textContent = token;
    return keycap;
  }

  function renderShortcuts(commandsByName) {
    els.shortcutRows.forEach(function (row) {
      const commandName = row.dataset.command;
      const keys = row.querySelector('.shortcut-keys');
      const defaultHint = row.querySelector('.shortcut-default');
      const defaultShortcut = DEFAULT_SHORTCUTS[commandName] || '';
      const command = commandsByName ? commandsByName[commandName] : null;
      const shortcut = command && typeof command.shortcut === 'string' ? command.shortcut.trim() : '';

      keys.textContent = '';
      if (!commandsByName) {
        const error = document.createElement('span');
        error.className = 'shortcut-unset';
        error.textContent = '读取失败';
        keys.appendChild(error);
        keys.dataset.state = 'error';
        keys.setAttribute('aria-label', '无法读取当前快捷键');
        row.dataset.shortcutState = 'error';
      } else if (shortcut) {
        const tokens = shortcut.split('+').map(function (token) { return token.trim(); }).filter(Boolean);
        tokens.forEach(function (token, index) {
          if (index > 0) {
            const plus = document.createElement('span');
            plus.className = 'shortcut-plus';
            plus.setAttribute('aria-hidden', 'true');
            plus.textContent = '+';
            keys.appendChild(plus);
          }
          keys.appendChild(makeKeycap(token));
        });
        keys.dataset.state = 'set';
        keys.setAttribute('aria-label', '当前快捷键：' + tokens.join(' + '));
        row.dataset.shortcutState = 'set';
      } else {
        const unset = document.createElement('span');
        unset.className = 'shortcut-unset';
        unset.textContent = '未设置';
        keys.appendChild(unset);
        keys.dataset.state = 'unset';
        keys.setAttribute('aria-label', '当前未设置快捷键');
        row.dataset.shortcutState = 'unset';
      }

      if (defaultHint) {
        const showDefault = Boolean(defaultShortcut && (!shortcut || shortcut.toUpperCase() !== defaultShortcut.toUpperCase()));
        defaultHint.hidden = !showDefault;
        defaultHint.textContent = showDefault ? '默认：' + defaultShortcut : '';
      }
    });
  }

  async function refreshShortcuts() {
    const seq = ++shortcutRefreshSeq;
    let commands;
    try {
      commands = await chrome.commands.getAll();
    } catch (error) {
      if (seq === shortcutRefreshSeq) renderShortcuts(null);
      return;
    }
    if (seq !== shortcutRefreshSeq) return;
    const byName = {};
    (Array.isArray(commands) ? commands : []).forEach(function (command) {
      if (command && command.name) byName[command.name] = command;
    });
    renderShortcuts(byName);
  }

  function scheduleShortcutRefresh() {
    clearTimeout(shortcutRefreshTimer);
    shortcutRefreshTimer = setTimeout(function () { void refreshShortcuts(); }, 80);
  }

  function bindEvents() {
    els.saveApiBtn.addEventListener('click', onSaveApiClick);
    els.apiKeyToggle.addEventListener('click', function () {
      const showing = els.apiKey.type === 'text';
      els.apiKey.type = showing ? 'password' : 'text';
      els.apiKeyToggle.textContent = showing ? '显示' : '隐藏';
      els.apiKeyToggle.setAttribute('aria-label', showing ? '显示 API Key' : '隐藏 API Key');
    });
    document.querySelectorAll('.preset-btn').forEach(function (button) {
      button.addEventListener('click', function () {
        const preset = PRESETS[button.dataset.preset];
        if (!preset) return;
        els.apiEndpoint.value = preset.endpoint;
        els.apiModel.value = preset.model;
        els.apiKey.focus();
        showToast('已填入 ' + button.textContent.trim() + ' 的接口地址，请填写 API Key 后测试');
      });
    });
    els.savePrefsBtn.addEventListener('click', function () { void onSavePreferences(); });
    els.optSelectionEnabled.addEventListener('change', function () {
      setStatus(els.prefsStatus, '有尚未保存的更改。', 'info');
    });
    els.optTarget.addEventListener('change', function () {
      setStatus(els.prefsStatus, '有尚未保存的更改。', 'info');
    });
    els.optMode.addEventListener('change', function () {
      setStatus(els.prefsStatus, '有尚未保存的更改。', 'info');
    });
    els.optBlocklist.addEventListener('input', function () {
      setStatus(els.prefsStatus, '有尚未保存的更改。', 'info');
    });
    els.shortcutBtn.addEventListener('click', function () {
      try {
        chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }).catch(function () {});
      } catch (error) {
        showToast('请在浏览器地址栏打开 chrome://extensions/shortcuts', 'error');
      }
    });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') scheduleShortcutRefresh();
    });
    window.addEventListener('focus', scheduleShortcutRefresh);
    window.addEventListener('pageshow', scheduleShortcutRefresh);
  }

  function setupNavigation() {
    const links = Array.from(document.querySelectorAll('.nav-link'));
    const sections = links.map(function (link) { return document.querySelector(link.getAttribute('href')); })
      .filter(Boolean);

    function setActive(id) {
      links.forEach(function (link) {
        link.classList.toggle('is-active', link.getAttribute('href') === '#' + id);
      });
    }

    links.forEach(function (link) {
      link.addEventListener('click', function () { setActive(link.getAttribute('href').slice(1)); });
    });

    if (location.hash) {
      const initial = location.hash.slice(1);
      if (sections.some(function (section) { return section.id === initial; })) setActive(initial);
    }

    if ('IntersectionObserver' in window) {
      const observer = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) setActive(entry.target.id);
        });
      }, { rootMargin: '-18% 0px -68% 0px', threshold: 0 });
      sections.forEach(function (section) { observer.observe(section); });
    }
  }

  async function init() {
    document.querySelectorAll('.js-version').forEach(function (el) { el.textContent = QY.VERSION; });
    populateTargets();
    bindEvents();
    setupNavigation();
    await loadState();
    renderProviderCards();
    applyStateToForm();
    updateProviderSelection();
    void refreshShortcuts();
  }

  void init();
})();
