export async function fetchJson(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error('HTTP ' + response.status + ' for ' + url);
  return response.json();
}

export async function connect(wsUrl) {
  const socket = new WebSocket(wsUrl);
  await new Promise(function (resolve, reject) {
    const timer = setTimeout(function () { reject(new Error('WebSocket connect timeout')); }, 8000);
    socket.addEventListener('open', function () { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener('error', function () { clearTimeout(timer); reject(new Error('WebSocket connect error')); }, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();
  socket.addEventListener('message', function (event) {
    let message;
    try { message = JSON.parse(String(event.data)); } catch (error) { return; }
    if (message.id) {
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message || JSON.stringify(message.error)));
      else waiter.resolve(message.result || {});
      return;
    }
    const handlers = listeners.get(message.method) || [];
    handlers.forEach(function (handler) { try { handler(message.params || {}); } catch (error) {} });
  });

  return {
    send: function (method, params) {
      const id = nextId++;
      return new Promise(function (resolve, reject) {
        pending.set(id, { resolve: resolve, reject: reject });
        socket.send(JSON.stringify({ id: id, method: method, params: params || {} }));
        setTimeout(function () {
          if (pending.has(id)) {
            pending.delete(id);
            reject(new Error('CDP timeout: ' + method));
          }
        }, 90000);
      });
    },
    on: function (method, handler) {
      const current = listeners.get(method) || [];
      current.push(handler);
      listeners.set(method, current);
      return function () {
        listeners.set(method, (listeners.get(method) || []).filter(function (h) { return h !== handler; }));
      };
    },
    close: function () { try { socket.close(); } catch (error) {} }
  };
}

export async function evaluate(client, expression, options) {
  const opts = options || {};
  const result = await client.send('Runtime.evaluate', {
    expression: expression,
    awaitPromise: opts.awaitPromise !== false,
    returnByValue: true,
    userGesture: opts.userGesture !== false
  });
  if (result.exceptionDetails) {
    const description = result.exceptionDetails.exception && result.exceptionDetails.exception.description;
    throw new Error('Evaluation failed: ' + (description || result.exceptionDetails.text || 'unknown error'));
  }
  return result.result ? result.result.value : undefined;
}

export async function targets(port) {
  return fetchJson('http://127.0.0.1:' + port + '/json/list');
}

export async function waitFor(predicate, options) {
  const opts = options || {};
  const deadline = Date.now() + (opts.timeoutMs || 20000);
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise(function (resolve) { setTimeout(resolve, opts.intervalMs || 200); });
  }
  throw new Error('waitFor timeout' + (lastError ? ': ' + lastError.message : ''));
}
