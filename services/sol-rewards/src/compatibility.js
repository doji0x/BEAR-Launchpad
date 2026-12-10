import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { requireValue } from '../../../base44/shared/solRewards/primitives.js';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

// Startup guard: an npm or vendored IDL change needs an explicit compatibility
// review. This complements (does not replace) finalized program deployment pins.
export function assertSdkCompatibility() {
  const manifest = JSON.parse(read('compatibility.json'));
  requireValue(manifest.schemaVersion === 1 && hash(read('package-lock.json')) === manifest.packageLockSha256, 'SDK_COMPATIBILITY_MISMATCH');
  for (const [name, expected] of Object.entries(manifest.packages)) {
    requireValue(JSON.parse(read(`node_modules/${name}/package.json`)).version === expected.version, 'SDK_COMPATIBILITY_MISMATCH');
    for (const [path, digest] of Object.entries(expected.idlSha256)) requireValue(hash(read(`node_modules/${name}/${path}`)) === digest, 'SDK_COMPATIBILITY_MISMATCH');
  }
  return manifest;
}
