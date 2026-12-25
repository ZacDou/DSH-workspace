(function (root) {
  'use strict';

  const QY = root.QY = root.QY || {};

  QY.VERSION = '1.0.3';
  QY.MAX_ITEM_CHARS = 1600;
  QY.MAX_BATCH_CHARS = 2800;
  QY.MAX_BATCH_ITEMS = 30;
  QY.MAX_SELECTION_CHARS = 4000;
  // The Bilibili gateway returns HTTP 504 at roughly 30 seconds. Smaller
  // requests finish comfortably inside that window and stay responsive.
  QY.BILIBILI_LIMITS = { itemChars: 800, batchChars: 900, batchItems: 8 };

  QY.LANGUAGES = [
    { code: 'zh-Hans', label: '简体中文', prompt: 'Simplified Chinese', edge: 'zh-Hans', bilibili: 'Simplified Chinese', mymemory: 'zh-CN', noSpace: true },
    { code: 'zh-Hant', label: '繁體中文', prompt: 'Traditional Chinese', edge: 'zh-Hant', bilibili: 'Traditional Chinese', mymemory: 'zh-TW', noSpace: true },
    { code: 'en', label: 'English', prompt: 'English', edge: 'en', bilibili: 'English', mymemory: 'en-GB', noSpace: false },
    { code: 'ja', label: '日本語', prompt: 'Japanese', edge: 'ja', bilibili: 'Japanese', mymemory: 'ja-JP', noSpace: true },
    { code: 'ko', label: '한국어', prompt: 'Korean', edge: 'ko', bilibili: 'Korean', mymemory: 'ko-KR', noSpace: false },
    { code: 'fr', label: 'Français', prompt: 'French', edge: 'fr', bilibili: 'French', mymemory: 'fr-FR', noSpace: false },
    { code: 'de', label: 'Deutsch', prompt: 'German', edge: 'de', bilibili: 'German', mymemory: 'de-DE', noSpace: false },
    { code: 'es', label: 'Español', prompt: 'Spanish', edge: 'es', bilibili: 'Spanish', mymemory: 'es-ES', noSpace: false },
    { code: 'ru', label: 'Русский', prompt: 'Russian', edge: 'ru', bilibili: 'Russian', mymemory: 'ru-RU', noSpace: false },
    { code: 'pt', label: 'Português', prompt: 'Portuguese', edge: 'pt', bilibili: 'Portuguese', mymemory: 'pt-PT', noSpace: false },
    { code: 'it', label: 'Italiano', prompt: 'Italian', edge: 'it', bilibili: 'Italian', mymemory: 'it-IT', noSpace: false },
    { code: 'ar', label: 'العربية', prompt: 'Arabic', edge: 'ar', bilibili: 'Arabic', mymemory: 'ar-SA', noSpace: false },
    { code: 'th', label: 'ไทย', prompt: 'Thai', edge: 'th', bilibili: 'Thai', mymemory: 'th-TH', noSpace: true },
    { code: 'vi', label: 'Tiếng Việt', prompt: 'Vietnamese', edge: 'vi', bilibili: 'Vietnamese', mymemory: 'vi-VN', noSpace: false },
    { code: 'id', label: 'Bahasa Indonesia', prompt: 'Indonesian', edge: 'id', bilibili: 'Indonesian', mymemory: 'id-ID', noSpace: false },
    { code: 'tr', label: 'Türkçe', prompt: 'Turkish', edge: 'tr', bilibili: 'Turkish', mymemory: 'tr-TR', noSpace: false },
    { code: 'nl', label: 'Nederlands', prompt: 'Dutch', edge: 'nl', bilibili: 'Dutch', mymemory: 'nl-NL', noSpace: false },
    { code: 'pl', label: 'Polski', prompt: 'Polish', edge: 'pl', bilibili: 'Polish', mymemory: 'pl-PL', noSpace: false }
  ];

  QY.PROVIDER_ORDER = ['smart', 'edge', 'bilibili', 'mymemory', 'openai'];

  QY.PROVIDER_META = {
    smart: {
      label: '智能免费',
      shortLabel: '智能免费',
      description: '优先使用微软 Edge 翻译，失败时自动尝试哔哩哔哩翻译与 MyMemory。',
      badge: '智'
    },
    edge: {
      label: '微软 Edge 翻译',
      shortLabel: '微软翻译',
      description: '免费、响应快，自动识别原文语言。',
      badge: 'E'
    },
    bilibili: {
      label: '哔哩哔哩翻译',
      shortLabel: 'B站翻译',
      description: '免费的大模型翻译服务，适合作为备选。',
      badge: 'B'
    },
    mymemory: {
      label: 'MyMemory',
      shortLabel: 'MyMemory',
      description: '公开免费接口，匿名用户每日约 5,000 字符额度。',
      badge: 'M'
    },
    openai: {
      label: 'AI 大模型',
      shortLabel: 'AI 大模型',
      description: '调用你填写的 OpenAI 兼容接口，翻译质量更高，费用由服务商收取。',
      badge: 'AI'
    }
  };

  QY.DEFAULT_SETTINGS = {
    target: 'zh-Hans',
    mode: 'bilingual',
    provider: 'smart',
    selectionEnabled: true,
    selectionBlocklist: []
  };

  QY.DEFAULT_API = {
    endpoint: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat'
  };

  QY.getLanguage = function (code) {
    return QY.LANGUAGES.find(function (lang) { return lang.code === code; }) || null;
  };

  QY.getProvider = function (id) {
    return QY.PROVIDER_META[id] || null;
  };

  QY.getProviderLimits = function (provider) {
    if (provider === 'bilibili') return Object.assign({}, QY.BILIBILI_LIMITS);
    return { itemChars: QY.MAX_ITEM_CHARS, batchChars: QY.MAX_BATCH_CHARS, batchItems: QY.MAX_BATCH_ITEMS };
  };

  QY.mergeSettings = function (raw) {
    const input = raw && typeof raw === 'object' ? raw : {};
    const merged = Object.assign({}, QY.DEFAULT_SETTINGS, input);
    if (!QY.getLanguage(merged.target)) merged.target = QY.DEFAULT_SETTINGS.target;
    if (merged.mode !== 'replace' && merged.mode !== 'bilingual') merged.mode = QY.DEFAULT_SETTINGS.mode;
    if (!QY.PROVIDER_META[merged.provider]) merged.provider = QY.DEFAULT_SETTINGS.provider;
    merged.selectionEnabled = merged.selectionEnabled !== false;
    merged.selectionBlocklist = Array.isArray(merged.selectionBlocklist)
      ? merged.selectionBlocklist.filter(function (item) { return typeof item === 'string' && item.trim(); })
      : [];
    return merged;
  };

  QY.normalizeSiteRule = function (value) {
    let s = String(value == null ? '' : value).trim().toLowerCase();
    if (!s) return '';
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    s = s.split(/[\/?#]/)[0];
    s = s.replace(/^\*\./, '').replace(/^\./, '').replace(/:\d+$/, '').replace(/\.$/, '');
    if (!s || /\s/.test(s)) return '';
    return s;
  };

  QY.parseBlocklist = function (text) {
    const seen = Object.create(null);
    const rules = [];
    String(text == null ? '' : text).split(/[\n,，;；]+/).forEach(function (raw) {
      const rule = QY.normalizeSiteRule(raw);
      if (rule && !seen[rule]) {
        seen[rule] = true;
        rules.push(rule);
      }
    });
    return rules;
  };

  QY.matchesSiteRule = function (hostname, rule) {
    const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
    const normalized = QY.normalizeSiteRule(rule);
    if (!host || !normalized) return false;
    return host === normalized || host.endsWith('.' + normalized);
  };

  QY.isHostExcluded = function (hostname, rules) {
    if (!Array.isArray(rules)) return false;
    return rules.some(function (rule) { return QY.matchesSiteRule(hostname, rule); });
  };

  QY.planBatches = function (items, options) {
    const opts = options || {};
    const maxChars = opts.maxChars || QY.MAX_BATCH_CHARS;
    const maxItems = opts.maxItems || QY.MAX_BATCH_ITEMS;
    const batches = [];
    let current = [];
    let currentChars = 0;

    (Array.isArray(items) ? items : []).forEach(function (item) {
      const text = String(item && item.text != null ? item.text : '');
      const size = text.length;
      if (current.length && (currentChars + size > maxChars || current.length >= maxItems)) {
        batches.push(current);
        current = [];
        currentChars = 0;
      }
      current.push(item);
      currentChars += size;
    });

    if (current.length) batches.push(current);
    return batches;
  };

  QY.splitTextForLimit = function (text, limit) {
    let rest = String(text == null ? '' : text).trim();
    const max = Math.max(80, Number(limit) || QY.MAX_ITEM_CHARS);
    if (!rest) return [];
    if (rest.length <= max) return [rest];

    const chunks = [];
    const minBoundary = Math.floor(max * 0.45);

    while (rest.length > max) {
      let cut = -1;
      const windowText = rest.slice(0, max + 1);

      for (let i = Math.min(max - 1, windowText.length - 1); i >= minBoundary; i -= 1) {
        const ch = windowText[i];
        const sentenceEnd = '。！？!?;；\n'.indexOf(ch) !== -1;
        const periodEnd = ch === '.' && (i + 1 >= rest.length || /\s/.test(rest[i + 1]));
        if (sentenceEnd || periodEnd) {
          cut = i + 1;
          break;
        }
      }

      if (cut < 0) {
        for (let i = Math.min(max, windowText.length - 1); i >= minBoundary; i -= 1) {
          if (/\s/.test(windowText[i])) {
            cut = i;
            break;
          }
        }
      }

      if (cut < 0) cut = Math.min(max, rest.length);

      if (cut > 0 && cut < rest.length) {
        const prev = rest.charCodeAt(cut - 1);
        const next = rest.charCodeAt(cut);
        if (prev >= 0xD800 && prev <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) cut -= 1;
      }

      if (cut <= 0) cut = Math.min(max, rest.length);
      const piece = rest.slice(0, cut).trim();
      if (piece) chunks.push(piece);
      rest = rest.slice(cut).trimStart();
    }

    if (rest) chunks.push(rest);
    return chunks;
  };

  QY.joinTranslatedChunks = function (chunks, targetCode) {
    const lang = QY.getLanguage(targetCode);
    const separator = lang && lang.noSpace ? '' : ' ';
    return (Array.isArray(chunks) ? chunks : [])
      .map(function (part) { return String(part == null ? '' : part).trim(); })
      .filter(Boolean)
      .join(separator);
  };

  QY.formatMarkedText = function (cores) {
    return (cores || []).map(function (core, index) {
      return '⟦' + index + '⟧' + core;
    }).join(' ');
  };

  QY.parseMarkedText = function (translated, count) {
    if (typeof translated !== 'string' || !Number.isInteger(count) || count < 1) return null;
    const regex = /⟦\s*(\d+)\s*⟧/g;
    const matches = [];
    let match;
    while ((match = regex.exec(translated)) !== null) {
      matches.push({ index: Number(match[1]), start: match.index, end: regex.lastIndex });
    }
    if (matches.length !== count) return null;
    if (translated.slice(0, matches[0].start).trim()) return null;
    const result = new Array(count);
    for (let i = 0; i < matches.length; i += 1) {
      if (matches[i].index !== i) return null;
      const end = i + 1 < matches.length ? matches[i + 1].start : translated.length;
      const content = translated.slice(matches[i].end, end).trim();
      if (!content) return null;
      result[i] = content;
    }
    return result;
  };

  QY.escapeRegExp = function (value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = QY;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
