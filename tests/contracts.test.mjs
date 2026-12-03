import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PUBLIC_FUNCTIONS, OPTION_KEYS, ERROR_CATALOG, DSL_FIELDS, NODE_TYPES } from '../src/shared/contracts.mjs';
import { authorDiagnostic, sanitizeIntentViolations } from '../src/author/diagnostics.mjs';

test('公开 SDK 与 Standard 产物入口及 11 个选项和声明一致', async () => {
  assert.deepEqual(PUBLIC_FUNCTIONS, ['run', 'runArtifact', 'compile', 'compileSource', 'compileArtifact', 'check', 'evalWhen', 'isControlSignal']);
  assert.deepEqual(OPTION_KEYS, ['projectRoot', 'outDir', 'skillsRoot', 'skillCheck', 'remoteSkillHosts', 'trace', 'mermaid', 'fetch', 'signal', 'runId', 'dump']);
  const declaration = await readFile(new URL('../types/index.d.ts', import.meta.url), 'utf8');
  assert.deepEqual([...declaration.matchAll(/export declare function (\w+)/g)].map(x => x[1]), PUBLIC_FUNCTIONS);
  const options = declaration.match(/interface FlowkitOptions \{([\s\S]*?)\n\}/)[1];
  assert.deepEqual([...options.matchAll(/^\s+(\w+)\?:/gm)].map(x => x[1]), OPTION_KEYS);
});

test('错误码与独立定稿快照一致并保留历史诊断编号', async () => {
  const baseline = JSON.parse(await readFile(new URL('./fixtures/contract-codes.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(ERROR_CATALOG), baseline.codes.map(x => x.code));
  assert.deepEqual(Object.values(ERROR_CATALOG).map(x => x.message), baseline.codes.map(x => x.message));
  assert.deepEqual(Object.keys(ERROR_CATALOG).filter(x => ERROR_CATALOG[x].severity === 'warning'), ['FK_C053', 'FK_C059']);
  assert.deepEqual(Object.keys(ERROR_CATALOG).filter(x => ERROR_CATALOG[x].reserved), ['FK_C005', 'FK_R003']);
});

test('字段、类型和目录边界固定且不可改写', async () => {
  assert.deepEqual(Object.keys(NODE_TYPES).sort(), ['action', 'condition', 'human', 'loop', 'node', 'parallel', 'terminal', 'verification']);
  assert.deepEqual(DSL_FIELDS.defineWorkflow, ['id', 'version', 'name', 'nodes', 'contract']);
  assert.equal(NODE_TYPES.node, 'agent');
  assert.ok(Object.isFrozen(DSL_FIELDS.node));
  assert.ok(Object.isFrozen(ERROR_CATALOG.FK_C053));
  assert.throws(() => DSL_FIELDS.node.push('budget'), TypeError);
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(typeof pkg.private, 'boolean');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.engines.node, '>=22.13.0');
  assert.deepEqual(Object.keys(pkg.exports), ['.', './dsl', './capability-graph', './interactive', './mcp', './host', './package.json']);
  assert.deepEqual(pkg.dependencies, { '@devcodex/intent-runtime': '3.0.0',
    '@modelcontextprotocol/node': '2.1.2', '@modelcontextprotocol/server': '2.4.0', acorn: '8.19.0', zod: '4.6.7' });
});

test('Author storage and MCP project all nine SDK rules with the same bounded redaction', () => {
  const code = 'MODEL_OUTPUT_INVALID';
  const message = 'Model output is invalid.';
  const rules = ['STRUCTURE', 'MISSING_REQUIRED', 'TYPE_MISMATCH', 'UNKNOWN_KEY', 'DUPLICATE_ID',
    'REFERENCE_NOT_FOUND', 'SOURCE_INVALID', 'FIELD_OWNERSHIP', 'SEMANTIC_INVARIANT'];
  const secret = 'fixture-private-value';
  const atNode = rules.map(rule => ({ rule, path: `/nodes/0/${secret}`, actual: secret }));
  const reference = { rule: 'REFERENCE_NOT_FOUND', path: '/relatedKeys/8' };
  const violations = [{ rule: secret, rawOutput: secret }, ...atNode, ...Array(10).fill(reference),
    { rule: 'UNKNOWN_KEY', path: '/nodes/9' }];
  const expected = [...rules.map(rule => ({ rule, path: '/nodes/0/*' })), ...Array(10).fill(reference)];
  assert.deepEqual(sanitizeIntentViolations({ code, details: { violations } }), expected);
  const diagnostic = { code, message, intentViolations: violations, rawOutput: secret };
  const projected = { code, message, intentViolations: expected };
  assert.deepEqual(authorDiagnostic(diagnostic), projected);
  assert.deepEqual(authorDiagnostic(projected), projected);
  assert.deepEqual(authorDiagnostic({ ...diagnostic, code: 'FK_C001' }), { code: 'FK_C001', message });
  assert.deepEqual(sanitizeIntentViolations({ code, details: { violations: Array(21).fill(reference) } }), Array(20).fill(reference));
  assert.deepEqual(sanitizeIntentViolations({ code, details: { violations: [...Array(20).fill(null), reference] } }, true), []);
});

test('Intent diagnostic sanitization skips unsafe compact entries without invoking getters or proxies', () => {
  const code = 'MODEL_OUTPUT_INVALID';
  const reference = { rule: 'TYPE_MISMATCH', path: '/nodes/0/key' };
  const trap = () => assert.fail('untrusted diagnostic accessor was invoked');
  const proxy = new Proxy({}, { get: trap, getOwnPropertyDescriptor: trap, ownKeys: trap });
  const list = [null, proxy, { get rule() { return trap(); } }, reference];
  Object.defineProperty(list, 0, { get: trap });
  assert.deepEqual(sanitizeIntentViolations({ code, details: { violations: list } }, true), [reference]);
  assert.deepEqual(sanitizeIntentViolations({ code, details: { violations: proxy } }), []);
  assert.deepEqual(sanitizeIntentViolations({ code, get details() { return trap(); } }), []);
  assert.deepEqual(authorDiagnostic({ code, intentViolations: list }).intentViolations, [reference]);
  assert.equal(authorDiagnostic({ code, get intentViolations() { return trap(); } }).intentViolations, undefined);
});
