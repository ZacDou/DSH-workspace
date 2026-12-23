'use strict';

const path = require('node:path');
const QY = require(path.resolve(__dirname, '..', 'lib', 'constants.js'));
require(path.resolve(__dirname, '..', 'lib', 'translate-service.js'));

async function main() {
  const tests = [
    { provider: 'edge', target: 'zh-Hans', texts: ['Hello world. This is a live translation test.'] },
    { provider: 'bilibili', target: 'zh-Hans', texts: ['Hello world. This is a live translation test.'] },
    { provider: 'mymemory', target: 'zh-Hans', texts: ['Hello world. This is a live translation test.'] },
    { provider: 'smart', target: 'zh-Hans', texts: ['⟦0⟧Hello ⟦1⟧world⟦2⟧, this is ⟦3⟧inline⟦4⟧.'] }
  ];

  let failed = 0;
  for (const item of tests) {
    try {
      const result = await QY.translateBatch(item.texts, item.target, { provider: item.provider });
      console.log('OK', item.provider, '->', result.provider, JSON.stringify(result.translations));
    } catch (error) {
      failed += 1;
      console.error('FAIL', item.provider, error.code, error.message);
    }
  }
  if (failed) process.exitCode = 1;
}

main();
