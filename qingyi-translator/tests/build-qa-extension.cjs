'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DEST = path.resolve(__dirname, 'qa-extension');

fs.rmSync(DEST, { recursive: true, force: true });
fs.mkdirSync(DEST, { recursive: true });

for (const entry of ['background.js', 'manifest.json', 'lib', 'content', 'popup', 'options', 'icons']) {
  const source = path.join(ROOT, entry);
  const target = path.join(DEST, entry);
  fs.cpSync(source, target, { recursive: true });
}

const manifestPath = path.join(DEST, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
// QA-only permissions: lets the popup harness read the demo tab's title/URL
// and lets the mock OpenAI endpoint work without a native permission prompt.
manifest.permissions = Array.from(new Set([...(manifest.permissions || []), 'tabs']));
manifest.host_permissions = Array.from(new Set([
  ...(manifest.host_permissions || []),
  'http://127.0.0.1/*',
  'http://localhost/*'
]));
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log('QA extension built at', DEST);
