import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createApiAgentAdapter } from '../../src/host.mjs';

const prepared = { protocolVersion: 2, task: { protocolVersion: 2, workflow: { artifactHash: 'fixture' }, run: { runId: 'run-a' },
  node: { id: 'write' }, execution: { requestId: 'request-a' }, task: { description: 'Inspect the result' }, outputSchema: { type: 'object' } },
descriptionResources: [], skills: [] };
const call = (id = 'call-a', value = 1) => ({ type: 'function_call', call_id: id, name: 'inspect', arguments: JSON.stringify({ value }) });
const answer = (output, id = 'response-a') => ({ id, status: 'completed', output,
  usage: { input_tokens: 10, output_tokens: 5 } });
const terminal = () => answer([{ type: 'message', content: [{ type: 'output_text', text: '{"ok":true}' }] }]);

test('AR: adapter size diagnostics distinguish exact local wire bytes from a Provider context rejection', async () => {
  let sent = 0;
  const adapter = createApiAgentAdapter({ scope: 'size', model: 'fixture', limits: { maxInputBytes: 1800 },
    measureRequest: body => Buffer.byteLength(JSON.stringify(body) + '证据'.repeat(100)),
    request: async () => {
      sent++;
      return Response.json({ error: { code: 'context_length_exceeded' } }, { status: 400 });
    } });
  const tooLarge = { ...prepared, task: { ...prepared.task, input: { evidence: '证据'.repeat(1000) } } };
  const local = await adapter.runAgentTask(tooLarge);
  assert.equal(local.failure.code, 'size-limit');
  assert.deepEqual(local.failure.size, { stage: 'write', source: 'adapter', object: 'http-request', transport: 'http',
    actualBytes: local.failure.size.actualBytes, limitBytes: 1800 });
  assert.ok(local.failure.size.actualBytes > 1800);
  assert.equal(sent, 0);
  const provider = await adapter.runAgentTask(prepared);
  assert.equal(provider.failure.code, 'provider-error');
  assert.deepEqual(provider.failure.size, { stage: 'write', source: 'provider', object: 'context-window', transport: 'http',
    actualBytes: null, limitBytes: null });
  assert.equal(sent, 1);
});

test('an API Agent without a Host deadline completes beyond the former adapter default', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const adapter = createApiAgentAdapter({ scope: 'no-deadline', model: 'controlled-fixture',
    request: async () => { now += 901_000; return Response.json(terminal()); } });
  const result = await adapter.runAgentTask(prepared);
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  assert.equal(result.usage.providerRequests, 1);
});

test('API distinguishes HTTP failure from invalid model JSON and rejects misspelled limits', async () => {
  const options = { scope: 'classified', model: 'controlled-fixture', retryDelaysMs: [] };
  assert.throws(() => createApiAgentAdapter({ ...options, request: async () => Response.json(terminal()),
    limits: { maxRequets: 1 } }), /Unknown API budget field/);
  for (const response of [new Response('provider failure', { status: 400 }), new Response(null, { status: 400 }),
    Response.json({ error: 'test' }, { status: 400 })]) {
    const result = await createApiAgentAdapter({ ...options, request: async () => response }).runAgentTask(prepared);
    assert.equal(result.failure.code, 'provider-error');
    assert.equal(result.usage.providerRequests, 1);
  }
  const result = await createApiAgentAdapter({ ...options, request: async () =>
    Response.json(answer([{ type: 'message', content: [{ type: 'output_text', text: '{invalid' }] }]))
  }).runAgentTask(prepared);
  assert.equal(result.failure.code, 'invalid-result');
  assert.equal(result.failure.sideEffectStatus, 'none');
});

test('reference API sends required Professional Skill contents and rejects identity-only preparation', async () => {
  const candidate = structuredClone(prepared);
  candidate.task.task = { ...candidate.task.task, requiredSkills: [{ id: 'review', version: '1.0.0' }] };
  candidate.skills = [{ logicalId: 'review', resolvedVersion: '1.0.0', digest: 'sha256:' + 'a'.repeat(64) }];
  let sent;
  const adapter = createApiAgentAdapter({ scope: 'skill-wire', model: 'controlled-fixture', request: async body => {
    sent = JSON.parse(body.input[0].content.split('\n').at(-1));
    return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '{}' }] }] });
  } });
  const invalid = await adapter.runAgentTask(candidate);
  assert.equal(invalid.failure.code, 'required-skill-missing');
  assert.equal(sent, undefined);
  candidate.skills[0].files = { 'SKILL.md': 'Use this authorized fixture reference.' };
  assert.equal((await adapter.runAgentTask(candidate)).status, 'succeeded');
  assert.deepEqual(sent.skills, candidate.skills);
});

test('ordinary API uses a real HTTP tool loop with authorized resource reads and bounded usage', async t => {
  let requests = 0;
  let toolReads = 0;
  const server = createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) parts.push(part);
    const input = JSON.parse(Buffer.concat(parts));
    response.setHeader('Content-Type', 'application/json');
    requests++;
    if (requests === 1) {
      assert.equal(input.tools[0].name, 'inspect');
      response.end(JSON.stringify(answer([call()])));
    } else {
      assert.equal(input.previous_response_id, 'response-a');
      assert.deepEqual(input.input, [{ type: 'function_call_output', call_id: 'call-a', output: '{"content":"resource bytes"}' }]);
      response.end(JSON.stringify(terminal()));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const adapter = createApiAgentAdapter({ scope: 'project-a', model: 'local-protocol-fixture',
    request: (body, { signal }) => fetch(`http://127.0.0.1:${port}/responses`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal }),
    tools: [{ name: 'inspect', description: 'Read the selected resource', parameters: { type: 'object' }, sideEffect: 'read',
      validate: args => args.value === 1 ? [] : ['value mismatch'],
      async execute() { toolReads++; return { content: 'resource bytes' }; } }], authorizeTool: () => true });
  const result = await adapter.runAgentTask(prepared);
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(result.result, { ok: true });
  assert.equal(toolReads, 1);
  assert.equal(requests, 2);
  assert.equal(result.usage.toolCalls, 1);
  assert.equal(result.usage.inputTokens, 20);
});

test('tool identities deduplicate a replay while different arguments are rejected', async () => {
  let requests = 0;
  let executions = 0;
  const tools = [{ name: 'inspect', description: 'Synthetic write', parameters: { type: 'object' }, sideEffect: 'write',
    validate: () => [], operationKey: () => 'stable-business-operation', async execute() { executions++; return { ok: true }; } }];
  const adapter = createApiAgentAdapter({ scope: 'team', model: 'controlled-fixture', authorizeTool: () => true, tools,
    request: async () => Response.json(++requests < 3 ? answer([call()]) : terminal()) });
  const result = await adapter.runAgentTask(prepared);
  assert.equal(result.status, 'succeeded');
  assert.equal(executions, 1);
  assert.equal(result.usage.toolCalls, 2);
  let conflictRequests = 0;
  const conflict = createApiAgentAdapter({ scope: 'team', model: 'controlled-fixture', authorizeTool: () => true, tools,
    request: async () => Response.json(answer([call('call-a', ++conflictRequests)])) });
  const rejected = await conflict.runAgentTask(prepared);
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.failure.code, 'tool-call-conflict');
  assert.equal(rejected.failure.sideEffectStatus, 'known');
  assert.equal(executions, 2);
});

test('unknown writes require reconciliation and never repeat their external operation', async () => {
  let writes = 0;
  const adapter = createApiAgentAdapter({ scope: 'team', model: 'controlled-fixture', authorizeTool: () => true,
    request: async () => Response.json(answer([call()])), tools: [{ name: 'inspect', description: 'Write', parameters: { type: 'object' },
      sideEffect: 'write', validate: () => [], operationKey: () => 'operation-a', async execute() { writes++; throw new Error('Connection lost'); } }] });
  const first = await adapter.runAgentTask(prepared);
  assert.equal(first.failure.sideEffectStatus, 'unknown');
  const repeated = await adapter.runAgentTask(prepared);
  assert.equal(repeated.failure.code, 'tool-outcome-unknown');
  assert.equal(writes, 1);
});

test('rate-limit retries share the same finite request budget and idempotency identity', async () => {
  const ids = [];
  const adapter = createApiAgentAdapter({ scope: 'team', model: 'controlled-fixture', retryDelaysMs: [0, 0], limits: { maxRequests: 2 },
    request: async (_body, { idempotencyKey }) => { ids.push(idempotencyKey); return new Response('{}', { status: 429 }); } });
  const result = await adapter.runAgentTask(prepared);
  assert.equal(result.failure.code, 'request-limit');
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
});

test('Host token policy accepts an equal valid final response and reports explicit zero and missing usage', async () => {
  async function run(usage, limit) {
    const adapter = createApiAgentAdapter({ scope: 'usage-test', model: 'controlled-fixture',
      limits: limit === undefined ? {} : { maxTotalTokens: limit },
      request: async () => Response.json({ ...terminal(), usage }) });
    return adapter.runAgentTask(prepared);
  }
  for (const observed of [9, 10]) {
    assert.equal((await run({input_tokens: observed, output_tokens: 0}, 10)).status, 'succeeded');
  }
  assert.equal((await run({input_tokens: 11, output_tokens: 0}, 10)).failure.code, 'token-limit');
  const unknown = await run({input_tokens: 0});
  assert.equal(unknown.status, 'succeeded');
  assert.deepEqual(unknown.usage.tokenCoverage, { inputTokens: 'known', outputTokens: 'unknown', cachedInputTokens: 'unknown' });
  assert.equal(unknown.usage.providerRequests, 1);
  assert.equal(unknown.usage.inputTokens, 0);
  assert.equal(Object.hasOwn(unknown.usage, 'outputTokens'), false);
});

test('S1 OpenAI output policy uses only explicit limits or exact remaining TaskV2 tokens', async () => {
  for (const [limits, expected] of [[{}, [undefined, undefined]],
    [{ maxOutputTokens: 60 }, [60, 60]], [{ maxTotalTokens: 100 }, [100, 85]],
    [{ maxOutputTokens: 90, maxTotalTokens: 100 }, [90, 85]]]) {
    const wire = [];
    const adapter = createApiAgentAdapter({ scope: 'policy', model: 'fixture', limits,
      tools: [{ name: 'inspect', description: 'Read', parameters: {}, sideEffect: 'read',
        validate: () => [], execute: async () => ({ ok: true }) }], authorizeTool: () => true,
      request: async body => {
        wire.push(JSON.parse(JSON.stringify(body)));
        return Response.json(wire.length === 1 ? answer([call()]) : terminal());
      } });
    const result = await adapter.runAgentTask(prepared);
    assert.equal(result.status, 'succeeded', JSON.stringify(result));
    assert.deepEqual(wire.map(body => body.max_output_tokens), expected);
    assert.deepEqual(wire.map(body => Object.hasOwn(body, 'max_output_tokens')), expected.map(value => value !== undefined));
  }
  for (const value of [null, Infinity, 0, -1, 1.5, '8']) {
    for (const key of ['maxTotalTokens', 'maxOutputTokens']) {
      assert.throws(() => createApiAgentAdapter({ scope: 'policy', model: 'fixture', request: async () => null,
        limits: { [key]: value } }), /finite positive budgets/);
    }
  }
});

test('S1 HTTP attempts contribute to per-field coverage and identify Provider and JSON failure stages', async () => {
  const responses = [new Response(null, { status: 429, headers: { 'x-request-id': 'retry-429' } }),
    new Response(null, { status: 503, headers: { 'x-request-id': 'retry-503' } }),
    Response.json({ ...terminal(), usage: { input_tokens: 10, output_tokens: 0, input_tokens_details: { cached_tokens: 4 } } },
      { headers: { 'x-request-id': 'completed-request' } })];
  const adapter = createApiAgentAdapter({ scope: 'coverage', model: 'fixture', retryDelaysMs: [0, 0],
    request: async () => responses.shift() });
  const result = await adapter.runAgentTask(prepared);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.usage.providerRequests, 3);
  assert.deepEqual(result.usage.tokenCoverage, { inputTokens: 'partial', outputTokens: 'partial', cachedInputTokens: 'partial' });
  assert.equal(result.usage.outputTokens, 0);
  assert.equal(result.usage.cachedInputTokens, 4);
  assert.deepEqual(result.events.map(({ providerStatus, requestId, httpStatus }) => [providerStatus, requestId, httpStatus]),
    [['http-error', 'retry-429', 429], ['http-error', 'retry-503', 503], ['completed', 'completed-request', 200]]);
  assert.equal(new Set(result.events.map(event => event.dispatchId)).size, 3);

  for (const [response, status, code, message] of [
    [{ ...terminal(), status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }, 'truncated', 'invalid-result', /truncated/],
    [answer([{ type: 'message', content: [{ type: 'refusal', refusal: 'Synthetic refusal' }] }]), 'refused', 'provider-refused', /refused/],
    [answer([{ type: 'message', content: [{ type: 'output_text', text: '{invalid' }] }]), 'completed', 'invalid-result', /Agent result is not valid JSON/],
    [{ ...terminal(), usage: { input_tokens: 5, output_tokens: 1, input_tokens_details: { cached_tokens: 6 } } },
      'completed', 'invalid-usage', /invalid or conflicting/]
  ]) {
    const rejected = await createApiAgentAdapter({ scope: 'coverage', model: 'fixture',
      request: async () => Response.json(response) }).runAgentTask(prepared);
    assert.equal(rejected.events[0].providerStatus, status);
    assert.equal(rejected.failure.code, code);
    assert.match(rejected.failure.message, message);
    assert.equal(rejected.usage.inputTokens, response.usage.input_tokens);
  }
});

test('S1 a declared cumulative policy fences unknown continuations and exact exhaustion on invalid output', async () => {
  let attempts = 0;
  const options = { scope: 'policy', model: 'fixture', retryDelaysMs: [0], limits: { maxTotalTokens: 15 } };
  const unknown = await createApiAgentAdapter({ ...options, request: async () => {
    attempts++; return Response.json({ ...answer([call()]), usage: {} });
  } }).runAgentTask(prepared);
  assert.equal(unknown.failure.code, 'token-usage-unknown');
  assert.equal(unknown.usage.providerRequests, 1);
  assert.equal(attempts, 1);
  assert.equal(Object.hasOwn(unknown.usage, 'inputTokens'), false);
  const invalid = await createApiAgentAdapter({ ...options, request: async () =>
    Response.json(answer([{ type: 'message', content: [{ type: 'output_text', text: '{invalid' }] }]))
  }).runAgentTask(prepared);
  assert.equal(invalid.failure.code, 'token-limit');
  assert.match(invalid.failure.message, /exhausted.*not valid JSON/);
  assert.equal(invalid.usage.inputTokens + invalid.usage.outputTokens, 15);
});

test('S1 the adapter retains a completed trusted receipt when the response body fails its byte limit', async () => {
  const adapter = createApiAgentAdapter({ scope: 'coverage', model: 'fixture', transport: 'codex-cli', reportsProviderDispatch: true,
    limits: { maxOutputBytes: 128 }, request: async (_body, { onProviderDispatch, onProviderResponse }) => {
      onProviderDispatch('codex-cli');
      onProviderResponse({ ...terminal(), id: 'codex:bounded' });
      return new Response(' '.repeat(129));
    } });
  const result = await adapter.runAgentTask(prepared);
  assert.equal(result.failure.code, 'size-limit');
  assert.equal(result.events[0].providerStatus, 'completed');
  assert.equal(result.events[0].traceId, 'codex:bounded');
  assert.equal(result.usage.inputTokens + result.usage.outputTokens, 15);
});

test('S2 API distinguishes explicit Provider context, truncation and model format from indeterminate failures', async () => {
  const cases = [
    [Response.json({ error: { code: 'context_length_exceeded', message: 'Fixture' } }, { status: 400 }),
      'provider-error', 'provider-context-limit'],
    [Response.json({ error: { code: 'invalid_request_error', message: 'context_length_exceeded' } }, { status: 400 }),
      'provider-error', undefined],
    [Response.json({ ...terminal(), status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }),
      'invalid-result', 'provider-output-truncated'],
    [Response.json({ ...terminal(), status: 'incomplete' }), 'invalid-result', undefined],
    [Response.json(answer([{ type: 'message', content: [{ type: 'output_text', text: '{' }] }])),
      'invalid-result', 'model-output-format'],
    [new Response('{'), 'invalid-result', undefined]
  ];
  for (const [response, code, reason] of cases) {
    const result = await createApiAgentAdapter({ scope: 'failure-reason', model: 'fixture',
      request: async () => response }).runAgentTask(prepared);
    assert.equal(result.failure.code, code);
    assert.equal(result.failure.reason, reason);
    assert.equal(response.bodyUsed, true);
  }
});

test('R01 explicit cumulative budgets permit same-key HTTP 429 and 503 retries with honest coverage', async t => {
  for (const status of [429, 503]) await t.test('HTTP ' + status, async () => {
    const sent = [];
    let cancelled = 0;
    const adapter = createApiAgentAdapter({ scope: 'retry-policy', model: 'fixture', retryDelaysMs: [0],
      limits: { maxTotalTokens: 100 },
      async request(body, { idempotencyKey }) {
        sent.push([idempotencyKey, body.max_output_tokens]);
        if (sent.length === 1) {
          return new Response(new ReadableStream({ cancel() { cancelled++; } }),
            { status, headers: { 'x-request-id': 'failed-' + status } });
        }
        assert.equal(cancelled, 1);
        return Response.json({ ...terminal(), usage: { input_tokens: 10, output_tokens: 1 } });
      } });
    const result = await adapter.runAgentTask(prepared);
    assert.equal(result.status, 'succeeded', JSON.stringify(result.failure));
    assert.deepEqual(sent, [['retry-policy:request-a:0', 100], ['retry-policy:request-a:0', 100]]);
    assert.equal(result.usage.providerRequests, 2);
    assert.deepEqual([result.usage.inputTokens, result.usage.outputTokens], [10, 1]);
    assert.deepEqual(result.usage.tokenCoverage, { inputTokens: 'partial', outputTokens: 'partial', cachedInputTokens: 'unknown' });
    assert.deepEqual(result.events.map(event => event.providerStatus), ['http-error', 'completed']);
    assert.deepEqual(result.events[0].usage, {});
    assert.equal(result.events[0].httpStatus, status);
    assert.equal(result.events[0].requestId, 'failed-' + status);
  });
});

test('R01 a successful model response with missing usage cannot start a tool continuation under explicit budget', async () => {
  let attempts = 0, executions = 0;
  const adapter = createApiAgentAdapter({ scope: 'retry-policy', model: 'fixture', limits: { maxTotalTokens: 100 },
    tools: [{ name: 'inspect', description: 'Read', parameters: {}, sideEffect: 'read',
      validate: () => [], execute: async () => { executions++; return {}; } }], authorizeTool: () => true,
    async request() {
      attempts++;
      if (attempts === 1) return new Response(null, { status: 503 });
      return Response.json({ ...answer([call()]), usage: { input_tokens: 10 } });
    }, retryDelaysMs: [0] });
  const result = await adapter.runAgentTask(prepared);
  assert.equal(result.failure.code, 'token-usage-unknown');
  assert.equal(attempts, 2);
  assert.equal(executions, 0);
  assert.equal(result.events[1].providerStatus, 'completed');
  assert.equal(result.usage.inputTokens, 10);
  assert.equal(result.usage.tokenCoverage.inputTokens, 'partial');
  assert.equal(result.usage.tokenCoverage.outputTokens, 'unknown');
});

test('R01 a complete success after retry budgets the next model round with its observed usage', async () => {
  const caps = [];
  const adapter = createApiAgentAdapter({ scope: 'retry-policy', model: 'fixture', limits: { maxTotalTokens: 100 }, retryDelaysMs: [0],
    tools: [{ name: 'inspect', description: 'Read', parameters: {}, sideEffect: 'read',
      validate: () => [], execute: async () => ({}) }], authorizeTool: () => true,
    async request(body) {
      caps.push(body.max_output_tokens);
      if (caps.length === 1) return new Response(null, { status: 429 });
      return Response.json({ ...(caps.length === 2 ? answer([call()]) : terminal()), usage: { input_tokens: 10, output_tokens: 1 } });
    } });
  const result = await adapter.runAgentTask(prepared);
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(caps, [100, 100, 89]);
  assert.equal(result.usage.providerRequests, 3);
  assert.deepEqual([result.usage.inputTokens, result.usage.outputTokens], [20, 2]);
  assert.equal(result.usage.tokenCoverage.inputTokens, 'partial');
});

test('R02 the adapter requires consistent transport evidence before accepting a business result', async t => {
  for (const [transport, actual] of [['http', 'codex-cli'], ['codex-cli', 'http'], ['http', 'http'],
    ['codex-cli', 'codex-cli'], ['codex-cli', undefined]]) await t.test(transport + '/' + actual, async () => {
    let response;
    const adapter = createApiAgentAdapter({ scope: 'transport', model: 'fixture', transport, reportsProviderDispatch: true,
      limits: transport === 'http' ? { maxOutputTokens: 5 } : { maxTotalTokens: 100 },
      async request(body, { onProviderDispatch, onProviderResponse }) {
        assert.equal(Object.hasOwn(body, 'max_output_tokens'), transport === 'http');
        assert.equal(body.max_output_tokens, transport === 'http' ? 5 : undefined);
        const payload = { ...terminal(), id: 'fixture-provider-id', usage: { input_tokens: 10, output_tokens: 1 } };
        response = Response.json(payload);
        if (actual) {
          onProviderDispatch(actual);
          onProviderResponse(payload, response);
        }
        return response;
      } });
    const result = await adapter.runAgentTask(prepared);
    assert.equal(response.bodyUsed, true);
    if (actual === transport) {
      assert.equal(result.status, 'succeeded');
      assert.equal(result.events[0][actual === 'http' ? 'responseId' : 'traceId'], 'fixture-provider-id');
    } else {
      assert.equal(result.failure?.code, actual ? 'provider-transport-mismatch' : 'provider-dispatch-unobserved');
      assert.equal(Object.hasOwn(result, 'result'), false);
      assert.equal(result.usage.providerRequests, actual ? 1 : 0);
      assert.equal(result.usage.tokenCoverage.inputTokens, 'unknown');
      assert.equal(result.events[0]?.transport, actual);
      if (actual) assert.deepEqual(result.events[0].usage, {});
    }
  });
  assert.throws(() => createApiAgentAdapter({ scope: 'transport', model: 'fixture', transport: 'codex-cli', request() {} }),
    /dispatch report/i);
  assert.throws(() => createApiAgentAdapter({ scope: 'transport', model: 'fixture', transport: 'codex-cli',
    reportsProviderDispatch: true, limits: { maxOutputTokens: 5 }, request() {} }), /cannot send/);
});

test('R03 unsafe aggregate fails while valid single-receipt counts remain observable', async () => {
  let requests = 0;
  const adapter = createApiAgentAdapter({ scope: 'overflow', model: 'fixture',
    tools: [{ name: 'inspect', description: 'Read', parameters: {}, sideEffect: 'read',
      validate: () => [], execute: async () => ({}) }], authorizeTool: () => true,
    async request() {
      const first = ++requests === 1;
      return Response.json({ ...(first ? answer([call()]) : terminal()),
        usage: { input_tokens: first ? Number.MAX_SAFE_INTEGER : 1, output_tokens: 0 } });
    } });
  const result = await adapter.runAgentTask(prepared);
  assert.equal(result.failure?.code, 'invalid-usage');
  assert.equal(result.usage.providerRequests, 2);
  assert.equal(Object.hasOwn(result.usage, 'inputTokens'), false);
  assert.equal(result.usage.outputTokens, 0);
  assert.deepEqual(result.usage.overflowedTokens, ['inputTokens']);
  assert.deepEqual(result.events.filter(event => event.type === 'provider-response').map(event => event.usage.inputTokens),
    [Number.MAX_SAFE_INTEGER, 1]);
});

test('R03 nested cache depends on a valid reported input count or remains independently observable if missing', async () => {
  for (const [tokens, known] of [
    [{ input_tokens: -1, cached: 3 }, false],
    [{ input_tokens: 0.5, cached: 0 }, false],
    [{ input_tokens: Number.MAX_SAFE_INTEGER + 1, cached: 3 }, false],
    [{ input_tokens: 1, cached: 2 }, false],
    [{ input_tokens: 0, cached: 0 }, true],
    [{ cached: 2 }, true]
  ]) {
    const { cached, ...input } = tokens;
    const adapter = createApiAgentAdapter({ scope: 'nested-cache', model: 'fixture', async request() {
      return Response.json({ ...terminal(), usage: { ...input, output_tokens: 0, input_tokens_details: { cached_tokens: cached } } });
    } });
    const result = await adapter.runAgentTask(prepared);
    assert.equal(result.status, known ? 'succeeded' : 'failed');
    assert.equal(result.usage.cachedInputTokens, known ? cached : undefined);
    assert.equal(result.usage.outputTokens, 0);
    assert.equal(result.usage.tokenCoverage.cachedInputTokens, known ? 'known' : 'unknown');
    if (!known) assert.equal(result.failure.code, 'invalid-usage');
  }
});

test('both prepared input and full request limits fail before invoking the Provider', async () => {
  for (const maxInputBytes of [16, 400]) {
    let calls = 0;
    const adapter = createApiAgentAdapter({ scope: 'input-test', model: 'controlled-fixture',
      limits: { maxInputBytes }, request: async () => { calls++; return Response.json(terminal()); } });
    const result = await adapter.runAgentTask(prepared);
    assert.equal(result.status, 'failed');
    assert.equal(result.failure.code, 'size-limit');
    assert.equal(calls, 0);
  }
});

test('pure preassembled tasks work without tools while required tools and denied tools fail before execution', async () => {
  let requests = 0;
  const options = { scope: 'team', model: 'controlled-fixture', supportsTools: false,
    request: async () => { requests++; return Response.json(terminal()); } };
  assert.equal((await createApiAgentAdapter(options).runAgentTask(prepared)).status, 'succeeded');
  const required = await createApiAgentAdapter({ ...options, requiresTools: () => true }).runAgentTask(prepared);
  assert.equal(required.failure.code, 'capability-unavailable');
  assert.equal(requests, 1);
  const denied = await createApiAgentAdapter({ ...options, supportsTools: true, authorizeTool: () => false,
    request: async () => Response.json(answer([call()])), tools: [{ name: 'inspect', description: 'Read', parameters: {},
      sideEffect: 'read', validate: () => [], execute: async () => assert.fail('Denied tool executed') }] }).runAgentTask(prepared);
  assert.equal(denied.failure.code, 'tool-access-denied');
});

test('a non-cooperating Provider times out and a cancelled task returns a classified cancellation', async () => {
  const adapter = createApiAgentAdapter({ scope: 'team', model: 'controlled-fixture', limits: { timeoutMs: 20 },
    request: () => new Promise(() => {}) });
  const guard = setTimeout(() => {}, 100);
  const result = await adapter.runAgentTask(prepared);
  clearTimeout(guard);
  assert.equal(result.failure.code, 'deadline-exceeded');
  const controller = new AbortController();
  controller.abort();
  const cancelled = await adapter.runAgentTask(prepared, { signal: controller.signal });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.sideEffectStatus, 'none');
});

test('API rechecks the deadline after reserving a provider request', async t => {
  const deadlineMs = Date.now() + 20000;
  let now = deadlineMs - 20000;
  t.mock.method(Date, 'now', () => now);
  let reservations = 0;
  let requests = 0;
  const adapter = createApiAgentAdapter({ scope: 'team', model: 'controlled-fixture',
    request: async () => { requests++; return Response.json(terminal()); } });
  const result = await adapter.runAgentTask(prepared, { deadlineMs, budget: {
    check() {},
    async dispatchProvider() { reservations++; now = deadlineMs; }
  } });

  assert.equal(result.failure.code, 'deadline-exceeded');
  assert.equal(reservations, 1);
  assert.equal(requests, 0);
  assert.equal(result.usage.providerRequests, 0);
});

function startApiTaskWithManualDeadline(t, adapter, signal) {
  const timer = new AbortController();
  // The adapter installs one deadline synchronously, before the request callback runs.
  // The remaining delay can be shorter than the configured activity window.
  const timeout = t.mock.method(AbortSignal, 'timeout', () => timer.signal, { times: 1 });
  try {
    const pending = adapter.runAgentTask(prepared, { signal });
    return { pending, timer, deadlineCalls: timeout.mock.callCount() };
  } finally { timeout.mock.restore(); }
}

test('API task deadline retains its classification when the parent cancels after the deadline', { timeout: 5000 }, async t => {
  const parent = new AbortController(), entered = Promise.withResolvers(), release = Promise.withResolvers();
  const deadline = new DOMException('API task deadline exceeded', 'TimeoutError');
  let providerReturned = false;
  const adapter = createApiAgentAdapter({ scope: 'team', model: 'controlled-fixture', limits: { timeoutMs: 12345 },
    request: async (_body, { signal }) => {
      signal.addEventListener('abort', () => parent.abort(signal.reason), { once: true });
      entered.resolve(signal);
      await release.promise;
      providerReturned = true;
      return Response.json(terminal());
    } });
  const { pending, timer, deadlineCalls } = startApiTaskWithManualDeadline(t, adapter, parent.signal);
  try {
    assert.equal(deadlineCalls, 1);
    const effective = await entered.promise;
    timer.abort(deadline);
    const result = await pending;
    assert.equal(effective.reason, deadline);
    assert.equal(parent.signal.aborted, true);
    // A caller may propagate the exact same reason object to its own controller.
    assert.equal(parent.signal.reason, deadline);
    assert.equal(result.status, 'failed');
    assert.equal(result.failure.code, 'deadline-exceeded');
    assert.equal(result.failure.sideEffectStatus, 'none');
    assert.equal(result.usage.providerRequests, 1);
    assert.equal(providerReturned, false);
  } finally { parent.abort(); release.resolve(); await pending; }
});

test('API parent cancellation is preserved when the adapter deadline follows it', { timeout: 5000 }, async t => {
  const parent = new AbortController(), entered = Promise.withResolvers(), release = Promise.withResolvers();
  const reason = new Error('Host cancelled first');
  let providerReturned = false;
  const adapter = createApiAgentAdapter({ scope: 'team', model: 'controlled-fixture', limits: { timeoutMs: 12345 },
    request: async (_body, { signal }) => {
      entered.resolve(signal);
      await release.promise;
      providerReturned = true;
      return Response.json(terminal());
    } });
  const { pending, timer, deadlineCalls } = startApiTaskWithManualDeadline(t, adapter, parent.signal);
  try {
    assert.equal(deadlineCalls, 1);
    const effective = await entered.promise;
    parent.abort(reason);
    timer.abort(new DOMException('Later deadline', 'TimeoutError'));
    const result = await pending;
    assert.equal(effective.reason, reason);
    assert.equal(result.status, 'cancelled');
    assert.equal(result.sideEffectStatus, 'none');
    assert.equal(result.usage.providerRequests, 1);
    assert.equal(providerReturned, false);
  } finally { parent.abort(); release.resolve(); await pending; }
});
