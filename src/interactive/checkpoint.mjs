import {MAX_CHECKPOINT_BYTES,assertSHA256,canonicalBytes,sha256Bytes} from './canonical.mjs';
import { isInteractiveStage, hasStepFrame, isHumanProof, parallelPendingEntries } from './protocol.mjs';

const finished=new Set(['succeeded','failed','errored','cancelled']);
const phases=new Set(['enter','prepare','dispatch-ready','awaiting','validate','commit','route','finished']);
const hash=value=>sha256Bytes(canonicalBytes(value));
const invalid=()=>Object.assign(new Error('FK_I_INVALID_CHECKPOINT: invalid R5 checkpoint'),{code:'FK_I_INVALID_CHECKPOINT'});
const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const text=value=>typeof value==='string' && value.length>0;
const count=value=>Number.isSafeInteger(value) && value>=0;
const keys=(value,required,optional=[])=>object(value) && required.every(key=>Object.hasOwn(value,key))
  && Object.keys(value).every(key=>required.includes(key)||optional.includes(key));

export function checkpointPolicy(policy,policyHash) {
  return {
    id:policy.id??'flowkit-host',version:policy.version??'1',policyHash,
    bindingManifestHash:hash(policy.bindingManifest??{}),
    ...(policy.skillManifestHash ? {skillManifestHash:policy.skillManifestHash} : {}),
  };
}

function encodePending(task,activation,revision) {
  const {requestId,nodeId,kind,attempt,name,instruction,input,missing,resultSchema,reasons,overview,preparedTask}=task;
  const publicTask=kind==='agent'
    ? {name,instruction,input,missing,resultSchema,reasons,...(overview?{overview}:{}),
      ...(preparedTask?{preparedTask}:{})}
    : task.task;
  return {requestId,nodeId,kind,attempt,name,activation,
    issuedRevision:task.issuedRevision??revision,intent:'execute',internalPayload:{},publicTask};
}

function pendingFromExecution(cp) {
  if (cp.parallel) {
    return parallelPendingEntries(cp.parallel).map(({pending,activation})=>encodePending(pending,activation,cp.revision));
  }
  const task=cp.pending??cp.prepared;
  return task?[encodePending(task,cp.controlStack.at(-1).activation,cp.revision)]:[];
}

/** The Coordinator's execution view is transient. Stores serialize this R5 envelope. */
export function encodeCheckpoint(cp) {
  const phase=finished.has(cp.status)?'finished':cp.phase;
  const {namespace,runId,startKey,startIntentHash,revision,status,program,policyIdentity,state}=cp;
  const receivedSubmission=phase==='validate' ? cp.receivedSubmission : null;
  const candidate=cp.candidate?.submissionKind===cp.candidate?.kind+'-result' && object(cp.candidate?.result)
    ? {kind:cp.candidate.kind,requestId:cp.candidate.requestId,result:cp.candidate.result} : null;
  const causeCode=cp.terminal?.causeCode ?? (
    cp.pauseReason==='skill-temporary'?'FK_I_TEMPORARY_SKILL':
      cp.pauseReason==='reconciliation'?'FK_I_RECONCILIATION_PENDING':undefined);
  return {
    schemaVersion:1,protocolVersion:1,namespace,runId,startKey,startIntentHash,revision,status,program,
    programRef:{namespace,artifactHash:program.artifactHash,programId:program.workflowId},
    policyIdentity,
    execution:{blockId:cp.blockId,phase,activationSeq:cp.activationSeq,agentStepCounter:cp.agentStepCounter??cp.activationSeq,
      controlStack:phase==='finished'?[]:cp.controlStack,contextError:cp.contextError??null,
      ...(cp.businessDeadlineMs===undefined?{}:{businessDeadlineMs:cp.businessDeadlineMs}),
      ...(cp.userPause?{userPause:cp.userPause}:{}),
      ...(cp.candidate?.activityDeadlineMs===undefined?{}:{activityDeadlineMs:cp.candidate.activityDeadlineMs}),
      ...(cp.taskContext?{taskContext:cp.taskContext}:{}),
      ...(cp.regionCounters?{regionCounters:cp.regionCounters}:{}),
      ...(phase!=='finished'&&cp.skillSnapshot?{skillSnapshot:cp.skillSnapshot}:{}),
      ...(phase!=='finished'&&cp.parallel?{parallel:cp.parallel}:{}),
      ...(cp.cancelledRequests?.length?{cancelledRequests:cp.cancelledRequests}:{}),
      ...(cp.unavailableParallelKeys?.length?{unavailableParallelKeys:cp.unavailableParallelKeys}:{})},
    state,candidate,receivedSubmission,pending:pendingFromExecution(cp),inFlightOperations:[],
    ...(cp.publicOutput===undefined?{}:{publicOutput:cp.publicOutput,outputContractDigest:cp.outputContractDigest}),
    terminal:status==='succeeded'||status==='failed'?cp.terminal:null,
    lastTransitionId:cp.lastTransitionId??null,
    limits:{stageCount:cp.stageCount??0,receiptCount:cp.receiptCount??0,bytes:MAX_CHECKPOINT_BYTES},
    ...(causeCode?{causeCode}:{}),
  };
}

function validSubflows(group,revision,depth=0) {
  if (!group.structured) return !group.lanes.some(lane=>lane.scope);
  if (depth>8 || group.lanes.length<2 || group.lanes.length>16) return false;
  return group.lanes.every(lane=>{
    const scope=lane.scope;
    if (!scope) return lane.status!=='ready';
    if (!object(scope) || !['ready','cancelled'].includes(lane.status)
      || !text(scope.blockId) || !phases.has(scope.phase) || !scope.blockId.endsWith('::'+scope.phase)
      || !object(scope.state) || !Array.isArray(scope.controlStack) || scope.controlStack.length>1
      || !['running','waiting'].includes(scope.status)) return false;
    if (scope.parallel && (scope.phase!=='route' || !Array.isArray(scope.parallel.lanes)
      || scope.blockId!==scope.parallel.nodeId+'::route' || !validSubflows(scope.parallel,revision,depth+1))) return false;
    const task=scope.pending;
    if (!task) return scope.phase!=='awaiting';
    const frame=scope.controlStack.at(-1);
    return scope.phase==='awaiting' && scope.status==='waiting' && text(task.requestId)
      && count(task.issuedRevision) && task.issuedRevision<=revision && hasStepFrame(task.kind)
      && task.nodeId===frame?.nodeId && task.attempt===frame?.attempt;
  });
}

export function decodeCheckpoint(cp) {
  if (!keys(cp,['schemaVersion','protocolVersion','namespace','runId','startKey','startIntentHash',
    'revision','status','program','programRef','policyIdentity','execution','state','candidate',
    'receivedSubmission','pending','inFlightOperations','terminal','lastTransitionId','limits'],
    ['causeCode','publicOutput','outputContractDigest'])
    || cp.schemaVersion!==1 || cp.protocolVersion!==1
    || ![cp.namespace,cp.runId,cp.startKey].every(text) || !count(cp.revision) || !object(cp.state)
    || !keys(cp.programRef,['namespace','artifactHash','programId'])
    || !keys(cp.program,['artifactHash','sourceHash','graphStructureHash','workflowId','workflowVersion','compilerVersion','programAbiVersion',
      'semanticsVersion','checkpointSchemaVersion','canonicalizationVersion','implementedStage'])
    || ![cp.program.workflowId,cp.program.workflowVersion,cp.program.compilerVersion].every(text)
    || cp.program.programAbiVersion!==1 || cp.program.checkpointSchemaVersion!==1
    || cp.program.semanticsVersion!=='interactive-state-machine-v1' || !isInteractiveStage(cp.program.implementedStage)
    || cp.program.canonicalizationVersion!=='jcs-rfc8785-v1' || cp.programRef.namespace!==cp.namespace
    || cp.programRef.artifactHash!==cp.program.artifactHash || cp.programRef.programId!==cp.program.workflowId
    || !keys(cp.policyIdentity,['id','version','policyHash','bindingManifestHash'],['skillManifestHash'])
    || ![cp.policyIdentity.id,cp.policyIdentity.version].every(text)
    || !keys(cp.execution,['blockId','phase','activationSeq','agentStepCounter','controlStack','contextError'],
      ['taskContext','regionCounters','skillSnapshot','parallel','cancelledRequests','unavailableParallelKeys','businessDeadlineMs','activityDeadlineMs','userPause'])
    || !text(cp.execution.blockId) || !phases.has(cp.execution.phase)
    || !count(cp.execution.activationSeq) || !count(cp.execution.agentStepCounter)
    || cp.execution.agentStepCounter>cp.execution.activationSeq
    || !Array.isArray(cp.execution.controlStack)
    || !keys(cp.limits,['stageCount','receiptCount','bytes'])
    || !count(cp.limits.stageCount) || !count(cp.limits.receiptCount)
    || cp.limits.stageCount>cp.revision || cp.limits.receiptCount>cp.revision
    || cp.limits.bytes!==MAX_CHECKPOINT_BYTES
    || !Array.isArray(cp.pending)
    || !Array.isArray(cp.inFlightOperations) || cp.inFlightOperations.length) throw invalid();

  const {namespace,runId,startKey,startIntentHash,revision,status,program,policyIdentity,execution,state,
    receivedSubmission,lastTransitionId}=cp;
  const {phase,blockId,controlStack,activationSeq,agentStepCounter,contextError}=execution;
  const parallel=execution.parallel;
  if (execution.userPause!==undefined && (!keys(execution.userPause,['revision'],['resumed'])
    || !count(execution.userPause.revision) || execution.userPause.revision<1 || execution.userPause.revision>revision
    || execution.userPause.resumed!==undefined && (execution.userPause.resumed!==true || execution.userPause.revision===revision))) throw invalid();
  if (execution.unavailableParallelKeys!==undefined && (!Array.isArray(execution.unavailableParallelKeys)
    || execution.unavailableParallelKeys.some(key=>!text(key))
    || new Set(execution.unavailableParallelKeys).size!==execution.unavailableParallelKeys.length)) throw invalid();
  if (execution.cancelledRequests!==undefined && (!Array.isArray(execution.cancelledRequests)
    || execution.cancelledRequests.some(id=>!text(id)) || new Set(execution.cancelledRequests).size!==execution.cancelledRequests.length)) {
    throw invalid();
  }
  if (parallel!==undefined) {
    if (phase!=='route' || !object(parallel) || !text(parallel.nodeId) || blockId!==parallel.nodeId+'::route'
      || !Array.isArray(parallel.lanes) || parallel.lanes.length<2 || parallel.lanes.length>500
      || new Set(parallel.lanes.map(lane=>lane?.nodeId)).size!==parallel.lanes.length
      || controlStack.length!==0 || !['running','waiting','paused'].includes(status)
      || parallel.lanes.some(lane=>!object(lane)||!text(lane.nodeId)||!count(lane.activation)||lane.activation<1
        || lane.activation>activationSeq||!count(lane.attempt)||lane.attempt<1
        || !['ready','pending','succeeded','failed','errored','cancelled'].includes(lane.status)
        || (lane.status==='pending')!==object(lane.pending)
        || lane.pending&&(lane.pending.nodeId!==lane.nodeId || lane.pending.attempt!==lane.attempt
          || !text(lane.pending.requestId) || !count(lane.pending.issuedRevision)
          || lane.pending.issuedRevision>revision || !hasStepFrame(lane.pending.kind)))
      || !validSubflows(parallel,revision)
      || (status==='waiting')!==(cp.pending.length>0)
      || hash(pendingFromExecution({parallel,revision}))!==hash(cp.pending)) throw invalid();
  }
  if (execution.regionCounters!==undefined && (!object(execution.regionCounters)
    || Object.keys(execution.regionCounters).length>500
    || Object.values(execution.regionCounters).some(value=>!count(value) || value===0))) throw invalid();
  const skillSnapshot=execution.skillSnapshot;
  if (skillSnapshot!==undefined && (!keys(skillSnapshot,['activation','nodeId','instruction'])
    || controlStack.at(-1)?.kind!=='agent' || skillSnapshot.activation!==controlStack.at(-1).activation
    || skillSnapshot.nodeId!==controlStack.at(-1).nodeId || !text(skillSnapshot.instruction)
    || skillSnapshot.instruction.length>128*1024)) throw invalid();
  if (execution.businessDeadlineMs!==undefined &&
      (!Number.isSafeInteger(execution.businessDeadlineMs) || execution.businessDeadlineMs<1)) throw invalid();
  if (execution.activityDeadlineMs!==undefined &&
      (!Number.isSafeInteger(execution.activityDeadlineMs) || execution.activityDeadlineMs<1 ||
       !['validate','commit'].includes(phase))) throw invalid();
  if (execution.taskContext && (!object(execution.taskContext) || !count(execution.taskContext.dispatches) ||
    execution.taskContext.deadlineMs!==undefined && (!Number.isSafeInteger(execution.taskContext.deadlineMs) || execution.taskContext.deadlineMs < 1) ||
    execution.taskContext.deadlineScope!==undefined && execution.taskContext.deadlineScope!=='activity' ||
    execution.taskContext.providerRequests!==undefined && !count(execution.taskContext.providerRequests) ||
    execution.taskContext.reservations && (!Array.isArray(execution.taskContext.reservations) ||
      execution.taskContext.reservations.length>(execution.taskContext.providerRequests??0) ||
      new Set(execution.taskContext.reservations).size!==execution.taskContext.reservations.length ||
      execution.taskContext.reservations.some(value=>!/^sha256:[0-9a-f]{64}$/.test(value))) ||
    execution.taskContext.active && (!text(execution.taskContext.active.activationId) ||
      execution.taskContext.active.prepared?.protocolVersion !== 2))) throw invalid();
  const hasPending=!parallel&&(status==='waiting'||phase==='dispatch-ready');
  if (Object.hasOwn(cp,'publicOutput')!==Object.hasOwn(cp,'outputContractDigest')
    || (Object.hasOwn(cp,'publicOutput') && (status!=='succeeded' || !object(cp.publicOutput)
      || !/^sha256:[0-9a-f]{64}$/.test(cp.outputContractDigest)))) throw invalid();
  if ((!finished.has(status) && !['waiting','paused','running'].includes(status))
    || (phase==='finished')!==finished.has(status) || (!parallel&&(phase==='awaiting')!==(status==='waiting'))
    || (!parallel&&cp.pending.length!==(hasPending?1:0)) || (phase==='validate')!==(receivedSubmission!==null)
    || (phase!=='finished' && !blockId.endsWith('::'+phase))
    || (cp.terminal!==null)!==['succeeded','failed'].includes(status)
    || (cp.terminal!==null && (!keys(cp.terminal,['status','nodeId']) || cp.terminal.status!==status
      || !text(cp.terminal.nodeId)))) throw invalid();

  for (const digest of [startIntentHash,program.sourceHash,program.graphStructureHash,program.artifactHash,policyIdentity.policyHash,
    policyIdentity.bindingManifestHash,...(policyIdentity.skillManifestHash?[policyIdentity.skillManifestHash]:[]),
    ...(lastTransitionId===null?[]:[lastTransitionId])]) assertSHA256(digest);
  let pending=null;
  if (hasPending) {
    const task=cp.pending[0];
    if (!keys(task,['requestId','nodeId','kind','activation','attempt','issuedRevision','intent','name','internalPayload','publicTask'])
      || ![task.requestId,task.nodeId,task.name].every(text) || !hasStepFrame(task.kind) || task.intent!=='execute'
      || task.kind!==controlStack.at(-1)?.kind
      || !count(task.issuedRevision) || task.issuedRevision>revision
      || task.activation!==controlStack.at(-1)?.activation || task.attempt!==controlStack.at(-1)?.attempt
      || task.nodeId!==controlStack.at(-1)?.nodeId || !object(task.internalPayload)
      || !object(task.publicTask) || task.publicTask.name!==task.name) throw invalid();
    pending={...(task.kind==='agent'?task.publicTask:{name:task.name,task:task.publicTask}),
      kind:task.kind,id:task.nodeId,nodeId:task.nodeId,runId,requestId:task.requestId,
      attempt:task.attempt,issuedRevision:task.issuedRevision};
  }
  let candidate=null;
  if (phase==='validate') {
    const accepted=receivedSubmission;
    const frame=controlStack.at(-1);
    if (!keys(accepted,['requestId','kind','activation','attempt','canonicalDigest','acceptedRevision','payload','receivedAt'],['humanProof'])
      || !text(accepted.requestId) || !text(accepted.receivedAt) || !hasStepFrame(accepted.kind) || accepted.kind!==frame?.kind
      || accepted.activation!==frame?.activation || accepted.attempt!==frame?.attempt
      || !count(accepted.acceptedRevision) || accepted.acceptedRevision<1 || accepted.acceptedRevision>revision
      || (accepted.acceptedRevision!==revision && !execution.userPause) || !object(accepted.payload)
      || (accepted.kind==='human' ? !isHumanProof(accepted.humanProof) : accepted.humanProof!==undefined)) throw invalid();
    assertSHA256(accepted.canonicalDigest);
    const payload=accepted.payload;
    const successKind=accepted.kind+'-result';
    const failureKind=accepted.kind+'-call-failed';
    const succeeded=payload.kind===successKind || (payload.kind===accepted.kind && payload.outcome==='succeeded');
    const failed=payload.kind===failureKind || (payload.kind===accepted.kind && payload.outcome==='failed');
    if ((!succeeded && !failed) || hash(payload)!==accepted.canonicalDigest
      || payload.runId!==runId || payload.requestId!==accepted.requestId
      || (payload.nodeId!==undefined && payload.nodeId!==frame.nodeId)
      || (payload.attempt!==undefined && payload.attempt!==frame.attempt)
      || (succeeded && !Object.hasOwn(payload,'result'))
      || (failed && !text((payload.failure??payload.error)?.message))
      || (cp.candidate!==null)!==(succeeded && object(payload.result))
      || (cp.candidate && (!keys(cp.candidate,['kind','requestId','result']) || cp.candidate.kind!==accepted.kind
        || cp.candidate.requestId!==accepted.requestId
        || hash(cp.candidate.result)!==hash(payload.result)))) throw invalid();
    candidate={kind:accepted.kind,requestId:accepted.requestId,nodeId:frame.nodeId,attempt:accepted.attempt,
      ...(execution.activityDeadlineMs===undefined?{}:{activityDeadlineMs:execution.activityDeadlineMs}),
      submissionKind:succeeded?successKind:failureKind,validated:false,
      ...(succeeded?{result:payload.result}:{failure:Object.fromEntries(['message','retryable','sideEffectStatus','code']
        .filter(key=>Object.hasOwn(payload.failure??payload.error,key)).map(key=>[key,(payload.failure??payload.error)[key]]))})};
  } else if (phase==='commit') {
    if (!keys(cp.candidate,['kind','requestId','result']) || cp.candidate.kind!=='agent'
      || !text(cp.candidate.requestId) || !object(cp.candidate.result)) throw invalid();
    const frame=controlStack.at(-1);
    candidate={...cp.candidate,nodeId:frame?.nodeId,attempt:frame?.attempt,submissionKind:'agent-result',validated:true};
    if (execution.activityDeadlineMs!==undefined) candidate.activityDeadlineMs=execution.activityDeadlineMs;
  } else if (cp.candidate!==null) throw invalid();

  return {schemaVersion:1,namespace,runId,startKey,startIntentHash,revision,status,state,program,policyIdentity,
    ...(Object.hasOwn(cp,'publicOutput')?{publicOutput:cp.publicOutput,outputContractDigest:cp.outputContractDigest}:{}),
    artifactHash:program.artifactHash,policyHash:policyIdentity.policyHash,blockId,
    phase:phase==='finished'?blockId.slice(blockId.lastIndexOf('::')+2):phase,controlStack,activationSeq,agentStepCounter,contextError,
    candidate,receivedSubmission,lastTransitionId,stageCount:cp.limits.stageCount,receiptCount:cp.limits.receiptCount,
    ...(execution.taskContext?{taskContext:execution.taskContext}:{}),
    ...(execution.businessDeadlineMs===undefined?{}:{businessDeadlineMs:execution.businessDeadlineMs}),
    ...(execution.userPause?{userPause:execution.userPause}:{}),
    ...(execution.regionCounters?{regionCounters:execution.regionCounters}:{}),
    ...(skillSnapshot?{skillSnapshot}:{}),
    ...(parallel?{parallel}:{}),
    ...(execution.cancelledRequests?{cancelledRequests:execution.cancelledRequests}:{}),
    ...(execution.unavailableParallelKeys?{unavailableParallelKeys:execution.unavailableParallelKeys}:{}),
    pending:phase==='awaiting'?pending:null,prepared:phase==='dispatch-ready'?pending:null,
    terminal:status==='errored'?{status,nodeId:blockId.slice(0,blockId.lastIndexOf('::')),causeCode:cp.causeCode}:cp.terminal,
    ...(status==='paused'?{pauseReason:cp.causeCode==='FK_I_TEMPORARY_SKILL'?'skill-temporary':
      cp.causeCode==='FK_I_RECONCILIATION_PENDING'?'reconciliation':'stage-budget'}:{})};
}
