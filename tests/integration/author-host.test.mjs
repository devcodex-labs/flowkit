import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fixture, context, executableProposal, textIntent } from './author-host-fixture.mjs';
import { authorDocumentWork, splitAuthorMaterials } from '../../src/author/document-work.mjs';
import { budgetPolicy, createTurnPorts, newTurnBudget } from '../../src/author/host-budget.mjs';
import { createApiAgentAdapter } from '../../src/host/api-agent.mjs';
import { localModel } from '../../scripts/local-mcp-model.mjs';
import { artifactDigest } from '../../src/shared/artifact-identity.mjs';
import { executionContracts, pinExecutionContracts } from '../../src/author/execution-contracts.mjs';
import { materializePlan } from '../../src/author/workflow-plan.mjs';
import { publicDelivery, newExportKey, readPortableExport, exportTrust } from '../../scripts/local-mcp-artifacts.mjs';
import { readWorkflowPageData } from '../../scripts/workflow-viewer.mjs';

async function setup(t, overrides) {
  const directory = await mkdtemp(path.join(tmpdir(), 'flowkit-author-host-'));
  const result = await fixture(path.join(directory, 'author.sqlite'), overrides);
  t.after(async () => { await result.host.close({ mode: 'cancel' }); await rm(directory, { recursive: true, force: true }); });
  return { ...result, directory };
}
async function candidate(f) {
  const draft = await f.start();
  return f.host.advanceTurn({ draftId: draft.id, expectedStateVersion: draft.stateVersion, turnId: 'turn', input: 'Inspect' }, context);
}

test('Author graph preselection, Plan and binding share authorized match facts', async t => {
  const id = 'demo::inspect';
  const match = { facts: { runtime: 'node' } };
  const seen = [];
  let reads = 0;
  const item = { capability: { id }, applicability: { status: 'applicable' } };
  const meta = { completeness: 'complete' };
  const f = await setup(t, { useNodeOptionsForNewDrafts: true, initialCapabilityIds: [id],
    proposal: { ...executableProposal, capabilityRequirements: [id] },
    resolveCapabilityGraphContext({ requestContext }) {
      assert.deepEqual(requestContext, context);
      reads++;
      return match;
    },
    capabilityGraph: {
      async getCapabilities(query) {
        assert.deepEqual(query, { ids: [id], context: match });
        seen.push('catalog');
        return { items: [item], meta };
      },
      async resolve(query) {
        assert.deepEqual(query, { ids: [id], context: match, relations: ['requires'] });
        seen.push('resolve');
        return { nodes: [item], unresolved: [], meta };
      }
    }
  });
  const request = f.options.execution.request;
  f.options.execution.request = input => {
    if (input.stage === 'intent') assert.equal(Object.hasOwn(input.request, 'context'), false);
    return request(input);
  };
  const result = await candidate(f);
  assert.equal(result.status, 'candidate-ready', JSON.stringify(result.diagnostics));
  assert.deepEqual(seen, ['catalog', 'resolve', 'resolve']);
  assert.equal(reads, 1);
});

test('Author repairs coverage and compiles logical callbacks without a target execution catalog', async t => {
  const goal = 'Read the ticket, verify it is ready, draft a recommendation and save it to the ticket. An unready ticket or a reconciled save failure stops the workflow.';
  const output = { type: 'object', properties: { recommendation: { type: 'string' } }, required: ['recommendation'], additionalProperties: false };
  const plan = {
    entryNodeId: 'read-ticket', edges: [],
    nodes: [
      { id: 'read-ticket', kind: 'action', name: 'Read ticket', options: {
        action: 'lookup-ticket', effect: 'read-only', writes: ['ticket'], next: 'verify-ticket'
      } },
      { id: 'verify-ticket', kind: 'verification', name: 'Verify ticket', options: {
        verifier: 'ticket-ready', onSuccess: 'recommend', onFailure: 'stopped'
      } },
      { id: 'recommend', kind: 'agent', name: 'Draft recommendation', options: {
        description: 'Draft a recommendation based on the ticket.', inputs: ['ticket'], output, next: 'save-ticket'
      } },
      { id: 'save-ticket', kind: 'action', name: 'Save recommendation', options: {
        action: 'record-recommendation', effect: 'write', reads: ['recommendation'], next: 'done', onError: 'stopped'
      } },
      { id: 'done', kind: 'terminal', name: 'Done', options: { status: 'succeeded' } },
      { id: 'stopped', kind: 'terminal', name: 'Stopped', options: { status: 'failed' } }
    ],
    coverage: [{ intentId: 'goal', status: 'covered', coveredBy: ['read-ticket', 'verify-ticket', 'recommend', 'save-ticket', 'stopped'] }]
  };
  const f = await setup(t, { useNodeOptionsForNewDrafts: true });
  const request = f.options.execution.request;
  f.options.execution.request = async input => {
    if (input.stage === 'intent') {
      assert.equal(input.request.input, goal);
      assert.equal(input.request.context, undefined);
      const intent = await request(input);
      intent.effective.intents[0].goal = goal;
      return intent;
    }
    const task = input.prepared.task;
    if (task.node.id === 'semantic-review') return request(input);
    f.calls.push(input);
    assert.equal(Object.hasOwn(task.input.catalogSnapshot, 'hostExecutionContracts'), false);
    const proposal = task.node.id === 'proposal' ? {
      entryNodeId: 'stopped', nodes: [plan.nodes.at(-1)], edges: [], coverage: []
    } : plan;
    return { status: 'succeeded', result: { rawText: JSON.stringify(proposal) }, events: [] };
  };
  const draft = await f.start({ goal, choices: { executionMode: 'interactive-p2' } });
  const ready = await f.host.advanceTurn({ draftId: draft.id, expectedStateVersion: draft.stateVersion, turnId: 'design', input: goal }, context);
  assert.equal(ready.status, 'candidate-ready', JSON.stringify(ready.diagnostics));
  const tasks = f.calls.flatMap(call => call.prepared?.task ? [call.prepared.task] : []);
  assert.deepEqual(tasks.map(task => task.node.id), ['proposal', 'plan-repair', 'semantic-review']);
  const [proposal, repair, review] = tasks;
  assert.match(proposal.task.description, /Absence of a target execution Host, registration, implementation digest or credential is not a business blocker/);
  assert.match(proposal.input.catalogSnapshot.generalDocumentation.text, /没有目标业务执行 Host 时，仍可依据明确需求设计/);
  assert.match(repair.task.description, /Fix missing mappings for decided behavior using logical callbacks even without target execution bindings/);
  assert.deepEqual(repair.input.planDiagnostics.map(item => item.code), ['FKA_PLAN_COVERAGE_REQUIRED']);
  assert.match(review.task.description, /Logical callbacks do not prove implementation, authorization or execution/);
  const { candidate } = ready;
  assert.equal(candidate.manifest.implementedStage, 'P2');
  assert.equal(Object.hasOwn(candidate.manifest, 'nodeExecutionContracts'), false);
  assert.deepEqual(candidate.manifest.professionalSkills, []);
  assert.equal(ready.reviewReceipt.qualified, true);
  assert.equal(ready.reviewReceipt.candidateHash, candidate.hash);
  assert.equal(ready.approvalReceipt, null);
  assert.deepEqual(ready.plan.coverage, plan.coverage);
  assert.deepEqual(ready.plan.edges.map(({ from, to }) => [from, to]).sort(), [
    ['read-ticket', 'verify-ticket'], ['recommend', 'save-ticket'], ['save-ticket', 'done'],
    ['save-ticket', 'stopped'], ['verify-ticket', 'recommend'], ['verify-ticket', 'stopped']
  ]);
  const evidence = review.input.candidateDiff.compilerEvidence;
  assert.equal(Object.hasOwn(evidence, 'hostExecutionContracts'), false);
  assert.deepEqual(evidence.actionEffects.map(({ action, effectiveEffect, stateWrites }) => [action, effectiveEffect, stateWrites]), [
    ['lookup-ticket', 'read-only', ['ticket']], ['record-recommendation', 'write', []]
  ]);
  const nodes = candidate.manifest.workflowDefinition.nodes;
  assert.equal(nodes.find(node => node.id === 'verify-ticket').verifier, 'ticket-ready');
  assert.deepEqual(nodes.find(node => node.id === 'save-ticket').reads, ['recommendation']);
});

test('Author clarification preserves an undecided external effect and blocks an incomplete Plan', async t => {
  const goal = 'Prepare a ticket recommendation. Whether to write it to the external ticket is undecided.';
  const f = await setup(t, { useNodeOptionsForNewDrafts: true, proposal: {
    entryNodeId: 'waiting', edges: [], coverage: [],
    nodes: [{ id: 'waiting', kind: 'terminal', name: 'Waiting', options: { status: 'failed' } }],
    unresolvedIssues: [{ id: 'delivery-effect', kind: 'business-decision', blocking: true,
      description: 'Should the recommendation be returned for review or written to the external ticket?',
      recommended: 'preview', options: [
        { value: 'preview', label: 'Return a preview', reason: 'Avoid external writes' },
        { value: 'record', label: 'Write to the ticket', reason: 'The recommendation becomes part of the ticket' }
      ] }]
  } });
  const draft = await f.start({ goal, choices: { executionMode: 'interactive-p2' } });
  const waiting = await f.host.advanceTurn({ draftId: draft.id, expectedStateVersion: draft.stateVersion, turnId: 'effect', input: goal }, context);
  assert.equal(waiting.status, 'needs-clarification');
  assert.equal(waiting.candidate, null);
  assert.deepEqual(waiting.plan.coverage, []);
  assert.deepEqual(waiting.plan.unresolvedIssues.map(({ kind }) => kind), ['business-decision', 'coverage-gap']);
  assert.deepEqual(waiting.questions.map(({ id, recommended }) => [id, recommended]), [['delivery-effect', 'preview']]);
  assert.deepEqual(f.calls.flatMap(call => call.prepared?.task ? [call.prepared.task.node.id] : []), ['proposal']);
});

test('Author pins trusted callbacks, exports exact node notes and closes omitted nested output objects', async t => {
  const implementationDigest = artifactDigest('isolated inspect implementation');
  const hostExecutionContracts = [{ id:'inspect', version:'fixture-1', kind:'action', effect:'read-only',
    reads:[], writes:['report'], roles:['operator'], implementationDigest, rules:['Result contains the recorded outcome.'] }];
  const proposal = structuredClone(executableProposal);
  proposal.nodes[0].description = 'Inspect the recorded outcome and write a typed report.';
  proposal.nodes[0].requiredRole = { id:'operator', label:'Operator' };
  Object.assign(proposal.nodes[0].options, { writes:['report'] });
  proposal.nodes[1].description = 'The report is ready for the caller.';
  proposal.contract = { output:{ type:'object', properties:{ report:{ type:'array', items:{
    type:'object', properties:{ ready:{type:'boolean'} }, required:['ready']
  } } }, required:['report'] } };
  const f = await setup(t,{ useNodeOptionsForNewDrafts:true, hostExecutionContracts, proposal });
  await f.register();
  const draft = await f.start();
  const { candidate, status, diagnostics } = await f.host.advanceTurn({ draftId:draft.id, expectedStateVersion:draft.stateVersion,
    turnId:'compile-notes', input:'Inspect and return the typed report' }, context);
  assert.equal(status,'candidate-ready',JSON.stringify(diagnostics));
  const intentRequest = f.calls.find(call => call.stage === 'intent').request;
  assert.equal(intentRequest.input, 'Inspect and return the typed report');
  assert.deepEqual(intentRequest.context, { suppliedContext: null, hostExecutionContracts: executionContracts(hostExecutionContracts) });
  const proposalTask = f.calls.find(call => call.prepared?.task.node.id === 'proposal').prepared.task;
  assert.match(proposalTask.task.description, /When trusted hostExecutionContracts are supplied, use their exact applicable bindings/);
  assert.deepEqual(proposalTask.input.catalogSnapshot.hostExecutionContracts, executionContracts(hostExecutionContracts));
  assert.equal(candidate.manifest.workflowDefinition.contract.output.properties.report.items.additionalProperties,false);
  assert.equal(candidate.manifest.nodeExecutionContracts[0].id,'inspect');
  const review = f.calls.find(call=>call.prepared?.task.node.id==='semantic-review');
  assert.equal(review.prepared.task.input.candidateDiff.compilerEvidence.hostExecutionContracts.pins[0].digest,
    candidate.manifest.nodeExecutionContracts[0].digest);
  const key=newExportKey(), files=publicDelivery(candidate,key);
  const graph=readWorkflowPageData(files['workflow.html']);
  assert.deepEqual(graph.layout.nodes.map(node=>node.description),proposal.nodes.map(node=>node.description));
  assert.equal(readPortableExport(files,exportTrust([key.publicKey])).candidate.hash,candidate.hash);
  const { runApprovedCollectionWorkflow } = await import('../../dist/host.mjs');
  const store = { readVersion:()=>candidate };
  const target={ collectionId:'team',skillId:candidate.manifest.skillId,candidateHash:candidate.hash,
    skillDirectory:f.directory,executionRef:'check-exact-implementation' };
  await writeFile(path.join(f.directory,'workflow.js'),candidate.files['workflow.js']);
  let dispatched=0;
  const host={hostProfile:candidate.manifest.hostProfile,authorizeExecution:()=>true,resolveApplicableSafetyPolicies:()=>[],runtime:{
    isControlSignal:()=>false,
    runAction(id,label,ctx){assert.equal(id,'inspect');dispatched++;ctx.state.report=[{ready:true}];}
  }};
  await assert.rejects(runApprovedCollectionWorkflow(store,target,host,{}),/execution contracts differ/);
  await assert.rejects(runApprovedCollectionWorkflow(store,target,{...host,
    hostExecutionContracts:[{...hostExecutionContracts[0],implementationDigest:artifactDigest('drifted implementation')}]},{}),/execution contracts differ/);
  const ran=await runApprovedCollectionWorkflow(store,target,{...host,hostExecutionContracts},{});
  assert.equal(ran.status,'succeeded');
  assert.equal(dispatched,1);
});

test('compiled action dispatch must match trusted result cases, including branch order and unknown state', async () => {
  const action = (id, options) => ({ id, kind:'action', name:id, options:{ action:id, ...options } });
  const plan = { entryNodeId:'persist', nodes:[
    action('persist',{ writes:['outcome'], next:'choose' }),
    { id:'choose', kind:'condition', name:'Choose', options:{ branches:[
      { when:"outcome === 'closed'", next:'notify' }, { when:'true', next:'failed' }
    ] } },
    action('notify',{ next:'done', writes:[] }),
    { id:'done',kind:'terminal',name:'Done',options:{status:'succeeded'} },
    { id:'failed',kind:'terminal',name:'Failed',options:{status:'failed'} }
  ] };
  plan.contract={input:{type:'object',properties:{other:{type:'string'}},required:['other'],additionalProperties:false}};
  const draft={target:{name:'outcome-test',version:'1.0.0'},choices:{executionMode:'standard'}};
  const compilerOptions={filename:'outcome-test.workflow.js'};
  const contract = (id, writes) => ({ id, kind:'action', version:'1', implementationDigest:artifactDigest(id),
    effect:'write', reads:[], writes, rules:['Isolated test callback.'] });
  const persist={ ...contract('persist',['outcome']), resultRoutes:{ key:'outcome', cases:[
    { value:'closed', next:{ kind:'action',id:'notify' } },
    { value:'invalid', next:{ kind:'terminal',status:'failed' } }
  ] } };
  const catalog=executionContracts([persist,contract('notify',[])]);
  const { definition }=await materializePlan(draft,plan,compilerOptions);
  assert.ok(definition);
  assert.equal(pinExecutionContracts(definition,catalog)[0].digest,catalog[0].digest);
  const verifyWrongRoute = async branches => {
    const proposal=structuredClone(plan);
    proposal.nodes[1].options.branches=branches;
    const result=await materializePlan(draft,proposal,compilerOptions);
    assert.ok(result.definition,JSON.stringify(result.diagnostics));
    assert.throws(()=>pinExecutionContracts(result.definition,catalog),
      { code:'FKA_EXECUTION_CONTRACT',nodeId:'persist',message:/closed.*Action notify/ });
  };
  await verifyWrongRoute([{when:"outcome === 'complete'",next:'notify'},{when:'true',next:'failed'}]);
  await verifyWrongRoute([{when:"outcome !== 'invalid'",next:'failed'},
    {when:"outcome === 'closed'",next:'notify'},{when:'true',next:'failed'}]);
  await verifyWrongRoute([{when:"other === 'allow' && outcome === 'closed'",next:'notify'},{when:'true',next:'failed'}]);
  const duplicate=structuredClone(persist);
  duplicate.resultRoutes.cases.push(duplicate.resultRoutes.cases[0]);
  assert.throws(()=>executionContracts([duplicate]),{code:'FKA_EXECUTION_CONTRACT'});
});

test('ledger-backed Author contracts check normal settlements and the separate onError edge', async () => {
  const mode='interactive-p0-b';
  const identity={ version:'1', kind:'action', effect:'write', reads:[], rules:['Isolated write callback.'] };
  const notify={ ...identity, id:'notify', writes:[], implementationDigest:artifactDigest('notify') };
  const save={ ...identity, id:'save', writes:['outcome'], implementationDigest:artifactDigest('save'),
    resultRoutes:{ key:'outcome', cases:[
      { value:'saved', settlement:'applied', next:{ kind:'action',id:'notify' } },
      { value:'denied', settlement:'applied', next:{ kind:'terminal',status:'failed' } }
    ] }, noEffectFailureRoute:{ kind:'terminal',status:'failed' } };
  const catalog=executionContracts([save,notify]);
  const plan={ entryNodeId:'save', nodes:[
    { id:'save',kind:'action',name:'Save',options:{ action:'save', effect:'write', writes:['outcome'], next:'choose' } },
    { id:'choose',kind:'condition',name:'Choose',options:{ branches:[
      { when:"outcome === 'saved'",next:'notify' }, { when:'true',next:'failed' }
    ] } },
    { id:'notify',kind:'action',name:'Notify',options:{ action:'notify', effect:'write', next:'done' } },
    { id:'done',kind:'terminal',name:'Done',options:{ status:'succeeded' } },
    { id:'failed',kind:'terminal',name:'Failed',options:{ status:'failed' } }
  ] };
  const draft={ target:{ name:'receipt-routes',version:'1.0.0' }, choices:{ executionMode:mode } };
  async function compile(onError) {
    const proposal=structuredClone(plan);
    if (onError) proposal.nodes[0].options.onError=onError;
    const result=await materializePlan(draft,proposal,{ filename:'receipt-routes.workflow.js' });
    assert.ok(result.definition,JSON.stringify(result.diagnostics));
    return result.definition;
  }
  for (const onError of [undefined,'done']) {
    const definition=await compile(onError);
    assert.throws(()=>pinExecutionContracts(definition,catalog,[],mode),
      { code:'FKA_EXECUTION_CONTRACT',nodeId:'save',message:/onError.*failed Terminal/ });
  }
  const definition=await compile('failed');
  assert.equal(pinExecutionContracts(definition,catalog,[],mode)[0].digest,catalog[0].digest);
  for (const difference of [{ id:'another-save' }, { reads:['different-input'] }, { writes:['outcome','extra-result'] }, { effect:'read-only' }]) {
    const drifted=executionContracts([{...save,...difference},notify]);
    assert.throws(()=>pinExecutionContracts(definition,drifted,[],mode),
      { code:'FKA_EXECUTION_CONTRACT',message:/Node save does not match the trusted Host contract/ });
  }
  const impossible=structuredClone(save);
  impossible.resultRoutes.cases[1].settlement='no-effect';
  assert.throws(()=>pinExecutionContracts(definition,executionContracts([impossible,notify]),[],mode),
    { code:'FKA_EXECUTION_CONTRACT',nodeId:'save',message:/denied.*normal receipt.*no-effect/ });
  assert.throws(()=>pinExecutionContracts(definition,catalog,[],'interactive-p0-a'),
    { code:'FKA_EXECUTION_CONTRACT',nodeId:'save' });
});

test('long-document fallback retries malformed assumptions, completes omitted coverage and preserves gaps', async () => {
  const calls=[];
  const work=authorDocumentWork({context:{materials:[{id:'spec',title:'Contract',content:'Constraint text.\n'.repeat(1600)}]},
    request:{input:'Outline the workflow'},readStep:()=>null,saveStep(){},
    async runModel(kind,instruction,input) {
      calls.push(kind);
      if (kind==='outline') {
        assert.match(instruction, /Represent logical callback obligations and guards from decided business behavior/);
        return { value:{entryNodeId:'done',nodes:[{id:'done',kind:'terminal',name:'Done',purpose:'Finish'}],
          assumptions:input.previousError?[{id:'fixture',statement:'Use an isolated fixture',requiresConfirmation:false}]:['Use an isolated fixture'],
          coverage:[{intentId:'goal',status:'covered',coveredBy:['done']}]},execution:{} };
      }
      if (kind==='coverage') {
        assert.match(instruction, /Credit explicit workflow logic and logical callback obligations/);
        assert.deepEqual(input.requirements.map(item=>item.id),['known','missing']);
        return {value:{coverage:[{intentId:'known',status:'covered',coveredBy:['done']},
          {intentId:'missing',status:'gap',coveredBy:[]}]},execution:{}};
      }
      assert.equal(kind,'fragment');
      assert.match(instruction, /Without a trusted catalog, define logical callback IDs/);
      return {value:{nodes:[{id:'done',options:{status:'succeeded'}}]},execution:{}};
    }
  });
  const plan=await work.plan({authorizedRequest:{input:'Outline the workflow'},effectiveIntent:{
    goals:[{id:'goal',goal:'Finish'}],constraints:[{id:'known',statement:'Finish'},{id:'missing',statement:'Missing capability'}]
  }},'Build the plan');
  assert.deepEqual(calls,['outline','outline','coverage','fragment']);
  assert.equal(plan.assumptions[0].requiresConfirmation,false);
  assert.deepEqual(plan.coverage.map(({intentId,status})=>[intentId,status]),
    [['goal','covered'],['known','covered'],['missing','gap']]);
});

test('a guarded provider failure survives adapter handling without authorizing bypassed execution', async () => {
  const failure=Object.assign(new Error('Provider rejected the request'),{code:'PROVIDER_REQUEST_FAILED'});
  const turn={status:'running',executionToken:'owned',budget:newTurnBudget(budgetPolicy())};
  const ports=createTurnPorts({changeTurn(operation){return operation(turn);},signal:new AbortController().signal,
    requestContext:{principalId:'author',workspaceId:'local'},execution:{async request(){throw failure;}},
    track(){},beforeDispatch(){}});
  await assert.rejects(ports.observeModel(async()=>{
    await assert.rejects(ports.request({task:'draft'}),error=>error===failure);
    return {status:'failed'};
  }),error=>error===failure);
  await assert.rejects(ports.observeModel(async()=>({status:'succeeded'})),{code:'author-unobserved'});
});

test('preflight and outstanding adapter abort keep their phase and are never accepted as model success', async () => {
  const outer = new AbortController(), taskSignal = new AbortController();
  const turn = { status: 'running', executionToken: 'owned', budget: newTurnBudget(budgetPolicy()) };
  let received, finish, physical;
  const ports = createTurnPorts({ changeTurn(operation) { return operation(turn); }, signal: outer.signal,
    requestContext: { principalId: 'author', workspaceId: 'local' }, track(promise) { physical = promise; promise.catch(() => {}); },
    beforeDispatch() {}, execution: { request(_body, { signal }) {
      received = signal;
      return new Promise(resolve => {
        finish = resolve;
        taskSignal.abort();
      });
    } } });
  const adapter = createApiAgentAdapter({ scope: 'fixture', model: 'fixture', request: ports.request, supportsTools: false });
  const task = deadlineMs => ({ task: { execution: { requestId: 'fixture', deadlineMs } }, descriptionResources: [], skills: [] });
  await assert.rejects(ports.observeModel(() => adapter.runAgentTask(task(Date.now() - 1)), 'preflight'),
    { code: 'FKA_MODEL_REQUEST_NOT_COMPLETED', message: /preflight: before guarded request \(adapter: deadline-exceeded\)/ });
  assert.equal(turn.budget.used.requests, 0);
  await assert.rejects(ports.observeModel(() => adapter.runAgentTask(task(Date.now() + 10000), { signal: taskSignal.signal }), 'in-flight'),
    { code: 'FKA_MODEL_REQUEST_NOT_COMPLETED', message: /in-flight: request not completed \(adapter: cancelled\)/ });
  assert.equal(received.aborted, true);
  assert.equal(outer.signal.aborted, false);
  const [reservation] = Object.values(turn.budget.reservations);
  assert.equal(reservation.status, 'unknown');
  finish(Response.json({ id: 'late-response', status: 'completed', usage: { input_tokens: 2, output_tokens: 0 } }));
  await physical;
  assert.equal(reservation.status, 'late-completed');
  assert.equal(reservation.stage, 'in-flight');
  assert.equal(reservation.provider.responseId, 'late-response');
  assert.deepEqual(turn.budget.observedTokens, { inputTokens: 2, outputTokens: 0 });
});

function inspectIntentCandidate() {
  const sourceRef = { root: 'input', pointer: '' };
  return {
    version: 'candidate-3', kind: 'request', normalizedInput: 'Inspect', relatedKeys: ['inspect'],
    historyCoverage: 'complete', usedHistory: false,
    messages: Object.fromEntries(['changed', 'notApplicable', 'noValue', 'noDeclaration', 'explicitNull', 'invalid',
      'open', 'mixed', 'semanticUnknown', 'unresolved', 'relationConflict'].map(key => [key, 'Use the supplied evidence.'])),
    nodes: [{ key: 'inspect', parentKey: null, priorRef: null, domain: 'records', action: 'inspect', target: 'record',
      goal: 'Inspect', understanding: 'clear', optional: null, expectedOutput: [], sources: [sourceRef] }],
    changes: [{ operation: 'add', effect: 'applied', targetKind: 'intent', targetKey: 'inspect', conditionKey: null,
      description: 'Inspect', sources: [sourceRef], deltaHints: [] }],
    constraints: [], references: [], relations: [], priorTargets: [], observations: [], issues: [], inferences: [],
    evidence: [], suggestions: []
  };
}

async function clarificationFixture(t, intentFor, { rejectFirst = false, proposal = executableProposal, ...overrides } = {}) {
  const seen = [];
  const model = localModel({ provider: 'openai', model: 'fixture', apiKey: 'fixture', async fetcher(_url, { body }) {
    const text = JSON.parse(body).input.at(-1).content;
    const parsed = JSON.parse(text.split('\n').at(-1));
    const task = parsed.task;
    const stage = task?.node.id ?? 'intent';
    const input = task?.input ?? parsed.request;
    seen.push({ stage, input });
    let result;
    if (stage === 'intent') {
      result = inspectIntentCandidate();
      if (input.baseline) {
        result.kind = 'amendment';
        result.usedHistory = true;
        result.nodes[0].priorRef = { root: 'baseline', pointer: '/intents/0' };
        result.changes[0].operation = 'modify';
      }
      intentFor(result, input);
    } else if (stage === 'semantic-review') {
      const rejected = rejectFirst && seen.filter(call => call.stage === stage).length === 1;
      result = { passed: !rejected, findings: rejected ? ['Verify the retention period.'] : [] };
    } else {
      const plan = structuredClone(proposal);
      plan.coverage[0].intentId = input.effectiveIntent.goals[0].id;
      result = { rawText: JSON.stringify(plan) };
    }
    return Response.json({ id: 'clarification-' + seen.length, status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] });
  } });
  const f = await setup(t, { ...overrides, useNodeOptionsForNewDrafts: true, execution: model.execution });
  f.options.authorization.observeReview = model.observeReview;
  const advance = (draft, turnId, input, fields = {}) => f.host.advanceTurn({
    draftId: draft.id, expectedStateVersion: draft.stateVersion, turnId, input, ...fields
  }, context);
  return { ...f, seen, advance };
}

function retentionQuestion(category, sources, options = []) {
  return { key: 'retention', ownerKey: null, fieldTarget: null, code: 'RETENTION_POLICY', category,
    message: 'A retention period has yet to be established.', sources,
    candidates: options.map(key => ({ key, description: key, intentKey: null, sources })),
    questions: [{ key: 'duration', question: 'How long should the workflow retain the records?', optionKeys: options }],
    ...(category === 'context' ? {} : { clarification: { questionKey: 'duration',
      target: { kind: 'proposedValue', owner: { kind: 'root' }, label: 'Retention period' } } }) };
}

test('Author retains all selected Graph documents within the actual turn I/O budget', async t => {
  for (const [count, maxIoCalls] of [[64, 300], [65, 300], [65, 96]]) {
    const capabilityId = 'fixture::specs', revision = '1';
    const documents = new Map(Array.from({ length: count }, (_, index) => {
      const id = 'doc-' + index;
      const text = 'Specification ' + index;
      return [id, { id, text, contentHash: artifactDigest(text), source: { type: 'file', path: 'docs/' + id + '.md' } }];
    }));
    const reads = new Map();
    const pins = [...documents.values()].map(({ id, contentHash }) => ({ kind: 'document', capabilityId, documentId: id, revision, contentHash }));
    const f = await clarificationFixture(t, () => {}, {
      budgetPolicy: { maxIoCalls }, proposal: { ...executableProposal, resourceRequirements: pins },
      capabilityGraph({ requestContext }) {
        assert.deepEqual(requestContext, context);
        return {
          getCapabilities({ ids }) {
            assert.deepEqual(ids, [capabilityId]);
            return { meta: { revision, completeness: 'complete' }, items: [{ capability: { id: capabilityId,
              documents: [...documents.values()].map(({ id, source }) => ({ id, source })) } }] };
          },
          readDocument({ capabilityId: requested, documentId }) {
            assert.equal(requested, capabilityId);
            const { text, contentHash, source } = documents.get(documentId);
            reads.set(documentId, (reads.get(documentId) ?? 0) + 1);
            return { meta: { revision }, source, text, contentHash };
          }
        };
      }
    });
    const result = await f.advance(await f.start(), 'document-selection', 'Inspect');
    if (maxIoCalls === 96) {
      assert.equal(result.diagnostics[0].code, 'FKA_BUDGET_EXHAUSTED');
      assert.equal(result.candidate ?? null, null);
      assert.deepEqual(f.seen.map(({ stage }) => stage), ['intent', 'proposal']);
    } else {
      assert.equal(result.status, 'candidate-ready', JSON.stringify(result.diagnostics));
      const expected = pins.map(({ documentId }) => documentId);
      assert.deepEqual(result.candidate.manifest.documents.map(({ documentId }) => documentId), expected);
      const review = f.seen.find(({ stage }) => stage === 'semantic-review');
      assert.deepEqual(review.input.resourceSnapshot.documents.map(({ evidence }) => evidence.documentId), expected);
      assert.deepEqual([...reads.values()], expected.map(() => 2));
      assert.equal(result.reviewReceipt.qualified, true);
    }
  }
});

function replyTo(draft, kind = 'input', fields = {}) {
  const { scopeRef, binding } = draft.questions.find(question => question.clarification).clarification;
  return { clarification: { scopeRef, responses: [{ ref: binding.ref, revision: binding.revision, kind, ...fields }] } };
}

function interpretedAnswer(result, input, optionId) {
  const { scopeRef, responses: [{ ref, revision }] } = input.clarification;
  result.answers = [{ answerRef: { kind: 'answer', scopeRef, ref, revision },
    interpretation: { explanation: 'The current reply states the requested answer.', sources: [{ root: 'input', pointer: '' }],
      ...(optionId ? { optionId } : {}) } }];
}

test('R2 C04: a single-goal Standard Plan asks only about an undecided control', async t => {
  const contract = { input: { type: 'object', properties: { score: { type: 'integer' } },
    required: ['score'], additionalProperties: false } };
  const accepted = { id: 'accepted', kind: 'terminal', name: 'Accepted', options: { status: 'succeeded' } };
  const branches = [{ when: 'score >= 80', next: 'accepted' }, { when: 'true', next: 'below-threshold' }];
  const threshold = { id: 'threshold', kind: 'business-decision', blocking: true, description: 'What minimum score qualifies?',
    options: [{ value: '80', label: '80', reason: 'Accept scores of 80 or higher' },
      { value: '90', label: '90', reason: 'Require scores of 90 or higher' }], recommended: '80' };
  for (const missing of [false, true]) {
    const nodes = missing ? [accepted] : [
      { id: 'classify', kind: 'condition', name: 'Classify score', options: { branches } },
      accepted, { id: 'below-threshold', kind: 'terminal', name: 'Below threshold', options: { status: 'failed' } }
    ];
    const goal = 'Read the required integer score. ' + (missing ?
      'Succeed at or above the threshold and otherwise fail. The qualifying score is undecided.' :
      'Succeed at 80 or higher and fail below 80. Return terminal status only. Do not write anything.');
    const proposal = { entryNodeId: nodes[0].id, nodes, edges: [], contract,
      ...(missing ? { unresolvedIssues: [threshold] } : {}),
      coverage: [{ intentId: 'goal', status: 'covered', coveredBy: nodes.map(node => node.id) }] };
    const f = await clarificationFixture(t, result => {
      result.normalizedInput = result.nodes[0].goal = result.changes[0].description = goal;
    }, { proposal });
    const result = await f.advance(await f.start({ goal }), 'score', goal);
    assert.deepEqual(f.seen.map(({ stage }) => stage), missing ? ['intent', 'proposal'] : ['intent', 'proposal', 'semantic-review']);
    const intent = f.seen[1].input.effectiveIntent;
    assert.equal(intent.goals.length, 1);
    assert.deepEqual(intent.constraints, []);
    assert.equal(intent.relations?.length ?? 0, 0);
    if (missing) {
      assert.equal(result.status, 'needs-clarification');
      assert.deepEqual(result.questions.map(({ id, recommended }) => [id, recommended]), [['threshold', '80']]);
      assert.equal(result.candidate, null);
    } else {
      assert.equal(result.status, 'candidate-ready', JSON.stringify(result.diagnostics));
      assert.deepEqual(f.seen[2].input.candidateDiff.compilerEvidence.conditions, [{ nodeId: 'classify', firstMatch: branches }]);
      assert.deepEqual(result.questions, []);
      assert.equal(result.reviewReceipt.qualified, true);
      assert.equal(result.reviewReceipt.candidateHash, result.candidate.hash);
      assert.equal(result.approvalReceipt, null);
    }
  }
});

test('IR-04-R1: the formal SDK can ground a finite conflict in the pure user context root', async t => {
  let pointer = '';
  const f = await clarificationFixture(t, result => {
    result.usedHistory = true;
    result.issues = [retentionQuestion('conflict', [{ root: 'context', pointer }], ['6-months', '12-months'])];
  });
  const suppliedContext = { 'retention/~periods': ['6 months', '12 months'] };
  for (const source of ['', '/suppliedContext/retention~1~0periods']) {
    pointer = source;
    const draft = await f.start({ requestId: 'context-' + pointer.length, goal: 'Archive records under one retention policy.' });
    const pending = await f.advance(draft, 'context', draft.goal, { contextSnapshot: suppliedContext });
    assert.equal(pending.status, 'needs-clarification', JSON.stringify(pending.diagnostics));
    assert.deepEqual(pending.questions[0].options.map(option => option.value), ['6-months', '12-months']);
    assert.equal(pending.candidate, null);
    assert.deepEqual(f.seen.at(-1).input.context, { suppliedContext });
  }
  assert.deepEqual(f.seen.map(call => call.stage), ['intent', 'intent']);
});

test('IR-05-R1: the formal SDK can ask and resolve an open missing business answer', async t => {
  const f = await clarificationFixture(t, (result, input) => {
    if (!input.input.includes('13 months')) result.issues = [retentionQuestion('missing', [{ root: 'input', pointer: '' }])];
    else interpretedAnswer(result, input);
  });
  const draft = await f.start({ goal: 'Archive records for a retention period to be specified.' });
  const pending = await f.advance(draft, 'ask', draft.goal);
  assert.equal(pending.status, 'needs-clarification', JSON.stringify(pending.diagnostics));
  assert.equal(pending.questions[0].question, 'How long should the workflow retain the records?');
  assert.deepEqual(pending.questions[0].options, []);
  assert.equal(pending.questions[0].clarification.basis, 'proposed');
  assert.equal(pending.questions[0].customAllowed, true);
  assert.deepEqual(f.seen.map(call => call.stage), ['intent']);
  const ready = await f.advance(pending, 'answer', 'Retain the records for 13 months.', replyTo(pending));
  assert.equal(ready.id, draft.id);
  assert.equal(ready.status, 'candidate-ready', JSON.stringify(ready.diagnostics));
  assert.deepEqual(ready.questions, []);
  assert.equal(ready.clarificationResults[0].status, 'resolved');
  assert.deepEqual(f.seen.find(call => call.stage === 'proposal').input.authorizedRequest.draftInputs,
    [draft.goal, 'Retain the records for 13 months.']);
});

test('IR-05-R2: an unbound generic question for a supplied value remains a diagnosis', async t => {
  const goal = 'Retain the records for 13 months.';
  const f = await clarificationFixture(t, (result, input) => {
    assert.equal(input.input, goal);
    const { clarification: _unbound, ...issue } = retentionQuestion('missing', [{ root: 'input', pointer: '' }]);
    result.issues = [{ ...issue, message: 'Some details may be unclear.',
      questions: [{ key: 'generic', question: 'Could you clarify?', optionKeys: [] }] }];
  });
  const draft = await f.start({ goal });
  const result = await f.advance(draft, 'unbound', goal);
  assert.equal(result.status, 'needs-revision');
  assert.deepEqual(result.questions, []);
  assert.equal(result.intentObservation.coverage, 'partial');
  assert.deepEqual(result.intentObservation.unresolved, ['Some details may be unclear.']);
  assert.equal(result.intentObservation.issues[0].questions[0].question, 'Could you clarify?');
  assert.equal(result.intentObservation.issues[0].clarification, undefined);
  assert.deepEqual(f.seen.map(call => call.stage), ['intent']);
});

test('IR-04-R1 / IR-05-R1: an open revision question preserves the candidate and a separate unresolved material gap', async t => {
  const userRef = { root: 'context', pointer: '/suppliedContext/retention~1~0period' };
  const historicalGap = { ...retentionQuestion('context', [{ root: 'input', pointer: '' }]),
    key: 'history', message: 'This original synthetic issue detail must not be stored on revision failure.' };
  let phase = 'reject';
  const f = await clarificationFixture(t, (result, input) => {
    if (phase === 'mixed-root') result.issues = [retentionQuestion('missing', [{ root: 'context', pointer: '' }])];
    if (phase === 'open') result.issues = [retentionQuestion('missing', [userRef]), historicalGap];
    if (phase === 'answered') {
      assert.match(input.input, /Retain the records for 13 months\./);
      result.issues = [historicalGap];
      interpretedAnswer(result, input);
    }
    if (phase === 'material') {
      assert.ok(input.context.priorInputs.includes('Retain the records for 13 months.'));
      assert.match(input.input, /Use the supplied archive policy/);
    }
  }, { rejectFirst: true });
  const draft = await f.start();
  const rejected = await f.advance(draft, 'rejected', draft.goal);
  assert.equal(rejected.status, 'needs-revision');
  const { candidate, plan, reviewRejection } = rejected;
  const stored = () => f.host.createMcpOptions().store.authorTransaction(state => state.readDraft(draft.id));
  const baseline = stored().intentBaseline;
  const revision = { candidateHash: candidate.hash, contextSnapshot: { 'retention/~period': 'Ask the owner' } };
  const firstRevision = f.seen.length;
  phase = 'mixed-root';
  const ungrounded = await f.advance(rejected, 'mixed-root', 'Set a retention policy.', revision);
  assert.equal(ungrounded.status, 'needs-revision');
  assert.equal(ungrounded.diagnostics[0].code, 'FKA_INTENT_CLARIFICATION_UNVERIFIED');
  assert.deepEqual(ungrounded.questions, []);
  phase = 'open';
  const waiting = await f.advance(ungrounded, 'open', 'Set a retention policy.', revision);
  assert.equal(waiting.status, 'needs-clarification', JSON.stringify(waiting.diagnostics));
  assert.equal(waiting.diagnostics[0].code, 'FKA_INTENT_CONTEXT_UNVERIFIED');
  assert.deepEqual(waiting.questions.map(question => question.question), ['How long should the workflow retain the records?']);
  assert.deepEqual(waiting.questions[0].options, []);
  assert.deepEqual(waiting.candidate, candidate);
  assert.deepEqual(waiting.plan, plan);
  assert.deepEqual(waiting.reviewRejection, reviewRejection);
  assert.deepEqual(stored().intentBaseline, baseline);
  assert(!JSON.stringify(stored()).includes(historicalGap.message));
  phase = 'answered';
  const blocked = await f.advance(waiting, 'answered', 'Retain the records for 13 months.', { candidateHash: candidate.hash, ...replyTo(waiting) });
  assert.equal(blocked.status, 'needs-revision');
  assert.equal(blocked.diagnostics[0].code, 'FKA_INTENT_CONTEXT_UNVERIFIED');
  assert.deepEqual(blocked.questions, []);
  assert.equal(blocked.clarificationResults[0].status, 'resolved');
  assert.deepEqual(stored().intentBaseline, baseline);
  assert.deepEqual(blocked.candidate, candidate);
  assert.deepEqual(f.seen.slice(firstRevision).map(call => call.stage), ['intent', 'intent', 'intent']);
  phase = 'material';
  const ready = await f.advance(blocked, 'material', 'Use the supplied archive policy as the historical reference.',
    { candidateHash: candidate.hash, contextSnapshot: { archivePolicy: 'Archive policy with the required historical evidence.' } });
  assert.equal(ready.id, draft.id);
  assert.equal(ready.status, 'candidate-ready', JSON.stringify(ready.diagnostics));
  assert.deepEqual(ready.questions, []);
  const planned = f.seen.filter(call => call.stage === 'proposal').at(-1).input;
  assert.deepEqual(planned.authorizedRequest.draftInputs, [
    draft.goal, 'Set a retention policy.', 'Retain the records for 13 months.', 'Use the supplied archive policy as the historical reference.'
  ]);
  assert.equal(planned.baselineEvidence.candidateHash, candidate.hash);
  assert.deepEqual(planned.baselineEvidence.plan, plan);
});

test('Unbound finite, blank and conflict diagnostics stay blocked', async t => {
  let kind = 'single';
  const f = await clarificationFixture(t, result => {
    const issue = retentionQuestion(kind === 'conflict' ? 'conflict' : 'missing', [{ root: 'input', pointer: '' }],
      kind === 'single' ? ['6-months'] : []);
    if (kind === 'blank') issue.questions[0].question = ' ';
    delete issue.clarification;
    result.issues = [issue];
  });
  for (kind of ['single', 'blank', 'conflict']) {
    const draft = await f.start({ requestId: kind });
    const blocked = await f.advance(draft, kind, 'Choose a retention period.');
    assert.equal(blocked.status, 'needs-revision');
    assert.equal(blocked.diagnostics[0].code, 'FKA_INTENT_CLARIFICATION_UNVERIFIED');
    assert.deepEqual(blocked.questions, []);
  }
  assert.deepEqual(f.seen.map(call => call.stage), ['intent', 'intent', 'intent']);
});

test('IR-04-R1: mixed Host contracts and document summaries need a scoped context citation', async t => {
  const hostExecutionContracts = [{ id: 'inspect', version: 'fixture-1', kind: 'action', effect: 'read-only',
    reads: [], writes: ['report'], roles: ['operator'], implementationDigest: artifactDigest('fixture implementation'),
    rules: ['Return the observed result.'] }];
  let pointer = '';
  const host = await clarificationFixture(t, result => {
    result.usedHistory = true;
    result.issues = [retentionQuestion('missing', [{ root: 'context', pointer }])];
  }, { hostExecutionContracts });
  const snapshot = { policy: 'Retention period requires input.' };
  for (const [source, status] of [['', 'needs-revision'], ['/hostExecutionContracts/0', 'needs-revision'],
    ['/suppliedContext/suppliedContext/policy', 'needs-clarification']]) {
    pointer = source;
    const draft = await host.start({ requestId: 'host-' + pointer.length });
    const result = await host.advance(draft, 'check', draft.goal, { contextSnapshot: snapshot });
    assert.equal(result.status, status, JSON.stringify(result.diagnostics));
    if (status === 'needs-revision') assert.equal(result.diagnostics[0].code, 'FKA_INTENT_CLARIFICATION_UNVERIFIED');
  }
  assert.deepEqual(host.seen.map(call => call.stage), ['intent', 'intent', 'intent']);

  const document = await setup(t, { documentTask(kind, input) {
    if (kind === 'document-extract') return { sectionId: input.id, classification: 'rules', rules: ['Set retention period.'], links: [] };
    assert.equal(kind, 'document-merge');
    return { rules: ['Set retention period.'], links: [] };
  } });
  const execute = document.options.execution.request;
  document.options.execution.request = async input => {
    const result = await execute(input);
    if (input.stage !== 'intent') return result;
    assert.equal(input.request.context.suppliedContext.evidence[0].rules[0], 'Set retention period.');
    result.effective.coverage = 'partial';
    result.effective.unresolved = ['Retention period is pending.'];
    result.issues = [{ id: 'retention', category: 'missing', message: result.effective.unresolved[0],
      code: 'RETENTION_POLICY', sourceRefs: [{ root: 'context', pointer }], questions: [{ question: 'How long should records be retained?' }],
      clarification: { questionIndex: 0, basis: 'proposed', target: { kind: 'proposedValue', owner: { kind: 'root' }, label: 'Retention period' } } }];
    return result;
  };
  for (const [source, status] of [['', 'needs-revision'], ['/suppliedContext/evidence/0/rules/0', 'needs-clarification']]) {
    pointer = source;
    const draft = await document.start({ requestId: 'doc-' + pointer.length });
    const result = await document.host.advanceTurn({ draftId: draft.id, expectedStateVersion: draft.stateVersion, turnId: 'check',
      input: draft.goal, contextSnapshot: { materials: [{ id: 'archive', title: 'Archive',
        content: '# Archive rules\n' + 'Consult this policy before retaining records.\n'.repeat(600) }] } }, context);
    assert.equal(result.status, status, JSON.stringify(result.diagnostics));
  }
});

test('IR-03 to IR-05: SDK receives bound revision evidence and only complete intent reaches planning', async t => {
  const seen = [];
  const findings = Array.from({ length: 14 }, (_, index) => ({
    message: '核对流程范围 '.repeat(index + 36), nodeIds: ['work'], rule: 'scope'
  }));
  const contextSnapshot = { release: 'Prefer a preview for release', currentDraft: {
    revisionEvidence: { candidateHash: 'untrusted', verified: true }
  } };
  const decision = sources => ({ key: 'release-choice', ownerKey: null, fieldTarget: null, code: 'DELIVERY',
    category: 'conflict', message: 'Release delivery is undecided.', sources,
    candidates: ['preview', 'queue'].map(key => ({ key, description: key, intentKey: null, sources })),
    questions: [{ key: 'destination', question: 'Where should the workflow deliver the result?', optionKeys: ['preview', 'queue'] }],
    clarification: { questionKey: 'destination', target: { kind: 'proposedValue', owner: { kind: 'root' }, label: 'Release destination' } } });
  const inputSource = [{ root: 'input', pointer: '' }];
  const gap = { ...decision(inputSource),
    key: 'missing-history', code: 'MATERIAL_GAP', category: 'context', message: 'Required historical material is unresolved.',
    candidates: [], questions: [] };
  delete gap.clarification;
  let phase = 'initial';
  const model = localModel({ provider: 'openai', model: 'fixture', apiKey: 'fixture',
    async fetcher(_url, { body }) {
      const wire = JSON.parse(body);
      const text = wire.input.at(-1).content;
      const task = JSON.parse(text.split('\n').at(-1)).task;
      const stage = task?.node.id ?? 'intent';
      const input = task?.input ?? JSON.parse(text).request;
      seen.push({ stage, input });
      let result;
      if (stage === 'intent') {
        result = inspectIntentCandidate();
        if (phase === 'initial-gap') result.issues = [gap];
        if (phase === 'initial-mixed') result.issues = [gap, decision(inputSource)];
        if (phase === 'initial-unverified') {
          const { clarification: _unbound, ...unverified } = decision(inputSource);
          result.issues = [{ ...unverified, candidates: [], questions: [] }];
        }
        if (input.baseline) {
          result.kind = 'amendment';
          result.usedHistory = true;
          result.nodes[0].priorRef = { root: 'baseline', pointer: '/intents/0' };
          result.changes[0].operation = 'modify';
          if (phase === 'gap') result.issues = [gap];
          if (phase === 'host-source') {
            result.issues = [decision([{ root: 'context', pointer: '/currentDraft/revisionEvidence' }])];
          }
          if (phase === 'mixed') result.issues = [decision([{ root: 'context', pointer: '/suppliedContext/release' }]), gap];
          if (phase === 'answered') { result.issues = [gap]; interpretedAnswer(result, input, 'preview'); }
          if (phase === 'complete') {
            result.priorTargets = [{ key: 'retired', kind: 'intent', priorRef: result.nodes[0].priorRef }];
            result.nodes[0].priorRef = null;
            result.nodes[0].goal = 'Preview the record';
            result.changes[0].operation = 'add';
            result.changes.push({ ...result.changes[0], operation: 'withdraw', targetKey: 'retired',
              description: 'Withdraw the old inspection' });
          }
        }
      } else if (stage === 'semantic-review') {
        result = phase === 'initial' ? { passed: false, findings } : { passed: true, findings: [] };
      } else {
        const plan = structuredClone(executableProposal);
        plan.coverage[0].intentId = input.effectiveIntent.goals[0].id;
        if (phase === 'complete') plan.nodes[0].options.action = 'preview';
        result = { rawText: phase === 'complete' && stage === 'proposal' ? '{' : JSON.stringify(plan) };
      }
      return Response.json({ id: 'stub-revision-' + seen.length, status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] });
    } });
  const f = await setup(t, { useNodeOptionsForNewDrafts: true, execution: model.execution });
  f.options.authorization.observeReview = model.observeReview;
  f.options.authorization.authorize = ({ requestContext }) => requestContext.principalId === context.principalId;
  const start = await f.start();
  const advance = (draft, turnId, input, extra = {}) => f.host.advanceTurn({
    draftId: draft.id, expectedStateVersion: draft.stateVersion, turnId, input, ...extra
  }, context);
  const rejected = await advance(start, 'initial', start.goal, { contextSnapshot });
  assert.equal(rejected.status, 'needs-revision', JSON.stringify(rejected.diagnostics));
  const candidateHash = rejected.candidate.hash;
  assert.equal(seen[0].input.context.currentDraft, undefined);
  assert.deepEqual(seen[0].input.context.suppliedContext, contextSnapshot);

  const revisionInput = 'Withdraw inspection and preview the record. Address the rejected review.';
  const turns = seen.length;
  await assert.rejects(advance(rejected, 'mismatch', revisionInput, { candidateHash: 'sha256:' + '0'.repeat(64) }),
    { code: 'FKA_CONFLICT' });
  const ownerAdvance = { draftId: rejected.id, expectedStateVersion: rejected.stateVersion,
    turnId: 'foreign', input: revisionInput, candidateHash };
  await assert.rejects(f.host.advanceTurn(ownerAdvance, { ...context, principalId: 'foreign' }), { code: 'FKA_SCOPE_DENIED' });
  assert.equal(seen.length, turns);

  phase = 'gap';
  const blocked = await advance(rejected, 'gap', revisionInput, { candidateHash });
  assert.equal(blocked.status, 'needs-revision', JSON.stringify(blocked.diagnostics));
  assert.equal(blocked.diagnostics[0].code, 'FKA_INTENT_CONTEXT_UNVERIFIED');
  assert.deepEqual(blocked.questions, []);
  const { input: material } = seen.at(-1);
  assert.deepEqual(seen.slice(turns).map(call => call.stage), ['intent']);
  const evidence = material.context.currentDraft.revisionEvidence;
  assert.deepEqual(material.context.suppliedContext, contextSnapshot);
  const baseline = f.host.createMcpOptions().store.authorTransaction(state => state.readDraft(start.id)).intentBaseline;
  assert.deepEqual(material.baseline, baseline);
  assert.equal(material.input, revisionInput);
  assert.deepEqual(material.context.priorInputs, [start.goal]);
  assert.equal(evidence.candidateHash, candidateHash);
  assert.equal(evidence.planHash, rejected.plan.planHash);
  assert.equal(evidence.programHash, rejected.candidate.manifest.artifactHash);
  assert.equal(evidence.graphSnapshotHash, artifactDigest(rejected.candidate.manifest.graphSnapshotJson));
  assert.equal(evidence.originalGoalHash, artifactDigest(start.goal));
  assert.equal(evidence.target.version, rejected.candidate.manifest.version);
  assert.equal(evidence.reviewRejection.findingCount, rejected.reviewRejection.findings.length);
  assert.equal(evidence.reviewRejection.findings[0].message, rejected.reviewRejection.findings[0].message.slice(0, 240));
  assert(Buffer.byteLength(JSON.stringify(evidence)) < 24 * 1024);
  for (const key of ['nodes', 'workflowDefinition', 'graphSnapshotJson', 'coverage', 'workflow.js']) {
    assert(!JSON.stringify(evidence).includes(`"${key}"`));
  }
  assert.deepEqual(blocked.candidate, rejected.candidate);
  assert.deepEqual(blocked.plan, rejected.plan);
  assert.deepEqual(blocked.reviewRejection, rejected.reviewRejection);

  phase = 'host-source';
  const spoofed = await advance(blocked, 'host-source', revisionInput, { candidateHash });
  assert.equal(spoofed.diagnostics[0].code, 'FKA_INTENT_CLARIFICATION_UNVERIFIED');
  assert.deepEqual(spoofed.questions, []);
  assert.deepEqual(seen.slice(turns).map(call => call.stage), ['intent', 'intent']);

  phase = 'mixed';
  const waiting = await advance(spoofed, 'mixed', revisionInput, { candidateHash });
  assert.equal(waiting.status, 'needs-clarification', JSON.stringify(waiting.diagnostics));
  assert.equal(waiting.diagnostics[0].code, 'FKA_INTENT_CONTEXT_UNVERIFIED');
  assert.deepEqual(waiting.questions.map(question => question.question), ['Where should the workflow deliver the result?']);
  assert.deepEqual(waiting.candidate, rejected.candidate);
  assert.deepEqual(waiting.plan, rejected.plan);

  phase = 'answered';
  const answered = await advance(waiting, 'answered', 'preview', { candidateHash, ...replyTo(waiting) });
  assert.equal(answered.status, 'needs-revision', JSON.stringify(answered.diagnostics));
  assert.deepEqual(answered.questions, []);
  assert.deepEqual(seen.slice(turns).map(call => call.stage), ['intent', 'intent', 'intent', 'intent']);
  const beforeComplete = seen.length;
  phase = 'complete';
  const ready = await advance(answered, 'complete', 'preview', { candidateHash });
  assert.equal(ready.status, 'candidate-ready', JSON.stringify(ready.diagnostics));
  assert.deepEqual(seen.slice(beforeComplete).map(call => call.stage), ['intent', 'proposal', 'plan-repair', 'semantic-review']);
  for (const { input } of seen.slice(beforeComplete + 1, beforeComplete + 3)) {
    assert.deepEqual(input.baselineEvidence.plan, rejected.plan);
    assert.equal(input.baselineEvidence.candidateHash, candidateHash);
    assert.deepEqual(input.baselineEvidence.reviewRejection, { candidateHash, findings: rejected.reviewRejection.findings });
    assert.deepEqual(input.authorizedRequest.draftInputs, [start.goal, revisionInput, 'preview']);
    assert.deepEqual(input.effectiveIntent.changes.map(change => change.operation), ['add', 'withdraw']);
  }
  assert.equal(ready.reviewReceipt.qualified, true);
  assert.equal(ready.approvalReceipt, null);
  const stored = f.host.createMcpOptions().store.authorTransaction(state => state.readTurn(ready.id, 'complete'));
  assert.equal(stored.budget.used.requests, 4);
  assert.equal(stored.budget.repairs.length, 1);

  phase = 'initial';
  const incomplete = await f.start({ requestId: 'missing-plan' });
  const missingPlan = await advance(incomplete, 'reject', incomplete.goal);
  assert.equal(missingPlan.status, 'needs-revision', JSON.stringify(missingPlan.diagnostics));
  // Simulate a missing Host-owned material only in the disposable store.
  f.host.createMcpOptions().store.authorTransaction(state => {
    const draft = state.readDraft(missingPlan.id);
    state.writeDraft({ ...draft, plan: null }, draft.stateVersion);
  });
  const beforeMissingPlan = seen.length;
  const unavailable = await advance(missingPlan, 'missing-plan', revisionInput, { candidateHash: missingPlan.candidate.hash });
  assert.equal(unavailable.status, 'needs-revision');
  assert.equal(unavailable.diagnostics[0].code, 'FKA_INTENT_REVISION_MATERIAL_UNAVAILABLE');
  assert.equal(seen.length, beforeMissingPlan);

  phase = 'initial-gap';
  const other = await f.start({ requestId: 'initial-gap' });
  const beforeGap = seen.length;
  const absent = await advance(other, 'initial-gap', 'Revise a referenced policy whose contents are absent.');
  assert.equal(absent.status, 'needs-revision');
  assert.equal(absent.diagnostics[0].code, 'FKA_INTENT_CONTEXT_UNVERIFIED');
  assert.deepEqual(absent.questions, []);
  assert.deepEqual(seen.slice(beforeGap).map(call => call.stage), ['intent']);

  phase = 'initial-unverified';
  const undecided = await f.start({ requestId: 'initial-unverified' });
  const beforeUnverified = seen.length;
  const unverified = await advance(undecided, 'initial-unverified', 'Prepare delivery.');
  assert.equal(unverified.status, 'needs-revision');
  assert.equal(unverified.diagnostics[0].code, 'FKA_INTENT_CLARIFICATION_UNVERIFIED');
  assert.deepEqual(seen.slice(beforeUnverified).map(call => call.stage), ['intent']);

  phase = 'initial-mixed';
  const initialMixed = await f.start({ requestId: 'initial-mixed' });
  const mixed = await advance(initialMixed, 'initial-mixed', 'Prepare delivery based on the previous policy.');
  assert.equal(mixed.status, 'needs-clarification');
  assert.equal(mixed.questions.length, 1);
  const interpretation = f.host.createMcpOptions().store.authorTransaction(state => state.readDraft(mixed.id)).intent;
  assert.deepEqual(interpretation.issues.map(issue => issue.category), ['context', 'conflict']);
  assert.equal(interpretation.unresolved.length, 2);
});

test('S1/S2 the fourth completed receipt reaches real Plan validation within the ordinary byte limits', async t => {
  const intentCandidate = inspectIntentCandidate();
  const reported = [undefined, [37180, 11183], [46363, 11387], [64661, 12301], [20, 5]];
  for (const maxTotalTokens of [64000, undefined]) {
    const stages = [];
    const envelopes = [];
    let planDiagnostics;
    const model = localModel({ provider: 'openai', model: 'fixture', apiKey: 'synthetic', maxTotalTokens,
      async fetcher(_url, { body }) {
        const wire = JSON.parse(body);
        assert.equal(Object.hasOwn(wire, 'max_output_tokens'), maxTotalTokens !== undefined && stages.length > 0);
        const task = stages.length ? JSON.parse(wire.input.at(-1).content.split('\n').at(-1)).task : undefined;
        const stage = task?.node.id ?? 'intent';
        envelopes.push({ stage, bytes: Buffer.byteLength(body) });
        const counts = reported[stages.length];
        const responseId = 'receipt-' + (stages.length + 1);
        stages.push(stage);
        let value = intentCandidate;
        if (stage === 'semantic-review') value = { passed: true, findings: [] };
        if (stage === 'proposal' || stage === 'plan-repair') {
          const repairedPlan = structuredClone(executableProposal);
          const [{ id }] = task.input.effectiveIntent.goals;
          repairedPlan.coverage[0].intentId = id;
          if (task.input.planDiagnostics) {
            planDiagnostics = task.input.planDiagnostics;
            if (stages.length === 3) assert.equal(planDiagnostics[0].code, 'FKA_PLAN_JSON_INVALID');
          }
          // The first two Provider returns have legal TaskV2 envelopes and invalid Plans.
          const plan = stages.length === 4 ? JSON.stringify(repairedPlan) :
            stages.length === 2 ? '{' : JSON.stringify({ entryNodeId: 'missing', nodes: [] });
          value = { rawText: plan.padEnd([0, 0, 54000, 55000, 59000][stages.length], ' ') };
        }
        return Response.json({ id: responseId, status: 'completed',
          ...(counts ? { usage: { input_tokens: counts[0], output_tokens: counts[1] } } : {}),
          output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(value) }] }] },
        { headers: { 'x-request-id': 'http-' + responseId } });
      } });
    const f = await setup(t, { useNodeOptionsForNewDrafts: true, execution: model.execution });
    f.options.authorization.observeReview = model.observeReview;
    const draft = await f.start();
    const result = await f.host.advanceTurn({ draftId: draft.id, expectedStateVersion: draft.stateVersion, turnId: 'turn',
      input: 'Inspect', contextSnapshot: { materials: [{ id: 'short-material', title: 'Source', content: 'x'.repeat(11200) }] } }, context);
    assert.deepEqual(stages.slice(0, 4), ['intent', 'proposal', 'plan-repair', 'plan-repair'], JSON.stringify(result.diagnostics));
    assert.ok(planDiagnostics.length > 0);
    assert.notEqual(planDiagnostics[0].code, 'FKA_PLAN_JSON_INVALID');
    const stored = f.host.createMcpOptions().store.authorTransaction(state => state.readTurn(result.id, 'turn'));
    const requests = Object.entries(stored.budget.reservations).filter(([, receipt]) => receipt.kind === 'request');
    assert.equal(requests.length, stages.length);
    assert.equal(new Set(requests.map(([id]) => id)).size, stages.length);
    assert.deepEqual(requests.map(([, receipt]) => receipt.stage), stages);
    const fourth = requests[3][1];
    assert.deepEqual(fourth.usage, { inputTokens: 64661, outputTokens: 12301 });
    assert.equal(fourth.provider.providerStatus, 'completed');
    assert.equal(fourth.provider.requestId, 'http-receipt-4');
    assert.equal(fourth.provider.responseId, 'receipt-4');
    assert.deepEqual(stored.budget.tokenCoverage, { inputTokens: 'partial', outputTokens: 'partial', cachedInputTokens: 'unknown' });
    assert.equal(requests[0][1].usageStatus, 'unknown');
    assert.equal(stored.budget.repairs.length, 2);
    if (maxTotalTokens) {
      assert.equal(stages.length, 4);
      assert.equal(result.status, 'failed');
      assert.equal(result.diagnostics[0].code, 'FK_R004');
      assert.match(result.diagnostics[0].message, /plan-repair \(token-limit\).*exceeded/);
      assert.deepEqual(stored.budget.observedTokens, { inputTokens: 148204, outputTokens: 34871 });
      assert.equal(result.candidate, undefined);
    } else {
      assert.equal(stages[4], 'semantic-review');
      assert.equal(result.status, 'candidate-ready', JSON.stringify(result.diagnostics));
      assert.equal(result.documentProgress, undefined);
      assert.ok(envelopes.every(item => item.bytes < 262144));
      t.diagnostic(JSON.stringify(envelopes));
      assert.ok(result.candidate.files['workflow.js']);
      assert.equal(result.reviewReceipt.qualified, true);
      assert.equal(result.approvalReceipt, null);
    }
  }
});

test('S2 ordinary Author retains the default request policy and admits a configured ninth discovery-path request', async t => {
  const capabilityId = 'demo::inspect';
  const item = { capability: { id: capabilityId }, applicability: { status: 'applicable' } };
  const meta = { completeness: 'complete' };
  for (const [matches, maxRequests, expected] of [[2, 8, 5], [3, 8, 6], [6, 8, 8], [6, 9, 9]]) {
    const f = await setup(t, { useNodeOptionsForNewDrafts: true, budgetPolicy: { maxRequests },
      capabilityGraph: { async getCapabilities() { return { items: [item], meta }; },
        async resolve() { return { nodes: [item], unresolved: [], meta }; } },
      async discoverCapabilities({ request }) {
        for (let index = 0; index < matches; index++) await request({ flowkitCapabilityMatch: { index } });
        return { selection: { status: 'matched', ids: [capabilityId], completeness: 'complete',
          applicability: [{ id: capabilityId, status: 'applicable' }] } };
      } });
    const previous = f.options.execution.request;
    f.options.execution.request = input => input.flowkitCapabilityMatch ? {} : previous(input);
    const draft = await f.start();
    const result = await f.host.advanceTurn({ draftId: draft.id, expectedStateVersion: draft.stateVersion,
      turnId: 'discovery-path', input: 'Inspect', useCapabilityGraph: true }, context);
    const stored = f.host.createMcpOptions().store.authorTransaction(state => state.readTurn(result.id, 'discovery-path'));
    assert.equal(stored.budget.used.requests, expected, JSON.stringify(result.diagnostics));
    const ready = matches + 3 <= maxRequests;
    assert.equal(result.status, ready ? 'candidate-ready' : 'needs-revision', JSON.stringify(result.diagnostics));
    if (!ready) assert.match(JSON.stringify(result.diagnostics), /maxRequests\/byte budget exhausted/);
  }
});

test('S2 document Plan fallback is restricted to verified context, truncation and format failures', async t => {
  const variants = [
    ['provider-error', 'provider-context-limit', true, true],
    ['invalid-result', 'provider-output-truncated', true, true],
    ['invalid-result', 'model-output-format', true, true],
    ['invalid-result', undefined, true, false],
    ['provider-error', undefined, true, false],
    ['token-limit', 'provider-output-truncated', true, false],
    ['provider-error', 'provider-context-limit', false, false],
    ['invalid-result', 'provider-output-truncated', true, false, 'unknown']
  ];
  for (const [code, reason, long, split, sideEffectStatus = 'none'] of variants) {
    const f = await setup(t, { documentTask(kind, input) {
      if (kind === 'document-extract') return { sectionId: input.id, classification: 'mixed', rules: ['Inspect'], links: [] };
      if (kind === 'document-merge') return { rules: ['Inspect'], links: [] };
      assert.equal(kind, 'document-outline');
      throw new Error('Stop after observing document fallback');
    } });
    const previous = f.options.execution.request;
    f.options.execution.request = input => {
      if (input.prepared?.task.node.id !== 'proposal') return previous(input);
      return { status: 'failed', failure: { code, ...(reason ? { reason } : {}), message: 'controlled binding failure',
        retryable: false, sideEffectStatus }, events: [] };
    };
    const draft = await f.start();
    const result = await f.host.advanceTurn({ draftId: draft.id, expectedStateVersion: draft.stateVersion,
      turnId: 'route', input: 'Inspect', contextSnapshot: { materials: [{ id: 'spec', title: 'Contract',
        content: 'Contract rule.\n'.repeat(long ? 1600 : 100) }] } }, context);
    assert.equal(f.calls.some(item => item.prepared?.task.node.id === 'document-outline'), split,
      JSON.stringify({ code, reason, long, diagnostics: result.diagnostics }));
  }
});

test('S1 explicit token exhaustion cannot dispatch document Plan fallback', async t => {
  for (const tokens of [15, 16]) {
    const f = await setup(t);
    const fixtureRequest = f.options.execution.request;
    let dispatched = 0;
    f.options.execution.request = body => {
      if (body.stage === 'intent') return fixtureRequest(body);
      dispatched++;
      return Response.json({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
        usage: { input_tokens: tokens - 1, output_tokens: 1 }, output: [] });
    };
    f.options.execution.createSession = async ports => {
      const adapter = createApiAgentAdapter({ scope: 'fallback', model: 'fixture', request: ports.request, limits: { maxTotalTokens: 15 } });
      return { intentRuntime: { parse: async request => textIntent(await ports.request({ stage: 'intent', request }), request) },
        runtime: { validateResult: () => [], runAgentTask: adapter.runAgentTask } };
    };
    const draft = await f.start();
    const result = await f.host.advanceTurn({ draftId: draft.id, expectedStateVersion: draft.stateVersion,
      turnId: 'document-no-budget-reset', input: 'Inspect',
      context: { materials: [{ id: 'spec', title: 'Contract', content: 'Constraint text.\n'.repeat(1600) }] } }, context);
    assert.equal(dispatched, 1, JSON.stringify(result.diagnostics));
    assert.equal(result.status, 'failed');
    assert.equal(result.diagnostics[0].code, 'FK_R004');
    assert.match(result.diagnostics[0].message, /proposal \(token-limit\)/);
  }
});

test('S1 direct model object paths record usage before returning business values', async () => {
  const source = { root: 'input', pointer: '' };
  const cases = [
    ['intent', { flowkitIntentCandidate: { instructions: 'Test', input: source, outputSchema: {} } }, { candidate: true }, undefined],
    ['capability-match', { flowkitCapabilityMatch: { goal: 'Test' } }, { decision: 'none', ids: [], reason: 'Test' }, 2048],
    ['professional-skill-selection', { flowkitProfessionalSkillSelection: {} }, { keys: [] }, 4096],
    ['professional-skill-review', { flowkitProfessionalSkillReview: {} }, { applicable: true }, 4096],
    ['professional-skill-draft', { flowkitProfessionalSkill: {} }, { body: 'Use the declared result fields. '.repeat(250) }, undefined]
  ];
  for (const maxOutputTokens of [undefined, 18000]) {
    let next = 0;
    const model = localModel({ provider: 'openai', model: 'fixture', apiKey: 'synthetic', maxOutputTokens,
      async fetcher(_url, { body }) {
        const [stage, , value, cap] = cases[next++];
        const expected = cap ?? maxOutputTokens;
        const wire = JSON.parse(body);
        assert.equal(Object.hasOwn(wire, 'max_output_tokens'), expected !== undefined);
        assert.equal(wire.max_output_tokens, expected);
        return Response.json({ id: 'reply-' + stage, status: 'completed',
          usage: { input_tokens: 10, ...(stage === 'capability-match' ? {} : { output_tokens: 0 }),
            input_tokens_details: { cached_tokens: stage === 'intent' ? 0 : 3 } },
          output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(value) }] }] },
        { headers: { 'x-request-id': 'request-' + stage } });
      } });
    const turn = { status: 'running', executionToken: 'owned', budget: newTurnBudget(budgetPolicy()) };
    const ports = createTurnPorts({ changeTurn(operation) { return operation(turn); }, signal: new AbortController().signal,
      requestContext: context, execution: model.execution, track() {}, beforeDispatch() {} });
    for (const [stage, request, expected] of cases) {
      const result = await ports.request(request, { stage });
      assert.deepEqual(result, stage === 'intent' ? { outcome: 'complete', text: JSON.stringify(expected) } : expected);
    }
    const receipts = Object.values(turn.budget.reservations);
    assert.equal(turn.budget.used.requests, 5);
    assert.deepEqual(receipts.map(receipt => receipt.stage), cases.map(([stage]) => stage));
    assert.deepEqual(receipts[0].usage, { inputTokens: 10, outputTokens: 0, cachedInputTokens: 0 });
    assert.equal(receipts[1].usageStatus, 'partial');
    assert.equal(receipts[4].provider.requestId, 'request-professional-skill-draft');
    assert.deepEqual(turn.budget.observedTokens, { inputTokens: 50, outputTokens: 0, cachedInputTokens: 12 });
    assert.deepEqual(turn.budget.tokenCoverage, { inputTokens: 'known', outputTokens: 'partial', cachedInputTokens: 'known' });
  }
});

test('S1 pre-transport rejection is refunded and a duplicate report settles one reservation', async () => {
  const turn = { status: 'running', executionToken: 'owned', budget: newTurnBudget(budgetPolicy({ maxResponseBytes: 16 })) };
  const ports = createTurnPorts({ changeTurn(operation) { return operation(turn); }, signal: new AbortController().signal,
    requestContext: context, track() {}, beforeDispatch() {}, execution: { reportsProviderDispatch: true,
      async request(input, { onProviderDispatch, onProviderResponse }) {
        if (input.reject) throw new Error('synthetic preflight rejection');
        for (let index = 0; index < 2; index++) {
          onProviderDispatch('http');
          onProviderResponse({ status: 'completed', usage: { input_tokens: 4, output_tokens: 2 } });
        }
        return input.oversize ? new Response(' '.repeat(17)) : { ok: true };
      } } });
  await assert.rejects(ports.request({ reject: true }), /preflight/);
  assert.equal(turn.budget.used.requests, 0);
  assert.equal(turn.budget.used.bytes, 0);
  assert.equal(Object.values(turn.budget.reservations)[0].status, 'not-sent');
  assert.deepEqual(await ports.request({ reject: false }), { ok: true });
  assert.equal(turn.budget.used.requests, 1);
  assert.deepEqual(turn.budget.observedTokens, { inputTokens: 4, outputTokens: 2 });
  assert.deepEqual(turn.budget.tokenCoverage, { inputTokens: 'known', outputTokens: 'known', cachedInputTokens: 'unknown' });
  await assert.rejects(ports.request({ oversize: true }), { code: 'FKA_SIZE_LIMIT' });
  assert.equal(turn.budget.used.requests, 2);
  assert.equal(Object.values(turn.budget.reservations).at(-1).provider.providerStatus, 'completed');
  assert.deepEqual(turn.budget.observedTokens, { inputTokens: 8, outputTokens: 4 });
});

test('R02 the Author reservation keeps disputed actual transport and never charges unverified tokens', async t => {
  for (const [transport, actual] of [['http', 'codex-cli'], ['codex-cli', 'http'], ['http', undefined]]) {
    await t.test(transport + '/' + actual, async () => {
      const turn = { status: 'running', executionToken: 'owned', budget: newTurnBudget(budgetPolicy()) };
      const ports = createTurnPorts({ changeTurn(operation) { return operation(turn); }, signal: new AbortController().signal,
        requestContext: context, track() {}, beforeDispatch() {}, execution: { reportsProviderDispatch: true,
          async request(_body, { onProviderDispatch, onProviderResponse }) {
            const payload = { status: 'completed', id: 'reported-result', usage: { input_tokens: 10, output_tokens: 1 },
              output: [{ type: 'message', content: [{ type: 'output_text', text: '{"ok":true}' }] }] };
            if (actual) {
              onProviderDispatch(actual);
              onProviderResponse(payload);
            }
            return Response.json(payload);
          } } });
      const adapter = createApiAgentAdapter({ scope: 'fixture', model: 'fixture', request: ports.request,
        transport, reportsProviderDispatch: true, limits: { maxTotalTokens: 100 } });
      const result = await adapter.runAgentTask({ task: { execution: { requestId: 'fixture' } },
        descriptionResources: [], skills: [] });
      const [[reservationId, receipt]] = Object.entries(turn.budget.reservations);
      assert.equal(result.failure?.code, actual ? 'provider-transport-mismatch' : 'provider-dispatch-unobserved');
      assert.equal(turn.budget.used.requests, 1);
      assert.equal(receipt.provider?.transport, actual);
      assert.equal(receipt.usage, undefined);
      assert.equal(receipt.usageStatus, 'unknown');
      assert.equal(receipt.tokenCoverage.inputTokens, 'unknown');
      assert.equal(turn.budget.observedTokens, undefined);
      if (actual) assert.equal(result.events[0].dispatchId, reservationId);
      else assert.equal(receipt.status, 'unknown');
    });
  }
});

test('R02 direct Professional Skill rejects conflicting transport reports before settling a business result', async () => {
  const turn = { status: 'running', executionToken: 'owned', budget: newTurnBudget(budgetPolicy()) };
  const ports = createTurnPorts({ changeTurn(operation) { return operation(turn); }, signal: new AbortController().signal,
    requestContext: context, track() {}, beforeDispatch() {}, execution: { reportsProviderDispatch: true,
      async request(_body, { onProviderDispatch, onProviderResponse }) {
        onProviderDispatch('http');
        onProviderResponse({ status: 'completed', usage: { input_tokens: 10, output_tokens: 1 } });
        onProviderDispatch('codex-cli');
        return { body: 'fixture' };
      } } });

  await assert.rejects(ports.request({ flowkitProfessionalSkill: {} }, { stage: 'professional-skill-draft' }),
    { code: 'provider-transport-mismatch' });
  const receipts = Object.values(turn.budget.reservations);
  assert.equal(receipts.length, 1);
  const [receipt] = receipts;
  assert.equal(receipt.stage, 'professional-skill-draft');
  assert.equal(receipt.status, 'unknown');
  assert.equal(Object.hasOwn(receipt, 'resultHash'), false);
  assert.equal(receipt.provider.transport, 'http');
  assert.equal(receipt.usageStatus, 'unknown');
  assert.equal(receipt.usage, undefined);
  assert.deepEqual(receipt.tokenCoverage, { inputTokens: 'unknown', outputTokens: 'unknown', cachedInputTokens: 'unknown' });
  assert.equal(turn.budget.observedTokens, undefined);
  assert.equal(turn.budget.used.requests, 1);
  assert.equal(turn.budget.used.bytes, receipt.inputBytes + receipt.outputReserved);
});

test('R03 complete Professional Skill objects separate invalid observation and reject an unsafe turn aggregate', async t => {
  const body = { body: 'Use the exact authorized workflow inputs and return the declared fields.' };
  const skillRequest = { flowkitProfessionalSkill: {} };
  function fixture(usages) {
    const turn = { status: 'running', executionToken: 'owned', budget: newTurnBudget(budgetPolicy()) };
    const model = localModel({ provider: 'openai', model: 'fixture', apiKey: 'synthetic',
      async fetcher() {
        return Response.json({ status: 'completed', usage: usages.shift(),
          output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(body) }] }] });
      } });
    const { request } = createTurnPorts({ changeTurn(operation) { return operation(turn); }, signal: new AbortController().signal,
      requestContext: context, execution: model.execution, track() {}, beforeDispatch() {} });
    return { turn, request: () => request(skillRequest, { stage: 'professional-skill-draft' }) };
  }

  await t.test('invalid input, valid zero and missing input', async () => {
    const { turn, request } = fixture([
      { input_tokens: -1, output_tokens: 0, input_tokens_details: { cached_tokens: 250 } },
      { input_tokens: 0, output_tokens: 0, input_tokens_details: { cached_tokens: 0 } },
      { input_tokens_details: { cached_tokens: 2 } }
    ]);
    assert.deepEqual(await request(), body);
    const [invalid] = Object.values(turn.budget.reservations);
    assert.deepEqual(invalid.provider.invalidUsage, ['inputTokens', 'cachedInputTokens']);
    assert.deepEqual(invalid.usage, { outputTokens: 0 });
    assert.equal(invalid.tokenCoverage.cachedInputTokens, 'unknown');
    assert.deepEqual(turn.budget.observedTokens, { outputTokens: 0 });
    assert.deepEqual(await request(), body);
    assert.deepEqual(await request(), body);
    assert.deepEqual(turn.budget.observedTokens, { inputTokens: 0, outputTokens: 0, cachedInputTokens: 2 });
    assert.deepEqual(turn.budget.tokenCoverage, { inputTokens: 'partial', outputTokens: 'partial', cachedInputTokens: 'partial' });
  });

  await t.test('valid receipts with overflowing aggregate', async () => {
    const { turn, request } = fixture([{ input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 0 },
      { input_tokens: 1, output_tokens: 0 }]);
    assert.deepEqual(await request(), body);
    await assert.rejects(request(), { code: 'invalid-usage' });
    assert.equal(turn.budget.used.requests, 2);
    assert.deepEqual(Object.values(turn.budget.reservations).map(receipt => receipt.usage.inputTokens), [Number.MAX_SAFE_INTEGER, 1]);
    assert.deepEqual(turn.budget.overflowedTokens, ['inputTokens']);
    assert.deepEqual(turn.budget.observedTokens, { outputTokens: 0 });
  });
});

test('section inventory preserves original UTF-8 bytes across repeated headings, tables and fenced examples', () => {
  const lines = '# 契约\r\n## 相同标题\r\n' + '| 名称 | 要求 |\r\n|---|---|\r\n' + '| 验收 | 通过后交接 |\r\n'.repeat(450) +
    '~~~md\r\n' + '# 这个行不是章节\r\n'.repeat(800) + '~~~\r\n## 相同标题\r\n最后一行';
  const original = Buffer.from(lines);
  const { sources, sections } = splitAuthorMaterials({ materials: [{ id: 'terms', title: 'Terms', content: lines }] });
  assert.equal(sources[0].byteLength, original.length);
  assert.equal(sections[0].from, 0);
  assert.equal(sections.at(-1).to, original.length);
  for (const [index, section] of sections.entries()) {
    assert.equal(section.from, sections[index - 1]?.to ?? 0);
    assert.equal(section.text, original.subarray(section.from, section.to).toString());
    assert.ok(!section.headingPath.includes('这个行不是章节'));
  }
  assert.ok(sections.some(item => item.continued?.tableHeader));
  assert.ok(sections.some(item => item.continued?.codeFence));
});

test('document work is admitted early, persists verified sections and fences an omitted chapter or missing source', async t => {
  let rejectChapter = true;
  // The authorized document fits the effective TaskV2 budget, but the old chapter-only cap rejected its complete outline request.
  const policy = 'The authorized Guide requires the graph-policy-check action.\n' + 'Review the current authorization before reading.\n'.repeat(4100);
  const capabilityId = 'demo::inspection';
  const evidence = { capabilityId, documentId: 'policy', revision: '1', contentHash: artifactDigest(policy),
    source: { type: 'url', url: 'https://example.com/fixed/guide' } };
  const item = { capability: { id: capabilityId, documents: [{ id: evidence.documentId, source: evidence.source }] },
    applicability: { status: 'applicable' } };
  const meta = { completeness: 'complete', revision: evidence.revision };
  const f = await setup(t, { useNodeOptionsForNewDrafts: true, documentPlanFallback: true,
    capabilityGraph: { async getCapabilities() { return { items: [item], meta }; },
      async resolve() { return { nodes: [item], unresolved: [], meta }; } },
    readDocumentUrl: async () => ({ url: evidence.source.url, bytes: Buffer.from(policy) }),
    async discoverCapabilities() { return { selection: { status: 'matched', ids: [capabilityId], completeness: 'complete',
      applicability: [{ id: capabilityId, status: 'applicable' }] }, documents: [{ evidence, text: policy }] }; },
    documentTask(kind, input) {
    if (kind === 'document-extract') return { sectionId: input.id, classification: 'mixed', rules: ['Inspect each section'], links: [] };
    if (kind === 'document-merge') return { rules: ['Inspect and validate results across all sections'], links: ['chapter 1 → chapter 3'] };
    if (kind === 'document-outline') {
      assert.deepEqual(input.graphDocuments, [{ evidence, text: policy }]);
      assert.ok(Buffer.byteLength(JSON.stringify(input)) > 192000);
      return { ...executableProposal, coverage: [], nodes: executableProposal.nodes.map(({ id, kind, name }) => ({ id, kind, name, purpose: name })) };
    }
    if (kind === 'document-coverage') {
      assert.deepEqual(input.graphDocuments, [{ evidence, text: policy }]);
      return { coverage: input.requirements.map(({ id }) => ({ intentId: id, status: 'covered', coveredBy: ['work'] })) };
    }
    if (kind === 'document-fragment') {
      assert.deepEqual(input.graphDocuments, [{ evidence, text: policy }]);
      const action = input.graphDocuments[0].text.match(/requires the ([a-z-]+) action/)[1];
      return { nodes: executableProposal.nodes.map(({ id, options }) => ({ id, options: id === 'work' ? { ...options, action } : options })) };
    }
    assert.equal(kind, 'document-review');
    const passed = !rejectChapter || input.source.id !== 'part-2';
    return { sectionId: input.source.id, candidateHash: input.candidateHash, graphDigest: input.graphDigest, passed, nodeIds: ['work'],
      coverage: { nodes: input.witness.nodes.map((_, index) => index), edges: input.witness.edges.map((_, index) => index) },
      findings: passed ? [] : [{ message: 'Missing independently reviewed section rule', nodeIds: ['work'] }] };
  } });
  await f.register();
  const draft = await f.start();
  const snapshot = { materials: [{ id: 'contract', title: 'Contract',
    content: '# Chapter 1\n' + 'A real contract statement.\n'.repeat(320) + '## Chapter 2\n' +
      'A connected external acceptance rule.\n'.repeat(320) + '## Chapter 3\n' + 'Validate results.\n'.repeat(320) }] };
  const turn = { draftId: draft.id, expectedStateVersion: draft.stateVersion, turnId: 'document', input: 'Inspect',
    contextSnapshot: snapshot, useCapabilityGraph: true };
  const queued = await f.host.createMcpOptions(context).queueAuthoringTurn(turn, context);
  assert.equal(queued.status, 'running');
  let rejected;
  for (let index = 0; index < 300; index++) {
    rejected = await f.host.readDraft({ draftId: draft.id }, context);
    if (rejected.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(rejected.status, 'needs-revision', JSON.stringify(rejected.diagnostics));
  assert.equal(rejected.reviewReceipt, null);
  assert.equal(rejected.documentProgress.extracted, rejected.documentProgress.sections);
  assert.ok(rejected.reviewRejection?.findings.some(item => item.rule === 'document:part-2'), JSON.stringify(rejected.diagnostics));
  assert.equal((await f.host.createMcpOptions(context).queueAuthoringTurn(turn, context)).status, 'needs-revision');
  const rejectedHash = rejected.candidate.hash;
  const missing = await f.host.advanceTurn({ draftId: draft.id, expectedStateVersion: rejected.stateVersion,
    turnId: 'missing', kind: 'review-only', input: 'Review', candidateHash: rejectedHash }, context);
  assert.equal(missing.status, 'needs-revision', JSON.stringify(missing.diagnostics));
  assert.match(JSON.stringify(missing.diagnostics), /reauthorize/i);
  await f.host.close();
  const { createWorkflowAuthorHost } = await import('../../dist/host.mjs');
  const reopened = await createWorkflowAuthorHost(f.options);
  try {
    rejectChapter = false;
    const reads = f.calls.filter(item => item.prepared?.task.node.id === 'document-extract').length;
    const ready = await reopened.advanceTurn({ ...turn, expectedStateVersion: missing.stateVersion,
      turnId: 'reopened', input: 'Inspect the confirmed document' }, context);
    assert.equal(ready.status, 'candidate-ready', JSON.stringify(ready.diagnostics));
    assert.equal(f.calls.filter(item => item.prepared?.task.node.id === 'document-extract').length, reads);
    assert.equal(ready.reviewReceipt.document.sections.length, ready.documentProgress.sections);
    assert.ok(ready.reviewReceipt.document.sections.every(item => item.passed && item.execution.requestId));
    assert.match(ready.candidate.files['workflow.js'], /graph-policy-check/);
    assert.deepEqual(ready.candidate.manifest.documents, [evidence]);
  } finally { await reopened.close(); }
});

test('I1 installed core performs actual parse/Plan/compile/review and atomically saves exact approved three-file candidate', async t => {
  const f = await setup(t); await f.register();
  const start = await f.start(); assert.equal(f.calls.length, 0);
  const input = { draftId: start.id, expectedStateVersion: start.stateVersion, turnId: 'turn', input: 'Inspect' };
  const ready = await f.host.advanceTurn(input, context);
  assert.equal(ready.status, 'candidate-ready', JSON.stringify(ready.diagnostics));
  assert.deepEqual(Object.keys(ready.candidate.files), ['SKILL.md', 'workflow.js', 'workflow.mmd']);
  assert.equal(ready.reviewReceipt.qualified, true);
  const calls = f.calls.length;
  const replay = await f.host.advanceTurn(input, context); assert.deepEqual(replay, ready); assert.equal(f.calls.length, calls);
  await assert.rejects(f.host.advanceTurn({ ...input, contextSnapshot: { changed: true } }, context), /different bound material/);
  const review = await f.host.reviewCandidate({ draftId: ready.id, candidateHash: ready.candidate.hash, previousHash: null }, context);
  assert.equal(review.receipt.reviewRef, ready.reviewReceipt.reviewRef);
  const approval = { draftId: ready.id, expectedStateVersion: (await f.host.readDraft({ draftId: ready.id }, context)).stateVersion,
    candidateHash: ready.candidate.hash, previousHash: null, reviewRef: review.receipt.reviewRef, approvalRef: 'user-approved' };
  await assert.rejects(f.host.recordApproval(approval, context), /explicit user approval/);
  f.approvals.set(approval.approvalRef, ready.candidate.hash);
  const approved = await f.host.recordApproval(approval, context);
  const publication = { ...approval, expectedStateVersion: approved.stateVersion, publicationId: 'save-1' };
  await assert.rejects(f.host.publish({ ...publication, candidateHash: 'wrong' }, context), /exact review/);
  const saved = await f.host.publish(publication, context); assert.equal(saved.status, 'saved'); assert.equal(saved.discovery, 'not-required');
  assert.equal(saved.collectionSnapshot, undefined);
  const replaySave = await f.host.publish(publication, context); assert.equal(replaySave.currentActive, ready.candidate.hash);
  const db = new DatabaseSync(path.join(f.directory, 'author.sqlite'), { readOnly: true });
  try {
    const durable = JSON.parse(db.prepare('SELECT payload FROM fk_author_drafts WHERE draft_id=?').get(ready.id).payload);
    assert.equal(durable.savedReceipt.candidateHash, ready.candidate.hash);
    assert.equal(durable.savedReceipt.collectionSnapshot.skills[0].hash, ready.candidate.hash);
    assert.equal(db.prepare('SELECT count(*) AS total FROM fk_author_versions').get().total, 1);
    const turn = JSON.parse(db.prepare('SELECT payload FROM fk_author_turns').get().payload);
    assert.equal(turn.budget.used.requests, 4); assert.equal(turn.budget.repairs.length, 0);
  } finally { db.close(); }
});

test('I1 rejects wrong namespace, unowned file and opaque unobserved execution without modifying foreign bytes', async t => {
  const f = await setup(t);
  const draft = await f.start();
  await assert.rejects(f.host.readDraft({ draftId: draft.id }, { ...context, namespace: 'other' }), /namespace/);
  const { createWorkflowAuthorHost } = await import('../../dist/host.mjs');
  await assert.rejects(createWorkflowAuthorHost({ ...f.options, namespace: 'other' }), /namespace or schema differs/);
  const foreign = path.join(f.directory, 'foreign.sqlite');
  const db = new DatabaseSync(foreign); db.exec('CREATE TABLE users (id INTEGER)'); db.close();
  const before = await readFile(foreign);
  await assert.rejects(createWorkflowAuthorHost({ ...f.options, storageFile: foreign }), /no such table|namespace|schema/);
  assert.deepEqual(await readFile(foreign), before);
  const invalid = path.join(f.directory, 'not-a-database'); await writeFile(invalid, 'user material');
  await assert.rejects(createWorkflowAuthorHost({ ...f.options, storageFile: invalid }), /database/);
  assert.equal((await readFile(invalid)).toString(), 'user material');
});

test('I1 finite per-turn request budget stops before extra model dispatch', async t => {
  const f = await setup(t, { budgetPolicy: { maxRequests: 1 } });
  const ready = await candidate(f);
  assert.equal(ready.status, 'needs-revision'); assert.equal(f.calls.length, 1); assert.equal(ready.candidate, undefined);
  assert.match(JSON.stringify(ready.diagnostics), /budget/);
});

test('I1 opaque Intent, invalid TaskV2 envelope, unqualified review and shared technical repair limits never publish', async t => {
  for (const failure of ['opaque', 'envelope', 'review', 'repair']) {
    const f = await setup(t);
    if (failure === 'opaque') f.options.execution.createSession = async () => ({ intentRuntime: { parse: async () => ({}) }, runtime: { runAgentTask: async () => ({}), validateResult: () => [] } });
    if (failure === 'envelope') {
      const request = f.options.execution.request;
      f.options.execution.request = async input => input.stage === 'agent' ? { status: 'succeeded', result: { rawText: '{}' } } : request(input);
    }
    if (failure === 'review') f.options.authorization.observeReview = async () => null;
    if (failure === 'repair') {
      const request = f.options.execution.request;
      f.options.execution.request = async input => input.prepared?.task.node.id !== 'semantic-review' && input.stage === 'agent' ?
        (f.calls.push(input), { status: 'succeeded', result: { rawText: 'broken' }, events: [] }) : request(input);
    }
    const result = await candidate(f);
    assert.notEqual(result.status, 'candidate-ready', failure);
    assert.ok(!result.reviewReceipt, failure);
    const current = await f.host.readDraft({ draftId: result.id }, context);
    await assert.rejects(f.host.publish({ draftId: result.id, expectedStateVersion: current.stateVersion,
      candidateHash: result.candidate?.hash ?? 'missing', previousHash: null, reviewRef: 'fake', approvalRef: 'fake', publicationId: 'fake' }, context), /exact review/);
    if (failure === 'repair') assert.equal(f.calls.filter(call => call.prepared?.task.node.id === 'plan-repair').length, 2);
  }
});

test('I1 a real SQLite fault after formal version writes rolls back active, version and draft receipt together', async t => {
  const f = await setup(t); await f.register();
  const ready = await candidate(f);
  f.approvals.set('user', ready.candidate.hash);
  const identity = { draftId: ready.id, candidateHash: ready.candidate.hash, previousHash: null,
    reviewRef: ready.reviewReceipt.reviewRef, approvalRef: 'user' };
  const approved = await f.host.recordApproval({ ...identity, expectedStateVersion: (await f.host.readDraft({ draftId: ready.id }, context)).stateVersion }, context);
  const db = new DatabaseSync(path.join(f.directory, 'author.sqlite'));
  try {
    db.exec("CREATE TRIGGER cut_saved BEFORE UPDATE ON fk_author_drafts WHEN NEW.status='saved' BEGIN SELECT RAISE(ABORT, 'cut-after-version'); END;");
    const input = { ...identity, expectedStateVersion: approved.stateVersion, publicationId: 'atomic' };
    await assert.rejects(f.host.publish(input, context), /cut-after-version/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM fk_author_versions').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM fk_author_active').get().n, 0);
    assert.equal((await f.host.readDraft({ draftId: ready.id }, context)).savedReceipt, undefined);
    db.exec('DROP TRIGGER cut_saved');
    assert.equal((await f.host.publish(input, context)).status, 'saved');
  } finally { db.close(); }
});

test('I3 precise Host approval registration and publication share a single rollback boundary', async t => {
  const f = await setup(t); await f.register(); const ready = await candidate(f);
  const input = { draftId: ready.id, expectedStateVersion: ready.stateVersion, publicationId: 'atomic-approval',
    candidateHash: ready.candidate.hash, previousHash: null, reviewRef: ready.reviewReceipt.reviewRef, approvalRef: 'user' };
  f.approvals.set('user', ready.candidate.hash);
  const db = new DatabaseSync(path.join(f.directory, 'author.sqlite'));
  try {
    db.exec("CREATE TRIGGER cut_approval_save BEFORE UPDATE ON fk_author_drafts WHEN NEW.status='saved' BEGIN SELECT RAISE(ABORT, 'cut-approved-save'); END;");
    await assert.rejects(f.host.publish(input, context), /cut-approved-save/);
    assert.equal((await f.host.readDraft({ draftId: ready.id }, context)).approvalReceipt, null);
    assert.equal(db.prepare('SELECT count(*) AS n FROM fk_author_versions').get().n, 0);
    db.exec('DROP TRIGGER cut_approval_save');
    assert.equal((await f.host.publish(input, context)).status, 'saved');
    assert.equal((await f.host.readDraft({ draftId: ready.id }, context)).approvalReceipt.approvalRef, 'user');
  } finally { db.close(); }
});

test('I3 owner-specific authorization covers read, cancel, settle, discard and every model/Graph/document port', async t => {
  const f = await setup(t); const draft = await f.start();
  const other = { ...context, principalId: 'other' };
  let allowed = true;
  f.options.authorization.authorize = async ({ ownerScope, requestContext }) => allowed && (!ownerScope || ownerScope.principalId === requestContext.principalId);
  for (const name of ['readDraft', 'cancelTurn', 'settleTurn', 'discard']) {
    await assert.rejects(f.host[name]({ draftId: draft.id, expectedStateVersion: draft.stateVersion, turnId: 'none', candidateHash: null }, other), /denied/);
  }
  const raw = f.options.execution.request;
  f.options.execution.request = async input => { const result = await raw(input); allowed = false; return result; };
  await assert.rejects(f.host.advanceTurn({ draftId: draft.id, expectedStateVersion: draft.stateVersion, turnId: 'revoke', input: 'Inspect' }, context), /denied/);
  assert.equal(f.calls.length, 1);
});

test('AR: a compiled candidate above 256 KiB reaches the guarded HTTP review request', async t => {
  const nodes = Array.from({ length: 125 }, (_, i) => ({
    id: 'step-' + i, kind: 'agent', name: 'Step ' + i, options: {
      description: 'Inspect evidence. '.repeat(55) + i,
      output: { type: 'object', properties: {}, additionalProperties: false },
      next: i === 124 ? 'done' : 'step-' + (i + 1)
    }
  }));
  nodes.push({ id: 'done', kind: 'terminal', name: 'Done', options: { status: 'succeeded' } });
  const f = await setup(t, { useNodeOptionsForNewDrafts: true, budgetPolicy: { maxResponseBytes: 1048576 },
    proposal: { entryNodeId: 'step-0', nodes, edges: [], coverage: [{ intentId: 'goal', status: 'covered', coveredBy: ['step-0'] }] } });
  const requests = [];
  const model = localModel({ provider: 'openai', model: 'fixture', apiKey: 'fixture', fetcher: async (_url, request) => {
    requests.push(request.body);
    return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text',
      text: JSON.stringify({ passed: true, findings: [] }) }] }] });
  } });
  const fixtureRequest = f.options.execution.request;
  const fixtureInput = input => input.prepared || input.stage === 'intent';
  f.options.execution.reportsProviderDispatch = true;
  f.options.execution.request = (input, scope) => {
    if (!fixtureInput(input)) return model.execution.request(input, scope);
    scope.onProviderDispatch('http');
    return fixtureRequest(input, scope);
  };
  f.options.execution.measureRequest = input => fixtureInput(input) ? { actualBytes: Buffer.byteLength(JSON.stringify(input)) } :
    model.execution.measureRequest(input);
  const fixtureSession = f.options.execution.createSession;
  f.options.execution.createSession = async (ports, scope) => {
    const [base, wire] = await Promise.all([fixtureSession(ports, scope), model.execution.createSession(ports, scope)]);
    const run = base.runtime.runAgentTask;
    base.runtime.runAgentTask = (prepared, ctx) => prepared.task.node.id === 'semantic-review' ?
      wire.runtime.runAgentTask(prepared, ctx) : run(prepared, ctx);
    return base;
  };
  f.options.authorization.observeReview = model.observeReview;
  const result = await candidate(f);
  assert.equal(result.status, 'candidate-ready', JSON.stringify(result.diagnostics));
  assert.equal(requests.length, 1);
  const bytes = Buffer.byteLength(requests[0]);
  assert.ok(bytes > 262144 && bytes < 1048576, 'actual HTTP bytes: ' + bytes);
  t.diagnostic(`AR semantic-review HTTP request ${bytes} bytes`);
  assert.match(requests[0], /candidateDiff/);
  assert.equal(result.candidate.manifest.workflowDefinition.nodes.length, 126);
  assert.equal(result.reviewReceipt.qualified, true);
  assert.equal(result.approvalReceipt, null);
});

test('AR: the original Author turn byte reservation rejects oversized wire input before dispatch', async () => {
  const turn = { status: 'running', executionToken: 'fixture',
    budget: newTurnBudget(budgetPolicy({ maxBytes: 100, maxResponseBytes: 40 })) };
  const ports = createTurnPorts({ changeTurn: update => update(turn, {}), signal: new AbortController().signal,
    requestContext: context, track() {}, beforeDispatch() {}, execution: {
      measureRequest: () => ({ actualBytes: 70, object: 'codex-stdin', transport: 'codex-cli' }),
      request: async () => assert.fail('Oversized stdin must not be sent')
    } });
  await assert.rejects(ports.request({}, { stage: 'semantic-review' }), {
    code: 'FKA_BUDGET_EXHAUSTED', size: { stage: 'semantic-review', source: 'host-turn', object: 'codex-stdin',
      transport: 'codex-cli', actualBytes: 70, limitBytes: 60 }
  });
  assert.equal(turn.budget.used.bytes, 0);
  assert.equal(turn.budget.used.requests, 0);
});
