import path from 'node:path';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { artifactDigest } from '../shared/artifact-identity.mjs';
import { authorDtoLimit, modelSizeDiagnostic } from '../shared/contracts.mjs';
import { sanitizeIntentViolations } from './diagnostics.mjs';
import { during } from '../runtime/tasks.mjs';
import { openLocalSkillStore } from './local-skill-store.mjs';
import { startAuthorDraft, isTerminalDraft } from './draft.mjs';
import { checkCandidate, reviewStandardCandidate, prepareImportedStandardSkill } from './standard-artifact.mjs';
import { authorCoreResult, authorInput, authorSettlement, authorStage, authorTarget, authorIdentity as hash,
  isNewerWorkflowVersion, sameSignedWorkflowOrigin } from './host-target.mjs';
import { defaultSkillDescription, readSkillDescription, validateSkillDescription } from './skill-document.mjs';
import { executeAuthorCore, rejectedReview } from './host-core.mjs';
import { checkProfessionalSkill } from './professional-skills.mjs';
import { discoverPublication, cleanupPublicationGeneration } from './host-discovery.mjs';
import { authorError, budgetPolicy, newTurnBudget, positive, createTurnPorts, jsonBytes } from './host-budget.mjs';
import { hasLongAuthorMaterials } from './document-work.mjs';
import { INTENT_CONTRACT_VERSION, intentClarification, intentSettlementOnBlock, settledChoiceEvidence, unansweredIntentQuestions } from './intent-clarification.mjs';

const clone = value => structuredClone(value);
const select = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
const publicationView = (saved, currentActive, stateVersion) => clone({ ...select(saved,
  ['publicationId', 'namespace', 'storeId', 'draftId', 'collectionId', 'candidateHash', 'previousHash', 'status', 'discovery', 'discoveryError', 'savedAt']),
  ...(saved.generation ? { generation: select(saved.generation, ['discoveryRoot', 'collectionId', 'directory', 'manifestHash', 'generationId', 'snapshotHash']) } : {}),
  currentActive, isCurrent: currentActive === saved.candidateHash, ...(stateVersion === undefined ? {} : { stateVersion }) });
const content = draft => ({ intent: draft.intent?.intentRef?.effectiveIntentHash ?? null, choices: draft.choices, target: draft.target,
  coreIdentity: draft.coreIdentity, plan: draft.plan ?? null, resources: draft.resources ?? null, candidateHash: draft.candidate?.hash ?? null,
  ...(draft.documentSource ? { documentSource: draft.documentSource.sourceIdentity } : {}) });
const requiredId = (value, label) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 256) throw new TypeError(`${label} is required`);
  return value;
};
// Idempotency follows the authenticated operation owner, not its connection or
// the current authorization snapshot. Current authorization is still checked
// for every action, including replay.
const operationScope = (context, collectionId) => ({ namespace: context.namespace,
  collectionId: requiredId(collectionId, 'collectionId'), principalId: requiredId(context.principalId, 'principalId'),
  workspaceId: requiredId(context.workspaceId, 'workspaceId') });
const matchesFingerprint = (stored, current, exactLegacy) => stored === current || stored === exactLegacy;

// Multiple connections in this process share observed physical ownership, never a TTL takeover.
const physicalExecutions = new Map();
const NO_CHANGE = Symbol('no-change');
const validatedStages = ['intent', 'plan', 'candidate'];
const countsPendingCandidate = draft => !!draft && !isTerminalDraft(draft) && !draft.bodyPurged &&
  (!!draft.candidate || !!draft.stageRecovery?.candidateHash) && !draft.savedReceipt;
const turnDeadlineExpired = turn => turn.deadlineExpired === true || turn.failure?.code === 'FKA_DEADLINE' ||
  (turn.budget.deadlineMs !== undefined && Date.now() >= turn.budget.deadlineMs);
const retryRootFactsMatch = (draft, turn) => turn.kind === 'review-only' ||
  hash(draft.rootFactAnswers ?? []) === hash(turn.rootFactAnswers ?? []);

function activeReviewRejection(draft) {
  if (!draft.candidate) return;
  if (draft.reviewRejection?.candidateHash === draft.candidate.hash) return draft.reviewRejection;
  if (draft.diagnostics?.some(entry => entry.code === 'FKA_REVIEW_NOT_QUALIFIED' && entry.candidateHash === draft.candidate.hash)) {
    return rejectedReview(draft.candidate);
  }
}

function assertUncommittedTurn(draft, turn, decision) {
  // An abandoned attempt may still need to release an external hold after trusted reconciliation.
  const reconcilingAbandonment = decision === 'confirm-no-effect' && draft.status === 'abandoned' && turn.status === 'abandoned';
  if (turn.result || (isTerminalDraft(draft) && !reconcilingAbandonment)) {
    throw authorError('author-settlement', 'Committed turns and terminal drafts cannot be settled or retried');
  }
  if (decision === 'confirm-result' && turn.cancelledAtVersion !== undefined) {
    throw authorError('author-settlement', 'A cancelled Author attempt cannot promote a result');
  }
}

/** Create one namespace-owned Author service. Host clients, credentials and permissions stay Host-owned. */
export async function createWorkflowAuthorHost(supplied) {
  const options = { ...supplied };
  options.coreIdentity = JSON.parse(await readFile(new URL('./core/identity.json', import.meta.url), 'utf8'));
  requiredId(options.namespace, 'namespace');
  if (!Array.isArray(options.collectionIds) || !options.collectionIds.length || options.collectionIds.some(id => !id)) throw new TypeError('Authorized collection IDs are required');
  if (typeof options.authorization?.authorize !== 'function') throw new TypeError('Current-request Host authorization is required');
  if (typeof options.authorization.resolveApplicableSafetyPolicies !== 'function') {
    throw new TypeError('An applicable safety policy resolver is required for AuthorHost');
  }
  if (typeof options.execution?.request !== 'function' || typeof options.execution?.createSession !== 'function') {
    throw authorError('author-executor', 'FKA_HOST_BINDING_MISSING: independently responsive execution and guarded request ports are required');
  }
  const policy = budgetPolicy(options.budgetPolicy);
  // Explicit ordinary settings are the shared SDK baseline, except that an
  // unspecified request count defaults to 168 for material-based turns.
  // Validate the document override before resolving its undefined fields.
  const documentPolicy = budgetPolicy(options.documentBudgetPolicy, {
    ...policy, maxRequests: options.budgetPolicy?.maxRequests ?? 168 });
  const requiredCapacity = ['maxPhysicalExecutions', 'maxDrafts', 'maxDraftBytes', 'maxRetainedDraftBytes', 'maxReceiptBytes', 'maxTurnsPerDraft'];
  if (requiredCapacity.some(key => options.capacity?.[key] === undefined)) throw Object.assign(authorError('author-executor', 'Host must configure finite execution, draft and receipt capacities'), {
    missingBindings: requiredCapacity.filter(key => options.capacity?.[key] === undefined) });
  if (typeof options.capacity !== 'object' || Array.isArray(options.capacity) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(options.capacity)) ||
      Reflect.ownKeys(options.capacity).some(key => ![...requiredCapacity, 'maxPendingCandidates'].includes(key))) {
    throw new TypeError('Unknown or invalid Author capacity field');
  }
  const capacity = { maxPhysicalExecutions: positive(options.capacity?.maxPhysicalExecutions, 4, 'physical executions'),
    maxPendingCandidates: positive(options.capacity?.maxPendingCandidates, 16, 'pending candidates'),
    maxDrafts: positive(options.capacity?.maxDrafts, 256, 'drafts'),
    maxDraftBytes: positive(options.capacity?.maxDraftBytes, 8 * 1024 * 1024, 'draft bytes'),
    maxRetainedDraftBytes: positive(options.capacity.maxRetainedDraftBytes, 64 * 1024 * 1024, 'retained draft bytes'),
    maxReceiptBytes: positive(options.capacity.maxReceiptBytes, 64 * 1024 * 1024, 'receipt bytes'),
    maxTurnsPerDraft: positive(options.capacity.maxTurnsPerDraft, 256, 'turn receipts per draft') };
  if (capacity.maxDrafts > 100000 || capacity.maxTurnsPerDraft > 10000) throw authorError('author-capacity', 'Host capacity exceeds bounded inventory limits');
  options.hostProfile = authorInput(options.hostProfile, policy.maxBytes);
  if (options.hostExecutionContracts !== undefined) options.hostExecutionContracts = authorInput(options.hostExecutionContracts, 131072);
  const storageFile = path.resolve(requiredId(options.storageFile, 'storageFile'));
  options.workRoot = path.dirname(storageFile);
  await mkdir(options.workRoot, { recursive: true });
  if (options.discovery?.root && typeof options.discovery.readMapping === 'function' && typeof options.discovery.compareAndSetMapping === 'function') {
    await mkdir(options.discovery.root, { recursive: true });
    options.discovery = { ...options.discovery, root: await realpath(options.discovery.root) };
  }
  let publishing = null, collectionChange = null, closing = false, closed = false, publicHost;
  const store = openLocalSkillStore(storageFile,
    binding => publishing?.hashes.has(binding.candidateHash) && publishing.reviewRef === binding.reviewRef && publishing.approvalRef === binding.approvalRef,
    binding => collectionChange?.planHash === binding.planHash && collectionChange?.approvalRef === binding.approvalRef,
    { namespace: options.namespace });
  const meta = store.authorTransaction(state => state.meta());
  const ownerId = randomUUID();
  const flights = new Map();
  const publications = new Map();
  const closeBarriers = new Map();
  const terminalReceiptReserve = 2048;
  const stagePolicy = hash([INTENT_CONTRACT_VERSION, options.coreIdentity, options.hostProfile, options.hostExecutionContracts ?? [],
    options.initialCapabilityIds ?? [], options.initialDocuments ?? [], options.authorization.reviewPolicy ?? 'separate-pass',
    options.useNodeOptionsForNewDrafts ?? false, options.execution.recoveryPolicyRef ?? null]);
  function checkRetention(usage) {
    if (usage.draftBytes + usage.activeExecutionDrafts * terminalReceiptReserve > capacity.maxRetainedDraftBytes ||
        usage.receiptBytes + usage.tombstoneBytes + usage.settlementReserveBytes > capacity.maxReceiptBytes) {
      throw authorError('author-capacity', 'Retained draft/receipt byte capacity reached; explicit Host retention decision required');
    }
  }
  function physicalSlotUnavailable(state, draft) {
    const physical = state.physicalUsage(draft.id);
    return Boolean(draft.activeExecution || physical.own || physical.total >= capacity.maxPhysicalExecutions);
  }
  function checkCandidateAdmission(state, draft) {
    // Enforce the quota when a draft first acquires a pending candidate, not on
    // updates or settlement of an already admitted candidate. This also covers
    // concurrent completions and imports without evicting any existing receipt.
    if (countsPendingCandidate(draft) && !countsPendingCandidate(state.readDraft(draft.id)) &&
        state.pendingCandidateCount() >= capacity.maxPendingCandidates) {
      throw authorError('author-capacity', 'Pending candidate capacity reached');
    }
  }
  function view(draft, state) {
    const result = select(draft, ['id', 'status', 'collectionId', 'stateVersion', 'contentRevision', 'contentHash', 'goal', 'operation',
      'target', 'choices', 'questions', 'plan', 'candidate', 'previousHash', 'diff', 'diagnostics', 'reviewReceipt', 'approvalReceipt', 'coreIdentity',
      'reconciliationRequired', 'pendingTurnIds', 'bodyPurged']);
    if (draft.intentObservation) result.intentObservation = draft.intentObservation;
    if (draft.clarificationResults?.length) result.clarificationResults = draft.clarificationResults;
    if (draft.localAnswer) result.localAnswer = { ...draft.localAnswer, effective: draft.intentBaseline };
    const rejection = activeReviewRejection(draft);
    if (rejection) result.reviewRejection = rejection;
    if (result.reviewReceipt && Object.entries(receiptBinding(draft)).some(([key, value]) => result.reviewReceipt[key] !== value)) {
      result.reviewReceipt = { ...result.reviewReceipt, qualified: false, reason: 'Current content/core/Host policy differs; run review-only or rebuild' };
      result.approvalReceipt = null;
      if (['approved', 'candidate-ready'].includes(result.status)) result.status = 'needs-review';
    }
    if (draft.recoveryRef) result.recoveryRef = draft.recoveryRef;
    if (draft.documentWork) {
      const { manifest, receipts } = draft.documentWork;
      const counts = { extract: 0, merge: 0, review: 0 };
      for (const { kind } of Object.values(receipts)) {
        if (Object.hasOwn(counts, kind)) counts[kind]++;
      }
      result.documentProgress = { sourceIdentity: manifest.sourceIdentity, sections: manifest.sections.length,
        extracted: counts.extract, merged: counts.merge, reviewed: counts.review };
    }
    const turns = state ? state.turns(draft.id, capacity.maxTurnsPerDraft + 1) :
      store.authorTransaction(state => state.turns(draft.id, capacity.maxTurnsPerDraft + 1));
    result.physicalOutstanding = turns.filter(turn => turn.physicalOutstanding).map(turn => ({ turnId: turn.turnId, attemptId: turn.attemptId }));
    if (['running', 'cancelled'].includes(draft.status)) {
      const interrupted = turns.find(turn => turn.physicalOutstanding && turn.status === draft.status && turn.ownerId !== ownerId &&
        !physicalExecutions.has(JSON.stringify([meta.store_id, draft.id, turn.turnId])));
      if (interrupted) {
        result.status = 'reconciliation-required';
        result.reconciliationRequired = true;
      }
    }
    if (draft.stageRecovery && !isTerminalDraft(draft) && result.status !== 'running') {
      const { turnId } = draft.stageRecovery;
      const turn = turns.find(item => item.turnId === turnId);
      if (turn?.validatedStage) {
        const settled = turn.settlement?.decision === 'confirm-no-effect' && turn.retryStateVersion === draft.stateVersion;
        result.stageRecovery = { ...draft.stageRecovery, attemptId: turn.attemptId, settled,
          ...(settled && turn.retryRef && !turnDeadlineExpired(turn) ? { retryRef: turn.retryRef } : {}) };
      }
    }
    if (draft.resources) result.resources = { ...select(draft.resources, ['ready', 'gap', 'options', 'hostProfile', 'safetyPolicies', 'catalogIdentity']),
      documents: draft.resources.documents?.map(item => item.evidence ?? item) ?? [],
      professionalSkills: draft.resources.professionalSkills?.map(item => select(item, ['nodeId', 'id', 'version', 'digest', 'source', 'approved', 'draft'])) ?? [],
      skillDrafts: draft.resources.skillDrafts ?? [] };
    if (draft.savedReceipt) result.savedReceipt = publicationView(draft.savedReceipt, store.readActive(draft.collectionId, draft.target.skillId)?.hash ?? null);
    return clone({ ...result, storeId: meta.store_id, namespace: options.namespace });
  }
  function read(id) {
    if (closed) throw authorError('author-closed', 'Author service is closed');
    const draft = store.authorTransaction(state => state.readDraft(id));
    if (!draft) throw authorError('author-draft-missing', 'Draft ID is unknown or expired');
    return draft;
  }
  function write(state, draft, previous) {
    draft.stateVersion = previous + 1;
    if (jsonBytes(draft) + (draft.activeExecution ? terminalReceiptReserve : 0) > capacity.maxDraftBytes) {
      throw authorError('author-capacity', 'Draft byte capacity exceeded');
    }
    checkCandidateAdmission(state, draft);
    state.writeDraft(draft, previous);
    checkRetention(state.usage());
  }
  function mutate(id, expected, operation) {
    return store.authorTransaction(state => {
      const draft = state.readDraft(id);
      if (!draft) throw authorError('author-draft-missing', 'Draft ID is unknown or expired');
      if (expected !== undefined && draft.stateVersion !== expected) throw authorError('author-conflict', 'Draft stateVersion changed');
      const result = operation(draft, state);
      if (result === NO_CHANGE) return view(draft, state);
      write(state, draft, draft.stateVersion);
      return result ?? view(draft, state);
    });
  }
  function assertOpen(action) {
    if (closed || closing && !['read', 'cancel', 'settle', 'advance-commit'].includes(action) && !action.startsWith('execute-') && !action.startsWith('discovery')) throw authorError('author-closed', 'Author service is closing');
  }
  function assertAdmission(action, signal) {
    signal?.throwIfAborted();
    assertOpen(action);
  }
  async function authorize(action, collectionId, context, signal, details = {}) {
    assertAdmission(action, signal);
    if (!context || context.namespace !== options.namespace || !context.principalId || !context.sessionId ||
      !context.workspaceId || !context.authorizationSnapshotRef || !Array.isArray(context.authorizedCollections) || !context.authorizedCollections.includes(collectionId) ||
      !options.collectionIds.includes(collectionId)) throw authorError('author-unauthorized', 'Current Host request does not authorize this namespace/collection');
    const authorizedDraft = details.draftId ? read(details.draftId) : null;
    const binding = authorizedDraft ? { ownerScope: authorizedDraft.ownerScope, target: authorizedDraft.target, contentIdentity: receiptBinding(authorizedDraft) } : {};
    if (await options.authorization.authorize({ ...binding, ...details, action, collectionId, requestContext: clone(context), signal }) !== true) {
      throw authorError('author-unauthorized', 'Host denied the current action');
    }
    assertAdmission(action, signal);
  }
  function receiptBinding(draft) {
    return { namespace: options.namespace, storeId: meta.store_id, draftId: draft.id, collectionId: draft.collectionId,
      contentRevision: draft.contentRevision, contentHash: draft.contentHash, candidateHash: draft.candidate?.hash,
      planHash: hash(draft.plan ?? null), resourceHash: hash(draft.resources ?? null), coreHash: hash(options.coreIdentity),
      hostProfileHash: hash(options.hostProfile),
      ...(options.hostExecutionContracts?.length ? { hostExecutionContractHash: hash(options.hostExecutionContracts) } : {}),
      reviewPolicy: options.authorization.reviewPolicy ?? 'separate-pass',
      previousHash: draft.previousHash };
  }
  /** Only a durable, completed core result may be promoted; never resume a partial Standard Run. */
  function applyCoreResult(draft, state, turn, result) {
    if (turn.intentContract !== INTENT_CONTRACT_VERSION ||
      turn.baseContentHash !== draft.contentHash || hash(result.coreIdentity) !== hash(options.coreIdentity)) {
      throw authorError('author-conflict', 'Content or core changed after this turn was accepted');
    }
    const value = result.state;
    if (result.intentBaseline !== undefined) draft.intentBaseline = result.intentBaseline;
    if (result.retainedRootFactAnswers !== undefined) draft.rootFactAnswers = result.retainedRootFactAnswers;
    draft.clarificationResults = value.localAnswer ? value.clarificationResults :
      value.effectiveIntent?.clarificationResults ?? [];
    draft.localAnswer = value.localAnswer;
    if (value.localAnswer) {
      draft.reviewReceipt = turn.priorReview;
      draft.approvalReceipt = turn.priorApproval;
    } else {
      delete draft.intentObservation;
      if (value.candidate) checkCandidate(value.candidate);
      draft.intent = value.effectiveIntent; draft.plan = value.currentPlan ?? null; draft.resources = value.resourceSnapshot ?? null;
      draft.coreIdentity = result.coreIdentity; draft.authorizedRequest = value.authorizedRequest; draft.baselineEvidence = value.baselineEvidence;
      draft.documentSource = value.documentSource; draft.documentRequest = value.documentRequest;
      draft.candidate = value.candidate ?? null; draft.diff = value.candidateDiff ?? null;
    }
    const contentHash = hash(content(draft));
    if (draft.contentHash !== contentHash) { draft.contentRevision++; draft.contentHash = contentHash; draft.reviewReceipt = null; draft.approvalReceipt = null; }
    draft.status = result.outcome; draft.activeExecution = null; draft.reconciliationRequired = false; delete draft.recoveryRef;
    draft.questions = result.outcome === 'needs-clarification' ? value.questions ?? draft.questions : [];
    draft.diagnostics = value.localAnswer ? [{ code: 'FKA_INTENT_LOCAL_ANSWER',
      message: 'Clarification was settled locally. Planning requires a new authorized text request.' },
    ...draft.diagnostics.filter(diagnostic => diagnostic.code !== 'FKA_INTENT_LOCAL_ANSWER')] :
      [...(value.planDiagnostics ?? []), ...(value.compileDiagnostics ?? []), ...(value.reviewDiagnostics ?? [])];
    if (value.reuseReview && turn.priorReview?.contentHash === draft.contentHash &&
      Object.entries(receiptBinding(draft)).every(([key, item]) => turn.priorReview[key] === item)) {
      draft.reviewReceipt = turn.priorReview; draft.approvalReceipt = turn.priorApproval;
    } else if (value.reviewReceipt) {
      const receipt = { ...receiptBinding(draft), ...value.reviewReceipt, qualified: true };
      draft.reviewReceipt = { ...receipt, reviewRef: hash(receipt) };
    }
    if (value.reviewRejection) draft.reviewRejection = value.reviewRejection;
    if (draft.reviewRejection?.candidateHash !== draft.candidate?.hash || draft.reviewReceipt?.qualified) delete draft.reviewRejection;
    if (result.outcome === 'candidate-ready' && !draft.reviewReceipt?.qualified) throw authorError('author-review', 'Completed result has no applicable review qualification');
    if (!value.localAnswer && draft.approvalReceipt && draft.reviewReceipt?.qualified) draft.status = 'approved';
    turn.status = result.outcome; turn.executionToken = null; turn.reconciliationRequired = false;
    delete turn.preparedResult; delete turn.validatedStage; delete draft.stageRecovery;
    const response = view({ ...draft, stateVersion: draft.stateVersion + 1 }, state);
    turn.result = response; turn.settlementReserveBytes = 0;
    state.writeTurn(turn);
    return response;
  }
  async function trackDiscovery(key, draftId, publicationId, signal, reconcile) {
    if (publications.has(key)) return publications.get(key).promise;
    if (closing || closed) return;
    if (publications.size >= capacity.maxPhysicalExecutions) return;
    const controller = new AbortController(), combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const promise = reconcile(combined);
    publications.set(key, { controller, promise, draftId, publicationId });
    try { await promise; } finally { publications.delete(key); }
  }
  function discover(draftId, publicationId, context, signal) {
    return trackDiscovery(JSON.stringify([draftId, publicationId]), draftId, publicationId, signal, combined =>
      discoverPublication({ store, options, context, signal: combined,
        readOperation() {
          const draft = read(draftId);
          return { ...draft.publications[publicationId], skillId: draft.target.skillId };
        },
        updateOperation(update) {
          mutate(draftId, undefined, draft => {
            const operation = draft.publications[publicationId];
            update(operation);
            if (draft.savedReceipt?.publicationId === publicationId) draft.savedReceipt = operation;
          });
        },
        authorizeChange: (action, collectionId, signal, details) =>
          authorize(action, collectionId, context, signal, { draftId, publicationId, ...details }) }));
  }
  async function changeProfessionalSkill(input, operation, context, signal) {
    const { candidate, publicationId, reviewRef, approvalRef } = input;
    const retiring = operation === 'retire';
    const collectionId = requiredId(retiring ? input.collectionId : candidate?.manifest?.collectionId, 'collectionId');
    const skillId = requiredId(retiring ? input.skillId : candidate.manifest.skillId, 'skillId');
    const candidateHash = retiring ? input.candidateHash : candidate.hash;
    const previousHash = retiring ? candidateHash : input.previousHash;
    const action = `professional-skill-${operation}`;
    const scope = { operation, skillId, publicationId: requiredId(publicationId, 'publicationId'), candidateHash, previousHash,
      reviewRef: requiredId(reviewRef, 'reviewRef'), approvalRef: requiredId(approvalRef, 'approvalRef') };
    await authorize(action, collectionId, context, signal, scope);
    if (typeof options.authorization.verifyProfessionalPublication !== 'function') {
      throw authorError('author-executor', 'A Professional publication approval binding is required');
    }
    const hasDigest = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
    if (!hasDigest(candidateHash) || previousHash !== null && !hasDigest(previousHash)) {
      throw authorError('author-input', 'Provide exact Professional candidate and previous version hashes');
    }
    const key = hash(['professional-publication', operationScope(context, collectionId), publicationId]);
    // The publish fingerprint used by existing receipts has no operation field.
    const { operation: _operation, ...identity } = scope;
    const fingerprint = hash(retiring ? scope : identity);
    function readReceipt(state) {
      const receipt = state.readProfessionalPublication(key);
      if (receipt && receipt.fingerprint !== fingerprint) throw authorError('author-conflict', 'Publication ID has different material');
      return receipt;
    }
    let saved = store.authorTransaction(readReceipt);
    if (!saved) {
      const target = retiring ? store.readVersion(collectionId, skillId, candidateHash) : candidate;
      if (!target || target.manifest.kind !== 'professional' || target.manifest.format !== undefined) {
        throw authorError('author-input', 'The target must be an owned Professional Skill');
      }
      checkProfessionalSkill(target);
      const { version, name, digest } = target.manifest;
      const collection = store.readCollectionMetadata(collectionId, { limit: 1 })?.collection;
      if (!collection) throw authorError('author-conflict', 'Professional Skill collection is unavailable');
      const collectionHash = hash(collection);
      if (await options.authorization.verifyProfessionalPublication({ ...scope, namespace: options.namespace,
        storeId: meta.store_id, collectionId, collectionHash, name, version, digest, requestContext: clone(context), signal }) !== true) {
        throw authorError('author-approval', 'Current exact Professional Skill review and approval are required');
      }
      await authorize(action, collectionId, context, signal, scope);
      assertAdmission(action, signal);
      saved = store.authorTransaction(state => {
        const committed = readReceipt(state);
        if (committed) return committed;
        const snapshot = store.readCollectionMetadata(collectionId, { limit: 10001 });
        if (!snapshot || collectionHash !== hash(snapshot.collection)) throw authorError('author-conflict', 'Collection changed after review');
        const active = store.readActive(collectionId, skillId);
        const previous = active ?? (retiring ? null : store.readLatestProfessionalVersion(collectionId, skillId));
        if ((previous?.hash ?? null) !== previousHash || previous && (previous.manifest.kind !== 'professional' ||
            !retiring && !isNewerWorkflowVersion(version, previous.manifest.version))) {
          throw authorError('author-conflict', 'Professional Skill changed after review or the proposed version is not newer');
        }
        if (!retiring && (snapshot.collection.name === name || snapshot.skills.some(item => item.manifest.skillId !== skillId && item.manifest.name === name))) {
          throw authorError('author-conflict', 'Professional Skill name is already reserved in this collection');
        }
        if (!retiring && snapshot.skills.length >= 10000 && !active) throw authorError('author-capacity', 'Approved collection capacity reached');
        publishing = { hashes: new Set([candidateHash]), reviewRef, approvalRef };
        try {
          if (retiring) store.retireProfessionalAtomically({ collectionId, skillId, candidateHash, reviewRef, approvalRef });
          else store.publishAtomically({ candidate, previousHash, reviewRef, approvalRef });
        } finally { publishing = null; }
        const receipt = { status: retiring ? 'retired' : 'saved', namespace: options.namespace, collectionId, skillId, version,
          publicationId, candidateHash, previousHash, savedAt: new Date().toISOString(), fingerprint,
          discovery: options.discovery ? 'pending' : 'not-required' };
        if (options.discovery) {
          if (retiring) receipt.withdrawnSkillName = name;
          receipt.sequence = state.nextPublicationSequence(collectionId);
          receipt.operationId = hash([meta.store_id, key]);
          receipt.collectionSnapshot = store.readCollectionMetadata(collectionId, { limit: 10001 });
          receipt.snapshotHash = hash(receipt.collectionSnapshot);
        }
        state.writeProfessionalPublication(key, receipt);
        checkRetention(state.usage());
        return receipt;
      });
    }
    if (saved.collectionSnapshot) {
      await trackDiscovery(key, null, publicationId, signal, combined => discoverPublication({ store, options, context, signal: combined,
        readOperation: () => store.authorTransaction(readReceipt),
        updateOperation: update => store.authorTransaction(state => {
          const receipt = readReceipt(state);
          update(receipt);
          state.writeProfessionalPublication(key, receipt);
          checkRetention(state.usage());
        }),
        authorizeChange: (discoveryAction, collectionId, signal, details) =>
          authorize(discoveryAction, collectionId, context, signal, { ...scope, ...details }) }));
      saved = store.authorTransaction(readReceipt);
    }
    const currentActive = store.readActive(collectionId, skillId)?.hash ?? null;
    const isCurrent = retiring ? currentActive === null && store.readLatestProfessionalVersion(collectionId, skillId)?.hash === candidateHash :
      currentActive === candidateHash;
    return { ...select(saved, ['status', 'collectionId', 'skillId', 'version', 'publicationId', 'candidateHash', 'previousHash', 'savedAt', 'discovery', 'discoveryError']),
      discovery: saved.discovery ?? 'not-required', currentActive, isCurrent };
  }
  const host = {
    async start(input, currentRequestContext, signal) {
      if (input.target?.description !== undefined) validateSkillDescription(input.target.description);
      await authorize('start', input.collectionId, currentRequestContext, signal, { operation: input.operation ?? 'create', targetRef: input.targetRef, target: input.target });
      requiredId(input.requestId, 'requestId');
      const scope = operationScope(currentRequestContext, input.collectionId);
      let sourceIdentity = {};
      let imported;
      if (input.operation === 'import') {
        const source = await options.resolveImportSource?.(input.importSource, { requestContext: currentRequestContext, signal });
        if (!source?.candidate || !source.sourceRef) throw authorError('author-target', 'A trusted approved import source is required');
        imported = await prepareImportedStandardSkill(source.candidate, { mode: input.importSource.mode, collectionId: input.collectionId,
          skillId: input.importSource.mode === 'migration' ? source.candidate.manifest.skillId :
            input.targetRef?.skillId ?? input.target?.skillId ?? randomUUID(), sourceRef: source.sourceRef, issuer: source.issuer },
        { verifyImport: binding => options.authorization.verifyImport?.({ ...binding, requestContext: currentRequestContext, signal }) });
        sourceIdentity = { sourceHash: source.candidate.hash, issuer: source.issuer };
      }
      const stableFingerprint = material => hash({ ...material, operationScope: scope, ...sourceIdentity });
      const legacyFingerprint = material => hash({ ...material, currentRequestContext, ...sourceIdentity });
      const fingerprint = stableFingerprint(input);
      function matchesStart(replay) {
        const exact = material => matchesFingerprint(replay.startFingerprint, stableFingerprint(material), legacyFingerprint(material));
        if (exact(input)) return true;
        // Older MCP requests included the registered display name as a
        // derived choice. Recover only a provable exact old fingerprint;
        // never silently change the original draft or accept changed material.
        const name = replay.choices?.collectionName;
        if (typeof name !== 'string' || !input.choices || Object.hasOwn(input.choices, 'collectionName')) return false;
        return exact({ ...input, choices: { ...input.choices, collectionName: name } });
      }
      // Authorization/import can suspend while close freezes admission.
      assertAdmission('start', signal);
      let replayId;
      const created = store.authorTransaction(state => {
        const replay = state.findStartRequest(scope, input.requestId);
        if (replay) {
          if (replay.bodyPurged) throw authorError('author-expired', 'Start requestId is expired; it cannot create a new operation');
          if (!matchesStart(replay)) throw authorError('author-conflict', 'Start requestId has different material or an unverified legacy connection identity');
          replayId = replay.id;
          return null;
        }
        if (state.activeDraftCount() >= capacity.maxDrafts) throw authorError('author-capacity', 'Active draft capacity reached; finish or discard an active draft');
        const collection = store.readCollectionMetadata(input.collectionId, { limit: 1 })?.collection;
        const initial = startAuthorDraft(input.goal, { ...options.defaults, ...(collection ? { collectionName: collection.name } : {}), ...input.choices });
        const { previous, operation } = authorTarget(input, store);
        if (imported && previous && (!sameSignedWorkflowOrigin(imported.manifest.importedFrom, previous.manifest.importedFrom) ||
            !isNewerWorkflowVersion(imported.manifest.version, previous.manifest.version))) {
          throw authorError('author-conflict', 'Import update requires the same signed origin and a newer version');
        }
        const importedTarget = imported && { skillId: imported.manifest.skillId, name: imported.manifest.name,
          description: readSkillDescription(imported.files['SKILL.md']), version: imported.manifest.version };
        const target = { skillId: previous?.manifest.skillId ?? randomUUID(), name: previous?.manifest.name ?? 'workflow',
          version: '1.0.0', ...input.target, ...importedTarget };
        target.description ??= previous ? readSkillDescription(previous.files['SKILL.md']) : defaultSkillDescription(input.goal);
        const draft = { ...initial, namespace: options.namespace, collectionId: input.collectionId,
          startRequestId: input.requestId, startFingerprint: fingerprint, stateVersion: 1, contentRevision: 1,
          coreIdentity: options.coreIdentity,
          ownerScope: { principalId: currentRequestContext.principalId, workspaceId: currentRequestContext.workspaceId },
          target,
          operation, previousHash: previous?.hash ?? null,
          collectionBinding: collection ? hash(collection) : null,
          previousCandidate: previous, activeExecution: null, publications: {} };
        if (operation === 'update') {
          if (input.target?.version === previous.manifest.version) throw authorError('author-target', 'Choose a new unused target version');
          if (!input.target?.version) {
            draft.target.version = previous.manifest.version; draft.status = 'needs-clarification';
            const next = previous.manifest.version.replace(/(\d+)$/, number => String(Number(number) + 1));
            draft.questions.push({ id: 'target-version', question: 'Choose an unused version for this update',
              options: [{ value: next, label: next, reason: 'A separate version preserves existing approved Runs.' }, { value: 'custom', label: 'Choose another version' }],
              recommended: next, customAllowed: true });
          }
        }
        if (imported) {
          draft.candidate = imported; draft.status = 'needs-review';
          draft.plan = { importedDefinition: imported.manifest.workflowDefinition, importSource: input.importSource };
          draft.resources = { ready: true, hostProfile: imported.manifest.hostProfile,
            documents: imported.manifest.documents ?? [], professionalSkills: imported.manifest.professionalSkills };
        }
        draft.contentHash = hash(content(draft));
        if (jsonBytes(draft) > capacity.maxDraftBytes) throw authorError('author-capacity', 'Draft byte capacity exceeded');
        checkCandidateAdmission(state, draft);
        state.writeDraft(draft, null);
        checkRetention(state.usage());
        return view(draft, state);
      });
      if (replayId !== undefined) return host.readDraft({ draftId: replayId }, currentRequestContext, signal);
      return created;
    },
    async readDraft(input, currentRequestContext, signal) {
      const draft = read(input.draftId);
      await authorize('read', draft.collectionId, currentRequestContext, signal, { draftId: draft.id });
      return view(draft);
    },
    async readPublication(input, currentRequestContext, signal) {
      const draft = read(input.draftId);
      requiredId(input.publicationId, 'publicationId');
      await authorize('read', draft.collectionId, currentRequestContext, signal,
        { draftId: draft.id, publicationId: input.publicationId });
      const saved = Object.hasOwn(draft.publications, input.publicationId) ? draft.publications[input.publicationId] : null;
      if (!saved || saved.candidateHash !== input.candidateHash || saved.previousHash !== input.previousHash) {
        throw authorError('author-conflict', 'Publication receipt does not match the exact candidate');
      }
      const currentActive = store.readActive(draft.collectionId, draft.target.skillId)?.hash ?? null;
      return clone({ ...select(saved, ['publicationId', 'draftId', 'candidateHash', 'status', 'discovery']),
        isCurrent: currentActive === saved.candidateHash });
    },
    async advanceTurn(input, currentRequestContext, signal, { admissionSignal, admitted } = {}) {
      if (input.target?.description !== undefined) validateSkillDescription(input.target.description);
      const initial = read(input.draftId);
      const beforeAdmission = signal && admissionSignal ? AbortSignal.any([signal, admissionSignal]) : admissionSignal ?? signal;
      await authorize('advance', initial.collectionId, currentRequestContext, beforeAdmission, { draftId: initial.id });
      assertAdmission('advance', beforeAdmission);
      requiredId(input.turnId, 'turnId');
      if ((input.baseline === undefined) !== (input.baselineId === undefined)) throw new TypeError('Intent baseline and ID must be supplied together');
      if (!['authoring', 'review-only', 'retry'].includes(input.kind ?? 'authoring')) throw new TypeError('Unknown Author turn kind');
      const localAnswer = !Object.hasOwn(input, 'input');
      if (!localAnswer && (typeof input.input !== 'string' || !input.input.trim()) ||
        localAnswer && (!input.clarification || input.kind === 'review-only' || input.choices || input.target ||
          input.baseline !== undefined || input.confirmedPlanHash || input.confirmedConstraintIds || input.safetyPolicies || input.useCapabilityGraph !== undefined) ||
        input.clarification && input.kind === 'review-only') {
        throw authorError('author-input', 'Provide current text or an exact clarification reply. Local replies cannot change authoring choices or approvals.');
      }
      if (input.useCapabilityGraph !== undefined && typeof input.useCapabilityGraph !== 'boolean') {
        throw new TypeError('useCapabilityGraph must be a boolean');
      }
      const request = clone({ ...(localAnswer ? {} : { input: input.input }), contextSnapshot: input.contextSnapshot ?? null,
        ...(input.candidateHash === undefined ? {} : { candidateHash: input.candidateHash }),
        ...(input.confirmedPlanHash ? { confirmedPlanHash: input.confirmedPlanHash } : {}),
        ...(input.clarification === undefined ? {} : { clarification: input.clarification }),
        ...(input.useCapabilityGraph === undefined ? {} : { useCapabilityGraph: input.useCapabilityGraph }),
        ...(input.baseline === undefined ? {} : { baseline: input.baseline, baselineId: input.baselineId }),
        ...(input.confirmedConstraintIds ? { confirmedConstraintIds: input.confirmedConstraintIds } : {}),
        safetyPolicies: input.safetyPolicies ?? [] });
      const priorTurn = input.kind === 'retry' ? store.authorTransaction(state => state.readTurn(input.draftId, input.turnId)) : null;
      const turnMaterial = { request, choices: input.choices ?? {}, kind: priorTurn?.kind ?? input.kind ?? 'authoring',
        operation: initial.operation, target: { ...initial.target, ...input.target }, previousHash: initial.previousHash, hostProfile: options.hostProfile, coreIdentity: options.coreIdentity };
      const fingerprintFor = (bindings, rootFactAnswers, choices) => hash({ ...turnMaterial, intentContract: INTENT_CONTRACT_VERSION,
        intentClarification: bindings, rootFactAnswers, ...(choices?.length ? { settledChoices: choices } : {}),
        operationScope: operationScope(currentRequestContext, initial.collectionId) });
      let turn, replay, retryExpired, choiceEvidence;
      store.authorTransaction(state => {
        beforeAdmission?.throwIfAborted();
        if (closing || closed) throw authorError('author-closed', 'Author service is closing');
        const draft = state.readDraft(input.draftId);
        turn = state.readTurn(draft.id, input.turnId);
        if ((draft.intentBaseline && draft.intentBaseline.schemaVersion !== INTENT_CONTRACT_VERSION) ||
          (request.baseline && request.baseline.schemaVersion !== INTENT_CONTRACT_VERSION)) {
          throw authorError('FKA_INTENT_BASELINE_INVALID', 'This Intent baseline is outside the current Author contract');
        }
        if (turn) {
          if (turn.status === 'expired') throw authorError('author-expired', 'Turn ID is expired and cannot be replayed as a new execution');
          if (turn.choiceHistoryVersion !== undefined) {
            choiceEvidence = settledChoiceEvidence(state.turns(draft.id, capacity.maxTurnsPerDraft + 1), draft.id, turn.choiceHistoryVersion);
          }
          if (turn.intentContract !== INTENT_CONTRACT_VERSION || turn.fingerprint !== fingerprintFor(turn.intentClarification, turn.rootFactAnswers, choiceEvidence)) {
            throw authorError('author-conflict', 'Turn ID has different bound material or belongs to a different Intent contract');
          }
          if (input.kind !== 'retry' || turn.consumedRetryRefs && Object.hasOwn(turn.consumedRetryRefs, input.retryRef)) { replay = turn.result ?? view(draft, state); return; }
          assertUncommittedTurn(draft, turn);
          if (!input.retryRef || turn.retryRef !== input.retryRef || turn.retryStateVersion !== draft.stateVersion ||
            input.expectedStateVersion !== draft.stateVersion || turn.physicalOutstanding || turn.status === 'running') {
            throw authorError('author-settlement', 'Retry requires its unconsumed, current no-effect settlement and remaining budget');
          }
          const saved = turn.validatedStage;
          if (saved && (draft.stageRecovery?.turnId !== turn.turnId || saved.binding !== hash([stagePolicy, turn.fingerprint, draft.contentHash]) ||
              saved.digest !== hash(saved.value))) throw authorError('author-conflict', 'Validated stage does not match current content or Host policy');
          if (!retryRootFactsMatch(draft, turn)) {
            throw authorError('author-conflict', 'Root fact history changed after this turn was admitted');
          }
          if (turnDeadlineExpired(turn)) {
            if (!turn.deadlineExpired) {
              turn.deadlineExpired = true;
              state.writeTurn(turn);
            }
            retryExpired = true;
            return;
          }
          // Check before consuming the reference, in the same SQLite transaction that starts the attempt.
          if (physicalSlotUnavailable(state, draft)) throw authorError('author-busy', 'No physical Author execution slot is available');
          const attemptId = randomUUID();
          turn.attemptHistory ??= []; turn.attemptHistory.push({ attemptId: turn.attemptId, status: turn.status, failure: turn.failure ?? null,
            ...(turn.settlement ? { settlement: turn.settlement } : {}) });
          turn.consumedRetryRefs ??= {}; turn.consumedRetryRefs[input.retryRef] = attemptId;
          turn.attemptId = attemptId; turn.ownerId = ownerId; turn.executionToken = randomUUID(); turn.status = 'running'; turn.physicalOutstanding = true;
          turn.settlementReserveBytes = terminalReceiptReserve;
          turn.retryRef = null; delete turn.result; delete turn.failure; delete turn.cancelledAtVersion;
          delete turn.settlement;
          delete turn.preparedResult; delete turn.preparedResultHash; delete draft.recoveryRef;
          draft.activeExecution = turn.executionToken; draft.status = 'running';
          draft.reviewReceipt = null; draft.approvalReceipt = null;
          state.writeTurn(turn); write(state, draft, draft.stateVersion); return;
        }
        if (input.kind === 'retry') throw authorError('author-settlement', 'Unknown original turn cannot be retried');
        if (draft.stateVersion !== input.expectedStateVersion) throw authorError('author-conflict', 'Draft stateVersion changed');
        if (isTerminalDraft(draft)) throw authorError('author-terminal', 'Draft is terminal; start an explicit update draft for a saved version');
        if (Object.hasOwn(request, 'candidateHash') && request.candidateHash !== draft.candidate?.hash) {
          throw authorError('author-conflict', 'Review action must address the exact current candidate');
        }
        if (Object.hasOwn(request, 'candidateHash') && input.kind !== 'review-only' && !activeReviewRejection(draft)) {
          throw authorError('author-conflict', 'The rejected review is no longer current');
        }
        const clarification = input.kind === 'review-only' ? undefined : intentClarification(draft, request.clarification, currentRequestContext);
        const rootFactAnswers = input.kind !== 'review-only' && draft.rootFactAnswers?.length ? draft.rootFactAnswers : undefined;
        const ownTurns = state.turns(draft.id, capacity.maxTurnsPerDraft + 1);
        if (ownTurns.length >= capacity.maxTurnsPerDraft) throw authorError('author-capacity', 'Retained turn receipt capacity reached');
        if (!localAnswer && input.kind !== 'review-only') choiceEvidence = settledChoiceEvidence(ownTurns, draft.id, draft.stateVersion);
        if ((rootFactAnswers || choiceEvidence?.length) && (draft.ownerScope.principalId !== currentRequestContext.principalId ||
            draft.ownerScope.workspaceId !== currentRequestContext.workspaceId)) {
          throw authorError('author-conflict', 'Intent answer history belongs to a different draft owner scope');
        }
        const fingerprint = fingerprintFor(clarification, rootFactAnswers, choiceEvidence);
        const matchesTurn = stored => stored === fingerprint;
        if (physicalSlotUnavailable(state, draft) ||
          ownTurns.some(item => item.reconciliationRequired && !item.settlement)) {
          draft.pendingInputs ??= {};
          if (Object.keys(draft.pendingInputs).length >= 4 && !Object.hasOwn(draft.pendingInputs, input.turnId)) throw authorError('author-capacity', 'Pending input capacity reached');
          const old = Object.hasOwn(draft.pendingInputs, input.turnId) ? draft.pendingInputs[input.turnId] : null;
          if (old && !matchesTurn(old.fingerprint)) throw authorError('author-conflict', 'Pending turn has different material');
          Object.defineProperty(draft.pendingInputs, input.turnId, { value: { fingerprint, request, choices: input.choices ?? {}, target: input.target ?? null }, enumerable: true, writable: true, configurable: true });
          draft.pendingTurnIds = Object.keys(draft.pendingInputs);
          write(state, draft, draft.stateVersion);
          replay = { ...view(draft, state), outcome: 'blocked-by-inflight' }; return;
        }
        if (draft.pendingInputs && Object.hasOwn(draft.pendingInputs, input.turnId) && !matchesTurn(draft.pendingInputs[input.turnId].fingerprint)) throw authorError('author-conflict', 'Pending input changed');
        if (draft.pendingInputs) { delete draft.pendingInputs[input.turnId]; draft.pendingTurnIds = Object.keys(draft.pendingInputs); }
        if (state.pendingCandidateCount() >= capacity.maxPendingCandidates && !countsPendingCandidate(draft)) {
          throw authorError('author-capacity', 'Pending candidate capacity reached');
        }
        delete draft.stageRecovery;
        draft.choices = { ...draft.choices, ...input.choices };
        if (input.target) {
          if (input.target.skillId && input.target.skillId !== draft.target.skillId) throw authorError('author-target', 'Target Skill ID is fixed for this draft');
          draft.target = { ...draft.target, ...input.target };
          if (draft.operation === 'update' && draft.target.version === draft.previousCandidate.manifest.version) throw authorError('author-target', 'Choose a new unused target version');
        }
        startAuthorDraft(draft.goal, draft.choices);
        // Follow the last admitted authoring turn, including a turn that never
        // produced a core result. Client-provided turn IDs have no ordering.
        const lastTurn = draft.lastAuthoringTurnId && state.readTurn(draft.id, draft.lastAuthoringTurnId);
        const previous = draft.authorizedRequest;
        const previousInput = lastTurn?.request.input ?? lastTurn?.draftInputs?.at(-1) ?? previous?.input;
        const awaitingAnswer = draft.status === 'needs-clarification' &&
          (request.input !== previousInput || draft.questions.some(({ id }) => id !== 'execution-mode' && id !== 'target-version'));
        const afterFailure = draft.status === 'failed' || draft.status === 'needs-revision';
        const rejection = input.kind === 'review-only' ? undefined : activeReviewRejection(draft);
        const reviewRevision = rejection ? select(rejection, ['candidateHash', 'findings']) :
          input.kind !== 'review-only' && !draft.candidate && (awaitingAnswer || afterFailure) ? lastTurn?.reviewRevision : undefined;
        const clarifyingDraft = input.kind !== 'review-only' && draft.operation === 'create' && !draft.candidate &&
          (awaitingAnswer || afterFailure) && typeof previousInput === 'string' && !request.confirmedPlanHash &&
          !Object.hasOwn(request, 'baseline') && !request.confirmedConstraintIds?.length &&
          !ownTurns.some(item => item.result?.candidate || Object.hasOwn(item.request ?? {}, 'baseline') ||
            item.request?.confirmedPlanHash || item.request?.confirmedConstraintIds?.length);
        let draftInputs, draftContextSnapshot, answeredPlanQuestionIds;
        if (clarifyingDraft || reviewRevision) {
          draftInputs = [...(lastTurn?.draftInputs ?? previous?.draftInputs ?? [draft.goal])];
          if (typeof previousInput === 'string' && draftInputs.at(-1) !== previousInput) draftInputs.push(previousInput);
          if (!localAnswer && draftInputs.at(-1) !== request.input) draftInputs.push(request.input);
          draftContextSnapshot = request.contextSnapshot ?? lastTurn?.draftContextSnapshot ??
            lastTurn?.request.contextSnapshot ?? previous?.contextSnapshot ?? null;
          // Plan UI answers only suppress redundant Plan questions. Intent replies use the bound SDK receipt.
          const answer = request.input?.trim();
          const matchingQuestions = draft.questions.filter(item => !item.clarification &&
            item.options?.some(({ value, label }) => !['keep-draft', 'provide-details', 'clarify', 'revise'].includes(value) &&
              (value === answer || label === answer)));
          const resolved = new Set(lastTurn?.answeredPlanQuestionIds);
          if (matchingQuestions.length === 1) resolved.add(matchingQuestions[0].id);
          answeredPlanQuestionIds = [...resolved];
        }
        turn = { draftId: draft.id, turnId: input.turnId, intentContract: INTENT_CONTRACT_VERSION,
          ...(clarification ? { intentClarification: clarification } : {}),
          ...(rootFactAnswers ? { rootFactAnswers } : {}),
          // Reconstruct the admitted snapshot from committed receipts on retry.
          ...(choiceEvidence?.length ? { choiceHistoryVersion: draft.stateVersion } : {}),
          kind: input.kind ?? 'authoring', attemptId: randomUUID(), executionToken: randomUUID(),
          ownerId, baseContentHash: draft.contentHash, clarifyingDraft,
          ...(input.kind === 'review-only' ? {} : { useCapabilityGraph: request.useCapabilityGraph ?? lastTurn?.useCapabilityGraph ??
            lastTurn?.request.useCapabilityGraph ?? previous?.useCapabilityGraph }),
          ...(draftInputs ? { draftInputs, draftContextSnapshot, answeredPlanQuestionIds } : {}),
          ...(reviewRevision ? { reviewRevision, reviewAuthorization: select({
            ...previous, ...lastTurn?.reviewAuthorization, ...lastTurn?.request
          }, ['baseline', 'baselineId', 'confirmedConstraintIds']) } : {}),
          priorReview: draft.reviewReceipt ?? null, priorApproval: draft.approvalReceipt ?? null,
          request, fingerprint, status: 'running', physicalOutstanding: true, settlementReserveBytes: terminalReceiptReserve,
          budget: newTurnBudget(hasLongAuthorMaterials(request.contextSnapshot ?? draftContextSnapshot) ? documentPolicy : policy) };
        if (turn.kind === 'authoring') draft.lastAuthoringTurnId = turn.turnId;
        draft.activeExecution = turn.executionToken; draft.status = 'running';
        draft.reviewReceipt = null; draft.approvalReceipt = null;
        state.writeTurn(turn);
        write(state, draft, draft.stateVersion);
      });
      if (retryExpired) throw authorError('author-settlement', 'Retry requires its unconsumed, current no-effect settlement and remaining budget');
      if (replay) {
        await authorize('read', initial.collectionId, currentRequestContext, beforeAdmission, { draftId: initial.id });
        return replay;
      }
      const controller = new AbortController();
      const signals = signal ? [signal, controller.signal] : [controller.signal];
      const deadlineError = turn.budget.deadlineMs === undefined ? undefined : authorError('author-deadline', 'Turn deadline exhausted');
      let deadlineTimer;
      if (deadlineError) {
        const deadlineController = new AbortController();
        const remaining = turn.budget.deadlineMs - Date.now();
        // Keep an explicitly timed SDK turn alive even if its Host only returns a pending Promise.
        if (remaining <= 0) deadlineController.abort(deadlineError);
        else deadlineTimer = setTimeout(() => deadlineController.abort(deadlineError), remaining);
        signals.push(deadlineController.signal);
      }
      const combined = signals.length === 1 ? controller.signal : AbortSignal.any(signals);
      const flight = { controller, pending: new Set(), done: false, draftId: input.draftId, turnId: input.turnId,
        attemptId: turn.attemptId, token: turn.executionToken };
      const key = JSON.stringify([input.draftId, input.turnId]); flights.set(key, flight);
      const globalKey = JSON.stringify([meta.store_id, input.draftId, input.turnId]); physicalExecutions.set(globalKey, flight);
      function releaseFlight() {
        flight.settled = true;
        if (flights.get(key) === flight) flights.delete(key);
        if (physicalExecutions.get(globalKey) === flight) physicalExecutions.delete(globalKey);
      }
      function changeTurn(operation, flags = {}) {
        return store.authorTransaction(state => {
          const current = state.readTurn(input.draftId, input.turnId);
          if (!flags.settlement && current.executionToken !== turn.executionToken) throw authorError('author-fenced', 'Execution token changed');
          const changed = operation(current, state);
          if (!flags.read && changed !== false) {
            state.writeTurn(current);
            const draft = state.readDraft(input.draftId); write(state, draft, draft.stateVersion);
          }
        });
      }
      function finishPhysical() {
        if (flight.settled || !flight.done || flight.pending.size) return;
        changeTurn(current => {
          if (current.attemptId !== flight.attemptId || !current.physicalOutstanding) return false;
          current.physicalOutstanding = false;
        }, { settlement: true });
        releaseFlight();
      }
      function track(promise) {
        flight.pending.add(promise);
        const done = () => {
          flight.pending.delete(promise);
          try { finishPhysical(); } catch (error) { flight.cleanupError = { code: error.code, message: error.message }; }
        };
        promise.then(done, done);
      }
      const ports = createTurnPorts({ changeTurn, signal: combined, requestContext: currentRequestContext,
        execution: options.execution, beforeDispatch: (kind, portInput, toolBinding) => authorize(`execute-${kind}`, initial.collectionId,
          currentRequestContext, combined, { draftId: initial.id, portInput, toolBinding }), track });
      const documentOwner = hash([options.coreIdentity, options.hostProfile, currentRequestContext]);
      const documentSteps = {
        open(manifest) {
          mutate(initial.id, undefined, draft => {
            if (draft.activeExecution !== turn.executionToken) throw authorError('author-fenced', 'Document execution was fenced');
            const previous = draft.documentWork;
            if (previous?.owner === documentOwner && previous.manifest.sourceIdentity === manifest.sourceIdentity) return NO_CHANGE;
            draft.documentWork = { owner: documentOwner, manifest, receipts: {} };
          });
        },
        readStep({ kind, id, sourceIdentity, key }) {
          const work = read(initial.id).documentWork;
          const receipt = work?.receipts[kind + ':' + id];
          if (work?.owner === documentOwner && work.manifest.sourceIdentity === sourceIdentity && receipt?.key === key) return receipt;
        },
        saveStep(receipt) {
          mutate(initial.id, undefined, draft => {
            const work = draft.documentWork;
            if (draft.activeExecution !== turn.executionToken || work?.owner !== documentOwner ||
                work.manifest.sourceIdentity !== receipt.sourceIdentity) throw authorError('author-fenced', 'Document checkpoint identity changed');
            work.receipts[receipt.kind + ':' + receipt.id] = receipt;
          });
        }
      };
      try {
        if (admitted) admitted(view(read(input.draftId)));
        const core = executeAuthorCore({ draft: read(input.draftId), turn, choiceEvidence, options, ports,
          signal: combined, requestContext: currentRequestContext, observeReview: options.authorization.observeReview ?? (() => null), track, documentSteps,
          saveStage(stage, snapshot) {
            mutate(input.draftId, undefined, (draft, state) => {
              combined.throwIfAborted();
              const current = state.readTurn(draft.id, turn.turnId);
              if (draft.activeExecution !== turn.executionToken || current.executionToken !== turn.executionToken ||
                  current.status !== 'running' || current.baseContentHash !== draft.contentHash) {
                throw authorError('author-fenced', 'Validated stage was fenced before storage');
              }
              if (turnDeadlineExpired(current)) throw authorError('author-deadline', 'Turn deadline exhausted');
              // A retry revalidates prerequisites without replacing its last usable stage.
              if (current.validatedStage && validatedStages.indexOf(current.validatedStage.stage) >= validatedStages.indexOf(stage)) return NO_CHANGE;
              const value = authorStage(snapshot, capacity.maxDraftBytes, stage);
              current.validatedStage = { stage, value, digest: hash(value), binding: hash([stagePolicy, current.fingerprint, draft.contentHash]) };
              draft.stageRecovery = { stage, turnId: current.turnId,
                ...(value.currentPlan ? { planHash: value.currentPlan.planHash } : {}),
                ...(value.candidate ? { candidateHash: value.candidate.hash } : {}) };
              state.writeTurn(current);
            });
          } });
        track(core);
        const result = await during(combined, () => core);
        combined.throwIfAborted();
        ports.check();
        mutate(input.draftId, undefined, (draft, state) => {
          const current = state.readTurn(draft.id, turn.turnId);
          if (draft.activeExecution !== turn.executionToken || current.executionToken !== turn.executionToken) throw authorError('author-fenced', 'Core result was fenced before staging');
          current.preparedResult = authorCoreResult(result, capacity.maxDraftBytes); current.preparedResultHash = hash(current.preparedResult);
          draft.recoveryRef = { turnId: current.turnId, attemptId: current.attemptId, resultHash: current.preparedResultHash };
          state.writeTurn(current);
        });
        const commitAuthorization = authorize('advance-commit', initial.collectionId, currentRequestContext, combined, { draftId: initial.id });
        track(commitAuthorization);
        await during(combined, () => commitAuthorization);
        const response = mutate(input.draftId, undefined, (draft, state) => {
          const current = state.readTurn(draft.id, turn.turnId);
          if (draft.activeExecution !== turn.executionToken || current.executionToken !== turn.executionToken) throw authorError('author-fenced', 'Late result cannot change current content');
          combined.throwIfAborted();
          if (turnDeadlineExpired(current)) throw authorError('author-deadline', 'Turn deadline exhausted');
          if (!flight.pending.size) current.physicalOutstanding = false;
          return applyCoreResult(draft, state, current, current.preparedResult);
        });
        if (!flight.pending.size) releaseFlight();
        return response;
      } catch (error) {
        const intentSettlement = error[intentSettlementOnBlock];
        const hasIntentReceipts = !!error.clarificationResults?.length;
        let intentCommitAuthorized = false;
        if (intentSettlement && !combined.aborted) {
          try {
            ports.check();
            const commitAuthorization = authorize('advance-commit', initial.collectionId, currentRequestContext, combined, { draftId: initial.id });
            track(commitAuthorization);
            await during(combined, () => commitAuthorization);
            intentCommitAuthorized = true;
          } catch (commitError) { error = commitError; }
        }
        const recordFailure = compact => mutate(input.draftId, undefined, (draft, state) => {
          const current = state.readTurn(draft.id, turn.turnId);
          if (current.attemptId !== flight.attemptId || current.result) return NO_CHANGE;
          const deadline = combined.aborted ? combined.reason === deadlineError :
            error.code === 'FKA_DEADLINE' || turnDeadlineExpired(current);
          if (deadline || turnDeadlineExpired(current)) current.deadlineExpired = true;
          const code = deadline ? 'FKA_DEADLINE' : String(error.code ?? 'author-execution').slice(0, 64);
          const failureMessage = deadline ? 'Turn deadline exhausted' : error.message;
          const message = compact ? String(failureMessage).slice(0, 192) : failureMessage;
          const size = !deadline && modelSizeDiagnostic(error.size);
          const dtoLimit = !deadline && authorDtoLimit(error.dtoLimit);
          const intentViolations = code === 'MODEL_OUTPUT_INVALID' ? sanitizeIntentViolations(error, compact) : [];
          const diagnostic = { code, message, ...(size ? { size } : {}), ...(dtoLimit ? { dtoLimit } : {}),
            ...(intentViolations.length ? { intentViolations } : {}) };
          const observed = Object.values(current.budget.reservations);
          const unknownWrite = observed.some(item => item.sideEffectStatus === 'unknown');
          const knownWrite = observed.some(item => item.sideEffectStatus === 'known');
          current.reconciliationRequired = unknownWrite || knownWrite ||
            (current.cancelledAtVersion === undefined && !!current.preparedResult) || error.code === 'FKA_RECONCILIATION_REQUIRED';
          if (current.reconciliationRequired) draft.reconciliationRequired = true;
          if (draft.activeExecution === turn.executionToken) {
            draft.activeExecution = null; draft.status = current.reconciliationRequired ? 'reconciliation-required' : deadline ? 'needs-revision' : combined.aborted ? 'cancelled' : (error.outcome ??
              (['FKA_BUDGET_EXHAUSTED', 'FKA_REPAIR_EXHAUSTED', 'FKA_DEADLINE'].includes(error.code) ||
                ['FKA_BUDGET_EXHAUSTED', 'FKA_DEADLINE'].includes(error.kind) ? 'needs-revision' : 'failed'));
            draft.reconciliationRequired = current.reconciliationRequired;
            draft.diagnostics = [diagnostic,
              ...(!compact && error.code === 'FKA_REPAIR_EXHAUSTED' ? error.repairDiagnostics ?? [] : [])];
            if (!compact && error.intentObservation) draft.intentObservation = error.intentObservation;
            // A compact failure may persist fact changes only when there are no omitted receipts.
            const commitIntent = intentCommitAuthorized && (!compact || !hasIntentReceipts) &&
              !deadline && !combined.aborted && !current.reconciliationRequired &&
              current.executionToken === turn.executionToken && current.baseContentHash === draft.contentHash &&
              hash(draft.rootFactAnswers ?? []) === hash(current.rootFactAnswers ?? []);
            const receipts = commitIntent && !compact ? intentSettlement.receipts : undefined;
            if (receipts?.length) {
              const consumed = receipts.filter(receipt => unansweredIntentQuestions(draft.questions, [receipt]).length < draft.questions.length);
              if (consumed.length) {
                // Close bindings only in the same commit that records their settlement on this Turn.
                (current.intentSettlement ??= []).push({ stateVersion: draft.stateVersion + 1, clarificationResults: consumed });
              }
              draft.clarificationResults = receipts;
            }
            if (commitIntent && intentSettlement.rootFacts) draft.rootFactAnswers = intentSettlement.rootFacts;
            // An unauthorized or uncommitted answer cannot consume or replace pending questions.
            if (!hasIntentReceipts || receipts) {
              draft.questions = (!compact && error.questions) || unansweredIntentQuestions(
                draft.questions.filter(question => question.clarification), receipts ?? []);
            }
            draft.reviewReceipt = null; draft.approvalReceipt = null;
          }
          current.status = current.reconciliationRequired ? 'reconciliation-required' : draft.status; current.executionToken = null;
          current.failure = { ...diagnostic, sideEffectStatus: unknownWrite ? 'unknown' : knownWrite ? 'known' : 'none' };
          current.settlementReserveBytes = 0;
          state.writeTurn(current);
        });
        try { recordFailure(false); }
        catch (failure) {
          if (failure.code !== 'FKA_CAPACITY') throw failure;
          recordFailure(true);
        }
        flight.done = true; finishPhysical();
        await authorize('read', initial.collectionId, currentRequestContext, signal, { draftId: initial.id });
        return view(read(input.draftId));
      } finally { clearTimeout(deadlineTimer); flight.done = true; finishPhysical(); }
    },
    async reviewCandidate(input, currentRequestContext, signal) {
      const draft = read(input.draftId);
      await authorize('review', draft.collectionId, currentRequestContext, signal, { draftId: draft.id });
      if (!draft.candidate || input.candidateHash !== draft.candidate.hash || input.previousHash !== draft.previousHash) throw authorError('author-conflict', 'Exact candidate and previous identity are required');
      const receipt = clone(draft.reviewReceipt ?? null);
      if (receipt && Object.entries(receiptBinding(draft)).some(([key, value]) => receipt[key] !== value)) {
        receipt.qualified = false; receipt.reason = 'Current content/core/Host policy differs; run review-only or rebuild';
      }
      const rejection = activeReviewRejection(draft);
      return { diff: reviewStandardCandidate(draft.candidate, draft.previousCandidate), receipt, ...(rejection ? { rejection: clone(rejection) } : {}) };
    },
    async recordApproval(input, currentRequestContext, signal) {
      const draft = read(input.draftId);
      await authorize('approve', draft.collectionId, currentRequestContext, signal, { draftId: draft.id, approvalRef: input.approvalRef });
      if (draft.activeExecution || !draft.reviewReceipt?.qualified || input.candidateHash !== draft.candidate?.hash || input.reviewRef !== draft.reviewReceipt.reviewRef ||
        input.previousHash !== draft.previousHash || Object.entries(receiptBinding(draft)).some(([key, value]) => draft.reviewReceipt[key] !== value)) throw authorError('author-approval', 'Approval must bind the qualified exact candidate and previous version');
      const observation = await options.authorization.verifyApproval?.({ ...receiptBinding(draft), reviewRef: input.reviewRef,
        approvalRef: input.approvalRef, requestContext: clone(currentRequestContext), signal });
      if (observation?.approved !== true || !observation.subjectId || !observation.approvalId) throw authorError('author-approval', 'Host did not observe explicit user approval');
      await authorize('approve', draft.collectionId, currentRequestContext, signal, { draftId: draft.id, approvalRef: input.approvalRef });
      assertAdmission('approve', signal);
      return mutate(draft.id, input.expectedStateVersion, current => {
        if (current.contentHash !== draft.contentHash) throw authorError('author-conflict', 'Content changed during approval');
        current.approvalReceipt = { ...receiptBinding(current), reviewRef: input.reviewRef, approvalRef: input.approvalRef, observation };
        current.status = 'approved';
      });
    },
    async publish(input, currentRequestContext, signal) {
      const draft = read(input.draftId);
      await authorize('publish', draft.collectionId, currentRequestContext, signal, { draftId: draft.id, approvalRef: input.approvalRef, publicationId: input.publicationId });
      requiredId(input.publicationId, 'publicationId');
      const fingerprint = hash({ candidateHash: input.candidateHash, previousHash: input.previousHash,
        reviewRef: input.reviewRef, approvalRef: input.approvalRef });
      const replay = Object.hasOwn(draft.publications, input.publicationId) ? draft.publications[input.publicationId] : null;
      if (replay) {
        if (replay.fingerprint !== fingerprint) throw authorError('author-conflict', 'Publication ID has different material');
        await discover(draft.id, input.publicationId, currentRequestContext, signal);
        const current = read(draft.id);
        return publicationView(current.publications[input.publicationId], store.readActive(draft.collectionId, draft.target.skillId)?.hash ?? null, current.stateVersion);
      }
      if (draft.activeExecution || !draft.reviewReceipt?.qualified || input.candidateHash !== draft.candidate?.hash ||
        input.reviewRef !== draft.reviewReceipt.reviewRef || input.previousHash !== draft.previousHash) {
        throw authorError('author-approval', 'Current exact review and user approval are required');
      }
      const observation = await options.authorization.verifyApproval?.({ ...receiptBinding(draft), reviewRef: input.reviewRef,
        approvalRef: input.approvalRef, requestContext: clone(currentRequestContext), signal });
      if (observation?.approved !== true || !observation.subjectId || !observation.approvalId) throw authorError('author-approval', 'Current exact review and user approval are required');
      await authorize('publish', draft.collectionId, currentRequestContext, signal, { draftId: draft.id, approvalRef: input.approvalRef, publicationId: input.publicationId });
      assertAdmission('publish', signal);
      try { mutate(draft.id, input.expectedStateVersion, (current, state) => {
        const binding = receiptBinding(current);
        if (current.contentHash !== draft.contentHash || current.reviewReceipt?.reviewRef !== draft.reviewReceipt.reviewRef) throw authorError('author-conflict', 'Content changed during publication approval verification');
        current.approvalReceipt = { ...binding, reviewRef: input.reviewRef, approvalRef: input.approvalRef, observation };
        if (current.activeExecution || !current.reviewReceipt?.qualified || !current.approvalReceipt || input.candidateHash !== current.candidate?.hash ||
          input.previousHash !== current.previousHash || input.reviewRef !== current.reviewReceipt.reviewRef ||
          input.approvalRef !== current.approvalReceipt.approvalRef ||
          Object.entries(binding).some(([key, value]) => current.approvalReceipt[key] !== value || current.reviewReceipt[key] !== value)) {
          throw authorError('author-approval', 'Current exact review and user approval are required');
        }
        checkCandidate(current.candidate);
        const collection = store.readCollectionMetadata(current.collectionId, { limit: 10001 });
        if (!collection || collection.skills.length > 10000) throw authorError('author-capacity', 'An approved bounded collection is required before saving');
        if (current.collectionBinding && current.collectionBinding !== hash(collection.collection)) throw authorError('author-conflict', 'Collection directory changed after review; rebase the target');
        if ((store.readActive(current.collectionId, current.target.skillId)?.hash ?? null) !== input.previousHash) throw authorError('author-conflict', 'Active workflow changed after review; no original publication receipt exists');
        const proposedSkills = current.resources?.skillDrafts ?? [];
        for (const skill of proposedSkills) {
          checkProfessionalSkill(skill);
          const { skillId, collectionId, version, digest } = skill.manifest;
          if (collectionId !== current.collectionId || !current.candidate.manifest.professionalSkills.some(pin =>
              pin.id === skillId && pin.version === version && pin.digest === digest && pin.source === 'collection:' + collectionId)) {
            throw authorError('author-conflict', 'Professional Skill draft differs from the approved workflow bindings');
          }
        }
        publishing = { hashes: new Set([input.candidateHash, ...proposedSkills.map(skill => skill.hash)]), reviewRef: input.reviewRef, approvalRef: input.approvalRef };
        try {
          for (const skill of proposedSkills) {
            store.publishAtomically({ candidate: skill, previousHash: null, reviewRef: input.reviewRef, approvalRef: input.approvalRef });
          }
          store.publishAtomically({ candidate: current.candidate, ...input });
        } finally { publishing = null; }
        const saved = { publicationId: input.publicationId, fingerprint, ...binding, status: 'saved', discovery: options.discovery ? 'pending' : 'not-required',
          sequence: state.nextPublicationSequence(current.collectionId), operationId: hash([meta.store_id, current.id, input.publicationId]),
          collectionSnapshot: store.readCollectionMetadata(current.collectionId, { limit: 10001 }), savedAt: new Date().toISOString() };
        saved.snapshotHash = hash(saved.collectionSnapshot);
        Object.defineProperty(current.publications, input.publicationId, { value: saved, enumerable: true, writable: true, configurable: true });
        current.savedReceipt = saved; current.status = 'saved';
        // write() after this callback commits alongside the formal version and active pointer.
        return publicationView(saved, input.candidateHash, current.stateVersion + 1);
      }); } catch (error) {
        const operations = read(draft.id).publications;
        const committed = Object.hasOwn(operations, input.publicationId) ? operations[input.publicationId] : null;
        if (!committed || committed.fingerprint !== fingerprint) throw error;
      }
      await discover(draft.id, input.publicationId, currentRequestContext, signal);
      const current = read(draft.id);
      return publicationView(current.publications[input.publicationId], store.readActive(draft.collectionId, draft.target.skillId)?.hash ?? null, current.stateVersion);
    },
    publishProfessionalSkill: (input, context, signal) => changeProfessionalSkill(input, 'publish', context, signal),
    retireProfessionalSkill: (input, context, signal) => changeProfessionalSkill(input, 'retire', context, signal),
    async cancelTurn(input, currentRequestContext, signal) {
      const draft = read(input.draftId); await authorize('cancel', draft.collectionId, currentRequestContext, signal, { draftId: draft.id });
      if (!Number.isSafeInteger(input.expectedStateVersion) || input.expectedStateVersion < 1) throw authorError('author-input', 'An exact draft stateVersion is required');
      let flight;
      const result = mutate(draft.id, undefined, (current, state) => {
        const turn = state.readTurn(draft.id, input.turnId);
        if (!turn) throw authorError('author-turn-missing', 'Turn is unknown');
        if (turn.cancelledAtVersion === input.expectedStateVersion) return NO_CHANGE;
        if (current.stateVersion !== input.expectedStateVersion) throw authorError('author-conflict', 'Draft stateVersion changed');
        if (turn.result || turn.status === 'cancelled' && turn.executionToken === null) return NO_CHANGE;
        if (turn.status !== 'running' || !turn.executionToken || current.activeExecution !== turn.executionToken) {
          throw authorError('author-conflict', 'Turn is no longer active');
        }
        flight = physicalExecutions.get(JSON.stringify([meta.store_id, draft.id, input.turnId]));
        if (flight?.attemptId !== turn.attemptId) throw authorError('author-reconcile', 'Reconcile the interrupted Author turn');
        const externalEffect = Object.values(turn.budget.reservations).some(item => item.sideEffectStatus !== 'none');
        turn.cancelledAtVersion = input.expectedStateVersion;
        turn.executionToken = null;
        turn.status = externalEffect ? 'reconciliation-required' : 'cancelled';
        turn.reconciliationRequired = externalEffect;
        current.reconciliationRequired = externalEffect;
        current.activeExecution = null;
        current.status = turn.status;
        if (externalEffect) current.recoveryRef = { turnId: turn.turnId, attemptId: turn.attemptId };
        else delete current.recoveryRef;
        state.writeTurn(turn);
      });
      flight?.controller.abort(authorError('author-cancelled', 'Host cancelled turn'));
      return result;
    },
    async settleTurn(input, currentRequestContext, signal) {
      const draft = read(input.draftId); await authorize('settle', draft.collectionId, currentRequestContext, signal, { draftId: draft.id });
      const observedTurn = store.authorTransaction(state => state.readTurn(draft.id, input.turnId));
      if (!observedTurn) throw authorError('author-turn-missing', 'Turn is unknown');
      if (observedTurn.intentContract !== INTENT_CONTRACT_VERSION) {
        throw authorError('author-conflict', 'Settlement belongs to a different Intent contract');
      }
      if (input.decision === 'confirm-no-effect' &&
          Object.values(observedTurn.budget.reservations).some(receipt => receipt.sideEffectStatus === 'known')) {
        throw authorError('author-settlement', 'A settled write cannot be reconciled as having no effect');
      }
      assertUncommittedTurn(draft, observedTurn, input.decision);
      requiredId(input.evidenceRef, 'Trusted settlement evidenceRef');
      const suppliedProof = await options.authorization.verifySettlement?.({ ...input, namespace: options.namespace, storeId: meta.store_id,
        attemptId: observedTurn.attemptId, resultHash: observedTurn.preparedResultHash ?? null,
        reservations: clone(observedTurn.budget.reservations), requestContext: clone(currentRequestContext), signal });
      const observation = suppliedProof == null ? undefined : authorSettlement(suppliedProof, capacity.maxDraftBytes);
      if (!observation || observation.attemptId !== observedTurn.attemptId || observation.evidenceRef !== input.evidenceRef ||
        observation.draftId !== draft.id || observation.turnId !== input.turnId) throw authorError('author-settlement', 'Trusted Host settlement evidence is required for the exact attempt');
      await authorize('settle', draft.collectionId, currentRequestContext, signal, { draftId: draft.id });
      return mutate(draft.id, input.expectedStateVersion, (current, state) => {
        const turn = state.readTurn(draft.id, input.turnId);
        if (!turn || turn.attemptId !== observedTurn.attemptId) throw authorError('author-conflict', 'Settlement attempt changed');
        assertUncommittedTurn(current, turn, input.decision);
        if (input.decision === 'confirm-no-effect' &&
            Object.values(turn.budget.reservations).some(receipt => receipt.sideEffectStatus === 'known')) {
          throw authorError('author-settlement', 'A settled write cannot be reconciled as having no effect');
        }
        if (current.activeExecution && current.activeExecution !== turn.executionToken) throw authorError('author-conflict', 'Another turn owns the draft execution');
        const physical = physicalExecutions.get(JSON.stringify([meta.store_id, draft.id, input.turnId]));
        if (input.decision !== 'abandon' && (physical?.pending.size || observation.physicalDone !== true)) throw authorError('author-busy', 'Actual execution is still outstanding or physical proof is missing');
        if (current.activeExecution === turn.executionToken) current.activeExecution = null;
        turn.executionToken = null;
        if (!physical?.pending.size && observation.physicalDone === true) turn.physicalOutstanding = false;
        turn.settlement = { decision: input.decision, observation };
        if (input.decision === 'abandon') {
          current.status = 'abandoned'; current.reviewReceipt = null; current.approvalReceipt = null;
          delete current.stageRecovery;
          turn.status = 'abandoned'; turn.retryRef = null;
          turn.unresolvedExternalRefs = Object.entries(turn.budget.reservations).filter(([, receipt]) => receipt.sideEffectStatus === 'unknown').map(([id]) => id);
        }
        else if (input.decision === 'confirm-no-effect' && observation.noEffect === true) {
          const budget = turn.budget;
          const abandoned = current.status === 'abandoned';
          if (turnDeadlineExpired(turn)) turn.deadlineExpired = true;
          const remaining = !turn.deadlineExpired && budget.used.requests < budget.limits.maxRequests &&
            budget.used.toolCalls < budget.limits.maxToolCalls && budget.used.ioCalls < budget.limits.maxIoCalls && budget.used.bytes < budget.limits.maxBytes;
          turn.retryRef = remaining && !abandoned && retryRootFactsMatch(current, turn) ? turn.retryRef ?? randomUUID() : null;
          turn.retryStateVersion = current.stateVersion + 1;
          turn.status = abandoned ? 'abandoned' : 'failed'; turn.reconciliationRequired = false; current.reconciliationRequired = false;
          if (!abandoned && ['running', 'reconciliation-required'].includes(current.status)) current.status = 'failed';
          for (const receipt of Object.values(budget.reservations)) if (receipt.sideEffectStatus === 'unknown') {
            receipt.sideEffectStatus = 'none'; receipt.settlementRef = input.evidenceRef;
            delete receipt.receiptReserveBytes;
          }
          budget.receiptReserveBytes = 0;
          for (const operation of Object.values(budget.toolOperations ?? {})) if (operation.status === 'unknown' || operation.status === 'running') operation.status = 'no-effect';
        } else if (input.decision === 'confirm-result') {
          if (!turn.preparedResult || observation.resultHash !== turn.preparedResultHash || hash(turn.preparedResult) !== turn.preparedResultHash) {
            throw authorError('author-settlement', 'Only a durable completed core result with an exact trusted resultHash can be committed');
          }
          const result = applyCoreResult(current, state, turn, turn.preparedResult);
          return { retryRef: null, stateVersion: current.stateVersion + 1, budget: clone(turn.budget), result };
        } else throw authorError('author-settlement', 'Settlement decision/evidence mismatch');
        state.writeTurn(turn);
        return { retryRef: turn.retryRef ?? null, stateVersion: current.stateVersion + 1, budget: clone(turn.budget) };
      });
    },
    async discard(input, currentRequestContext, signal) {
      const draft = read(input.draftId); await authorize('discard', draft.collectionId, currentRequestContext, signal, { draftId: draft.id });
      assertAdmission('discard', signal);
      if (input.generationId) {
        if (draft.stateVersion !== input.expectedStateVersion) throw authorError('author-conflict', 'Draft stateVersion changed');
        const key = JSON.stringify([draft.id, 'cleanup', input.generationId]);
        if (publications.has(key)) return publications.get(key).promise;
        if (publications.size >= capacity.maxPhysicalExecutions) throw authorError('author-capacity', 'Discovery operation capacity reached');
        const controller = new AbortController(), combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
        const promise = (async () => {
          await cleanupPublicationGeneration({ store, options, draft, generationId: input.generationId, context: currentRequestContext, signal: combined, authorize });
          return mutate(draft.id, undefined, current => {
            const op = Object.values(current.publications).find(value => value.generation?.generationId === input.generationId);
            op.generationRemoved = true; op.discovery = 'removed';
            if (current.savedReceipt?.publicationId === op.publicationId) current.savedReceipt = op;
          });
        })();
        publications.set(key, { controller, promise, draftId: draft.id, publicationId: 'cleanup:' + input.generationId });
        try { return await promise; } finally { publications.delete(key); }
      }
      if (input.purgeBody) {
        if (!options.retention || input.retentionPolicyRef !== options.retention.policyRef || !Number.isSafeInteger(options.retention.idempotencyRetentionMs) ||
          options.retention.idempotencyRetentionMs < 1) throw authorError('author-executor', 'Body cleanup requires an explicit Host retention policy');
        await authorize('cleanup', draft.collectionId, currentRequestContext, signal, { draftId: draft.id, retentionPolicyRef: input.retentionPolicyRef });
      }
      assertAdmission('discard', signal);
      return mutate(draft.id, input.expectedStateVersion, (current, state) => {
        if (current.bodyPurged) return NO_CHANGE;
        const turns = state.turns(current.id, capacity.maxTurnsPerDraft + 1);
        if (turns.some(turn => turn.physicalOutstanding || turn.reconciliationRequired && !turn.settlement)) throw authorError('author-busy', 'Cancel and settle outstanding execution first');
        if (input.candidateHash !== (current.candidate?.hash ?? null)) throw authorError('author-conflict', 'Candidate changed');
        current.status = 'discarded'; current.reviewReceipt = null; current.approvalReceipt = null;
        if (input.purgeBody) {
          if (Object.keys(current.publications).length || turns.some(turn => turn.preparedResult && turn.status !== 'abandoned' ||
            Object.values(turn.budget.reservations).some(receipt => receipt.sideEffectStatus === 'unknown'))) {
            throw authorError('author-reconcile', 'Referenced publications, completed results or unknown effects must be retained');
          }
          const tombstone = { ...select(current, ['id', 'namespace', 'collectionId', 'stateVersion', 'contentRevision', 'contentHash', 'startRequestId', 'startFingerprint', 'ownerScope']),
            status: 'expired', bodyPurged: true, goal: '[expired]', choices: {}, questions: [],
            target: select(current.target, ['skillId', 'name', 'version']), publications: {},
            retention: { policyRef: input.retentionPolicyRef, purgedAt: Date.now(), retainUntil: Date.now() + options.retention.idempotencyRetentionMs } };
          for (const key of Object.keys(current)) delete current[key]; Object.assign(current, tombstone);
          for (const turn of turns) {
            delete turn.request; delete turn.result; delete turn.preparedResult; delete turn.priorReview; delete turn.priorApproval;
            delete turn.draftInputs; delete turn.draftContextSnapshot; delete turn.answeredPlanQuestionIds; delete turn.intentClarification;
            delete turn.rootFactAnswers; delete turn.choiceHistoryVersion; delete turn.intentSettlement;
            delete turn.reviewRevision; delete turn.reviewAuthorization;
            delete turn.validatedStage;
            turn.status = 'expired'; turn.retryRef = null; turn.executionToken = null; state.writeTurn(turn);
          }
        }
      });
    },
    createMcpOptions(currentRequestContext, bindings = {}) {
      const requestContext = currentRequestContext && authorInput(currentRequestContext, policy.maxBytes);
      // Connection discovery must not enumerate collections from another
      // connection's broader grants. The unbound internal SDK view retains
      // the service inventory; each bound request still rechecks authorization.
      const collectionIds = requestContext === undefined ? [...options.collectionIds] :
        options.collectionIds.filter(id => requestContext?.namespace === options.namespace &&
          Array.isArray(requestContext.authorizedCollections) && requestContext.authorizedCollections.includes(id));
      return { namespace: options.namespace, collectionIds, defaultCollectionId: bindings.defaultCollectionId, authorHost: publicHost,
        requestContext, store, resolveAuthoringInput: bindings.resolveAuthoringInput ?? options.resolveAuthoringInput,
        resolveCollectionPlan: bindings.resolveCollectionPlan, runWorkflow: bindings.runWorkflow, resumeWorkflow: bindings.resumeWorkflow,
        limits: bindings.limits,
        ...(typeof options.authorization.verifyProfessionalPublication === 'function' &&
          typeof bindings.resolveProfessionalPublication === 'function' ? { resolveProfessionalPublication: bindings.resolveProfessionalPublication } : {}),
        queueAuthoringTurn(input, context, admissionSignal) {
          return new Promise((resolve, reject) => {
            host.advanceTurn(authorInput(input, policy.maxBytes), authorInput(context, policy.maxBytes), undefined,
              { admissionSignal, admitted: resolve })
              .then(resolve, reject);
          });
        },
        authorize: async (request, context = requestContext) => {
          await authorize(request.action ?? request.operation, request.collectionId, context, request.signal); return true;
        },
        async applyCollectionPlan(plan, approvalRef, context, signal) {
          const { verifiedCollectionPlan } = await import('./collections.mjs');
          const verified = verifiedCollectionPlan(plan);
          await authorize('collection-plan', plan.destination.id, context ?? requestContext, signal, { plan: verified.plan, planHash: verified.planHash, approvalRef });
          assertAdmission('collection-plan', signal);
          collectionChange = { planHash: verified.planHash, approvalRef };
          try { return store.applyCollectionPlan(plan, approvalRef); } finally { collectionChange = null; }
        } };
    },
    async close({ mode = 'drain', timeoutMs = 5000, waitFor } = {}) {
      if (closed) return { closed: true, outstanding: 0 };
      if (!['drain', 'cancel'].includes(mode)) throw new TypeError('Choose drain or cancel');
      const deadline = performance.now() + positive(timeoutMs, 5000, 'close timeout');
      if (waitFor !== undefined) {
        if (typeof waitFor?.then !== 'function') throw new TypeError('Host close waitFor must be a promise');
        if (!closeBarriers.has(waitFor)) {
          const barrier = { status: 'pending' };
          closeBarriers.set(waitFor, barrier);
          Promise.resolve(waitFor).then(() => { barrier.status = 'fulfilled'; },
            cause => { barrier.status = 'failed'; barrier.cause = cause; });
        }
      }
      closing = true;
      if (mode === 'cancel') for (const flight of flights.values()) {
        mutate(flight.draftId, undefined, (draft, state) => {
          const turn = state.readTurn(flight.draftId, flight.turnId);
          if (turn.attemptId !== flight.attemptId || turn.result || turn.executionToken === null) return NO_CHANGE;
          const token = turn.executionToken; turn.executionToken = null; turn.status = 'cancelled'; state.writeTurn(turn);
          if (draft.activeExecution === token) { draft.activeExecution = null; draft.status = 'cancelled'; }
        });
        flight.controller.abort(authorError('author-cancelled', 'Author Host closing'));
      }
      if (mode === 'cancel') for (const job of publications.values()) job.controller.abort(authorError('author-cancelled', 'Author discovery closing'));
      const barriers = () => [...closeBarriers.values()].filter(item => item.status !== 'fulfilled');
      const outstanding = () => flights.size + publications.size + barriers().length;
      while (!closed && outstanding() && performance.now() < deadline) {
        if (barriers().some(item => item.status === 'failed')) break;
        await new Promise(resolve => setTimeout(resolve, Math.min(10, Math.max(1, deadline - performance.now()))));
      }
      if (closed) return { closed: true, outstanding: 0 };
      if (outstanding()) {
        const pending = barriers();
        return { closed: false, outstanding: outstanding(),
          executions: [...flights.values()].map(({ draftId, turnId, attemptId, cleanupError }) => ({ draftId, turnId, attemptId, cleanupError })),
          publications: [...publications.values()].map(({ draftId, publicationId }) => ({ draftId, publicationId })),
          ...(pending.length ? { hostDrains: pending.length, failedHostDrains: pending.filter(item => item.status === 'failed').length } : {}) };
      }
      store.close(); closed = true;
      return { closed: true, outstanding: 0 };
    }
  };
  publicHost = Object.freeze(Object.fromEntries(Object.entries(host).map(([name, method]) => [name,
    ['createMcpOptions', 'close'].includes(name) ? method : async (input, context, signal, advanceOptions) =>
      method(authorInput(input, policy.maxBytes), authorInput(context, policy.maxBytes), signal,
        name === 'advanceTurn' ? { admissionSignal: advanceOptions?.admissionSignal } : undefined)])));
  return publicHost;
}
