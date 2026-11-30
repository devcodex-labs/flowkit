import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkCapabilityDocuments } from './check-capability-documents.mjs';

test('Capability Graph Provider references resolve to the exact published documentation catalog', async () => {
  const result = await checkCapabilityDocuments();
  assert.equal(result.providerVersion, '1.0.12');
  assert.equal(result.documents.length, 13);
  assert.equal(new Set(result.documents.map(item => item.commit)).size, 1);
  assert.ok(result.documents.some(item => item.id === 'flowkit-doc-compiler-errors' &&
    item.path === 'website/content/troubleshooting/compiler.mdx'));
});
