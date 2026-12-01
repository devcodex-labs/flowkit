import type { AuthorDraftView, AuthorProfessionalPublicationInput, AuthorProfessionalRetirementInput, AuthorProfessionalSkill, AuthorRequestContext, AuthorTurnInput, WorkflowAuthorHost } from './author-host.js';
/** A Host-owned approved artifact store. */
interface CollectionEntry { id: string; name: string; rootSkill: string }
interface Store {
  readCollectionMetadata?(collectionId:string,options?:{limit:number}):{collection:CollectionEntry;skills:Array<Omit<Candidate,'files'>>}|null;
  readCollection(collectionId: string): { collection: CollectionEntry; skills: Candidate[] } | null;
  /** Read a superseded approved root by its exact body hash and name. Listing still uses the current root. */
  readCollectionRootVersion?(collectionId: string, rootHash: string, name: string): CollectionEntry | null;
  readVersion(collectionId: string, skillId: string, hash: string): Candidate | null;
  readProfessionalVersion?(collectionId: string, skillId: string, version: string): AuthorProfessionalSkill | null;
  applyCollectionPlan(plan: { destination: { id: string } }, approvalRef: string): unknown;
}
interface Candidate {
  hash: string;
  files: Record<string, string>;
  manifest: { collectionId: string; skillId: string; name: string; version: string; kind?: string };
}
export interface FlowkitAuthoringMaterial { id: string; title: string; content: string }
export type FlowkitMaterialSource = (FlowkitAuthoringMaterial & { kind: 'text' }) |
  { kind: 'material'; id: string; sha256: string } | { kind: 'design'; ref: string; sha256: string; groupId?: string };
export type FlowkitStoppedDesignAttempt = {
  status: 'cancelled' | 'interrupted' | 'timed-out' | 'failed';
  requestId: string;
  attemptId: string;
  error: { code: string; message: string };
} & ({ draining: true; resumeToken?: never } | { draining?: never; resumeToken: string });
export type FlowkitDesignResult = FlowkitStoppedDesignAttempt |
  { status: 'running'; requestId: string; attemptId: string } |
  { status: 'ready'; designRef: string; designHash: string; files: Array<{ name: string; sha256: string; url: string }> };
/** Per-connection Host bindings. Runtime values remain owned by the Host. */
export interface FlowkitMcpOptions {
  namespace: string;
  collectionIds: string[];
  /** Trusted Host selection. Omission permits an implicit choice only for a sole authorized collection. */
  defaultCollectionId?: string;
  store?: Store;
  authorHost?: WorkflowAuthorHost;
  requestContext?: AuthorRequestContext;
  authorize(scope: { namespace: string; collectionId: string; operation: string; signal?: AbortSignal }, context?: AuthorRequestContext): boolean | Promise<boolean>;
  resolveAuthoringInput?(scope: { namespace: string; collectionId: string; inputRef: string; requestContext: AuthorRequestContext; signal: AbortSignal }): Promise<AuthorTurnInput>;
  resolveCollectionPlan?(scope: { namespace: string; collectionId: string; planRef: string; requestContext: AuthorRequestContext; signal: AbortSignal }):
    Promise<{ destination: { id: string } }>;
  applyCollectionPlan?(plan: { destination: { id: string } }, approvalRef: string, context?: AuthorRequestContext, signal?: AbortSignal): Promise<unknown>;
  /** Resolve an opaque Host-issued reference to an exact reviewed Professional publication. */
  resolveProfessionalPublication?(scope: { operation: 'publish' | 'retire'; namespace: string; collectionId: string; publicationRef: string;
    requestContext: AuthorRequestContext; signal: AbortSignal }): AuthorProfessionalPublicationInput | AuthorProfessionalRetirementInput | null |
    Promise<AuthorProfessionalPublicationInput | AuthorProfessionalRetirementInput | null>;
  runWorkflow?(scope: { namespace: string; collectionId: string; skillId: string; candidateHash: string; executionRef: string; requestContext: AuthorRequestContext; signal: AbortSignal }): Promise<unknown>;
  /** Authorize the current subject and continue the persisted Run on its original approved Program and Host policy. */
  resumeWorkflow?(scope: { namespace: string; collectionId: string; skillId: string; candidateHash: string; runId: string;
    executionRef: string; requestContext: AuthorRequestContext; signal: AbortSignal }): Promise<{ runId: string }>;
  queueAuthoringTurn?(input: AuthorTurnInput, context: AuthorRequestContext, admissionSignal?: AbortSignal): Promise<AuthorDraftView>;
  workflowUi?: {
    present(draft: AuthorDraftView, context?: AuthorRequestContext): unknown;
    recover?(input: { draftId: string; expectedStateVersion: number }, context: AuthorRequestContext, signal?: AbortSignal): Promise<AuthorDraftView>;
    review(result: Awaited<ReturnType<WorkflowAuthorHost['reviewCandidate']>>): unknown;
    matchCapability?(input: { collectionId: string; goal: string }, context: AuthorRequestContext, signal: AbortSignal): Promise<unknown>;
    authoringMaterials?(scope: { input: AuthorTurnInput; sources?: FlowkitMaterialSource[]; draft: AuthorDraftView },
      context: AuthorRequestContext, signal: AbortSignal): Promise<AuthorTurnInput>;
    design?(input: { collectionId: string; requestId: string; title: string; resumeToken?: string } &
      ({ materials: FlowkitAuthoringMaterial[]; sources?: never } |
        { sources: Exclude<FlowkitMaterialSource, { kind: 'design' }>[]; materials?: never }),
      context?: AuthorRequestContext, signal?: AbortSignal): Promise<FlowkitDesignResult>;
    cancelDesign?(input: { collectionId: string; requestId: string; attemptId: string },
      context: AuthorRequestContext, signal?: AbortSignal): Promise<FlowkitStoppedDesignAttempt & { status: 'cancelled' }>;
    relayout?(input: { collectionId: string; draftId: string; candidateHash: string; expectedLayoutRevision: string; requestId: string },
      context?: AuthorRequestContext, signal?: AbortSignal): Promise<unknown>;
    export(input: { collectionId: string; draftId: string; candidateHash: string } &
      ({ layoutRevision?: string; exportReceipt?: never } | { layoutRevision?: never; exportReceipt: string }),
      context?: AuthorRequestContext, signal?: AbortSignal): Promise<unknown>;
    add(input: { collectionId: string; requestId: string; sourceRef: string; candidateHash?: string },
      context?: AuthorRequestContext, signal?: AbortSignal): Promise<unknown>;
  };
  /** Unknown fields, null and nonpositive limits are rejected. */
  limits?: {
    pageSize?: number; maxResourceBytes?: number; maxMetadataEntries?: number;
    /** Optional Host budget for UTF-8 tool result text. Omitted or undefined leaves transport limits in effect. */
    maxResponseBytes?: number | undefined;
  };
}
export interface FlowkitMcpServer {
  connect(transport: object): Promise<void>;
  close(): Promise<void>;
}
export function createFlowkitMcpServer(options: FlowkitMcpOptions): FlowkitMcpServer;
export function connectFlowkitStdio(options: FlowkitMcpOptions): Promise<FlowkitMcpServer>;
/** The resolver authenticates each Node HTTP request and returns an isolated Host binding. */
export function createFlowkitHttpHandler(resolveHost: (request: unknown) => FlowkitMcpOptions | null | Promise<FlowkitMcpOptions | null>):
  (request: unknown, response: unknown) => Promise<void>;
