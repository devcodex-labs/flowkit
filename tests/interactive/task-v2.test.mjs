import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,unlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {generateKeyPairSync,sign} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {compileInteractive,createInteractiveCoordinator,createSqliteCheckpointStore,
  createSqliteInteractivePersistence,createInteractiveHostContext,createTrustedInteractiveHost,
  createAgentReceiptStatement,encodeAgentReceiptStatement,start,resume,complete} from '../../src/interactive/index.mjs';
import {prepareStandardSkill,publishStandardSkill} from '../../src/author/standard-artifact.mjs';
import {runApprovedCollectionWorkflow} from '../../src/author/approved-run.mjs';
import {artifactDigest,professionalSkillFileHashes} from '../../src/shared/artifact-identity.mjs';
import {createIndependentAgentAdapter,createApiAgentAdapter} from '../../src/host.mjs';
import {openLocalSkillStore} from '../../src/author/local-skill-store.mjs';
import {prepareProfessionalSkill,publishProfessionalSkill} from '../../src/author/professional-skills.mjs';
import {exportTrust,newExportKey,publicDelivery,readPortableExport} from '../../scripts/local-mcp-artifacts.mjs';
import {createFlowkitHttpHandler} from '../../src/mcp.mjs';

const source=`import {defineWorkflow,node,terminal} from '@devcodex-labs/flowkit/dsl';
export default defineWorkflow({id:'recover-task',name:'Recover task',version:'1.0.0',nodes:[
node('worker',{name:'Worker',description:'Inspect the declared message',
descriptionRefs:[{uri:'notes.md',role:'instruction'}],requiredSkills:[{id:'inspect',version:'1.0.0'}],
inputs:['message','missing'],output:{type:'object',properties:{answer:{type:'string'}}},retries:2,next:'done'}),
terminal('done',{name:'Done',status:'succeeded'})]});`;
const skillDigest=artifactDigest('fixed skill');
const hostProfile={schemaVersion:1,executionModes:['interactive-p0-a'],capabilities:{skillResourceLoading:'supported'}};
async function fixture(t,{maxDispatches=3,maxProviderRequests,deadlineMs=Date.now()+60000,
  activityTimeoutMs,businessDeadlineMs,omitDeadline=false}={}) {
  const dir=await mkdtemp(path.join(tmpdir(),'flowkit-task-recovery-'));
  const file=path.join(dir,'task.workflow.js');
  await writeFile(file,source);await writeFile(path.join(dir,'notes.md'),'original instruction');
  const compiled=await compileInteractive(file,{output:'memory',featureStage:'P0-A',projectRoot:dir});
  assert.deepEqual(compiled.diagnostics,[]);
  const database=path.join(dir,'run.sqlite');
  let store=createSqliteCheckpointStore(database,{namespace:'tasks'});
  let allowed=true,preparations=0,digest=skillDigest;
  const runtime={validateResult:(_schema,value)=>typeof value.answer==='string'?[]:['answer is required'],
    prepareAgentTask:async(task,context)=>{preparations++;return {protocolVersion:2,task,
      descriptionResources:context.descriptionResources,skills:[{logicalId:'inspect',resolvedVersion:'1.0.0',digest}]};},
    authorizeAgentTask:prepared=>allowed && prepared.skills[0].digest===skillDigest};
  const policy={taskPolicy:{projectRoot:dir,hostProfile,maxDispatches,...(omitDeadline?{}:{deadlineMs}),
    ...(maxProviderRequests===undefined?{}:{maxProviderRequests}),
    ...(activityTimeoutMs===undefined?{}:{activityTimeoutMs})},
    ...(businessDeadlineMs===undefined?{}:{businessDeadlineMs})};
  const api=(backend=store)=>createInteractiveCoordinator({store:backend,runtime,policy});
  const opening={programBytes:Buffer.from(compiled.code),programIdentity:compiled.programIdentity,
    startKey:'once',runId:'original-run',state:{message:'hello',secret:'do not disclose'}};
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
  return {dir,file,database,compiled,runtime,policy,api,opening,get store(){return store;},
    restart(){store.close();store=createSqliteCheckpointStore(database,{namespace:'tasks'});},
    allow(value){allowed=value;},digest(value){digest=value;},preparations:()=>preparations};
}
const receipt=(frame,result)=>({runId:frame.runId,requestId:frame.pending.requestId,nodeId:'worker',attempt:frame.pending.attempt,result});

test('an unbounded Task V2 resumes across the former default and persists no artificial timestamp', async t => {
  const f=await fixture(t,{omitDeadline:true});
  const frame=await f.api().start(f.opening);
  assert.equal(Object.hasOwn(frame.pending.preparedTask.task.execution,'deadlineMs'),false);
  assert.equal(Object.hasOwn(f.store.load(frame.runId).taskContext,'deadlineMs'),false);
  const reserved=await f.api().reserveDispatch({runId:frame.runId,requestId:frame.pending.requestId,operationId:'provider-1'});
  assert.deepEqual(reserved,{dispatches:1,providerRequests:1});
  const later=Date.now()+600001;
  f.restart();
  t.mock.method(Date,'now',()=>later);
  assert.equal((await f.api().resume({runId:frame.runId})).status,'waiting');
  assert.equal((await f.api().complete(receipt(frame,{answer:'done'}))).status,'succeeded');
});

test('an expired current Task V2 progresses atomically and an accepted receipt still replays exactly',async t=>{
  let clock=Date.now();
  const f=await fixture(t,{deadlineMs:clock+30000,activityTimeoutMs:5000});
  const frame=await f.api().start(f.opening);
  const submission=receipt(frame,{answer:'late validation'});
  const deadline=frame.pending.preparedTask.task.execution.deadlineMs;
  t.mock.method(Date,'now',()=>clock);
  f.runtime.validateResult=()=>{
    clock=deadline+1;
    return [];
  };
  const out=await f.api().complete(submission);
  assert.equal(out.status,'errored');
  assert.equal(out.terminal.causeCode,'FK_R004');
  assert.equal(Object.hasOwn(out.state,'answer'),false);
  f.restart();
  const duplicate=await f.api().complete(submission);
  assert.equal(duplicate.duplicate,true);
  assert.equal(duplicate.acceptedRevision,out.acceptedRevision);
  assert.equal(duplicate.status,'errored');
});

test('an expired pending Task V2 reaches a durable task-deadline terminal after reopen',async t=>{
  const f=await fixture(t);
  const frame=await f.api().start(f.opening);
  const time=frame.pending.preparedTask.task.execution.deadlineMs+1;
  f.restart();
  let clock=time-5;
  t.mock.method(Date,'now',()=>clock);
  f.runtime.authorizeAgentTask=async()=>{clock=time;return true;};
  const out=await f.api().resume({runId:frame.runId});
  assert.equal(out.status,'errored');
  assert.equal(out.terminal.causeCode,'FK_R004');
  assert.equal(f.store.load(frame.runId).revision,out.revision);
  await assert.rejects(f.api().complete(receipt(frame,{answer:'not committed'})),{code:'FK_I_STALE_RECEIPT'});
});

test('SQLite rechecks the activity deadline inside the receipt transaction',async t=>{
  let clock=Date.now();
  t.mock.method(Date,'now',()=>clock);
  const f=await fixture(t,{omitDeadline:true,activityTimeoutMs:60000});
  const frame=await f.api().start(f.opening);
  const deadline=frame.pending.preparedTask.task.execution.deadlineMs;
  const store={...f.store,compareAndSwap(input) {
    if(input.journalEntry.kind==='receipt-accepted')clock=deadline+1;
    return f.store.compareAndSwap(input);
  }};
  await assert.rejects(f.api(store).complete(receipt(frame,{answer:'expired at commit'})),
    {code:'FK_I_STALE_RECEIPT'});
  const after=f.store.load(frame.runId);
  assert.equal(after.status,'errored');
  assert.equal(after.terminal.causeCode,'FK_R004');
  assert.equal(after.receiptCount,0);
  assert.equal(Object.hasOwn(after.state,'answer'),false);
});

test('durable Human wait and the following legacy Agent outlive an earlier Task V2 window', async t => {
  const dir=await mkdtemp(path.join(tmpdir(),'flowkit-human-activity-'));
  const file=path.join(dir,'mixed.workflow.js'), database=path.join(dir,'run.sqlite');
  await writeFile(file,`import {defineWorkflow,node,human,terminal} from '@devcodex-labs/flowkit/dsl';
export default defineWorkflow({id:'mixed-activity',name:'Mixed activity',version:'1.0.0',nodes:[
node('first',{name:'Prepare',description:'Prepare the review',output:{type:'object'},next:'review'}),
human('review',{name:'Review',onApprove:'legacy',onReject:'first',maxRevisions:1}),
node('legacy',{name:'Legacy',agent:'writer',output:{type:'object'},next:'done'}),
terminal('done',{name:'Done',status:'succeeded'})]});`);
  let persistence=createSqliteInteractivePersistence(database,{namespace:'mixed-activity'});
  t.after(async()=>{persistence.close();await rm(dir,{recursive:true,force:true});});
  const auth=createInteractiveHostContext({namespace:'mixed-activity',subjectId:'fixture',authorize:()=>true,
    authorizeTask:()=>true,authorizeHuman:({reviewDigest})=>({proofId:'fixture-review',evidenceHash:reviewDigest})});
  const bindingManifest={skillResolver:{id:'skill',version:'1',mode:'trusted-read'},
    validateResult:{id:'schema',version:'1',mode:'pure-local'},authorizeAgentTask:{id:'authorize',version:'1',mode:'trusted-read'}};
  const runtime={skillResolver:{...bindingManifest.skillResolver,implementation:()=> 'Use the fixture instructions'},
    validateResult:{...bindingManifest.validateResult,implementation:()=>[]},
    authorizeAgentTask:{...bindingManifest.authorizeAgentTask,implementation:()=>true}};
  const policy={id:'mixed',version:'1',disclosePolicyId:'fixture',capabilityStage:'P0-B',
    canonicalizationVersion:'jcs-rfc8785-v1',bindingManifest,taskPolicy:{projectRoot:dir}};
  const options=()=>({...persistence,auth,policy,startKey:'mixed-start'});
  const compiled=await compileInteractive(file,{featureStage:'P0-B',output:'memory',projectRoot:dir,skillCheck:false});
  assert.deepEqual(compiled.diagnostics,[]);
  const ref=await persistence.programRegistry.putImmutable(Buffer.from(compiled.code),compiled.programIdentity);
  const first=await start(ref,runtime,{},options());
  const submit=(frame,result,extra={})=>complete({kind:frame.pending[0].kind,runId:frame.runId,
    requestId:frame.pending[0].requestId,outcome:'succeeded',result,...extra},runtime,options());
  const review=await submit(first,{});
  assert.equal(review.pending[0].kind,'human');
  persistence.close();
  persistence=createSqliteInteractivePersistence(database,{namespace:'mixed-activity'});
  const late=Date.now()+600001;
  const now=t.mock.method(Date,'now',()=>late);
  try {
    const legacy=await submit(review,{approved:true},{reviewDigest:review.pending[0].task.reviewDigest});
    assert.equal(legacy.pending[0].nodeId,'legacy');
    assert.equal((await submit(legacy,{})).status,'succeeded');
  } finally { now.mock.restore(); }
});

test('restored Task V2 attempts and accepted candidates keep their own activity window', async t => {
  const businessDeadlineMs = Date.now() + 30_000;
  const f = await fixture(t, { activityTimeoutMs: 5000, businessDeadlineMs });
  const first = await f.api().start(f.opening);
  const deadlineOf = frame => frame.pending.preparedTask.task.execution.deadlineMs;
  f.restart();
  assert.equal(deadlineOf(await f.api().resume({ runId: first.runId })), deadlineOf(first));
  assert.equal(f.store.load(first.runId).businessDeadlineMs, businessDeadlineMs);
  const second = await f.api().complete(receipt(first, {}));
  assert.equal(second.pending.attempt, 2);
  assert.ok(deadlineOf(second) > deadlineOf(first));
  assert.ok(deadlineOf(second) < businessDeadlineMs);
  f.runtime.validateResult = () => {
    const accepted = f.store.load(second.runId);
    assert.equal(accepted.candidate.activityDeadlineMs, deadlineOf(second));
    return [];
  };
  assert.equal((await f.api().complete(receipt(second, { answer: 'done' }))).status, 'succeeded');
});

test('Task V2 restores exact Pending, Run, resources, input and budget from SQLite after source removal',async t=>{
  const f=await fixture(t);const waiting=await f.api().start(f.opening);
  assert.equal(waiting.status,'waiting');const before=f.store.load(waiting.runId).taskContext;
  assert.equal(before.dispatches,1);assert.equal(before.deadlineMs,f.policy.taskPolicy.deadlineMs);
  assert.deepEqual(waiting.pending.preparedTask.task.input,{message:'hello'});
  assert.deepEqual(waiting.pending.preparedTask.task.missing,['missing']);
  assert.equal(waiting.pending.preparedTask.descriptionResources[0].content,'original instruction');
  assert.ok(!JSON.stringify(waiting.pending).includes('do not disclose'));
  await unlink(f.file);await writeFile(path.join(f.dir,'notes.md'),'changed latest instruction');f.restart();
  assert.deepEqual(await f.api().resume({runId:waiting.runId}),waiting);
  assert.deepEqual(f.store.load(waiting.runId).taskContext,before);assert.equal(f.preparations(),1);
  const invalid=await f.api().complete(receipt(waiting,{}));
  assert.equal(invalid.status,'waiting');assert.equal(invalid.pending.attempt,2);
  assert.notEqual(invalid.pending.requestId,waiting.pending.requestId);
  assert.equal(invalid.pending.preparedTask.resourceManifest.manifestHash,waiting.pending.preparedTask.resourceManifest.manifestHash);
  assert.equal(invalid.pending.preparedTask.descriptionResources[0].content,'original instruction');
  assert.equal(f.store.load(waiting.runId).taskContext.dispatches,2);
  const submission=receipt(invalid,{answer:'done'});
  assert.equal((await f.api().complete(submission)).status,'succeeded');
  assert.equal((await f.api().complete(submission)).duplicate,true);
  await assert.rejects(f.api().complete({...submission,result:{answer:'different'}}),{code:'FK_I_RECEIPT_CONFLICT'});
});

test('revocation, policy changes and resource drift reject before disclosure or new result commit',async t=>{
  const f=await fixture(t);const waiting=await f.api().start(f.opening);f.allow(false);f.restart();
  for (const method of ['resume','load']) await assert.rejects(f.api()[method]({runId:waiting.runId}),{code:'FK_I_HOST_DENIED'});
  await assert.rejects(f.api().complete(receipt(waiting,{answer:'forbidden'})),{code:'FK_I_HOST_DENIED'});
  assert.equal(f.store.load(waiting.runId).receiptCount,0);f.allow(true);
  await assert.rejects(createInteractiveCoordinator({store:f.store,runtime:f.runtime,policy:{...f.policy,version:'changed'}})
    .resume({runId:waiting.runId}),{code:'FK_I_POLICY_MISMATCH'});
  f.digest(artifactDigest('new latest skill'));
  assert.equal((await f.api().complete(receipt(waiting,{}))).status,'errored');
  assert.equal(f.store.load(waiting.runId).taskContext.dispatches,1);
});

test('restored dispatch budgets never reset and unknown side effects never auto-retry',async t=>{
  const f=await fixture(t,{maxDispatches:1});const waiting=await f.api().start(f.opening);f.restart();
  assert.equal((await f.api().complete(receipt(waiting,{}))).status,'errored');
  assert.equal(f.store.load(waiting.runId).taskContext.dispatches,1);
  const g=await fixture(t);const pending=await g.api().start(g.opening);
  const {result:_,...identity}=receipt(pending,null);
  const stopped=await g.api().complete({...identity,kind:'agent-call-failed',
    failure:{message:'write response lost',code:'network',retryable:true,sideEffectStatus:'unknown'}});
  assert.equal(stopped.status,'errored');assert.equal(g.preparations(),1);
});

test('P0-A Author ships real three-file artifacts and diagrams remain static across independent Runs and restore',async t=>{
  const f=await fixture(t);
  const options={file:f.file,collectionId:'team',skillId:'inspect',name:'inspect',description:'Inspect task',version:'1.0.0',
    hostProfile:{id:'local',digest:artifactDigest('profile')},buildId:'b7',executionMode:'interactive-p0-a',
    safetyPolicies:[],
    professionalSkills:[{nodeId:'worker',id:'inspect',version:'1.0.0',digest:skillDigest}]};
  const {candidate}=await prepareStandardSkill(options);
  assert.deepEqual(Object.keys(candidate.files),['SKILL.md','workflow.js','workflow.mmd']);
  assert.equal(candidate.files['workflow.js'],f.compiled.code);assert.equal(candidate.files['workflow.mmd'],f.compiled.mermaid);
  assert.equal(candidate.manifest.mode,'interactive-p0-a');assert.doesNotMatch(candidate.files['SKILL.md'],/flowkit-workflow-author/);
  let approved=null;const host={async publishAtomically({candidate:value}){approved=value;return value.hash;}};
  const refs={reviewRef:'reviewed',approvalRef:'approved',previousHash:null};await publishStandardSkill(candidate,refs,host);
  await assert.rejects(publishStandardSkill({...candidate,files:{...candidate.files,'workflow.js':'broken'}},refs,host));
  assert.equal(approved.hash,candidate.hash);await writeFile(f.file,'invalid source');
  assert.equal((await prepareStandardSkill(options)).candidate,null);await unlink(f.file);
  for (const [name,body] of Object.entries(candidate.files)) await writeFile(path.join(f.dir,name),body);
  const diagramBefore=artifactDigest(await readFile(path.join(f.dir,'workflow.mmd')));
  for (const runId of ['run-one','run-two']) {
    const pending=await f.api().start({...f.opening,programBytes:await readFile(path.join(f.dir,'workflow.js')),
      startKey:runId,runId,state:{message:runId}});
    const routed=createIndependentAgentAdapter({scope:'tasks',authorize:()=>true,select:({artifactHash,runId,nodeId})=>({
      artifactHash,runId,nodeId,subjectId:'subject-'+runId,sessionId:'session-'+runId,workspaceRef:'work-'+runId,
      permissionRef:'permission-'+runId,runAgentTask:async prepared=>({status:'succeeded',events:[],result:{answer:prepared.task.input.message}})})});
    const output=await routed.runAgentTask(pending.pending.preparedTask);
    assert.equal((await f.api().complete(receipt(pending,output.result))).status,'succeeded');
    routed.releaseRun(candidate.manifest.artifactHash,runId);
    assert.equal((await f.api().resume({runId})).status,'succeeded');
  }
  assert.equal(artifactDigest(await readFile(path.join(f.dir,'workflow.mmd'))),diagramBefore);
  assert.ok(!candidate.files['workflow.mmd'].includes('run-one'));
});

test('Versioned Host exposes pinned Prepared Task with approved callback versions',async t=>{
  const f=await fixture(t);const p=createSqliteInteractivePersistence(path.join(f.dir,'versioned.sqlite'),{namespace:'tasks'});
  try {
  const runtime={},bindingManifest={};
  for (const key of ['validateResult','prepareAgentTask','authorizeAgentTask']) {
    const binding={id:key,version:'1',mode:key==='validateResult'?'pure-local':'trusted-read'};
    bindingManifest[key]=binding;runtime[key]={...binding,implementation:f.runtime[key]};
  }
  const options={...p,policy:{...f.policy,id:'b7',version:'1',bindingManifest,disclosePolicyId:'disclosure',
    capabilityStage:'P0-A',canonicalizationVersion:'jcs-rfc8785-v1'},startKey:'versioned',
    auth:createInteractiveHostContext({namespace:'tasks',subjectId:'local',authorize:()=>true,authorizeTask:()=>true})};
  const ref=await p.programRegistry.putImmutable(Buffer.from(f.compiled.code),f.compiled.programIdentity);
  const waiting=await start(ref,runtime,{message:'versioned'},options);
  assert.equal(waiting.pending[0].task.preparedTask.task.protocolVersion,2);
  assert.deepEqual(await resume(waiting.runId,runtime,options),waiting);
  assert.equal((await complete({kind:'agent',runId:waiting.runId,requestId:waiting.pending[0].requestId,
    outcome:'succeeded',result:{answer:'yes'}},runtime,options)).status,'succeeded');
  } finally {p.close();}
});

test('approved P0-A preserves class Runtime methods while checking sourced pins', async t => {
  const f = await fixture(t);
  const skill = prepareProfessionalSkill({ id: 'team', directory: 'team', name: 'team' }, { id: 'inspect', name: 'inspect',
    version: '1.0.0', description: 'Inspect the message', body: 'Return the inspected message as an answer.' });
  const profile = { id: 'local', digest: artifactDigest('approved-p0-a-profile') };
  const { candidate, diagnostics } = await prepareStandardSkill({ file: f.file, collectionId: 'team', skillId: 'workflow',
    name: 'workflow', description: 'Inspect the message', version: '1.0.0', hostProfile: profile, buildId: 'approved-p0-a',
    executionMode: 'interactive-p0-a', safetyPolicies: [],
    professionalSkills: [{ nodeId: 'worker', id: 'inspect', version: '1.0.0', digest: skill.manifest.digest, source: 'collection:team' }] });
  assert.ok(candidate, JSON.stringify(diagnostics));
  await writeFile(path.join(f.dir, 'workflow.js'), candidate.files['workflow.js']);
  const catalog = openLocalSkillStore(path.join(f.dir, 'catalog.sqlite'), () => true);
  try {
    const approval = { reviewRef: 'review', approvalRef: 'approval', previousHash: null };
    await publishStandardSkill(candidate, approval, catalog);
    class Runtime {
      #digest = skill.manifest.digest;
      async prepareAgentTask(task, context) {
        assert.equal(this.#digest, skill.manifest.digest);
        return { protocolVersion: 2, task, descriptionResources: context.descriptionResources, skills: [] };
      }
      authorizeAgentTask(prepared) { return prepared.skills[0].digest === this.#digest; }
      validateResult(_schema, result) { return result.digest === this.#digest ? [] : ['wrong result']; }
    }
    const runtime = Object.freeze(new Runtime());
    let granted = true;
    const host = { runtime, hostProfile: profile, authorizeExecution: () => granted,
      resolveApplicableSafetyPolicies: () => [], resolveRunProfessionalSkill(pin) {
        return { authorized: true, source: pin.source, candidate: skill };
      }, interactive: { store: f.store, policy: f.policy, startKey: 'approved-p0-a' } };
    const target = { collectionId: 'team', skillId: 'workflow', candidateHash: candidate.hash, skillDirectory: f.dir, executionRef: 'run' };
    const waiting = await runApprovedCollectionWorkflow(catalog, target, host, { message: 'pinned' });
    assert.equal(waiting.status, 'waiting', JSON.stringify(waiting));
    assert.equal(waiting.pending.preparedTask.skills[0].digest, skill.manifest.digest);
    granted = false;
    await assert.rejects(runApprovedCollectionWorkflow(catalog, target, host), /Host denied/);
  } finally { catalog.close(); }
});

function approvedP2Host(persistence, createAuth, hostProfile, taskPolicy, authorizeExecution, resolveRunProfessionalSkill) {
  class Binding {
    #implementation;
    constructor(id, mode, implementation) {
      this.id = id; this.version = '1'; this.mode = mode; this.#implementation = implementation;
      Object.freeze(this);
    }
    implementation(...args) { return this.#implementation(...args); }
  }
  class Runtime {
    #prepare = new Binding('prepare', 'trusted-read', (task, context) => ({ protocolVersion: 2, task,
      descriptionResources: context.descriptionResources, skills: [] }));
    validateResult = new Binding('validate', 'pure-local', (_schema, result) => typeof result.answer === 'string' ? [] : ['answer required']);
    get prepareAgentTask() { return this.#prepare; }
    authorizeAgentTask = new Binding('authorize', 'trusted-read', () => true);
  }
  const runtime = Object.freeze(new Runtime());
  const bindingManifest = Object.fromEntries(['validateResult', 'prepareAgentTask', 'authorizeAgentTask'].map(key => {
    const { id, version, mode } = runtime[key];
    return [key, { id, version, mode }];
  }));
  return { hostProfile, authorizeExecution, resolveApplicableSafetyPolicies: () => [], resolveRunProfessionalSkill, runtime, interactive: {
    ...persistence, startKey: 'signed-p2',
    auth: createAuth({ namespace: 'tasks', subjectId: 'local', authorize: () => true, authorizeTask: () => true }),
    policy: { id: 'signed-p2', version: '1', bindingManifest, disclosePolicyId: 'local', capabilityStage: 'P2',
      canonicalizationVersion: 'jcs-rfc8785-v1', taskPolicy },
  } };
}

test('public Host starts a signed P2 Program and restores the exact authorized Skill after process exit', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'flowkit-approved-p2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'task.workflow.js');
  await writeFile(file, source.replace("descriptionRefs:[{uri:'notes.md',role:'instruction'}],", ''));
  const skill = prepareProfessionalSkill({ id: 'team', directory: 'team', name: 'team' }, { id: 'inspect', name: 'inspect',
    version: '1.0.0', description: 'Inspect the declared message', body: 'Return the inspected message as an answer.' });
  const profile = { id: 'local', digest: artifactDigest('signed-p2-profile') };
  const taskPolicy = { projectRoot: dir, hostProfile: { ...hostProfile, executionModes: ['interactive-p2'] },
    maxDispatches: 3, deadlineMs: Date.now() + 60000 };
  const compiled = await prepareStandardSkill({ file, collectionId: 'team', skillId: 'workflow', name: 'workflow',
    description: 'Inspect the message', version: '1.0.0', hostProfile: profile, buildId: 'signed-p2', executionMode: 'interactive-p2',
    safetyPolicies: [],
    professionalSkills: [{ nodeId: 'worker', id: 'inspect', version: '1.0.0', digest: skill.manifest.digest, source: 'collection:team' }] });
  assert.ok(compiled.candidate, JSON.stringify(compiled.diagnostics));
  const key = newExportKey();
  const files = publicDelivery(compiled.candidate, key);
  const { candidate } = readPortableExport(files, exportTrust([key.publicKey]));
  assert.equal(candidate?.hash, compiled.candidate.hash);
  const { collectionId, skillId } = candidate.manifest;
  const target = { collectionId, skillId, candidateHash: candidate.hash, skillDirectory: dir, executionRef: 'approved-run' };
  const approval = { reviewRef: 'review', approvalRef: 'approval', previousHash: null };
  const catalogFile = path.join(dir, 'catalog.sqlite'), runFile = path.join(dir, 'run.sqlite');
  const catalog = openLocalSkillStore(catalogFile, () => true);
  try {
    await publishProfessionalSkill(skill, approval, catalog);
    await publishStandardSkill(candidate, approval, catalog);
  } finally { catalog.close(); }
  await writeFile(path.join(dir, 'workflow.js'), files['workflow.js']);
  const startup = `import {runApprovedCollectionWorkflow} from '@devcodex-labs/flowkit/host';
import {createSqliteInteractivePersistence,createInteractiveHostContext} from '@devcodex-labs/flowkit/interactive';
import {openLocalSkillStore} from ${JSON.stringify(new URL('../../src/author/local-skill-store.mjs', import.meta.url).href)};
const host = ${approvedP2Host.toString()};
const [catalogFile, runFile, target, profile, taskPolicy] = JSON.parse(process.argv[1]);
const catalog = openLocalSkillStore(catalogFile, () => true);
const persistence = createSqliteInteractivePersistence(runFile, {namespace:'tasks'});
try {
  const frame = await runApprovedCollectionWorkflow(catalog, target,
    host(persistence, createInteractiveHostContext, profile, taskPolicy, () => true), {message:'pinned'});
  console.log(JSON.stringify(frame));
} finally { catalog.close(); persistence.close(); }`;
  const waiting = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', startup,
    JSON.stringify([catalogFile, runFile, target, profile, taskPolicy])], { encoding: 'utf8', timeout: 20000 }));
  assert.equal(waiting.status, 'waiting');
  const [pending] = waiting.pending;
  assert.equal(pending.task.preparedTask.skills[0].digest, skill.manifest.digest);
  assert.equal(pending.task.preparedTask.skills[0].files['SKILL.md'], skill.files['SKILL.md']);
  await unlink(file);
  await unlink(path.join(dir, 'workflow.js'));

  const [{ bindApprovedInteractiveWorkflow }, interactive] = await Promise.all([
    import('@devcodex-labs/flowkit/host'), import('@devcodex-labs/flowkit/interactive'),
  ]);
  const reopened = openLocalSkillStore(catalogFile, () => true);
  const persistence = interactive.createSqliteInteractivePersistence(runFile, { namespace: 'tasks' });
  const clients = [];
  let server;
  try {
    let executionAllowed = true, skillAllowed = true;
    const host = approvedP2Host(persistence, interactive.createInteractiveHostContext, profile, taskPolicy, () => executionAllowed,
      pin => ({ authorized: skillAllowed, source: pin.source, candidate: reopened.readProfessionalVersion(collectionId, pin.id, pin.version) }));
    const bound = await bindApprovedInteractiveWorkflow(reopened, target, host);
    const submission = { kind: 'agent', runId: waiting.runId, requestId: pending.requestId, outcome: 'succeeded', result: { answer: 'pinned' } };
    assert.deepEqual(await interactive.resume(waiting.runId, bound.runtime, bound.options), waiting);
    let resumeCalls = 0;
    server = createServer(createFlowkitHttpHandler(request => {
      const subject = request.headers.authorization;
      if (!['operator', 'other-operator', 'no-run-binding'].includes(subject)) return null;
      return { namespace: 'tasks', collectionIds: [collectionId],
        requestContext: { namespace: 'tasks', principalId: subject, workspaceId: 'controlled-project',
          sessionId: subject, authorizationSnapshotRef: 'current-grants', authorizedCollections: [collectionId] },
        authorize: () => subject !== 'other-operator',
        ...(subject === 'no-run-binding' ? {} : { async resumeWorkflow(scope) {
          assert.equal(scope.requestContext.principalId, 'operator');
          if (scope.runId !== waiting.runId || scope.candidateHash !== candidate.hash ||
              scope.skillId !== skillId || scope.executionRef !== target.executionRef) throw new Error('Mismatched approved Run');
          resumeCalls++;
          return interactive.resume(scope.runId, bound.runtime, { ...bound.options, signal: scope.signal });
        } }) };
    }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    for (const subject of ['operator', 'other-operator', 'no-run-binding']) {
      const client = new Client({ name: subject, version: '1' });
      clients.push(client);
      await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + server.address().port + '/mcp'), {
        requestInit: { headers: { authorization: subject } }
      }));
    }
    const runInput = { collectionId, skillId, candidateHash: candidate.hash, runId: waiting.runId, executionRef: target.executionRef };
    const resumeTool = (client, input = runInput) => client.callTool({ name: 'flowkit_resume_workflow_run', arguments: input });
    assert.ok(!(await clients[2].listTools()).tools.some(tool => tool.name === 'flowkit_resume_workflow_run'));
    assert.equal((await resumeTool(clients[1])).isError, true);
    assert.equal((await resumeTool(clients[0], { ...runInput, candidateHash: artifactDigest('other-version') })).isError, true);
    assert.equal(resumeCalls, 0);
    const waitingReply = await resumeTool(clients[0]);
    assert.equal(waitingReply.isError, undefined, JSON.stringify(waitingReply));
    assert.deepEqual(JSON.parse(waitingReply.content[0].text), waiting);
    executionAllowed = false;
    await assert.rejects(interactive.resume(waiting.runId, bound.runtime, bound.options), { code: 'FK_I_HOST_DENIED' });
    assert.equal((await resumeTool(clients[0])).isError, true);
    executionAllowed = true;
    skillAllowed = false;
    await assert.rejects(interactive.resume(waiting.runId, bound.runtime, bound.options), { code: 'FK_I_HOST_DENIED' });
    await assert.rejects(interactive.reserveInteractiveDispatch({ runId: waiting.runId, requestId: pending.requestId, operationId: 'denied' },
      bound.runtime, bound.options), { code: 'FK_I_HOST_DENIED' });
    await assert.rejects(interactive.complete(submission, bound.runtime, bound.options), { code: 'FK_I_HOST_DENIED' });
    assert.equal(await persistence.store.loadReceipt(waiting.runId, pending.requestId), null);
    skillAllowed = true;
    const final = await interactive.complete(submission, bound.runtime, bound.options);
    assert.equal(final.status, 'succeeded');
    const finalizedReply = await resumeTool(clients[0]);
    assert.equal(finalizedReply.isError, undefined, JSON.stringify(finalizedReply));
    const finalized = JSON.parse(finalizedReply.content[0].text);
    assert.equal(finalized.status, 'succeeded');
    assert.equal(finalized.runId, waiting.runId);
    assert.equal(finalized.revision, final.revision);
    assert.equal((await interactive.complete(submission, bound.runtime, bound.options)).acknowledgement.repeated, true);
  } finally {
    for (const client of clients) await client.close();
    if (server) await new Promise(resolve => server.close(resolve));
    persistence.close(); reopened.close();
  }
});

test('Trusted Host signs Task V2 receipts and rechecks authorization before model disclosure',async t=>{
  const f=await fixture(t);const keys=generateKeyPairSync('ed25519');
  const host=createTrustedInteractiveHost({store:f.store,runtime:f.runtime,policy:f.policy,
    trustedPublicKeys:{local:keys.publicKey},trustedArtifacts:[f.compiled.programIdentity.artifactHash],
    allowedInputKeys:['message','missing'],disclosurePolicyId:'allow-task',authorizeDisclosure:()=>true});
  const waiting=await host.start(f.opening);
  const task=await host.getPublicAgentTask({runId:waiting.runId});
  assert.equal(task.preparedTask.task.run.runId,waiting.runId);
  f.allow(false);await assert.rejects(host.getPublicAgentTask({runId:waiting.runId}),{code:'FK_I_HOST_DENIED'});f.allow(true);
  const value=receipt(waiting,{answer:'signed'});value.kind='agent-result';
  const issuedAt=Date.now();
  const statement=createAgentReceiptStatement({run:f.store.load(waiting.runId),receipt:value,keyId:'local',
    proofId:'proof-b7',issuedAt,expiresAt:issuedAt+60000});
  const attestation={statement,signature:sign(null,encodeAgentReceiptStatement(statement),keys.privateKey).toString('base64url')};
  assert.equal((await host.accept({receipt:value,attestation})).status,'succeeded');
});

test('original absolute deadline remains expired after reopening the database',async t=>{
  const f=await fixture(t,{deadlineMs:Date.now()+2000});const waiting=await f.api().start(f.opening);
  const original=f.store.load(waiting.runId).taskContext.deadlineMs;
  await delay(Math.max(1,original-Date.now()+30));f.restart();
  const expired=await f.api().resume({runId:waiting.runId});
  assert.equal(expired.status,'errored');
  assert.equal(expired.terminal.causeCode,'FK_R004');
  assert.equal(f.store.load(waiting.runId).taskContext.deadlineMs,original);
  assert.equal(f.store.load(waiting.runId).receiptCount,0);
});

test('API continuation reservations persist across restart and reject calls beyond the original Run budget',async t=>{
  const f=await fixture(t,{maxDispatches:1,maxProviderRequests:2});
  const files={'SKILL.md':'Inspect the declared inputs.'};
  const digest=artifactDigest(JSON.stringify(professionalSkillFileHashes(files)));
  f.runtime.prepareAgentTask=(task,context)=>({protocolVersion:2,task,descriptionResources:context.descriptionResources,
    skills:[{logicalId:'inspect',resolvedVersion:'1.0.0',digest,files}]});
  f.runtime.authorizeAgentTask=prepared=>prepared.skills[0].digest===digest;
  const waiting=await f.api().start(f.opening);
  let requests=0;
  const adapter=createApiAgentAdapter({scope:'tasks',model:'local-protocol-fixture',authorizeTool:()=>true,
    tools:[{name:'inspect',description:'Read pinned resource',sideEffect:'read',parameters:{type:'object'},validate:()=>[],execute:async()=>({ok:true})}],
    request:async()=>Response.json({id:'response-'+ ++requests,status:'completed',output:requests===1 ?
      [{type:'function_call',name:'inspect',call_id:'call',arguments:'{}'}] :
      [{type:'message',content:[{type:'output_text',text:'{"answer":"api"}'}]}]})});
  const result=await adapter.runAgentTask(waiting.pending.preparedTask,{budget:{check(){},dispatchProvider:reservation=>f.api().reserveDispatch({
    runId:waiting.runId,requestId:waiting.pending.requestId,...reservation})}});
  assert.equal(result.status,'succeeded',JSON.stringify(result));assert.equal(requests,2);f.restart();
  assert.equal(f.store.load(waiting.runId).taskContext.dispatches,1);
  assert.equal(f.store.load(waiting.runId).taskContext.providerRequests,2);
  const id={runId:waiting.runId,requestId:waiting.pending.requestId};
  assert.equal((await f.api().reserveDispatch({...id,operationId:`${id.requestId}:provider:1`})).providerRequests,2);
  await assert.rejects(f.api().reserveDispatch({...id,operationId:'new-provider-call'}),error=>error.kind==='provider-request-limit');
  assert.equal((await f.api().complete(receipt(waiting,result.result))).status,'succeeded');
});

test('P0-A declared inputs distinguish JSON null from missing and never retain caller or public-frame mutations',async t=>{
  const f=await fixture(t);const initial={message:{explicit:null,nested:{value:'before'}}};
  const opening=f.api().start({...f.opening,state:initial});initial.message.nested.value='after';
  const waiting=await opening;
  assert.deepEqual(waiting.pending.input,{message:{explicit:null,nested:{value:'before'}}});
  assert.deepEqual(waiting.pending.missing,['missing']);
  waiting.pending.preparedTask.task.input.message.nested.value='public mutation';
  assert.equal((await f.api().load({runId:waiting.runId})).pending.preparedTask.task.input.message.nested.value,'before');
  await assert.rejects(f.api().start({...f.opening,startKey:'invalid',runId:'invalid',state:{message:()=>{}}}));
  assert.equal(f.store.load('invalid'),null);
});

test('P0-A condition diagrams match both terminals and a diagram failure preserves the old approved Program',async t=>{
  const f=await fixture(t);
  const text=source.replace('defineWorkflow,node,terminal','defineWorkflow,node,condition,terminal')
    .replace('nodes:[',"nodes:[condition('gate',{name:'Gate',branches:[{when:'ready',next:'worker'},{when:'true',next:'failed'}]}),")
    .replace("terminal('done',{name:'Done',status:'succeeded'})","terminal('done',{name:'Done',status:'succeeded'}),terminal('failed',{name:'Failed',status:'failed'})");
  await writeFile(f.file,text);
  const options={file:f.file,collectionId:'team',skillId:'workflow',name:'condition-flow',description:'Condition fixture',
    version:'1.0.0',hostProfile:{id:'local',digest:artifactDigest('host')},buildId:'final',executionMode:'interactive-p0-a',
    safetyPolicies:[],
    professionalSkills:[{nodeId:'worker',id:'inspect',version:'1.0.0',digest:skillDigest}]};
  const candidate=(await prepareStandardSkill(options)).candidate;
  assert.match(candidate.files['workflow.mmd'],/Gate[\s\S]*Worker[\s\S]*Done[\s\S]*Failed/);
  const compiled=await compileInteractive(f.file,{output:'memory',featureStage:'P0-A'});
  for(const ready of [true,false]) {
    const frame=await f.api().start({...f.opening,programBytes:Buffer.from(compiled.code),programIdentity:compiled.programIdentity,
      startKey:String(ready),runId:String(ready),state:{ready,message:'private input'}});
    assert.equal(frame.status,ready?'waiting':'failed');
    if(ready)assert.equal((await f.api().complete(receipt(frame,{answer:'yes'}))).status,'succeeded');
  }
  const store=openLocalSkillStore(path.join(f.dir,'publish.sqlite'),()=>true);
  try {
    await publishStandardSkill(candidate,{reviewRef:'review',approvalRef:'approval',previousHash:null},store);
    await writeFile(f.file,text.replace("node('worker'","node('a-1'").replace("next:'worker'","next:'a-1'")
      .replaceAll("'done'","'a1'"));
    const failed=await prepareStandardSkill({...options,version:'2.0.0',professionalSkills:[{nodeId:'a-1',id:'inspect',version:'1.0.0',digest:skillDigest}]});
    assert.equal(failed.candidate,null);assert.ok(failed.diagnostics.some(item=>item.code==='FK_C090'));
    assert.equal(store.readActive('team','workflow').hash,candidate.hash);
  } finally {store.close();}
  await unlink(f.file);f.restart();
  assert.equal((await f.api().resume({runId:'true'})).status,'succeeded');
  assert.equal((await f.api().resume({runId:'false'})).status,'failed');
  assert.ok(!candidate.files['workflow.mmd'].includes('private input'));
});
