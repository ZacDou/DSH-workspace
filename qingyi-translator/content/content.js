(function () {
  'use strict';

  if (globalThis.__QINGYI_CONTENT_READY__) return;
  globalThis.__QINGYI_CONTENT_READY__ = true;

  const QY = globalThis.QY;
  if (!QY) return;

  const SKIP_SELECTOR = [
    'script', 'style', 'noscript', 'template', 'code', 'pre', 'kbd', 'samp',
    'svg', 'math', 'canvas', 'iframe', 'object', 'embed',
    'textarea', 'input', 'select', 'option', 'optgroup',
    '[contenteditable]:not([contenteditable="false"])',
    '[translate="no"]', '.notranslate', '[aria-hidden="true"]',
    '.qy-bilingual-translation', '[data-qy-ignore]', '#qy-selection-root'
  ].join(',');

  const INTERACTIVE_SELECTOR = [
    'button', 'a', 'label', 'summary', 'option',
    '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]',
    '[role="checkbox"]', '[role="radio"]', '[role="switch"]'
  ].join(',');

  const BLOCKED_APPEND_DISPLAYS = new Set([
    'flex', 'inline-flex', 'grid', 'inline-grid', 'contents', 'table', 'inline-table',
    'table-row', 'table-row-group', 'table-header-group', 'table-footer-group',
    'table-column', 'table-column-group', 'ruby', 'ruby-base', 'ruby-text'
  ]);

  const state = {
    settings: QY.mergeSettings(null),
    status: 'idle',
    target: QY.DEFAULT_SETTINGS.target,
    mode: QY.DEFAULT_SETTINGS.mode,
    providerChoice: QY.DEFAULT_SETTINGS.provider,
    limits: QY.getProviderLimits(QY.DEFAULT_SETTINGS.provider),
    provider: null,
    providerLabel: null,
    error: null,
    work: null,
    runToken: 0,
    translatedCount: 0,
    failedCount: 0,
    totalCount: 0,
    progress: { done: 0, total: 0 }
  };

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  async function refreshSettings() {
    try {
      const stored = await chrome.storage.local.get('qy_settings');
      state.settings = QY.mergeSettings(stored.qy_settings);
      if (state.status === 'idle' || state.status === 'error') {
        state.target = state.settings.target;
        state.mode = state.settings.mode;
        state.providerChoice = state.settings.provider;
      }
      if (!state.settings.selectionEnabled) hideAllSelectionUI();
    } catch (error) {
      // Keep safe defaults if storage is temporarily unavailable.
    }
  }

  chrome.storage.onChanged.addListener(function (changes, areaName) {
    if (areaName !== 'local' || !changes.qy_settings) return;
    state.settings = QY.mergeSettings(changes.qy_settings.newValue);
    if (state.status === 'idle' || state.status === 'error') {
      state.target = state.settings.target;
      state.mode = state.settings.mode;
      state.providerChoice = state.settings.provider;
    }
    if (!state.settings.selectionEnabled) hideAllSelectionUI();
  });

  function isCurrentSiteExcluded() {
    return QY.isHostExcluded(location.hostname, state.settings.selectionBlocklist);
  }

  function sendBadge(text) {
    try {
      chrome.runtime.sendMessage({ type: 'QY_BADGE', text: text }).catch(function () {});
    } catch (error) {
      // Extension context may have been invalidated after a reload.
    }
  }

  function getPublicState() {
    return {
      status: state.status,
      progress: { done: state.progress.done, total: state.progress.total },
      target: state.target,
      mode: state.mode,
      provider: state.provider,
      providerLabel: state.providerLabel,
      error: state.error ? { message: state.error.message, code: state.error.code } : null,
      translatedCount: state.translatedCount,
      failedCount: state.failedCount,
      totalCount: state.totalCount,
      siteExcluded: isCurrentSiteExcluded(),
      selectionEnabled: state.settings.selectionEnabled
    };
  }

  // ---------------------------------------------------------------------------
  // Page text extraction and translation
  // ---------------------------------------------------------------------------

  function textNodeIsVisible(node, getStyle) {
    const parent = node.parentElement;
    if (!parent) return false;
    const style = getStyle(parent);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    if (style.opacity === '0') return false;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = range.getClientRects();
    for (let i = 0; i < rects.length; i += 1) {
      if (rects[i].width > 0 && rects[i].height > 0) return true;
    }
    return false;
  }

  function findBlockElement(element, getStyle) {
    let current = element;
    while (current && current.nodeType === Node.ELEMENT_NODE) {
      const display = getStyle(current).display;
      if (display !== 'inline' && display !== 'contents') return current;
      current = current.parentElement;
    }
    return document.body;
  }

  function composePlainText(parts) {
    if (!parts.length) return '';
    let combined = parts[0].original;
    for (let i = 1; i < parts.length; i += 1) {
      const prev = parts[i - 1];
      const next = parts[i];
      const boundariesHaveSpace = /\s$/.test(prev.original) || /^\s/.test(next.original);
      if (!boundariesHaveSpace) {
        let separator = '';
        try {
          const range = document.createRange();
          range.setStartAfter(prev.node);
          range.setEndBefore(next.node);
          const fragment = range.cloneContents();
          if (fragment.querySelector && fragment.querySelector('br')) separator = '\n';
          else if (/\s/.test(fragment.textContent || '')) separator = ' ';
        } catch (error) {
          separator = '';
        }
        combined += separator;
      }
      combined += next.original;
    }
    return combined
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function canAppendBilingual(block) {
    if (!block || !block.isConnected) return false;
    if (block === document.body || block === document.documentElement) return false;
    if (block.closest(INTERACTIVE_SELECTOR)) return false;
    const display = getComputedStyle(block).display;
    if (!display || BLOCKED_APPEND_DISPLAYS.has(display)) return false;
    return true;
  }

  function makeUnit(entry, text, tag, units, tasks) {
    const chunks = QY.splitTextForLimit(text, state.limits.itemChars);
    const unitIndex = units.length;
    const unit = { chunks: chunks, taskKeys: [], tag: tag };
    chunks.forEach(function (chunk, chunkIndex) {
      const key = entry.id + ':' + tag + ':' + unitIndex + ':' + chunkIndex;
      unit.taskKeys.push(key);
      tasks.push({ key: key, text: chunk });
    });
    units.push(unit);
    return unit;
  }

  function collectEntries(mode) {
    const blockMap = new Map();
    const styleCache = new WeakMap();
    const skipCache = new WeakMap();

    function getStyle(element) {
      let style = styleCache.get(element);
      if (!style) {
        style = getComputedStyle(element);
        styleCache.set(element, style);
      }
      return style;
    }

    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    let textNode;
    while ((textNode = walker.nextNode())) {
      const raw = textNode.nodeValue;
      if (!raw || !raw.trim()) continue;
      const parent = textNode.parentElement;
      if (!parent) continue;

      let skipped = skipCache.get(parent);
      if (skipped === undefined) {
        skipped = Boolean(parent.closest(SKIP_SELECTOR));
        skipCache.set(parent, skipped);
      }
      if (skipped) continue;
      if (!/\p{L}/u.test(raw)) continue;

      const leading = raw.match(/^\s*/)[0];
      const trailing = raw.match(/\s*$/)[0];
      const core = raw.slice(leading.length, raw.length - trailing.length);
      if (!core || !/\p{L}/u.test(core)) continue;
      if (!textNodeIsVisible(textNode, getStyle)) continue;

      const block = findBlockElement(parent, getStyle);
      if (!block || !block.isConnected) continue;
      let parts = blockMap.get(block);
      if (!parts) {
        parts = [];
        blockMap.set(block, parts);
      }
      parts.push({
        node: textNode,
        original: raw,
        leading: leading,
        trailing: trailing,
        core: core,
        applied: false,
        appliedValue: null
      });
    }

    const entries = [];
    const tasks = [];
    let id = 0;

    for (const pair of blockMap.entries()) {
      const block = pair[0];
      const parts = pair[1];
      if (!parts.length || !parts.some(function (part) { return /\p{L}/u.test(part.core); })) continue;
      id += 1;
      const entry = {
        id: id,
        block: block,
        parts: parts,
        kind: '',
        units: [],
        fallbackUnits: null,
        holder: null,
        applied: false,
        failed: false
      };

      if (mode === 'bilingual' && canAppendBilingual(block)) {
        entry.kind = 'append';
        makeUnit(entry, composePlainText(parts), 'p', entry.units, tasks);
      } else if (parts.length === 1) {
        entry.kind = 'replace-single';
        makeUnit(entry, parts[0].core, 'p', entry.units, tasks);
      } else {
        const marked = QY.formatMarkedText(parts.map(function (part) { return part.core; }));
        if (marked.length <= state.limits.itemChars) {
          entry.kind = 'replace-marked';
          makeUnit(entry, marked, 'p', entry.units, tasks);
        } else {
          entry.kind = 'replace-per-part';
          parts.forEach(function (part) {
            makeUnit(entry, part.core, 'p', entry.units, tasks);
          });
        }
      }

      if (!entry.units.length || entry.units.every(function (unit) { return !unit.chunks.length; })) continue;
      entries.push(entry);
    }

    return { entries: entries, tasks: tasks };
  }

  function restoreOriginals() {
    const work = state.work;
    if (!work) return;
    work.entries.forEach(function (entry) {
      if (entry.holder && entry.holder.isConnected) entry.holder.remove();
      entry.holder = null;
      entry.parts.forEach(function (part) {
        if (part.applied && part.node.isConnected && part.node.nodeValue === part.appliedValue) {
          part.node.nodeValue = part.original;
        }
        part.applied = false;
        part.appliedValue = null;
      });
    });
  }

  function unitsComplete(work, units) {
    return units.every(function (unit) {
      return unit.taskKeys.every(function (key) { return work.results.has(key); });
    });
  }

  function joinUnit(work, unit) {
    return QY.joinTranslatedChunks(unit.taskKeys.map(function (key) { return work.results.get(key); }), state.target);
  }

  function partsUnchanged(entry) {
    return entry.parts.every(function (part) {
      return part.node.isConnected && part.node.nodeValue === part.original;
    });
  }

  function applyParts(entry, cores) {
    if (!Array.isArray(cores) || cores.length !== entry.parts.length) return false;
    if (cores.some(function (core) { return typeof core !== 'string' || !core.trim(); })) return false;
    if (!partsUnchanged(entry)) return false;
    entry.parts.forEach(function (part, index) {
      const value = part.leading + String(cores[index]).trim() + part.trailing;
      part.node.nodeValue = value;
      part.appliedValue = value;
      part.applied = true;
    });
    return true;
  }

  function applyAppend(entry, translated) {
    const text = String(translated == null ? '' : translated).trim();
    if (!text || !partsUnchanged(entry)) return false;
    const holder = document.createElement('span');
    holder.className = 'qy-bilingual-translation';
    holder.setAttribute('translate', 'no');
    holder.setAttribute('lang', state.target);
    holder.setAttribute('dir', 'auto');
    holder.textContent = text;
    entry.block.appendChild(holder);
    entry.holder = holder;
    return true;
  }

  function finalizePrimary(work) {
    const fallbackTasks = [];
    work.entries.forEach(function (entry) {
      if (entry.applied || entry.failed) return;
      if (!unitsComplete(work, entry.units)) {
        entry.failed = true;
        return;
      }

      if (entry.kind === 'append') {
        if (applyAppend(entry, joinUnit(work, entry.units[0]))) entry.applied = true;
        else entry.failed = true;
        return;
      }

      if (entry.kind === 'replace-single') {
        if (applyParts(entry, [joinUnit(work, entry.units[0])])) entry.applied = true;
        else entry.failed = true;
        return;
      }

      if (entry.kind === 'replace-per-part') {
        const outputs = entry.units.map(function (unit) { return joinUnit(work, unit); });
        if (applyParts(entry, outputs)) entry.applied = true;
        else entry.failed = true;
        return;
      }

      if (entry.kind === 'replace-marked') {
        const parsed = QY.parseMarkedText(joinUnit(work, entry.units[0]), entry.parts.length);
        if (parsed) {
          if (applyParts(entry, parsed)) entry.applied = true;
          else entry.failed = true;
          return;
        }
        if (work.abort) {
          entry.failed = true;
          return;
        }
        entry.fallbackUnits = [];
        entry.parts.forEach(function (part, index) {
          makeUnit(entry, part.core, 'f' + index, entry.fallbackUnits, fallbackTasks);
        });
        if (!entry.fallbackUnits.length) entry.failed = true;
      }
    });
    return fallbackTasks;
  }

  function finalizeFallback(work) {
    work.entries.forEach(function (entry) {
      if (entry.applied || entry.failed || !entry.fallbackUnits) return;
      if (!unitsComplete(work, entry.fallbackUnits)) {
        entry.failed = true;
        return;
      }
      const outputs = entry.fallbackUnits.map(function (unit) { return joinUnit(work, unit); });
      if (applyParts(entry, outputs)) entry.applied = true;
      else entry.failed = true;
    });
  }

  function finishWork(work, token) {
    if (token !== state.runToken || state.work !== work) return;
    const applied = work.entries.filter(function (entry) { return entry.applied; }).length;
    const failed = work.entries.length - applied;
    const firstError = work.errors.length ? work.errors[0] : null;

    state.translatedCount = applied;
    state.failedCount = failed;
    state.totalCount = work.entries.length;
    state.provider = work.lastProvider;
    state.providerLabel = work.lastProviderLabel;
    state.progress = {
      done: Math.min(work.done, work.totalTasks),
      total: work.totalTasks
    };

    if (applied > 0 && failed === 0) {
      state.status = 'translated';
      state.error = null;
      sendBadge('译');
    } else if (applied > 0) {
      state.status = 'translated';
      const reason = firstError && firstError.message ? firstError.message : '部分内容已发生变化，可点击重试。';
      state.error = {
        message: '已翻译 ' + applied + ' 段，另有 ' + failed + ' 段未完成。' + reason,
        code: firstError && firstError.code ? firstError.code : 'PARTIAL'
      };
      sendBadge('译');
    } else {
      state.status = 'error';
      state.error = {
        message: firstError && firstError.message ? firstError.message : '翻译失败，请稍后重试。',
        code: firstError && firstError.code ? firstError.code : 'FAILED'
      };
      sendBadge('');
    }
  }

  async function runTasks(tasks, token, work) {
    if (!tasks.length) return;
    const taskByKey = new Map();
    tasks.forEach(function (task) { taskByKey.set(task.key, task); });
    const batches = QY.planBatches(tasks.map(function (task) {
      return { key: task.key, text: task.text };
    }), { maxChars: state.limits.batchChars, maxItems: state.limits.batchItems });

    let nextBatch = 0;
    const maxWorkers = Math.min(
      state.providerChoice === 'edge' || state.providerChoice === 'smart' ? 3 : 2,
      batches.length
    );

    async function worker() {
      while (nextBatch < batches.length) {
        if (token !== state.runToken || state.work !== work || work.abort) return;
        const batch = batches[nextBatch];
        nextBatch += 1;
        if (!batch) return;

        let response = null;
        try {
          response = await chrome.runtime.sendMessage({
            type: 'QY_TRANSLATE_BATCH',
            texts: batch.map(function (item) { return item.text; }),
            target: state.target
          });
        } catch (error) {
          response = {
            ok: false,
            error: {
              message: '扩展后台暂时不可用，请关闭并重新打开扩展后再试。',
              code: 'WORKER',
              fatal: true
            }
          };
        }

        if (token !== state.runToken || state.work !== work) return;

        if (response && response.ok && Array.isArray(response.translations) &&
            response.translations.length === batch.length &&
            response.translations.every(function (text) { return typeof text === 'string' && text.trim(); })) {
          batch.forEach(function (item, index) {
            work.results.set(item.key, response.translations[index]);
            work.done += 1;
          });
          work.lastProvider = response.provider || work.lastProvider;
          work.lastProviderLabel = response.providerLabel || work.lastProviderLabel;
          state.provider = work.lastProvider;
          state.providerLabel = work.lastProviderLabel;
        } else {
          const rawError = response && response.error ? response.error : {};
          const error = {
            message: rawError.message || '翻译失败，请稍后重试。',
            code: rawError.code || 'FAILED',
            fatal: Boolean(rawError.fatal)
          };
          batch.forEach(function (item) {
            work.failedKeys.add(item.key);
            work.done += 1;
          });
          if (work.errors.length < 5) work.errors.push(error);
          if (error.fatal) work.abort = true;
        }

        state.progress = {
          done: Math.min(work.done, work.totalTasks),
          total: work.totalTasks
        };
      }
    }

    await Promise.all(Array.from({ length: maxWorkers }, function () { return worker(); }));
  }

  async function runWork(token) {
    const work = state.work;
    if (!work) return;
    await runTasks(work.tasks, token, work);
    if (token !== state.runToken || state.work !== work) return;

    const fallbackTasks = finalizePrimary(work);
    if (token !== state.runToken || state.work !== work) return;

    if (fallbackTasks.length && !work.abort) {
      work.totalTasks += fallbackTasks.length;
      state.progress = { done: work.done, total: work.totalTasks };
      await runTasks(fallbackTasks, token, work);
      if (token !== state.runToken || state.work !== work) return;
      finalizeFallback(work);
    } else {
      finalizeFallback(work);
    }

    finishWork(work, token);
  }

  function handleRunCrash(raw, token) {
    if (token !== state.runToken || !state.work) return;
    const work = state.work;
    work.abort = true;
    if (!work.errors.length) {
      work.errors.push({ message: '翻译过程出现异常，请重试。', code: 'INTERNAL', fatal: true });
    }
    finishWork(work, token);
  }

  function startTranslation(options) {
    const opts = options || {};
    const lang = QY.getLanguage(opts.target || state.settings.target) ||
      QY.getLanguage(state.settings.target) || QY.LANGUAGES[0];
    const mode = opts.mode === 'replace' ? 'replace' : 'bilingual';
    const provider = QY.PROVIDER_META[opts.provider || state.settings.provider]
      ? (opts.provider || state.settings.provider)
      : 'smart';

    const token = state.runToken + 1;
    state.runToken = token;
    restoreOriginals();
    state.work = null;
    hideAllSelectionUI();

    state.target = lang.code;
    state.mode = mode;
    state.providerChoice = provider;
    state.limits = QY.getProviderLimits(provider);
    state.provider = null;
    state.providerLabel = null;
    state.error = null;
    state.status = 'translating';
    state.translatedCount = 0;
    state.failedCount = 0;
    state.totalCount = 0;
    state.progress = { done: 0, total: 0 };

    let collected;
    try {
      collected = collectEntries(mode);
    } catch (raw) {
      state.status = 'error';
      state.error = { message: '读取页面文字时出现异常，请刷新页面后重试。', code: 'COLLECT' };
      sendBadge('');
      return getPublicState();
    }

    if (!collected.entries.length || !collected.tasks.length) {
      state.status = 'error';
      state.error = { message: '没有找到可翻译的正文文字。', code: 'NO_TEXT' };
      sendBadge('');
      return getPublicState();
    }

    const work = {
      entries: collected.entries,
      tasks: collected.tasks,
      results: new Map(),
      failedKeys: new Set(),
      errors: [],
      done: 0,
      totalTasks: collected.tasks.length,
      abort: false,
      lastProvider: null,
      lastProviderLabel: null
    };

    state.work = work;
    state.totalCount = work.entries.length;
    state.progress = { done: 0, total: work.totalTasks };
    sendBadge('…');
    runWork(token).catch(function (raw) { handleRunCrash(raw, token); });
    return getPublicState();
  }

  function restorePage() {
    state.runToken += 1;
    restoreOriginals();
    state.work = null;
    state.status = 'idle';
    state.error = null;
    state.provider = null;
    state.providerLabel = null;
    state.translatedCount = 0;
    state.failedCount = 0;
    state.totalCount = 0;
    state.progress = { done: 0, total: 0 };
    state.target = state.settings.target;
    state.mode = state.settings.mode;
    state.providerChoice = state.settings.provider;
    sendBadge('');
    return getPublicState();
  }

  // ---------------------------------------------------------------------------
  // Selection translation UI (isolated in Shadow DOM)
  // ---------------------------------------------------------------------------

  const SELECTION_STYLES = `
    :host { all: initial; color-scheme: light; }
    *, *::before, *::after { box-sizing: border-box; }
    [hidden] { display: none !important; }
    .qy-trigger {
      position: fixed; display: flex; align-items: center; gap: 6px; height: 36px;
      padding: 0 13px 0 7px; border: 1px solid rgba(255,255,255,.26); border-radius: 999px;
      background: linear-gradient(135deg, #2563eb 0%, #0891b2 100%); color: #fff;
      box-shadow: 0 9px 24px rgba(37,99,235,.32), 0 2px 6px rgba(15,23,42,.18);
      font: 600 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
      letter-spacing: .02em; cursor: pointer; pointer-events: auto; user-select: none;
      transition: transform .14s ease, box-shadow .14s ease, filter .14s ease;
    }
    .qy-trigger:hover { transform: translateY(-1px); filter: brightness(1.04); box-shadow: 0 12px 28px rgba(37,99,235,.4), 0 2px 8px rgba(15,23,42,.2); }
    .qy-trigger:active { transform: translateY(0); }
    .qy-trigger:focus-visible { outline: 3px solid rgba(37,99,235,.35); outline-offset: 2px; }
    .qy-trigger-mark {
      display: grid; place-items: center; width: 24px; height: 24px; border-radius: 50%;
      background: rgba(255,255,255,.18); font-size: 14px; font-weight: 700;
    }
    .qy-panel {
      position: fixed; display: flex; flex-direction: column; overflow: hidden;
      width: min(372px, calc(100vw - 24px)); max-height: min(72vh, 560px);
      border: 1px solid rgba(207,218,238,.95); border-radius: 18px; background: #fff;
      color: #172033; box-shadow: 0 26px 68px rgba(15,23,42,.24), 0 5px 16px rgba(15,23,42,.08);
      font: 13px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
      text-align: left; pointer-events: auto; animation: qy-pop-in .17s ease-out;
    }
    .qy-head {
      display: flex; align-items: center; justify-content: space-between; flex: 0 0 auto;
      padding: 12px 12px 10px 14px; background:
        radial-gradient(120% 150% at 0% 0%, rgba(219,234,254,.95) 0%, rgba(255,255,255,0) 62%),
        linear-gradient(135deg, #ffffff 0%, #f8fbff 100%);
      border-bottom: 1px solid #edf1f7;
    }
    .qy-brand { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .qy-logo {
      display: grid; place-items: center; width: 26px; height: 26px; border-radius: 8px;
      color: #fff; background: linear-gradient(135deg, #2563eb 0%, #0e9fbf 100%);
      font-size: 15px; font-weight: 700; box-shadow: 0 3px 8px rgba(37,99,235,.23);
    }
    .qy-brandname { font-size: 14px; font-weight: 700; letter-spacing: .05em; color: #13213a; }
    .qy-tag {
      padding: 2px 7px; border-radius: 999px; background: #eef4ff; color: #3b5bdb;
      font-size: 10px; font-weight: 600; letter-spacing: .04em; white-space: nowrap;
    }
    .qy-icon-btn {
      display: grid; place-items: center; width: 28px; height: 28px; padding: 0;
      border: 0; border-radius: 9px; background: transparent; color: #7a8699;
      font: 400 21px/1 Arial, sans-serif; cursor: pointer; pointer-events: auto;
      transition: background .12s ease, color .12s ease;
    }
    .qy-icon-btn:hover { background: #eef2f8; color: #263750; }
    .qy-icon-btn:focus-visible { outline: 2px solid #2563eb; outline-offset: 1px; }
    .qy-body { padding: 10px 16px 14px; overflow-y: auto; overscroll-behavior: contain; }
    .qy-label {
      display: inline-flex; align-items: center; gap: 5px;
      color: #7b8799; font-size: 10px; font-weight: 700; line-height: 1;
      letter-spacing: .12em; text-transform: uppercase;
    }
    .qy-label-accent { color: #2563eb; }
    .qy-source { padding: 10px 11px; border: 1px solid #eef1f6; border-radius: 11px; background: #f8fafc; }
    .qy-source-text {
      margin: 6px 0 0; max-height: 88px; overflow-y: auto; white-space: pre-wrap;
      overflow-wrap: anywhere; color: #536174; font-size: 12px; line-height: 1.58;
    }
    .qy-result { margin-top: 12px; padding-top: 12px; border-top: 1px solid #edf1f7; }
    .qy-result-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .qy-provider {
      max-width: 65%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      padding: 2px 7px; border-radius: 999px; background: #ecfdf5; color: #047857;
      font-size: 10px; font-weight: 600;
    }
    .qy-loading { display: flex; align-items: center; gap: 8px; margin-top: 10px; color: #64748b; font-size: 12px; }
    .qy-spinner {
      width: 14px; height: 14px; flex: 0 0 auto; border: 2px solid #dbeafe;
      border-top-color: #2563eb; border-radius: 50%; animation: qy-spin .75s linear infinite;
    }
    .qy-result-text {
      margin: 7px 0 0; white-space: pre-wrap; overflow-wrap: anywhere;
      color: #14213a; font-size: 14px; line-height: 1.68; font-weight: 500;
    }
    .qy-error-text {
      margin: 8px 0 0; padding: 9px 10px; border: 1px solid #fee4e2; border-radius: 9px;
      background: #fff6f5; color: #b42318; font-size: 12px; line-height: 1.55; overflow-wrap: anywhere;
    }
    .qy-foot {
      display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 7px;
      flex: 0 0 auto; padding: 10px 14px 11px 16px; border-top: 1px solid #edf1f7; background: #fbfcfe;
    }
    .qy-foot-note { color: #8a95a6; font-size: 10px; line-height: 1.4; }
    .qy-actions { display: flex; gap: 6px; margin-left: auto; }
    .qy-btn {
      height: 29px; padding: 0 11px; border: 1px solid #dce4ef; border-radius: 8px;
      background: #fff; color: #334155; font: 600 11px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
      cursor: pointer; pointer-events: auto; transition: background .12s ease, border-color .12s ease, transform .12s ease;
    }
    .qy-btn:hover:not(:disabled) { background: #f5f8fd; border-color: #c5d2e5; }
    .qy-btn:active:not(:disabled) { transform: translateY(1px); }
    .qy-btn:focus-visible { outline: 2px solid #2563eb; outline-offset: 1px; }
    .qy-btn:disabled { opacity: .45; cursor: not-allowed; }
    .qy-btn-primary {
      border-color: transparent; color: #fff;
      background: linear-gradient(135deg, #2563eb 0%, #0891b2 100%);
      box-shadow: 0 3px 9px rgba(37,99,235,.22);
    }
    .qy-btn-primary:hover:not(:disabled) { background: linear-gradient(135deg, #1d4ed8 0%, #0e7490 100%); border-color: transparent; }
    @keyframes qy-spin { to { transform: rotate(360deg); } }
    @keyframes qy-pop-in { from { opacity: 0; transform: translateY(5px) scale(.985); } to { opacity: 1; transform: translateY(0) scale(1); } }
    @media (prefers-reduced-motion: reduce) {
      .qy-panel, .qy-trigger, .qy-btn { animation: none !important; transition: none !important; }
      .qy-spinner { animation-duration: 1.6s; }
    }
  `;

  const selectionUI = {
    host: null,
    shadow: null,
    trigger: null,
    panel: null,
    triggerVisible: false,
    panelVisible: false,
    currentText: '',
    anchor: null,
    requestId: 0,
    lastPointer: { x: 0, y: 0 },
    copyResetTimer: 0,
    refs: {}
  };

  function ensureSelectionUI() {
    if (selectionUI.host && selectionUI.host.isConnected) return selectionUI;
    const host = document.createElement('div');
    host.id = 'qy-selection-root';
    host.setAttribute('translate', 'no');
    host.setAttribute('data-qy-ignore', '');
    host.style.cssText = 'all: initial; position: fixed; top: 0; left: 0; width: 0; height: 0; z-index: 2147483647; pointer-events: none;';
    const shadow = host.attachShadow({ mode: 'open' });

    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(SELECTION_STYLES);
      shadow.adoptedStyleSheets = [sheet];
    } catch (error) {
      const style = document.createElement('style');
      style.textContent = SELECTION_STYLES;
      shadow.appendChild(style);
    }

    const wrapper = document.createElement('div');
    wrapper.innerHTML = [
      '<button class="qy-trigger" type="button" aria-label="翻译所选文字" hidden>',
      '  <span class="qy-trigger-mark">译</span><span>翻译</span>',
      '</button>',
      '<section class="qy-panel" role="dialog" aria-label="轻译划词翻译" hidden>',
      '  <header class="qy-head">',
      '    <div class="qy-brand"><span class="qy-logo">译</span><span class="qy-brandname">轻译</span><span class="qy-tag">划词翻译</span></div>',
      '    <button class="qy-icon-btn qy-close" type="button" aria-label="关闭划词翻译" title="关闭">×</button>',
      '  </header>',
      '  <div class="qy-body">',
      '    <div class="qy-source"><span class="qy-label">原文</span><p class="qy-source-text"></p></div>',
      '    <div class="qy-result">',
      '      <div class="qy-result-head"><span class="qy-label qy-label-accent">译文</span><span class="qy-provider" hidden></span></div>',
      '      <div class="qy-loading"><span class="qy-spinner"></span><span>正在翻译…</span></div>',
      '      <p class="qy-result-text" hidden></p>',
      '      <p class="qy-error-text" hidden></p>',
      '    </div>',
      '  </div>',
      '  <footer class="qy-foot">',
      '    <span class="qy-foot-note">自动识别原文语言</span>',
      '    <div class="qy-actions"><button class="qy-btn qy-retry" type="button" hidden>重试</button><button class="qy-btn qy-btn-primary qy-copy" type="button" disabled>复制译文</button></div>',
      '  </footer>',
      '</section>'
    ].join('');
    shadow.appendChild(wrapper);

    selectionUI.host = host;
    selectionUI.shadow = shadow;
    selectionUI.trigger = shadow.querySelector('.qy-trigger');
    selectionUI.panel = shadow.querySelector('.qy-panel');
    selectionUI.refs = {
      close: shadow.querySelector('.qy-close'),
      sourceText: shadow.querySelector('.qy-source-text'),
      provider: shadow.querySelector('.qy-provider'),
      loading: shadow.querySelector('.qy-loading'),
      resultText: shadow.querySelector('.qy-result-text'),
      errorText: shadow.querySelector('.qy-error-text'),
      retry: shadow.querySelector('.qy-retry'),
      copy: shadow.querySelector('.qy-copy')
    };

    selectionUI.trigger.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      if (!selectionUI.currentText) return;
      openSelectionPanel(selectionUI.currentText, selectionUI.anchor);
    });
    selectionUI.refs.close.addEventListener('click', function () { hideAllSelectionUI(); });
    selectionUI.refs.retry.addEventListener('click', function () {
      if (!selectionUI.currentText) return;
      const requestId = ++selectionUI.requestId;
      setSelectionLoading();
      positionPanel(selectionUI.anchor);
      void requestSelectionTranslation(requestId);
    });
    selectionUI.refs.copy.addEventListener('click', function () { void copyCurrentTranslation(); });

    (document.documentElement || document.body).appendChild(host);
    return selectionUI;
  }

  function setSelectionLoading() {
    const refs = selectionUI.refs;
    refs.loading.hidden = false;
    refs.resultText.hidden = true;
    refs.resultText.textContent = '';
    refs.errorText.hidden = true;
    refs.errorText.textContent = '';
    refs.provider.hidden = true;
    refs.provider.textContent = '';
    refs.retry.hidden = true;
    refs.copy.disabled = true;
    refs.copy.textContent = '复制译文';
  }

  function hideTriggerOnly() {
    if (!selectionUI.trigger) return;
    selectionUI.trigger.hidden = true;
    selectionUI.triggerVisible = false;
  }

  function hidePanelOnly() {
    selectionUI.requestId += 1;
    if (selectionUI.panel) selectionUI.panel.hidden = true;
    selectionUI.panelVisible = false;
  }

  function hideAllSelectionUI() {
    hideTriggerOnly();
    hidePanelOnly();
    selectionUI.currentText = '';
    selectionUI.anchor = null;
  }

  function getSelectionAnchor(selection, fromKeyboard) {
    let rect = null;
    if (selection && selection.rangeCount > 0) {
      try {
        const range = selection.getRangeAt(0);
        const rects = range.getClientRects();
        for (let i = rects.length - 1; i >= 0; i -= 1) {
          const candidate = rects[i];
          if (candidate.width > 0 && candidate.height > 0) {
            rect = candidate;
            break;
          }
        }
        if (!rect) {
          const bounds = range.getBoundingClientRect();
          if (bounds.width > 0 || bounds.height > 0) rect = bounds;
        }
      } catch (error) {
        rect = null;
      }
    }

    if (!rect && !fromKeyboard && (selectionUI.lastPointer.x || selectionUI.lastPointer.y)) {
      rect = { left: selectionUI.lastPointer.x, right: selectionUI.lastPointer.x, top: selectionUI.lastPointer.y, bottom: selectionUI.lastPointer.y };
    }
    if (!rect) {
      const active = document.activeElement;
      if (active && typeof active.getBoundingClientRect === 'function') {
        const bounds = active.getBoundingClientRect();
        if (bounds.width > 0 || bounds.height > 0) rect = bounds;
      }
    }
    if (!rect) {
      rect = { left: innerWidth / 2 - 20, right: innerWidth / 2 + 20, top: innerHeight * 0.24, bottom: innerHeight * 0.24 };
    }

    return {
      left: clamp(rect.left, 0, innerWidth),
      right: clamp(rect.right, 0, innerWidth),
      top: clamp(rect.top, 0, innerHeight),
      bottom: clamp(rect.bottom, 0, innerHeight)
    };
  }

  function showTriggerForSelection(fromKeyboard) {
    if (!state.settings.selectionEnabled || isCurrentSiteExcluded()) {
      hideTriggerOnly();
      return;
    }
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      hideTriggerOnly();
      return;
    }
    const text = selection.toString().replace(/\r/g, '').trim();
    if (!text || text.length > QY.MAX_SELECTION_CHARS) {
      hideTriggerOnly();
      return;
    }
    const anchorNode = selection.anchorNode;
    if (selectionUI.host && anchorNode && (anchorNode === selectionUI.host || selectionUI.host.contains(anchorNode))) return;
    if (selectionUI.panelVisible) return;

    ensureSelectionUI();
    selectionUI.currentText = text;
    selectionUI.anchor = getSelectionAnchor(selection, fromKeyboard);
    const trigger = selectionUI.trigger;
    trigger.hidden = false;
    trigger.style.visibility = 'hidden';
    const rect = trigger.getBoundingClientRect();
    const margin = 8;
    const bottomSafe = Math.min(74, Math.max(12, innerHeight * 0.14));
    const gap = 7;
    let left = selectionUI.anchor.right + 5;
    if (left + rect.width > innerWidth - margin) left = selectionUI.anchor.left - rect.width - 5;
    left = clamp(left, margin, Math.max(margin, innerWidth - rect.width - margin));
    let top = selectionUI.anchor.bottom + gap;
    if (top + rect.height > innerHeight - bottomSafe) top = selectionUI.anchor.top - rect.height - gap;
    top = clamp(top, margin, Math.max(margin, innerHeight - rect.height - bottomSafe));
    trigger.style.left = Math.round(left) + 'px';
    trigger.style.top = Math.round(top) + 'px';
    trigger.style.visibility = 'visible';
    selectionUI.triggerVisible = true;
  }

  function positionPanel(anchor) {
    const panel = selectionUI.panel;
    if (!panel || !anchor) return;
    panel.style.left = '12px';
    panel.style.top = '12px';
    const rect = panel.getBoundingClientRect();
    const margin = 12;
    const bottomSafe = Math.min(74, Math.max(12, innerHeight * 0.14));
    const gap = 10;
    let left = anchor.left;
    if (left + rect.width > innerWidth - margin) left = anchor.right - rect.width;
    left = clamp(left, margin, Math.max(margin, innerWidth - rect.width - margin));
    let top = anchor.bottom + gap;
    if (top + rect.height > innerHeight - bottomSafe) top = anchor.top - rect.height - gap;
    if (top < margin) top = margin;
    top = Math.min(top, Math.max(margin, innerHeight - rect.height - bottomSafe));
    panel.style.left = Math.round(left) + 'px';
    panel.style.top = Math.round(top) + 'px';
  }

  function openSelectionPanel(text, anchor) {
    const clean = String(text || '').replace(/\r/g, '').trim().slice(0, QY.MAX_SELECTION_CHARS);
    if (!clean) return;
    ensureSelectionUI();
    hideTriggerOnly();
    const ui = selectionUI;
    ui.currentText = clean;
    ui.anchor = anchor || { left: 24, right: 24, top: 80, bottom: 80 };
    ui.panelVisible = true;
    ui.panel.hidden = false;
    ui.refs.sourceText.textContent = clean;
    const requestId = ++ui.requestId;
    setSelectionLoading();
    positionPanel(ui.anchor);
    void requestSelectionTranslation(requestId);
  }

  async function requestSelectionTranslation(requestId) {
    const ui = selectionUI;
    try {
      const response = await chrome.runtime.sendMessage({
        type: 'QY_TRANSLATE_BATCH',
        texts: [ui.currentText],
        target: state.settings.target
      });
      if (requestId !== ui.requestId || !ui.panelVisible) return;
      if (!response || !response.ok || !Array.isArray(response.translations) ||
          typeof response.translations[0] !== 'string' || !response.translations[0].trim()) {
        throw new Error(response && response.error && response.error.message ? response.error.message : '翻译失败，请稍后重试。');
      }
      ui.refs.loading.hidden = true;
      ui.refs.errorText.hidden = true;
      ui.refs.resultText.hidden = false;
      ui.refs.resultText.textContent = response.translations[0];
      ui.refs.provider.hidden = false;
      ui.refs.provider.textContent = response.providerLabel ||
        (QY.getProvider(response.provider) && QY.getProvider(response.provider).shortLabel) || '已翻译';
      ui.refs.copy.disabled = false;
      ui.refs.copy.textContent = '复制译文';
      ui.refs.retry.hidden = true;
      positionPanel(ui.anchor);
    } catch (raw) {
      if (requestId !== ui.requestId || !ui.panelVisible) return;
      ui.refs.loading.hidden = true;
      ui.refs.resultText.hidden = true;
      ui.refs.errorText.hidden = false;
      ui.refs.errorText.textContent = raw && raw.message ? raw.message : '翻译失败，请稍后重试。';
      ui.refs.provider.hidden = true;
      ui.refs.copy.disabled = true;
      ui.refs.retry.hidden = false;
      positionPanel(ui.anchor);
    }
  }

  function fallbackCopy(text) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.setAttribute('data-qy-ignore', '');
    area.style.cssText = 'position: fixed !important; left: -9999px !important; top: 0 !important; opacity: 0 !important; pointer-events: none !important;';
    document.body.appendChild(area);
    area.select();
    let copied = false;
    try { copied = document.execCommand('copy'); } catch (error) { copied = false; }
    area.remove();
    return copied;
  }

  async function copyCurrentTranslation() {
    const ui = selectionUI;
    const text = ui.refs.resultText.textContent || '';
    if (!text) return;
    let copied = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch (error) {
      copied = false;
    }
    if (!copied) copied = fallbackCopy(text);
    ui.refs.copy.textContent = copied ? '已复制' : '复制失败';
    clearTimeout(ui.copyResetTimer);
    ui.copyResetTimer = setTimeout(function () {
      if (selectionUI.refs.copy) selectionUI.refs.copy.textContent = '复制译文';
    }, 1500);
  }

  function showSelectionFromContextMenu(text) {
    const clean = String(text || '').replace(/\r/g, '').trim().slice(0, QY.MAX_SELECTION_CHARS);
    if (!clean) return;
    ensureSelectionUI();
    const selection = window.getSelection();
    let anchor;
    if (selection && selection.rangeCount > 0 && String(selection).trim()) {
      anchor = getSelectionAnchor(selection, true);
    } else {
      anchor = { left: Math.max(24, innerWidth * 0.2), right: Math.max(24, innerWidth * 0.2), top: Math.max(70, innerHeight * 0.14), bottom: Math.max(70, innerHeight * 0.14) };
    }
    openSelectionPanel(clean, anchor);
  }

  function eventIsInsideSelectionUI(event) {
    if (!selectionUI.host) return false;
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    return path.indexOf(selectionUI.host) !== -1 || event.target === selectionUI.host;
  }

  document.addEventListener('mousedown', function (event) {
    if (event.button !== 0 || eventIsInsideSelectionUI(event)) return;
    hideAllSelectionUI();
  }, true);

  document.addEventListener('mouseup', function (event) {
    if (event.button !== 0 || eventIsInsideSelectionUI(event)) return;
    selectionUI.lastPointer = { x: event.clientX, y: event.clientY };
    setTimeout(function () { showTriggerForSelection(false); }, 10);
  }, true);

  document.addEventListener('keyup', function (event) {
    if (event.key === 'Escape') {
      hideAllSelectionUI();
      return;
    }
    if (event.key === 'Shift' || /^Arrow/.test(event.key) || (event.key.toLowerCase() === 'a' && (event.ctrlKey || event.metaKey))) {
      setTimeout(function () { showTriggerForSelection(true); }, 10);
    }
  }, true);

  window.addEventListener('scroll', function (event) {
    if (eventIsInsideSelectionUI(event)) return;
    hideAllSelectionUI();
  }, true);

  window.addEventListener('resize', function () { hideAllSelectionUI(); }, { passive: true });

  // ---------------------------------------------------------------------------
  // Messaging
  // ---------------------------------------------------------------------------

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || typeof message.type !== 'string') return;

    if (message.type === 'QY_PING') {
      sendResponse({
        ok: true,
        version: QY.VERSION,
        url: location.href,
        title: document.title
      });
      return;
    }

    if (message.type === 'QY_GET_STATE') {
      sendResponse(getPublicState());
      return;
    }

    if (message.type === 'QY_TRANSLATE_PAGE') {
      try {
        sendResponse(startTranslation(message.options || {}));
      } catch (error) {
        state.status = 'error';
        state.error = { message: '翻译启动失败，请刷新页面后重试。', code: 'START' };
        sendResponse(getPublicState());
      }
      return;
    }

    if (message.type === 'QY_RESTORE_PAGE') {
      sendResponse(restorePage());
      return;
    }

    if (message.type === 'QY_SHOW_SELECTION') {
      try {
        showSelectionFromContextMenu(message.text || '');
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false });
      }
      return;
    }
  });

  refreshSettings();
})();
