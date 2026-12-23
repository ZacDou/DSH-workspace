'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const QY = require(path.join(ROOT, 'lib', 'constants.js'));
require(path.join(ROOT, 'lib', 'translate-service.js'));

function jsonResponse(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json' }
  });
}

function textResponse(text, status) {
  return new Response(String(text), {
    status: status || 200,
    headers: { 'Content-Type': 'text/plain' }
  });
}

const noSleep = async function () {};

test('settings merge restores safe defaults and validates fields', function () {
  const settings = QY.mergeSettings({
    target: 'not-a-language',
    mode: 'explode',
    provider: 'unknown',
    selectionEnabled: false,
    selectionBlocklist: ['example.com', '', 42]
  });
  assert.equal(settings.target, 'zh-Hans');
  assert.equal(settings.mode, 'bilingual');
  assert.equal(settings.provider, 'smart');
  assert.equal(settings.selectionEnabled, false);
  assert.deepEqual(settings.selectionBlocklist, ['example.com']);
});

test('language metadata is complete', function () {
  for (const lang of QY.LANGUAGES) {
    assert.ok(lang.code && lang.label && lang.prompt && lang.edge && lang.bilibili && lang.mymemory);
  }
  assert.equal(QY.getLanguage('ja').prompt, 'Japanese');
  assert.equal(QY.getLanguage('missing'), null);
});

test('planBatches respects item and character limits', function () {
  const items = [
    { key: 'a', text: '1234' },
    { key: 'b', text: '5678' },
    { key: 'c', text: '90' },
    { key: 'd', text: 'x'.repeat(120) }
  ];
  const batches = QY.planBatches(items, { maxChars: 10, maxItems: 2 });
  assert.deepEqual(batches.map(function (batch) { return batch.map(function (item) { return item.key; }); }), [
    ['a', 'b'],
    ['c'],
    ['d']
  ]);
});

test('splitTextForLimit keeps chunks bounded and meaningful', function () {
  const text = ('The quick brown fox jumps over the lazy dog. ' + '这是中文句子。').repeat(38);
  const chunks = QY.splitTextForLimit(text, 180);
  assert.ok(chunks.length > 3);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 180, 'chunk exceeds limit: ' + chunk.length);
    assert.ok(chunk.length > 0);
  }
  assert.ok(chunks.join('').includes('quick brown fox'));
  assert.ok(chunks.join('').includes('这是中文句子。'));
});

test('splitTextForLimit does not split emoji surrogate pairs', function () {
  const text = ('Hello 😀 world. '.repeat(25)).trim();
  const chunks = QY.splitTextForLimit(text, 80);
  for (const chunk of chunks) {
    assert.ok(!/[\uD800-\uDBFF]$/.test(chunk), 'chunk ends in a lone high surrogate');
    assert.ok(!/^[\uDC00-\uDFFF]/.test(chunk), 'chunk begins with a lone low surrogate');
  }
});

test('joinTranslatedChunks uses target-appropriate spacing', function () {
  assert.equal(QY.joinTranslatedChunks([' 第一句。', ' 第二句。 '], 'zh-Hans'), '第一句。第二句。');
  assert.equal(QY.joinTranslatedChunks([' First sentence.', ' Second sentence. '], 'fr'), 'First sentence. Second sentence.');
});

test('marked text round-trips and rejects lost, reordered, or extra markers', function () {
  const cores = ['Hello ', 'world', '!'];
  const marked = QY.formatMarkedText(cores);
  assert.equal(marked, '⟦0⟧Hello  ⟦1⟧world ⟦2⟧!');
  const translated = '⟦0⟧你好 ⟦1⟧世界 ⟦2⟧！';
  assert.deepEqual(QY.parseMarkedText(translated, 3), ['你好', '世界', '！']);
  assert.equal(QY.parseMarkedText('⟦0⟧你好 ⟦2⟧世界 ⟦1⟧！', 3), null);
  assert.equal(QY.parseMarkedText('你好 ⟦0⟧世界 ⟦1⟧', 3), null);
  assert.deepEqual(QY.parseMarkedText('⟦0⟧你好 ⟦1⟧世界 ⟦2⟧！ 多余', 3), ['你好', '世界', '！ 多余']);
  assert.equal(QY.parseMarkedText('⟦0⟧你好 ⟦1⟧ ⟦2⟧！', 3), null);
});

test('site blocklist normalization and matching', function () {
  assert.equal(QY.normalizeSiteRule(' https://WWW.Example.com/path?x=1 '), 'www.example.com');
  assert.equal(QY.normalizeSiteRule('*.example.org'), 'example.org');
  assert.equal(QY.normalizeSiteRule('example.net:8080'), 'example.net');
  assert.equal(QY.matchesSiteRule('example.com', 'example.com'), true);
  assert.equal(QY.matchesSiteRule('news.example.com', 'example.com'), true);
  assert.equal(QY.matchesSiteRule('notexample.com', 'example.com'), false);
  assert.deepEqual(QY.parseBlocklist('Example.com, https://foo.test/path\n\nexample.com；bar.org'), ['example.com', 'foo.test', 'bar.org']);
  assert.equal(QY.isHostExcluded('a.bar.org', ['example.com', 'bar.org']), true);
});

test('entity decoding only decodes known entities once', function () {
  const decode = QY.providerInternals.decodeEntities;
  assert.equal(decode('1 &lt; 2 &amp;&amp; 3 &gt; 2'), '1 < 2 && 3 > 2');
  assert.equal(decode('&#20320;&#x597D;'), '你好');
  assert.equal(decode('&amp;lt;'), '&lt;');
  assert.equal(decode('&unknown;'), '&unknown;');
});

test('model JSON array extraction handles fences and object wrappers', function () {
  const extract = QY.providerInternals.extractJsonArray;
  assert.deepEqual(extract('```json\n["甲","乙"]\n```', 2), ['甲', '乙']);
  assert.deepEqual(extract('Here you go: {"translations":["甲","乙"]}', 2), ['甲', '乙']);
  assert.equal(extract('["only one"]', 2), null);
  assert.equal(extract('["ok",""]', 2), null);
  assert.equal(extract('not json', 1), null);
});

test('edge adapter sends a JSON array and decodes response entities', async function () {
  const calls = [];
  const fetchImpl = async function (url, init) {
    calls.push({ url: url, init: init });
    return jsonResponse([
      {
        detectedLanguage: { language: 'en', score: 1 },
        translations: [{ text: '1 &lt; 2 和 3 &gt; 2。', to: 'zh-Hans' }]
      }
    ]);
  };
  const result = await QY.translateBatch(['1 < 2 & 3 > 2.'], 'zh-Hans', { provider: 'edge' }, {
    fetchImpl: fetchImpl, sleep: noSleep
  });
  assert.equal(result.provider, 'edge');
  assert.equal(result.providerLabel, '微软翻译');
  assert.deepEqual(result.translations, ['1 < 2 和 3 > 2。']);
  assert.equal(result.detected, 'en');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /translatetext\?from=&to=zh-Hans/);
  assert.deepEqual(JSON.parse(calls[0].init.body), ['1 < 2 & 3 > 2.']);
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
});

test('smart mode falls through to bilibili when edge is unavailable', async function () {
  const calls = [];
  const fetchImpl = async function (url, init) {
    calls.push(url);
    if (url.includes('edge.microsoft.com')) return textResponse('unavailable', 503);
    if (url.includes('index-translate.bilibili.com')) {
      const payload = JSON.parse(init.body);
      const input = JSON.parse(payload.messages[1].content);
      assert.equal(input.length, 2);
      assert.match(payload.messages[0].content, /Simplified Chinese/);
      return jsonResponse({
        choices: [{ message: { content: JSON.stringify(['第一段。', '第二段。']) } }]
      });
    }
    throw new Error('unexpected request: ' + url);
  };
  const result = await QY.translateBatch(['First.', 'Second.'], 'zh-Hans', { provider: 'smart' }, {
    fetchImpl: fetchImpl, sleep: noSleep
  });
  assert.deepEqual(result.translations, ['第一段。', '第二段。']);
  assert.equal(result.provider, 'bilibili');
  assert.equal(result.providerLabel, 'B站翻译');
  assert.equal(calls.length, 2);
});

test('smart mode reports a clear error when all free providers fail', async function () {
  let count = 0;
  const fetchImpl = async function () {
    count += 1;
    return textResponse('over limit', 429);
  };
  await assert.rejects(
    QY.translateBatch(['Hello.'], 'zh-Hans', { provider: 'smart' }, { fetchImpl: fetchImpl, sleep: noSleep }),
    function (error) {
      assert.equal(error.code, 'ALL_FAILED');
      assert.equal(error.fatal, true);
      assert.match(error.message, /免费翻译服务暂时不可用/);
      assert.equal(error.causes.length, 3);
      return true;
    }
  );
  assert.equal(count, 3);
});

test('direct edge retries a transient server error once', async function () {
  let count = 0;
  let sleeps = 0;
  const fetchImpl = async function () {
    count += 1;
    if (count === 1) return textResponse('oops', 503);
    return jsonResponse([{ translations: [{ text: '你好。' }] }]);
  };
  const result = await QY.translateBatch(['Hello.'], 'zh-Hans', { provider: 'edge' }, {
    fetchImpl: fetchImpl, sleep: async function () { sleeps += 1; }
  });
  assert.equal(result.translations[0], '你好。');
  assert.equal(count, 2);
  assert.equal(sleeps, 1);
});

test('bilibili falls back to per-item requests when a batch response is malformed', async function () {
  let count = 0;
  const fetchImpl = async function (url, init) {
    count += 1;
    const payload = JSON.parse(init.body);
    const input = JSON.parse(payload.messages[1].content);
    if (input.length > 1) return jsonResponse({ choices: [{ message: { content: 'not a JSON array' } }] });
    return jsonResponse({ choices: [{ message: { content: '单个：' + input[0] } }] });
  };
  const result = await QY.translateBatch(['One.', 'Two.'], 'zh-Hans', { provider: 'bilibili' }, {
    fetchImpl: fetchImpl, sleep: noSleep
  });
  assert.deepEqual(result.translations, ['单个：One.', '单个：Two.']);
  assert.equal(count, 3);
});

test('bilibili splits large batches into small sequential requests', async function () {
  const sentBatches = [];
  const fetchImpl = async function (url, init) {
    const payload = JSON.parse(init.body);
    const input = JSON.parse(payload.messages[1].content);
    sentBatches.push(input);
    return jsonResponse({ choices: [{ message: { content: JSON.stringify(input.map(function (text) { return '译[' + text.slice(0, 12) + ']'; })) } }] });
  };
  const texts = Array.from({ length: 12 }, function (_, index) {
    return 'Item ' + index + ': ' + 'a'.repeat(90);
  });
  const result = await QY.translateBatch(texts, 'zh-Hans', { provider: 'bilibili' }, {
    fetchImpl: fetchImpl, sleep: noSleep
  });
  assert.equal(sentBatches.length, 2);
  assert.ok(sentBatches.every(function (batch) { return batch.length <= QY.BILIBILI_LIMITS.batchItems; }));
  assert.ok(sentBatches.every(function (batch) { return batch.join('').length <= QY.BILIBILI_LIMITS.batchChars; }));
  assert.equal(result.translations.length, 12);
  assert.equal(result.translations[0], '译[Item 0: aaaa]');
  assert.ok(result.translations[11].startsWith('译[Item 11:'));
});

test('bilibili chunks a long single text and rejoins the translated parts', async function () {
  const sentChunks = [];
  const fetchImpl = async function (url, init) {
    const payload = JSON.parse(init.body);
    const input = JSON.parse(payload.messages[1].content);
    assert.equal(input.length, 1);
    sentChunks.push(input[0]);
    return jsonResponse({ choices: [{ message: { content: JSON.stringify(input.map(function (text) { return '译' + text.length; })) } }] });
  };
  const original = ('A long sentence for Bilibili chunking. ').repeat(26).trim();
  assert.ok(original.length > QY.BILIBILI_LIMITS.itemChars);
  const result = await QY.translateBatch([original], 'zh-Hans', { provider: 'bilibili' }, {
    fetchImpl: fetchImpl, sleep: noSleep
  });
  assert.ok(sentChunks.length >= 2);
  assert.ok(sentChunks.every(function (chunk) { return chunk.length <= QY.BILIBILI_LIMITS.itemChars; }));
  assert.equal(result.translations[0], sentChunks.map(function (chunk) { return '译' + chunk.length; }).join(''));
});

test('bilibili HTTP 412 has a specific, actionable error', async function () {
  const fetchImpl = async function () { return textResponse('<html>Precondition Failed</html>', 412); };
  await assert.rejects(
    QY.translateBatch(['Hello.'], 'zh-Hans', { provider: 'bilibili' }, { fetchImpl: fetchImpl, sleep: noSleep }),
    function (error) {
      assert.equal(error.code, 'PRECONDITION_FAILED');
      assert.equal(error.fatal, true);
      assert.match(error.message, /HTTP 412/);
      assert.match(error.message, /智能免费/);
      return true;
    }
  );
});

test('openai-compatible provider requires key/model and appends the chat path', async function () {
  await assert.rejects(
    QY.translateBatch(['Hello.'], 'zh-Hans', { provider: 'openai', api: QY.DEFAULT_API, apiKey: '' }, {
      fetchImpl: async function () { throw new Error('should not fetch'); }, sleep: noSleep
    }),
    function (error) { assert.equal(error.code, 'CONFIG'); assert.equal(error.fatal, true); return true; }
  );

  let seenUrl = '';
  let seenInit;
  const fetchImpl = async function (url, init) {
    seenUrl = url;
    seenInit = init;
    return jsonResponse({ choices: [{ message: { content: '["你好，世界。"]' } }] });
  };
  const result = await QY.translateBatch(['Hello, world.'], 'zh-Hans', {
    provider: 'openai',
    api: { endpoint: 'https://api.example.test/v1', model: 'demo-model' },
    apiKey: 'secret-key-value'
  }, { fetchImpl: fetchImpl, sleep: noSleep });
  assert.equal(seenUrl, 'https://api.example.test/v1/chat/completions');
  assert.equal(seenInit.headers.Authorization, 'Bearer secret-key-value');
  const payload = JSON.parse(seenInit.body);
  assert.equal(payload.model, 'demo-model');
  assert.equal(payload.stream, false);
  assert.match(payload.messages[0].content, /Simplified Chinese/);
  assert.deepEqual(result.translations, ['你好，世界。']);
});

test('openai-compatible provider rejects insecure remote HTTP endpoints', async function () {
  await assert.rejects(
    QY.translateBatch(['Hello.'], 'zh-Hans', {
      provider: 'openai',
      api: { endpoint: 'http://api.example.test/v1', model: 'demo' },
      apiKey: 'secret'
    }, { fetchImpl: async function () { throw new Error('should not fetch'); }, sleep: noSleep }),
    function (error) { assert.equal(error.code, 'CONFIG'); assert.match(error.message, /HTTPS/); return true; }
  );
  assert.equal(QY.providerInternals.normalizeChatEndpoint('https://api.example.test/v1/'), 'https://api.example.test/v1/chat/completions');
  assert.equal(QY.providerInternals.normalizeChatEndpoint('https://api.example.test/v1/chat/completions'), 'https://api.example.test/v1/chat/completions');
});

test('openai-compatible provider does not leak its key in authentication errors', async function () {
  const key = 'sk-very-private-key';
  const fetchImpl = async function () { return textResponse('invalid key ' + key, 401); };
  await assert.rejects(
    QY.translateBatch(['Hello.'], 'zh-Hans', {
      provider: 'openai',
      api: { endpoint: 'https://api.example.test/v1', model: 'demo' },
      apiKey: key
    }, { fetchImpl: fetchImpl, sleep: noSleep }),
    function (error) {
      assert.equal(error.code, 'AUTH');
      assert.equal(error.fatal, true);
      assert.ok(!error.message.includes(key));
      return true;
    }
  );
});

test('MyMemory adapter chunks long input and requests autodetect', async function () {
  const queries = [];
  const fetchImpl = async function (url) {
    const parsed = new URL(url);
    queries.push(parsed);
    const q = parsed.searchParams.get('q');
    return jsonResponse({
      responseData: { translatedText: '〔译〕' + q, detectedLanguage: 'en' },
      responseStatus: 200,
      quotaFinished: false
    });
  };
  const original = Array.from({ length: 16 }, function (_, i) {
    return 'Sentence number ' + (i + 1) + ' is written here for a long test.';
  }).join(' ');
  const result = await QY.translateBatch([original], 'zh-Hans', { provider: 'mymemory' }, {
    fetchImpl: fetchImpl, sleep: noSleep
  });
  assert.ok(queries.length >= 2);
  for (const url of queries) {
    assert.equal(url.searchParams.get('langpair'), 'Autodetect|zh-CN');
    assert.ok(url.searchParams.get('q').length <= 360);
  }
  assert.ok(result.translations[0].startsWith('〔译〕'));
  assert.ok(result.translations[0].includes('Sentence number 16'));
});

test('MyMemory quota responses become a non-retryable quota error', async function () {
  let count = 0;
  const fetchImpl = async function () {
    count += 1;
    return jsonResponse({
      responseData: { translatedText: 'MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY.' },
      responseStatus: 200,
      quotaFinished: true
    });
  };
  await assert.rejects(
    QY.translateBatch(['Hello.'], 'zh-Hans', { provider: 'mymemory' }, { fetchImpl: fetchImpl, sleep: noSleep }),
    function (error) { assert.equal(error.code, 'QUOTA'); assert.equal(error.fatal, true); return true; }
  );
  assert.equal(count, 1);
});
