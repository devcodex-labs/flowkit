import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startLocalMcp } from '../../scripts/run-local-mcp.mjs';
import { localModel } from '../../scripts/local-mcp-model.mjs';
import { monthlyTimesheetModel } from './local-mcp-fixture.mjs';

test('formal Intent invalid persisted baseline and interrupted reconfirmation preserve the original dialogue', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'flowkit-s3-intent-'));
  const dataDir = path.join(root, 'data');
  const credential = 'controlled-intent-baseline-credential';
  const initial = 'Inspect inventory in preview mode. Do not write inventory.';
  const followup = 'Keep the original restriction and reconcile missing rows.';
  const failedAnswer = 'Use the existing confirmed restrictions.';
  const rejectedKey = 'fixture-private-intent-key';
  const violation = [{ rule: 'REFERENCE_NOT_FOUND', path: '/relatedKeys/0' }];
  const observed = [];
  let fail = false, service, client;
  const source = { root: 'input', pointer: '' };
  const base = {
    version: 'candidate-2', kind: 'request', normalizedInput: initial, relatedKeys: ['inspect'],
    historyCoverage: 'complete', usedHistory: false,
    messages: Object.fromEntries(['changed','notApplicable','noValue','noDeclaration','explicitNull','invalid','open','mixed',
      'semanticUnknown','unresolved','relationConflict'].map(key => [key, 'Interpret the supplied evidence.'])),
    nodes: [{ key: 'inspect', parentKey: null, priorRef: null, domain: 'inventory', action: 'inspect', target: 'inventory',
      goal: 'Inspect inventory in preview mode', understanding: 'clear', optional: null, expectedOutput: [], sources: [source] }],
    constraints: [], references: [], relations: [], priorTargets: [],
    changes: [{ operation: 'add', effect: 'applied', targetKind: 'intent', targetKey: 'inspect', conditionKey: null,
      description: 'Inspect inventory in preview mode', sources: [source], deltaHints: [] }],
    observations: [], issues: [], inferences: [], evidence: [], suggestions: []
  };
  const intent = localModel({ provider: 'openai', model: 'controlled', apiKey: 'fixture',
    async fetcher(_url, { body }) {
      observed.push(JSON.parse(JSON.parse(body).input[1].content));
      const wire = fail ? { ...base, relatedKeys: [rejectedKey], nodes: [] } : base;
      return Response.json({ status: 'completed', output: [{ type: 'message',
        content: [{ type: 'output_text', text: JSON.stringify(wire) }] }] });
    } });
  const model = monthlyTimesheetModel();
  const createSession = model.execution.createSession, request = model.execution.request;
  model.execution.createSession = async ports => ({
    ...await createSession(ports),
    intentRuntime: (await intent.execution.createSession(ports)).intentRuntime
  });
  // This wrapper delegates Intent dispatch reporting and reports its fixture requests itself.
  model.execution.reportsProviderDispatch = true;
  model.execution.request = async (input, context) => {
    if (input.flowkitIntentCandidate) return intent.execution.request(input, context);
    context.onProviderDispatch?.('host-port');
    if (input.prepared?.task.node.id === 'proposal') {
      const goals = input.prepared.task.input.effectiveIntent.goals;
      return { status: 'succeeded', result: { rawText: JSON.stringify({
        entryNodeId: 'inspect',
        nodes: [{ id: 'inspect', kind: 'action', name: 'Inspect', options: { action: 'inspect', next: 'done' } },
          { id: 'done', kind: 'terminal', name: 'Done', options: { status: 'succeeded' } }],
        edges: [], coverage: goals.map(({ id }) => ({ intentId: id, status: 'covered', coveredBy: ['inspect'] }))
      }) }, events: [] };
    }
    return request(input, context);
  };
  async function connect() {
    service = await startLocalMcp({ dataDir, exportDir: path.join(root, 'exports'), listen: { port: 0 } }, { credential, modelBinding: model });
    client = new Client({ name: 's3-intent-recovery', version: '1' });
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
    assert.equal(value.isError, undefined, JSON.stringify(value));
    return JSON.parse(value.content[0].text);
  }
  function row(id, fn) {
    const db = new DatabaseSync(path.join(dataDir, 'author.sqlite'));
    try {
      const value = JSON.parse(db.prepare('SELECT payload FROM fk_author_drafts WHERE draft_id=?').get(id).payload);
      return fn(value, db);
    } finally { db.close(); }
  }
  const prepare = (draft, turnId, input, extra = {}) => tool('flowkit_prepare_workflow', { turn: {
    draftId: draft.id, turnId, input, expectedStateVersion: draft.stateVersion, ...extra
  } });
  try {
    await connect();
    const draft = await tool('flowkit_start_workflow', { operation: 'create', requestId: 'inventory', goal: initial });
    const first = await prepare(draft, 'initial', initial, { target: { name: 'inventory-check' } });
    assert.equal(first.status, 'candidate-ready', JSON.stringify(first));
    assert.ok(row(draft.id, value => value.intentBaseline?.intents.length));
    row(draft.id, (value, db) => {
      value.intentBaseline = { intents: [], coverage: 'complete' };
      db.prepare('UPDATE fk_author_drafts SET payload=? WHERE draft_id=?').run(JSON.stringify(value), draft.id);
    });
    const called = observed.length;
    const pending = await prepare(first, 'after-upgrade', followup);
    assert.equal(pending.diagnostics[0].code, 'FKA_INTENT_BASELINE_REVIEW_REQUIRED');
    assert.equal(observed.length, called, 'Unusable baseline must be stopped by the formal SDK before dispatch');
    fail = true;
    const failed = await prepare(pending, 'failed-review', failedAnswer, { reconfirmIntentBaseline: true });
    assert.equal(failed.diagnostics[0].code, 'MODEL_OUTPUT_INVALID');
    row(draft.id, (value, db) => {
      const { payload } = db.prepare('SELECT payload FROM fk_author_turns WHERE draft_id=? AND turn_id=?').get(draft.id, 'failed-review');
      const turn = JSON.parse(payload);
      assert.ok(value.intentBaselineReview);
      assert.deepEqual(value.diagnostics[0].intentViolations, violation);
      assert.deepEqual(turn.failure.intentViolations, violation);
      assert.equal(turn.failure.sideEffectStatus, 'none');
      assert.equal(JSON.stringify(value).includes(rejectedKey) || payload.includes(rejectedKey), false);
    });
    assert.deepEqual(failed.diagnostics[0].intentViolations, violation);
    const latest = await tool('flowkit_get_workflow_draft', { draftId: draft.id });
    assert.deepEqual(latest.diagnostics, failed.diagnostics);
    assert.equal(JSON.stringify({ failed, latest }).includes(rejectedKey), false);
    await close();
    fail = false;
    await connect();
    const reopened = await tool('flowkit_get_workflow_draft', { draftId: draft.id });
    assert.equal(reopened.stateVersion, failed.stateVersion);
    assert.deepEqual(reopened.diagnostics, failed.diagnostics);
    const recovered = await prepare(reopened, 'resume-review', 'Continue on the saved request.', { reconfirmIntentBaseline: true });
    assert.equal(recovered.status, 'candidate-ready', JSON.stringify(recovered));
    assert.equal(row(draft.id, value => value.intentBaselineReview), undefined);
    const reconfirmed = observed.at(-1).request;
    assert.equal(reconfirmed.baseline, undefined);
    assert.ok(reconfirmed.context.currentDraft);
    assert.deepEqual(reconfirmed.context.suppliedContext.priorIntentInterpretation, { intents: [], coverage: 'complete' });
    assert.equal(reconfirmed.context.suppliedContext.suppliedContext, null);
    const prompt = JSON.stringify(observed.at(-1));
    for (const text of [initial, followup, failedAnswer]) assert.ok(prompt.includes(text));
  } finally {
    await close();
    await rm(root, { force: true, recursive: true });
  }
});
