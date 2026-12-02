import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { Parser } from 'tar';
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export function verifyRegistryBytes(bytes, metadata, manifest) {
  assert.equal(metadata.name, '@devcodex-labs/flowkit'); assert.equal(metadata.version, manifest.version);
  assert.equal(manifest.name, metadata.name); assert.equal(sha256(bytes), manifest.sha256, 'Public tarball differs from reviewed candidate');
  const match = /^(sha256|sha384|sha512)-([A-Za-z0-9+/]+={0,2})$/.exec(metadata.dist?.integrity ?? '');
  assert.ok(match, 'Missing supported registry dist.integrity');
  assert.equal(createHash(match[1]).update(bytes).digest('base64'), match[2], 'Registry integrity mismatch');
}
export async function archiveFiles(bytes, { maxMetaEntrySize = 1024 * 1024 } = {}) {
  assert.ok(bytes.length <= 4 * 1024 * 1024, 'Archive too large');
  const raw = gunzipSync(bytes, { maxOutputLength: 16 * 1024 * 1024 });
  const files = new Map();
  const parser = new Parser({ strict: true, maxMetaEntrySize });
  parser.push(raw);
  parser.end();
  let current, event;
  while ((event = parser.next()) && event.type !== 'end') {
    if (event.type === 'entry') {
      const { entry } = event;
      assert.ok(!entry.ignore && !entry.unsupported && !entry.invalid, `Ignored tar member is not permitted: ${entry.path}`);
      const name = entry.path.startsWith('package/') ? entry.path.slice(8) : '';
      assert.ok(name && entry.type === 'File' && !path.posix.isAbsolute(name) && !/[\\\0]/.test(name) &&
        !name.split('/').some(part => !part || part === '..' || part === '.') && !files.has(name),
      `Invalid or duplicate archive member ${entry.path}`);
      assert.ok(Number.isSafeInteger(entry.size) && entry.size >= 0, `Invalid archive member size: ${entry.path}`);
      current = { name, start: parser.offset, size: entry.size };
    } else if (event.type === 'entryEnd') {
      const { name, start, size } = current;
      assert.equal(parser.offset - start, 512 * Math.ceil(size / 512), `Truncated archive member ${name}`);
      files.set(name, raw.subarray(start, start + size));
      current = undefined;
    }
  }
  // tar v8 stops at the first zero block and silently drops the remaining input.
  const tail = raw.subarray(parser.position);
  assert.ok(event?.type === 'end' && !current && parser.offset === parser.position + 512 &&
    tail.length >= 1024 && tail.length % 512 === 0 && tail.every(byte => byte === 0),
  'Invalid tar archive end marker or nonzero trailing data');
  assert.ok(files.has('package.json'), 'Package archive is missing package.json');
  return files;
}
export async function verifyInstalledArchive(installed, bytes) {
  const expected = await archiveFiles(bytes);
  async function list(dir, prefix = '') {
    const result = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!prefix && entry.name === 'node_modules') continue;
      assert.ok(!entry.isSymbolicLink(), `Installed link ${entry.name}`);
      const name = path.posix.join(prefix, entry.name);
      if (entry.isDirectory()) result.push(...await list(path.join(dir, entry.name), name));
      else { assert.ok(entry.isFile()); result.push(name); }
    } return result;
  }
  assert.deepEqual((await list(installed)).sort(), [...expected.keys()].sort(), 'Installed package file set differs');
  for (const [file, content] of expected) assert.equal(sha256(await readFile(path.join(installed, file))), sha256(content), `Installed bytes differ: ${file}`);
  return { files: expected.size, sha256: sha256(bytes) };
}
