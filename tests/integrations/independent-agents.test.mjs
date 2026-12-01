import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createIndependentAgentAdapter } from '../../src/host.mjs';

const task = (runId = 'run-a', artifactHash = 'artifact-a') => ({ task: { workflow: { artifactHash }, run: { runId },
  node: { id: 'work' }, execution: { requestId: 'request-a' }, input: { value: runId } } });
const binding = ({ artifactHash, runId, nodeId }) => ({ artifactHash, runId, nodeId, subjectId: runId,
  sessionId: runId, workspaceRef: runId, permissionRef: 'fixture-permissions',
  runAgentTask: async () => ({ status: 'succeeded', result: {}, events: [] }) });

test('independent agent rejects misspelled Host limits', () => {
  const options={scope:'fixture',select:binding,authorize:()=>true};
  assert.throws(()=>createIndependentAgentAdapter({...options,limits:{maxConcurent:1}}), /Unknown Independent Agent limit field/);
  assert.equal(createIndependentAgentAdapter({...options,limits:{maxConcurrent:1}}).status().activeExecutions,0);
});

test('two real worker processes receive separate Runs and working directories through Host routing', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'flowkit-subjects-'));
  const children = [];
  t.after(async () => {
    for (const child of children) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
    await rm(root, { recursive: true, force: true });
  });
  const workers = new Map();
  for (const runId of ['run-a', 'run-b']) {
    const cwd = path.join(root, runId);
    await mkdir(cwd);
    const child = fork(fileURLToPath(new URL('./independent-worker.mjs', import.meta.url)), [], {
      cwd, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH } });
    children.push(child);
    workers.set(runId, { child, cwd });
  }
  const adapter = createIndependentAgentAdapter({ scope: 'project-a', authorize: () => true,
    select: async request => {
      const { child, cwd } = workers.get(request.runId);
      return { ...binding(request), subjectId: `process-${child.pid}`, workspaceRef: cwd,
        async runAgentTask(prepared) {
          const reply = once(child, 'message');
          child.send(prepared);
          return (await reply)[0];
        } };
    } });
  const [first, second] = await Promise.all([adapter.runAgentTask(task('run-a')), adapter.runAgentTask(task('run-b'))]);
  assert.equal(first.status, 'succeeded');
  assert.equal(second.status, 'succeeded');
  assert.notEqual(first.result.pid, second.result.pid);
  assert.notEqual(first.result.cwd, second.result.cwd);
  assert.equal(first.result.value, 'run-a');
  assert.equal(second.result.value, 'run-b');
  assert.equal(first.events[0].runId, 'run-a');
  adapter.releaseRun('artifact-a', 'run-a');
  adapter.releaseRun('artifact-a', 'run-b');
  assert.deepEqual(adapter.status(), { activeExecutions: 0, sessionBindings: 0 });
});

test('same Node ID cannot reuse the wrong Artifact session or self-review subject', async () => {
  const adapter = createIndependentAgentAdapter({ scope: 'project', authorize: () => true,
    select: async request => ({ ...binding(request), sessionId: 'fixed-session' }) });
  assert.equal((await adapter.runAgentTask(task())).status, 'succeeded');
  const otherArtifact = await adapter.runAgentTask(task('run-a', 'artifact-b'));
  assert.equal(otherArtifact.failure.code, 'agent-binding-rejected');
  const reviewer = createIndependentAgentAdapter({ scope: 'project', authorize: () => true, select: async request => binding(request),
    independentFrom: () => ({ subjectId: 'run-a', sessionId: 'other', workspaceRef: 'other' }) });
  const rejected = await reviewer.runAgentTask(task());
  assert.match(rejected.failure.message, /independent review/);
  assert.equal(rejected.failure.sideEffectStatus, 'none');
});

test('cancelled or late work retains physical capacity until its actual completion', async () => {
  let finish;
  const adapter = createIndependentAgentAdapter({ scope: 'project', authorize: () => true,
    limits: { maxConcurrent: 1, timeoutMs: 20 }, select: async request => ({ ...binding(request),
      runAgentTask: () => new Promise(resolve => { finish = resolve; }) }) });
  const keepAlive = setTimeout(() => {}, 100);
  const result = await adapter.runAgentTask(task());
  clearTimeout(keepAlive);
  assert.equal(result.failure.code, 'agent-deadline');
  assert.equal(result.failure.sideEffectStatus, 'unknown');
  assert.equal(adapter.status().activeExecutions, 1);
  assert.throws(() => adapter.releaseRun('artifact-a', 'run-a'), /still active/);
  const blocked = await adapter.runAgentTask(task('run-b'));
  assert.equal(blocked.failure.code, 'agent-capacity');
  finish({ status: 'succeeded', result: { late: true }, events: [] });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(adapter.status().activeExecutions, 0);
  assert.equal(result.status, 'failed');
  adapter.releaseRun('artifact-a', 'run-a');
});

test('S2 Independent Agent only takes declared deadlines and keeps the earlier parent or task limit', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const realTimeout = AbortSignal.timeout;
  const timers = [];
  t.mock.method(AbortSignal, 'timeout', ms => {
    timers.push(ms);
    return realTimeout(ms);
  });
  const parent = new AbortController();
  const noLimit = createIndependentAgentAdapter({ scope: 'optional', authorize: () => true,
    select: async request => ({ ...binding(request), async runAgentTask(_task, { signal }) {
      assert.equal(signal, parent.signal);
      now += 31000;
      return { status: 'succeeded', result: {}, events: [] };
    } }) });
  assert.equal((await noLimit.runAgentTask(task(), { signal: parent.signal })).status, 'succeeded');
  assert.deepEqual(timers, []);
  const bounded = createIndependentAgentAdapter({ scope: 'optional', authorize: () => true, select: binding,
    limits: { timeoutMs: 2000 } });
  for (const [parentMs, taskMs] of [[500, 1000], [1500, 700], [5000, 6000]]) {
    const prepared = task();
    prepared.task.execution.deadlineMs = now + taskMs;
    assert.equal((await bounded.runAgentTask(prepared, { deadlineMs: now + parentMs })).status, 'succeeded');
  }
  assert.deepEqual(timers, [500, 700, 2000]);
  const expired = await bounded.runAgentTask(task(), { deadlineMs: now - 1 });
  assert.equal(expired.failure.code, 'agent-deadline');
  assert.equal(expired.failure.sideEffectStatus, 'none');
});

test('S2-09 expiry before dispatch wins even while the deadline timer is delayed', async t => {
  for (const source of ['Host', 'Task', 'Parent']) await t.test(source, async subtest => {
    let now = Date.now();
    subtest.mock.method(Date, 'now', () => now);
    let dispatches = 0;
    const prepared = task();
    if (source === 'Task') prepared.task.execution.deadlineMs = now + 10;
    const adapter = createIndependentAgentAdapter({ scope: 'expiry', authorize: () => true,
      ...(source === 'Host' ? { limits: { timeoutMs: 10 } } : {}),
      select(request) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
        now += 30;
        return { ...binding(request), async runAgentTask() {
          dispatches++;
          return { status: 'succeeded', result: {}, events: [] };
        } };
      } });
    const result = await adapter.runAgentTask(prepared, source === 'Parent' ? { deadlineMs: now + 10 } : {});
    assert.equal(result.failure?.code, 'agent-deadline');
    assert.equal(result.failure.sideEffectStatus, 'none');
    assert.equal(dispatches, 0);
    assert.equal(adapter.status().sessionBindings, 0);
  });
});

test('S2-09 a result at the absolute deadline is fenced and cancellation cleanup retains capacity', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let cleanup, cancellations = 0, dispatches = 0, bindingSignal;
  const deadline = now + 10;
  const adapter = createIndependentAgentAdapter({ scope: 'late', authorize: () => true,
    limits: { maxConcurrent: 1 }, select: request => ({ ...binding(request),
      cancel() {
        cancellations++;
        return new Promise(resolve => { cleanup = resolve; });
      },
      runAgentTask(_prepared, { signal }) {
        dispatches++;
        bindingSignal = signal;
        now = deadline;
        return { status: 'succeeded', result: { late: true }, events: [] };
      } }) });
  const result = await adapter.runAgentTask(task(), { deadlineMs: deadline });
  assert.equal(result.failure?.code, 'agent-deadline');
  assert.equal(result.failure.sideEffectStatus, 'unknown');
  assert.equal(Object.hasOwn(result, 'result'), false);
  assert.equal(dispatches, 1);
  assert.equal(bindingSignal.aborted, true);
  assert.equal(cancellations, 1);
  assert.equal(adapter.status().activeExecutions, 1);
  assert.equal((await adapter.runAgentTask(task('run-b'))).failure.code, 'agent-capacity');
  cleanup();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(adapter.status().activeExecutions, 0);
  assert.equal(cancellations, 1);
  adapter.releaseRun('artifact-a', 'run-a');
  assert.equal(adapter.status().sessionBindings, 0);
});

test('S2-09 parent cancellation remains distinct and holds the slot until physical work finishes', async () => {
  const parent = new AbortController();
  const reason = new Error('Parent cancelled');
  let finish, started, cancellations = 0;
  const dispatched = new Promise(resolve => { started = resolve; });
  const adapter = createIndependentAgentAdapter({ scope: 'parent', authorize: () => true, limits: { maxConcurrent: 1 },
    select: request => ({ ...binding(request), cancel() { cancellations++; },
      runAgentTask(_prepared, { signal }) {
        started(signal);
        return new Promise(resolve => { finish = resolve; });
      } }) });
  const execution = adapter.runAgentTask(task(), { signal: parent.signal, deadlineMs: Date.now() + 5000 });
  const signal = await dispatched;
  parent.abort(reason);
  const result = await execution;
  assert.equal(signal.reason, reason);
  assert.equal(result.status, 'cancelled');
  assert.equal(result.sideEffectStatus, 'unknown');
  assert.equal(cancellations, 1);
  assert.equal((await adapter.runAgentTask(task('run-b'))).failure.code, 'agent-capacity');
  finish({ status: 'succeeded', result: { late: true }, events: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(adapter.status().activeExecutions, 0);
  assert.equal(result.status, 'cancelled');
  assert.equal(cancellations, 1);
});

test('S2-09 expiry at the dispatch boundary leaves no session binding or bound event', async t => {
  const start = Date.now();
  const deadline = start + 10;
  let authorized = false, checks = 0, dispatches = 0;
  // Advance the clock after authorization, between the last pre-dispatch checks.
  t.mock.method(Date, 'now', () => authorized && ++checks >= 3 ? deadline : start);
  const adapter = createIndependentAgentAdapter({ scope: 'session-window', limits: { maxSessions: 1 },
    authorize({ runId }) { authorized = runId === 'run-a'; return true; },
    select: request => ({ ...binding(request), async runAgentTask() {
      dispatches++;
      return { status: 'succeeded', result: {}, events: [] };
    } }) });
  const first = await adapter.runAgentTask(task('run-a'), { deadlineMs: deadline });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(first.failure?.code, 'agent-deadline');
  assert.equal(first.failure.sideEffectStatus, 'none');
  assert.equal(dispatches, 0);
  assert.deepEqual(first.events, []);
  assert.deepEqual(adapter.status(), { activeExecutions: 0, sessionBindings: 0 });
  const second = await adapter.runAgentTask(task('run-b'));
  assert.equal(second.status, 'succeeded');
  assert.equal(dispatches, 1);
  assert.equal(second.events[0].type, 'host-execution-bound');
  adapter.releaseRun('artifact-a', 'run-b');
  assert.equal(adapter.status().sessionBindings, 0);
});

test('S2-09 reading Host binding metadata cannot push execution past its deadline', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let reads = 0, dispatches = 0;
  const adapter = createIndependentAgentAdapter({ scope: 'binding-metadata', authorize: () => true, limits: { maxSessions: 1 },
    select: request => ({ ...binding(request),
      get subjectId() {
        if (request.runId === 'run-a' && ++reads === 3) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 35);
          now += 35;
        }
        return request.runId;
      },
      async runAgentTask() {
        assert.equal(this.sessionId, this.runId);
        dispatches++;
        return { status: 'succeeded', result: {}, events: [] };
      } }) });
  const expired = await adapter.runAgentTask(task('run-a'), { deadlineMs: now + 15 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(expired.failure?.code, 'agent-deadline');
  assert.equal(dispatches, 0);
  assert.deepEqual(expired.events, []);
  assert.deepEqual(adapter.status(), { activeExecutions: 0, sessionBindings: 0 });
  assert.equal((await adapter.runAgentTask(task('run-b'))).status, 'succeeded');
  assert.equal(dispatches, 1);
});

test('S2-09 accepting an execution result rechecks expiry after reading the result envelope', async t => {
  let now = Date.now();
  const deadline = now + 10;
  t.mock.method(Date, 'now', () => now);
  const adapter = createIndependentAgentAdapter({ scope: 'result-envelope', authorize: () => true,
    select: request => ({ ...binding(request), async runAgentTask() {
      return { status: 'succeeded', result: {}, get events() { now = deadline; return []; } };
    } }) });
  const result = await adapter.runAgentTask(task(), { deadlineMs: deadline });
  assert.equal(result.failure?.code, 'agent-deadline');
  assert.equal(result.failure.sideEffectStatus, 'unknown');
  assert.equal(Object.hasOwn(result, 'result'), false);
});

test('denied or missing Host binding never dispatches the selected subject', async () => {
  const denied = createIndependentAgentAdapter({ scope: 'project', authorize: () => false,
    select: async request => ({ ...binding(request), runAgentTask: async () => assert.fail('Unauthorized Agent') }) });
  assert.equal((await denied.runAgentTask(task())).failure.sideEffectStatus, 'none');
  const missing = createIndependentAgentAdapter({ scope: 'project', authorize: () => true, select: async () => null });
  assert.match((await missing.runAgentTask(task())).failure.message, /incomplete/);
});
