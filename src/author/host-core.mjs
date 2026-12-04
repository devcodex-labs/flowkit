import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createWorkflowAuthor } from './author.mjs';
import { checkPlanCapabilities } from './draft.mjs';
import { reviewStandardCandidate } from './standard-artifact.mjs';
import { materializePlan, roleBearingKinds, validWorkflowRole } from './workflow-plan.mjs';
import { executionContracts, pinExecutionContracts } from './execution-contracts.mjs';
import { bindProfessionalNeeds } from './workflow-professional-bindings.mjs';
import { professionalSelection } from './professional-skills.mjs';
import { runArtifact } from '../runtime/run.mjs';
import { artifactDigest } from '../shared/artifact-identity.mjs';
import { modelSizeDiagnostic } from '../shared/contracts.mjs';
import { authorDiagnostic } from './diagnostics.mjs';
import { authorError, isIntentModelOutputError } from './host-budget.mjs';
import { authorIdentity } from './host-target.mjs';
import { evalWhen } from '../when/evaluate.mjs';
import { activityDeadline, checkTaskDeadline, createBudget, DEFAULT_TASK_BYTES, during, prepareTaskV2, taskDeadlineSignal } from '../runtime/tasks.mjs';
import { authorDocumentWork } from './document-work.mjs';
import { intentQuestion, intentResultForRequest, rootFactAnswerWrites, reconcileRootFactAnswers,
  reportsMissingRootFact, rootFactHistory, intentSettlementOnBlock, unansweredIntentQuestions } from './intent-clarification.mjs';

// Resolve only references into the authorized dialogue or the actual supplied material.
function userIntentSource({ root, pointer }, context, suppliedPath, pureUserContext) {
  if (root === 'input') return pointer === '';
  if (root !== 'context' || typeof pointer !== 'string') return false;
  if (pointer === '' && pureUserContext) return true;
  if (pointer !== suppliedPath && !pointer.startsWith(suppliedPath + '/')) return false;
  let value = context;
  if (pointer === suppliedPath) return value != null;
  const parts = pointer.slice(suppliedPath.length + 1).split('/');
  for (const part of parts) {
    if (/~(?![01])/u.test(part)) return false;
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return false;
    value = value[key];
  }
  return value != null;
}

function revisionIntentEvidence(draft, turn) {
  const candidate = draft.candidate;
  if (!candidate || turn.reviewRevision?.candidateHash !== candidate.hash) return;
  // advanceTurn binds the rejected review to this candidate after authorization and CAS.
  const { name, version, skillId, artifactHash, graphSnapshotJson, planRef } = candidate.manifest;
  if ((planRef && planRef.planHash !== draft.plan?.planHash) || typeof graphSnapshotJson !== 'string' || !graphSnapshotJson) {
    throw Object.assign(authorError('FKA_INTENT_REVISION_MATERIAL_UNAVAILABLE',
      'The Host cannot identify the retained Plan or graph for the rejected candidate.'), { outcome: 'needs-revision' });
  }
  const { findings } = turn.reviewRevision;
  const excerpt = (value, limit) => value.slice(0, limit).toWellFormed().replace(/[\u0000-\u001f]/gu, ' ');
  return { candidateHash: candidate.hash, target: { name, version, skillId }, previousHash: draft.previousHash,
    originalGoalHash: artifactDigest(draft.goal), planHash: planRef?.planHash ?? null, programHash: artifactHash,
    graphSnapshotHash: artifactDigest(graphSnapshotJson), reviewRejection: {
      findingCount: findings.length, findings: findings.slice(0, 12).map(({ message, nodeIds }) =>
        ({ message: excerpt(message, 240), nodeIds: nodeIds.slice(0, 4).map(id => excerpt(id, 64)) }))
    } };
}

function concretePlanDecision(issue) {
  if (typeof issue.id !== 'string' || !issue.id.trim() || typeof issue.description !== 'string' || !issue.description.trim()) return;
  const options = Array.isArray(issue.options) ? issue.options.filter(option => option &&
    ['value', 'label', 'reason'].every(key => typeof option[key] === 'string' && option[key].trim() && option[key].length <= 500)) : [];
  if (options.length >= 2 && options.length <= 5 &&
    new Set(options.map(x => x.value)).size === options.length && new Set(options.map(x => x.label)).size === options.length &&
    options.some(x => x.value === issue.recommended)) {
    return { id: issue.id, question: issue.description, options: options.map(({ value, label, reason }) => ({ value, label, reason })),
      recommended: issue.recommended, customAllowed: true };
  }
}

function planDecision(issue, question) {
  if (issue.id.startsWith('unsupported-')) return question(issue.id, issue.description, ['standard', 'revise']);
  return concretePlanDecision(issue) ?? question(issue.id, issue.description);
}

function isReviewFinding(item) {
  return typeof item === 'string' || (item !== null && typeof item === 'object' && typeof item.message === 'string' &&
    (item.rule === undefined || typeof item.rule === 'string') &&
    (item.nodeIds === undefined || Array.isArray(item.nodeIds) && item.nodeIds.every(id => typeof id === 'string')));
}

export function rejectedReview(candidate, findings = [], limit = 8) {
  const candidateHash = candidate.hash;
  const declaredIds = new Set(candidate.manifest.workflowDefinition?.nodes.map(node => node.id));
  return {
    candidateHash,
    findings: findings.slice(0, limit).map(item => {
      const { message, nodeIds = [], rule } = typeof item === 'string' ? { message: item } : item;
      const linkedNodes = [...new Set(nodeIds.filter(id => declaredIds.has(id)))].slice(0, 8);
      return { message: message.trim().slice(0, 800), nodeIds: linkedNodes, ...(rule?.trim() ? { rule: rule.trim().slice(0, 360) } : {}) };
    }).filter(item => item.message),
    actions: [
      { kind: 'review-only', candidateHash, label: 'Review the same candidate' },
      { kind: 'authoring', candidateHash, label: 'Revise from findings' }
    ]
  };
}

/** Real domain operations for the compiled fixed core. Semantic failures never enter syntax repair. */
export async function executeAuthorCore({ draft, turn, choiceEvidence, options, ports, signal, requestContext, observeReview, track, documentSteps, saveStage }) {
  const resume = turn.validatedStage?.value;
  const planToConfirm = resume?.currentPlan ?? draft.plan;
  if (resume?.candidate) {
    // This view is private to review-only. The draft and its approval state are untouched.
    draft = { ...draft, candidate: resume.candidate, intent: resume.effectiveIntent, plan: resume.currentPlan,
      resources: resume.resourceSnapshot, authorizedRequest: resume.authorizedRequest, baselineEvidence: resume.baselineEvidence,
      documentSource: resume.documentSource, documentRequest: resume.documentRequest };
  }
  const execution = options.execution;
  if (typeof execution?.createSession !== 'function') throw authorError('author-executor', 'An independently responsive Host execution session is required');
  const localAnswer = turn.request.input === undefined;
  const rootFactAnswers = turn.rootFactAnswers ?? [];
  let retainedRootFactAnswers = resume?.retainedRootFactAnswers;
  const noDispatch = () => { throw authorError('FKA_INTENT_RESULT_INVALID', 'Local clarification cannot dispatch Host work'); };
  const session = await execution.createSession(Object.freeze(localAnswer ?
    { request: noDispatch, tool: noDispatch, io: noDispatch } : { request: ports.request, tool: ports.tool, io: ports.io }),
    { signal, requestContext, draftId: draft.id, turnId: turn.turnId, attemptId: turn.attemptId,
      budget: Object.freeze({ ...turn.budget.limits }) });
  if (!session?.intentRuntime?.parse || !session.runtime?.runAgentTask || !session.runtime?.validateResult) {
    throw authorError('author-executor', 'Session requires Intent Runtime, TaskV2 execution and result validation');
  }
  if (localAnswer) {
    const clarification = turn.intentClarification;
    const baseline = draft.intentBaseline;
    const context = turn.request.contextSnapshot;
    const pending = Promise.resolve().then(() => session.intentRuntime.parse({ clarification,
      ...(baseline === undefined ? {} : { baseline }), ...(context == null ? {} : { context }),
      output: { evidence: true, suggestions: false } }, { signal }));
    track(pending);
    const result = intentResultForRequest(await during(signal, () => pending), undefined, clarification);
    const receipts = result.turn.clarificationResults;
    const questions = unansweredIntentQuestions(draft.questions, receipts);
    const writes = rootFactAnswerWrites({ ...result.turn, fieldResults: result.fieldResults }, clarification);
    if (writes.size) retainedRootFactAnswers = [...new Map([...rootFactAnswers.map(item => [item.field, item]), ...writes]).values()];
    return { outcome: questions.length ? 'needs-clarification' : 'needs-revision', coreIdentity: options.coreIdentity,
      intentBaseline: result.effective, retainedRootFactAnswers, state: { questions, clarificationResults: receipts,
        localAnswer: { status: result.status, fieldResults: result.fieldResults, issues: result.issues, facts: result.turn.facts } } };
  }
  let graphBinding;
  function boundGraph() {
    graphBinding ??= typeof options.capabilityGraph === 'function' ? options.capabilityGraph({ requestContext, signal }) : options.capabilityGraph;
    return graphBinding;
  }
  const graph = options.capabilityGraph && new Proxy({}, { get(_target, key) {
    return (...args) => ports.read({ graphMethod: String(key), args }, async () => {
      const target = await boundGraph();
      if (typeof target?.[key] !== 'function') throw authorError('FKA_GRAPH_UNAVAILABLE', 'Capability Graph binding is unavailable');
      return target[key](...args);
    });
  } });
  let graphContext;
  function readGraphContext() {
    if (!graph || !options.resolveCapabilityGraphContext) return;
    graphContext ??= ports.read({ graphContext: true }, () =>
      options.resolveCapabilityGraphContext({ collectionId: draft.collectionId, requestContext, signal }));
    return graphContext;
  }
  let intentBaseline = resume?.intentBaseline ?? draft.intentBaseline;
  const author = createWorkflowAuthor({ intentRuntime: { async parse(...args) {
    const result = intentResultForRequest(await session.intentRuntime.parse(...args), args[0].input, args[0].clarification);
    intentBaseline = JSON.parse(JSON.stringify(result.effective));
    return result;
  } }, capabilityGraph: graph,
    verifySafetyPolicy: request => options.authorization.verifySafetyPolicy?.({ ...request, requestContext, signal }),
    resolveApplicableSafetyPolicies: request => options.authorization.resolveApplicableSafetyPolicies?.({ ...request, requestContext, signal }),
    readDocumentUrl: options.readDocumentUrl && (url => ports.read({ url }, () => options.readDocumentUrl(url, { requestContext, signal }))) });
  const workspace = await mkdtemp(path.join(options.workRoot, '.flowkit-author-'));
  let reviewObservation;
  let documentWork, documentSummary, documentReview, documentFailure, documentRequest, documentTarget;
  const trustedContracts = executionContracts(options.hostExecutionContracts);
  const state = { reviewOnly: turn.kind === 'review-only' || !!resume?.candidate };
  const skillDrafts = new Map();
  function setReviewCandidate(state, candidate, previous) {
    const diff = reviewStandardCandidate(candidate, previous);
    const { mode, artifactHash, workflowDefinition, graphSnapshotJson } = candidate.manifest;
    state.candidate = candidate;
    state.candidateDiff = diff;
    // reviewStandardCandidate has checked this graph against the exact candidate.
    diff.compilerEvidence.actionRoutes = JSON.parse(graphSnapshotJson).referenceEdges
      .filter(({ role }) => role === 'action-error')
      .map(({ from, to, role }) => ({ from, to, role }));
    diff.compilerEvidence.nodeDescriptions = candidate.manifest.nodeDescriptions ?? [];
    if (candidate.manifest.nodeExecutionContracts) {
      const pins = pinExecutionContracts(workflowDefinition, trustedContracts, candidate.manifest.nodeRoles, mode);
      if (authorIdentity(pins) !== authorIdentity(candidate.manifest.nodeExecutionContracts)) {
        throw authorError('FKA_EXECUTION_CONTRACT', 'The candidate is bound to a different Host execution contract');
      }
      const digests = new Set(pins.map(pin => pin.digest));
      diff.compilerEvidence.hostExecutionContracts = { pins, contracts: trustedContracts.filter(contract => digests.has(contract.digest)) };
    }
    documentTarget = { candidate, compilerEvidence: diff.compilerEvidence };
    state.reviewTarget = { hash: candidate.hash, mode, artifactHash, contract: workflowDefinition?.contract ?? null };
  }
  function authoringManifest({ graphSnapshotJson: _graph, ...manifest }) {
    return manifest;
  }
  const continuation = turn.clarifyingDraft || !!turn.reviewRevision;
  const policy = session.runtime.taskPolicy ?? {};
  const deadlineMs = turn.budget.deadlineMs === undefined ? policy.deadlineMs :
    Math.min(policy.deadlineMs ?? turn.budget.deadlineMs, turn.budget.deadlineMs);
  const supportsNodeOptions = ['standard', 'interactive-p0-b', 'interactive-p1', 'interactive-p2'].includes(draft.choices.executionMode);
  const answeredPlanQuestions = new Set(turn.answeredPlanQuestionIds);
  const question = (id, text, values = ['clarify', 'revise']) => ({ id, question: text,
    options: values.map(value => ({ value, label: String(value) })), recommended: values[0], customAllowed: true });
  const clarify = (message, questions, code = 'author-resource') => Object.assign(authorError(code, message), { outcome: 'needs-clarification', questions });
  async function readProfessionalSkill(pin) {
    const skill = await ports.read({ professionalSkill: pin }, () => options.resolveProfessionalSkill?.(pin, { collectionId: draft.collectionId, requestContext, signal }));
    if (!skill || skill.approved !== true || skill.id !== pin.id || skill.version !== pin.version || skill.digest !== pin.digest ||
        pin.source !== undefined && skill.source !== pin.source) return null;
    const exact = { id: skill.id, version: skill.version, digest: skill.digest, approved: true,
      ...(skill.source === undefined ? {} : { source: skill.source }) };
    if (exact.source?.startsWith('codex-skill:')) {
      const { text, contentHash } = skill.reviewMaterial ?? {};
      if (typeof text !== 'string' || text.length > 24000 || artifactDigest(text) !== contentHash) return null;
      exact.reviewMaterial = { text, contentHash };
    }
    return { ...exact, nodeId: pin.nodeId, ...(pin.lookup ? { lookup: pin.lookup } : {}) };
  }
  const observed = (operation, stage) => ports.observeModel(() => {
    const pending = Promise.resolve().then(operation);
    track(pending);
    return pending;
  }, stage);
  function documents(context, request) {
    // Author identity is used for approvals; execution limits belong to the Host's session.
    const executionPolicy = { ...policy, deadlineMs, maxTaskBytes: Math.min(
      policy.maxTaskBytes ?? DEFAULT_TASK_BYTES, turn.budget.limits.maxBytes) };
    const budget = createBudget(executionPolicy, signal);
    const { workflowId: id, version, artifactHash, programAbiVersion, semanticsVersion, compilerVersion } = options.coreIdentity;
    const workflow = { id, version, artifactHash, programAbiVersion, semanticsVersion, compilerVersion };
    const work = authorDocumentWork({ context, request, ...documentSteps,
      async runModel(kind, description, input) {
        const activity = activityDeadline(budget.deadlineMs, policy.activityTimeoutMs);
        const taskSignal = taskDeadlineSignal(activity, signal);
        const requestId = randomUUID();
        const task = { protocolVersion: 2, workflow,
          run: { runId: turn.attemptId }, node: { id: 'document-' + kind, name: 'Author document ' + kind },
          task: { description }, input, missing: [], outputSchema: { type: 'object' },
          execution: { requestId, activationId: requestId, attempt: 1, reasons: [],
            ...(activity === undefined ? {} : { deadlineMs: activity }) } };
        const taskContext = { signal: taskSignal, budget, hostProfile: policy.hostProfile, deadlineMs: activity,
          projectRoot: policy.projectRoot, authorizationContextRef: policy.authorizationContextRef, descriptionResources: [] };
        let prepared;
        try {
          prepared = await prepareTaskV2(task, session.runtime, executionPolicy, taskContext);
        } catch (error) {
          if (error?.taskSize) error.dtoLimit = { ...error.taskSize, stage: 'document-' + kind };
          throw error;
        }
        checkTaskDeadline(activity);
        budget.dispatch();
        const response = await during(taskSignal,
          () => observed(() => session.runtime.runAgentTask(prepared, taskContext), 'document-' + kind));
        checkTaskDeadline(activity);
        taskSignal.throwIfAborted();
        if (response?.status !== 'succeeded') throw authorError(response?.failure?.code ?? 'FKA_DOCUMENT_MODEL',
          `Document ${kind} failed: ${response?.failure?.message ?? 'the Host did not return a model result'}`);
        return { value: response.result, execution: { requestId, usage: response.usage ?? null } };
      } });
    return work;
  }
  async function prepareDocuments(context, instruction) {
    try {
      documentRequest = { goal: draft.goal, instruction, choices: draft.choices };
      documentWork = documents(context, documentRequest);
      const frozenSource = draft.documentWork?.manifest.sourceIdentity;
      if (frozenSource && documentWork?.manifest.sourceIdentity !== frozenSource) {
        throw authorError('FKA_MATERIAL_CHANGED', 'Continue with the exact authorized document version or start a new draft');
      }
      if (documentWork) {
        documentSteps.open(documentWork.manifest);
        documentSummary = await documentWork.prepare();
      }
    } catch (error) {
      documentFailure = Object.assign(error, { outcome: 'needs-revision' });
      throw error;
    }
    return documentSummary ?? context;
  }
  function recordStage(stage, value) {
    saveStage(stage, { authorizedRequest: value.authorizedRequest, effectiveIntent: value.effectiveIntent,
      intentChanges: value.intentChanges, baselineEvidence: value.baselineEvidence, questions: value.questions, intentBaseline,
      ...(retainedRootFactAnswers ? { retainedRootFactAnswers } : {}),
      ...(documentWork ? { documentSource: documentWork.manifest, documentRequest } : {}),
      ...(stage !== 'intent' ? { currentPlan: value.currentPlan } : {}),
      ...(stage === 'plan' && skillDrafts.size ? { skillDrafts: [...skillDrafts.values()].map(item => item.candidate) } : {}),
      ...(stage === 'candidate' ? { candidate: value.candidate, resourceSnapshot: value.resourceSnapshot } : {}) });
  }
  const actions = {
    async loadReview(ctx) {
      if (!draft.candidate) throw authorError('author-review', 'No committed candidate exists for review-only');
      if (draft.candidate.manifest.hostProfile.digest !== options.hostProfile.digest) throw clarify('Host profile changed; rebuild before review', [question('host-profile', 'Review target Host capabilities', ['rebuild', 'cancel'])]);
      const { contextSnapshot, ...reviewRequest } = turn.request;
      if (draft.documentSource) {
        documentRequest = draft.documentRequest;
        documentWork = documents(contextSnapshot, documentRequest);
        if (documentWork?.manifest.sourceIdentity !== draft.documentSource.sourceIdentity) {
          documentFailure = Object.assign(authorError('FKA_MATERIAL_UNAVAILABLE', 'Reauthorize the exact original document material before reviewing this candidate'),
            { outcome: 'needs-revision' });
          throw documentFailure;
        }
        documentSteps.open(documentWork.manifest);
        documentSummary = draft.authorizedRequest.contextSnapshot;
      } else reviewRequest.contextSnapshot = contextSnapshot;
      ctx.state.authorizedRequest = resume?.candidate ? draft.authorizedRequest : { ...(draft.authorizedRequest ?? { input: draft.goal }), reviewRequest };
      ctx.state.effectiveIntent = draft.intent ?? { importedDefinition: draft.candidate.manifest.workflowDefinition };
      ctx.state.intentChanges = resume?.intentChanges ?? [];
      ctx.state.baselineEvidence = draft.baselineEvidence ?? { manifest: authoringManifest(draft.candidate.manifest), source: draft.operation };
      ctx.state.currentPlan = draft.plan;
      setReviewCandidate(ctx.state, draft.candidate, draft.previousCandidate);
      if (draft.candidate.manifest.planRef && ctx.state.candidateDiff.compilerEvidence.actionEffects.some(item => !item.declaredEffect)) {
        throw clarify('Interactive Action effect was not declared; rebuild before review',
          [question('action-effect', 'Rebuild with explicit external Action effects', ['rebuild', 'cancel'])]);
      }
      const historicalDocuments = [];
      for (const item of draft.candidate.manifest.documents ?? []) {
        try {
          if (options.readHistoricalDocument) {
            const supplied = await ports.read({ historicalDocument: item }, async () => {
              const result = await options.readHistoricalDocument(item, { requestContext, signal, candidateHash: draft.candidate.hash });
              if (!(result?.bytes instanceof Uint8Array) || result.bytes.length > 262144 ||
                  authorIdentity(result.evidence) !== authorIdentity(item) || artifactDigest(result.bytes) !== item.contentHash) {
                throw new Error('Historical document does not match its authorized identity');
              }
              return { text: new TextDecoder('utf-8', { fatal: true }).decode(result.bytes), evidence: item };
            });
            historicalDocuments.push(supplied);
          } else {
            const document = await author.readDocument({ ...item, ...(item.source.type === 'url' ? { url: item.source.url } : {}) });
            if (authorIdentity(document.evidence) !== authorIdentity(item)) throw new Error('Historical document provenance changed');
            historicalDocuments.push(document);
          }
        } catch (error) {
          signal.throwIfAborted();
          throw clarify('The exact approved document is unavailable for review',
            [question('historical-document', 'Restore access to the exact approved document', ['review-access', 'cancel'])]);
        }
      }
      const resources = historicalDocuments.length ? { ...draft.resources, documents: historicalDocuments } : draft.resources;
      if (resume?.candidate) {
        const ids = draft.plan.capabilityRequirements;
        const capabilities = await checkPlanCapabilities(graph, ids, ids.length ? await readGraphContext() : undefined);
        if (!capabilities.supported || authorIdentity(capabilities) !== authorIdentity(resources.capabilities)) {
          throw authorError('author-conflict', 'Candidate capability evidence changed before recovery');
        }
        const retained = resources.professionalSkills ?? [];
        for (const pin of retained.filter(item => !item.draft)) {
          if (authorIdentity(await readProfessionalSkill(pin) ?? null) !== authorIdentity(pin)) {
            throw authorError('author-conflict', 'Candidate Professional Skill evidence changed before recovery');
          }
        }
        const manifest = draft.candidate.manifest;
        const graphSnapshot = JSON.parse(manifest.graphSnapshotJson);
        const nodes = manifest.workflowDefinition.nodes;
        const currentPolicies = await ports.read({ revalidateSafetyPolicies: manifest.artifactHash }, async () => {
          const scope = { artifactHash: manifest.artifactHash, hostProfile: manifest.hostProfile };
          const applicable = await options.authorization.resolveApplicableSafetyPolicies({ ...scope, nodes: structuredClone(nodes), requestContext, signal });
          if (!Array.isArray(applicable) || authorIdentity(applicable.map(({ nodeId, policyRef }) => ({ nodeId, policyRef }))) !==
              authorIdentity(manifest.safetyPolicies)) return false;
          for (const { nodeId, policyRef } of manifest.safetyPolicies) {
            const node = nodes.find(item => item.id === nodeId);
            const lanes = graphSnapshot.regions.find(region => region.ownerId === nodeId)?.lanes;
            const members = node.branchMode === 'subflow' && lanes ? lanes.flatMap(lane => lane.memberIds) : node.branches ?? [];
            const branches = node.type === 'parallel' ? members.map(id => nodes.find(item => item.id === id)) : [];
            if (await options.authorization.verifySafetyPolicy?.({ ...scope, node: structuredClone(node), branches: structuredClone(branches),
              policyRef, requestContext, signal }) !== true) return false;
          }
          return true;
        });
        if (!currentPolicies) throw authorError('author-conflict', 'Candidate safety policies changed before recovery');
        ctx.state.resourceSnapshot = resources;
        return;
      }
      const nativePins = draft.candidate.manifest.professionalSkills.filter(pin => pin.source?.startsWith('codex-skill:'));
      if (!nativePins.length) ctx.state.resourceSnapshot = resources;
      else {
        const retained = draft.resources?.professionalSkills ?? [];
        const verified = [];
        for (const pin of nativePins) {
          const prior = retained.find(item => item.nodeId === pin.nodeId && item.id === pin.id);
          const current = await readProfessionalSkill({ ...pin, ...(prior?.lookup ? { lookup: prior.lookup } : {}) });
          if (!current) throw clarify('The approved native Professional Skill is unavailable for review',
            [question('missing-professional-skill', `Restore access to the exact Professional Skill for ${pin.id}`, ['review-access', 'cancel'])]);
          verified.push(current);
        }
        ctx.state.resourceSnapshot = { ...resources, professionalSkills: [
          ...retained.filter(item => !item.source?.startsWith('codex-skill:')), ...verified] };
      }
    },
    async parseIntent(ctx) {
      const authorization = { ...turn.reviewAuthorization, ...turn.request };
      if (Object.hasOwn(turn.request, 'baseline') && !Object.hasOwn(turn.request, 'confirmedConstraintIds')) {
        delete authorization.confirmedConstraintIds;
      }
      ctx.state.authorizedRequest = structuredClone(authorization);
      if (typeof turn.useCapabilityGraph === 'boolean') ctx.state.authorizedRequest.useCapabilityGraph = turn.useCapabilityGraph;
      else if (!Object.hasOwn(authorization, 'useCapabilityGraph') && typeof draft.authorizedRequest?.useCapabilityGraph === 'boolean') {
        ctx.state.authorizedRequest.useCapabilityGraph = draft.authorizedRequest.useCapabilityGraph;
      }
      ctx.state.authorizedRequest.target = { operation: draft.operation, ...draft.target, previousHash: draft.previousHash };
      ctx.state.authorizedRequest.choices = draft.choices;
      if (supportsNodeOptions && options.useNodeOptionsForNewDrafts && draft.operation !== 'import' && !draft.candidate) {
        ctx.state.authorizedRequest.planSource = 'node-options';
      }
      const input = turn.request.input;
      let context = turn.request.contextSnapshot;
      if (context === null && draft.documentWork) {
        documentFailure = Object.assign(authorError('FKA_MATERIAL_UNAVAILABLE', 'Reauthorize the exact document before continuing this draft'),
          { outcome: 'needs-revision' });
        throw documentFailure;
      }
      let draftContext;
      if (continuation) {
        context ??= turn.draftContextSnapshot;
        ctx.state.authorizedRequest.draftInputs = turn.draftInputs;
        ctx.state.authorizedRequest.contextSnapshot = context ?? null;
        draftContext = { draftId: draft.id, operation: draft.operation, goal: draft.goal };
        ctx.state.authorizedRequest.currentDraft = draftContext;
        if (supportsNodeOptions) ctx.state.authorizedRequest.planSource = 'node-options';
      }
      context = await prepareDocuments(context, input);
      if (documentWork) ctx.state.authorizedRequest.contextSnapshot = context;
      if (resume) {
        if (authorIdentity(ctx.state.authorizedRequest) !== authorIdentity(resume.authorizedRequest) ||
            documentWork?.manifest.sourceIdentity !== resume.documentSource?.sourceIdentity) {
          throw authorError('author-conflict', 'Authorized request or document changed before recovery');
        }
        const { effectiveIntent, intentChanges, baselineEvidence, questions } = resume;
        Object.assign(ctx.state, { effectiveIntent, intentChanges, baselineEvidence, questions });
        return;
      }
      // Root proposals have a binding and user history, but no established baseline owner.
      // Retaining a provisional baseline here would make its previous coverage a floor for every text answer.
      const bindings = turn.intentClarification?.bindings ?? [];
      const rootReplies = turn.intentClarification?.responses.length && bindings.every(({ target }) =>
        target.kind === 'proposedValue' && target.owner.kind === 'root');
      const baseline = Object.hasOwn(authorization, 'baseline') ? authorization.baseline :
        rootReplies && draft.intentBaseline?.coverage !== 'complete' ? draft.authorizedRequest?.baseline : draft.intentBaseline;
      const suppliedContext = context;
      let suppliedPath = '';
      const mayRepairIntentOutput = draft.operation === 'create' && (!draft.candidate || !!turn.reviewRevision) && !baseline;
      const revisionEvidence = revisionIntentEvidence(draft, turn);
      const factHistory = rootFactAnswers.length ? rootFactHistory(rootFactAnswers) : undefined;
      let historyPath = trustedContracts.length ? '/suppliedContext' : '';
      const intentContext = draftContext || context != null || rootFactAnswers.length || choiceEvidence?.length ? {
        ...(draftContext ? { currentDraft: { ...draftContext, ...(revisionEvidence ? { revisionEvidence } : {}) } } : {}),
        ...(draftContext && turn.draftInputs.length > 1 ? { priorInputs: turn.draftInputs.slice(0, -1) } : {}),
        ...(factHistory ? { settledRootFacts: factHistory } : {}),
        ...(choiceEvidence?.length ? { settledChoices: choiceEvidence } : {}),
        suppliedContext: context ?? null
      } : context;
      if (intentContext != null) suppliedPath = '/suppliedContext' + suppliedPath;
      if (trustedContracts.length) suppliedPath = '/suppliedContext' + suppliedPath;
      const request = { input,
        context: trustedContracts.length ? { suppliedContext: intentContext ?? null, hostExecutionContracts: trustedContracts } : intentContext,
        clarification: turn.intentClarification,
        baseline, baselineId: baseline === undefined ? undefined : authorization.baselineId ??
          (baseline === draft.authorizedRequest?.baseline ? draft.authorizedRequest.baselineId : authorIdentity(baseline)),
        confirmedConstraintIds: authorization.confirmedConstraintIds, signal };
      for (let attempt = 0; attempt <= 1; attempt++) {
        try {
          const intent = JSON.parse(JSON.stringify(await observed(() => author.analyze(draft, request), 'intent')));
          // A root reference is equivalent only when the Host envelope contains user material alone.
          const pureUserContext = !documentWork && suppliedContext != null && suppliedPath === '/suppliedContext' &&
            request.context.suppliedContext === suppliedContext && Object.keys(request.context).length === 1;
          const receipts = intent.clarificationResults;
          const questions = unansweredIntentQuestions(draft.questions, receipts).filter(({ id, clarification }) =>
            clarification || id === 'execution-mode' && !draft.choices.executionMode ||
            id === 'target-version' && draft.operation === 'update' && draft.target.version === draft.previousCandidate.manifest.version);
          const writes = rootFactAnswerWrites(intent, turn.intentClarification);
          const earlierFacts = rootFactAnswers.filter(({ field }) => !writes.has(field));
          const { retained, conflict: factConflict } = reconcileRootFactAnswers(earlierFacts, intent, factHistory,
            historyPath + '/settledRootFacts/facts');
          const settledFacts = [...retained, ...writes.values()];
          if (writes.size || retained.length !== rootFactAnswers.length) retainedRootFactAnswers = settledFacts;
          // Only the selected option's identity and description are evidence for a related decision.
          const selectedSources = new Set(choiceEvidence?.flatMap(({ option }, index) =>
            ['id', 'description'].filter(key => typeof option[key] === 'string').map(key =>
              historyPath + '/settledChoices/' + index + '/option/' + key)));
          const decisionSource = ref => userIntentSource(ref, suppliedContext, suppliedPath, pureUserContext) ||
            ref.root === 'context' && selectedSources.has(ref.pointer);
          let bindingConflict = false;
          for (const issue of intent.issues) {
            if (!issue.clarification || issue.category === 'context' || reportsMissingRootFact(issue, settledFacts) ||
              !issue.sourceRefs?.some(decisionSource)) continue;
            const { question, conflict } = intentQuestion(issue, draft.id, questions);
            bindingConflict ||= conflict === true;
            if (question) questions.push(question);
          }
          const complete = intent.coverage === 'complete' && !intent.issues.length && !intent.unresolved.length &&
            !questions.some(question => question.clarification) && receipts.every(receipt => receipt.status === 'resolved');
          const contextIssue = intent.issues.some(issue => issue.category === 'context');
          const intentObservation = { coverage: intent.coverage, unresolved: intent.unresolved, issues: intent.issues };
          const blocked = { ...(revisionEvidence ? {} : { intentObservation }), clarificationResults: receipts, questions };
          // Only a validated semantic stop can settle Intent evidence outside the normal Core result.
          if (retainedRootFactAnswers || receipts.length) {
            blocked[intentSettlementOnBlock] = { rootFacts: retainedRootFactAnswers, receipts };
          }
          if (factConflict || bindingConflict) {
            throw Object.assign(authorError('FKA_INTENT_CLARIFICATION_CONFLICT', factConflict ?
              'Intent conflicts with a verified root fact. An exact replacement or withdrawal is required.' :
              'Intent proposes a different clarification for an already pending target. The original binding remains pending.'),
            { outcome: 'needs-revision', ...blocked, intentObservation });
          }
          if (questions.length && revisionEvidence) {
            // A question during revision must retain the rejected candidate and its original Plan.
            throw Object.assign(clarify(contextIssue ? 'A business decision and an unverified Intent context issue remain.' :
              'A decision is required before revising the candidate.', questions,
            contextIssue ? 'FKA_INTENT_CONTEXT_UNVERIFIED' : 'FKA_INTENT_DECISION_REQUIRED'), blocked);
          }
          if (questions.length || complete) {
            ctx.state.effectiveIntent = intent;
            ctx.state.questions = questions;
            break;
          }
          if (contextIssue) throw Object.assign(authorError('FKA_INTENT_CONTEXT_UNVERIFIED',
            'Intent reported a context gap without a verified business question. The available materials did not establish complete intent.'),
          { outcome: 'needs-revision', ...blocked });
          throw Object.assign(authorError('FKA_INTENT_CLARIFICATION_UNVERIFIED',
            'Intent is incomplete and no unanswered business decision could be verified from the supplied evidence.'),
          { outcome: 'needs-revision', ...blocked });
        } catch (error) {
          if (baseline !== undefined &&
              error.code === 'INPUT_INVALID' && error.stage === 'input' && error.details?.path === '/baseline') {
            throw Object.assign(authorError('FKA_INTENT_BASELINE_INVALID', 'The supplied or retained Intent baseline is invalid for the current contract.'),
              { outcome: 'needs-revision', cause: error });
          }
          if (!mayRepairIntentOutput || !isIntentModelOutputError(error)) throw error;
          ports.retryIntentOutput(error);
          if (!attempt) {
            if (Array.isArray(error.details?.violations)) {
              request.context = { suppliedContext: request.context ?? null, recognitionFeedback: error.details.violations };
              suppliedPath = '/suppliedContext' + suppliedPath;
              historyPath = '/suppliedContext' + historyPath;
            }
            continue;
          }
          throw Object.assign(authorError(error.code,
            'The model could not interpret the saved input. Continue on this draft without re-entering your answers.'),
          { outcome: 'needs-revision', cause: error });
        }
      }
      ctx.state.intentChanges = ctx.state.effectiveIntent.changes;
      const priorPlan = documentWork && draft.plan ? {
        planHash: draft.plan.planHash, entryNodeId: draft.plan.entryNodeId, contract: draft.plan.contract ?? null,
        nodes: draft.plan.nodes.map(({ id, kind, name, options, requiredRole }) => ({
          id, kind, name, ...(options?.action || options?.verifier ? { capability: options.action ?? options.verifier } : {}),
          ...(requiredRole ? { requiredRole } : {})
        }))
      } : draft.plan;
      ctx.state.baselineEvidence = { ...(!documentWork && draft.intent ? { priorModelInterpretation: draft.intent } : {}),
        plan: priorPlan ?? null, candidateHash: draft.candidate?.hash ?? null,
        workflow: draft.previousCandidate ? { manifest: authoringManifest(draft.previousCandidate.manifest) } : null };
      if (baseline) ctx.state.baselineEvidence.intentBaseline = baseline;
      if (turn.reviewRevision) ctx.state.baselineEvidence.reviewRejection = turn.reviewRevision;
    },
    async readCatalog(ctx) {
      const requested = ctx.state.authorizedRequest.useCapabilityGraph;
      const ids = options.initialCapabilityIds ?? [];
      const pins = options.initialDocuments ?? [];
      if (requested === false && (ids.length || pins.length)) {
        throw clarify('Required capabilities or documentation conflict with the Graph opt-out',
          [question('capability-graph', 'Authorize the required Graph material or revise the workflow', ['authorize', 'revise'])]);
      }
      const documents = [];
      for (const pin of pins) documents.push(await author.readDocument(pin));
      const guide = await ports.read({ bundledAuthorGuide: true }, () => readFile(new URL('./flowkit-workflow-author/SKILL.md', import.meta.url), 'utf8'));
      if (artifactDigest(guide) !== options.coreIdentity.guideHash) throw authorError('author-resource', 'Bundled Author guide differs from the built core identity');
      const discover = graph && options.discoverCapabilities && requested === true;
      const match = graph && (ids.length || discover) ? await readGraphContext() : undefined;
      const discovery = discover ? await options.discoverCapabilities({
        input: ctx.state.authorizedRequest.draftInputs?.join('\n\n') ?? ctx.state.authorizedRequest.input, requested,
        graph, context: match, requestContext, signal,
        request: (input, context) => ports.request(input, { ...context, stage: 'capability-match' }),
        readDocumentUrl: options.readDocumentUrl && (url => ports.read({ url }, () => options.readDocumentUrl(url, { requestContext, signal })))
      }) : undefined;
      if (requested === true && !discovery) {
        throw clarify('Capability Graph discovery is unavailable for this Host',
          [question('capability-graph', 'Connect an authorized Graph catalog or revise the discovery requirement', ['configure-host', 'revise'])]);
      }
      let discoveredCapabilityIds = [];
      if (discovery) {
        const { selection } = discovery;
        const selectedIds = Array.isArray(selection?.ids) ? selection.ids : [];
        const applicability = Array.isArray(selection?.applicability) ? selection.applicability : [];
        const compatible = selection?.status === 'matched' && selection.completeness === 'complete' &&
          !selection.unresolved?.length && selectedIds.length > 0 && applicability.every(item => item.status === 'applicable') &&
          selectedIds.every(id => typeof id === 'string' && id && applicability.some(item => item.id === id));
        if (!compatible && (selection?.required !== false || selection?.status === 'denied')) {
          const status = selection?.status ?? 'unavailable';
          const instructions = status === 'ambiguous' ? 'Choose a matching capability' :
            status === 'needs_context' ? 'Supply the Graph context needed to verify this capability' :
              'Resolve the required capability in the authorized Graph or revise the request';
          throw clarify('Required Capability Graph discovery did not qualify: ' + status,
            [question('capability-graph', instructions, ['provide-details', 'revise'])], 'FKA_GRAPH_DISCOVERY_REQUIRED');
        }
        if (compatible) {
          discoveredCapabilityIds = [...new Set(selectedIds)];
          if (discovery.documents) documents.push(...discovery.documents);
        }
      }
      const catalog = graph && ids.length ? await graph.getCapabilities({ ids, ...(match === undefined ? {} : { context: match }) }) : null;
      ctx.state.catalogSnapshot = { documents, catalog: catalog ?? null, discoveredCapabilityIds,
        ...(discovery ? { discovery: discovery.selection } : {}),
        generalDocumentation: { text: guide, contentHash: artifactDigest(guide), source: 'bundled-author-guide' },
        hostProfile: options.hostProfile, choices: draft.choices,
        ...(trustedContracts.length ? { hostExecutionContracts: trustedContracts } : {}) };
      ctx.state.confirmedPlan = false;
      const confirmedHash = resume?.currentPlan?.planHash ?? turn.request.confirmedPlanHash;
      if (confirmedHash) {
        if (planToConfirm?.planHash !== confirmedHash || planToConfirm.intentRef.effectiveIntentHash !== ctx.state.effectiveIntent.intentRef.effectiveIntentHash) {
          throw authorError('author-conflict', 'Confirmed Plan or effective intent changed');
        }
        const known = planToConfirm.resourceRequirements ?? [];
        if (discoveredCapabilityIds.some(id => !planToConfirm.capabilityRequirements?.includes(id)) ||
          documents.some(({ evidence }) => !known.some(pin => pin.kind === 'document' &&
          pin.capabilityId === evidence.capabilityId && pin.documentId === evidence.documentId &&
          pin.revision === evidence.revision && pin.contentHash === evidence.contentHash &&
          (evidence.source.type !== 'url' || pin.url === evidence.source.url)))) {
          throw Object.assign(authorError('FKA_PLAN_REVIEW_REQUIRED', 'New authorized Graph evidence changes the confirmed Plan. Review the updated Plan.'), {
            outcome: 'needs-revision'
          });
        }
        const proposal = structuredClone(planToConfirm);
        proposal.assumptions = proposal.assumptions.map(item => ({ ...item, requiresConfirmation: false }));
        proposal.unresolvedIssues = proposal.unresolvedIssues.filter(item => !item.id.startsWith('assumption-') && item.kind !== 'coverage-gap');
        ctx.state.rawText = JSON.stringify(proposal); ctx.state.confirmedPlan = true;
      }
    },
    async validatePlan(ctx) {
      ctx.state.currentPlan = null; ctx.state.planDiagnostics = [];
      ctx.state.planSource = null; ctx.state.planHasSource = false;
      let proposal;
      try { proposal = JSON.parse(ctx.state.rawText); }
      catch (error) { ctx.state.planDiagnostics = [{ code: 'FKA_PLAN_JSON_INVALID', message: error.message }]; return; }
      try {
        if (Array.isArray(proposal.nodes)) {
          const invalidRoles = proposal.nodes.filter(node => node?.requiredRole !== undefined &&
            (!roleBearingKinds.has(node.kind) || !validWorkflowRole(node.requiredRole)));
          if (invalidRoles.length) {
            ctx.state.planDiagnostics = invalidRoles.map(node => ({ code: 'FKA_PLAN_ROLE_INVALID',
              ...(typeof node.id === 'string' ? { nodeId: node.id } : {}),
              message: roleBearingKinds.has(node.kind)
                ? 'Use exactly {id,label} for requiredRole, with a kebab-case ID and a trimmed display label of at most 80 characters.'
                : 'Only Agent, Action, Verification and Human are assigned execution roles. Assign the role to the executable step.' }));
            return;
          }
        }
        const planningIntent = structuredClone(ctx.state.effectiveIntent);
        if (draft.plan?.intentRef?.effectiveIntentHash === planningIntent.intentRef.effectiveIntentHash &&
          draft.plan.intentRef.changeSetHash === planningIntent.intentRef.changeSetHash) planningIntent.intentRef = draft.plan.intentRef;
        const confirmedSource = ctx.state.confirmedPlan && planToConfirm.sourceHash;
        if (!ctx.state.confirmedPlan) {
          const graphIds = ctx.state.catalogSnapshot.discoveredCapabilityIds;
          const capabilityRequirements = proposal.capabilityRequirements ?? [];
          if (graphIds.length && Array.isArray(capabilityRequirements)) {
            proposal.capabilityRequirements = [...new Set([...capabilityRequirements, ...graphIds])];
          }
          const documents = ctx.state.catalogSnapshot.documents.map(({ evidence }) => {
            const { capabilityId, documentId, revision, contentHash, source } = evidence;
            return { kind: 'document', capabilityId, documentId, revision, contentHash,
              ...(source.type === 'url' ? { url: source.url } : {}) };
          });
          const requirements = proposal.resourceRequirements ?? [];
          if (Array.isArray(requirements)) {
            proposal.resourceRequirements = [...requirements.filter(pin => pin.kind !== 'document' ||
              !documents.some(document => document.capabilityId === pin.capabilityId && document.documentId === pin.documentId))
              .map(({ lookup: _lookup, needId: _needId, selection: _selection, ...pin }) => pin), ...documents];
          }
        }
        const declaredDecisions = (proposal.unresolvedIssues ?? []).filter(item => item.blocking);
        const assumedDecision = (proposal.assumptions ?? []).some(item => item.requiresConfirmation);
        if (continuation && !ctx.state.confirmedPlan &&
          (assumedDecision || declaredDecisions.some(issue => answeredPlanQuestions.has(issue.id) || !concretePlanDecision(issue)))) {
          ctx.state.planDiagnostics = [{ code: 'FKA_PLAN_DECISION_UNVERIFIED',
            message: 'Use known choices and Host facts. For a still-missing business decision, supply a distinct question, concrete options with reasons, and a recommendation. Keep already-answered decisions out of blocking issues.' }];
          return;
        }
        let awaitingDecision = declaredDecisions.length > 0 || assumedDecision;
        if (!ctx.state.confirmedPlan && !awaitingDecision && proposal.nodes?.some(node => node.professionalNeeds !== undefined)) {
          const catalog = options.professionalSkillCatalog;
          const collection = catalog && await ports.read({ skillCollection: draft.collectionId }, () =>
            catalog.collection({ collectionId: draft.collectionId, requestContext, signal }));
          proposal = await bindProfessionalNeeds(proposal, { catalog: collection && catalog, collection,
            requestContext, signal, constraints: planningIntent.constraints, read: ports.read, drafts: skillDrafts,
            selectionFor(nodeId, needId) {
              const questionId = `skill-${nodeId}-${needId}`, input = turn.request.input.trim();
              const pending = draft.questions.filter(item => item.id.startsWith('skill-'));
              const option = pending.find(item => item.id === questionId)?.options?.find(({ value, label }) =>
                value.startsWith('[') && (value === input || label === input));
              // A bounded display cannot hide an otherwise authorized exact pin.
              // An unlabelled exact input is unambiguous only for one pending Skill question.
              const explicit = pending.length === 1 && pending[0].id === questionId && professionalSelection(input);
              return option?.value ?? (explicit ? JSON.stringify(explicit) : undefined) ??
                draft.plan?.resourceRequirements?.find(pin => pin.nodeId === nodeId && pin.needId === needId)?.selection;
            },
            async selectCandidates(need, entries) {
              const result = await ports.request({ flowkitProfessionalSkillSelection: { need, entries } }, { stage: 'professional-skill-selection' });
              return Array.isArray(result?.keys) && result.keys.every(key => typeof key === 'string') ? result.keys : null;
            },
            async verifyApplicability(need, candidate) {
              const text = candidate.files['SKILL.md'];
              if (text.length > 24000) return null;
              const result = await ports.request({ flowkitProfessionalSkillReview: { need, text } }, { stage: 'professional-skill-review' });
              return typeof result?.applicable === 'boolean' ? result.applicable : null;
            },
            async draftSkill(need) {
              const response = await ports.request({ flowkitProfessionalSkill: need }, { stage: 'professional-skill-draft' });
              const body = response?.body;
              return typeof body === 'string' && body.trim() && body.length <= 12000 ? body : null;
            } });
          awaitingDecision = proposal.unresolvedIssues.some(issue => issue.blocking);
        }
        let compiledPlan;
        if (confirmedSource || (ctx.state.authorizedRequest.planSource === 'node-options' && !awaitingDecision)) {
          compiledPlan = await materializePlan(draft, proposal, { filename: path.join(workspace, 'candidate.workflow.js'), projectRoot: workspace });
          if (confirmedSource && compiledPlan.sourceHash !== confirmedSource) throw authorError('author-conflict', 'Confirmed Plan source changed');
          if (compiledPlan.diagnostics) {
            ctx.state.planDiagnostics = compiledPlan.diagnostics.map(authorDiagnostic);
            return;
          }
          if (trustedContracts.length) {
            try {
              const roles = proposal.nodes.filter(node => node.requiredRole).map(node => ({ nodeId: node.id, ...node.requiredRole }));
              pinExecutionContracts(compiledPlan.definition, trustedContracts, roles, draft.choices.executionMode);
            } catch (error) {
              ctx.state.planDiagnostics = [{ code: error.code, message: error.message,
                ...(error.nodeId ? { nodeId: error.nodeId } : {}) }];
              return;
            }
          }
          proposal = compiledPlan.proposal;
        }
        if (ctx.state.authorizedRequest.useCapabilityGraph === false &&
            (proposal.capabilityRequirements?.length || proposal.resourceRequirements?.some(pin => pin.kind === 'document'))) {
          throw clarify('The Plan requires Graph material that is currently opted out',
            [question('capability-graph', 'Authorize the required Graph material or revise the workflow', ['authorize', 'revise'])]);
        }
        ctx.state.currentPlan = await author.plan(draft, planningIntent, proposal,
          { previous: planToConfirm, graphContext: proposal.capabilityRequirements?.length ? await readGraphContext() : undefined,
            sourceHash: compiledPlan?.sourceHash });
        if (resume?.currentPlan && ctx.state.currentPlan.planHash !== resume.currentPlan.planHash) {
          throw authorError('author-conflict', 'Validated Plan changed during recovery');
        }
        if (compiledPlan) {
          ctx.state.planSource = compiledPlan.source;
          ctx.state.planHasSource = true;
        }
        const blocking = ctx.state.currentPlan.unresolvedIssues.filter(item => item.blocking);
        if (!ctx.state.confirmedPlan && blocking.length && blocking.every(item => item.kind === 'coverage-gap')) {
          ctx.state.planDiagnostics = blocking.map(({ intentId, description }) => ({
            code: 'FKA_PLAN_COVERAGE_REQUIRED', intentId, message: description
          }));
        }
        const business = blocking.filter(item => item.kind !== 'coverage-gap');
        ctx.state.questions = (ctx.state.confirmedPlan && business.length === 0 ? blocking : business)
          .map(item => planDecision(item, question));
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        ctx.state.planDiagnostics = [{ message: error.message }];
      }
    },
    async bindResources(ctx) {
      const plan = ctx.state.currentPlan;
      if (plan.capabilityRequirements.length && !graph) throw clarify('Capability Graph binding is missing', [question('capability-graph', 'Connect the Host capability catalog', ['configure-host', 'revise'])]);
      const capabilities = await checkPlanCapabilities(graph, plan.capabilityRequirements,
        plan.capabilityRequirements.length ? await readGraphContext() : undefined);
      const documents = [];
      if (plan.resourceRequirements.some(item => !['document', 'professional-skill'].includes(item.kind) && item.required !== false)) {
        throw clarify('Unknown required resource kind', [question('resource-kind', 'Select a supported document or approved Professional Skill', ['revise', 'cancel'])]);
      }
      for (const pin of plan.resourceRequirements.filter(item => item.kind === 'document')) documents.push(await author.readDocument(pin));
      const professionalSkills = plan.resourceRequirements.filter(item => item.kind === 'professional-skill');
      const selected = [];
      const pending = new Map();
      for (const pin of professionalSkills) {
        const draftSkill = [...Array.from(skillDrafts.values(), item => item.candidate), ...(resume?.skillDrafts ?? []), ...(draft.resources?.skillDrafts ?? [])].find(({ manifest }) =>
          'collection:' + manifest.collectionId === pin.source && manifest.skillId === pin.id &&
          manifest.version === pin.version && manifest.digest === pin.digest);
        if (draftSkill) {
          pending.set(draftSkill.hash, draftSkill);
          const { nodeId, id, version, digest, source, lookup } = pin;
          selected.push({ nodeId, id, version, digest, source, draft: true, lookup });
          continue;
        }
        const skill = await readProfessionalSkill(pin);
        if (!skill) {
          if (pin.required === false) continue;
          ctx.state.resourceSnapshot = { ready: false, gap: pin, options: ['create', 'review', 'approve-existing'] };
          ctx.state.questions = [question('missing-professional-skill', `Select an approved exact Professional Skill for ${pin.id}`, ['create-review-approve', 'select-existing'])]; return;
        }
        selected.push(skill);
      }
      ctx.state.resourceSnapshot = { ready: capabilities.supported, capabilities, documents,
        catalogIdentity: authorIdentity(ctx.state.catalogSnapshot),
        ...(pending.size ? { skillDrafts: [...pending.values()] } : {}),
        professionalSkills: selected, hostProfile: options.hostProfile, safetyPolicies: turn.request.safetyPolicies ?? [] };
      ctx.state.reuseCandidate = !!draft.candidate && draft.plan?.planHash === plan.planHash &&
        authorIdentity(draft.resources) === authorIdentity(ctx.state.resourceSnapshot);
      ctx.state.reuseReview = false;
      if (ctx.state.reuseCandidate) {
        setReviewCandidate(ctx.state, draft.candidate, draft.previousCandidate);
        ctx.state.reuseReview = !!turn.priorReview?.qualified && turn.priorReview.coreHash === authorIdentity(options.coreIdentity) &&
          turn.priorReview.reviewPolicy === (options.authorization.reviewPolicy ?? 'separate-pass') &&
          authorIdentity(draft.authorizedRequest) === authorIdentity(ctx.state.authorizedRequest);
      }
    },
    async prepareCandidate(ctx) {
      ctx.state.candidate = null; ctx.state.candidateDiff = null; ctx.state.reviewTarget = null; ctx.state.compileDiagnostics = [];
      const file = path.join(workspace, 'candidate.workflow.js');
      const source = ctx.state.planSource ?? ctx.state.rawText;
      await ports.read({ writeCandidateSource: artifactDigest(source) }, async () => { await writeFile(file, source); return true; });
      let result;
      try {
        result = await ports.read({ compileSource: artifactDigest(source) }, async () => {
          try {
            return await author.prepare(ctx.state.currentPlan, { file, ...draft.target, collectionId: draft.collectionId,
              hostProfile: options.hostProfile, buildId: turn.attemptId, includeSource: draft.choices.includeSource,
              executionMode: draft.choices.executionMode, compilerOptions: { projectRoot: workspace, skillCheck: false },
              documents: ctx.state.resourceSnapshot.documents.map(item => item.evidence),
              hostExecutionContracts: trustedContracts,
              professionalSkills: ctx.state.resourceSnapshot.professionalSkills.map(({ nodeId, id, version, digest, source }) =>
                ({ nodeId, id, version, digest, ...(source === undefined ? {} : { source }) })),
              safetyPolicies: ctx.state.resourceSnapshot.safetyPolicies });
          } catch (error) {
            if (error.code !== 'FKA_PLAN_MISMATCH') throw error;
            return { candidate: null, diagnostics: [{ code: error.code, message: error.message, ...error.detail }] };
          }
        });
      }
      catch (error) {
        if (error.code === 'FKA_HUMAN_LIMIT_REQUIRED') throw clarify(error.message,
          [question(error.nodeId, 'Choose a finite Human revision limit', [2, 1, 3])]);
        if (error.code === 'FKA_SAFETY_POLICY_REQUIRED') throw clarify(error.message,
          [question(error.nodeId, `Approve a Host policy for exact Artifact ${error.artifactHash}`, ['review-exact-policy', 'revise'])]);
        if (/Document|document|Graph/.test(error.message)) throw clarify(error.message, [question('resource-drift', 'Refresh and review the changed resource', ['refresh-review', 'cancel'])]);
        throw error;
      }
      ctx.state.compileDiagnostics = result.diagnostics;
      if (result.candidate) {
        setReviewCandidate(ctx.state, result.candidate, draft.previousCandidate ?? null);
      }
    },
    async bindReviewReceipt(ctx) {
      if (ctx.state.passed !== true || ctx.state.findings.length) {
        ctx.state.reviewRejection = rejectedReview(ctx.state.candidate, ctx.state.findings, documentWork ? 24 : 8);
        ctx.state.reviewDiagnostics = [{ code: 'FKA_REVIEW_NOT_QUALIFIED',
          message: 'Independent review did not pass. Use review-only to review the same candidate, or revise it to address a confirmed issue.',
          candidateHash: ctx.state.candidate.hash, nextAction: 'review-only' }];
        return;
      }
      if (!reviewObservation) throw authorError('author-review', 'No actual semantic review execution was observed');
      const observation = await observeReview({ ...reviewObservation, requestContext, signal });
      if (observation && (observation.requestId ?? observation.executionId) !== reviewObservation.task.execution.requestId) {
        throw authorError('author-review', 'Host review observation does not correlate with the actual review request');
      }
      if (!observation || observation.passed !== true || !observation.subjectId || !observation.executionId ||
        options.authorization.reviewPolicy === 'independent-subject' && (!observation.authorSubjectId || observation.subjectId === observation.authorSubjectId ||
          !observation.sessionId || !observation.authorSessionId || observation.sessionId === observation.authorSessionId ||
          !observation.workspaceId || !observation.authorWorkspaceId || observation.workspaceId === observation.authorWorkspaceId)) {
        throw clarify('Host review observation is not qualified', [question('review-observation',
          options.authorization.reviewPolicy === 'independent-subject' ? 'Configure an independently authorized reviewer and its actual execution evidence' :
            'Configure the actual semantic review execution observer', ['configure-host-review', 'cancel'])]);
      }
      ctx.state.reviewReceipt = { observation, candidateHash: ctx.state.candidate.hash,
        ...(documentReview ? { document: documentReview } : {}) };
    }
  };
  const runtime = { ...session.runtime, evalWhen, isControlSignal: session.runtime.isControlSignal ?? (() => false),
    taskPolicy: { ...policy, deadlineMs,
      maxTaskBytes: Math.min(policy.maxTaskBytes ?? Infinity, turn.budget.limits.maxBytes) },
    async runAgentTask(prepared, context) {
      const id = prepared.task.node.id;
      if (id.endsWith('-repair')) {
        try {
          ports.repair(`${turn.attemptId}/${prepared.task.execution.activationId}`);
        } catch (error) {
          if (error.code === 'FKA_REPAIR_EXHAUSTED') {
            const { planDiagnostics, compileDiagnostics } = prepared.task.input;
            error.repairDiagnostics = planDiagnostics ?? compileDiagnostics ?? [];
          }
          throw error;
        }
      }
      let result;
      if (id === 'semantic-review' && documentWork) {
        let chapterReview;
        try { chapterReview = await documentWork.review(documentTarget.candidate, documentTarget.compilerEvidence, documentSummary); }
        catch (error) {
          documentFailure = Object.assign(error, { outcome: 'needs-revision' });
          throw error;
        }
        const { findings, ...receipt } = chapterReview;
        if (findings.length) {
          return { status: 'succeeded', result: { passed: false, findings }, usage: {
            inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, durationMs: 0, toolCalls: 0 }, events: [] };
        }
        documentReview = receipt;
      }
      result = await observed(() => session.runtime.runAgentTask(prepared, context), id);
      const { code, reason, sideEffectStatus } = result?.status === 'failed' ? result.failure ?? {} : {};
      const canSplitPlan = sideEffectStatus === 'none' && (
        code === 'invalid-result' && ['provider-output-truncated', 'model-output-format'].includes(reason) ||
        code === 'provider-error' && reason === 'provider-context-limit');
      if (documentWork && ['proposal', 'plan-repair'].includes(id) && canSplitPlan) {
        try {
          const plan = await documentWork.plan(prepared.task.input, prepared.task.task.description, trustedContracts);
          result = { status: 'succeeded', result: { rawText: JSON.stringify(plan) }, events: result.events };
        } catch (error) {
          documentFailure = Object.assign(error, { outcome: 'needs-revision' });
          throw error;
        }
      }
      if (result?.status === 'failed' && typeof result.failure?.code === 'string' && typeof result.failure.message === 'string') {
        const { failure } = result;
        const size = modelSizeDiagnostic(failure.size, id);
        if (size) throw Object.assign(authorError(failure.code, `Model stage ${id} (${failure.code}): ${failure.message}`), { size });
        result = { ...result, failure: { ...failure, message: `Model stage ${id} (${failure.code}): ${failure.message}` } };
      }
      if (result?.status === 'succeeded' && (id === 'semantic-review' ?
        typeof result.result?.passed !== 'boolean' || !Array.isArray(result.result?.findings) || result.result.findings.some(item => !isReviewFinding(item)) :
        typeof result.result?.rawText !== 'string')) throw authorError('author-schema', 'Author TaskV2 result does not satisfy its declared output contract');
      if (id === 'semantic-review') reviewObservation = { task: prepared.task, result: structuredClone(result),
        attemptId: turn.attemptId, candidateHash: prepared.task.input.reviewTarget.hash };
      return result;
    },
    async runAction(name, _label, ctx) { ports.check(); await actions[name](ctx); },
    async runVerification(name, _label, { state: value }) {
      ports.check();
      const ready = { intentReady: () => value.effectiveIntent.coverage === 'complete' && !value.effectiveIntent.issues.length &&
          !value.questions.some(question => question.clarification) &&
          value.effectiveIntent.clarificationResults.every(receipt => receipt.status === 'resolved') &&
          !value.effectiveIntent.unresolved.length && !!draft.choices.executionMode &&
          !(draft.operation === 'update' && draft.target.version === draft.previousCandidate.manifest.version),
        planValid: () => !!value.currentPlan && !value.planDiagnostics.length, planReady: () => value.currentPlan.status === 'ready-for-dsl',
        resourcesReady: () => value.resourceSnapshot.ready === true, compiled: () => !!value.candidate,
        reviewPassed: () => !!value.reviewReceipt }[name]();
      const stage = { intentReady: 'intent', planReady: 'plan', compiled: 'candidate' }[name];
      if (ready && stage) recordStage(stage, value);
      if (!ready && name === 'planValid' && resume?.currentPlan) throw authorError('author-conflict', 'Validated Plan could not be revalidated');
      return ready;
    }
  };
  try {
    const coreRoot = new URL('./core/', import.meta.url);
    const identity = options.coreIdentity;
    const result = await runArtifact(fileURLToPath(new URL('workflow.js', coreRoot)), identity.artifactHash, runtime, state,
      { signal, projectRoot: options.workRoot, skillCheck: false });
    // The generated workflow routes action failures through its needs-info
    // terminal. Preserve the explicit technical recovery state in the Host.
    if (documentFailure) throw documentFailure;
    if (result.error?.size || ['needs-clarification', 'needs-revision'].includes(result.error?.outcome) ||
        resume && result.error) {
      if (result.state?.effectiveIntent?.clarificationResults.length && !result.error.clarificationResults) {
        result.error.clarificationResults = result.state.effectiveIntent.clarificationResults;
      }
      throw result.error;
    }
    ports.check(result.error);
    if (documentWork) {
      result.state.documentSource = documentWork.manifest;
      result.state.documentRequest = documentRequest;
    }
    const diff = result.state?.candidateDiff;
    if (diff) {
      const { actionRoutes: _reviewOnlyRoutes, hostExecutionContracts: _privateHostContracts, ...compilerEvidence } = diff.compilerEvidence;
      result.state.candidateDiff = { ...diff, compilerEvidence };
    }
    return { outcome: result.terminal === 'candidate-ready' ? 'candidate-ready' : result.terminal === 'needs-info' ?
      'needs-clarification' : 'needs-revision', state: result.state, coreIdentity: identity, intentBaseline, retainedRootFactAnswers };
  } finally {
    // Only remove this invocation's owned temporary directory, never Host resources or published files.
    if (path.dirname(workspace) === path.resolve(options.workRoot) && path.basename(workspace).startsWith('.flowkit-author-')) {
      await rm(workspace, { recursive: true, force: true });
    }
  }
}
