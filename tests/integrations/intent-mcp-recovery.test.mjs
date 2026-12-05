import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Intent } from '@devcodex/intent-runtime';
import { createIntentMcpAdapter } from '@devcodex/intent-runtime/mcp';
import { startLocalMcp } from '../../scripts/run-local-mcp.mjs';
import { localModel } from '../../scripts/local-mcp-model.mjs';
import { monthlyTimesheetModel } from './local-mcp-fixture.mjs';
import { fixture, context, executableProposal } from '../integration/author-host-fixture.mjs';
import { intentQuestion, reconcileRootFactAnswers, rootFactAnswerWrites, settledChoiceEvidence } from '../../src/author/intent-clarification.mjs';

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
const proposedDecision = (key, label, question, sourceRef, options = []) => ({
  key, ownerKey: null, fieldTarget: null, code: 'DECISION_MISSING', category: 'missing',
  message: question, sources: [sourceRef], candidates: options.map(key => ({ key, description: key, intentKey: null, sources: [sourceRef] })),
  questions: [{ key, question, optionKeys: options }],
  clarification: { questionKey: key, target: { kind: 'proposedValue', owner: { kind: 'root' }, label } }
});
const recipientIssue = sourceRef => proposedDecision('recipient', 'Recipient', 'Who should receive this view?', sourceRef);

test('B4-R1 issues only equivalent exclusive bindings and preserves distinct coordinates', async () => {
  const location = { container: 'inputs', intentId: 'one', path: '/period', field: 'period' };
  const make = (target, basis = 'formal') => ({ category: 'data', code: 'FIELD_REQUIRED_MISSING',
    questions: [{ question: 'Which period?', optionIds: ['one'] }], candidates: [{ id: 'one', description: 'One month' }],
    clarification: { target, basis, questionIndex: 0 } });
  const wire = { ...candidate, issues: [{
    key: 'inventory-target', ownerKey: 'inspect', fieldTarget: null, category: 'ambiguity', code: 'INVENTORY_TARGET',
    message: 'The inventory target is ambiguous.', sources: [source],
    candidates: ['warehouse', 'store'].map(key => ({ key, description: key, intentKey: null, sources: [source] })),
    questions: [{ key: 'target', question: 'Which inventory?', optionKeys: ['warehouse', 'store'] }],
    clarification: { questionKey: 'target', target: { kind: 'facet', facet: 'target' } }
  }] };
  const sdk = new Intent({ executor: { id: 'exclusive-binding-fixture', generate: () =>
    ({ outcome: 'complete', text: JSON.stringify(wire) }) } });
  let issue, question;
  try {
    const result = await sdk.parse({ input: text });
    issue = result.issues.find(item => item.clarification?.target.kind === 'facet');
    assert.ok(issue, JSON.stringify(result.issues));
    assert.equal(issue.clarification.basis, 'proposed');
    ({ question } = intentQuestion(issue, 'draft', []));
    const { scopeRef, binding } = question.clarification;
    const receipt = await sdk.parse({ baseline: result.effective, clarification: {
      scopeRef, bindings: [binding], responses: [{ kind: 'choice', ref: binding.ref, revision: binding.revision,
        optionId: binding.answerForm.options[0].id }]
    } });
    assert.equal(receipt.turn.clarificationResults[0].status, 'resolved');
  } finally { await sdk.dispose(); }
  assert.deepEqual(intentQuestion(issue, 'draft', [question]), { conflict: false });
  assert.deepEqual(intentQuestion({ ...issue, clarification: { ...issue.clarification, basis: 'formal' } },
    'draft', [question]), { conflict: true });
  const mapped = structuredClone(question);
  mapped.clarification.binding.answerForm.options[0].value = 1;
  assert.deepEqual(intentQuestion(issue, 'draft', [mapped]), { conflict: true });
  const witnessed = structuredClone(question);
  witnessed.clarification.binding.knownValueRef = { root: 'baseline', pointer: '/intents/0/inputs/period' };
  assert.deepEqual(intentQuestion(issue, 'draft', [witnessed]), { conflict: true });
  const fieldQuestion = intentQuestion(make({ kind: 'field', location }), 'draft', []).question;
  assert.deepEqual(fieldQuestion.clarification.binding.answerForm, { kind: 'open' });
  for (const different of [{ ...location, intentId: 'two' }, { ...location, field: 'other', path: '/other' }]) {
    assert(intentQuestion(make({ kind: 'field', location: different }), 'draft', [fieldQuestion]).question);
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

test('R1 C01: project only the exact resolved choice from a mixed SDK settlement', async () => {
  const scopeRef = 'mixed-draft';
  const option = { id: 'detail', description: 'Detailed inventory' };
  const bindings = ['view', 'audience', 'format'].map(ref => ({ ref, revision: 1,
    target: { kind: 'proposedValue', owner: { kind: 'root' }, label: ref },
    issue: { category: 'missing', code: 'DECISION' }, origin: 'issued', state: 'pending',
    answerForm: ref === 'view' ? { kind: 'choice', options: [option] } : { kind: 'open' } }));
  const responses = [
    { ref: 'view', revision: 1, kind: 'choice', optionId: 'detail' },
    { ref: 'audience', revision: 1, kind: 'value', value: 'operator' },
    { ref: 'format', revision: 1, kind: 'decline' }
  ];
  const clarification = { scopeRef, bindings, responses };
  const sdk = new Intent({ executor: { id: 'choice-evidence-fixture', generate: () => assert.fail('Unexpected local dispatch') } });
  try {
    const local = await sdk.parse({ clarification });
    const receipts = local.turn.clarificationResults;
    assert.deepEqual(receipts.map(({ status }) => status), ['resolved', 'unresolved', 'declined']);
    const turn = { draftId: scopeRef, intentContract: local.schemaVersion, intentClarification: clarification,
      result: { id: scopeRef, stateVersion: 8, clarificationResults: receipts } };
    assert.deepEqual(settledChoiceEvidence([turn], scopeRef, 8), [{ target: bindings[0].target, option, receipt: receipts[0] }]);
    assert.deepEqual(settledChoiceEvidence([turn], scopeRef, 7), []);
    assert.deepEqual(settledChoiceEvidence([turn], 'other-draft', 8), []);
    const invalid = structuredClone(turn);
    invalid.result.clarificationResults[0].selectedOptionId = 'unknown';
    assert.deepEqual(settledChoiceEvidence([invalid], scopeRef, 8), []);
    const partial = { ...turn, intentSettlement: [{ stateVersion: 6, clarificationResults: [receipts[0], receipts[2]] }] };
    assert.deepEqual(settledChoiceEvidence([partial], scopeRef, 5), []);
    assert.deepEqual(settledChoiceEvidence([partial], scopeRef, 6), settledChoiceEvidence([turn], scopeRef, 8));
    assert.equal(settledChoiceEvidence([partial], scopeRef, 8).length, 1);
  } finally { await sdk.dispose(); }
});

test('R1-R2 C01: a caller material key does not change its authorized source', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'flowkit-caller-source-'));
  let host, evidence, recognized, material;
  try {
    const created = await fixture(path.join(root, 'author.sqlite'), { execution: {
      request({ request }) {
        material = request.context;
        return { outcome: 'complete', text: JSON.stringify({ ...candidate, normalizedInput: request.input,
          usedHistory: true, issues: [recipientIssue(evidence)] }) };
      },
      async createSession(ports) {
        return { intentRuntime: { async parse(request, parseOptions) {
          const sdk = new Intent({ executor: { id: 'caller-source-fixture', generate: ({ input: { request }, signal }) =>
            ports.request({ request }, { signal }) } });
          try { return recognized = await sdk.parse(request, parseOptions); }
          finally { await sdk.dispose(); }
        } }, runtime: { validateResult: () => [], runAgentTask: () => assert.fail('No Proposal dispatch expected') } };
      }
    } });
    host = created.host;
    for (const key of ['reportSettings', 'settledChoices']) {
      const draft = await created.start({ requestId: key });
      const contextSnapshot = { [key]: { reportName: 'Detailed inventory report' } };
      evidence = { root: 'context', pointer: '/suppliedContext/' + key + '/reportName' };
      const result = await host.advanceTurn({ draftId: draft.id, expectedStateVersion: draft.stateVersion, turnId: 'prepare',
        input: 'Prepare a workflow using my supplied reporting settings.', contextSnapshot }, context);
      assert.deepEqual(material.suppliedContext, contextSnapshot);
      assert.equal(Object.hasOwn(material, 'settledChoices'), false);
      assert.deepEqual(recognized.issues[0].sourceRefs, [evidence]);
      assert.equal(result.status, 'needs-clarification', JSON.stringify(result.diagnostics));
      assert.equal(result.questions.length, 1);
      assert.equal(result.questions[0].question, 'Who should receive this view?');
    }
  } finally {
    await host?.close({ mode: 'cancel' });
    await rm(root, { force: true, recursive: true });
  }
});

for (const authorization of ['allow', 'deny', 'cancel']) {
  test(`R1-R1 C01: mixed choice settlement survives restart only after commit (${authorization})`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'flowkit-mixed-choice-'));
    const file = path.join(root, 'author.sqlite');
    const controller = new AbortController();
    const requests = [];
    const trusted = '/suppliedContext';
    let phase = 'ask', host, evidencePointer, beforeCommitVersion;
    const options = {
      hostExecutionContracts: [{ id: 'inspect', version: 'test', kind: 'action', effect: 'read-only', reads: [],
        writes: [], roles: ['operator'], rules: ['Inspect without writes.'], implementationDigest: 'sha256:' + '1'.repeat(64) }],
      authorization: {
        async authorize({ action, draftId }) {
          if (phase === 'mixed' && action === 'advance-commit') {
            beforeCommitVersion = (await host.readDraft({ draftId }, context)).stateVersion;
            if (authorization === 'cancel') controller.abort();
            return authorization !== 'deny';
          }
          return true;
        },
        resolveApplicableSafetyPolicies: () => [],
        async verifySettlement({ draftId, turnId, attemptId, evidenceRef, resultHash }) {
          return { draftId, turnId, attemptId, evidenceRef, resultHash, verified: true, physicalDone: true, noEffect: true };
        }
      },
      execution: {
        request({ request }) {
          requests.push(request);
          const wire = structuredClone(candidate);
          wire.normalizedInput = request.input;
          if (request.baseline) {
            wire.kind = 'amendment';
            wire.usedHistory = true;
            wire.nodes[0].priorRef = { root: 'baseline', pointer: '/intents/0' };
            wire.changes[0].operation = 'modify';
          }
          wire.issues = phase === 'ask' ? [
            proposedDecision('view', 'Inventory view', 'Which view is required?', source, ['detailed', 'summary'])
          ] : phase === 'mixed' ? [{ key: 'materials', ownerKey: null, fieldTarget: null, code: 'CONTEXT_INCOMPLETE',
            category: 'context', message: 'The reporting source is unavailable.', sources: [source], candidates: [], questions: [] }]
            : [recipientIssue({ root: 'context', pointer: evidencePointer })];
          if (phase === 'feedback') {
            wire.usedHistory = true;
            if (!request.context.recognitionFeedback) wire.relatedKeys.push('missing-intent');
            const { scopeRef, responses: [{ ref, revision }] } = request.clarification;
            wire.answers = [{ answerRef: { kind: 'answer', scopeRef, ref, revision },
              interpretation: { explanation: 'The user supplied a recipient.', sources: [source] } }];
            wire.issues = [proposedDecision('schedule', 'Delivery schedule', 'When should the selected view be delivered?',
              { root: 'context', pointer: evidencePointer })];
          }
          return { outcome: 'complete', text: JSON.stringify(wire) };
        },
        async createSession(ports) {
          return { intentRuntime: { async parse(request, parseOptions) {
            const sdk = new Intent({ executor: { id: 'mixed-choice-fixture', generate: ({ input: { request }, signal }) =>
              ports.request({ request }, { signal }) } });
            try { return await sdk.parse(request, parseOptions); }
            finally { await sdk.dispose(); }
          } }, runtime: { validateResult: () => [], runAgentTask: () => assert.fail('No Proposal dispatch expected') } };
        }
      }
    };
    const advance = (draft, turnId, material, signal) => host.advanceTurn({
      draftId: draft.id, expectedStateVersion: draft.stateVersion, turnId, ...material
    }, context, signal);
    function row(draftId) {
      const db = new DatabaseSync(file, { readOnly: true });
      try { return JSON.parse(db.prepare("SELECT payload FROM fk_author_turns WHERE draft_id=? AND turn_id='mixed'").get(draftId).payload); }
      finally { db.close(); }
    }
    try {
      const created = await fixture(file, options);
      host = created.host;
      const draft = await created.start();
      const pending = await advance(draft, 'ask', { input: text });
      assert.equal(pending.status, 'needs-clarification', JSON.stringify(pending.diagnostics));
      const { scopeRef, binding } = pending.questions[0].clarification;
      const selected = binding.answerForm.options[0];
      const material = { input: 'Continue the inventory work.', clarification: {
        scopeRef, responses: [{ kind: 'choice', ref: binding.ref, revision: binding.revision, optionId: selected.id }]
      } };
      phase = 'mixed';
      const processing = advance(pending, 'mixed', material, controller.signal);
      if (authorization === 'cancel') await assert.rejects(processing, { name: 'AbortError' });
      else await processing;
      const settled = await host.readDraft({ draftId: draft.id }, context);
      const first = row(draft.id);
      assert.equal(first.result, undefined);
      assert.equal(first.reconciliationRequired, false);
      assert.equal(first.failure.sideEffectStatus, 'none');
      assert.equal(requests.length, 2);
      const receipt = { answerRef: { kind: 'answer', scopeRef, ref: binding.ref, revision: binding.revision },
        status: 'resolved', selectedOptionId: selected.id };
      if (authorization === 'allow') {
        assert.equal(settled.diagnostics[0].code, 'FKA_INTENT_CONTEXT_UNVERIFIED');
        assert.deepEqual(settled.questions, []);
        assert.deepEqual(first.intentSettlement, [{ stateVersion: beforeCommitVersion + 1, clarificationResults: [receipt] }]);
        assert.ok(settled.stateVersion >= first.intentSettlement[0].stateVersion);
      } else {
        assert.equal(first.intentSettlement, undefined);
        assert.deepEqual(settled.questions, pending.questions);
        assert.equal((settled.clarificationResults ?? []).some(item => item.answerRef.ref === binding.ref), false);
      }
      await host.close({ mode: 'cancel' });
      ({ host } = await fixture(file, options));
      let latest = await host.readDraft({ draftId: draft.id }, context);
      if (authorization === 'allow') {
        await assert.rejects(advance(latest, 'closed-ref', { clarification: material.clarification }), { code: 'FKA_CONFLICT' });
        const noEffect = await host.settleTurn({ draftId: draft.id, expectedStateVersion: latest.stateVersion,
          turnId: 'mixed', decision: 'confirm-no-effect', evidenceRef: 'mixed-no-effect' }, context);
        assert.ok(noEffect.retryRef);
        latest = await advance({ ...latest, stateVersion: noEffect.stateVersion }, 'mixed', { ...material, kind: 'retry', retryRef: noEffect.retryRef });
        assert.deepEqual(row(draft.id).intentSettlement, first.intentSettlement);
        assert.equal(requests.at(-1).context.suppliedContext.settledChoices, undefined);
        assert.equal(requests.at(-1).clarification.responses[0].ref, binding.ref);
        assert.equal(row(draft.id).budget.used.requests, first.budget.used.requests + 1);
      }
      phase = 'followup';
      const input = 'Continue with the selected view.';
      if (authorization === 'allow') {
        evidencePointer = trusted + '/settledChoices/1/option/description';
        latest = await advance(latest, 'unknown-choice', { input });
        assert.equal(latest.diagnostics[0].code, 'MODEL_OUTPUT_INVALID');
        assert.equal(latest.questions.length, 0);
        evidencePointer = trusted + '/settledChoices/0/receipt/selectedOptionId';
        latest = await advance(latest, 'receipt-is-not-choice', { input });
        assert.equal(latest.diagnostics[0].code, 'FKA_INTENT_CLARIFICATION_UNVERIFIED');
        assert.equal(latest.questions.length, 0);
        evidencePointer = trusted + '/settledChoices/0/option/description';
        const followup = await advance(latest, 'use-choice', { input });
        assert.equal(followup.status, 'needs-clarification', JSON.stringify(followup.diagnostics));
        assert.equal(followup.questions.length, 1);
        assert.deepEqual(requests.at(-1).context.suppliedContext.settledChoices, [{ target: binding.target, option: selected, receipt }]);
        assert.equal(requests.at(-1).input, input);
        assert.equal(requests.length, 6);
        phase = 'feedback';
        evidencePointer = trusted + trusted + '/settledChoices/0/option/id';
        const nextBinding = followup.questions[0].clarification.binding;
        const corrected = await advance(followup, 'feedback', { input: 'Send it to the inventory lead.', clarification: {
          scopeRef, responses: [{ kind: 'input', ref: nextBinding.ref, revision: nextBinding.revision }]
        } });
        assert.equal(corrected.status, 'needs-clarification', JSON.stringify(corrected.diagnostics));
        assert.equal(corrected.questions.length, 1);
        assert.match(corrected.questions[0].question, /When should/);
        assert.equal(requests.length, 8);
        assert.equal(requests.at(-2).context.recognitionFeedback, undefined);
        assert.ok(requests.at(-1).context.recognitionFeedback.length);
      } else {
        evidencePointer = trusted + '/settledChoices/0/option/description';
        const contextSnapshot = { settledChoices: [{ option: selected }] };
        const followup = await advance(latest, 'caller-spoof', { input, contextSnapshot });
        const wrapped = requests.at(-1).context.suppliedContext;
        assert.deepEqual(wrapped.suppliedContext, contextSnapshot);
        assert.equal(Object.hasOwn(wrapped, 'settledChoices'), false);
        assert.equal(followup.diagnostics[0].code, 'MODEL_OUTPUT_INVALID');
        assert.deepEqual(followup.diagnostics[0].intentViolations, [{ rule: 'SOURCE_INVALID', path: '/issues/0/sources/0/pointer' }]);
        assert.equal(followup.questions.length, 1);
        assert.equal(followup.questions[0].clarification.binding.ref, binding.ref);
        assert.equal(requests.length, 3);
      }
    } finally {
      await host?.close({ mode: 'cancel' });
      await rm(root, { force: true, recursive: true });
    }
  });
}

test('R1 C02: a nested field suggestion accepts current text without inventing a structured value', async () => {
  const fieldTarget = { container: 'facts', field: 'policy', path: '/policy/months' };
  const schema = { type: 'object', properties: { policy: {
    type: 'object', properties: { months: { type: 'integer', minimum: 1 } }, required: ['months']
  } } };
  let calls = 0;
  const sdk = new Intent({ schema, executor: { id: 'nested-field-fixture', generate({ input: { request } }) {
    calls++;
    const wire = { ...candidate, normalizedInput: request.input, nodes: [], relatedKeys: [], changes: [] };
    if (!request.clarification) {
      wire.issues = [{ ...missingFact('policy', ['Thirteen months']), fieldTarget, code: 'FIELD_VALUE_INVALID' }];
      wire.observations = [observedFact('policy', {}, source)];
    } else {
      const { scopeRef, responses: [{ ref, revision }] } = request.clarification;
      wire.observations = [observedFact('policy', { months: 13 }, source)];
      wire.answers = [{ answerRef: { kind: 'answer', scopeRef, ref, revision },
        interpretation: { explanation: 'The user gave thirteen months.', sources: [source] },
        field: { container: 'facts', ownerKey: null, field: 'policy' } }];
    }
    return { outcome: 'complete', text: JSON.stringify(wire) };
  } } });
  try {
    const identified = await sdk.parse({ input: 'Record the retention policy.', fields: 'all' });
    const issue = identified.issues.find(item => item.clarification?.target.location?.path === fieldTarget.path);
    assert.ok(issue, JSON.stringify(identified.issues));
    const { question } = intentQuestion(issue, 'policy-draft', []);
    const { scopeRef, binding } = question.clarification;
    assert.deepEqual(binding.answerForm, { kind: 'open' });
    assert.deepEqual(question.options, []);
    assert.match(question.question, /Thirteen months.*Answer this field in text/);
    const reply = response => ({ scopeRef, bindings: [binding], responses: [{ ref: binding.ref, revision: binding.revision, ...response }] });
    await assert.rejects(sdk.parse({ fields: 'all', clarification: reply({ kind: 'value', value: 13 }) }),
      error => error.code === 'INPUT_INVALID' && error.details.path === '/clarification/responses/0/ref');
    assert.equal(calls, 1);
    const answered = await sdk.parse({ input: 'The retention period is thirteen months.', fields: 'all',
      clarification: reply({ kind: 'input' }) });
    assert.deepEqual(answered.turn.facts, { policy: { months: 13 } });
    assert.equal(answered.turn.clarificationResults[0].status, 'resolved');
    assert.equal(calls, 2);
  } finally { await sdk.dispose(); }
});


test('R5 C03 preserves exact structured root and choice receipts from a text turn', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'flowkit-r5-text-answer-'));
  const file = path.join(dir, 'author.sqlite');
  const schema = { type: 'object', properties: { period: { type: 'integer', minimum: 1 } }, required: ['period'] };
  const requests = [], results = [];
  let host;
  const setup = () => fixture(file, { execution: {
    request({ material: { request } }) {
      requests.push(request);
      const wire = { ...candidate, normalizedInput: request.input, nodes: [], relatedKeys: [], changes: [] };
      if (!request.baseline) {
        wire.historyCoverage = 'partial';
        wire.issues = [missingFact('period'), proposedDecision('view', 'View', 'Which view is required?', source, ['summary', 'detail'])];
      } else {
        wire.kind = 'amendment';
        wire.usedHistory = true;
        const answer = request.clarification?.responses.find(item => item.kind === 'value');
        if (answer) {
          const { ref, revision } = answer;
          wire.answers = [{ answerRef: { kind: 'answer', scopeRef: request.clarification.scopeRef, ref, revision },
            field: { container: 'facts', ownerKey: null, field: 'period' } }];
        } else {
          const history = request.context?.settledRootFacts;
          if (history) wire.observations = [observedFact('period', history.facts.period,
            { root: 'context', pointer: '/settledRootFacts/facts/period' })];
        }
      }
      return { outcome: 'complete', text: JSON.stringify(wire) };
    },
    async createSession(ports) {
      return { intentRuntime: { async parse(request, options) {
        const sdk = new Intent({ schema, executor: { id: 'text-structured-answers', generate: ({ input: material, signal }) =>
          ports.request({ stage: 'intent', material }, { signal }) } });
        try {
          const result = await sdk.parse({ ...request, fields: 'all' }, options);
          results.push(result);
          return result;
        } finally { await sdk.dispose(); }
      } }, runtime: { validateResult: () => [], runAgentTask: () => assert.fail('A provisional baseline must not reach Proposal') } };
    }
  } });
  const advance = (draft, turnId, material) => host.advanceTurn({ draftId: draft.id,
    expectedStateVersion: draft.stateVersion, turnId, ...material }, context);
  try {
    const f = await setup(); host = f.host;
    const draft = await f.start({ goal: 'Record the period and preferred view.' });
    const ask = await advance(draft, 'ask', { input: draft.goal });
    assert.equal(ask.status, 'needs-clarification', JSON.stringify(ask.diagnostics));
    assert.equal(results[0].effective.coverage, 'partial');
    const bindings = ask.questions.map(item => item.clarification.binding);
    const root = bindings.find(item => item.target.kind === 'field');
    const choice = bindings.find(item => item.answerForm.kind === 'choice');
    const location = { container: 'facts', intentId: null, field: 'period', path: '/period' };
    assert.deepEqual(root.target.location, location);
    const input = 'Record the answers for the summary.';
    const scopeRef = ask.id;
    const settled = await advance(ask, 'mixed', { input, clarification: { scopeRef, responses: [
      { ref: root.ref, revision: root.revision, kind: 'value', value: 13 },
      { ref: choice.ref, revision: choice.revision, kind: 'choice', optionId: 'detail' }
    ] } });
    assert.equal(requests[1].input, input);
    assert.equal(requests[1].context.settledRootFacts, undefined);
    assert.equal(requests[1].baseline.coverage, 'partial');
    assert.equal(settled.status, 'needs-revision');
    assert.deepEqual(settled.questions, []);
    const [factReceipt, choiceReceipt] = results[1].turn.clarificationResults;
    const identity = ({ ref, revision }) => ({ kind: 'answer', scopeRef, ref, revision });
    assert.deepEqual(factReceipt, { answerRef: identity(root), status: 'resolved',
      fieldEffect: { fieldResultPointer: '/fieldResults/0', valuePointer: '/turn/facts/period' } });
    assert.deepEqual(choiceReceipt, { answerRef: identity(choice), status: 'resolved', selectedOptionId: 'detail' });
    assert.deepEqual(results[1].turn.facts, { period: 13 });
    assert.deepEqual(results[1].fieldResults[0], { ...location, status: 'present', trigger: 'selection' });
    assert.deepEqual(settled.clarificationResults, [factReceipt, choiceReceipt]);
    await host.close(); host = undefined;
    host = (await setup()).host;
    const reopened = await host.readDraft({ draftId: draft.id }, context);
    assert.deepEqual(reopened.clarificationResults, [factReceipt, choiceReceipt]);
    await advance(reopened, 'followup', { input: 'Use the recorded answers.' });
    assert.equal(requests.length, 3);
    const material = requests[2];
    assert.equal(material.input, 'Use the recorded answers.');
    assert.equal(material.baseline.coverage, 'partial');
    assert.deepEqual(material.context.settledRootFacts, { facts: { period: 13 }, provenance: [
      { field: 'period', answerRef: factReceipt.answerRef, fieldEffect: factReceipt.fieldEffect }
    ] });
    assert.deepEqual(material.context.settledChoices, [{ target: choice.target,
      option: choice.answerForm.options.find(item => item.id === 'detail'), receipt: choiceReceipt }]);
    assert.equal(material.clarification, undefined);
  } finally { await host?.close({ mode: 'cancel' }); await rm(dir, { recursive: true, force: true }); }
});


for (const scenario of ['compact mixed', 'compact withdrawal', 'partial']) {
  test('R5-R1 C03 settles root facts and clarification evidence atomically: ' + scenario, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'flowkit-intent-settlement-'));
    const file = path.join(dir, 'author.sqlite');
    const withdraw = scenario === 'compact withdrawal';
    const partial = scenario === 'partial';
    const capacity = partial ? {} : { maxDraftBytes: 8500 };
    const fields = withdraw ? ['priorPeriod'] : ['priorPeriod', 'period'];
    const schema = { type: 'object', required: fields,
      properties: Object.fromEntries(fields.map(field => [field, { type: 'integer', minimum: 1 }])) };
    const requests = [], results = [];
    let host, phase = 'ask';
    const history = { root: 'context', pointer: '/settledRootFacts/facts/priorPeriod' };
    const setup = () => fixture(file, { capacity, execution: {
      request({ material: { request } }) {
        requests.push(request);
        const wire = { ...candidate, normalizedInput: request.input, nodes: [], relatedKeys: [], changes: [] };
        if (phase === 'ask') {
          wire.historyCoverage = 'partial';
          wire.issues = fields.map(field => ({ ...missingFact(field), message: field + ' is missing.' }));
          if (!withdraw) wire.issues.push(proposedDecision('view', 'View', 'Which view?', source, ['summary', 'detail']));
        } else {
          wire.kind = 'amendment';
          wire.usedHistory = true;
          if (request.context?.settledRootFacts?.facts.priorPeriod !== undefined) {
            wire.observations = [observedFact('priorPeriod', 6, withdraw && phase === 'settle' ? source : history,
              withdraw && phase === 'settle')];
          }
          const reply = request.clarification?.responses.find(response => response.kind === 'value');
          if (reply) {
            wire.answers = [{ answerRef: { kind: 'answer', scopeRef: request.clarification.scopeRef,
              ref: reply.ref, revision: reply.revision }, field: { container: 'facts', ownerKey: null, field: 'period' } }];
          }
          if (phase === 'settle' && !partial) wire.issues = Array.from({ length: 8 }, (_, i) => ({
            key: 'material-' + i, ownerKey: null, fieldTarget: null, category: 'context', code: 'CONTEXT_INCOMPLETE',
            message: 'Missing source material ' + i + '. ' + 'The requested work requires this missing source. '.repeat(10),
            sources: [source], candidates: [], questions: []
          }));
        }
        return { outcome: 'complete', text: JSON.stringify(wire) };
      },
      async createSession(ports) {
        return { intentRuntime: { async parse(request, options) {
          const sdk = new Intent({ schema, executor: { id: 'settlement-capacity', generate: ({ input: material, signal }) =>
            ports.request({ stage: 'intent', material }, { signal }) } });
          try {
            const result = await sdk.parse({ ...request, fields: 'all' }, options);
            results.push(result);
            return result;
          } finally { await sdk.dispose(); }
        } }, runtime: { validateResult: () => [], runAgentTask: () => assert.fail('A provisional baseline must not reach Proposal') } };
      }
    } });
    const advance = (draft, turnId, material) => host.advanceTurn({ draftId: draft.id,
      expectedStateVersion: draft.stateVersion, turnId, ...material }, context);
    const read = (draftId, turnId) => host.createMcpOptions().store.authorTransaction(state => ({
      draft: state.readDraft(draftId), turn: state.readTurn(draftId, turnId)
    }));
    const reply = ({ ref, revision }, answer) => ({ ref, revision, ...answer });
    try {
      const f = await setup(); host = f.host;
      const initial = await f.start({ goal: 'Track periods.' });
      const ask = await advance(initial, 'ask', { input: initial.goal });
      assert.equal(ask.status, 'needs-clarification');
      const bindings = ask.questions.map(question => question.clarification.binding);
      const prior = bindings.find(binding => binding.target.location?.field === 'priorPeriod');
      const period = bindings.find(binding => binding.target.location?.field === 'period');
      const choice = bindings.find(binding => binding.answerForm.kind === 'choice');
      const scopeRef = initial.id;
      const seeded = await advance(ask, 'seed', { clarification: { scopeRef, responses: [reply(prior, { kind: 'value', value: 6 })] } });
      assert.equal(requests.length, 1);
      const before = read(scopeRef, 'seed');
      assert.deepEqual(before.draft.rootFactAnswers.map(({ field, value }) => [field, value]), [['priorPeriod', 6]]);
      phase = 'settle';
      await advance(seeded, 'stop', withdraw ? { input: 'Withdraw the prior period.' } : {
        input: partial ? 'Set the period. I am unsure which view to use.' : 'Use the supplied period and view.',
        clarification: { scopeRef, responses: [reply(period, { kind: 'value', value: 13 }),
          reply(choice, partial ? { kind: 'input' } : { kind: 'choice', optionId: 'detail' })] }
      });
      const { draft: after, turn } = read(scopeRef, 'stop');
      const sdk = results.at(-1);
      assert.equal(sdk.effective.coverage, 'partial');
      assert.deepEqual(sdk.turn.clarificationResults.map(({ status }) => status),
        withdraw ? [] : ['resolved', partial ? 'unresolved' : 'resolved']);
      if (withdraw) {
        assert.equal(sdk.fieldResults.find(({ field }) => field === 'priorPeriod').status, 'removed');
        assert.deepEqual(after.rootFactAnswers, []);
      } else {
        assert.equal(sdk.turn.facts.period, 13);
      }
      if (partial) {
        assert.ok(turn.result);
        assert.deepEqual(after.questions.map(question => question.clarification.binding.ref), [choice.ref]);
        assert.deepEqual(after.clarificationResults, sdk.turn.clarificationResults);
      } else {
        assert.equal(sdk.issues.filter(issue => issue.category === 'context').length, 8);
        assert.equal(after.diagnostics[0].code, 'FKA_INTENT_CONTEXT_UNVERIFIED');
        assert.equal(after.intentObservation, undefined, 'Full observation must fall back to a compact commit');
        assert.equal(turn.result, undefined);
        assert.equal(turn.intentSettlement, undefined);
        assert.deepEqual(after.questions, before.draft.questions);
        assert.deepEqual(after.clarificationResults, before.draft.clarificationResults);
        if (!withdraw) assert.deepEqual(after.rootFactAnswers, before.draft.rootFactAnswers);
      }
      await host.close(); host = undefined;
      host = (await setup()).host;
      const reopened = await host.readDraft({ draftId: scopeRef }, context);
      phase = 'followup';
      await advance(reopened, 'followup', { input: 'Use the accepted reporting details.' });
      assert.equal(requests.length, 3);
      const observed = requests[2].context;
      assert.equal(observed.settledChoices, undefined);
      const priorEvidence = requests[1].context.settledRootFacts;
      const expected = withdraw ? undefined : partial ? {
        facts: { priorPeriod: 6, period: 13 },
        provenance: [...priorEvidence.provenance, { field: 'period',
          answerRef: sdk.turn.clarificationResults[0].answerRef, fieldEffect: sdk.turn.clarificationResults[0].fieldEffect }]
      } : priorEvidence;
      assert.deepEqual(observed.settledRootFacts, expected);
      assert.deepEqual(read(scopeRef, 'seed').turn, before.turn);
    } finally { await host?.close({ mode: 'cancel' }); await rm(dir, { recursive: true, force: true }); }
  });
}

test('R5 C03 leaves a root reply unresolved when a same-named owned field settles', async () => {
  const schema = { type: 'object', properties: { period: { type: 'integer', minimum: 1 } }, required: ['period'] };
  const sdk = new Intent({ schema, executor: { id: 'owned-field-scope', generate({ input: { request } }) {
    const fact = missingFact('period');
    const wire = { ...candidate, normalizedInput: request.input, issues: [{
      ...fact, ownerKey: 'inspect', fieldTarget: { ...fact.fieldTarget, container: 'inputs' }
    }] };
    if (request.input === 'Record a root fact.') Object.assign(wire, { nodes: [], relatedKeys: [], changes: [], issues: [fact] });
    return { outcome: 'complete', text: JSON.stringify(wire) };
  } } });
  try {
    const scopeRef = 'scope';
    const root = await sdk.parse({ input: 'Record a root fact.', fields: 'all' });
    const owned = await sdk.parse({ input: text, fields: 'all' });
    const bindingFor = (value, container) => intentQuestion(value.issues.find(issue =>
      issue.clarification?.target.location.container === container), scopeRef, []).question.clarification.binding;
    const bindings = [bindingFor(root, 'facts'), bindingFor(owned, 'inputs')];
    const [rootBinding, ownedBinding] = bindings;
    assert.equal(rootBinding.target.location.intentId, null);
    assert.equal(ownedBinding.target.location.intentId, owned.effective.intents[0].id);
    const responses = bindings.map(({ ref, revision }, i) => ({ ref, revision, kind: 'value', value: i ? 41 : 13 }));
    const result = await sdk.parse({ baseline: owned.effective, fields: 'all', clarification: { scopeRef, bindings, responses } });
    const makeRef = ({ ref, revision }) => ({ kind: 'answer', scopeRef, ref, revision });
    assert.deepEqual(result.turn.facts, {});
    assert.equal(result.effective.intents[0].inputs.period, 41);
    assert.deepEqual(result.turn.clarificationResults, [
      { answerRef: makeRef(rootBinding), status: 'unresolved' },
      { answerRef: makeRef(ownedBinding), status: 'resolved',
        fieldEffect: { fieldResultPointer: '/fieldResults/0', valuePointer: '/effective/intents/0/inputs/period' } }
    ]);
    assert.equal(result.fieldResults[0].intentId, ownedBinding.target.location.intentId);
    assert.equal(rootFactAnswerWrites({ ...result.turn, fieldResults: result.fieldResults }, { scopeRef, bindings, responses }).size, 0);
  } finally { await sdk.dispose(); }
});

test('B4-R2 retires rejected facts only with the exact Host history and field report', () => {
  const answers = [{ field: 'period/~', value: null }, { field: 'another', value: 13 }];
  const path = '/period~1~0';
  const historyPath = '/suppliedContext/settledRootFacts/facts';
  const prior = { root: 'context', pointer: historyPath + path };
  const report = { container: 'facts', intentId: null, field: 'period/~', path, trigger: 'selection',
    status: 'invalid', sourceRefs: [prior] };
  const issue = { ...report, category: 'data', code: 'FIELD_VALUE_INVALID' };
  const history = { facts: { 'period/~': null, another: 13 } };
  const reconcile = (fieldReport, issues = [issue], facts = {}, sent = history) =>
    reconcileRootFactAnswers(answers, { fieldResults: [fieldReport], facts, issues }, sent, historyPath);
  assert.deepEqual(reconcile(report), { retained: [answers[1]], conflict: false });
  for (const reportWithoutProof of [
    { ...report, sourceRefs: [{ ...prior, pointer: '/suppliedContext' + prior.pointer }] },
    { ...report, sourceRefs: [prior, source] }, { ...report, sourceRefs: [] }
  ]) assert.deepEqual(reconcile(reportWithoutProof), { retained: answers, conflict: true });
  assert.deepEqual(reconcile(report, [{ ...issue, sourceRefs: [source] }]), { retained: answers, conflict: true });
  assert.deepEqual(reconcile(report, [issue], {}, { facts: { 'period/~': 13 } }), { retained: answers, conflict: true });
  assert.deepEqual(reconcile(report, [issue], { 'period/~': null }), { retained: answers, conflict: true });
  assert.deepEqual(reconcile({ ...report, container: 'inputs', intentId: 'other' }), { retained: answers, conflict: false });
  assert.deepEqual(reconcile({ ...report, status: 'unknown' }), { retained: answers, conflict: false });
  assert.deepEqual(reconcile({ ...report, sourceRefs: [source] }), { retained: answers, conflict: false });
});

test('B4 C20: Native structured fields persist the actual value and exact receipt without planning', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'flowkit-b4-intent-field-'));
  const file = path.join(root, 'author.sqlite');
  const goal = 'Record the approved retention schedule.';
  const location = { container: 'facts', field: 'retentionMonths', path: '/retentionMonths' };
  const wire = { ...candidate, normalizedInput: goal, nodes: [], relatedKeys: [], changes: [], issues: [{
    key: 'duration', ownerKey: null, fieldTarget: location, category: 'data', code: 'FIELD_REQUIRED_MISSING',
    message: 'The retention period is required.', sources: [source],
    candidates: [{ key: 'thirteen', description: 'Thirteen months', intentKey: null, sources: [source] }],
    questions: [{ key: 'duration', question: 'How many months?', optionKeys: ['thirteen'] }],
    clarification: { questionKey: 'duration', target: { kind: 'field' } }
  }] };
  const requests = [];
  let revalidate = false;
  const schema = { type: 'object', properties: { retentionMonths: { type: 'integer', minimum: 1 } },
    required: ['retentionMonths'] };
  const currentSchema = { ...schema, properties: { retentionMonths: { type: 'integer', minimum: 20 } } };
  const previousValue = { root: 'context', pointer: '/settledRootFacts/facts/retentionMonths' };
  let host;
  function turnPayload(id, turnId) {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return db.prepare('SELECT payload FROM fk_author_turns WHERE draft_id=? AND turn_id=?').get(id, turnId).payload; }
    finally { db.close(); }
  }
  try {
    const testHost = await fixture(file, { execution: {
      request: ({ request }) => {
        requests.push(request);
        return { outcome: 'complete', text: JSON.stringify({ ...wire, normalizedInput: request.input,
          ...(revalidate ? { usedHistory: true, issues: [], observations: [observedFact('retentionMonths', 13, previousValue)] } : {}) }) };
      },
      async createSession(ports) {
        return { intentRuntime: { async parse(request, options) {
          const sdk = new Intent({ schema: revalidate ? currentSchema : schema,
            executor: { id: 'fixture', generate: () => ports.request({ stage: 'intent', request }) } });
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
    assert.deepEqual(binding.answerForm, { kind: 'open' });
    assert.deepEqual(ask.questions[0].options, []);
    assert.match(ask.questions[0].question, /Thirteen months/);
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
    assert.equal(requests.length, 1);
    const receiptBefore = turnPayload(draft.id, 'valid');
    revalidate = true;
    const rejected = await advance(read, 'review-rule', { input: 'Check the recorded period against the current policy.' });
    assert.deepEqual(requests[1].context.settledRootFacts.facts, { retentionMonths: 13 });
    assert.equal(rejected.status, 'needs-revision');
    assert.equal(rejected.intentObservation.issues[0].code, 'FIELD_VALUE_INVALID');
    assert.deepEqual(rejected.intentObservation.issues[0].sourceRefs, [previousValue]);
    const attempt = JSON.parse(turnPayload(draft.id, 'review-rule'));
    const settledWithoutEffect = await host.settleTurn({ draftId: draft.id, turnId: 'review-rule',
      expectedStateVersion: rejected.stateVersion, evidenceRef: 'policy-review-no-effect', decision: 'confirm-no-effect' }, context);
    const recorded = JSON.parse(turnPayload(draft.id, 'review-rule'));
    assert.equal(settledWithoutEffect.retryRef, null);
    assert.equal(recorded.retryRef, null);
    assert.equal(recorded.attemptId, attempt.attemptId);
    assert.deepEqual(recorded.attemptHistory, attempt.attemptHistory);
    assert.deepEqual(recorded.budget, attempt.budget);
    assert.equal(recorded.settlement.decision, 'confirm-no-effect');
    assert.equal(recorded.settlement.observation.attemptId, attempt.attemptId);
    assert.equal(recorded.settlement.observation.noEffect, true);
    assert.equal(requests.length, 2);
    revalidate = false;
    const needsAnswer = await advance({ ...rejected, stateVersion: settledWithoutEffect.stateVersion }, 'read-again',
      { input: 'Use the valid retention period.' });
    assert.equal(requests[2].context.settledRootFacts, undefined);
    assert.equal(needsAnswer.status, 'needs-clarification');
    assert.equal(needsAnswer.questions[0].clarification.binding.target.location.field, 'retentionMonths');
    assert.equal(turnPayload(draft.id, 'valid'), receiptBefore);
  } finally {
    await host?.close({ mode: 'cancel' });
    await rm(root, { force: true, recursive: true });
  }
});

for (const requestCap of [false, true]) test(requestCap ?
  'B4-R2 keeps committed facts when Proposal cannot dispatch within the request budget' :
  'B4-R2 retries a staged withdrawal against admitted facts and commits only after recovery succeeds', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'flowkit-b4-root-fact-recovery-'));
  const file = path.join(root, 'author.sqlite');
  const field = 'retentionMonths';
  const askText = 'Record the retention period.';
  const input = 'Withdraw the recorded retention period.';
  const schema = { type: 'object', properties: { [field]: rootSchema.properties[field] }, required: [field] };
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const dispatch = [];
  let proposals = 0, host;
  function rows(id, updateDraft) {
    const db = new DatabaseSync(file);
    try {
      const draft = JSON.parse(db.prepare('SELECT payload FROM fk_author_drafts WHERE draft_id=?').get(id).payload);
      const turn = JSON.parse(db.prepare('SELECT payload FROM fk_author_turns WHERE draft_id=? AND turn_id=?').get(id, 'withdraw').payload);
      if (updateDraft) {
        updateDraft(draft);
        db.prepare('UPDATE fk_author_drafts SET payload=? WHERE draft_id=?').run(JSON.stringify(draft), id);
      }
      return { draft, turn };
    } finally { db.close(); }
  }
  try {
    const service = await fixture(file, { ...(requestCap ? { budgetPolicy: { maxRequests: 1 } } : {}), execution: {
      request({ stage, input: text, prepared }) {
        dispatch.push(stage);
        if (stage === 'intent') return { outcome: 'complete', text: JSON.stringify({
          ...candidate, normalizedInput: text, nodes: [], relatedKeys: [], changes: [],
          issues: text === askText ? [missingFact(field)] : [],
          observations: text === askText ? [] : [observedFact(field, null, source, true)]
        }) };
        const node = prepared.task.node.id;
        if (node === 'semantic-review') {
          service.calls.push({ prepared });
          return { status: 'succeeded', result: { passed: true, findings: [] }, events: [] };
        }
        assert.equal(node, 'proposal');
        return { status: 'succeeded', result: { rawText: JSON.stringify({ ...executableProposal, coverage: [] }) }, events: [] };
      },
      async createSession(ports) {
        return { intentRuntime: { async parse(request, options) {
          const sdk = new Intent({ schema, executor: { id: 'fixture', generate: () => ports.request({ stage: 'intent', input: request.input }) } });
          try { return await sdk.parse({ ...request, fields: 'all' }, options); }
          finally { await sdk.dispose(); }
        } }, runtime: { validateResult: () => [], async runAgentTask(prepared) {
          const result = await ports.request({ stage: prepared.task.node.id, prepared });
          if (prepared.task.node.id === 'proposal' && ++proposals === 1) { entered.resolve(); await release.promise; }
          return result;
        } } };
      }
    } });
    host = service.host;
    const draft = await service.start({ goal: askText });
    const advance = (d, turnId, material) => host.advanceTurn({ draftId: d.id, expectedStateVersion: d.stateVersion,
      turnId, ...material }, context);
    const asked = await advance(draft, 'ask', { input: askText });
    const { scopeRef, binding: { ref, revision } } = asked.questions[0].clarification;
    const answered = await advance(asked, 'value', { clarification: { scopeRef, responses: [{ ref, revision, kind: 'value', value: 13 }] } });
    assert.deepEqual(dispatch, ['intent']);
    const pending = advance(answered, 'withdraw', { input });
    if (requestCap) {
      const failed = await pending;
      const { draft: stored, turn } = rows(draft.id);
      assert.equal(failed.diagnostics[0].code, 'FKA_BUDGET_EXHAUSTED');
      assert.deepEqual(stored.rootFactAnswers, turn.rootFactAnswers);
      assert.equal(stored.rootFactAnswers[0].value, 13);
      assert.deepEqual(turn.validatedStage.value.retainedRootFactAnswers, []);
      assert.equal(turn.budget.used.requests, 1);
      assert.deepEqual(dispatch, ['intent', 'intent']);
      assert.equal(failed.candidate, answered.candidate);
      return;
    }
    await Promise.race([entered.promise, pending.then(result => assert.fail(JSON.stringify(result.diagnostics)))]);
    const running = await host.readDraft({ draftId: draft.id }, context);
    const admitted = rows(draft.id);
    assert.equal(admitted.turn.validatedStage.stage, 'intent');
    assert.deepEqual(admitted.turn.validatedStage.value.retainedRootFactAnswers, []);
    assert.equal(admitted.draft.rootFactAnswers[0].value, 13);
    await host.cancelTurn({ draftId: draft.id, turnId: 'withdraw', expectedStateVersion: running.stateVersion }, context);
    release.resolve();
    const cancelled = await pending;
    assert.equal(cancelled.status, 'cancelled');
    let stopped = cancelled;
    for (let i = 0; stopped.physicalOutstanding.length && i < 20; i++) {
      await delay(20);
      stopped = await host.readDraft({ draftId: draft.id }, context);
    }
    assert.deepEqual(stopped.physicalOutstanding, []);
    const settleAt = stateVersion => host.settleTurn({ draftId: draft.id, turnId: 'withdraw', expectedStateVersion: stateVersion,
      evidenceRef: 'fixture-no-effect', decision: 'confirm-no-effect' }, context);
    const settled = await settleAt(stopped.stateVersion);
    assert.ok(settled.retryRef);
    const retry = { input, kind: 'retry', retryRef: settled.retryRef };
    const state = { ...stopped, stateVersion: settled.stateVersion };
    rows(draft.id, stored => { stored.rootFactAnswers[0].value = 14; });
    await assert.rejects(advance(state, 'withdraw', retry), /Root fact history changed/);
    assert.equal(rows(draft.id).turn.retryRef, settled.retryRef);
    const revoked = await settleAt(settled.stateVersion);
    assert.equal(revoked.retryRef, null);
    assert.equal(rows(draft.id).turn.retryRef, null);
    assert.deepEqual(dispatch, ['intent', 'intent', 'proposal']);
    rows(draft.id, stored => { stored.rootFactAnswers = admitted.draft.rootFactAnswers; });
    const restored = await settleAt(revoked.stateVersion);
    assert.ok(restored.retryRef);
    assert.notEqual(restored.retryRef, settled.retryRef);
    const latest = { ...state, stateVersion: restored.stateVersion };
    await assert.rejects(advance(latest, 'withdraw', retry), /unconsumed, current no-effect settlement/);
    const completed = await advance(latest, 'withdraw', { ...retry, retryRef: restored.retryRef });
    assert.equal(completed.status, 'candidate-ready', JSON.stringify(completed.diagnostics));
    assert.deepEqual(rows(draft.id).draft.rootFactAnswers, []);
    assert.equal(rows(draft.id).turn.budget.used.requests, dispatch.length - 1);
    assert.equal(dispatch.filter(stage => stage === 'intent').length, 2);
    assert.equal(proposals, 2);
  } finally {
    release.resolve();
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
  const intentRequests = [];
  const revisedIntents = [];
  const intent = localModel({ provider: 'openai', model: 'controlled', apiKey: 'fixture', async fetcher(_url, { body }) {
    const { request } = JSON.parse(JSON.parse(body).input[1].content);
    intentRequests.push(request);
    stages.push('intent');
    const wire = structuredClone(candidate);
    if (request.baseline) {
      wire.kind = 'amendment';
      wire.usedHistory = true;
      wire.nodes[0].priorRef = { root: 'baseline', pointer: '/intents/0' };
      wire.changes[0].operation = 'modify';
    }
    if (phase === 'choice-followup' || phase === 'choice-current-text') {
      wire.nodes[0].goal = request.input;
      wire.normalizedInput = request.input;
    }
    if (phase === 'ask' || phase === 'open') wire.issues = [{ key: 'mode', ownerKey: null, fieldTarget: null, code: 'VIEW_SCOPE',
      category: phase === 'open' ? 'missing' : 'conflict', message: 'Choose the inventory view.', sources: [source],
      candidates: phase === 'open' ? [] : ['summary','detail'].map(key => ({ key, description: key, intentKey: null, sources: [source] })),
      questions: [{ key: 'view', question: 'Which view should the workflow deliver?',
        optionKeys: phase === 'open' ? [] : ['summary','detail'] }],
      clarification: { questionKey: 'view', target: { kind: 'proposedValue', owner: { kind: 'root' }, label: 'Inventory view' } } }];
    if (phase === 'choice-followup') wire.issues = [recipientIssue({ root: 'context', pointer: '/settledChoices/0/option/description' })];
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
      if (transport !== 'intent-mcp' || input.input !== undefined) {
        const result = await binding.parse(input, options);
        if (phase === 'choice-current-text') revisedIntents.push(result);
        return result;
      }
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
    const readLocalTurn = () => persisted(db => db.prepare("SELECT payload FROM fk_author_turns WHERE draft_id=? AND turn_id='local'").get(draft.id).payload);
    const originalLocalTurn = readLocalTurn();
    const settledTurn = JSON.parse(originalLocalTurn);
    assert.equal(settledTurn.budget.used.requests, 0);
    assert.equal(settledTurn.validatedStage, undefined);
    assert.equal(Object.hasOwn(settledTurn.request, 'input'), false);
    assert.equal(settledTurn.result.clarificationResults[0].selectedOptionId, 'detail');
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
    phase = 'choice-followup';
    const choiceFollowup = 'Continue using the chosen view.';
    const next = await prepare(current, 'choice-followup', choiceFollowup, { candidateHash });
    assert.equal(next.error, undefined, JSON.stringify(next.body));
    assert.equal(next.body.status, 'needs-clarification', JSON.stringify(next.body.diagnostics));
    assert.equal(next.body.questions.length, 1);
    const choiceMaterial = intentRequests.at(-1);
    assert.equal(choiceMaterial.input, choiceFollowup);
    assert.deepEqual(choiceMaterial.context?.settledChoices?.[0], { target: binding.target,
      option: binding.answerForm.options.find(option => option.id === 'detail'), receipt: final.clarificationResults[0] });
    assert.equal(choiceMaterial.context.settledChoices.length, 1);
    assert(!choiceMaterial.clarification?.bindings.some(item => item.ref === binding.ref));
    assert.deepEqual(stages.slice(calls), ['intent']);
    assert.equal((await prepare(current, 'choice-followup', choiceFollowup, { candidateHash })).error, undefined);
    let latest = next.body;
    phase = 'choice-current-text';
    for (const [turnId, input] of [['replace-choice', 'Use a summary view instead.'], ['withdraw-choice', 'Drop the view preference.']]) {
      const revision = await prepare(latest, turnId, input, { candidateHash });
      assert.equal(revision.error, undefined, JSON.stringify(revision.body));
      assert.equal(revisedIntents.at(-1).effective.intents[0].goal, input);
      assert.equal(revisedIntents.at(-1).turn.changes[0].operation, 'modify');
      assert.deepEqual(intentRequests.at(-1).context.settledChoices, choiceMaterial.context.settledChoices);
      latest = revision.body;
    }
    const afterChoice = stages.length;
    assert.deepEqual(stages.slice(calls), ['intent', 'intent', 'intent']);
    assert.equal(readLocalTurn(), originalLocalTurn);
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
      assert.equal((await prepare(current, 'choice-followup', choiceFollowup, { candidateHash })).error, true);
      assert.equal(stages.length, afterChoice);

      phase = 'open';
      const openDraft = (await tool('flowkit_start_workflow', { operation: 'create', requestId: 'inventory-text', goal: text })).body;
      const open = (await prepare(openDraft, 'open', text, { target: { name: 'inventory-text' } })).body;
      assert.equal(intentRequests.at(-1).context?.settledChoices, undefined);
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
      assert.deepEqual(stages.slice(afterChoice), ['intent', 'intent', 'proposal', 'semantic-review']);
    }

    phase = 'facts-ask';
    const policyGoal = 'Record the retention and reminder policy.';
    const policy = (await tool('flowkit_start_workflow', { operation: 'create', requestId: 'policy-facts',
      goal: policyGoal })).body;
    const first = (await prepare(policy, 'facts-ask', policyGoal)).body;
    assert.equal(factRequests.at(-1).context?.settledChoices, undefined);
    assert.equal(first.status, 'needs-clarification', JSON.stringify(first));
    const byField = Object.fromEntries(first.questions.map(({ clarification }) => [clarification.binding.target.location.field, clarification]));
    assert.deepEqual(Object.keys(byField).sort(), [...rootFields].sort());
    phase = 'facts-repeat';
    const again = (await prepare(first, 'facts-repeat', 'Also include a compact summary.')).body;
    assert.deepEqual(again.questions, first.questions);
    phase = 'facts-conflict';
    const conflict = (await prepare(again, 'facts-conflict', 'Consider an alternate duration menu.')).body;
    assert.equal(conflict.status, 'needs-clarification', JSON.stringify(conflict));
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
