import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Intent } from '@devcodex/intent-runtime';
import { createIntentMcpAdapter } from '@devcodex/intent-runtime/mcp';
import { startLocalMcp } from '../../scripts/run-local-mcp.mjs';
import { localModel } from '../../scripts/local-mcp-model.mjs';
import { monthlyTimesheetModel } from './local-mcp-fixture.mjs';
import { fixture, context } from '../integration/author-host-fixture.mjs';
import { intentQuestion, reconcileRootFactAnswers } from '../../src/author/intent-clarification.mjs';

const source = { root: 'input', pointer: '' };
const text = 'Inspect inventory without writing it.';
const candidate = {
  version: 'candidate-3', kind: 'request', normalizedInput: text, relatedKeys: ['inspect'],
  historyCoverage: 'complete', usedHistory: false,
  messages: Object.fromEntries(['changed','notApplicable','noValue','noDeclaration','explicitNull','invalid','open','mixed',
    'semanticUnknown','unresolved','relationConflict'].map(key => [key, 'Interpret the supplied evidence.'])),
  nodes: [{ key: 'inspect', parentKey: null, priorRef: null, domain: 'inventory', action: 'inspect', target: 'inventory',
    goal: 'Inspect inventory without writing it', understanding: 'clear', optional: null, expectedOutput: [], sources: [source] }],
  constraints: [], references: [], relations: [], priorTargets: [], observations: [], issues: [], inferences: [], evidence: [], suggestions: [],
  changes: [{ operation: 'add', effect: 'applied', targetKind: 'intent', targetKey: 'inspect', conditionKey: null,
    description: 'Inspect inventory without writing it', sources: [source], deltaHints: [] }]
};

const rootSchema = { type: 'object', properties: {
  retentionMonths: { type: 'integer', minimum: 1 }, reminderMonths: { type: ['integer', 'null'], minimum: 1 },
  archiveMonths: { type: 'integer', minimum: 1 }
}, required: ['retentionMonths', 'reminderMonths', 'archiveMonths'] };
const rootFields = Object.keys(rootSchema.properties);
const missingFact = (field, options = []) => ({ key: field, ownerKey: null,
  fieldTarget: { container: 'facts', field, path: '/' + field }, category: 'data', code: 'FIELD_REQUIRED_MISSING',
  message: `The policy needs ${field}.`, sources: [source],
  candidates: options.map(key => ({ key, description: key, intentKey: null, sources: [source] })),
  questions: [{ key: field, question: `What is ${field}?`, optionKeys: options }],
  clarification: { questionKey: field, target: { kind: 'field' } } });
const observedFact = (field, value, sourceRef, withdrawn = false) => ({ ownerKey: null, container: 'facts', field,
  presence: withdrawn ? 'unknown' : 'known', withdrawn, valueJson: withdrawn ? null : JSON.stringify(value),
  rawText: null, sources: [sourceRef], semantic: null });

test('B4-R1 issues only equivalent exclusive bindings and preserves distinct coordinates', () => {
  const location = { container: 'inputs', intentId: 'one', path: '/period', field: 'period' };
  const make = (target, basis = 'formal') => ({ category: 'data', code: 'FIELD_REQUIRED_MISSING',
    questions: [{ question: 'Which period?', optionIds: ['one'] }], candidates: [{ id: 'one', description: 'One month' }],
    clarification: { target, basis, questionIndex: 0 } });
  const target = { kind: 'field', location };
  const issue = make(target);
  const { question } = intentQuestion(issue, 'draft', []);
  assert.deepEqual(intentQuestion(issue, 'draft', [question]), { conflict: false });
  assert.deepEqual(intentQuestion(make(target, 'proposed'), 'draft', [question]), { conflict: true });
  const mapped = structuredClone(question);
  mapped.clarification.binding.answerForm.options[0].value = 1;
  assert.deepEqual(intentQuestion(issue, 'draft', [mapped]), { conflict: true });
  const witnessed = structuredClone(question);
  witnessed.clarification.binding.knownValueRef = { root: 'baseline', pointer: '/intents/0/inputs/period' };
  assert.deepEqual(intentQuestion(issue, 'draft', [witnessed]), { conflict: true });
  for (const different of [{ ...location, intentId: 'two' }, { ...location, field: 'other', path: '/other' }]) {
    assert(intentQuestion(make({ kind: 'field', location: different }), 'draft', [question]).question);
  }
  const dynamic = make({ kind: 'proposedValue', owner: { kind: 'root' }, label: 'Period' }, 'proposed');
  dynamic.category = 'missing';
  const initial = intentQuestion(dynamic, 'draft', []).question;
  assert.notEqual(intentQuestion(dynamic, 'draft', [initial]).question.id, initial.id);
});

test('B4-R1 retires only an exact root fact after verified replacement or invalidation', () => {
  const answers = [{ field: 'period', value: 13 }, { field: 'reminder', value: null }];
  const root = { container: 'facts', intentId: null, field: 'period', path: '/period', trigger: 'selection' };
  const reconcile = (report, facts) => reconcileRootFactAnswers(answers, { fieldResults: [report], facts, issues: [] });
  assert.deepEqual(reconcile({ ...root, status: 'invalid', sourceRefs: [source] }, {}), { retained: answers, conflict: false });
  assert.deepEqual(reconcile({ ...root, container: 'inputs', intentId: 'another-owner', status: 'removed',
    sourceRefs: [source] }, {}), { retained: answers, conflict: false });
  assert.deepEqual(reconcile({ ...root, status: 'present' }, { period: 14 }), { retained: answers, conflict: true });
  assert.deepEqual(reconcile({ ...root, status: 'present', sourceRefs: [source] }, { period: 14 }),
    { retained: [answers[1]], conflict: false });
  assert.deepEqual(reconcile({ ...root, status: 'invalidated', trigger: 'invalidation' }, {}),
    { retained: [answers[1]], conflict: false });
});

test('B4 C20: Native structured fields persist the actual value and exact receipt without planning', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'flowkit-b4-intent-field-'));
  const goal = 'Record the approved retention schedule.';
  const location = { container: 'facts', field: 'retentionMonths', path: '/retentionMonths' };
  const wire = { ...candidate, normalizedInput: goal, nodes: [], relatedKeys: [], changes: [], issues: [{
    key: 'duration', ownerKey: null, fieldTarget: location, category: 'data', code: 'FIELD_REQUIRED_MISSING',
    message: 'The retention period is required.', sources: [source], candidates: [],
    questions: [{ key: 'duration', question: 'How many months?', optionKeys: [] }],
    clarification: { questionKey: 'duration', target: { kind: 'field' } }
  }] };
  let dispatches = 0;
  const schema = { type: 'object', properties: { retentionMonths: { type: 'integer', minimum: 1 } },
    required: ['retentionMonths'] };
  let host;
  try {
    const testHost = await fixture(path.join(root, 'author.sqlite'), { execution: {
      request: () => {
        dispatches++;
        return { outcome: 'complete', text: JSON.stringify(wire) };
      },
      async createSession(ports) {
        return { intentRuntime: { async parse(request, options) {
          const sdk = new Intent({ schema, executor: { id: 'fixture', generate: () => ports.request({ stage: 'intent' }) } });
          try { return await sdk.parse({ ...request, fields: 'all' }, options); }
          finally { await sdk.dispose(); }
        } },
          runtime: { validateResult: () => [], runAgentTask: () => assert.fail('A local answer cannot reach Proposal') } };
      }
    } });
    host = testHost.host;
    const draft = await testHost.start({ goal });
    const advance = (d, turnId, material) => host.advanceTurn({ draftId: d.id, expectedStateVersion: d.stateVersion,
      turnId, ...material }, context);
    const ask = await advance(draft, 'ask', { input: goal });
    assert.equal(ask.status, 'needs-clarification', JSON.stringify(ask.diagnostics));
    const { scopeRef, basis, binding } = ask.questions[0].clarification;
    assert.equal(basis, 'formal');
    assert.deepEqual(binding.target, { kind: 'field', location: { ...location, intentId: null } });
    const reply = value => ({ clarification: { scopeRef, responses: [{ ref: binding.ref, revision: binding.revision, kind: 'value', value }] } });
    const invalid = await advance(ask, 'invalid', reply(0));
    assert.equal(invalid.status, 'needs-clarification');
    assert.deepEqual(invalid.questions, ask.questions);
    assert.deepEqual(invalid.localAnswer.facts, {});
    assert.equal(invalid.clarificationResults[0].status, 'unresolved');
    assert.equal(invalid.clarificationResults[0].fieldEffect, undefined);
    const settled = await advance(invalid, 'valid', reply(13));
    assert.equal(settled.status, 'needs-revision');
    assert.equal(settled.candidate, null);
    assert.deepEqual(settled.localAnswer.facts, { retentionMonths: 13 });
    assert.equal(settled.localAnswer.fieldResults[0].sourceRefs, undefined);
    assert.deepEqual(settled.clarificationResults, [{ answerRef: { kind: 'answer', scopeRef, ref: binding.ref,
      revision: binding.revision }, status: 'resolved', fieldEffect: {
      fieldResultPointer: '/fieldResults/0', valuePointer: '/turn/facts/retentionMonths'
    } }]);
    const read = await host.readDraft({ draftId: draft.id }, context);
    assert.deepEqual(read.localAnswer, settled.localAnswer);
    assert.deepEqual(read.clarificationResults, settled.clarificationResults);
    await assert.rejects(host.advanceTurn({ draftId: draft.id, expectedStateVersion: read.stateVersion,
      turnId: 'foreign-history', input: 'Show the recorded policy.' }, { ...context, principalId: 'another-owner' }), /owner scope/);
    assert.equal(dispatches, 1);
  } finally {
    await host?.close({ mode: 'cancel' });
    await rm(root, { force: true, recursive: true });
  }
});

for (const transport of ['native', 'intent-mcp']) test(`B4 C20: ${transport} structured reply over FlowKit HTTP settles without planning`, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'flowkit-b4-intent-'));
  const dataDir = path.join(root, 'data');
  const credential = 'controlled-intent-clarification-credential';
  let client, service, phase = 'reject';
  const stages = [];
  const factRequests = [];
  const intent = localModel({ provider: 'openai', model: 'controlled', apiKey: 'fixture', async fetcher(_url, { body }) {
    const { request } = JSON.parse(JSON.parse(body).input[1].content);
    stages.push('intent');
    const wire = structuredClone(candidate);
    if (request.baseline) {
      wire.kind = 'amendment';
      wire.usedHistory = true;
      wire.nodes[0].priorRef = { root: 'baseline', pointer: '/intents/0' };
      wire.changes[0].operation = 'modify';
    }
    if (phase === 'ask' || phase === 'open') wire.issues = [{ key: 'mode', ownerKey: null, fieldTarget: null, code: 'VIEW_SCOPE',
      category: phase === 'open' ? 'missing' : 'conflict', message: 'Choose the inventory view.', sources: [source],
      candidates: phase === 'open' ? [] : ['summary','detail'].map(key => ({ key, description: key, intentKey: null, sources: [source] })),
      questions: [{ key: 'view', question: 'Which view should the workflow deliver?',
        optionKeys: phase === 'open' ? [] : ['summary','detail'] }],
      clarification: { questionKey: 'view', target: { kind: 'proposedValue', owner: { kind: 'root' }, label: 'Inventory view' } } }];
    if (phase === 'text-answer') {
      assert.equal(request.input, 'Deliver a read-only summary of inventory discrepancies.');
      assert.deepEqual(request.context.priorInputs, [text]);
      const { scopeRef, responses: [{ ref, revision }] } = request.clarification;
      wire.answers = [{ answerRef: { kind: 'answer', scopeRef, ref, revision },
        interpretation: { explanation: 'The user requests a read-only summary.', sources: [source] } }];
    }
    return Response.json({ id: 'intent-fixture', status: 'completed', output: [{ type: 'message',
      content: [{ type: 'output_text', text: JSON.stringify(wire) }] }] });
  } });
  const model = monthlyTimesheetModel();
  const createSession = model.execution.createSession, request = model.execution.request;
  const localSdk = new Intent({ schema: rootSchema, executor: { id: 'no-provider', generate() { assert.fail('Local reply must not dispatch'); } } });
  const adapter = createIntentMcpAdapter({ mode: 'host', instances: { main: localSdk } });
  const session = adapter.connect({ protocolVersion: '2025-11-25' });
  const prepareName = adapter.tools.find(tool => tool.name.endsWith('_prepare')).name;
  model.execution.createSession = async ports => {
    const binding = (await intent.execution.createSession(ports)).intentRuntime;
    return { ...await createSession(ports), intentRuntime: { parse: async (input, options) => {
      const facts = phase.startsWith('facts-');
      const fields = ['facts-host-only', 'facts-followup', 'facts-withdraw', 'facts-after-withdraw'].includes(phase) ?
        rootFields.slice(0, 2) : rootFields;
      if (facts && (input.input !== undefined || transport === 'native')) {
        const sdk = new Intent({ schema: rootSchema, executor: { id: 'facts-fixture', generate: ({ input: material, signal }) =>
          ports.request({ rootFactIntent: material }, { signal }) } });
        try { return await sdk.parse({ ...input, fields }, options); }
        finally { await sdk.dispose(); }
      }
      if (transport !== 'intent-mcp' || input.input !== undefined) return binding.parse(input, options);
      const result = await session.callTool(prepareName, { instance: 'main', ...input, ...(facts ? { fields } : {}) }, options);
      assert.equal(result.isError, false, JSON.stringify(result));
      const local = result.structuredContent ?? JSON.parse(result.content[0].text);
      assert.equal(local.kind, 'local_result');
      assert(!Object.hasOwn(local, 'submissionToken'));
      assert(!Object.hasOwn(local.result, 'input'));
      assert(!Object.hasOwn(local.result.turn, 'normalizedInput'));
      assert.deepEqual(local.result.turn.changes, []);
      return local;
    } } };
  };
  model.execution.reportsProviderDispatch = true;
  model.execution.request = async (input, scope) => {
    if (input.flowkitIntentCandidate) return intent.execution.request(input, scope);
    scope.onProviderDispatch?.('host-port');
    if (input.rootFactIntent) {
      stages.push('intent');
      const { request: material } = input.rootFactIntent;
      factRequests.push(material);
      const wire = { ...candidate, normalizedInput: material.input, nodes: [], relatedKeys: [], changes: [] };
      if (['facts-ask', 'facts-repeat', 'facts-conflict'].includes(phase)) {
        wire.issues = rootFields.map(field => missingFact(field,
          phase === 'facts-conflict' && field === 'retentionMonths' ? ['six', 'thirteen'] : []));
      } else {
        wire.usedHistory = true;
        const facts = material.context.settledRootFacts.facts;
        wire.observations = Object.entries(facts).map(([field, value]) => observedFact(field, value,
          { root: 'context', pointer: '/settledRootFacts/facts/' + field }));
        if (phase === 'facts-withdraw') {
          wire.observations[0] = observedFact('retentionMonths', undefined, source, true);
        }
        wire.issues = [{ key: 'audience', ownerKey: null, fieldTarget: null, code: 'SUMMARY_AUDIENCE', category: 'missing',
          message: 'A summary audience is missing.', sources: phase === 'facts-host-only' ?
            [{ root: 'context', pointer: '/settledRootFacts/facts/retentionMonths' }] : [source], candidates: [],
          questions: [{ key: 'audience', question: 'Who should receive the summary?', optionKeys: [] }],
          clarification: { questionKey: 'audience', target: { kind: 'proposedValue', owner: { kind: 'root' }, label: 'Summary audience' } } }];
      }
      return { outcome: 'complete', text: JSON.stringify(wire) };
    }
    const task = input.prepared?.task;
    stages.push(task.node.id);
    if (task.node.id === 'proposal') {
      const goals = task.input.effectiveIntent.goals;
      return { status: 'succeeded', result: { rawText: JSON.stringify({
        entryNodeId: 'inspect',
        nodes: [{ id: 'inspect', kind: 'action', name: 'Inspect', options: { action: 'inspect', next: 'done' } },
          { id: 'done', kind: 'terminal', name: 'Done', options: { status: 'succeeded' } }],
        edges: [], coverage: goals.map(({ id }) => ({ intentId: id, status: 'covered', coveredBy: ['inspect'] }))
      }) }, events: [] };
    }
    if (task.node.id === 'semantic-review' && phase === 'reject') {
      return { status: 'succeeded', result: { passed: false, findings: [{ message: 'Confirm the intended inventory view.', nodeIds: ['inspect'] }] }, events: [] };
    }
    return request(input, scope);
  };
  async function connect() {
    service = await startLocalMcp({ dataDir, exportDir: path.join(root, 'exports'), listen: { port: 0 } }, { credential, modelBinding: model });
    client = new Client({ name: 'flowkit-b4-intent', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(service.url), {
      requestInit: { headers: { authorization: 'Bearer ' + credential } }
    }));
  }
  async function close() {
    await client?.close(); client = undefined;
    if (service) assert.equal((await service.close()).closed, true);
    service = undefined;
  }
  async function tool(name, args) {
    const value = await client.callTool({ name, arguments: args });
    const { text } = value.content[0];
    return { error: value.isError, body: value.isError ? text : JSON.parse(text) };
  }
  const prepare = (draft, turnId, input, extra = {}) => tool('flowkit_prepare_workflow', { turn: {
    draftId: draft.id, turnId, expectedStateVersion: draft.stateVersion, ...(input === undefined ? {} : { input }), ...extra
  } });
  function persisted(callback) {
    const db = new DatabaseSync(path.join(dataDir, 'author.sqlite'), { readOnly: true });
    try { return callback(db); } finally { db.close(); }
  }
  try {
    await connect();
    const draft = (await tool('flowkit_start_workflow', { operation: 'create', requestId: 'inventory', goal: text })).body;
    const rejected = (await prepare(draft, 'initial', text, { target: { name: 'inventory-check' } })).body;
    assert.equal(rejected.status, 'needs-revision');
    const candidateHash = rejected.candidate.candidateHash;
    const readDraft = () => persisted(db => JSON.parse(db.prepare('SELECT payload FROM fk_author_drafts WHERE draft_id=?').get(draft.id).payload));
    assert.equal(readDraft().intentBaseline.coverage, 'complete');
    phase = 'ask';
    const pending = (await prepare(rejected, 'ask', 'Ask the operator to choose the view.', { candidateHash })).body;
    assert.equal(pending.status, 'needs-clarification', JSON.stringify(pending.diagnostics));
    assert.equal(pending.candidate.candidateHash, candidateHash);
    const before = readDraft();
    const { scopeRef, binding } = pending.questions[0].clarification;
    assert.equal(binding.answerForm.kind, 'choice');
    const reply = { candidateHash, clarification: { scopeRef, responses: [{ kind: 'choice', ref: binding.ref,
      revision: binding.revision, optionId: 'detail' }] } };
    const calls = stages.length;
    for (const bad of [
      { ...reply, clarification: { ...reply.clarification, scopeRef: 'foreign' } },
      { ...reply, candidateHash: 'sha256:' + '0'.repeat(64) },
      { ...reply, clarification: { ...reply.clarification,
        responses: [{ ...reply.clarification.responses[0], revision: binding.revision + 1 }] } }
    ]) assert.equal((await prepare(pending, 'bad', undefined, bad)).error, true);
    assert.equal((await prepare(pending, 'blank', '  ', reply)).error, true);
    const inputResponse = { ref: binding.ref, revision: binding.revision, kind: 'input' };
    assert.equal((await prepare(pending, 'missing-input', undefined,
      { ...reply, clarification: { scopeRef, responses: [inputResponse] } })).error, true);
    phase = 'local';
    const settled = await prepare(pending, 'local', undefined, reply);
    assert.equal(settled.error, undefined, JSON.stringify(settled.body));
    const final = settled.body;
    assert.equal(final.status, 'needs-revision', JSON.stringify(final.diagnostics));
    assert.equal(final.diagnostics[0].code, 'FKA_INTENT_LOCAL_ANSWER');
    assert.equal(final.localAnswer.effective.coverage, 'complete');
    assert.deepEqual(final.localAnswer.effective.unresolved, []);
    assert.deepEqual(final.localAnswer.issues, []);
    assert.deepEqual(final.clarificationResults, [{ answerRef: { kind: 'answer', scopeRef, ref: binding.ref, revision: binding.revision },
      status: 'resolved', selectedOptionId: 'detail' }]);
    assert.deepEqual(final.questions, []);
    const after = readDraft();
    assert.deepEqual(after.candidate, before.candidate);
    assert.deepEqual(after.plan, before.plan);
    assert.deepEqual(after.reviewRejection, before.reviewRejection);
    assert.equal(after.approvalReceipt, null);
    persisted(db => {
      const turn = JSON.parse(db.prepare("SELECT payload FROM fk_author_turns WHERE draft_id=? AND turn_id='local'").get(draft.id).payload);
      assert.equal(turn.budget.used.requests, 0);
      assert.equal(turn.validatedStage, undefined);
      assert.equal(Object.hasOwn(turn.request, 'input'), false);
      assert.equal(turn.result.clarificationResults[0].selectedOptionId, 'detail');
    });
    assert.equal(stages.length, calls);
    await close();
    await connect();
    const current = (await tool('flowkit_get_workflow_draft', { draftId: draft.id })).body;
    assert.deepEqual(current.clarificationResults, final.clarificationResults);
    assert.deepEqual((await prepare(pending, 'local', undefined, reply)).body.clarificationResults, final.clarificationResults);
    const changed = { ...reply, clarification: { scopeRef, responses: [{ ...reply.clarification.responses[0], optionId: 'summary' }] } };
    assert.equal((await prepare(pending, 'local', undefined, changed)).error, true);
    assert.equal((await prepare(current, 'duplicated', undefined, reply)).error, true);
    assert.equal(stages.length, calls);
    if (transport === 'native') {
      await close();
      // Remove the contract marker from a synthetic completed turn to represent an old credential.
      const db = new DatabaseSync(path.join(dataDir, 'author.sqlite'));
      try {
        const row = db.prepare("SELECT payload FROM fk_author_turns WHERE draft_id=? AND turn_id='local'").get(draft.id);
        const turn = JSON.parse(row.payload);
        delete turn.intentContract;
        db.prepare("UPDATE fk_author_turns SET payload=? WHERE draft_id=? AND turn_id='local'").run(JSON.stringify(turn), draft.id);
      } finally { db.close(); }
      await connect();
      assert.equal((await prepare(pending, 'local', undefined, { ...reply, kind: 'retry', retryRef: 'old-credential' })).error, true);
      assert.equal(stages.length, calls);
      assert.deepEqual((await tool('flowkit_get_workflow_draft', { draftId: draft.id })).body.clarificationResults, final.clarificationResults);

      phase = 'open';
      const openDraft = (await tool('flowkit_start_workflow', { operation: 'create', requestId: 'inventory-text', goal: text })).body;
      const open = (await prepare(openDraft, 'open', text, { target: { name: 'inventory-text' } })).body;
      assert.equal(open.status, 'needs-clarification');
      const openBinding = open.questions[0].clarification;
      assert.equal(openBinding.binding.answerForm.kind, 'open');
      phase = 'text-answer';
      const continued = (await prepare(open, 'answer', 'Deliver a read-only summary of inventory discrepancies.', {
        clarification: { scopeRef: openBinding.scopeRef, responses: [{
          kind: 'input', ref: openBinding.binding.ref, revision: openBinding.binding.revision
        }] }
      })).body;
      assert.equal(continued.status, 'candidate-ready', JSON.stringify(continued.diagnostics));
      assert.equal(continued.clarificationResults[0].status, 'resolved');
      assert.deepEqual(stages.slice(calls), ['intent', 'intent', 'proposal', 'semantic-review']);
    }

    phase = 'facts-ask';
    const policyGoal = 'Record the retention and reminder policy.';
    const policy = (await tool('flowkit_start_workflow', { operation: 'create', requestId: 'policy-facts',
      goal: policyGoal })).body;
    const first = (await prepare(policy, 'facts-ask', policyGoal)).body;
    assert.equal(first.status, 'needs-clarification', JSON.stringify(first));
    const byField = Object.fromEntries(first.questions.map(({ clarification }) => [clarification.binding.target.location.field, clarification]));
    assert.deepEqual(Object.keys(byField).sort(), [...rootFields].sort());
    phase = 'facts-repeat';
    const again = (await prepare(first, 'facts-repeat', 'Also include a compact summary.')).body;
    assert.deepEqual(again.questions, first.questions);
    phase = 'facts-conflict';
    const conflict = (await prepare(again, 'facts-conflict', 'Consider an alternate duration menu.')).body;
    assert.equal(conflict.status, 'needs-revision', JSON.stringify(conflict));
    assert.equal(conflict.diagnostics[0].code, 'FKA_INTENT_CLARIFICATION_CONFLICT');
    assert.deepEqual(conflict.questions, first.questions);
    assert.equal(factRequests.at(-1).clarification.bindings.length, 3);

    const structured = (field, response) => {
      const { scopeRef, binding: { ref, revision } } = byField[field];
      return { clarification: { scopeRef, responses: [{ ref, revision, ...response }] } };
    };
    phase = 'facts-local';
    const beforeLocal = stages.length;
    const staleFactReply = structured('retentionMonths', { kind: 'value', value: 13 });
    staleFactReply.clarification.responses[0].revision++;
    assert.equal((await prepare(conflict, 'facts-stale', undefined, staleFactReply)).error, true);
    const retention = (await prepare(conflict, 'facts-value', undefined, structured('retentionMonths', { kind: 'value', value: 13 }))).body;
    assert.deepEqual(retention.localAnswer.facts, { retentionMonths: 13 });
    const rejectedValue = (await prepare(retention, 'facts-invalid', undefined, structured('reminderMonths', { kind: 'value', value: 0 }))).body;
    assert.equal(rejectedValue.clarificationResults[0].status, 'unresolved');
    const declined = (await prepare(rejectedValue, 'facts-decline', undefined, structured('archiveMonths', { kind: 'decline' }))).body;
    assert.equal(declined.clarificationResults[0].status, 'declined');
    const reminder = (await prepare(declined, 'facts-null', undefined, structured('reminderMonths', { kind: 'value', value: null }))).body;
    assert.deepEqual(reminder.localAnswer.facts, { reminderMonths: null });
    assert.equal(reminder.clarificationResults[0].status, 'resolved');
    assert.equal(stages.length, beforeLocal);
    await close();
    await connect();

    phase = 'facts-host-only';
    const ungrounded = (await prepare(reminder, 'facts-host-only', 'Review the recorded facts.')).body;
    assert.equal(ungrounded.status, 'needs-revision');
    assert.deepEqual(ungrounded.questions, []);
    assert.equal(ungrounded.diagnostics[0].code, 'FKA_INTENT_CLARIFICATION_UNVERIFIED');
    phase = 'facts-followup';
    const followup = 'Use the recorded facts in a policy summary.';
    const summary = (await prepare(ungrounded, 'facts-followup', followup)).body;
    const material = factRequests.at(-1);
    assert.equal(material.input, followup);
    assert(!Object.hasOwn(material.baseline, 'facts'));
    assert.deepEqual(material.context.settledRootFacts, { facts: { retentionMonths: 13, reminderMonths: null }, provenance: [
      { field: 'retentionMonths', answerRef: retention.clarificationResults[0].answerRef, fieldEffect: retention.clarificationResults[0].fieldEffect },
      { field: 'reminderMonths', answerRef: reminder.clarificationResults[0].answerRef, fieldEffect: reminder.clarificationResults[0].fieldEffect }
    ] });
    assert.deepEqual(summary.questions.map(item => item.question), ['Who should receive the summary?'], JSON.stringify(summary.diagnostics));
    phase = 'facts-withdraw';
    const withdrawn = (await prepare(summary, 'facts-withdraw', 'Withdraw the recorded retention value.')).body;
    phase = 'facts-after-withdraw';
    await prepare(withdrawn, 'facts-after-withdraw', 'Use the remaining recorded facts.');
    assert.deepEqual(factRequests.at(-1).context.settledRootFacts.facts, { reminderMonths: null });
    assert.deepEqual(stages.slice(beforeLocal), ['intent', 'intent', 'intent', 'intent']);
    if (transport === 'native') {
      await close();
      const db = new DatabaseSync(path.join(dataDir, 'author.sqlite'));
      try {
        const turn = JSON.parse(db.prepare('SELECT payload FROM fk_author_turns WHERE draft_id=? AND turn_id=?')
          .get(policy.id, 'facts-followup').payload);
        turn.rootFactAnswers[0].value = 99;
        db.prepare('UPDATE fk_author_turns SET payload=? WHERE draft_id=? AND turn_id=?')
          .run(JSON.stringify(turn), policy.id, 'facts-followup');
      } finally { db.close(); }
      await connect();
      assert.equal((await prepare(ungrounded, 'facts-followup', followup)).error, true);
      assert.deepEqual(stages.slice(beforeLocal), ['intent', 'intent', 'intent', 'intent']);
    }
  } finally {
    await close();
    await session.close();
    await adapter.close();
    await localSdk.dispose();
    await rm(root, { force: true, recursive: true });
  }
});
