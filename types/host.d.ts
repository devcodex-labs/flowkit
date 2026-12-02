import type { AgentTaskV2, PreparedAgentTask, AgentExecutionResult, HostPreparationContext, TaskJsonObject, FlowkitOptions, Runtime, RunResult } from './index.js';
import type { InteractiveFrameV1, InteractiveOperationController, InteractiveOptionsV1, InteractiveRuntimeV1, TrustedHostContextV1 } from './interactive.js';
import type { AuthorCandidate, AuthorProfessionalCollection, AuthorProfessionalSkill, HostExecutionContract } from './author-host.js';
export { createWorkflowAuthorHost } from './author-host.js';
export type { AuthorHostOptions, WorkflowAuthorHost, AuthorRequestContext, AuthorDraftView, AuthorTurnInput, AuthorCandidate, AuthorBudgetPolicy, AuthorReviewRejection, AuthorProfessionalNeed } from './author-host.js';
/** Build the exact Professional candidate to review before a trusted Host publishes it. */
export function prepareProfessionalSkill(collection: AuthorProfessionalCollection, input: { id: string; name: string;
  version: string; description: string; body: string; resources?: Record<string, string> }): AuthorProfessionalSkill;
export function planCollectionRootRefresh(snapshot: {
  collection: AuthorProfessionalCollection & { description: string; rootSkill: string }; skills: readonly unknown[];
}): { operation: 'refresh-root'; sourceId: string; expectedSnapshotHash: string;
  destination: AuthorProfessionalCollection & { description: string; rootSkill: string } };

export interface ApprovedWorkflowTarget { collectionId: string; skillId: string; candidateHash: string; skillDirectory: string; executionRef: string }
export interface ApprovedWorkflowScope {
  collectionId: string; skillId: string; candidateHash: string; executionRef: string; workflowFile: string; artifactHash: string;
  readonly safetyPolicies: readonly { readonly nodeId: string; readonly policyRef: string }[];
}
export interface ApprovedWorkflowStore {
  readVersion(collectionId: string, skillId: string, hash: string): Pick<AuthorCandidate, 'hash' | 'files'> &
    { manifest: Pick<AuthorCandidate['manifest'], 'collectionId' | 'skillId' | 'version'> } | null;
  readProfessionalVersion?(collectionId: string, skillId: string, version: string): AuthorProfessionalSkill | null;
}
export interface ApprovedWorkflowHostAuthority {
  hostProfile: { id: string; digest: string };
  hostExecutionContracts?: readonly HostExecutionContract[];
  authorizeExecution(scope: ApprovedWorkflowScope): boolean | Promise<boolean>;
  resolveApplicableSafetyPolicies(scope: ApprovedWorkflowScope):
    ApprovedWorkflowScope['safetyPolicies'] | Promise<ApprovedWorkflowScope['safetyPolicies']>;
  resolveRunProfessionalSkill?(pin: { nodeId: string; id: string; version: string; digest: string; source: string },
    scope: ApprovedWorkflowScope & { signal?: AbortSignal }): { authorized: boolean; source: string; candidate: AuthorProfessionalSkill } | null |
    Promise<{ authorized: boolean; source: string; candidate: AuthorProfessionalSkill } | null>;
}
export function runApprovedCollectionWorkflow(store: ApprovedWorkflowStore, target: ApprovedWorkflowTarget,
  host: ApprovedWorkflowHostAuthority & { runtime: Runtime }, state?: Record<string, unknown>, options?: FlowkitOptions): Promise<RunResult>;
export function runApprovedCollectionWorkflow(store: ApprovedWorkflowStore, target: ApprovedWorkflowTarget,
  host: ApprovedWorkflowHostAuthority & { runtime: InteractiveRuntimeV1; interactive: InteractiveOptionsV1 & { startKey: string } },
  state?: Record<string, unknown>, options?: FlowkitOptions): Promise<InteractiveFrameV1>;
/** Recreate the approved runtime and policy before resuming or completing an Interactive Run. */
export function bindApprovedInteractiveWorkflow(store: ApprovedWorkflowStore, target: ApprovedWorkflowTarget,
  host: ApprovedWorkflowHostAuthority & { runtime: InteractiveRuntimeV1; interactive: InteractiveOptionsV1 }):
  Promise<{ runtime: InteractiveRuntimeV1; options: InteractiveOptionsV1 }>;
/** A Node crypto KeyObject. The functions verify its asymmetric algorithm and role. */
export interface OfflineDependencyKey { readonly type: string; readonly asymmetricKeyType?: string }
export interface OfflineDocumentPin {
  capabilityId: string; documentId: string; revision: string; contentHash: string;
  source: { type: 'file'; path: string } | { type: 'url'; url: string };
}
type OfflineSkillResolver = NonNullable<ApprovedWorkflowHostAuthority['resolveRunProfessionalSkill']>;
type OfflineSkillPin = Parameters<OfflineSkillResolver>[0];
type OfflineTarget = Pick<ApprovedWorkflowTarget, 'collectionId' | 'skillId' | 'candidateHash'>;
export interface OfflineDependencyGrant {
  action: 'export' | 'import' | 'read-skill' | 'read-document'; issuer: string; recipient: string; candidateHash: string;
  collectionId?: string; skillId?: string; pin?: OfflineSkillPin | OfflineDocumentPin;
  execution?: OfflineTarget & { executionRef: string };
}
type OfflineDependencyAuthorizer = (scope: OfflineDependencyGrant) => boolean | Promise<boolean>;
export function sealOfflineWorkflowDependencies(options: {
  store: ApprovedWorkflowStore; target: OfflineTarget;
  signerPrivateKey: OfflineDependencyKey; recipientPublicKey: OfflineDependencyKey; authorize: OfflineDependencyAuthorizer;
  resolveProfessionalSkill?(pin: OfflineSkillPin, scope: OfflineTarget & { issuer: string; recipient: string }): ReturnType<OfflineSkillResolver>;
  readDocument?(pin: OfflineDocumentPin, scope: OfflineTarget & { issuer: string; recipient: string }):
    { authorized: boolean; bytes: Uint8Array } | null | Promise<{ authorized: boolean; bytes: Uint8Array } | null>;
}): Promise<string>;
export function openOfflineWorkflowDependencies(encoded: string, options: {
  recipientPrivateKey: OfflineDependencyKey; isTrustedSigner(issuer: string): boolean | Promise<boolean>;
  authorize: OfflineDependencyAuthorizer;
}): Promise<{
  issuer: string; workflow: AuthorCandidate;
  resolverFor(approved: AuthorCandidate): OfflineSkillResolver;
  readDocument(pin: OfflineDocumentPin): Promise<{ bytes: Uint8Array; evidence: OfflineDocumentPin } | null>;
}>;
export interface CompilationCacheLimits {maxEntries:number;maxBytes:number;ttlMs:number;maxModuleIdentities:number;maxModuleBytes:number}
export interface CompilationCacheStatus extends CompilationCacheLimits {
  entries:number;bytes:number;residentModuleIdentities:number;residentModuleBytes:number;hits:number;misses:number;evictions:number;
}
export function configureCompilationCache(options:Partial<CompilationCacheLimits>):CompilationCacheStatus;
export function clearCompilationCache():CompilationCacheStatus;
export function compilationCacheStatus():CompilationCacheStatus;
export function releaseToolReceipts(ledger:NonNullable<ApiHostOptions['ledger']>,identity:{scope:string;runId:string}):{removed:number;remaining:number};

export interface ApiHostTool {
  name: string;
  description: string;
  parameters: object;
  sideEffect: 'read' | 'write';
  validate(args: unknown): string[];
  execute(args: unknown, context: { signal: AbortSignal; operationId: string; task: AgentTaskV2 }): Promise<unknown>;
  operationKey?(args: unknown, task: AgentTaskV2): string | Promise<string>;
  compensationPlan?(args:unknown,task:AgentTaskV2):
    {capabilityId:string;inputHash:string}|Promise<{capabilityId:string;inputHash:string}>;
}
export interface ApiHostOptions {
  scope: string;
  model: string;
  request(body: TaskJsonObject, context: { signal: AbortSignal; idempotencyKey: string;
    onProviderDispatch?(transport?: 'http' | 'codex-cli' | 'host-port', reservationId?: string): void;
    onProviderResponse?(result: unknown, response?: Response): void }): Promise<Response>;
  /** Codex CLI reports a process dispatch and cannot enforce maxOutputTokens on the wire. Defaults to HTTP. */
  transport?: 'http' | 'codex-cli';
  /** A trusted request binding reports its actual dispatch through onProviderDispatch. */
  reportsProviderDispatch?: boolean;
  /** Measure the byte length of the exact HTTP body or Codex stdin produced by the trusted request binding. */
  measureRequest?(body: TaskJsonObject): number;
  tools?: ApiHostTool[];
  authorizeTool?(context: { scope: string; task: AgentTaskV2; name: string; args: unknown; signal: AbortSignal }): boolean | Promise<boolean>;
  supportsTools?: boolean;
  requiresTools?(task: PreparedAgentTask): boolean;
  ledger?: Map<string, { fingerprint: string; status: string; output?: string }>;
  retryDelaysMs?: number[];
  /** Optional finite Host strategies. Token fields have no defaults. maxTotalTokens applies per TaskV2. */
  limits?: Partial<Record<'maxRequests' | 'maxToolCalls' | 'maxInputBytes' | 'maxOutputBytes' | 'maxToolResultBytes' |
    'maxArgumentBytes' | 'maxOutputTokens' | 'maxTotalTokens' | 'maxLedgerEntries' | 'timeoutMs', number>>;
}
export function createApiAgentAdapter(options: ApiHostOptions): {
  runAgentTask(task: PreparedAgentTask, context?: HostPreparationContext & {
    interactiveOperations?: {controller:InteractiveOperationController;auth:TrustedHostContextV1};
  }): Promise<AgentExecutionResult>;
};
export interface IndependentAgentBinding {
  artifactHash: string;
  runId: string;
  nodeId: string;
  subjectId: string;
  sessionId: string;
  workspaceRef: string;
  permissionRef: string;
  runAgentTask(task: PreparedAgentTask, context: HostPreparationContext): Promise<AgentExecutionResult>;
  cancel?(): unknown;
}
export interface IndependentAgentOptions {
  scope: string;
  select(request: { scope: string; artifactHash: string; runId: string; nodeId: string; prepared: PreparedAgentTask; signal: AbortSignal }):
    Promise<IndependentAgentBinding>;
  authorize(binding: Omit<IndependentAgentBinding, 'runAgentTask' | 'cancel'> & { scope: string; signal: AbortSignal }): boolean | Promise<boolean>;
  independentFrom?(prepared: PreparedAgentTask): Pick<IndependentAgentBinding, 'subjectId' | 'sessionId' | 'workspaceRef'> | null;
  /** Optional timeoutMs tightens any declared task or parent deadline. Expiry fences dispatch and result acceptance. */
  limits?: { maxConcurrent?: number; maxSessions?: number; timeoutMs?: number };
}
export function createIndependentAgentAdapter(options: IndependentAgentOptions): {
  runAgentTask(task: PreparedAgentTask, context?: HostPreparationContext): Promise<AgentExecutionResult>;
  releaseRun(artifactHash: string, runId: string): void;
  status(): { activeExecutions: number; sessionBindings: number };
};
