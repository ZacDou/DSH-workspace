'use strict';

const http = require('node:http');

const PORT = Number(process.env.QY_MOCK_PORT || 8766);
const requests = [];

function readBody(request) {
  return new Promise(function (resolve, reject) {
    let body = '';
    request.on('data', function (chunk) { body += chunk; if (body.length > 2e6) request.destroy(); });
    request.on('end', function () { resolve(body); });
    request.on('error', reject);
  });
}

function send(response, status, data) {
  const body = JSON.stringify(data);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  response.end(body);
}

const server = http.createServer(async function (request, response) {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (request.method === 'GET' && url.pathname === '/__stats') {
    return send(response, 200, { count: requests.length, requests: requests });
  }
  if (request.method !== 'POST' || url.pathname !== '/v1/chat/completions') {
    return send(response, 404, { error: { message: 'Not found' } });
  }

  const raw = await readBody(request);
  let body;
  try { body = JSON.parse(raw); } catch (error) {
    return send(response, 400, { error: { message: 'Invalid JSON body' } });
  }

  const auth = String(request.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  requests.push({
    time: new Date().toISOString(),
    model: body.model,
    stream: body.stream,
    messages: Array.isArray(body.messages) ? body.messages.length : 0,
    authScheme: auth.split(' ')[0] || '',
    authAccepted: token === 'test-key'
  });

  if (token !== 'test-key') {
    return send(response, 401, { error: { message: 'Invalid API key' } });
  }
  if (body.model !== 'mock-model') {
    return send(response, 404, { error: { message: 'Unknown model' } });
  }

  let texts;
  try {
    texts = JSON.parse(body.messages.find(function (m) { return m.role === 'user'; }).content);
  } catch (error) {
    return send(response, 400, { error: { message: 'User message was not a JSON string array' } });
  }
  if (!Array.isArray(texts)) {
    return send(response, 400, { error: { message: 'Expected a JSON array' } });
  }

  const translations = texts.map(function (text) { return '模拟译文：' + text; });
  await new Promise(function (resolve) { setTimeout(resolve, 120); });
  send(response, 200, {
    id: 'chatcmpl-qingyi-mock',
    object: 'chat.completion',
    model: 'mock-model',
    choices: [{
      index: 0,
      message: { role: 'assistant', content: JSON.stringify(translations) },
      finish_reason: 'stop'
    }],
    usage: { prompt_tokens: 50, completion_tokens: 60, total_tokens: 110 }
  });
});

server.listen(PORT, '127.0.0.1', function () {
  console.log('QY_MOCK_OPENAI_READY http://127.0.0.1:' + PORT + '/v1');
});
