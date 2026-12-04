import { McpServer } from '@modelcontextprotocol/server';
import { SkillsExtension, skillEntry } from '@modelcontextprotocol/server/ext/skills';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import * as z from 'zod/v4';
import { workflowExecutionModes } from './interactive/protocol.mjs';
import { hasLongAuthorMaterials } from './author/document-work.mjs';
import { artifactDigest } from './shared/artifact-identity.mjs';
import { authorDtoLimit } from './shared/contracts.mjs';

const id = z.string().min(1).max(256);
const hash = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const response = text => ({ content: [{ type: 'text', text }] });
const responseLimitCode = 'FKA_RESPONSE_LIMIT';
const minimumErrorText = JSON.stringify({ error: { code: responseLimitCode } });

/** Bind one MCP connection to one authenticated Host scope and the existing Author services. */
export function createFlowkitMcpServer({ namespace, collectionIds, defaultCollectionId, store, authorHost, requestContext, authorize,
  resolveAuthoringInput, resolveCollectionPlan, applyCollectionPlan, resolveProfessionalPublication, runWorkflow, resumeWorkflow,
  workflowUi, queueAuthoringTurn, limits = {} },
  transportSignal = undefined, trackOperation = operation => operation) {
  if (typeof namespace !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(namespace) ||
    !Array.isArray(collectionIds) || collectionIds.some(value => typeof value !== 'string' || !value) ||
    typeof authorize !== 'function') throw new TypeError('MCP requires a Host-bound namespace, collections and authorization');
  const defaults = { pageSize: 50, maxResourceBytes: 262144, maxMetadataEntries: 10000 };
  if (!limits || typeof limits !== 'object' || Array.isArray(limits) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(limits)) ||
      Reflect.ownKeys(limits).some(key => key !== 'maxResponseBytes' && !Object.hasOwn(defaults, key))) {
    throw new TypeError('Unknown or invalid MCP limit field');
  }
  const { pageSize = defaults.pageSize, maxResourceBytes: maxBytes = defaults.maxResourceBytes,
    maxResponseBytes, maxMetadataEntries = defaults.maxMetadataEntries } = limits;
  const configuredLimits = [pageSize, maxBytes, maxMetadataEntries];
  if (maxResponseBytes !== undefined) configuredLimits.push(maxResponseBytes);
  if (!configuredLimits.every(value => Number.isSafeInteger(value) && value > 0)) {
    throw new TypeError('MCP limits must be positive integers');
  }
  const exceedsResponseBudget = text => maxResponseBytes !== undefined && Buffer.byteLength(text) > maxResponseBytes;
  if (exceedsResponseBudget(minimumErrorText)) throw new TypeError('MCP response budget must fit an error code');
  const allowed = new Set(collectionIds);
  if (defaultCollectionId !== undefined && (typeof defaultCollectionId !== 'string' || !defaultCollectionId.trim())) {
    throw new TypeError('The Host default collection must be a logical collection ID');
  }
  // A revoked configured default must not silently redirect an operation to
  // a different project. When no default is configured, a sole grant is unambiguous.
  const implicitCollection = defaultCollectionId === undefined
    ? (allowed.size === 1 ? allowed.values().next().value : undefined)
    : (allowed.has(defaultCollectionId) ? defaultCollectionId : undefined);
  const server = new McpServer({ name: 'flowkit', version: '1.0.0' }, workflowUi ? {
    instructions: 'Use flowkit_start_workflow to create a draft, then flowkit_prepare_workflow with a turn to clarify or compile. ' +
      'When preparation returns a running draft, use flowkit_get_workflow_draft with its ID to get the result. ' +
      (authorHost?.cancelTurn ? 'For an explicit request to stop an active Author turn, use flowkit_cancel_workflow_turn with its current state version. ' : '') +
      (workflowUi.recover ? 'For a draft with recovery information, use flowkit_recover_workflow before sending another turn. ' : '') +
      'Open the candidate preview for visual review and user confirmation. Use flowkit_export_workflow for the three files and ' +
      'flowkit_add_workflow only for an explicit request to add the exact candidate or import a selected source. ' +
      'If it returns saved_pending_discovery, the approved version is already saved; retry the exact original request to recover discovery.'
  } : undefined);
  const baseUri = `skill://${namespace}/`;

  async function access(operation, collectionId, ctx) {
    ctx?.signal?.throwIfAborted();
    if (!allowed.has(collectionId) || await authorize({ namespace, collectionId, operation, signal: ctx?.signal }, requestContext) !== true) {
      throw new Error('FlowKit access denied for this collection');
    }
    ctx?.signal?.throwIfAborted();
  }

  function catalog(collectionId, limit = Math.min(Number.MAX_SAFE_INTEGER,maxMetadataEntries+1), allowUnregistered = false) {
    if (!store) throw new Error('Host approved Skill store is unavailable');
    const snapshot = typeof store.readCollectionMetadata === 'function' ? store.readCollectionMetadata(collectionId,
      {limit}) : store.readCollection(collectionId);
    if (snapshot === null && allowUnregistered) return null;
    if (!snapshot) throw new Error('Collection is unavailable');
    return snapshot;
  }

  const author = () => {
    if (!authorHost || !requestContext || requestContext.namespace !== namespace) throw new Error('Authenticated AuthorHost request binding is unavailable');
    return authorHost;
  };
  const draftView = draft => workflowUi ? workflowUi.present(draft, requestContext) : Object.fromEntries(['id', 'status', 'collectionId', 'stateVersion', 'contentRevision', 'contentHash',
    'goal', 'target', 'choices', 'questions', 'plan', 'candidate', 'previousHash', 'diff', 'diagnostics', 'reviewReceipt', 'approvalReceipt',
    'reviewRejection', 'documentProgress', 'reconciliationRequired']
    .filter(key => Object.hasOwn(draft, key)).map(key => [key, draft[key]]));
  async function exactDraft(collectionId, draftId, signal) {
    const draft = await author().readDraft({ draftId }, requestContext, signal);
    if (draft.collectionId !== collectionId) throw new Error('Draft belongs to a different collection');
    return draft;
  }

  function toolError(error, recovery) {
    const code = typeof error?.code === 'string' ? error.code : 'FKA_HOST_OPERATION_FAILED';
    const details = { code };
    const dtoLimit = authorDtoLimit(error?.dtoLimit);
    if (dtoLimit) details.dtoLimit = dtoLimit;
    if (typeof error?.retryable === 'boolean') details.retryable = error.retryable;
    if (['none', 'known', 'unknown'].includes(error?.sideEffectStatus)) details.sideEffectStatus = error.sideEffectStatus;
    if (recovery) details.recovery = recovery;
    let text;
    try {
      text = JSON.stringify({ error: { ...details, message: error?.message ?? String(error),
        ...(error?.questions ? { questions: error.questions } : {}),
        ...(error?.options ? { options: error.options, recommended: error.recommended } : {}) } });
    } catch { /* The bounded fallback also covers non-JSON details from the Host. */ }
    if (text === undefined || exceedsResponseBudget(text)) {
      text = JSON.stringify({ error: details });
      if (exceedsResponseBudget(text)) text = JSON.stringify({ error: { code } });
      if (exceedsResponseBudget(text)) text = minimumErrorText;
    }
    return { ...response(text), isError: true };
  }

  const draftResponses = new Set(['flowkit_start_workflow', 'flowkit_prepare_workflow', 'flowkit_get_workflow_draft', 'flowkit_recover_workflow', 'flowkit_cancel_workflow_turn']);
  function responseError(name, input, result, error) {
    let recovery, sideEffectStatus;
    if (name === 'flowkit_publish_candidate' && result?.publicationId === input.publicationId && result.status === 'saved') {
      recovery = { draftId: input.draftId, publicationId: input.publicationId };
      sideEffectStatus = 'known';
    } else if (name === 'flowkit_publish_professional_skill' && result?.status === 'saved' ||
      name === 'flowkit_retire_professional_skill' && result?.status === 'retired') {
      recovery = { publicationRef: input.publicationRef };
      sideEffectStatus = 'known';
    } else if (name === 'flowkit_run_workflow') {
      recovery = { executionRef: input.executionRef };
      sideEffectStatus = 'unknown';
    } else if (name === 'flowkit_resume_workflow_run') {
      recovery = { runId: input.runId, executionRef: input.executionRef };
      sideEffectStatus = 'unknown';
    } else if (name === 'flowkit_apply_collection_plan') {
      recovery = { planRef: input.planRef };
      sideEffectStatus = 'unknown';
    } else if (draftResponses.has(name) && typeof result?.id === 'string') {
      recovery = { draftId: result.id };
    }
    return toolError(Object.assign(new Error(error?.message ?? String(error), {cause:error}), {
      code: error?.code, retryable: false, sideEffectStatus
    }), recovery);
  }

  const accessDenied = new Error('FlowKit access denied for this collection');
  function tool(name, description, schema, invoke, readOnlyHint = false, readAfterAuthorization) {
    const implicit = name === 'flowkit_apply_collection_plan' ? undefined : implicitCollection;
    const inputSchema = z.object(implicit !== undefined ? { ...schema, collectionId: id.optional() } : schema).strict();
    server.registerTool(name, { description, inputSchema, annotations: { readOnlyHint } },
      trackOperation(async (args, request) => {
        const requestSignal = request.mcpReq.signal;
        const ctx = { ...request, signal: transportSignal ? AbortSignal.any([requestSignal, transportSignal]) : requestSignal };
        const input = { ...args, collectionId: args.collectionId ?? implicit };
        const allowed = () => access(name, input.collectionId, ctx).then(() => true, () => false);
        if (!await allowed()) return toolError(accessDenied);
        let outcome;
        try {
          outcome = { result: await invoke(input, ctx) };
        } catch (error) {
          outcome = { error };
        }
        // A failed invocation can also have executed before access was revoked.
        if (!await allowed()) return toolError(accessDenied);
        if (Object.hasOwn(outcome, 'error')) return toolError(outcome.error);
        let { result } = outcome;
        if (readAfterAuthorization) {
          try { result = await readAfterAuthorization(result,input,ctx); }
          catch (error) { return toolError(error); }
        }
        try {
          const text = JSON.stringify(result);
          if (text === undefined) throw new TypeError('Tool response is not JSON serializable');
          if (exceedsResponseBudget(text)) {
            const error = Object.assign(new Error('Tool response exceeds the Host response byte budget'), {code:responseLimitCode});
            return responseError(name,input,result,error);
          }
          return response(text);
        } catch (error) {
          return responseError(name,input,result,error);
        }
      }));
  }

  if (workflowUi?.matchCapability) tool('flowkit_match_capability', 'Find an authorized FlowKit capability for a goal. Discovery does not execute a workflow.',
    { collectionId: id, goal: z.string().trim().min(1).max(65536) },
    ({ collectionId, goal }, ctx) => workflowUi.matchCapability({ collectionId, goal }, requestContext, ctx.signal), true);
  tool('flowkit_start_workflow', 'Start a workflow draft using known collection choices.', {
    collectionId: id, requestId: id, operation: z.enum(['create', 'update', 'import']), goal: z.string().min(1).max(maxBytes),
    targetRef: z.union([z.object({ collectionId: id, skillId: id, baseArtifactHash: hash, baseVersion: id }).strict(),
      z.object({ sourceRef: id, mode: z.enum(['new-collection', 'migration']) }).strict()]).optional(),
    executionMode: z.enum(workflowExecutionModes).optional(),
    ...(workflowUi ? {} : { includeSource: z.boolean().optional() })
  }, async ({ collectionId, goal, requestId, operation, targetRef, executionMode, includeSource }, ctx) => {
    // Require the registered collection, but do not include its mutable
    // display name in the caller's durable request material.
    catalog(collectionId, 1);
    return draftView(await author().start({ collectionId,
      goal, requestId, operation, ...(operation === 'import' ? { importSource: targetRef } : { targetRef }), choices: {
        ...(executionMode ? { executionMode } : {}), ...(workflowUi ? { includeSource: false } :
          includeSource === undefined ? {} : { includeSource }) } }, requestContext, ctx.signal));
  });
  const answerIdentity = { ref: id, revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) };
  const reply = z.object({ scopeRef: id, responses: z.array(z.discriminatedUnion('kind', [
    z.object({ ...answerIdentity, kind: z.literal('input') }).strict(),
    z.object({ ...answerIdentity, kind: z.literal('choice'), optionId: id }).strict(),
    z.object({ ...answerIdentity, kind: z.literal('value'), value: z.json() }).strict(),
    z.object({ ...answerIdentity, kind: z.literal('decline') }).strict()
  ])).min(1) }).strict();
  const turn = z.object({
    draftId: id, turnId: id, expectedStateVersion: z.number().int().positive(), input: z.string().min(1).max(maxBytes).regex(/\S/u).optional(),
    kind: z.enum(['authoring', 'review-only', 'retry']).optional(), retryRef: id.optional(),
    candidateHash: hash.optional(), confirmedPlanHash: hash.optional(),
    clarification: reply.optional(),
    useCapabilityGraph: z.boolean().optional().describe('Request authorized capability discovery before planning when the task needs it.'),
    choices: z.object({ executionMode: z.enum(workflowExecutionModes).optional() }).strict().optional(),
    target: z.object({ name: id.optional(), version: id.optional() }).strict().optional()
  }).strict().refine(value => (value.kind === 'retry') === Boolean(value.retryRef), 'A retry requires its exact retryRef')
    .refine(value => value.input !== undefined || value.clarification?.responses.every(response => response.kind !== 'input'),
      'Provide real input or a structured clarification reply');
  const material = z.object({ id, title: z.string().trim().min(1).max(160), content: z.string().min(1).max(12000) });
  const materialSources = z.array(z.discriminatedUnion('kind', [
    material.extend({ kind: z.literal('text') }).strict(),
    z.object({ kind: z.literal('material'), id, sha256: hash }).strict(),
    z.object({ kind: z.literal('design'), ref: id, sha256: hash, groupId: id.optional() }).strict()
  ])).min(1).max(6);
  const sourceOptions = workflowUi?.authoringMaterials ? { sources: materialSources.optional() } : {};
  tool('flowkit_prepare_workflow', 'Prepare a reviewable Workflow Skill candidate or settle an exact clarification reply. Use the real text reply for nested fields. Field suggestions do not provide structured choice IDs. A structured reply without input settles locally and does not prepare a candidate. An accepted turn can be read by draft ID after disconnect.',
    { collectionId: id, ...(workflowUi ? { inputRef: id.optional(), turn: turn.optional() } : { inputRef: id }), ...sourceOptions },
    async ({ collectionId, inputRef, turn, sources }, { signal }) => {
      signal.throwIfAborted();
      if (Boolean(inputRef) === Boolean(turn)) throw new Error('Provide exactly one inputRef or turn');
      if (inputRef && typeof resolveAuthoringInput !== 'function') throw new Error('Host AuthoringInput resolver is unavailable');
      let input = turn ?? await resolveAuthoringInput({ namespace, collectionId, inputRef, requestContext, signal });
      const draft = await exactDraft(collectionId, input.draftId, signal);
      if (workflowUi?.authoringMaterials) input = await workflowUi.authoringMaterials({ input, sources, draft }, requestContext, signal);
      signal.throwIfAborted();
      // Once admitted, the shared turn outlives the client wait.
      if (workflowUi && queueAuthoringTurn && hasLongAuthorMaterials(input.contextSnapshot)) {
        return draftView(await queueAuthoringTurn(input, requestContext, signal));
      }
      return draftView(await author().advanceTurn(input, requestContext, undefined, { admissionSignal: signal }));
    });
  tool('flowkit_review_candidate', 'Read candidate review evidence, or the exact saved receipt when publicationId is supplied.',
    { collectionId: id, draftId: id, candidateHash: hash, previousHash: hash.nullable(), publicationId: id.optional() }, async ({ collectionId, ...input }, ctx) => {
      await exactDraft(collectionId, input.draftId, ctx.signal);
      if (input.publicationId !== undefined) return null;
      const review = await author().reviewCandidate(input, requestContext, ctx.signal);
      return workflowUi ? workflowUi.review(review) : review;
    }, true, (review,input,ctx) => input.publicationId === undefined
      ? review : author().readPublication(input,requestContext,ctx.signal));
  tool('flowkit_publish_candidate', 'Publish an exact candidate after Host review and approval verification.',
    { collectionId: id, draftId: id, expectedStateVersion: z.number().int().positive(), publicationId: id,
      candidateHash: hash, previousHash: hash.nullable(), reviewRef: id, approvalRef: id },
    async ({ collectionId, ...input }, ctx) => {
      await exactDraft(collectionId, input.draftId, ctx.signal);
      const published = await author().publish(input, requestContext, ctx.signal);
      return Object.fromEntries(['publicationId', 'candidateHash', 'previousHash', 'status', 'discovery', 'currentActive', 'isCurrent', 'stateVersion', 'generation']
        .filter(key => Object.hasOwn(published, key)).map(key => [key, published[key]]));
    });
  tool('flowkit_discard_candidate', 'Discard a session candidate without changing approved Skill versions.',
    { collectionId: id, draftId: id, expectedStateVersion: z.number().int().positive(), candidateHash: hash.nullable() }, async ({ collectionId, ...input }, ctx) => {
      await exactDraft(collectionId, input.draftId, ctx.signal);
      return draftView(await author().discard(input, requestContext, ctx.signal));
    });
  if (typeof resolveProfessionalPublication === 'function' && typeof authorHost?.publishProfessionalSkill === 'function') {
    tool('flowkit_publish_professional_skill', 'Publish an exact Professional Skill version from a reviewed and approved Host reference. Retry the same reference to recover its receipt.',
      { collectionId: id, publicationRef: id }, async ({ collectionId, publicationRef }, ctx) => {
        const host = author();
        const publication = await resolveProfessionalPublication({ operation: 'publish', namespace, collectionId, publicationRef, requestContext, signal: ctx.signal });
        if (publication?.candidate?.manifest?.collectionId !== collectionId) throw new Error('Professional Skill publication is unavailable for this collection');
        return host.publishProfessionalSkill(publication, requestContext, ctx.signal);
      });
  }
  if (typeof resolveProfessionalPublication === 'function' && typeof authorHost?.retireProfessionalSkill === 'function') {
    tool('flowkit_retire_professional_skill', 'Remove an approved Professional Skill from current discovery using an exact reviewed Host reference. Retry the same reference to recover its receipt.',
      { collectionId: id, publicationRef: id }, async ({ collectionId, publicationRef }, ctx) => {
        const host = author();
        const publication = await resolveProfessionalPublication({ operation: 'retire', namespace, collectionId, publicationRef, requestContext, signal: ctx.signal });
        if (publication?.collectionId !== collectionId) throw new Error('Professional Skill retirement is unavailable for this collection');
        return host.retireProfessionalSkill(publication, requestContext, ctx.signal);
      });
  }
  if (!workflowUi || typeof resolveCollectionPlan === 'function' && typeof applyCollectionPlan === 'function') {
    tool('flowkit_apply_collection_plan', 'Apply a Host-selected reviewed collection change, including an approved entry guide refresh.',
      { collectionId: id, planRef: id, approvalRef: id }, async ({ collectionId, planRef, approvalRef }, ctx) => {
        if (typeof resolveCollectionPlan !== 'function') throw new Error('Host collection binding is unavailable');
        const plan = await resolveCollectionPlan({ namespace, collectionId, planRef, requestContext, signal: ctx.signal });
        if (plan.destination.id !== collectionId) throw new Error('Host collection plan belongs to a different collection');
        if (typeof applyCollectionPlan !== 'function') throw new Error('Host collection approval binding is unavailable');
        return applyCollectionPlan(plan, approvalRef, requestContext, ctx.signal);
      });
  }
  if (!workflowUi || typeof runWorkflow === 'function') {
    tool('flowkit_run_workflow', 'Run a fixed approved Artifact using the Host execution binding. Present runUrl to the operator when returned.',
      { collectionId: id, skillId: id, candidateHash: hash, executionRef: id }, async (input, ctx) => {
        if (typeof runWorkflow !== 'function') throw new Error('Host execution binding is unavailable');
        return runWorkflow({ namespace, ...input, requestContext, signal: ctx.signal });
      });
  }
  if (typeof resumeWorkflow === 'function') {
    tool('flowkit_resume_workflow_run', 'Continue an existing approved Interactive Run through the authorized Host. Use the original Run and Host execution reference.',
      { collectionId: id, skillId: id, candidateHash: hash, runId: id, executionRef: id }, async (input, ctx) => {
        const result = await resumeWorkflow({ namespace, ...input, requestContext, signal: ctx.signal });
        if (result?.runId !== input.runId) throw Object.assign(new Error('Host did not return the requested Run identity'), {
          code: 'FKA_RUN_IDENTITY_MISMATCH', sideEffectStatus: 'unknown', retryable: false
        });
        return result;
      });
  }

  if (workflowUi) {
    if (workflowUi.design) tool('flowkit_create_design_diagram', 'Create one source-backed offline project design HTML. Poll with the same request ID and sources. A stopped attempt is reported with its status and resume token after cleanup. Pass that token explicitly to start one new attempt.',
      { collectionId: id, requestId: id, title: z.string().trim().min(1).max(120), materials: z.array(material.strict()).min(1).optional(),
        resumeToken: id.optional(),
        sources: z.array(z.discriminatedUnion('kind', [material.extend({ kind: z.literal('text') }).strict(),
          z.object({ kind: z.literal('material'), id, sha256: hash }).strict()])).min(1).optional() }, (input, ctx) => {
        if (Boolean(input.materials) === Boolean(input.sources)) throw new Error('Provide exactly one materials or sources selection');
        return workflowUi.design(input, requestContext, ctx.signal);
      });
    if (workflowUi.cancelDesign) tool('flowkit_cancel_design_attempt', 'Cancel an exact running or interrupted Design attempt. Poll the original request to observe physical cleanup.',
      { collectionId: id, requestId: id, attemptId: id }, (input, ctx) => workflowUi.cancelDesign(input, requestContext, ctx.signal));
    tool('flowkit_get_workflow_draft', 'Read the current draft, including turn progress, physical cleanup and any candidate preview.',
      { collectionId: id, draftId: id }, async ({ collectionId, draftId }, ctx) =>
        draftView(await exactDraft(collectionId, draftId, ctx.signal)), true);
    if (typeof authorHost?.cancelTurn === 'function') {
      tool('flowkit_cancel_workflow_turn', 'Request cancellation of an active Author turn. Read the same draft to observe physical cleanup or reconciliation.',
        { collectionId: id, draftId: id, turnId: id, expectedStateVersion: z.number().int().positive() },
        async ({ collectionId, ...input }, ctx) => {
          await exactDraft(collectionId, input.draftId, ctx.signal);
          return draftView(await author().cancelTurn(input, requestContext, ctx.signal));
        });
    }
    if (workflowUi.recover) {
      tool('flowkit_recover_workflow', 'Reconcile or settle a failed Author turn. If a stage retryRef is returned, use kind=retry with the same turn and original input.',
        { collectionId: id, draftId: id, expectedStateVersion: z.number().int().positive() },
        async ({ collectionId, ...input }, ctx) => {
          await exactDraft(collectionId, input.draftId, ctx.signal);
          return draftView(await workflowUi.recover(input, requestContext, ctx.signal));
        });
    }
    if (workflowUi.relayout) tool('flowkit_relayout_workflow', 'Arrange an exact candidate again. Open the returned preview and pass its layout revision when exporting.',
      { collectionId: id, draftId: id, candidateHash: hash, expectedLayoutRevision: hash, requestId: id },
      async (input, ctx) => {
        await exactDraft(input.collectionId, input.draftId, ctx.signal);
        return workflowUi.relayout(input, requestContext, ctx.signal);
      });
    tool('flowkit_export_workflow', 'Export the three public files and report signing, import conditions and Host runtime requirements. Use its receipt to renew links for the same bytes.',
      { collectionId: id, draftId: id, candidateHash: hash, exportReceipt: z.string().regex(/^[a-f0-9]{64}$/).optional(),
        ...(workflowUi.relayout ? { layoutRevision: hash.optional() } : {}) },
      async (input, ctx) => {
        await exactDraft(input.collectionId, input.draftId, ctx.signal);
        return workflowUi.export(input, requestContext, ctx.signal);
      });
    tool('flowkit_add_workflow', 'Add a verified workflow candidate to the authorized collection, or retry discovery using the exact original add request. Independent plugin installation belongs to the Host.',
      { collectionId: id, requestId: id, sourceRef: id, candidateHash: hash.optional() }, (input, ctx) => workflowUi.add(input, requestContext, ctx.signal));
  }

  // Use the SDK's existing Skills/Resources extension. Native workspace
  // registration is independent of the current MCP client's capabilities.
  function skillPath(candidate) {
    const { collectionId, skillId, name } = candidate.manifest;
    return [collectionId, skillId, candidate.hash.slice(7), name].map(encodeURIComponent).join('/');
  }
  function rootEntry(collectionId, collection) {
    if (collection.id !== collectionId || typeof collection.name !== 'string' || typeof collection.rootSkill !== 'string') {
      throw new Error('Collection entry identity or approved body is unavailable');
    }
    const files = { 'SKILL.md': collection.rootSkill };
    // A three-component path cannot collide with four-component business
    // Skill paths, even if an arbitrary logical Skill ID resembles a root ID.
    const path = [collectionId, artifactDigest(collection.rootSkill).slice(7), collection.name].map(encodeURIComponent).join('/');
    return { collectionId, name: collection.name, path, files };
  }
  function resourceContext(ctx) {
    const parent = ctx?.signal ?? ctx?.mcpReq?.signal;
    return { signal: parent && transportSignal ? AbortSignal.any([parent, transportSignal]) : parent ?? transportSignal };
  }
  async function checkScope(operation, ctx) {
    for (const collectionId of allowed) await access(operation, collectionId, ctx);
  }
  async function entriesFor(ctx) {
    await checkScope('skills/list', ctx);
    const entries = [];
    for (const collectionId of allowed) {
      // A Host may preauthorize a logical ID solely so an exact approved
      // collection plan can register it. It has no approved resource yet.
      const snapshot = catalog(collectionId, undefined,
        typeof resolveCollectionPlan === 'function' && typeof applyCollectionPlan === 'function');
      if (snapshot === null) continue;
      const { collection, skills } = snapshot;
      if (entries.length + skills.length + 1 > maxMetadataEntries) throw new Error('Scope Skill discovery within the metadata entry budget');
      entries.push(rootEntry(collectionId, collection));
      for (const item of skills) {
        if (item.manifest.collectionId !== collectionId) throw new Error('Approved Skill belongs to another collection');
        entries.push({ collectionId, name: item.manifest.name, path: skillPath(item), item });
      }
    }
    entries.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    if (new Set(entries.map(entry => entry.path)).size !== entries.length) throw new Error('Duplicate approved Skill identity');
    return entries;
  }
  function entryFiles(entry) {
    if (entry.files) return entry.files;
    const { item } = entry;
    const candidate = item.files ? item : store.readVersion(entry.collectionId, item.manifest.skillId, item.hash);
    if (!candidate || skillPath(candidate) !== entry.path) throw new Error('Listed approved Skill is unavailable');
    return candidate.files;
  }
  async function findFile(uri, rawContext) {
    if (typeof uri !== 'string' || !uri.startsWith(baseUri)) return undefined;
    const ctx = resourceContext(rawContext), parts = uri.slice(baseUri.length).split('/');
    let collectionId;
    try { collectionId = decodeURIComponent(parts[0]); } catch { return undefined; }
    await access('resources/read', collectionId, ctx);
    let entry;
    if (parts.length === 4 && parts[3] === 'SKILL.md' && /^[a-f0-9]{64}$/.test(parts[1])) {
      entry = rootEntry(collectionId, catalog(collectionId, 1).collection);
      if (uri !== baseUri + entry.path + '/SKILL.md') {
        let name;
        try { name = decodeURIComponent(parts[2]); } catch { return undefined; }
        const historical = store.readCollectionRootVersion?.(collectionId, `sha256:${parts[1]}`, name);
        if (!historical) return undefined;
        entry = rootEntry(collectionId, historical);
      }
    } else if (parts.length >= 5 && /^[a-f0-9]{64}$/.test(parts[2])) {
      let skillId;
      try { skillId = decodeURIComponent(parts[1]); } catch { return undefined; }
      const candidate = store.readVersion(collectionId, skillId, `sha256:${parts[2]}`);
      if (!candidate) return undefined;
      entry = { path: skillPath(candidate), files: candidate.files };
    } else return undefined;
    const prefix = baseUri + entry.path + '/';
    if (!uri.startsWith(prefix)) return undefined;
    const relative = uri.slice(prefix.length);
    if (!Object.hasOwn(entry.files, relative)) return undefined;
    const text = entry.files[relative];
    if (Buffer.byteLength(text) > maxBytes) throw new Error('Resource exceeds this Host read budget');
    await access('resources/read', collectionId, ctx);
    return { ...entry, text };
  }

  const source = {
    async list({ cursor }, rawContext) {
      const ctx = resourceContext(rawContext), entries = await entriesFor(ctx);
      // The existing protocol has a cursor. Bind it to the exact visible
      // inventory so an intervening publication/rename cannot silently skip
      // or repeat entries. No session catalog or new public search API.
      const revision = artifactDigest(JSON.stringify(entries.map(entry => entry.path))).slice(7);
      let offset = 0;
      // The SDK's explicit one-page caller uses the initial cursor '0'.
      // Only continuations carry a revision; '0' always restarts discovery.
      if (cursor !== undefined && cursor !== '0') {
        const parsed = /^([a-f0-9]{64}):([1-9][0-9]*)$/.exec(cursor);
        if (!parsed || parsed[1] !== revision || !Number.isSafeInteger(Number(parsed[2])) || Number(parsed[2]) >= entries.length) {
          throw new Error('Skill inventory changed or cursor is invalid; restart discovery');
        }
        offset = Number(parsed[2]);
      }
      const skills = await Promise.all(entries.slice(offset, offset + pageSize).map(entry => skillEntry(entry.path, entryFiles(entry), { baseUri })));
      const result = { skills, ...(offset + pageSize < entries.length ? { nextCursor: revision + ':' + (offset + pageSize) } : {}) };
      if (Buffer.byteLength(JSON.stringify(result)) > maxBytes) throw new Error('Skill page exceeds the metadata byte budget');
      await checkScope('skills/list', ctx);
      return result;
    },
    async get(uri, ctx) {
      const file = await findFile(uri, ctx);
      return file && uri.endsWith('/SKILL.md') ? skillEntry(file.path, file.files, { baseUri }) : undefined;
    },
    async read(uri, ctx) {
      const file = await findFile(uri, ctx);
      return file ? { text: file.text, mimeType: uri.endsWith('.md') ? 'text/markdown' : 'text/plain' } : undefined;
    },
    async listResources(rawContext) {
      const ctx = resourceContext(rawContext), entries = await entriesFor(ctx);
      const resources = entries.map(entry => ({ uri: baseUri + entry.path + '/SKILL.md', name: entry.name, mimeType: 'text/markdown' }));
      if (Buffer.byteLength(JSON.stringify(resources)) > maxBytes) throw new Error('Use scoped Skill discovery within the metadata budget');
      await checkScope('skills/list', ctx);
      return resources;
    }
  };
  if (store) new SkillsExtension({
    source: Object.fromEntries(Object.entries(source).map(([name, operation]) => [name, trackOperation(operation)])),
    baseUri, cacheHint: { ttlMs: 0, cacheScope: 'private' }
  }).attach(server);
  return server;
}

export async function connectFlowkitStdio(options) {
  const server = createFlowkitMcpServer(options);
  await server.connect(new StdioServerTransport());
  return server;
}

/** HTTP integration authenticates every request before binding its services. */
export function createFlowkitHttpHandler(resolveHost) {
  if (typeof resolveHost !== 'function') throw new TypeError('HTTP requires a Host authentication resolver');
  return async (request, response) => {
    const options = await resolveHost(request);
    if (!options) { response.writeHead(401); response.end(); return; }
    const disconnect = new AbortController();
    const onClose = () => { if (!response.writableFinished) disconnect.abort(); };
    response.once('close', onClose);
    if (response.destroyed) onClose();
    // A disconnected transport may finish before a non-cooperative callback.
    // The Host's HTTP handler remains outstanding until those callbacks settle.
    const operations = new Set();
    let accepting = true;
    const trackOperation = operation => (...args) => {
      if (!accepting) throw new Error('MCP connection is closed');
      const pending = Promise.resolve().then(() => {
        disconnect.signal.throwIfAborted();
        return operation(...args);
      });
      operations.add(pending);
      const settled = () => operations.delete(pending);
      void pending.then(settled, settled);
      return pending;
    };
    const server = createFlowkitMcpServer(options, disconnect.signal, trackOperation);
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await server.connect(transport);
      await transport.handleRequest(request, response);
    } finally {
      accepting = false;
      if (!response.writableFinished) disconnect.abort();
      try { await server.close(); }
      finally {
        await Promise.allSettled([...operations]);
        response.off('close', onClose);
      }
    }
  };
}
