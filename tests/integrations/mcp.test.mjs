import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { createFlowkitHttpHandler, createFlowkitMcpServer } from '../../src/mcp.mjs';
import { fixtureOptions } from './mcp-fixture.mjs';
import { artifactDigest } from '../../src/shared/artifact-identity.mjs';
import { authorDiagnostic } from '../../src/author/diagnostics.mjs';
import { authorIdentity } from '../../src/author/host-target.mjs';
import { planCollectionRename } from '../../src/author/collections.mjs';
import { materializePlan } from '../../src/author/workflow-plan.mjs';

async function directory(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'flowkit-mcp-'));
  const close = [];
  t.after(async () => {
    for (const fn of close.reverse()) await fn();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, close };
}

async function assertClient(client, extended = false) {
  const tools = await client.listTools();
  assert.equal(tools.tools.length, 7);
  assert.ok(!tools.tools.some(tool => tool.name === 'flowkit_collection'));
  assert.ok(tools.tools.some(tool => tool.name === 'flowkit_start_workflow'));
  const result = await client.callTool({ name: 'flowkit_start_workflow', arguments: {
    collectionId: 'test-collection', requestId: 'fixture-start', operation: 'create', goal: 'Create a review workflow'
  } });
  assert.equal(result.isError, undefined);
  const draft = JSON.parse(result.content[0].text);
  assert.equal(draft.status, 'draft');
  assert.equal(draft.choices.collectionName, 'fixture-flows');
  assert.equal(draft.questions[0].recommended, 'standard');
  const resources = await client.listResources();
  assert.equal(resources.resources.length, 2);
  const root = resources.resources.find(resource => resource.name === 'fixture-flows');
  const main = await client.readResource({ uri: root.uri });
  assert.match(main.contents[0].text, /flowkit_start_workflow/);
  assert.doesNotMatch(main.contents[0].text, /flowkit-workflow-author/);
  assert.equal(root.uri.split('/').at(-3), artifactDigest(main.contents[0].text).slice(7));
  await assert.rejects(client.readResource({ uri: root.uri.replace('test-collection', 'another-team') }));
  await assert.rejects(client.readResource({ uri: root.uri.replace(artifactDigest(main.contents[0].text).slice(7), '0'.repeat(64)) }));
  const uri = resources.resources.find(resource => resource.name === 'fixture-review').uri;
  const read = await client.readResource({ uri });
  assert.match(read.contents[0].text, /Review test output/);
  await assert.rejects(client.readResource({ uri: uri.replace('test-project', 'unrelated-project') }));
  await assert.rejects(client.readResource({ uri: uri.replace('test-collection', 'another-team') }));
  await assert.rejects(client.readResource({ uri: uri + '/../secret.txt' }));
  if (extended) {
    const skills = new SkillsClient(client);
    assert.equal(skills.supported, true);
    const catalog = await skills.list();
    assert.equal(catalog.skills.length, 2);
    const mainEntry = catalog.skills.find(skill => skill.frontmatter.name === 'fixture-flows');
    const mainBody = await skills.read(mainEntry, 'SKILL.md');
    assert.equal(mainBody.verified, true);
    assert.equal(mainBody.text, main.contents[0].text);
    const professional = catalog.skills.find(skill => skill.frontmatter.name === 'fixture-review');
    const file = await skills.read(professional, 'references/check.md');
    assert.equal(file.verified, true);
    assert.equal(file.text, 'Inspect the terminal.');
  }
  return draft;
}

test('MCP limit configuration rejects misspelled fields and null without silently choosing defaults', async () => {
  const options = { namespace: 'test-project', collectionIds: ['test-collection'], authorize: () => true };
  for (const limits of [null, [], 'invalid', { pageSze: 1 }, { maxMetadataEntry: 1 }]) {
    assert.throws(() => createFlowkitMcpServer({ ...options, limits }), /MCP limit field/);
  }
  for (const limits of [{ pageSize: null }, { maxResourceBytes: null }, { maxResponseBytes: null },
    { maxResponseBytes: 0 }, { maxResponseBytes: 64.5 }, { maxResponseBytes: Number.MAX_SAFE_INTEGER + 1 },
    { maxMetadataEntries: null }, { pageSize: 0 }, { maxMetadataEntries: 1.5 }]) {
    assert.throws(() => createFlowkitMcpServer({ ...options, limits }), /positive integers/);
  }
  assert.throws(() => createFlowkitMcpServer({ ...options, limits: { maxResponseBytes: 1 } }), /fit an error code/);
  const server = createFlowkitMcpServer({ ...options, limits: { pageSize: 1, maxResourceBytes: 1024,
    maxResponseBytes: 1024, maxMetadataEntries: undefined } });
  await server.close();
});

async function readFixtureDraft(draft, { limits, allow = true, project = true, times = 1 } = {}) {
  let reads = 0;
  const server = createFlowkitMcpServer({ namespace: 't1', collectionIds: [draft.collectionId], limits,
    requestContext: { namespace: 't1' }, authorize: async () => allow,
    authorHost: { readDraft: async ({ draftId }) => { assert.equal(draftId, draft.id); reads++; return draft; } },
    workflowUi: { present: value => project ? { ...value, diagnostics: value.diagnostics.map(authorDiagnostic) } : value } });
  const transport = () => ({ async start() {}, async close() { this.onclose?.(); },
    async send(message) { queueMicrotask(() => this.peer.onmessage?.(structuredClone(message))); } });
  const one = transport(), two = transport();
  one.peer = two; two.peer = one;
  const client = new Client({ name: 'in-memory-draft', version: '1' });
  try {
    await server.connect(one);
    await client.connect(two);
    const results = [];
    for (let i = 0; i < times; i++) {
      const result = await client.callTool({ name: 'flowkit_get_workflow_draft',
        arguments: { draftId: draft.id, collectionId: draft.collectionId } });
      const raw = result.content[0].text;
      results.push({ value: JSON.parse(raw), bytes: Buffer.byteLength(raw), isError: result.isError });
    }
    return { results, reads };
  } finally { await client.close(); await server.close(); }
}

test('MCP reads all diagnostics for the reviewed 120-branch Human repair Plan', async t => {
  // Exact Plan and draft envelope from the independent review counterexample.
  const id = (n, prefix = 'r') => prefix + '-' + String(n).padStart(3, '0') + '-' + 'x'.repeat(58);
  const owner = id(0, 'h'), blocked = id(0, 'b');
  const node = (id, kind, name, options) => ({ id, kind, name, options });
  const plan = { entryNodeId: owner, edges: [], nodes: [
    node(owner, 'human', 'Review', { onApprove: 'done', onReject: id(0), onDecline: blocked, maxRevisions: 0 }),
    ...Array.from({ length: 7 }, (_, i) => node(id(i), 'action', 'Prefix ' + i, { action: 'execute', next: id(i + 1) })),
    ...Array.from({ length: 6 }, (_, i) => node(id(i + 7), 'condition', 'Branch ' + i, { branches: [
      ...Array.from({ length: 19 }, (_, n) => ({ when: 'flag' + n, next: blocked })),
      { when: 'true', next: i === 5 ? owner : id(i + 8) }
    ] })),
    node('done', 'terminal', 'Done', { status: 'succeeded' }), node(blocked, 'terminal', 'Blocked', { status: 'failed' })
  ] };
  const planBytes = Buffer.byteLength(JSON.stringify(plan));
  assert.equal(plan.nodes.length, 16);
  assert.equal(planBytes, 13906);
  const { diagnostics } = await materializePlan({ target: { name: 't1-bound', version: '1.0.0' },
    choices: { executionMode: 'standard' } }, plan, { filename: 'D:/PrivateSource/candidate.workflow.js' });
  const full = diagnostics.map(({ code, message, nodeId, repair }) => ({ code, message, nodeId, repair }));
  assert.equal(full.length, 115);
  const draft = { id: 'draft', collectionId: 'collection', status: 'needs-revision', stateVersion: 2, diagnostics: full };
  const fullBytes = Buffer.byteLength(JSON.stringify(draft));
  assert.equal(fullBytes, 263026);
  for (const limits of [undefined, { maxResponseBytes: undefined }]) {
    const { results, reads } = await readFixtureDraft(draft, { limits, project: false, times: 2 });
    assert.equal(reads, 2);
    for (const result of results) {
      assert.equal(result.isError, undefined);
      assert.equal(result.bytes, fullBytes);
      assert.deepEqual(result.value, draft);
    }
  }

  const fixed = await readFixtureDraft(draft, { limits: { maxResponseBytes: 262144 }, times: 2 });
  assert.equal(fixed.reads, 2);
  for (const { value, bytes, isError } of fixed.results) {
    assert.equal(isError, undefined);
    assert.equal(value.id, draft.id);
    assert.ok(bytes < 262144);
    const restored = value.diagnostics.map(({ repair: { witnessPrefix, ...repair }, ...diagnostic }) => ({
      ...diagnostic, repair: { ...repair, witness: [...witnessPrefix, repair.edge] }
    }));
    assert.deepEqual(restored, full);
    assert.deepEqual(value.diagnostics.map(authorDiagnostic), value.diagnostics);
    assert.ok(!JSON.stringify(value).includes('PrivateSource'));
  }
  const rawLimit = await readFixtureDraft(draft, { limits: { maxResponseBytes: 262144 }, project: false });
  const smallLimit = await readFixtureDraft(draft, { limits: { maxResponseBytes: 4096 } });
  for (const { results: [result] } of [rawLimit, smallLimit]) {
    assert.equal(result.isError, true);
    assert.equal(result.value.error.code, 'FKA_RESPONSE_LIMIT');
    assert.equal(result.value.error.retryable, false);
    assert.deepEqual(result.value.error.recovery, { draftId: draft.id });
  }
  const denied = await readFixtureDraft(draft, { allow: false });
  assert.equal(denied.reads, 0);
  assert.equal(denied.results[0].value.error.code, 'FKA_HOST_OPERATION_FAILED');
  t.diagnostic(`Plan ${planBytes} bytes, ${full.length} diagnostics, draft ${fullBytes} -> ${fixed.results[0].bytes} UTF-8 bytes`);
});

test('MCP enforces an explicit UTF-8 tool response budget at the exact byte boundary', async () => {
  const draft = { id: 'unicode-draft', collectionId: 'collection', goal: '核对流程🧾'.repeat(12) };
  const json = JSON.stringify(draft), bytes = Buffer.byteLength(json);
  assert.ok(bytes > json.length);
  const exact = await readFixtureDraft(draft, { limits: { maxResponseBytes: bytes }, project: false });
  assert.equal(exact.results[0].isError, undefined);
  assert.equal(exact.results[0].bytes, bytes);
  const below = await readFixtureDraft(draft, { limits: { maxResponseBytes: bytes - 1 }, project: false });
  assert.equal(below.results[0].isError, true);
  assert.equal(below.results[0].value.error.code, 'FKA_RESPONSE_LIMIT');
  assert.deepEqual(below.results[0].value.error.recovery, { draftId: draft.id });
});

test('real MCP stdio client reaches the same Author and scoped approved Skill resources', async t => {
  const { dir, close } = await directory(t);
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('./mcp-fixture.mjs', import.meta.url)), path.join(dir, 'host.sqlite')], stderr: 'pipe' });
  transport.stderr.resume();
  const client = new Client({ name: 'flowkit-integration', version: '1.0.0' });
  close.push(() => client.close());
  await client.connect(transport);
  const draft = await assertClient(client);
  const prepared = await client.callTool({ name: 'flowkit_prepare_workflow', arguments: { collectionId: 'test-collection', inputRef: 'fixture-input-' + draft.id } });
  assert.equal(prepared.isError, undefined, JSON.stringify(prepared));
  assert.equal(JSON.parse(prepared.content[0].text).status, 'candidate-ready');
  const startTool = (await client.listTools()).tools.find(item => item.name === 'flowkit_start_workflow');
  assert.ok(Object.hasOwn(startTool.inputSchema.properties, 'includeSource'));
  const withSource = await client.callTool({ name: 'flowkit_start_workflow', arguments: {
    collectionId: 'test-collection', requestId: 'fixture-start-with-source', operation: 'create',
    goal: 'Create a review workflow retaining the source', includeSource: true
  } });
  assert.equal(withSource.isError, undefined, JSON.stringify(withSource));
  assert.equal(JSON.parse(withSource.content[0].text).choices.includeSource, true);
});

test('stdio reports a write awaiting reconciliation and does not duplicate it after reopening', async t => {
  const { dir, close } = await directory(t), database = path.join(dir, 'host.sqlite');
  const connect = async () => {
    const transport = new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('./mcp-fixture.mjs', import.meta.url)), database, 'write-without-result'], stderr: 'pipe' });
    transport.stderr.resume();
    const client = new Client({ name: 'flowkit-reconciliation-test', version: '1.0.0' });
    close.push(() => client.close());
    await client.connect(transport);
    return client;
  };
  const client = await connect();
  const draft = await assertClient(client);
  const request = { name: 'flowkit_prepare_workflow', arguments: { collectionId: 'test-collection', inputRef: 'fixture-input-' + draft.id } };
  const response = await client.callTool(request);
  assert.equal(response.isError, undefined);
  const pending = JSON.parse(response.content[0].text);
  assert.equal(pending.status, 'reconciliation-required');
  assert.equal(pending.reconciliationRequired, true);
  assert.equal(await readFile(database + '.writes', 'utf8'), 'written\n');
  await client.close();
  const reopened = await connect();
  const replay = await reopened.callTool(request);
  assert.equal(replay.isError, undefined);
  const persisted = JSON.parse(replay.content[0].text);
  assert.equal(persisted.id, draft.id);
  assert.equal(persisted.status, 'reconciliation-required');
  assert.equal(await readFile(database + '.writes', 'utf8'), 'written\n');
});

test('HTTP tool errors expose only authorized effect classifications and bounded draft recovery', async t => {
  const { dir, close } = await directory(t);
  const fixture = await fixtureOptions(path.join(dir, 'http-errors.sqlite'));
  close.push(fixture.close);
  let allowed = true, revokeOnFailure = false;
  fixture.options.authorize = async () => allowed;
  fixture.options.resolveAuthoringInput = async () => {
    if (revokeOnFailure) allowed = false;
    throw Object.assign(new Error('Host could not establish the result'), {
      code: 'FIXTURE_EFFECT_UNKNOWN', retryable: false, sideEffectStatus: 'unknown'
    });
  };
  const handler = createFlowkitHttpHandler(() => fixture.options);
  const http = createServer(handler);
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  close.push(() => new Promise((resolve, reject) => http.close(error => error ? reject(error) : resolve())));
  const client = new Client({ name: 'flowkit-http-error-test', version: '1.0.0' });
  close.push(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + http.address().port + '/mcp')));
  const callError = async request => {
    const result = await client.callTool(request);
    assert.equal(result.isError, true);
    return JSON.parse(result.content[0].text).error;
  };
  const prepare = { name: 'flowkit_prepare_workflow', arguments: { collectionId: 'test-collection', inputRef: 'test-ref' } };
  assert.deepEqual(await callError(prepare), {
    code: 'FIXTURE_EFFECT_UNKNOWN', message: 'Host could not establish the result', retryable: false, sideEffectStatus: 'unknown'
  });
  revokeOnFailure = true;
  assert.deepEqual(await callError(prepare), { code: 'FKA_HOST_OPERATION_FAILED', message: 'FlowKit access denied for this collection' });
  allowed = true;
  const start = { name: 'flowkit_start_workflow', arguments: {
    collectionId: 'test-collection', requestId: 'response-limited-draft', operation: 'create', goal: 'Review a scoped draft'
  } };
  fixture.options.limits.maxResponseBytes = 220;
  const limited = await callError(start);
  assert.equal(limited.code, 'FKA_RESPONSE_LIMIT');
  assert.equal(limited.retryable, false);
  assert.equal((await fixture.authorHost.readDraft(limited.recovery, fixture.requestContext)).id, limited.recovery.draftId);
  assert.deepEqual((await callError(start)).recovery, limited.recovery);
  fixture.options.limits.maxResponseBytes = Buffer.byteLength(JSON.stringify({ error: { code: 'FKA_RESPONSE_LIMIT' } }));
  assert.deepEqual(await callError(start), { code: 'FKA_RESPONSE_LIMIT' });
  fixture.options.limits.maxResponseBytes=512;
  let writes=0;
  fixture.options.runWorkflow=async ({executionRef})=>{
    writes++;
    return executionRef==='serialization'?{payload:1n}:{payload:'x'.repeat(1000)};
  };
  for (const [executionRef,code] of [['limit','FKA_RESPONSE_LIMIT'],['serialization','FKA_HOST_OPERATION_FAILED']]) {
    const failure=await callError({name:'flowkit_run_workflow',arguments:{collectionId:'test-collection',
      skillId:'review',candidateHash:'sha256:'+'1'.repeat(64),executionRef}});
    assert.equal(failure.code,code);
    assert.equal(failure.retryable,false);
    assert.equal(failure.sideEffectStatus,'unknown');
    assert.deepEqual(failure.recovery,{executionRef});
  }
  assert.equal(writes,2);
  delete fixture.options.limits.maxResponseBytes;
  fixture.options.runWorkflow = async ({ executionRef }) => executionRef === 'bigint' ? { payload: 1n } : undefined;
  for (const executionRef of ['bigint', 'undefined']) {
    const failure = await callError({ name:'flowkit_run_workflow', arguments:{ collectionId:'test-collection',
      skillId:'review', candidateHash:'sha256:'+'1'.repeat(64), executionRef } });
    assert.equal(failure.code, 'FKA_HOST_OPERATION_FAILED');
    assert.equal(failure.retryable, false);
    assert.equal(failure.sideEffectStatus, 'unknown');
    assert.deepEqual(failure.recovery, { executionRef });
  }
  fixture.options.resolveAuthoringInput = async () => {
    throw Object.assign(new Error('Host error with a non-JSON detail'), {
      code: 'FIXTURE_EFFECT_UNKNOWN', retryable: false, sideEffectStatus: 'unknown', options: [1n]
    });
  };
  assert.deepEqual(await callError(prepare), { code: 'FIXTURE_EFFECT_UNKNOWN', retryable: false, sideEffectStatus: 'unknown' });
});

function sendHttpTool(url, requestId, params) {
  const outbound = httpRequest(url, { method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' } });
  outbound.on('error', () => {});
  outbound.end(JSON.stringify({ jsonrpc: '2.0', id: requestId, method: 'tools/call', params }));
  return outbound;
}

test('HTTP cancellation prevents unadmitted Author work and leaves admitted work available by draft ID', { timeout: 15000 }, async t => {
  const { dir, close } = await directory(t);
  const fixture = await fixtureOptions(path.join(dir, 'client-wait.sqlite'));
  close.push(fixture.close);
  const barrier = Promise.withResolvers();
  fixture.controls.barrier = barrier.promise;
  let dispatched = Promise.withResolvers();
  const invoke = fixture.options.authorHost.advanceTurn, queue = fixture.options.queueAuthoringTurn;
  let active;
  fixture.options.authorHost = { ...fixture.options.authorHost, advanceTurn(...args) {
    active = invoke(...args);
    dispatched.resolve();
    return active;
  } };
  fixture.options.queueAuthoringTurn = (...args) => {
    active = queue(...args);
    dispatched.resolve();
    return active;
  };
  const materialEntered = Promise.withResolvers(), releaseMaterial = Promise.withResolvers();
  let holdMaterial = true, longMaterial = false;
  fixture.options.workflowUi = { present: draft => draft,
    async authoringMaterials({ input }, _context, signal) {
      if (holdMaterial) {
        materialEntered.resolve(signal);
        await releaseMaterial.promise;
      }
      return longMaterial ? { ...input, contextSnapshot: { materials: [{ id: 'long', title: 'Long',
        content: 'A material line.\n'.repeat(1500) }] } } : input;
    }
  };
  const http = createServer(createFlowkitHttpHandler(() => fixture.options));
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  close.push(() => new Promise(resolve => http.close(resolve)));
  const url = new URL('http://127.0.0.1:' + http.address().port + '/mcp');
  async function connect() {
    const client = new Client({ name: 'flowkit-http-wait-test', version: '1.0.0' });
    close.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(url));
    return client;
  }
  const client = await connect();
  const opened = await client.callTool({ name: 'flowkit_start_workflow', arguments: {
    requestId: 'wait-draft', operation: 'create', goal: 'Inspect', executionMode: 'standard'
  } });
  const { id, stateVersion } = JSON.parse(opened.content[0].text);
  const request = { name: 'flowkit_prepare_workflow', arguments: { inputRef: 'fixture-input-' + id } };
  const controller = new AbortController();
  try {
    const outbound = sendHttpTool(url, 'before-admission', request);
    t.after(() => outbound.destroy());
    const transportSignal = await materialEntered.promise;
    const disconnected = once(transportSignal, 'abort', { signal: t.signal });
    outbound.destroy();
    await disconnected;
    holdMaterial = false;
    releaseMaterial.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(active, undefined);
    assert.deepEqual(fixture.calls, []);

    for (const queued of [false, true]) {
      longMaterial = queued;
      const entered = Promise.withResolvers(), authorize = Promise.withResolvers();
      fixture.controls.authorize = async ({ action, signal }) => {
        if (action !== 'advance') return;
        entered.resolve(signal);
        await authorize.promise;
      };
      const duringAuth = sendHttpTool(url, 'authorizing-' + queued, request);
      try {
        const signal = await entered.promise;
        assert.ok(signal instanceof AbortSignal);
        const abort = once(signal, 'abort', { signal: t.signal });
        const denied = assert.rejects(active, { name: 'AbortError' });
        duringAuth.destroy();
        await abort;
        authorize.resolve();
        await denied;
        assert.equal((await fixture.authorHost.readDraft({ draftId: id }, fixture.requestContext)).stateVersion, stateVersion);
        assert.deepEqual(fixture.calls, []);
      } finally { duringAuth.destroy(); authorize.resolve(); }
    }
    fixture.controls.authorize = null;
    longMaterial = false;
    dispatched = Promise.withResolvers();

    const second = await connect();
    const pending = assert.rejects(second.callTool(request, { signal: controller.signal }));
    await dispatched.promise;
    let running;
    do {
      t.signal.throwIfAborted();
      running = await fixture.authorHost.readDraft({ draftId: id }, fixture.requestContext);
      if (running.status !== 'running') await new Promise(resolve => setTimeout(resolve, 5));
    } while (running.status !== 'running');
    controller.abort();
    await pending;
    const reconnected = await connect();
    const read = () => reconnected.callTool({ name: 'flowkit_get_workflow_draft', arguments: { draftId: id } });
    assert.equal(JSON.parse((await read()).content[0].text).status, 'running');
    barrier.resolve();
    const ready = await active;
    const observed = JSON.parse((await read()).content[0].text);
    assert.equal(observed.status, 'candidate-ready', JSON.stringify(observed));
    assert.equal(observed.candidate.hash, ready.candidate.hash);
    assert.equal(fixture.calls.filter(call => call.intent).length, 1);
    assert.equal(fixture.calls.filter(call => call.prepared?.task.node.id === 'proposal').length, 1);
  } finally { releaseMaterial.resolve(); barrier.resolve(); }
});

test('HTTP disconnect reaches an in-flight standalone Capability Graph lookup', { timeout: 5000 }, async t => {
  const { dir, close } = await directory(t);
  const fixture = await fixtureOptions(path.join(dir, 'graph-wait.sqlite'));
  close.push(fixture.close);
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), stopped = Promise.withResolvers();
  fixture.options.workflowUi = { async matchCapability(_input, _context, signal) {
    entered.resolve(signal);
    await release.promise;
    stopped.resolve(signal.aborted);
    signal.throwIfAborted();
  } };
  const http = createServer(createFlowkitHttpHandler(() => fixture.options));
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  close.push(() => new Promise(resolve => http.close(resolve)));
  const url = new URL('http://127.0.0.1:' + http.address().port + '/mcp');
  const outbound = sendHttpTool(url, 'graph', { name: 'flowkit_match_capability', arguments: { goal: 'Find a synthetic capability' } });
  try {
    const signal = await entered.promise;
    assert.ok(signal instanceof AbortSignal);
    const abort = once(signal, 'abort', { signal: t.signal });
    outbound.destroy();
    await abort;
    release.resolve();
    assert.equal(await stopped.promise, true);
  } finally { outbound.destroy(); release.resolve(); }
});

test('real HTTP MCP authenticates requests and returns R-03 S03 clarification before preparing or publishing', async t => {
  const { dir, close } = await directory(t);
  const fixture = await fixtureOptions(path.join(dir, 'http.sqlite'));
  close.push(fixture.close);
  const handler = createFlowkitHttpHandler(request => request.headers.authorization === 'Bearer test-only' ? fixture.options : null);
  const http = createServer((request, response) => { handler(request, response).catch(error => {
    if (!response.headersSent) response.writeHead(500);
    response.end(String(error.message));
  }); });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const port = http.address().port;
  close.push(() => new Promise((resolve, reject) => http.close(error => error ? reject(error) : resolve())));
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  const unauthenticated = await fetch(url, { method: 'POST', body: '{}' });
  assert.equal(unauthenticated.status, 401);
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: 'Bearer test-only' } } });
  const client = new Client({ name: 'flowkit-http-test', version: '1.0.0' });
  close.push(() => client.close());
  await client.connect(transport);
  const unclear = JSON.parse((await client.callTool({ name: 'flowkit_start_workflow', arguments: {
    collectionId: 'test-collection', requestId: 'unclear-delivery', operation: 'create', goal: 'Create a delivery workflow', executionMode: 'standard'
  } })).content[0].text);
  fixture.controls.intentIssue = { id: 'publication-destination', code: 'DESTINATION_UNSPECIFIED', category: 'missing',
    message: 'A destination has not been specified.', sourceRefs: [{ root: 'input', pointer: '' }],
    questions: [{ question: 'Where should the workflow deliver its result?' }],
    clarification: { basis: 'proposed', questionIndex: 0, target: { kind: 'proposedValue', owner: { kind: 'root' }, label: 'Delivery destination' } } };
  const response = await client.callTool({ name: 'flowkit_prepare_workflow', arguments: {
    collectionId: 'test-collection', inputRef: 'fixture-input-' + unclear.id
  } });
  fixture.controls.intentIssue = null;
  assert.equal(response.isError, undefined);
  const pending = JSON.parse(response.content[0].text);
  assert.equal(pending.status, 'needs-clarification');
  assert.equal(pending.candidate, null);
  assert.equal(pending.choices.executionMode, 'standard');
  assert.equal(pending.questions.length, 1);
  assert.equal(pending.questions[0].clarification.binding.issue.code, 'DESTINATION_UNSPECIFIED');
  assert.equal(pending.questions[0].recommended, 'keep-draft');
  assert.equal(pending.questions[0].customAllowed, true);
  assert.equal(pending.questions[0].question, 'Where should the workflow deliver its result?');
  assert.deepEqual(pending.questions[0].clarification.binding.answerForm, { kind: 'open' });
  assert.deepEqual(fixture.calls.map(call => Boolean(call.intent)), [true]);
  assert.equal(fixture.calls[0].intent.input, unclear.goal);
  const ungroundedStart = await client.callTool({ name: 'flowkit_start_workflow', arguments: {
    collectionId: 'test-collection', requestId: 'ungrounded-delivery', operation: 'create', goal: 'Create a delivery workflow', executionMode: 'standard'
  } });
  const ungroundedDraft = JSON.parse(ungroundedStart.content[0].text);
  fixture.controls.intentGap = 'publication-destination';
  const ungrounded = await client.callTool({ name: 'flowkit_prepare_workflow', arguments: {
    collectionId: 'test-collection', inputRef: 'fixture-input-' + ungroundedDraft.id
  } });
  fixture.controls.intentGap = null;
  assert.equal(ungrounded.isError, undefined);
  const blocked = JSON.parse(ungrounded.content[0].text);
  assert.equal(blocked.status, 'needs-revision');
  assert.equal(blocked.diagnostics[0].code, 'FKA_INTENT_CLARIFICATION_UNVERIFIED');
  assert.deepEqual(blocked.questions, []);
  assert.equal(blocked.candidate, undefined);
  assert.deepEqual(fixture.calls.map(call => Boolean(call.intent)), [true, true]);
  const rejectedStart = await client.callTool({ name: 'flowkit_start_workflow', arguments: {
    collectionId: 'test-collection', requestId: 'rejected-review', operation: 'create', goal: 'Inspect the rejected review'
  } });
  const rejectedDraft = JSON.parse(rejectedStart.content[0].text);
  fixture.controls.reviewFindings = [{ message: 'The declared action needs review.', nodeIds: ['work'] }];
  const rejectedResult = await client.callTool({ name: 'flowkit_prepare_workflow',
    arguments: { collectionId: 'test-collection', inputRef: 'fixture-input-' + rejectedDraft.id } });
  fixture.controls.reviewFindings = [];
  assert.equal(rejectedResult.isError, undefined);
  const rejected = JSON.parse(rejectedResult.content[0].text);
  assert.equal(rejected.status, 'needs-revision');
  assert.equal(rejected.reviewRejection.candidateHash, rejected.candidate.hash);
  const viewed = await client.callTool({ name: 'flowkit_review_candidate', arguments: { collectionId: 'test-collection',
    draftId: rejected.id, candidateHash: rejected.candidate.hash, previousHash: rejected.previousHash } });
  assert.equal(viewed.isError, undefined);
  const failure = JSON.parse(viewed.content[0].text);
  assert.deepEqual(failure.rejection, rejected.reviewRejection);
  assert.equal(failure.receipt, null);
  const draft = await assertClient(client, true);
  const prepared = await client.callTool({name:'flowkit_prepare_workflow',arguments:{collectionId:'test-collection',inputRef:'fixture-input-' + draft.id}});
  assert.equal(prepared.isError,undefined);
  const ready = JSON.parse(prepared.content[0].text), {candidate} = ready;
  assert.equal(ready.status, 'candidate-ready');
  const identity={collectionId:'test-collection',draftId: ready.id,candidateHash:candidate.hash,previousHash:null};
  const review=await client.callTool({name:'flowkit_review_candidate',arguments:identity});
  const reviewed = JSON.parse(review.content[0].text);
  assert.equal(reviewed.diff.files.length,3);
  const publication = { ...identity, expectedStateVersion: ready.stateVersion, publicationId: 'publication', reviewRef: reviewed.receipt.reviewRef };
  const refused=await client.callTool({name:'flowkit_publish_candidate',arguments:{...publication,approvalRef:'denied'}});
  assert.equal(refused.isError,true);
  fixture.approve('fixture-approved', candidate.hash);
  fixture.options.limits.maxResponseBytes=235;
  const published=await client.callTool({name:'flowkit_publish_candidate',arguments:{...publication,approvalRef:'fixture-approved'}});
  assert.equal(published.isError,true);
  const publicationError=JSON.parse(published.content[0].text).error;
  assert.equal(publicationError.code,'FKA_RESPONSE_LIMIT');
  assert.equal(publicationError.sideEffectStatus,'known');
  assert.equal(publicationError.retryable,false);
  assert.deepEqual(publicationError.recovery,{draftId:ready.id,publicationId:'publication'});
  const recovered=await client.callTool({name:'flowkit_review_candidate',arguments:{...identity,publicationId:'publication'}});
  assert.equal(recovered.isError,undefined,JSON.stringify(recovered));
  const saved=JSON.parse(recovered.content[0].text);
  assert.equal(saved.status,'saved');
  assert.equal(saved.candidateHash,candidate.hash);
  assert.equal(saved.publicationId,'publication');
  assert.equal(saved.generation,undefined);
  assert.equal(saved.storeId,undefined);
  delete fixture.options.limits.maxResponseBytes;
  const executed=await client.callTool({name:'flowkit_run_workflow',arguments:{collectionId:'test-collection',skillId:ready.target.skillId,candidateHash:candidate.hash,executionRef:'fixture-execution'}});
  assert.equal(executed.isError,undefined);
  assert.equal(JSON.parse(executed.content[0].text).terminal,'done');
  const allResources = await client.listResources();
  assert.equal(allResources.resources.length, 3);
  assert.ok(allResources.resources.some(resource => resource.uri.includes(candidate.hash.slice(7))));
  const collectionAuthorization=fixture.options.authorize;
  let checks=0;
  fixture.options.authorize=async()=>{if(++checks===2)fixture.revoke();return true;};
  const receiptDenied=await client.callTool({name:'flowkit_review_candidate',arguments:{...identity,publicationId:'publication'}});
  assert.equal(receiptDenied.isError,true);
  assert.ok(!receiptDenied.content[0].text.includes(candidate.hash));
  fixture.options.authorize=collectionAuthorization;
  fixture.revoke();
  await assert.rejects(client.listResources());
  for (const { uri } of allResources.resources) await assert.rejects(client.readResource({ uri }));
});

test('I3 S26/S27/S46/S68/S87/S108/S109: distinct HTTP subjects use one durable service and never inherit previous request authority', async t => {
  const { dir, close } = await directory(t); const fixture = await fixtureOptions(path.join(dir, 'subjects.sqlite')); close.push(fixture.close);
  const handler = createFlowkitHttpHandler(request => {
    const principalId = request.headers.authorization === 'A' ? 'fixture-user' : 'denied';
    return fixture.optionsFor({ ...fixture.requestContext, principalId });
  });
  const http = createServer(handler); http.listen(0, '127.0.0.1'); await once(http, 'listening');
  close.push(() => new Promise(resolve => http.close(resolve)));
  const url = new URL(`http://127.0.0.1:${http.address().port}/mcp`), clients = [];
  for (const identity of ['A', 'B']) {
    const client = new Client({ name: identity, version: '1' }); clients.push(client); close.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: identity } } }));
  }
  const authorizedResources = (await clients[0].listResources()).resources;
  assert.equal(authorizedResources.length, 2);
  await assert.rejects(clients[1].listResources());
  for (const { uri } of authorizedResources) await assert.rejects(clients[1].readResource({ uri }));
  const started = await clients[0].callTool({ name: 'flowkit_start_workflow', arguments: { collectionId: 'test-collection', requestId: 'subject', operation: 'create', goal: 'Inspect' } });
  const draft = JSON.parse(started.content[0].text);
  const prepared = await clients[0].callTool({ name: 'flowkit_prepare_workflow', arguments: { collectionId: 'test-collection', inputRef: 'fixture-input-' + draft.id } });
  const ready = JSON.parse(prepared.content[0].text); assert.equal(ready.status, 'candidate-ready');
  assert.equal(ready.baselineEvidence, undefined); assert.equal(ready.authorizedRequest, undefined); assert.equal(ready.publications, undefined);
  const identity = { collectionId: 'test-collection', draftId: ready.id, candidateHash: ready.candidate.hash, previousHash: null };
  assert.equal((await clients[1].callTool({ name: 'flowkit_review_candidate', arguments: identity })).isError, true);
  assert.equal((await clients[0].callTool({ name: 'flowkit_prepare_workflow', arguments: { collectionId: 'test-collection', inputRef: 'fixture-input-' + draft.id, requestContext: { principalId: 'forged' } } })).isError, true);
  await clients[0].close();
  assert.equal((await fixture.authorHost.readDraft({ draftId: ready.id }, fixture.requestContext)).candidate.hash, ready.candidate.hash);
  fixture.approve('fixture-approved', ready.candidate.hash); fixture.revoke();
  await assert.rejects(fixture.authorHost.publish({ ...identity, expectedStateVersion: ready.stateVersion, publicationId: 'revoked',
    reviewRef: ready.reviewReceipt.reviewRef, approvalRef: 'fixture-approved' }, fixture.requestContext), /denied/);
  assert.equal(fixture.options.store.readActive('test-collection', ready.target.skillId), null);
});

test('I3 S106: disconnecting HTTP stops the request waiter while the shared independently executing turn commits', async t => {
  const { dir, close } = await directory(t); const fixture = await fixtureOptions(path.join(dir, 'disconnect.sqlite')); close.push(fixture.close);
  let release; fixture.controls.barrier = new Promise(resolve => { release = resolve; });
  close.push(() => release());
  const handler = createFlowkitHttpHandler(() => fixture.options);
  const http = createServer((req, res) => { handler(req, res).catch(() => { if (!res.writableEnded) res.end(); }); });
  http.listen(0, '127.0.0.1'); await once(http, 'listening'); close.push(() => new Promise(resolve => http.close(resolve)));
  const client = new Client({ name: 'disconnect', version: '1' }); close.push(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.address().port}/mcp`)));
  const started = await client.callTool({ name: 'flowkit_start_workflow', arguments: { collectionId: 'test-collection', requestId: 'disconnect', operation: 'create', goal: 'Inspect' } });
  const draft = JSON.parse(started.content[0].text);
  const waiting = client.callTool({ name: 'flowkit_prepare_workflow', arguments: { collectionId: 'test-collection', inputRef: 'fixture-input-' + draft.id } }).catch(() => null);
  for (let attempt = 0; attempt < 100 && !fixture.calls.some(call => call.prepared); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(fixture.calls.some(call => call.prepared)); await client.close(); release(); await waiting;
  let result;
  for (let attempt = 0; attempt < 100; attempt++) {
    result = await fixture.authorHost.readDraft({ draftId: draft.id }, fixture.requestContext);
    if (result.status === 'candidate-ready') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(result.status, 'candidate-ready', JSON.stringify(result.diagnostics));
});


// The two collections are registered and published in one real SQLite service,
// not merely two draft labels. The model port remains a controlled fixture.
test('one HTTP MCP service selects authorized collections and isolates same-name published Skills', async t => {
  const { dir, close } = await directory(t);
  const file = path.join(dir, 'multi-collection.sqlite');
  const first = 'test-collection', second = 'other-collection';
  const fixture = await fixtureOptions(file, first, 'test-project', [{ id: second, name: 'other-flows' }]);
  close.push(fixture.close);
  const scopes = { A: [first], B: [second], Both: [first, second], Ambiguous: [first, second],
    RevokedDefault: [second], Ui: [first, second] };
  let exports = 0, matched;
  const handler = createFlowkitHttpHandler(req => {
    const key = req.headers.authorization;
    if (!Object.hasOwn(scopes, key)) return null;
    const context = { ...fixture.requestContext, sessionId: key, authorizedCollections: scopes[key] };
    const options = fixture.optionsFor(context);
    if (['Both', 'RevokedDefault', 'Ui'].includes(key)) options.defaultCollectionId = first;
    if (key === 'Ui') options.workflowUi = {
      present: draft => draft, review: result => result,
      async export(input) { exports++; return { collectionId: input.collectionId }; },
      async add() { throw new Error('Not used'); },
      async matchCapability(input) { matched = input; return input; }
    };
    return options;
  });
  const http = createServer(handler);
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  close.push(() => new Promise(resolve => http.close(resolve)));
  const url = new URL('http://127.0.0.1:' + http.address().port + '/mcp');
  const clients = {};
  for (const key of Object.keys(scopes)) {
    const client = clients[key] = new Client({ name: key, version: '1' });
    close.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: key } } }));
  }
  async function call(client, name, args) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  }
  async function denied(client, name, args) {
    await client.callTool({ name, arguments: args }).then(result => assert.equal(result.isError, true),
      error => assert.ok(error instanceof Error));
  }
  const a = clients.A, b = clients.B, both = clients.Both;
  const ar = (await a.listResources()).resources, br = (await b.listResources()).resources;
  assert.equal(ar.length, 2); assert.equal(br.length, 2);
  const professional = resources => resources.find(item => item.name === 'fixture-review').uri;
  assert.match((await a.readResource({ uri: professional(ar) })).contents[0].text, /Review test output/);
  assert.match((await b.readResource({ uri: professional(br) })).contents[0].text, /Review other collection output/);
  await assert.rejects(a.readResource({ uri: professional(br) }));
  await assert.rejects(b.readResource({ uri: professional(ar) }));
  assert.equal((await both.listResources()).resources.length, 4);

  const start = { requestId: 'same-request', operation: 'create', goal: 'Inspect', executionMode: 'standard' };
  const draftA = await call(a, 'flowkit_start_workflow', start);
  const draftB = await call(b, 'flowkit_start_workflow', start);
  assert.equal(draftA.collectionId, first); assert.equal(draftB.collectionId, second);
  assert.notEqual(draftA.id, draftB.id);
  assert.equal((await call(both, 'flowkit_start_workflow', start)).id, draftA.id);
  assert.equal((await call(both, 'flowkit_start_workflow', { ...start, collectionId: second })).id, draftB.id);
  await denied(clients.Ambiguous, 'flowkit_start_workflow', start);
  await denied(clients.RevokedDefault, 'flowkit_start_workflow', start);
  assert.equal((await call(clients.RevokedDefault, 'flowkit_start_workflow', { ...start, collectionId: second })).id, draftB.id);
  await denied(a, 'flowkit_start_workflow', { ...start, collectionId: second });
  await denied(both, 'flowkit_prepare_workflow', { collectionId: first, inputRef: 'fixture-input-' + draftB.id });

  const readyA = await call(a, 'flowkit_prepare_workflow', { inputRef: 'fixture-input-' + draftA.id });
  const readyB = await call(b, 'flowkit_prepare_workflow', { inputRef: 'fixture-input-' + draftB.id });
  const published = [];
  for (const [client, ready, collectionId, approvalRef] of [
    [a, readyA, first, 'approved-a'], [b, readyB, second, 'approved-b']
  ]) {
    assert.equal(ready.status, 'candidate-ready');
    assert.equal(ready.candidate.manifest.collectionId, collectionId);
    assert.equal(ready.candidate.manifest.name, 'test-workflow');
    const identity = { draftId: ready.id, candidateHash: ready.candidate.hash, previousHash: null };
    const reviewed = await call(client, 'flowkit_review_candidate', identity);
    fixture.approve(approvalRef, ready.candidate.hash);
    const receipt = await call(client, 'flowkit_publish_candidate', { ...identity, expectedStateVersion: ready.stateVersion,
      publicationId: 'same-publication', reviewRef: reviewed.receipt.reviewRef, approvalRef });
    assert.equal(receipt.status, 'saved');
    assert.equal(receipt.candidateHash, ready.candidate.hash);
    const replay = await call(client, 'flowkit_review_candidate', { ...identity, publicationId: 'same-publication' });
    assert.equal(replay.candidateHash, ready.candidate.hash);
    const executed = await call(client, 'flowkit_run_workflow', { skillId: ready.target.skillId,
      candidateHash: ready.candidate.hash, executionRef: 'fixture-execution' });
    assert.equal(executed.terminal, 'done');
    published.push(identity);
  }
  assert.notEqual(readyA.candidate.hash, readyB.candidate.hash);
  assert.equal(fixture.options.store.readVersion(first, readyB.target.skillId, readyB.candidate.hash), null);
  assert.equal(fixture.options.store.readVersion(second, readyA.target.skillId, readyA.candidate.hash), null);
  assert.equal((await a.listResources()).resources.length, 3);
  assert.equal((await b.listResources()).resources.length, 3);
  assert.equal((await both.listResources()).resources.length, 6);
  await denied(a, 'flowkit_review_candidate', { ...published[1], collectionId: second, publicationId: 'same-publication' });
  await denied(both, 'flowkit_review_candidate', { ...published[1], collectionId: first, publicationId: 'same-publication' });
  await denied(clients.Ui, 'flowkit_export_workflow', { collectionId: first, draftId: readyB.id, candidateHash: readyB.candidate.hash });
  assert.equal(exports, 0);
  assert.equal((await call(clients.Ui, 'flowkit_export_workflow', { collectionId: second, draftId: readyB.id,
    candidateHash: readyB.candidate.hash })).collectionId, second);
  assert.equal(exports, 1);
  await call(clients.Ui, 'flowkit_match_capability', { collectionId: second, goal: 'Inspect' });
  assert.deepEqual(matched, { collectionId: second, goal: 'Inspect' });

  // The former MCP adapter supplied collectionName as a derived choice.
  // Persist that exact old request before renaming the real collection.
  const oldStart = { ...start, requestId: 'old-name-request' };
  const oldDraft = await fixture.authorHost.start({ collectionId: first, requestId: oldStart.requestId,
    operation: oldStart.operation, goal: oldStart.goal,
    choices: { collectionName: 'fixture-flows', executionMode: oldStart.executionMode } }, fixture.requestContext);
  const snapshot = fixture.options.store.readCollectionMetadata(first, { limit: 10001 });
  const rename = planCollectionRename({ id: first, name: 'renamed-flows' },
    [snapshot.collection, fixture.options.store.readCollectionMetadata(second, { limit: 1 }).collection], {
      directoryOwner: () => null,
      previewMigration: () => ({ expectedSnapshotHash: authorIdentity(snapshot), hostMapping: null,
        workflowReferences: [], mcpResources: [] })
    });
  await fixture.authorHost.createMcpOptions(fixture.requestContext).applyCollectionPlan(rename, 'reviewed-rename', fixture.requestContext);
  const replay = await call(a, 'flowkit_start_workflow', start);
  assert.equal(replay.id, draftA.id);
  assert.equal(replay.status, 'saved');
  assert.equal(replay.candidate.hash, readyA.candidate.hash);
  assert.equal((await call(a, 'flowkit_start_workflow', oldStart)).id, oldDraft.id);
  await denied(a, 'flowkit_start_workflow', { ...oldStart, goal: 'Changed goal' });
  const afterRename = await call(a, 'flowkit_start_workflow', { ...start, requestId: 'after-rename' });
  assert.equal(afterRename.collectionId, first);
  assert.equal(afterRename.choices.collectionName, 'renamed-flows');
  assert.equal(fixture.options.store.readVersion(first, readyA.target.skillId, readyA.candidate.hash).hash, readyA.candidate.hash);
  assert.equal(fixture.options.store.readCollectionMetadata(second, { limit: 1 }).collection.name, 'other-flows');
  assert.ok((await a.listResources()).resources.some(item => item.name === 'renamed-flows'));
});
