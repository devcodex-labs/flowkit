/// <reference types="node" />

import type { AgentExecutionResult, Diagnostic, ModelSizeDiagnostic, PreparedAgentTask, HostPreparationContext, Runtime } from './index.js';
import type { FlowkitMcpOptions } from './mcp.js';
import type { DescriptionRef, JsonSchemaObject, JsonValue, ObjectSchema } from './dsl.js';
import type { Basis, Binding, ClarificationResult, EffectiveIntentSnapshot, FieldResult, IntentIssue, IntentParseRequest,
  IntentResult, JsonObject, LocalAnswerResult, Response as IntentResponse, StructuredResponse } from '@devcodex/intent-runtime';

/** Host-authenticated request grants. Namespace, principal and workspace are stable operation identity;
 * session and authorization snapshot identify the current connection/grants, not a new operation. */
export interface AuthorRequestContext {
  namespace: string; principalId: string; sessionId: string; workspaceId: string; authorizedCollections: string[];
  authorizationSnapshotRef: string;
}
export interface AuthorBudgetPolicy {
  /** Optional positive duration in milliseconds. An admitted turn retains its original absolute deadline. */
  durationMs?: number;
  maxRequests: number; maxToolCalls: number; maxIoCalls: number; maxBytes: number; maxResponseBytes: number;
}
export interface AuthorPortContext {
  signal: AbortSignal; requestContext: AuthorRequestContext;
  /** Effective response reservation for this guarded request. */
  maxResponseBytes?: number;
  /** Available in execution.request. Call when the actual transport is invoked. */
  onProviderDispatch?(transport: 'http' | 'codex-cli'): void;
  /** Available in execution.request. Report before reducing a Provider response to a business value. */
  onProviderResponse?(result: unknown, response?: Response): void;
  [key: string]: unknown;
}
export interface AuthorGuardedPorts {
  request(input: unknown, context?: object): Promise<unknown>;
  tool(input: unknown, context: { sideEffect: 'read' | 'write'; toolName: string; operationKey?: string; [key: string]: unknown }): Promise<unknown>;
  io(input: unknown, context?: object): Promise<unknown>;
}
export interface AuthorTarget { skillId?: string; name: string; description: string; version: string }
export type AuthorExecutionMode = 'standard' | 'interactive-p0-a' | 'interactive-p0-b' | 'interactive-p1' | 'interactive-p2';
export interface AuthorChoices { project?: string; collectionName?: string; executionMode?: AuthorExecutionMode; includeSource?: boolean }
export interface AuthorCandidate {
  files: Record<string, string>; hash: string;
  manifest: { collectionId: string; skillId: string; name: string; version: string; artifactHash: string; [key: string]: unknown };
}
export interface AuthorProfessionalSkill {
  files: Record<string, string>; hash: string;
  manifest: { kind: 'professional'; collectionId: string; skillId: string; name: string; version: string; description: string;
    format?: 'codex-native'; digest: string; files: Record<string, string> };
}
export interface AuthorProfessionalCatalogScope {
  requestContext: AuthorRequestContext; signal: AbortSignal;
}
/** Review material for a reusable runtime procedure. Roles and constraints do not grant permissions. */
export interface AuthorProfessionalNeed {
  readonly id: string;
  readonly description: string;
  readonly node: {
    readonly duty?: string;
    readonly description?: string | readonly string[];
    readonly descriptionRefs?: readonly DescriptionRef[];
    readonly requiredRole?: Readonly<{ id: string; label: string }>;
    readonly inputs: readonly string[];
    /** Workflow-entry declarations for matching input names. Earlier steps may change runtime values. */
    readonly workflowInput?: Readonly<{ properties: Readonly<Record<string, JsonSchemaObject>>; required: readonly string[] }>;
    readonly output?: ObjectSchema;
    readonly constraints?: ReadonlyArray<Readonly<{ id: string; statement: string;
      kind: 'must' | 'must_not' | 'precondition' | 'should'; expression?: JsonValue }>>;
  };
}
export interface AuthorProfessionalCollection { id: string; name: string; directory: string }
export interface AuthorReviewRejection {
  candidateHash: string;
  findings: Array<{ message: string; nodeIds: string[]; rule?: string }>;
  actions: Array<{ kind: 'review-only' | 'authoring'; candidateHash: string; label: string }>;
}
type DraftHumanRepair = NonNullable<Diagnostic['repair']>;
type AuthorIntentViolationRule = 'STRUCTURE' | 'MISSING_REQUIRED' | 'TYPE_MISMATCH' | 'UNKNOWN_KEY' | 'DUPLICATE_ID' |
  'REFERENCE_NOT_FOUND' | 'SOURCE_INVALID' | 'FIELD_OWNERSHIP' | 'SEMANTIC_INVARIANT';
export interface AuthorDraftView {
  id: string; namespace: string; storeId: string; collectionId: string; stateVersion: number; contentRevision: number; contentHash: string;
  status: string; goal: string; choices: AuthorChoices; questions: Array<{ id: string; question: string; options: unknown[]; recommended: string; customAllowed?: boolean;
    clarification?: { scopeRef: string; binding: Binding; basis: Basis; questionIndex: number } }>;
  clarificationResults?: ClarificationResult[];
  intentObservation?: { coverage: EffectiveIntentSnapshot['coverage']; unresolved: string[]; issues: IntentIssue[] };
  localAnswer?: { status: 'complete' | 'partial'; effective: EffectiveIntentSnapshot; fieldResults: FieldResult[]; issues: IntentIssue[]; facts: JsonObject };
  candidate?: AuthorCandidate | null; previousHash: string | null;
  reviewReceipt?: { qualified: boolean; reviewRef: string; candidateHash: string; [key: string]: unknown } | null;
  reviewRejection?: AuthorReviewRejection;
  documentProgress?: { sourceIdentity: string; sections: number; extracted: number; merged: number; reviewed: number };
  /** Validated but uncommitted stage. A verified no-effect settlement can issue retryRef for the original turn. */
  stageRecovery?: { stage: 'intent' | 'plan' | 'candidate'; turnId: string; attemptId: string; settled: boolean;
    planHash?: string; candidateHash?: string; retryRef?: string };
  approvalReceipt?: { approvalRef: string; [key: string]: unknown } | null;
  diagnostics?: Array<{ code?: string; message?: string; size?: ModelSizeDiagnostic;
    /** Bounded, redacted Intent output violations when code is MODEL_OUTPUT_INVALID. */
    intentViolations?: Array<{ rule?: AuthorIntentViolationRule; code?: AuthorIntentViolationRule | 'MODEL_OUTPUT_INVALID';
      path?: string; field?: string; validator?: string }>;
    /** The measured value or the first measured prefix that exceeded a limit. */
    dtoLimit?: { object: 'input' | 'validated-stage' | 'core-result' | 'settlement-proof' | 'task' | 'prepared-task';
      stage: string; unit: 'members' | 'depth' | 'bytes'; actual: number; limit: number };
    repair?: DraftHumanRepair & {
    /** When present, append edge to this prefix to recover the full bounded witness. */
    witnessPrefix?: DraftHumanRepair['witness'];
  }; [key: string]: unknown }>;
  [key: string]: unknown;
}
type HostActionRouteTarget = { kind: 'action'; id: string } | { kind: 'terminal'; status: 'succeeded' | 'failed' };

export type HostExecutionContract = { id: string; version: string; implementationDigest: string;
  roles?: readonly string[]; rules: readonly string[] } & (
  { kind: 'action'; effect: 'read-only' | 'write'; reads: readonly string[]; writes: readonly string[];
    resultRoutes?: { key: string; cases: ReadonlyArray<{ value: string | number | boolean | null;
      settlement?: 'applied' | 'no-effect'; next: HostActionRouteTarget }> };
    noEffectFailureRoute?: HostActionRouteTarget } |
  { kind: 'verification'; effect?: never; reads?: never; writes?: never; resultRoutes?: never; noEffectFailureRoute?: never });

export interface AuthorHostOptions {
  /** Optional trusted catalog for matching and pinning existing Action and Verification implementations. */
  hostExecutionContracts?: readonly HostExecutionContract[];
  namespace: string; storageFile: string; collectionIds: string[];
  hostProfile: { id: string; digest: string; [key: string]: unknown };
  defaults?: AuthorChoices;
  /** Compile the initial Standard Plan from its validated node options. */
  useNodeOptionsForNewDrafts?: boolean;
  /** Guarded turn requests (including Provider retries) have a separate limit from TaskPolicy.maxDispatches.
   * Omitted maxRequests defaults to 24 for ordinary turns and 168 for material-based turns. */
  budgetPolicy?: Partial<AuthorBudgetPolicy>;
  /** Explicit finite overrides of the material-based policy. Undefined inherits; null and unknown fields are rejected. */
  documentBudgetPolicy?: Partial<AuthorBudgetPolicy>;
  /** Finite required capacities. maxDrafts limits nonterminal drafts, not retained history; physical outstanding turns are counted independently. maxPendingCandidates defaults to 16. Unknown fields and null are rejected. */
  capacity: { maxPhysicalExecutions: number; maxPendingCandidates?: number; maxDrafts: number; maxDraftBytes: number;
    maxRetainedDraftBytes: number; maxReceiptBytes: number; maxTurnsPerDraft: number };
  retention?: { policyRef: string; idempotencyRetentionMs: number };
  discovery?: {
    root: string;
    readMapping(scope: { namespace: string; collectionId: string; requestContext: AuthorRequestContext; signal?: AbortSignal }): Promise<AuthorDiscoveryMapping | null>;
    compareAndSetMapping(scope: { namespace: string; collectionId: string; requestContext: AuthorRequestContext; signal?: AbortSignal;
      expected: AuthorDiscoveryMapping | null; next: AuthorDiscoveryMapping | null; operationId: string }): Promise<unknown>;
    observeMapping?(scope: { namespace: string; collectionId: string; requestContext: AuthorRequestContext; signal?: AbortSignal;
      mapping: AuthorDiscoveryMapping; files: string[]; withdrawn?: { name: string; previousMapping?: AuthorDiscoveryMapping | null } }): Promise<boolean>;
    /** Only a trusted, exact withdrawal receipt may explain an empty mapping during a later CAS. */
    confirmWithdrawnMapping?(scope: { namespace: string; collectionId: string; requestContext: AuthorRequestContext; signal?: AbortSignal;
      expected: AuthorDiscoveryMapping }): Promise<boolean>;
    /** Host must keep new Run admission closed for this generation through cleanup. */
    readReferences?(scope: { namespace: string; collectionId: string; generationId: string; discoveryRoot: string; requestContext: AuthorRequestContext; signal?: AbortSignal }):
      Promise<{ generationId: string; evidenceRef: string; referenced: boolean; closedForNewRuns: boolean }>;
  };
  execution: {
    /** A trusted binding uses the request context hook to identify actual dispatches. */
    reportsProviderDispatch?: boolean;
    /** Stable identity of the binding policies that must match when resuming a validated stage. */
    recoveryPolicyRef?: string;
    /** If supplied, bill these exact transport bytes instead of measuring the guarded JSON argument. */
    measureRequest?(input: unknown): { actualBytes: number; object: 'http-request' | 'codex-stdin';
      transport: 'http' | 'codex-cli' } | undefined;
    request(input: unknown, context: AuthorPortContext): Promise<unknown>;
    tool?(input: unknown, context: AuthorPortContext): Promise<unknown>;
    io?(input: unknown, context: AuthorPortContext): Promise<unknown>;
    /** Intent request.context may contain Host-bound revision evidence and separate supplied context. Both are model evidence. */
    createSession(ports: AuthorGuardedPorts, context: { signal: AbortSignal; requestContext: AuthorRequestContext; draftId: string; turnId: string; attemptId: string;
      budget: Readonly<Omit<AuthorBudgetPolicy, 'durationMs'>> }):
      Promise<{ intentRuntime: { parse(input: IntentParseRequest, options?: { signal?: AbortSignal }):
          Promise<IntentResult | { kind: 'local_result'; result: LocalAnswerResult }> };
        runtime: Pick<Runtime, 'validateResult'> & { runAgentTask(task: PreparedAgentTask, context: HostPreparationContext): Promise<AgentExecutionResult>; [key: string]: unknown } }>;
  };
  authorization: {
    authorize(binding: { action: string; collectionId: string; requestContext: AuthorRequestContext; signal?: AbortSignal; [key: string]: unknown }): boolean | Promise<boolean>;
    observeReview(binding: { task: unknown; result: unknown; requestContext: AuthorRequestContext; [key: string]: unknown }):
      Promise<{ passed: boolean; subjectId: string; executionId: string; requestId?: string; authorSubjectId?: string;
        sessionId?: string; authorSessionId?: string; workspaceId?: string; authorWorkspaceId?: string }>;
    verifyApproval(binding: { approvalRef: string; candidateHash?: string; requestContext: AuthorRequestContext; [key: string]: unknown }):
      Promise<{ approved: boolean; subjectId: string; approvalId: string }>;
    /** Verify the exact reviewed candidate and explicit approval in the Host's own approval system. */
    verifyProfessionalPublication?(binding: AuthorProfessionalPublicationBinding): boolean | Promise<boolean>;
    verifySettlement?(binding: { draftId: string; turnId: string; attemptId: string; evidenceRef: string; resultHash: string | null; [key: string]: unknown }):
      Promise<{ verified: boolean; draftId: string; turnId: string; attemptId: string; evidenceRef: string;
        physicalDone: boolean; noEffect?: boolean; resultHash?: string | null }>;
    verifySafetyPolicy?(binding: object): boolean | Promise<boolean>;
    resolveApplicableSafetyPolicies(scope: object): readonly {nodeId:string;policyRef:string}[] |
      Promise<readonly {nodeId:string;policyRef:string}[]>;
    verifyImport?(binding: object): boolean | Promise<boolean>;
    reviewPolicy?: 'separate-pass' | 'independent-subject';
  };
  capabilityGraph?: object | ((context: { requestContext: AuthorRequestContext; signal: AbortSignal }) => object | Promise<object>);
  discoverCapabilities?(scope: { input: string; requested?: boolean; graph: object; context: unknown; requestContext: AuthorRequestContext; signal: AbortSignal;
    request: (input: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;
    readDocumentUrl?: (url: string) => Promise<{ url: string; bytes: Uint8Array }> }): Promise<{
      selection: unknown;
      documents?: { text: string; evidence: { capabilityId: string; documentId: string; revision: string; contentHash: string;
        source: { type: 'url'; url: string } | { type: 'file'; path: string } } }[];
    } | undefined>;
  resolveCapabilityGraphContext?(context: { collectionId: string; requestContext: AuthorRequestContext; signal: AbortSignal }):
    { facts?: Record<string, string | number | boolean>; notes?: string } |
    Promise<{ facts?: Record<string, string | number | boolean>; notes?: string } | undefined> | undefined;
  initialCapabilityIds?: string[];
  initialDocuments?: object[];
  resolveImportSource?(input: { sourceRef: string; mode: 'new-collection' | 'migration' }, context: { requestContext: AuthorRequestContext; signal?: AbortSignal }): Promise<{ candidate: AuthorCandidate; sourceRef: string; issuer?: string }>;
  readDocumentUrl?(url: string, context: { requestContext: AuthorRequestContext; signal: AbortSignal }): Promise<{ url: string; bytes: Uint8Array }>;
  /** Explicit Host authorization for a historical pin. A missing result blocks that review. */
  readHistoricalDocument?(pin: { capabilityId: string; documentId: string; revision: string; contentHash: string;
    source: { type: 'url'; url: string } | { type: 'file'; path: string } },
    context: { requestContext: AuthorRequestContext; signal: AbortSignal; candidateHash: string }):
    Promise<{ bytes: Uint8Array; evidence: object } | null>;
  professionalSkillCatalog?: {
    collection(scope: AuthorProfessionalCatalogScope & { collectionId: string }): AuthorProfessionalCollection | null | Promise<AuthorProfessionalCollection | null>;
    search(scope: AuthorProfessionalCatalogScope & AuthorProfessionalNeed & { collection: AuthorProfessionalCollection;
      selection?: string;
      selectCandidates?(need: AuthorProfessionalNeed,
        entries: { key: string; id: string; name: string; description: string; source: string }[]): Promise<string[] | null>;
      verifyApplicability(need: AuthorProfessionalNeed, candidate: AuthorProfessionalSkill): Promise<boolean | null> }): Promise<{
      /** True only when all relevant authorized candidates were checked. A verified positive match can exist even when false. */
      complete?: boolean;
      /** Known relevant candidates remain unverified. Require an exact choice before using a verified match. */
      unresolvedCandidates?: boolean;
      denied?: boolean; occupied?: boolean; matches?: Array<{ candidate: AuthorProfessionalSkill; source: string; approved: true }> }>;
  };
  resolveProfessionalSkill?(pin: object, context: AuthorProfessionalCatalogScope & { collectionId: string }): Promise<{
    id: string; version: string; digest: string; source?: string; approved: boolean;
    reviewMaterial?: { text: string; contentHash: string };
  } | null>;
  resolveAuthoringInput?: FlowkitMcpOptions['resolveAuthoringInput'];
}
export interface AuthorDiscoveryMapping {
  generationId: string; discoveryRoot: string; snapshotHash: string; manifestHash: string; operationId: string;
  /** A collection rename projection is approved by its collection plan, not a Workflow publication. */
  operationKind?: 'collection-rename' | 'collection-root-refresh'; projectionId?: string;
  [key: string]: unknown;
}
export interface AuthorTargetRef { collectionId: string; skillId: string; baseArtifactHash: string; baseVersion: string }
export interface AuthorStartInput { collectionId: string; requestId: string; goal: string; choices?: AuthorChoices;
  /** Workflow Skill metadata. An omitted description is derived for creation or read from the verified Skill for updates and imports. */
  target?: Partial<AuthorTarget>; operation?: 'create' | 'update' | 'import'; targetRef?: AuthorTargetRef; importSource?: { sourceRef: string; mode: 'new-collection' | 'migration' } }
interface AuthorTurnIdentity {
  draftId: string; expectedStateVersion: number; turnId: string;
  candidateHash?: string;
  contextSnapshot?: unknown;
  retryRef?: string;
}
export type AuthorTurnInput = AuthorTurnIdentity & ({
  input: string; kind?: 'authoring' | 'review-only' | 'retry';
  clarification?: { scopeRef: string; responses: [IntentResponse, ...IntentResponse[]] };
  choices?: AuthorChoices; baseline?: EffectiveIntentSnapshot; baselineId?: string; confirmedConstraintIds?: string[];
  safetyPolicies?: Array<{ nodeId: string; policyRef: string }>; confirmedPlanHash?: string;
  useCapabilityGraph?: boolean; target?: Partial<AuthorTarget>;
} | {
  input?: never; kind?: 'authoring' | 'retry';
  clarification: { scopeRef: string; responses: [StructuredResponse, ...StructuredResponse[]] };
});
export interface AuthorCandidateIdentity { draftId: string; candidateHash: string; previousHash: string | null }
export interface AuthorApprovalInput extends AuthorCandidateIdentity { expectedStateVersion: number; reviewRef: string; approvalRef: string }
export interface AuthorPublicationInput extends AuthorApprovalInput { publicationId: string }
export interface AuthorProfessionalPublicationInput {
  candidate: AuthorProfessionalSkill; previousHash: string | null; publicationId: string; reviewRef: string; approvalRef: string;
}
export interface AuthorProfessionalRetirementInput {
  collectionId: string; skillId: string; candidateHash: string; publicationId: string; reviewRef: string; approvalRef: string;
}
export interface AuthorProfessionalPublicationBinding extends Omit<AuthorProfessionalPublicationInput, 'candidate'> {
  operation: 'publish' | 'retire';
  namespace: string; storeId: string; collectionId: string; collectionHash: string; skillId: string;
  candidateHash: string; name: string; version: string; digest: string; requestContext: AuthorRequestContext; signal?: AbortSignal;
}
export interface AuthorProfessionalPublicationReceipt {
  status: 'saved' | 'retired'; discovery: 'not-required' | 'pending' | 'active' | 'superseded';
  discoveryError?: { code: string; message: string };
  collectionId: string; skillId: string; version: string; publicationId: string; savedAt: string;
  candidateHash: string; previousHash: string | null; currentActive: string | null; isCurrent: boolean;
}
export interface WorkflowAuthorHost {
  start(input: AuthorStartInput, context: AuthorRequestContext, signal?: AbortSignal): Promise<AuthorDraftView>;
  /** An admission-only signal fences the initial authorization and transaction. */
  advanceTurn(input: AuthorTurnInput, context: AuthorRequestContext, signal?: AbortSignal,
    options?: { admissionSignal?: AbortSignal }): Promise<AuthorDraftView>;
  readDraft(input: { draftId: string }, context: AuthorRequestContext, signal?: AbortSignal): Promise<AuthorDraftView>;
  readPublication(input: AuthorCandidateIdentity & { publicationId: string }, context: AuthorRequestContext, signal?: AbortSignal): Promise<{
    publicationId: string; draftId: string; candidateHash: string; status: string; discovery: string; isCurrent: boolean
  }>;
  reviewCandidate(input: AuthorCandidateIdentity, context: AuthorRequestContext, signal?: AbortSignal): Promise<{
    diff: unknown; receipt: AuthorDraftView['reviewReceipt']; rejection?: AuthorReviewRejection
  }>;
  recordApproval(input: AuthorApprovalInput, context: AuthorRequestContext, signal?: AbortSignal): Promise<AuthorDraftView>;
  publish(input: AuthorPublicationInput, context: AuthorRequestContext, signal?: AbortSignal): Promise<{ status: string; currentActive: string | null; [key: string]: unknown }>;
  /** Independent Professional publication. Exact replay requires current scope access. */
  publishProfessionalSkill(input: AuthorProfessionalPublicationInput, context: AuthorRequestContext,
    signal?: AbortSignal): Promise<AuthorProfessionalPublicationReceipt & { status: 'saved' }>;
  /** End current discovery while retaining approved historical identities. */
  retireProfessionalSkill(input: AuthorProfessionalRetirementInput, context: AuthorRequestContext,
    signal?: AbortSignal): Promise<AuthorProfessionalPublicationReceipt & { status: 'retired' }>;
  settleTurn(input: { draftId: string; expectedStateVersion: number; turnId: string; evidenceRef: string; decision: 'confirm-result' | 'confirm-no-effect' | 'abandon' }, context: AuthorRequestContext, signal?: AbortSignal): Promise<{ retryRef: string | null; stateVersion: number; budget: unknown; result?: AuthorDraftView }>;
  discard(input: { draftId: string; expectedStateVersion: number; candidateHash: string | null; purgeBody?: boolean; retentionPolicyRef?: string; generationId?: string }, context: AuthorRequestContext, signal?: AbortSignal): Promise<AuthorDraftView>;
  cancelTurn(input: { draftId: string; expectedStateVersion: number; turnId: string }, context: AuthorRequestContext, signal?: AbortSignal): Promise<AuthorDraftView>;
  createMcpOptions(context?: AuthorRequestContext, bindings?: Pick<FlowkitMcpOptions, 'defaultCollectionId' | 'resolveAuthoringInput' | 'resolveCollectionPlan' | 'resolveProfessionalPublication' | 'runWorkflow' | 'resumeWorkflow' | 'limits'>): FlowkitMcpOptions;
  /** Cancel/drain within an observation budget. waitFor resolves only after Host-owned store consumers settle; a rejected barrier blocks closure. */
  close(options?: { mode?: 'drain' | 'cancel'; timeoutMs?: number; waitFor?: PromiseLike<void> }): Promise<{
    closed: boolean; outstanding: number; hostDrains?: number; failedHostDrains?: number;
  }>;
}
export function createWorkflowAuthorHost(options: AuthorHostOptions): Promise<WorkflowAuthorHost>;
