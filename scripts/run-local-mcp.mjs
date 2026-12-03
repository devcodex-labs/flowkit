import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { lstat, mkdir, mkdtemp, readFile, realpath, rmdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWorkflowAuthorHost } from '../dist/host.mjs';
import { checkProfessionalSkill, matchProfessionalCandidates, mergeProfessionalSearchResults, professionalSelection, resolveTrustedProfessionalPin } from '../src/author/professional-skills.mjs';
import { collectDesignSections, mergeDesignSections, packDesignScope, planDesignCanvas, projectDesignLayoutGraph } from './workflow-viewer/project-design.mjs';
import { createFlowkitHttpHandler } from '../src/mcp.mjs';
import { during, taskDeadlineSignal } from '../src/runtime/tasks.mjs';
import { planNewCollection, verifiedCollectionPlan } from '../src/author/collections.mjs';
import { planCollectionGeneration } from '../src/author/generation.mjs';
import { stageCollectionForDiscovery } from '../src/author/collection-layout.mjs';
import { validateSkillName } from '../src/author/skill-document.mjs';
import { authorIdentity, isNewerWorkflowVersion, sameSignedWorkflowOrigin } from '../src/author/host-target.mjs';
import { checkCandidate, rebindImportedCandidate } from '../src/author/standard-artifact.mjs';
import { artifactDigest } from '../src/shared/artifact-identity.mjs';
import { authorDiagnostic } from '../src/author/diagnostics.mjs';
import { canExportPortable, commitDelivery, deliveryMatches, deliveryNames, escapeHtml, exportTrust, newExportKey, publicDelivery,
  readPortableExport } from './local-mcp-artifacts.mjs';
import { localModel, localModelResponseBytes } from './local-mcp-model.mjs';
import { createLocalCodexSkills } from './local-codex-skills.mjs';
import { createLocalCapabilityGraph } from './local-capability-graph.mjs';
import { defaultLayout, viewerHash, workflowPage, workflowRunArtifacts, workflowRunPage, workflowRunProgress, workflowTracePage } from './workflow-viewer.mjs';
import { listInteractiveForkPoints } from '../src/interactive/index.mjs';
import { generateLayout, layoutContractHash } from './workflow-viewer/auto-layout.mjs';

const token = () => randomBytes(32).toString('base64url');
const exact = (left, right) => typeof left === 'string' && typeof right === 'string' &&
  Buffer.byteLength(left) === Buffer.byteLength(right) && timingSafeEqual(Buffer.from(left), Buffer.from(right));
const withheld = status => ['discarded','abandoned'].includes(status);
const capacity = { maxPhysicalExecutions: 2, maxDrafts: 128, maxDraftBytes: 8388608,
  maxRetainedDraftBytes: 67108864, maxReceiptBytes: 67108864, maxTurnsPerDraft: 128 };
const sourcePanel = [
  '<!doctype html><meta charset="UTF-8"><title>FlowKit MCP</title><h1>FlowKit MCP</h1>',
  '<p>操作员已连接。请从 Codex 打开候选预览。</p><h2>添加已有工作流</h2>',
  '<form><label>选择导出的三个文件，或可信候选 JSON<input type="file" multiple accept=".js,.mmd,.html,.json" id="files"></label>',
  '<button>生成来源引用</button></form><p aria-live="polite" id="result"></p>',
  '<script>document.querySelector("form").addEventListener("submit", async event => {',
  'event.preventDefault(); const result = document.querySelector("#result");',
  'try { const files = [...document.querySelector("#files").files]; const source = Object.create(null);',
  'if (files.reduce((size, file) => size + file.size, 0) > 8 * 1024 * 1024) throw Error("所选文件超过 8 MiB");',
  'let payload = source;',
  'if (files.length === 1 && files[0].name.endsWith(".json")) payload = JSON.parse(await files[0].text());',
  'else for (const file of files) { if (!["workflow.js","workflow.mmd","workflow.html"].includes(file.name) || Object.hasOwn(source,file.name)) throw Error("文件名不受支持或重复"); source[file.name] = await file.text(); }',
  'const response = await fetch("/sources", {method:"POST",body:new URLSearchParams({source:JSON.stringify(payload)})});',
  'const data = await response.json(); if (!response.ok) throw Error(data.error); result.textContent = "来源引用 " + data.sourceRef + "，可交给 Codex 添加。";',
  '} catch(error) {result.textContent = error.message;}});</script>'
].join('\n');

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function html(res, page) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(page);
}

async function readBody(req, limit) {
  const data = [];
  let size = 0;
  for await (const bytes of req) {
    size += bytes.length;
    if (size > limit) throw new Error('Request exceeds the local FlowKit byte limit');
    data.push(bytes);
  }
  return Buffer.concat(data).toString('utf8');
}

function acquireServiceLease(dataDir) {
  const lease = new DatabaseSync(path.join(dataDir, 'service-lock.sqlite'));
  try { lease.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); }
  catch (cause) {
    lease.close();
    throw new Error('FlowKit 数据目录已被其他本机 MCP 服务占用，或无法获取写锁。', { cause });
  }
  let released = false;
  return () => {
    if (!released) { released = true; lease.close(); }
  };
}

/** Cancel a waiting request without releasing a slot held by a real transport. */
export async function runModelInSlot(operation, signal, activeCalls, limit) {
  while (activeCalls.size >= limit) {
    const available = Promise.race(activeCalls);
    await during(signal, () => available);
  }
  signal.throwIfAborted();
  const request = Promise.resolve().then(() => {
    signal.throwIfAborted();
    return operation();
  });
  const settled = request.then(() => undefined, () => undefined);
  activeCalls.add(settled);
  try { return await request; }
  finally { activeCalls.delete(settled); }
}

const localStringFields = ['namespace', 'workspaceId', 'dataDir', 'exportDir', 'mcpTokenEnv',
  'defaultCollection', 'authorProvider', 'authorModelEnv', 'codexSkillsWorkspace'];
const localTimeoutFields = ['authorTaskTimeoutMs', 'authorTurnDurationMs', 'designTurnDurationMs', 'resourceReadTimeoutMs'];
const localTokenFields = ['maxTotalTokens', 'maxOutputTokens'];
const localAuthorBudgetFields = ['durationMs', 'maxRequests', 'maxToolCalls', 'maxIoCalls', 'maxBytes', 'maxResponseBytes'];

function checkedConfigObject(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new TypeError(label + ' must be an object');
  }
  for (const key of Reflect.ownKeys(value)) {
    if (!keys.includes(key)) throw new TypeError('Unknown ' + label + ' field: ' + String(key));
  }
}
const nonblank = value => typeof value === 'string' && !!value.trim() && !value.includes('\0');

/** Durable local operation keys use stable authority, not a connection or display name. */
export function localOperationKey(kind, context, collectionId, requestId) {
  const scope = [context.namespace, context.principalId, context.workspaceId, collectionId];
  if (!['add', 'design', 'relayout'].includes(kind) || scope.some(value => !nonblank(value)) ||
      typeof requestId !== 'string' || !requestId.length) throw new TypeError('Invalid local operation identity');
  return kind + '-v2:' + authorIdentity([...scope, requestId]).slice(7);
}

/** Old unscoped rows can only belong to the original single-collection owner.
 * Keep the original key/receipt (including signed links); never copy or redispatch. */
export function selectLocalJournalKey(kind, context, collectionId, requestId, originalContext, originalCollectionId, get) {
  const scoped = localOperationKey(kind, context, collectionId, requestId);
  if (scoped !== localOperationKey(kind, originalContext, originalCollectionId, requestId)) return scoped;
  const legacy = kind === 'design' ? 'design:' + artifactDigest(requestId).slice(7) : kind + ':' + requestId;
  if (get(legacy) === undefined) return scoped;
  if (get(scoped) !== undefined) throw new Error('Ambiguous local operation history; reconcile the original receipt');
  return legacy;
}

/** Validate the documented local service input, not the independent Host dependency ports. */
function validateLocalConfig(config) {
  checkedConfigObject(config, [...localStringFields, ...localTimeoutFields, ...localTokenFields,
    'budgetPolicy', 'documentBudgetPolicy', 'listen', 'capabilityGraph', 'trustedExportKeys'], 'local config');
  for (const key of localStringFields) {
    if (config[key] !== undefined && !nonblank(config[key])) throw new TypeError('Invalid local config field: ' + key);
  }
  for (const key of localTimeoutFields) {
    const value = config[key];
    if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > 2147483647)) {
      throw new TypeError('Local service timeouts must be positive integer milliseconds within the timer range: ' + key);
    }
  }
  for (const key of localTokenFields) {
    const value = config[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
      throw new TypeError('Local model token policies must be finite positive integers: ' + key);
    }
  }
  for (const name of ['budgetPolicy', 'documentBudgetPolicy']) {
    if (config[name] === undefined) continue;
    checkedConfigObject(config[name], localAuthorBudgetFields, name);
    for (const [key, value] of Object.entries(config[name])) {
      if (!Number.isSafeInteger(value) || value < 1 || key === 'durationMs' && value > 2147483647) {
        throw new TypeError(`Invalid local Author budget field: ${name}.${key}`);
      }
    }
  }
  if (config.listen !== undefined) {
    checkedConfigObject(config.listen, ['host', 'port', 'mcpPath'], 'listen');
    for (const key of ['host', 'mcpPath']) {
      if (config.listen[key] !== undefined && !nonblank(config.listen[key])) throw new TypeError('Invalid listen field: ' + key);
    }
    if (config.listen.port !== undefined && (!Number.isInteger(config.listen.port) ||
        config.listen.port < 0 || config.listen.port > 65535)) throw new TypeError('Invalid listen field: port');
  }
  if (config.authorProvider !== undefined && !['codex', 'openai'].includes(config.authorProvider)) {
    throw new TypeError('Choose the codex or openai Author provider');
  }
  if (config.capabilityGraph !== undefined && typeof config.capabilityGraph !== 'boolean') {
    throw new TypeError('capabilityGraph must be a boolean');
  }
  if (config.codexSkillsWorkspace !== undefined && !path.isAbsolute(config.codexSkillsWorkspace)) {
    throw new TypeError('codexSkillsWorkspace must be an absolute directory');
  }
  if (config.defaultCollection !== undefined) validateSkillName(config.defaultCollection);
}

export async function startLocalMcp(config, dependencies = {}) {
  validateLocalConfig(config);
  if (dependencies.modelBinding && localTokenFields.some(key => config[key] !== undefined)) {
    throw new TypeError('Token policies for an injected modelBinding must be configured by its Host');
  }
  if ((config.authorProvider ?? 'codex') === 'codex' && config.maxOutputTokens !== undefined) {
    throw new TypeError('Codex CLI cannot send an explicit maxOutputTokens policy');
  }
  // Additional grants are supplied by the trusted embedding Host, not by
  // model arguments or by creating a name in local JSON configuration.
  const additionalCollectionIds = dependencies.collectionIds ?? [];
  if (!Array.isArray(additionalCollectionIds) || additionalCollectionIds.some(id =>
      typeof id !== 'string' || !id.length || id.length > 256 || /\s|\0/.test(id))) {
    throw new TypeError('Host collectionIds must be logical collection IDs');
  }
  if (Boolean(dependencies.resolveCollectionPlan) !== Boolean(dependencies.authorizeCollectionPlan) ||
      dependencies.resolveCollectionPlan && (typeof dependencies.resolveCollectionPlan !== 'function' ||
      typeof dependencies.authorizeCollectionPlan !== 'function')) {
    throw new TypeError('Host collection plans require both a resolver and an approval verifier');
  }
  const hostDefaultCollectionId = dependencies.defaultCollectionId;
  if (hostDefaultCollectionId !== undefined && (typeof hostDefaultCollectionId !== 'string' ||
      !hostDefaultCollectionId.length || hostDefaultCollectionId.length > 256 || /\s|\0/.test(hostDefaultCollectionId))) {
    throw new TypeError('Host defaultCollectionId must be a logical collection ID');
  }
  const grantedAdditionalIds = [...additionalCollectionIds];
  const listen = config.listen ?? {};
  const host = listen.host ?? '127.0.0.1';
  const port = listen.port ?? 8765;
  const mcpPath = listen.mcpPath ?? '/mcp';
  const namespace = config.namespace ?? 'flowkit-local';
  const workspaceId = config.workspaceId ?? namespace;
  const dataDir = path.resolve(config.dataDir ?? '.flowkit/data');
  const exportDir = path.resolve(config.exportDir ?? 'flowkit-exports');
  const credential = dependencies.credential ?? process.env[config.mcpTokenEnv ?? 'FLOWKIT_MCP_TOKEN'];
  const collectionName = config.defaultCollection ?? 'flowkit-workflows';
  if (host !== '127.0.0.1' || !Number.isInteger(port) || port < 0 || port > 65535 ||
      !/^\/[a-z][a-z0-9-]*$/.test(mcpPath) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(namespace) ||
      typeof credential !== 'string' || credential.length < 24) throw new Error('Configure a loopback address and a FlowKit MCP token of at least 24 characters');
  if (config.capabilityGraph && dependencies.capabilityGraph) throw new TypeError('Choose local or externally supplied Capability Graph');
  if (config.capabilityGraph && (dependencies.discoverCapabilities || dependencies.matchCapability)) {
    throw new TypeError('Configure discovery and matching with the same Capability Graph binding');
  }
  const trustedExports = exportTrust(config.trustedExportKeys);
  await mkdir(dataDir, { recursive: true });
  const releaseLease = acquireServiceLease(dataDir);
  try {
    return await bindLocalMcp({ config, dependencies, host, port, mcpPath, namespace, workspaceId, dataDir,
      exportDir, credential, collectionName, releaseLease, trustedExports, grantedAdditionalIds, hostDefaultCollectionId });
  } catch (error) {
    releaseLease();
    throw error;
  }
}

async function bindLocalMcp({ config, dependencies, host, port, mcpPath, namespace, workspaceId, dataDir,
  exportDir, credential, collectionName, releaseLease, trustedExports, grantedAdditionalIds, hostDefaultCollectionId }) {
  const resourceReadTimeoutMs = config.resourceReadTimeoutMs ?? 90_000;
  const data = new DatabaseSync(path.join(dataDir, 'local-mcp.sqlite'));
  data.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS local_mcp (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;');
  const get = key => {
    const row = data.prepare('SELECT value FROM local_mcp WHERE key=?').get(key);
    return row && JSON.parse(row.value);
  };
  const insert = (key, value) => {
    data.prepare('INSERT OR IGNORE INTO local_mcp VALUES (?, ?)').run(key, JSON.stringify(value));
    return get(key);
  };
  const put = (key, value) => data.prepare('INSERT INTO local_mcp VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, JSON.stringify(value));
  let key, collectionPlan;
  data.exec('BEGIN IMMEDIATE');
  try {
    const identity = get('service-identity');
    const previousPlan = get('collection-plan');
    if (identity !== undefined && (identity?.namespace !== namespace || identity?.workspaceId !== workspaceId) ||
        previousPlan && !identity) throw new Error('Use a different data directory for a different namespace or workspace');
    const previousName = previousPlan?.destination?.name ?? identity?.collectionName;
    if (identity?.collectionName && previousPlan && identity.collectionName !== previousName) {
      throw new Error('The original collection binding is inconsistent; reconcile before opening the service');
    }
    // This reference Host still admits its one persisted collection. Changing
    // the config label is not an authorized collection create/switch operation.
    if (previousName && config.defaultCollection !== undefined && collectionName !== previousName) {
      throw new Error('The data directory has a different approved collection; explicit collection selection is required');
    }
    collectionName = previousName ?? collectionName;
    key = insert('signing-key', token());
    collectionPlan = previousPlan ?? insert('collection-plan', planNewCollection({ name: collectionName }, [], () => null));
    // The persisted collection plan owns the default logical ID, separately
    // from the namespace/workspace identity. Keep the original plan and key.
    put('service-identity', { namespace, workspaceId });
    data.exec('COMMIT');
  } catch (error) {
    data.exec('ROLLBACK');
    data.close();
    throw error;
  }
  const collectionId = collectionPlan.destination.id;
  const collectionIds = [...new Set([collectionId, ...grantedAdditionalIds])];
  const operatorCookie = 'flowkit_operator_' + artifactDigest(collectionId).slice(7, 31);
  const operatorCookiePattern = new RegExp('(?:^|;\\s*)' + operatorCookie + '=([^;]+)');
  const context = { namespace, workspaceId, principalId: 'flowkit-local-owner', sessionId: 'flowkit-local-workspace',
    authorizedCollections: collectionIds, authorizationSnapshotRef: 'flowkit-local-owner-v1' };
  const granted = (id, requestContext = context) => collectionIds.includes(id) &&
    requestContext?.namespace === namespace && requestContext.principalId === context.principalId &&
    requestContext.workspaceId === workspaceId && requestContext.authorizedCollections?.includes(id);
  const assertGranted = (id, requestContext) => {
    if (!granted(id, requestContext)) throw new Error('Collection access denied');
  };
  // This scope is the persisted original single-collection binding. Do not
  // treat a future selected/default collection as the legacy journal owner.
  const journalKey = (kind, requestContext, targetCollectionId, requestId) =>
    selectLocalJournalKey(kind, requestContext, targetCollectionId, requestId, context, collectionPlan.destination.id, get);
  const hostProfile = { id: 'flowkit-local-authoring', digest: artifactDigest('flowkit-local-authoring-v1') };
  const bootstrap = token();
  let bootstrapUsed = false;
  let origin;
  const signature = value => createHmac('sha256', key).update(value).digest('base64url');
  function seal(kind, value) {
    const payload = Buffer.from(JSON.stringify({ kind, value, until: Date.now() + (kind === 'operator' ? 86400000 : 3600000) })).toString('base64url');
    return payload + '.' + signature(payload);
  }

  function unseal(kind, ref) {
    const parts = ref?.split('.') ?? [];
    if (parts.length !== 2 || !exact(signature(parts[0]), parts[1])) return;
    const data = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
    if (data.kind === kind && data.until > Date.now()) return data.value;
  }

  const operator = req => unseal('operator', req.headers.cookie?.match(operatorCookiePattern)?.[1]) === workspaceId;
  const approval = ref => get('approval:' + ref);
  const sourceIssuer = source => source.exporterKey === null ? undefined : artifactDigest(source.exporterKey);
  function trustedImport(sourceRef) {
    const source = get('import:' + sourceRef);
    if (!source?.candidate || source.exporterKey !== null && !trustedExports.has(source.exporterKey)) return undefined;
    const origin = source.candidate.manifest.collectionId;
    if (binding?.store.readCollectionMetadata(origin, { limit: 1 }) && !granted(origin)) return undefined;
    return source;
  }
  function trustedDraft(draft) {
    if (draft.operation !== 'import') return true;
    const source = trustedImport(draft.plan?.importSource?.sourceRef);
    const imported = draft.candidate?.manifest.importedFrom;
    return !!source && source.candidate.hash === imported?.hash && sourceIssuer(source) === imported.issuer;
  }
  const untrustedReason = '接收实例尚未信任或无法核对该导出公钥。请核对公钥后重新登记文件。';
  const storeFile = path.join(dataDir, 'author.sqlite');
  let authorHost, binding, server, modelWorkspace, localGraph;
  let storageClosed = false;
  const recoveryProofs = new Map();
  const layoutAbort = new AbortController();
  const layoutRequests = new Map();
  const designRequests = new Map();
  const legacyDesignNames = ['design.html', 'design.mmd'];
  const designNames = result => result.format === 2 ? ['design.html'] : legacyDesignNames;
  const designOwner = (context, targetCollectionId) => authorIdentity([context.principalId, context.workspaceId, targetCollectionId]);
  const designCollection = record => record?.collectionId ?? collectionId;
  const ownsDesign = (record, requestContext, targetCollectionId) => !!record &&
    granted(targetCollectionId, requestContext) && designCollection(record) === targetCollectionId &&
    (record.owner === designOwner(requestContext, targetCollectionId) ||
      !record.owner && targetCollectionId === collectionId);
  const closeStorage = async () => {
    if (storageClosed) return;
    data.close();
    await localGraph?.registry.close();
    if (modelWorkspace) await rmdir(modelWorkspace);
    releaseLease();
    storageClosed = true;
  };
  try {
    const exportKey = get('export-key-v1') ?? insert('export-key-v1', newExportKey());
    const provider = config.authorProvider ?? 'codex';
    // This receipt binds our existing link namespace to the previously
    // authorized workspace, including when native discovery is later disabled.
    const nativeEnabled = config.codexSkillsWorkspace !== undefined;
    const priorNative = get('codex-native-binding');
    const nativeWorkspace = nativeEnabled ? await realpath(config.codexSkillsWorkspace) : priorNative?.workspace;
    if (priorNative && nativeWorkspace !== priorNative.workspace) {
      throw new Error('Reconcile the original native workspace before changing its binding');
    }
    const knownNativeIds = [...new Set([...(priorNative?.collectionIds ?? []), ...collectionIds])];
    const nativeRoot = path.join(dataDir, 'codex-skill-generations');
    const projectionKind = operation => operation === 'rename' ? 'collection-rename' :
      operation === 'refresh-root' ? 'collection-root-refresh' : undefined;
    function nativeProjectionOperation(id, receipt) {
      if (receipt?.operationKind !== undefined) {
        const op = get('native-rename-projection:' + receipt.operationId);
        // A superseded receipt can still prove ownership for exact withdrawal.
        if (!op || !['applied', 'pending', 'active', 'superseded'].includes(op.status) || op.collectionId !== id ||
            op.namespace !== namespace || typeof op.approvalRef !== 'string' || !op.approvalRef.trim() ||
            op.operationId !== receipt.operationId || op.projectionId !== receipt.projectionId ||
            op.snapshotHash !== receipt.snapshotHash || op.generation?.generationId !== receipt.generationId ||
            op.generation?.discoveryRoot !== receipt.discoveryRoot || op.generation?.manifestHash !== receipt.manifestHash ||
            projectionKind(op.plan?.operation) !== receipt.operationKind ||
            op.plannedGeneration?.operationKind !== receipt.operationKind || op.plannedGeneration?.projectionId !== op.projectionId ||
            op.plannedGeneration?.complete !== receipt.discoveryRoot || op.plannedGeneration?.snapshotHash !== receipt.snapshotHash) return null;
        // Saved projections attest the approved bytes, including the template
        // in use when the operator approved the collection plan.
        if (artifactDigest(JSON.stringify(op.plan)) !== op.planHash || op.plan.destination?.id !== id ||
            op.plan.expectedSnapshotHash !== op.previousSnapshotHash) return null;
        return op;
      }
      const op = binding?.store.authorTransaction(state => state.findPublication(receipt?.operationId));
      if (!op || op.collectionId !== id || op.namespace !== namespace || op.generationRemoved ||
          op.generation?.generationId !== receipt.generationId || op.snapshotHash !== receipt.snapshotHash ||
          op.generation?.discoveryRoot !== receipt.discoveryRoot || op.generation?.manifestHash !== receipt.manifestHash ||
          op.plannedGeneration?.complete !== receipt.discoveryRoot || op.collectionSnapshot?.collection?.id !== id) return null;
      return op;
    }
    function allowNativeProjection(id, receipt) {
      if (!nativeEnabled || !granted(id)) return false;
      const op = nativeProjectionOperation(id, receipt);
      return !!op && (receipt.operationKind !== undefined ? !staleNativeRename(op) :
        authorIdentity(binding.store.readCollectionMetadata(id, { limit: 10001 })) === receipt.snapshotHash);
    }
    const nativeAdapter = nativeWorkspace === undefined ? undefined : await createLocalCodexSkills({
      workspace: nativeWorkspace, root: nativeRoot, collection: collectionPlan.destination,
      collectionIds: nativeEnabled ? collectionIds : [], knownCollectionIds: knownNativeIds,
      resolveCollection: id => binding?.store.readCollectionMetadata(id, { limit: 1 })?.collection,
      resolveProjection: (id, receipt) => {
        const op = nativeProjectionOperation(id, receipt);
        return op?.collectionSnapshot?.collection ?? op?.plan?.destination ?? null;
      },
      allowProjection: allowNativeProjection, get, put, readCatalog: dependencies.readNativeSkillCatalog
    });
    if (nativeAdapter) put('codex-native-binding', { workspace: nativeWorkspace, collectionIds: knownNativeIds });
    const nativeSkills = nativeEnabled ? nativeAdapter : undefined;
    const reconcileNative = ids => nativeAdapter?.reconcile({
      ...(ids ? { ids } : {}),
      restore: async (id, receipt, signal) => {
        const op = nativeProjectionOperation(id, receipt);
        if (!op || !allowNativeProjection(id, receipt)) throw new Error('Original native projection is no longer current');
        // Reuse the original durable plan and exact approved snapshot; the
        // existing generation materializer verifies every owned byte.
        await stageCollectionForDiscovery(binding.store, id, nativeRoot, {
          snapshot: binding.store.readCollection(id), plan: op.plannedGeneration, signal
        });
      }
    });
    if (!dependencies.modelBinding && provider === 'codex') modelWorkspace = await mkdtemp(path.join(tmpdir(), 'flowkit-local-model-'));
    function saveNativeRename(intent, initial = false) {
      const currentKey = 'native-rename-intent:' + intent.collectionId;
      const operationKey = 'native-rename-projection:' + intent.operationId;
      const previous = get(operationKey);
      if (previous?.status === 'active' && intent.status === 'pending') return previous;
      // Repair a split write without reviving the terminal receipt or replacing a newer operation.
      const saved = previous?.status === 'superseded' ? previous : intent;
      if (saved !== previous) put(operationKey, saved);
      if (initial || get(currentKey)?.operationId === intent.operationId) put(currentKey, saved);
      return saved;
    }
    function staleNativeRename(intent) {
      const current = get('native-rename-intent:' + intent.collectionId);
      return current?.operationId !== intent.operationId || current.status === 'superseded' ||
        get('native-rename-projection:' + intent.operationId)?.status === 'superseded' ||
        authorIdentity(binding.store.readCollectionMetadata(intent.collectionId, { limit: 10001 })) !== intent.snapshotHash;
    }
    function supersedeNativeRename(intent) {
      const saved = get('native-rename-projection:' + intent.operationId) ?? intent;
      return saveNativeRename({ ...saved, status: 'superseded', appliedBeforeSuperseded: ['applied', 'pending', 'active'].includes(saved.status) });
    }
    function previouslyAppliedNativeRename(intent) {
      return ['applied', 'pending', 'active'].includes(intent?.status) ||
        intent?.status === 'superseded' && (intent.appliedBeforeSuperseded === true || !!intent.generation);
    }
    function historicalNativeRename(collectionId, planHash, approvalRef) {
      const row = data.prepare(`SELECT value FROM local_mcp WHERE key GLOB 'native-rename-projection:*'
        AND json_extract(value, '$.collectionId') = ? AND json_extract(value, '$.planHash') = ?
        AND json_extract(value, '$.approvalRef') = ?
        AND (json_extract(value, '$.status') IN ('applied', 'pending', 'active') OR
          json_extract(value, '$.status') = 'superseded' AND
          (json_extract(value, '$.appliedBeforeSuperseded') = 1 OR json_type(value, '$.generation') = 'object'))
        LIMIT 1`).get(collectionId, planHash, approvalRef);
      return row && JSON.parse(row.value);
    }
    function nativeRenameError(status, cause) {
      const superseded = status === 'superseded';
      return Object.assign(new Error(superseded ? 'Collection change was saved; its Native projection was superseded' :
        'Collection change is saved; Codex has not confirmed its Native projection', { cause }),
      { code: superseded ? 'FKA_DISCOVERY_SUPERSEDED' : 'FKA_DISCOVERY_PENDING', sideEffectStatus: 'known', retryable: false });
    }
    async function projectNativeRename(intent, requestContext = context, signal) {
      const id = intent.collectionId;
      assertGranted(id, requestContext);
      if (staleNativeRename(intent)) return supersedeNativeRename(intent);
      const snapshot = binding.store.readCollection(id);
      const generated = await stageCollectionForDiscovery(binding.store, id, nativeRoot,
        { snapshot, plan: intent.plannedGeneration, signal });
      if (staleNativeRename(intent)) return supersedeNativeRename(intent);
      intent = { ...intent, status: 'pending', generation: generated };
      saveNativeRename(intent);
      await reconcileNative([id]);
      const scope = { namespace, collectionId: id, requestContext, signal };
      let mapping = await nativeAdapter.discovery.readMapping(scope);
      const next = { operationKind: intent.plannedGeneration.operationKind, projectionId: intent.projectionId,
        generationId: generated.generationId, discoveryRoot: generated.discoveryRoot,
        snapshotHash: intent.snapshotHash, manifestHash: generated.manifestHash, operationId: intent.operationId };
      const matches = value => value?.operationKind === next.operationKind && value?.projectionId === next.projectionId &&
        value?.generationId === next.generationId && value?.discoveryRoot === next.discoveryRoot &&
        value?.snapshotHash === next.snapshotHash && value?.manifestHash === next.manifestHash &&
        value?.operationId === next.operationId;
      if (!matches(mapping)) {
        if (mapping) throw new Error('Native mapping changed after the approved collection change');
        const withdrawn = intent.mappingReceipt ?? intent.previousMapping;
        if (withdrawn && await nativeAdapter.discovery.confirmWithdrawnMapping({ ...scope, expected: withdrawn }) !== true) {
          throw new Error('The previous Native mapping has no exact authorized withdrawal receipt');
        }
        await binding.authorize({ action: 'discovery-switch', collectionId: id, requestContext, signal }, requestContext);
        if (staleNativeRename(intent)) return supersedeNativeRename(intent);
        await nativeAdapter.discovery.compareAndSetMapping({ ...scope, expected: null, next, operationId: intent.operationId });
        mapping = await nativeAdapter.discovery.readMapping(scope);
      }
      if (staleNativeRename(intent)) return supersedeNativeRename(intent);
      if (!matches(mapping)) throw new Error('Native collection mapping CAS/readback did not confirm');
      const observed = !nativeAdapter.discovery.observeMapping || await nativeAdapter.discovery.observeMapping({ ...scope, mapping,
        files: Object.keys(intent.plannedGeneration.files).filter(file => file.endsWith('/SKILL.md')) }) === true;
      if (staleNativeRename(intent)) return supersedeNativeRename(intent);
      if (!observed) return intent;
      return saveNativeRename({ ...intent, status: 'active', mappingReceipt: mapping });
    }
    async function confirmNativeRename(intent, requestContext, signal) {
      assertGranted(intent.collectionId, requestContext);
      signal?.throwIfAborted();
      let status;
      try {
        status = (await projectNativeRename(intent, requestContext, signal)).status;
      } catch (error) {
        status = staleNativeRename(intent) ? supersedeNativeRename(intent).status : 'pending';
        throw nativeRenameError(status, error);
      }
      if (staleNativeRename(intent)) status = supersedeNativeRename(intent).status;
      if (status !== 'active') throw nativeRenameError(status);
    }
    async function resumeNativeRenameProjections() {
      if (!nativeEnabled || !nativeAdapter) return;
      for (const id of knownNativeIds) {
        const intent = get('native-rename-intent:' + id);
        if (!intent || !['authorized', 'applied', 'pending', 'active'].includes(intent.status) || !granted(id)) continue;
        const current = binding.store.readCollectionMetadata(id, { limit: 10001 });
        const currentHash = current && authorIdentity(current);
        if (intent.status === 'authorized' && currentHash === intent.previousSnapshotHash) {
          intent.status = 'not-applied';
          saveNativeRename(intent);
          continue;
        }
        if (currentHash !== intent.snapshotHash) {
          supersedeNativeRename(intent);
          continue;
        }
        if (intent.status === 'authorized') {
          intent.status = 'applied';
          saveNativeRename(intent);
        }
        await projectNativeRename(intent, context);
      }
    }
    const model = dependencies.modelBinding ?? localModel({ provider, timeoutMs: config.authorTaskTimeoutMs,
      maxTotalTokens: config.maxTotalTokens, maxOutputTokens: config.maxOutputTokens,
      model: process.env[config.authorModelEnv ?? 'FLOWKIT_AUTHOR_MODEL'], apiKey: process.env.OPENAI_API_KEY, workspace: modelWorkspace });
    if (config.capabilityGraph) localGraph = await createLocalCapabilityGraph(resourceReadTimeoutMs, config.authorTaskTimeoutMs);
    const modelLayoutCalls = new Set();
    const runLocalModel = (operation, signal) => runModelInSlot(operation, signal, modelLayoutCalls, capacity.maxPhysicalExecutions);
    const planLayout = input => runLocalModel(() => model.planLayout(input), input.signal);
    const selectedLayoutKey = hash => 'preview-layout-selection:' + viewerHash + ':' + hash;
    const baseLayoutRevision = hash => artifactDigest(JSON.stringify(['layout-initial', viewerHash, hash]));
    const layoutRevisionOf = hash => get(selectedLayoutKey(hash))?.revision ?? baseLayoutRevision(hash);
    function selectedLayout(hash) {
      const selected = get(selectedLayoutKey(hash));
      return selected?.source === 'model' ? get(selected.key)?.layout : undefined;
    }
    const materialError = (code, message) => Object.assign(new Error(message), { code });
    async function resolveSources(sources, requestContext, signal, collectionId, allowDesign = true) {
      assertGranted(collectionId, requestContext);
      const materials = [], designs = [];
      for (const source of sources) {
        signal?.throwIfAborted();
        if (source.kind === 'text') {
          const { id, title, content } = source;
          materials.push({ id, title, content });
        } else if (source.kind === 'material') {
          const value = await dependencies.readAuthoringMaterial?.({ id: source.id, sha256: source.sha256, collectionId, requestContext, signal });
          if (value?.authorized !== true || value.id !== source.id || typeof value.title !== 'string' ||
              !value.title.trim() || value.title.length > 160 || typeof value.content !== 'string' ||
              !value.content.length || allowDesign && Buffer.byteLength(value.content) > 262144) {
            throw materialError('FKA_MATERIAL_UNAVAILABLE', 'The Host could not authorize the selected material: ' + source.id);
          }
          if (artifactDigest(value.content) !== source.sha256) {
            throw materialError('FKA_MATERIAL_CHANGED', 'The selected material version changed: ' + source.id);
          }
          materials.push({ id: value.id, title: value.title, content: value.content });
        } else {
          if (!allowDesign) throw materialError('FKA_MATERIAL_UNAVAILABLE', 'A design must select its original text or Host material references');
          const key = unseal('design', source.ref);
          const record = key && get(key);
          const result = record?.result;
          if (result?.designHash !== source.sha256 || !record?.selection || !record.summary ||
              !ownsDesign(record, requestContext, collectionId) ||
              !(await deliveryMatches(result.directory, result.hashes, designNames(result)))) {
            throw materialError('FKA_MATERIAL_UNAVAILABLE', 'The selected design version is unavailable or differs from the delivered version');
          }
          const selected = source.groupId ? await resolveDesignGroup(record, source.groupId, requestContext, signal, collectionId) :
            { materials: await resolveDesignMaterials(record, requestContext, signal, collectionId), summary: record.summary };
          materials.push(...selected.materials);
          designs.push({ sha256: result.designHash, ...(source.groupId ? { groupId: source.groupId } : {}),
            summary: selected.summary });
        }
      }
      if (new Set(materials.map(item => item.id)).size !== materials.length ||
          allowDesign && (materials.length > 6 || Buffer.byteLength(JSON.stringify([materials, designs])) > 262144)) {
        throw materialError('FKA_MATERIAL_LIMIT', 'Choose up to six unique materials within the Author input budget');
      }
      return { materials, designs };
    }

    async function resolveDesignMaterials(record, requestContext, signal, collectionId) {
      const { materials } = await resolveSources(record.selection, requestContext, signal, collectionId, false);
      if (artifactDigest(JSON.stringify([record.title, materials])) !== record.materialHash) {
        throw materialError('FKA_MATERIAL_CHANGED', 'The selected design material no longer matches its reviewed version');
      }
      return materials;
    }

    function designEvidence(source, material, range) {
      const bytes=Buffer.from(material.content);
      if (artifactDigest(bytes)!==source.digest) throw materialError('FKA_MATERIAL_CHANGED','Design evidence source changed');
      const selection=range?bytes.subarray(range.start,range.end):bytes;
      if (range && (range.start<0 || range.end>bytes.length || range.start>=range.end ||
        artifactDigest(selection)!==range.digest)) throw materialError('FKA_MATERIAL_CHANGED','Design evidence range changed');
      if (selection.length>256*1024) return null;
      const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(selection);
      const lines=range?{
        first:bytes.subarray(0,range.start).reduce((line,byte)=>line+(byte===10),1),
        count:text.replace(/\n$/,'').split('\n').length
      }:undefined;
      return { text, ...(lines?{lines}:{}), mimeType:/\.(?:md|markdown)$/i.test(source.title)?'text/markdown':'text/plain' };
    }

    const approveExcerpt = (source, range, requestContext, signal, collectionId) =>
      dependencies.authorizeDesignExcerptExport?.({sourceId:source.id,sourceDigest:source.digest,
        rangeId:range.id,rangeDigest:range.digest,start:range.start,end:range.end,collectionId,requestContext,signal});

    async function designExportExcerpts(design, materials, requestContext, signal, collectionId) {
      if (typeof dependencies.authorizeDesignExcerptExport!=='function') return [];
      const sources=new Map(design.sources.map(source=>[source.id,source]));
      const byId=new Map(materials.map(material=>[material.id,material]));
      const excerpts=[];
      let total=0;
      for (const range of design.ranges??[]) {
        signal.throwIfAborted();
        const size=range.end-range.start;
        if(total+size>256*1024)continue;
        const source=sources.get(range.sourceId);
        if(await approveExcerpt(source,range,requestContext,signal,collectionId)!==true)continue;
        const evidence=designEvidence(source,byId.get(source.id),range);
        if(evidence) {
          total+=size;
          excerpts.push({rangeId:range.id,...evidence});
        }
      }
      return excerpts;
    }

    async function resolveDesignGroup(record, groupId, requestContext, signal, collectionId) {
      const group = record.summary.groups?.find(item => item.id === groupId);
      if (!group) throw materialError('FKA_MATERIAL_UNAVAILABLE', 'Unknown section in the selected design version');
      const selected = new Set(group.ranges.map(range => range.sourceId));
      const pinned = new Map(record.summary.sources.map(source => [source.id, source]));
      const { materials } = await resolveSources(record.selection.filter(source => selected.has(source.id)), requestContext, signal, collectionId, false);
      const byId = new Map(materials.map(material => {
        if (pinned.get(material.id)?.digest !== artifactDigest(material.content)) {
          throw materialError('FKA_MATERIAL_CHANGED', 'The selected design material no longer matches its reviewed version');
        }
        return [material.id, material];
      }));
      const slices = group.ranges.map(({ id, sourceId, start, end, digest }) => {
        const material = byId.get(sourceId);
        if (!material) throw materialError('FKA_MATERIAL_UNAVAILABLE', 'The selected design section is unavailable');
        const content = Buffer.from(material.content).subarray(start, end).toString('utf8');
        if (artifactDigest(content) !== digest) throw materialError('FKA_MATERIAL_CHANGED', 'The selected section changed');
        return { id, title: material.title, content };
      });
      const nodeIds = new Set(group.nodeIds);
      return { materials: slices, summary: { sources: [...selected].map(id => pinned.get(id)),
        nodeSources: record.summary.nodeSources.filter(node => nodeIds.has(node.id)),
        groups: [group], unresolved: group.unresolved ?? [] } };
    }

    async function authoringMaterials({ input, sources, draft }, requestContext, signal) {
      const key = 'authoring-materials:' + draft.id;
      const previous = get(key);
      const selected = sources ?? previous;
      if (!selected) return input;
      if (previous && authorIdentity(selected) !== authorIdentity(previous)) {
        throw materialError('FKA_MATERIAL_CHANGED', 'Choose a new draft to replace its exact material selection');
      }
      const snapshot = await resolveSources(selected, requestContext, signal, draft.collectionId);
      if (!previous) {
        if (input.expectedStateVersion !== draft.stateVersion) throw new Error('The draft state version changed');
        const saved = insert(key, selected);
        if (authorIdentity(saved) !== authorIdentity(selected)) throw materialError('FKA_MATERIAL_CHANGED', 'The draft already has another material selection');
      }
      return { ...input, contextSnapshot: { hostContext: input.contextSnapshot ?? null, ...snapshot } };
    }

    async function reauthorizeDraftSources(draftId, requestContext, signal, collectionId) {
      const selected = get('authoring-materials:' + draftId);
      if (selected) await resolveSources(selected, requestContext, signal, collectionId);
    }

    const designTurnTimeout = { code: 'FKA_DESIGN_TURN_TIMEOUT', message: 'Design turn timed out' };
    const designModelTimeout = { code: 'FKA_DESIGN_MODEL_TIMEOUT', message: 'Design model request timed out' };
    const designInterrupted = { code: 'FKA_DESIGN_INTERRUPTED', message: 'The local Host stopped the Design turn' };
    const designCancelled = { code: 'FKA_DESIGN_CANCELLED', message: 'The operator cancelled the Design attempt' };

    async function recoverDesignDelivery(key, record, signal) {
      const { attempt, prepared } = record;
      if (!attempt?.commitAdmitted || !prepared || designRequests.has(key)) return;
      const { value, summary } = prepared;
      const matches = await deliveryMatches(value.directory, value.hashes, designNames(value));
      const conflictingDelivery = !matches && await lstat(value.directory).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      signal?.throwIfAborted();
      const current = get(key);
      if (designRequests.has(key) || current.attempt?.id !== attempt.id) return;
      if (conflictingDelivery) throw materialError('FKA_CONFLICT', 'Reconcile the existing Design delivery before continuing');
      if (matches) {
        const { attempt: _active, prepared: _prepared, ...identity } = current;
        put(key, { ...identity, summary, result: value });
      }
    }

    function settleStoppedDesign(key, record, cancel = false) {
      const { attempt } = record;
      if (!attempt || designRequests.has(key)) return record;
      let outcome;
      if (attempt.status === 'running') {
        const expired = attempt.deadlineMs !== undefined && attempt.deadlineMs <= Date.now();
        outcome = attempt.observed ?? (expired ? { status: 'timed-out', error: designTurnTimeout } :
          { status: 'interrupted', error: designInterrupted });
      }
      if (cancel && (outcome?.status ?? attempt.status) === 'interrupted') {
        outcome = { status: 'cancelled', error: designCancelled };
      }
      if (!outcome) return record;
      const settled = { ...record, attempt: { ...attempt, ...outcome } };
      put(key, settled);
      return settled;
    }

    async function cancelDesign({ collectionId: targetCollectionId, requestId, attemptId }, requestContext, signal) {
      signal?.throwIfAborted();
      assertGranted(targetCollectionId, requestContext);
      const key = journalKey('design', requestContext, targetCollectionId, requestId);
      let record = get(key);
      if (!ownsDesign(record, requestContext, targetCollectionId) || record.attempt?.id !== attemptId) {
        throw materialError('FKA_DESIGN_ATTEMPT_UNAVAILABLE', 'The exact Design attempt is unavailable');
      }
      if (record.attempt.commitAdmitted && !designRequests.has(key)) {
        await recoverDesignDelivery(key, record, signal);
        record = get(key);
        if (record.result || record.attempt?.id !== attemptId) {
          throw materialError('FKA_CONFLICT', 'The Design attempt is no longer cancellable');
        }
      }
      const active = designRequests.get(key);
      if (!active) record = settleStoppedDesign(key, record, true);
      const { attempt } = record;
      if (attempt.status !== 'cancelled' && attempt.observed?.status !== 'cancelled') {
        if (!active || active.outcome || active.publishing) {
          throw materialError('FKA_CONFLICT', 'The Design attempt is no longer cancellable');
        }
        active.cancel();
      }
      return { status: 'cancelled', requestId, attemptId, error: designCancelled,
        ...(active ? { draining: true } : { resumeToken: attemptId }) };
    }

    async function createDesign({ collectionId: targetCollectionId, requestId, title, materials, sources, resumeToken }, requestContext, signal) {
      assertGranted(targetCollectionId, requestContext);
      const selection = sources ?? materials.map(item => ({ kind: 'text', ...item }));
      materials = (await resolveSources(selection, requestContext, signal, targetCollectionId, false)).materials;
      const materialHash = artifactDigest(JSON.stringify([title, materials]));
      const key = journalKey('design', requestContext, targetCollectionId, requestId);
      const owner = designOwner(requestContext, targetCollectionId);
      const identity = authorIdentity([provider, process.env[config.authorModelEnv ?? 'FLOWKIT_AUTHOR_MODEL'] ?? null]);
      let record = resumeToken === undefined
        ? insert(key, { collectionId: targetCollectionId, materialHash, title, selection, owner, identity }) : get(key);
      if (!record) throw materialError('FKA_DESIGN_RESUME_UNAVAILABLE', 'No Design attempt is available to resume');
      if (record.materialHash !== materialHash || !ownsDesign(record, requestContext, targetCollectionId) ||
          !record.result && record.identity && record.identity !== identity ||
          record.selection && authorIdentity(record.selection) !== authorIdentity(selection)) {
        throw new Error('Design request ID already belongs to different source material');
      }
      // Reconcile the actual published bytes before considering an explicit resume.
      if (record.attempt?.commitAdmitted && !designRequests.has(key)) {
        await recoverDesignDelivery(key, record, signal);
        record = get(key);
      }
      const result = record.result;
      if (!result) {
        const active = designRequests.get(key);
        if (active?.outcome) return { ...active.outcome, requestId, attemptId: record.attempt.id, draining: true };
        // Keep physical ownership until the operation (including the Codex child) actually settles.
        if (!designRequests.has(key)) {
          record = settleStoppedDesign(key, record);
          let { attempt } = record;
          if (attempt) {
            if (resumeToken !== attempt.id) return { status: attempt.status, requestId, attemptId: attempt.id,
              error: attempt.error, resumeToken: attempt.id };
          } else if (resumeToken !== undefined) {
            throw materialError('FKA_DESIGN_RESUME_UNAVAILABLE', 'No Design attempt is available to resume');
          }
          if (designRequests.size >= capacity.maxPhysicalExecutions) throw new Error('Design Author capacity is busy');
          signal?.throwIfAborted();
          layoutAbort.signal.throwIfAborted();
          const durationMs = config.designTurnDurationMs;
          attempt = { id: randomUUID(), status: 'running',
            ...(durationMs === undefined ? {} : { deadlineMs: Date.now() + durationMs }) };
          put(key, { ...record, attempt });
          const expiresAt = attempt.deadlineMs === undefined ? undefined : performance.now() + attempt.deadlineMs - Date.now();
          const deadline = attempt.deadlineMs === undefined ? undefined : taskDeadlineSignal(attempt.deadlineMs);
          const cancellation = new AbortController();
          const signals = [layoutAbort.signal, cancellation.signal];
          if (deadline) signals.push(deadline);
          const workSignal = AbortSignal.any(signals);
          const job = { outcome: undefined, publishing: false, pending: undefined, cancel() {
            observe('cancelled', designCancelled);
            cancellation.abort(materialError(designCancelled.code, designCancelled.message));
          } };
          function observe(status, error) {
            if (job.publishing || job.outcome) return;
            const outcome = { status, error };
            const observed = { ...attempt, observed: outcome };
            put(key, { ...get(key), attempt: observed });
            attempt = observed;
            job.outcome = outcome;
          }
          const observeHostAbort = () => {
            if (deadline?.aborted && workSignal.reason === deadline.reason) observe('timed-out', designTurnTimeout);
            else if (layoutAbort.signal.aborted) observe('interrupted', designInterrupted);
          };
          workSignal.addEventListener('abort', observeHostAbort, { once: true });
          if (workSignal.aborted) observeHostAbort();
          const pending = Promise.resolve().then(async () => {
            workSignal.throwIfAborted();
            let prepared = get(key).prepared;
            if (!prepared) {
              const original = new Map(materials.map(material => [material.id, artifactDigest(material.content)]));
              const sections = await collectDesignSections({ title, materials, signal: workSignal,
                modelIdentity: identity, plan: input => model.planDesign({
                  ...input, onTimeout: () => {
                    observe('timed-out', designModelTimeout);
                    if (job.outcome?.error === designModelTimeout) {
                      cancellation.abort(materialError(designModelTimeout.code, designModelTimeout.message));
                    }
                  }
                }),
                load: section => get(key + ':' + section),
                save: (section, receipt) => put(key + ':' + section, receipt),
                async authorize(ids) {
                  const needed = new Set(ids);
                  const { materials: fresh } = await resolveSources(selection.filter(source => needed.has(source.id)), requestContext, workSignal, targetCollectionId, false);
                  if (fresh.length !== needed.size || fresh.some(item => artifactDigest(item.content) !== original.get(item.id))) {
                    throw materialError('FKA_MATERIAL_CHANGED', 'The selected design section has changed');
                  }
                } });
              const merged = mergeDesignSections(title, materials, sections);
              const { graph, design, mermaid, viewManifest } = merged;
              const canvas = planDesignCanvas(graph, design);
              // Optional layout shares one budget across all view scopes. Recomputing
              // half the remaining time per scope can consume almost all delivery time.
              let layoutSignal;
              function arrange(graph) {
                if (!model.planLayout || workSignal.aborted) return;
                if (!layoutSignal) {
                  const layoutMs = expiresAt === undefined ? 60_000 :
                    Math.max(0, Math.min(60_000, Math.floor((expiresAt - performance.now()) / 2)));
                  if (!layoutMs) return;
                  layoutSignal = AbortSignal.any([workSignal, AbortSignal.timeout(layoutMs)]);
                }
                const key = 'design-layout:' + viewerHash + ':' + layoutContractHash + ':' + graph.graphDigest;
                return waitForLayout(key, graph, layoutSignal);
              }
              let project, viewLayout, layoutSource = 'fallback';
              if (canvas) {
                const { layoutGraphs, ...structure } = canvas;
                const positions = [];
                let arranged = 0, modelScopes = 0;
                for (const { id, graph: rawScope } of layoutGraphs) {
                  workSignal.throwIfAborted();
                  const scope = projectDesignLayoutGraph(rawScope);
                  const needsModel = scope.nodes.length > 1 || scope.referenceEdges.length > 0;
                  if (needsModel) modelScopes++;
                  const arrangement = needsModel ? await arrange(scope) : undefined;
                  if (arrangement?.layout) arranged++;
                  const layout = arrangement?.layout ?? defaultLayout(scope);
                  const packed = packDesignScope(id, scope, layout, Boolean(arrangement?.layout));
                  positions.push({ ...packed, layoutSource: arrangement?.layout ? 'model' : needsModel ? 'fallback' : 'single-node',
                    ...(arrangement?.layout ? { modelLayout: { graphDigest: scope.graphDigest, contractHash: layoutContractHash,
                      placementHash: artifactDigest(JSON.stringify(packed)), receipts: arrangement.receipts } } : {}) });
                }
                project = { ...structure, positions };
                layoutSource = arranged && arranged === modelScopes ? 'model' : arranged ? 'mixed' : 'fallback';
              } else {
                viewLayout = (await arrange(graph))?.layout;
                if (viewLayout) layoutSource = 'model';
              }
              workSignal.throwIfAborted();
              const excerpts=await designExportExcerpts(design,materials,requestContext,workSignal,targetCollectionId);
              const files = { 'design.html': workflowPage({ graph, mermaid, viewManifest, viewLayout, project,
                design:excerpts.length?{...design,excerpts}:design }) };
              const hashes = { 'design.html': artifactDigest(files['design.html']) };
              const directory = path.join(exportDir, key.replace(':', '-'));
              const value = { format: 2, designHash: merged.identity, graphDigest: graph.graphDigest, directory, hashes,
                layoutSource, provider: sections[0].provider, model: sections[0].model,
                requestId: sections[0].requestId, sourceCount: design.sources.length, sectionCount: sections.length };
              prepared = { files, value, summary: design, excerptIds:excerpts.map(item=>item.rangeId) };
              put(key, { collectionId: targetCollectionId, materialHash, title, selection, owner, identity, attempt, prepared });
            }
            const { files, value, summary } = prepared;
            await resolveDesignMaterials({ title, selection, materialHash }, requestContext, workSignal, targetCollectionId);
            for (const rangeId of prepared.excerptIds??[]) {
              const range=summary.ranges.find(item=>item.id===rangeId);
              const source=summary.sources.find(item=>item.id===range?.sourceId);
              if (!source || await approveExcerpt(source,range,requestContext,workSignal,targetCollectionId)!==true) {
                put(key, { collectionId: targetCollectionId, materialHash, title, selection, owner, identity, attempt });
                throw materialError('FKA_MATERIAL_UNAVAILABLE','Permission for the prepared design excerpt changed');
              }
            }
            workSignal.throwIfAborted();
            await commitDelivery(exportDir, value.directory, files, value.hashes, designNames(value), () => {
              workSignal.throwIfAborted();
              if (attempt.deadlineMs !== undefined && Date.now() >= attempt.deadlineMs) {
                observe('timed-out', designTurnTimeout);
                throw new Error(designTurnTimeout.message);
              }
              attempt = { ...attempt, commitAdmitted: true };
              put(key, { ...get(key), attempt });
              job.publishing = true;
            });
            put(key, { collectionId: targetCollectionId, materialHash, title, selection, owner, identity, summary, result: value });
            return value;
          }).catch(async error => {
            const { attempt: _active, ...current } = get(key);
            if (job.publishing && current.prepared) {
              const { value, summary } = current.prepared;
              if (await deliveryMatches(value.directory, value.hashes, designNames(value))) {
                put(key, { collectionId: targetCollectionId, materialHash, title, selection, owner, identity, summary, result: value });
                return value;
              }
            }
            let outcome = job.outcome;
            if (!outcome && error?.code === 'FKA_DESIGN_MODEL_TIMEOUT') {
              outcome = { status: 'timed-out', error: designModelTimeout };
            } else if (!outcome && deadline?.aborted && workSignal.reason === deadline.reason) {
              outcome = { status: 'timed-out', error: designTurnTimeout };
            } else if (!outcome && layoutAbort.signal.aborted && workSignal.reason === layoutAbort.signal.reason) {
              outcome = { status: 'interrupted', error: designInterrupted };
            }
            outcome ??= { status: 'failed', error: {
              code: typeof error?.code === 'string' ? error.code.slice(0, 64) : 'FKA_DESIGN_FAILED',
              message: String(error?.message ?? 'Design failed').slice(0, 512)
            } };
            put(key, { ...current, attempt: { ...attempt, ...outcome } });
            throw error;
          }).finally(() => {
            workSignal.removeEventListener('abort', observeHostAbort);
            designRequests.delete(key);
          });
          void pending.catch(() => {});
          job.pending = pending;
          designRequests.set(key, job);
        }
        return { status: 'running', requestId, attemptId: get(key).attempt.id };
      }
      signal?.throwIfAborted();
      if (selection.some(source => source.kind === 'material')) {
        await resolveDesignMaterials({ title, selection, materialHash }, requestContext, signal, targetCollectionId);
      }
      if (!(await deliveryMatches(result.directory, result.hashes, designNames(result)))) throw new Error('Design files changed after delivery');
      const ref = seal('design', key);
      const files = designNames(result).map(name => ({ name, sha256: result.hashes[name], url: origin + '/designs/' + ref + '/' + name }));
      const { hashes: _hashes, ...rest } = result;
      return { status: 'ready', ...rest, designRef: ref, files };
    }
    async function waitForLayout(key, graph, signal) {
      try {
        return await during(signal, () => layoutRequest(key, graph, signal));
      } catch {
        return { reason: signal.reason?.name === 'TimeoutError' ? 'layout-deadline' : 'layout-unavailable' };
      }
    }
    function layoutRequest(key, graph, signal) {
      const cached = get(key);
      if (cached) return cached;
      let pending = layoutRequests.get(key);
      if (!pending && !layoutAbort.signal.aborted && layoutRequests.size < capacity.maxPhysicalExecutions) {
        pending = Promise.resolve().then(async () => {
          const result = await generateLayout(graph, defaultLayout(graph), planLayout, signal);
          signal.throwIfAborted();
          if (!result.layout) return result;
          return insert(key, { ...result, graphDigest: graph.graphDigest, layoutContractHash,
            layoutHash: artifactDigest(JSON.stringify(result.layout)) });
        }).catch(() => ({ reason: signal.reason?.name === 'TimeoutError' ? 'layout-deadline' : 'layout-unavailable' }))
          .finally(() => layoutRequests.delete(key));
        layoutRequests.set(key, pending);
      }
      return pending ?? { reason: 'layout-busy' };
    }
    async function preparePreviewLayout(hash, graph, authorized) {
      const selectionKey = selectedLayoutKey(hash);
      if (get(selectionKey) || !authorized || !model.planLayout || layoutAbort.signal.aborted) return;
      const key = 'preview-layout:' + viewerHash + ':' + layoutContractHash + ':' + graph.graphDigest;
      const cached = await waitForLayout(key, graph, AbortSignal.any([layoutAbort.signal, AbortSignal.timeout(60_000)]));
      if (layoutAbort.signal.aborted) return;
      insert(selectionKey, cached?.layout ? { source: 'model', key } :
        { source: 'fallback', reason: cached?.reason, receipts: cached?.receipts ?? [] });
    }
    const localSourceId = source => typeof source === 'string' && source.startsWith('collection:') ? source.slice(11) : undefined;
    const registeredCollection = id => id && binding?.store.readCollectionMetadata(id, { limit: 1 })?.collection;
    const ownedCollection = id => collectionIds.includes(id) || !!registeredCollection(id);
    const localProfessionalSkills = {
      collection: ({ collectionId: scope, requestContext }) => granted(scope, requestContext)
        ? registeredCollection(scope) ?? null : null,
      async search(scope) {
        const { id, description, node, collection, selection, signal, requestContext, reuseVerifiedLocalSearch } = scope;
        const pin = professionalSelection(selection);
        const collectionId = pin && localSourceId(pin[0]) || collection.id;
        if (!granted(collection.id, requestContext) || !granted(collectionId, requestContext)) return { denied: true };
        const sourceCollection = registeredCollection(collectionId);
        if (!sourceCollection) return { denied: true };
        const skillSource = 'collection:' + collectionId;
        const toEntry = ({ manifest, hash }) => ({ ...manifest, hash, id: manifest.skillId, source: skillSource });
        let entries, inventoryComplete, occupied, snapshot;
        if (pin && pin[0] === skillSource) {
          const selected = binding.store.readActive(collectionId, pin[1]);
          entries = selected?.manifest.kind === 'professional' ? [toEntry(selected)] : [];
          inventoryComplete = false;
          occupied = !!selected;
        } else {
          // Filter before limiting: unrelated Workflow assets do not consume
          // the Professional inventory; possible name/ID collisions still count.
          snapshot = binding.store.readCollectionMetadata(collectionId, {
            limit: 10001, includeProfessionalDescription: true, professionalNeedId: id
          });
          if (!snapshot) return { complete: false, matches: [] };
          inventoryComplete = snapshot.skills.length < 10001;
          occupied = snapshot.collection.name === id || snapshot.skills.some(({ manifest }) =>
            manifest.skillId === id || manifest.name === id) || !!binding.store.readLatestProfessionalVersion(collectionId, id);
          entries = snapshot.skills.filter(({ manifest }) => manifest.kind === 'professional').map(toEntry);
        }
        const search = () => matchProfessionalCandidates({ id, description, node }, entries, { ...scope, inventoryComplete, occupied,
          readCandidate(entry) {
            const candidate = binding.store.readActive(collectionId, entry.id);
            return candidate?.hash === entry.hash ? candidate : null;
          },
          async verifyApplicability(need, candidate, entry) {
            signal?.throwIfAborted();
            return dependencies.confirmProfessionalSkill ? await dependencies.confirmProfessionalSkill({ need, candidate,
              item: { ...entry, path: `${sourceCollection.directory}/skills/${entry.name}/SKILL.md` } }) :
              await scope.verifyApplicability(need, candidate);
          }
        });
        // Fresh collection authorization and inventory remain the authority for every lookup.
        if (!pin && inventoryComplete && !dependencies.confirmProfessionalSkill && reuseVerifiedLocalSearch) {
          return reuseVerifiedLocalSearch(authorIdentity([snapshot, occupied]), search);
        }
        return search();
      }
    };
    const professionalSkillCatalog = {
      collection: localProfessionalSkills.collection,
      async search(scope) {
        const { reuseVerifiedLocalSearch: _reuseVerifiedLocalSearch, ...externalScope } = scope;
        const pin = professionalSelection(scope.selection);
        // A selected owned pin is resolved only through its authority, never
        // through an external catalog returning a stale copy.
        if (pin && ownedCollection(localSourceId(pin[0]))) return localProfessionalSkills.search(scope);
        const results = [];
        async function search(catalog, external = false) {
          if (!catalog) return;
          scope.signal?.throwIfAborted();
          try {
            let result = await catalog.search(catalog === localProfessionalSkills ? scope : externalScope);
            if (external && Array.isArray(result?.matches)) {
              result = { ...result, matches: result.matches.filter(match => !ownedCollection(localSourceId(match.source))) };
            }
            results.push(result);
          } catch (error) {
            if (scope.signal?.aborted || error?.code === 'FKA_SCOPE_DENIED') throw error;
            results.push({ complete: false, matches: [] });
          }
        }
        if (!pin) await search(localProfessionalSkills);
        if (!pin || pin[0].startsWith('codex-skill:')) {
          await search(nativeSkills);
          // An explicit native pin must not escape a denial by its source.
          if (pin && results[0]?.denied === true) return results[0];
        }
        await search(dependencies.professionalSkillCatalog, true);
        return mergeProfessionalSearchResults(results);
      }
    };
    async function resolveApprovedSkill(pin, scope) {
      if (pin.source?.startsWith('codex-skill:')) {
        const local = await nativeSkills?.resolveExact(pin, scope);
        if (local && local.status !== 'unavailable') return local.value ?? null;
      }
      const sourceId = localSourceId(pin.source);
      if (ownedCollection(sourceId)) {
        if (!granted(scope.collectionId, scope.requestContext) || !granted(sourceId, scope.requestContext)) return null;
        const candidate = binding.store.readProfessionalVersion(sourceId, pin.id, pin.version);
        return candidate && { source: pin.source, authorized: true, candidate };
      }
      return dependencies.resolveRunProfessionalSkill?.(pin, scope);
    }
    const discoveryBinding = nativeSkills?.discovery ?? dependencies.discovery;
    authorHost = await createWorkflowAuthorHost({ namespace, storageFile: storeFile, collectionIds, hostProfile,
      hostExecutionContracts: dependencies.hostExecutionContracts,
      discovery: discoveryBinding,
      capabilityGraph: dependencies.capabilityGraph ?? localGraph?.registry,
      discoverCapabilities: dependencies.discoverCapabilities ?? (dependencies.capabilityGraph ? undefined : localGraph?.discoverAuthor),
      resolveCapabilityGraphContext: dependencies.resolveCapabilityGraphContext,
      initialCapabilityIds: dependencies.initialCapabilityIds,
      initialDocuments: dependencies.initialDocuments,
      readDocumentUrl: dependencies.readDocumentUrl ?? localGraph?.readDocumentUrl,
      readHistoricalDocument: dependencies.readHistoricalDocument,
      defaults: { project: workspaceId, executionMode: 'standard', includeSource: false }, useNodeOptionsForNewDrafts: true, capacity,
      professionalSkillCatalog,
      async resolveProfessionalSkill(pin, scope) {
        assertGranted(scope.collectionId, scope.requestContext);
        const requested = { ...pin, source: pin.source ?? 'collection:' + scope.collectionId };
        const exact = await resolveTrustedProfessionalPin(binding.store, requested, { collectionId: scope.collectionId, resolve: resolveApprovedSkill, scope });
        if (!exact) {
          if (ownedCollection(localSourceId(requested.source)) || requested.source.startsWith('codex-skill:')) return null;
          return dependencies.resolveProfessionalSkill?.(pin, scope);
        }
        const text = exact.files['SKILL.md'];
        if (requested.source.startsWith('codex-skill:') && text.length > 24000) return null;
        return { id: exact.logicalId, version: exact.resolvedVersion, digest: exact.digest, source: exact.source, approved: true,
          ...(requested.source.startsWith('codex-skill:') ? { reviewMaterial: { text, contentHash: artifactDigest(text) } } : {}) };
      },
      budgetPolicy: { durationMs: config.authorTurnDurationMs, maxRequests: 8,
        // The internal compile port returns a candidate with Program, Mermaid and GraphSnapshot.
        maxResponseBytes: localModelResponseBytes, ...config.budgetPolicy },
      documentBudgetPolicy: { maxRequests: config.budgetPolicy?.maxRequests ?? 168,
        maxBytes: config.budgetPolicy?.maxBytes ?? 48 * 1024 * 1024, ...config.documentBudgetPolicy },
      execution: model.execution,
      resolveImportSource({ sourceRef }) {
        const source = trustedImport(sourceRef);
        return source && { candidate: source.candidate, sourceRef, issuer: sourceIssuer(source) };
      },
      authorization: {
        resolveApplicableSafetyPolicies: () => [],
        observeReview: model.observeReview,
        verifyProfessionalPublication: dependencies.verifyProfessionalPublication,
        async authorize({ action, collectionId: target, requestContext, approvalRef, publicationId, draftId, signal, plan, planHash }) {
          if (!granted(target, requestContext) || authorIdentity(requestContext) !== authorIdentity(context)) return false;
          if (action === 'collection-plan') {
            if (target === collectionId && approvalRef === bootstrap && authorIdentity(plan) === authorIdentity(collectionPlan)) return true;
            if (!plan || plan.sourceId && !granted(plan.sourceId, requestContext)) return false;
            const approved = await dependencies.authorizeCollectionPlan?.({ plan, planHash, approvalRef, collectionId: target, requestContext, signal }) === true;
            if (!approved) return false;
            const operationKind = projectionKind(plan.operation);
            if (operationKind && nativeEnabled && nativeAdapter) {
              const verified = verifiedCollectionPlan(plan);
              const previous = binding.store.readCollectionMetadata(target, { limit: 10001 });
              if (!previous || authorIdentity(previous) !== verified.plan.expectedSnapshotHash) return false;
              const existing = get('native-rename-intent:' + target);
              if (existing?.planHash === verified.planHash && existing.approvalRef === approvalRef &&
                  existing.previousSnapshotHash === verified.plan.expectedSnapshotHash &&
                  ['authorized', 'applied', 'pending', 'active'].includes(existing.status)) return true;
              const previousMapping = await nativeAdapter.discovery.readMapping({ namespace, collectionId: target, requestContext, signal });
              if (authorIdentity(binding.store.readCollectionMetadata(target, { limit: 10001 })) !== verified.plan.expectedSnapshotHash) return false;
              const currentSnapshot = binding.store.readCollection(target);
              if (!currentSnapshot) return false;
              const projectedSnapshot = { ...currentSnapshot, collection: verified.plan.destination };
              const snapshotHash = authorIdentity({ ...previous, collection: verified.plan.destination });
              const prefix = plan.operation === 'rename' ? 'rename-' : 'root-';
              const projectionId = prefix + artifactDigest(JSON.stringify([namespace, target, verified.planHash, approvalRef])).slice(7, 39);
              const operationId = randomUUID();
              const plannedGeneration = planCollectionGeneration(projectedSnapshot, nativeRoot, { namespace,
                operationKind, projectionId, operationId, generationId: randomUUID(), snapshotHash });
              saveNativeRename({ schemaVersion: 1, status: 'authorized', collectionId: target, namespace,
                plan: verified.plan, planHash: verified.planHash, approvalRef,
                previousSnapshotHash: verified.plan.expectedSnapshotHash, snapshotHash, previousMapping: previousMapping ?? null,
                projectionId, operationId, plannedGeneration }, true);
            }
            return true;
          }
          if (action === 'flowkit_apply_collection_plan' || action === 'skills/list') return true;
          if (!registeredCollection(target)) return false;
          if (action === 'advance-commit' || action === 'approve') await reauthorizeDraftSources(draftId, requestContext, signal, target);
          if (action !== 'publish') return true;
          const record = approval(approvalRef);
          if (record?.confirmed !== true || record.publicationId !== publicationId || record.draftId !== draftId) return false;
          const draft = await authorHost.readDraft({ draftId }, requestContext, signal);
          if (!draft.savedReceipt) await reauthorizeDraftSources(draftId, requestContext, signal, target);
          return draft.savedReceipt?.publicationId === publicationId || trustedDraft(draft);
        },
        verifyApproval({ approvalRef, draftId, candidateHash, reviewRef, previousHash, contentHash }) {
          const record = approval(approvalRef);
          const approved = record?.draftId === draftId && record.candidateHash === candidateHash &&
            record.reviewRef === reviewRef && record.previousHash === previousHash && record.contentHash === contentHash;
          return { approved, subjectId: context.principalId, approvalId: approvalRef };
        },
        async verifySettlement({ evidenceRef, draftId, turnId, attemptId, decision, resultHash, reservations, requestContext, signal }) {
          const proof = recoveryProofs.get(evidenceRef);
          if (!proof || proof.draftId !== draftId || proof.turnId !== turnId || proof.attemptId !== attemptId ||
              proof.decision !== decision || proof.resultHash !== resultHash) return;
          if (decision === 'confirm-result') {
            const draft = await authorHost.readDraft({ draftId }, requestContext, signal);
            await reauthorizeDraftSources(draftId, requestContext, signal, draft.collectionId);
          }
          const noEffect = Object.values(reservations).every(item => item.sideEffect === 'read' && item.sideEffectStatus === 'none');
          if (decision === 'confirm-no-effect' && !noEffect) return;
          return { verified: true, physicalDone: true, noEffect, draftId, turnId, attemptId, evidenceRef, resultHash };
        },
        verifyImport({ sourceRef, sourceHash, issuer }) {
          const source = trustedImport(sourceRef);
          return !!source && source.candidate.hash === sourceHash && sourceIssuer(source) === issuer;
        }
      }
    });
    binding = authorHost.createMcpOptions(context, { defaultCollectionId: hostDefaultCollectionId ?? collectionId,
      resolveAuthoringInput: dependencies.resolveAuthoringInput, resolveCollectionPlan: dependencies.resolveCollectionPlan,
      resolveProfessionalPublication: dependencies.resolveProfessionalPublication });
    if (!binding.store.readCollectionMetadata(collectionId)) {
      try { await binding.applyCollectionPlan(collectionPlan, bootstrap, context); }
      catch (error) { if (!binding.store.readCollectionMetadata(collectionId)) throw error; }
    }
    if (!dependencies.resolveCollectionPlan && collectionIds.some(id => !registeredCollection(id))) {
      throw new Error('Host grants include an unregistered collection without an approved plan binding');
    }
    // Withdraw only our exact owned links before admitting any HTTP caller.
    // No approved version or immutable generation is deleted.
    await reconcileNative();
    await resumeNativeRenameProjections();
    if (nativeSkills && dependencies.resolveCollectionPlan) {
      const apply = binding.applyCollectionPlan;
      binding = { ...binding, async applyCollectionPlan(plan, approvalRef, requestContext, signal) {
        const verified = verifiedCollectionPlan(plan);
        const id = verified.plan.destination.id;
        if (projectionKind(verified.plan.operation)) {
          assertGranted(id, requestContext ?? context);
          const prior = get('native-rename-intent:' + id);
          const replay = prior?.planHash === verified.planHash && prior.approvalRef === approvalRef && previouslyAppliedNativeRename(prior)
            ? prior : historicalNativeRename(id, verified.planHash, approvalRef);
          if (replay) {
            await confirmNativeRename(replay, requestContext ?? context, signal);
            return replay.plan.destination;
          }
        }
        const saved = await apply(plan, approvalRef, requestContext, signal);
        if (projectionKind(verified.plan.operation) && nativeEnabled) {
          const intent = get('native-rename-intent:' + id);
          try {
            if (!intent || intent.planHash !== verified.planHash || intent.approvalRef !== approvalRef) {
              throw new Error('The approved Native collection change is unavailable');
            }
            intent.status = 'applied';
            saveNativeRename(intent);
            await reconcileNative([id]);
            await confirmNativeRename(intent, requestContext ?? context, signal);
          } catch (error) {
            if (['FKA_DISCOVERY_SUPERSEDED', 'FKA_DISCOVERY_PENDING'].includes(error.code)) throw error;
            const status = intent?.planHash === verified.planHash && intent.approvalRef === approvalRef && staleNativeRename(intent)
              ? supersedeNativeRename(intent).status : 'pending';
            throw nativeRenameError(status, error);
          }
        }
        return saved;
      } };
    }

    const readDraft = async (draftId, candidateHash, signal, requestContext = context, expectedCollectionId) => {
      const draft = await authorHost.readDraft({ draftId }, requestContext, signal);
      if (expectedCollectionId !== undefined && draft.collectionId !== expectedCollectionId) throw new Error('Draft belongs to another collection');
      if (withheld(draft.status) || draft.candidate?.hash !== candidateHash) throw new Error('候选已变更，请打开当前版本。');
      return draft;
    };
    function recoveryAttempt(draft) {
      if (draft.status === 'reconciliation-required') {
        return draft.recoveryRef ?? draft.stageRecovery ?? (draft.physicalOutstanding.length === 1 ? draft.physicalOutstanding[0] : undefined);
      }
      if (['failed', 'needs-revision', 'needs-clarification', 'cancelled'].includes(draft.status)) return draft.stageRecovery;
    }

    async function recover({ draftId, expectedStateVersion }, requestContext, signal) {
      const draft = await authorHost.readDraft({ draftId }, requestContext, signal);
      const attempt = recoveryAttempt(draft);
      if ((!attempt && draft.status !== 'reconciliation-required') || attempt?.settled) return draft;
      if (!attempt) throw new Error('没有可由本机服务核验的恢复记录，请由 Host 对账。');
      const evidenceRef = randomUUID();
      const resultHash = attempt.resultHash ?? null;
      const decision = resultHash ? 'confirm-result' : 'confirm-no-effect';
      if (attempt.stage) await reauthorizeDraftSources(draftId, requestContext, signal, draft.collectionId);
      recoveryProofs.set(evidenceRef, { draftId, ...attempt, decision, resultHash });
      try {
        await authorHost.settleTurn({ draftId, turnId: attempt.turnId, decision, evidenceRef, expectedStateVersion }, requestContext, signal);
      } finally { recoveryProofs.delete(evidenceRef); }
      return authorHost.readDraft({ draftId }, requestContext, signal);
    }
    const previewUrl = (draft, operation, layoutRevision) => origin + '/preview/' + seal('preview',
      { draftId: draft.id, candidateHash: draft.candidate.hash, ...(operation ? { operation } : {}),
        ...(layoutRevision ? { layoutRevision } : {}) });
    const layoutConflict = () => Object.assign(new Error('布局版本已变更，请先打开当前预览。'), { code: 'FKA_LAYOUT_CONFLICT' });
    async function relayoutCandidate({ collectionId: targetCollectionId, draftId, candidateHash, expectedLayoutRevision, requestId }, requestContext, signal) {
      let draft = await readDraft(draftId, candidateHash, signal, requestContext, targetCollectionId);
      if (draft.collectionId !== targetCollectionId) throw new Error('Relayout belongs to another collection');
      if (!draft.savedReceipt && !trustedDraft(draft)) throw new Error(untrustedReason);
      const selectionKey = selectedLayoutKey(candidateHash), operationKey = journalKey('relayout', requestContext, targetCollectionId, requestId);
      const target = { draftId, candidateHash, expectedLayoutRevision };
      const assertBinding = row => {
        if (row && authorIdentity(row.target) !== authorIdentity(target)) throw layoutConflict();
      };
      const presentResult = result => ({ ...result, candidateHash,
        previewUrl: previewUrl(draft, undefined, result.layoutRevision) });
      let operation = get(operationKey);
      assertBinding(operation);
      if (operation?.result) return presentResult(operation.result);
      if (!get(selectionKey) || layoutRevisionOf(candidateHash) !== expectedLayoutRevision) throw layoutConflict();
      operation = insert(operationKey, { target });
      assertBinding(operation);
      const graph = checkCandidate(draft.candidate);
      const key = 'relayout-result:' + viewerHash + ':' + layoutContractHash + ':' +
        artifactDigest(operationKey.startsWith('relayout-v2:') ? operationKey : requestId);
      const planned = await waitForLayout(key, graph, AbortSignal.any([layoutAbort.signal, AbortSignal.timeout(240_000)]));
      draft = await readDraft(draftId, candidateHash, signal, requestContext, targetCollectionId);
      if (!draft.savedReceipt && !trustedDraft(draft)) throw new Error(untrustedReason);
      if (layoutAbort.signal.aborted) throw new Error('布局服务已停止。');
      data.exec('BEGIN IMMEDIATE');
      let result;
      try {
        operation = get(operationKey);
        assertBinding(operation);
        result = operation.result;
        if (!result) {
          if (layoutRevisionOf(candidateHash) !== expectedLayoutRevision) throw layoutConflict();
          if (planned.layout) {
            const revision = artifactDigest(JSON.stringify(['relayout-v1', target, requestId, planned.layoutHash]));
            put(selectionKey, { source: 'model', key, revision });
            result = { status: 'relayout-complete', layoutRevision: revision, layoutHash: planned.layoutHash };
          } else {
            result = { status: 'relayout-failed', layoutRevision: expectedLayoutRevision, reason: planned.reason };
          }
          put(operationKey, { target, result });
        }
        data.exec('COMMIT');
      } catch (error) {
        data.exec('ROLLBACK');
        throw error;
      }
      return presentResult(result);
    }
    const publicReview = review => ({ qualified: review.receipt?.qualified === true,
      findings: review.rejection?.findings?.map(({ message, nodeIds }) => ({ message, nodeIds })) ?? [],
      ...(review.receipt?.document ? { document: { sourceIdentity: review.receipt.document.sourceIdentity,
        graphDigest: review.receipt.document.graphDigest, sections: review.receipt.document.sections.length } } : {}),
      ...(review.receipt?.reviewRef ? { reviewRef: review.receipt.reviewRef } : {}) });

    async function exportCandidate({ collectionId, draftId, candidateHash, layoutRevision, exportReceipt }, requestContext, signal) {
      const draft = await readDraft(draftId, candidateHash, signal, requestContext, collectionId);
      if (!draft.savedReceipt) await reauthorizeDraftSources(draftId, requestContext, signal, collectionId);
      if (!draft.savedReceipt && !trustedDraft(draft)) throw new Error(untrustedReason);
      async function issue(receipt, record) {
        const { directory, hashes, layoutRevision } = record;
        let signed = record.signed;
        if (signed === undefined) {
          // Older receipts predate delivery metadata. Use the original bytes,
          // since eligibility under today's rules cannot attest an old export.
          const files = Object.fromEntries(await Promise.all(deliveryNames.map(async name =>
            [name, await readFile(path.join(directory, name), 'utf8')])));
          if (deliveryNames.some(name => artifactDigest(files[name]) !== hashes[name])) {
            throw Object.assign(new Error('Export files are unavailable'), { code: 'FKA_EXPORT_FILES_UNAVAILABLE' });
          }
          const observed = readPortableExport(files, exportTrust());
          signed = observed.untrusted === true;
        }
        const { manifest } = draft.candidate;
        const delivery = { format: 'three-files', signature: signed ? 'signed' : 'unsigned',
          import: signed ? 'trusted-signer-and-approval-required' : 'unavailable',
          execution: 'authorized-host-required',
          runtimeRequirements: {
            professionalSkills: manifest.professionalSkills.length,
            referencedFiles: Object.keys(draft.candidate.files).filter(name => name.startsWith('references/')).length,
            executionContracts: manifest.nodeExecutionContracts?.length ?? 0, safetyPolicies: manifest.safetyPolicies?.length ?? 0
          }, reviewDocuments: manifest.documents?.length ?? 0 };
        put('export-source:' + authorIdentity(hashes), { draftId, candidateHash });
        for (const name of deliveryNames) insert('export-member:' + name + ':' + hashes[name], receipt);
        const ref = seal('export', receipt);
        return { candidateHash, directory, exportReceipt: receipt, delivery, ...(layoutRevision ? { layoutRevision } : {}),
          files: deliveryNames.map(name => ({ name, url: origin + '/exports/' + ref + '/' + name, sha256: hashes[name] })) };
      }
      const receiptForDraft = id => {
        const record = get('export:' + id);
        return record?.draftId === draftId && record.candidateHash === candidateHash &&
          record.directory === path.join(exportDir, id) ? record : undefined;
      };
      const available = record => record && deliveryMatches(record.directory, record.hashes);
      if (exportReceipt !== undefined) {
        if (layoutRevision !== undefined) throw new Error('请指定导出收据或布局版本其中之一。');
        const record = receiptForDraft(exportReceipt);
        if (!record) throw new Error('Exact export receipt or its original files are unavailable');
        if (!await available(record)) {
          throw Object.assign(new Error('Export files are unavailable'), { code: 'FKA_EXPORT_FILES_UNAVAILABLE' });
        }
        return issue(exportReceipt, record);
      }
      if (draft.approvalReceipt?.candidateHash !== candidateHash || !draft.reviewReceipt?.qualified ||
          !approval(draft.approvalReceipt.approvalRef)?.confirmed) throw new Error('请先在预览页确认当前候选。');
      const selected = get(selectedLayoutKey(candidateHash));
      const currentRevision = layoutRevisionOf(candidateHash);
      if (layoutRevision === undefined ? !!selected?.revision : layoutRevision !== currentRevision) throw layoutConflict();
      const layout = selectedLayout(candidateHash);
      const portable = canExportPortable(draft.candidate);
      const signer = portable ? exportKey.publicKey : null;
      const previousId = selected?.revision ? artifactDigest(JSON.stringify([
        'layout-export-v1', candidateHash, selected.revision, signer
      ])).slice(7) : signer ? artifactDigest(JSON.stringify(['portable-v1', candidateHash, signer])).slice(7) : candidateHash.slice(7);
      const previous = receiptForDraft(previousId);
      if ((layoutRevision === undefined || previous?.viewerHash === viewerHash) && await available(previous)) {
        return issue(previousId, previous);
      }
      const receiptId = artifactDigest(JSON.stringify(['layout-export-v2', draftId, candidateHash, currentRevision, signer])).slice(7);
      const existing = receiptForDraft(receiptId);
      if (await available(existing)) return issue(receiptId, existing);
      const directory = path.join(exportDir, receiptId);
      const files = publicDelivery(draft.candidate, portable ? exportKey : undefined, layout);
      const hashes = Object.fromEntries(deliveryNames.map(name => [name, artifactDigest(files[name])]));
      const record = insert('export:' + receiptId, { draftId, candidateHash, directory, hashes, viewerHash, signed: portable,
        layoutRevision: currentRevision });
      if (record.draftId !== draftId || record.candidateHash !== candidateHash || record.layoutRevision !== currentRevision ||
          record.viewerHash !== viewerHash || record.directory !== directory || authorIdentity(record.hashes) !== authorIdentity(hashes)) {
        throw new Error('Export receipt differs from the confirmed candidate and layout');
      }
      await commitDelivery(exportDir, directory, files, hashes);
      return issue(receiptId, record);
    }

    const resultFor = (status, candidate, extra = {}) => ({
      status, collectionId: candidate.manifest.collectionId,
      collectionName: registeredCollection(candidate.manifest.collectionId)?.name,
      workflowId: candidate.manifest.skillId,
      version: candidate.manifest.version, candidateHash: candidate.hash, ...extra
    });
    // The Author publication is the authoritative saved receipt. An add result
    // must not turn a readable approved version into a claim of native discovery.
    function savedAddResult(candidate, requestId, receipt, original) {
      const discovery = discoveryBinding ?
        (receipt?.discovery === 'not-required' ? 'pending' : receipt?.discovery ?? 'not-checked') : 'not-required';
      return resultFor(original ? (discovery === 'pending' ? 'saved_pending_discovery' : 'added') : 'already_added', candidate, {
        requestId, discovery,
        ...(receipt ? { publicationId: receipt.publicationId, draftId: receipt.draftId, previousHash: receipt.previousHash } : {})
      });
    }
    // Only an unbound already-added result may be cached. A bound draft has
    // an authoritative receipt, even when another request owns publication.
    // Older add receipts may have cached 'added' before discovery was confirmed.
    const completedAdd = operation => operation?.result && !operation.draftId;
    async function recoverSavedAdd(draft, operation, requestId, requestContext, signal) {
      let receipt = draft.savedReceipt;
      const original = receipt?.publicationId === operation.publicationId;
      const currentNative = nativeSkills && receipt?.discovery === 'active' &&
        receipt.generation && authorIdentity(binding.store.readCollectionMetadata(draft.collectionId, { limit: 10001 })) === receipt.generation.snapshotHash;
      if (original && discoveryBinding && (['pending', 'not-required'].includes(receipt.discovery) || currentNative) && trustedDraft(draft)) {
        // Publish replay already checks the exact fingerprint, current Host
        // authorization and frozen snapshot; never allocate a new publication.
        receipt = await authorHost.publish({ draftId: draft.id, candidateHash: draft.candidate.hash,
          previousHash: draft.previousHash, expectedStateVersion: draft.stateVersion, reviewRef: draft.reviewReceipt.reviewRef,
          approvalRef: draft.approvalReceipt.approvalRef, publicationId: operation.publicationId }, requestContext, signal);
      }
      return savedAddResult(draft.candidate, requestId, receipt, original);
    }
    const activeHash = draft => binding.store.readActive(draft.collectionId, draft.candidate.manifest.skillId)?.hash ?? null;
    const changedTargetReason = '接收端当前版本已变更，请重新发起添加并复审。';

    function compatible(candidate, targetCollectionId) {
      if (!candidate) return false;
      try {
        checkCandidate(candidate);
        return candidate.manifest.collectionId !== targetCollectionId && candidate.manifest.hostProfile.digest === hostProfile.digest &&
          (!ownedCollection(candidate.manifest.collectionId) || granted(candidate.manifest.collectionId));
      } catch { return false; }
    }

    async function add(input, requestContext, signal) {
      const { collectionId: targetCollectionId, requestId, sourceRef, candidateHash } = input;
      assertGranted(targetCollectionId, requestContext);
      const collectionId = targetCollectionId;
      const uploaded = get('upload:' + sourceRef);
      const firstParty = uploaded?.provenance ?? (!uploaded && candidateHash ? { draftId: sourceRef, candidateHash } : null);
      if (uploaded?.changed || (uploaded?.provenance && candidateHash && uploaded.provenance.candidateHash !== candidateHash) ||
          (uploaded?.portable && candidateHash && uploaded.candidate.hash !== candidateHash)) {
        return { requestId, status: 'conflict', reason: '导出文件与 FlowKit 来源记录不符。' };
      }
      const untrusted = uploaded?.untrusted || uploaded?.portable && !trustedExports.has(uploaded.exporterKey);
      const external = !firstParty && !untrusted && uploaded?.candidate;
      // Preserve the identity of previously admitted FlowKit add operations.
      // The literal describes the persisted operation, not a selectable route.
      const material = authorIdentity({ sourceRef, candidateHash: candidateHash ?? null, destination: 'flowkit', collectionId });
      const operationKey = journalKey('add', requestContext, targetCollectionId, requestId);
      const prior = get(operationKey);
      if (prior && prior.material !== material) return { requestId, status: 'conflict', reason: '该请求 ID 已关联其他来源或版本。' };
      if (completedAdd(prior)) return prior.result;
      if (!prior?.draftId && !firstParty && !compatible(external, collectionId)) return { requestId, status: 'rejected', reason: untrusted ?
        untrustedReason : '缺少当前 Host 可核验的兼容工作流候选。第三方独立插件由宿主自行安装。',
        ...(!uploaded ? { sourceUrl: origin + '/' } : {}) };
      // Denied cross-collection references cannot reserve an operation ID.
      const firstPartyDraft = firstParty && !prior?.draftId ?
        await readDraft(firstParty.draftId, firstParty.candidateHash, signal, requestContext, collectionId) : undefined;
      const operation = prior ?? insert(operationKey, { material, publicationId: 'flowkit-local-' + artifactDigest(operationKey).slice(7),
        input: { collectionId, requestId, sourceRef, ...(candidateHash === undefined ? {} : { candidateHash }) } });
      if (operation.material !== material) return { requestId, status: 'conflict', reason: '该请求 ID 已关联其他来源或版本。' };

      let draft;
      if (operation.draftId) draft = await readDraft(operation.draftId, operation.candidateHash, signal, requestContext, collectionId);
      else if (firstParty) draft = firstPartyDraft;
      else {
        const source = { candidate: external, exporterKey: uploaded.exporterKey ?? null };
        const issuer = sourceIssuer(source);
        const verifiedSourceRef = 'verified-' + authorIdentity([external.hash, issuer ?? null]).slice(7);
        const identity = authorIdentity([external.manifest.collectionId, external.manifest.skillId, collectionId]);
        const skillId = 'imported-' + identity.slice(7, 39);
        const incoming = rebindImportedCandidate(external, { collectionId, skillId, issuer });
        const installed = binding.store.readVersion(collectionId, skillId, incoming.hash) ??
          (issuer && binding.store.readVersion(collectionId, skillId, rebindImportedCandidate(external, { collectionId, skillId }).hash));
        if (installed) {
          const result = savedAddResult(installed, requestId, undefined, false);
          put(operationKey, { ...operation, result });
          return result;
        }
        const previous = binding.store.readActive(collectionId, skillId);
        if (previous && !sameSignedWorkflowOrigin(incoming.manifest.importedFrom, previous.manifest.importedFrom)) {
          return { requestId, status: 'conflict', reason: '无法核对当前版本与待添加版本来自同一签名来源。' };
        }
        if (previous && !isNewerWorkflowVersion(incoming.manifest.version, previous.manifest.version)) {
          return { requestId, status: 'conflict', reason: '同源更新必须使用比当前生效版本更高的新版本号。' };
        }
        insert('import:' + verifiedSourceRef, source);
        try {
          draft = await authorHost.start({ operation: 'import', collectionId,
            requestId: 'local-import-' + authorIdentity([collectionId, verifiedSourceRef, previous?.hash ?? null]).slice(7),
            goal: external.manifest.name, importSource: { sourceRef: verifiedSourceRef, mode: 'new-collection' }, target: { skillId },
            ...(previous ? { targetRef: { collectionId, skillId, baseVersion: previous.manifest.version,
              baseArtifactHash: previous.manifest.artifactHash } } : {}) }, requestContext, signal);
        } catch (error) {
          if (/conflict|author-target/.test(error.code + ' ' + error.reasonCode)) return { requestId, status: 'conflict', reason: changedTargetReason };
          throw error;
        }
      }
      const current = get(operationKey);
      if (completedAdd(current)) return current.result;
      if (current.draftId && (current.draftId !== draft.id || current.candidateHash !== draft.candidate.hash)) {
        return { requestId, status: 'conflict', reason: '添加请求已绑定其他候选，请使用新的请求 ID。' };
      }
      const bound = { ...current, draftId: draft.id, candidateHash: draft.candidate.hash };
      put(operationKey, bound);
      const existing = binding.store.readVersion(collectionId, draft.candidate.manifest.skillId, draft.candidate.hash);
      if (existing) {
        // The original publication remains authoritative; do not cache a
        // transient discovery status or overwrite a newer recovery receipt.
        return recoverSavedAdd(draft, operation, requestId, requestContext, signal);
      }
      if (!trustedDraft(draft)) return { requestId, status: 'rejected', reason: untrustedReason };
      if (activeHash(draft) !== draft.previousHash) return { requestId, status: 'conflict', reason: changedTargetReason };
      if (draft.operation === 'import' && draft.status === 'needs-review' && draft.stateVersion === 1) {
        draft = await authorHost.advanceTurn({ draftId: draft.id, expectedStateVersion: draft.stateVersion,
          turnId: 'review-' + draft.candidate.hash.slice(7), input: '核对外部候选定义、来源与接收端原版本。', kind: 'review-only',
          candidateHash: draft.candidate.hash }, requestContext);
      }
      const approvalRef = draft.approvalReceipt?.approvalRef;
      const proof = approval(approvalRef);
      if (!draft.reviewReceipt?.qualified) {
        return { requestId, status: 'needs_review', reason: '当前候选需要通过复审再确认添加。',
          draftId: draft.id, stateVersion: draft.stateVersion, candidateHash: draft.candidate.hash,
          review: publicReview({ receipt: draft.reviewReceipt, rejection: draft.reviewRejection }) };
      }
      if (proof?.publicationId !== operation.publicationId || proof.confirmed !== true) {
        return { requestId, status: 'rejected', reason: '请查看并确认将该版本加入目标集合。', confirmationUrl: previewUrl(draft, requestId) };
      }
      let receipt;
      try {
        receipt = await authorHost.publish({ draftId: draft.id, candidateHash: draft.candidate.hash, previousHash: draft.previousHash,
          expectedStateVersion: draft.stateVersion, reviewRef: draft.reviewReceipt.reviewRef, approvalRef, publicationId: operation.publicationId }, requestContext, signal);
      } catch (error) {
        if (/conflict|UNIQUE/i.test(error.code + ' ' + error.message)) return { requestId, status: 'conflict', reason: '同一目标版本正在变更或内容冲突。' };
        throw error;
      }
      const saved = binding.store.readVersion(collectionId, draft.candidate.manifest.skillId, receipt.candidateHash);
      if (!saved || receipt.status !== 'saved' || receipt.publicationId !== operation.publicationId) {
        throw new Error('Original publication receipt or saved version is unavailable; reconcile the exact operation');
      }
      return savedAddResult(saved, requestId, receipt, true);
    }

    function present(draft) {
      const attempt = recoveryAttempt(draft);
      return { id: draft.id, draftId: draft.id, stateVersion: draft.stateVersion, status: draft.status,
        collectionId: draft.collectionId, previousHash: draft.previousHash, questions: draft.questions,
        ...(draft.physicalOutstanding.length ? { physicalOutstanding: draft.physicalOutstanding } : {}),
        ...(draft.pendingTurnIds?.length ? { pendingTurnIds: draft.pendingTurnIds } : {}),
        diagnostics: draft.diagnostics?.map(authorDiagnostic),
        ...(draft.intentObservation ? { intentObservation: draft.intentObservation } : {}),
        ...(draft.clarificationResults ? { clarificationResults: draft.clarificationResults } : {}),
        ...(draft.localAnswer ? { localAnswer: draft.localAnswer } : {}),
        review: publicReview({ receipt: draft.reviewReceipt, rejection: draft.reviewRejection }),
        ...(draft.documentProgress ? { documentProgress: draft.documentProgress } : {}),
        ...(attempt ? { recovery: { tool: 'flowkit_recover_workflow', turnId: attempt.turnId,
          ...(attempt.stage ? { stage: attempt.stage, planHash: attempt.planHash, candidateHash: attempt.candidateHash,
            settled: attempt.settled, retryRef: attempt.retryRef } : {}) } } : {}),
        ...(draft.plan?.planHash ? { planHash: draft.plan.planHash } : {}),
        ...(draft.candidate ? { candidate: { name: draft.candidate.manifest.name, version: draft.candidate.manifest.version,
          candidateHash: draft.candidate.hash, previewUrl: previewUrl(draft), layoutRevision: layoutRevisionOf(draft.candidate.hash),
          layoutSource: get(selectedLayoutKey(draft.candidate.hash))?.source ?? 'pending',
          ...(draft.candidate.manifest.professionalSkills.length ? { requiredProfessionalSkills: draft.candidate.manifest.professionalSkills } : {}),
          requiredCapabilities: draft.candidate.manifest.workflowDefinition?.nodes?.flatMap(node => [node.action ?? node.verifier].filter(Boolean)) } } : {}) };
    }

    // Once this owner has admitted multiple scopes, an unscoped historical
    // run reference is ambiguous even after a later grant is revoked.
    if (collectionIds.length > 1) put('multi-collection-admitted', true);
    const resolveRunBinding = async runId => {
      if (typeof runId !== 'string' || !runId || runId.length>256) return null;
      const view = await dependencies.resolveRunViewer?.({ runId, requestContext: context });
      if (view?.ref?.runId !== runId) return null;
      const id = view.ref.collectionId;
      if (!id) return get('multi-collection-admitted') ? null : view;
      // Local approval-store scopes must respect current local grants.
      // Externally owned, explicitly scoped Runs retain the trusted Host's
      // independent Viewer authority and exact candidate/approval checks.
      return ownedCollection(id) && !granted(id) ? null : view;
    };
    const bindWorkflowExecution = (execute, interactiveOnly = false) => typeof execute === 'function' && (async scope => {
      const candidate = binding.store.readVersion(scope.collectionId, scope.skillId, scope.candidateHash);
      if (!candidate) throw new Error('No approved Workflow Skill at the requested identity');
      const graph=checkCandidate(candidate);
      if (interactiveOnly && graph.mode === 'standard') throw new Error('An approved Interactive Workflow Skill is required');
      const result=await execute(scope, { candidate, store: binding.store,
        resolveProfessionalSkill: (pin, executionScope) => resolveApprovedSkill(pin, { ...executionScope,
          collectionId: scope.collectionId, requestContext: scope.requestContext }) });
      if (graph.mode==='standard' || !result?.runId || !dependencies.resolveRunViewer) return result;
      try {
        const view=await resolveRunBinding(result.runId);
        if (!view || view.standardTrace || view.ref.artifactHash!==graph.artifactHash ||
          view.ref.graphDigest!==graph.graphDigest || (view.ref.candidateHash || view.candidate) &&
          (view.ref.candidateHash!==candidate.hash || view.ref.collectionId!==scope.collectionId ||
            view.candidate?.hash!==candidate.hash || view.candidate?.manifest?.collectionId!==scope.collectionId)) return result;
        await view.auth.readRunView(view.ref,view.options);
        return {...result,runUrl:origin+'/runs/'+encodeURIComponent(result.runId)};
      } catch {
        // Viewer binding is optional. Execution has already returned a Run.
        return result;
      }
    });
    const runWorkflow = bindWorkflowExecution(dependencies.runWorkflow);
    const resumeWorkflow = bindWorkflowExecution(dependencies.resumeWorkflow, true);
    const mcp = createFlowkitHttpHandler(req => exact(req.headers.authorization, 'Bearer ' + credential) ?
      { ...binding, ...(runWorkflow ? { runWorkflow } : {}), ...(resumeWorkflow ? { resumeWorkflow } : {}),
        workflowUi: { review: publicReview, export: exportCandidate, add, recover, present, authoringMaterials,
        ...(dependencies.matchCapability && dependencies.capabilityGraph ? { matchCapability: dependencies.matchCapability } : {}),
        ...(localGraph ? { matchCapability: async ({ collectionId, goal }, requestContext, signal) => {
          const shared = signal ? AbortSignal.any([signal, layoutAbort.signal]) : layoutAbort.signal;
          const hostBindings = { runWorkflow: Boolean(runWorkflow), resumeWorkflow: Boolean(resumeWorkflow) };
          const supplied = await during(shared, () => dependencies.resolveCapabilityGraphContext?.({ collectionId, requestContext, signal: shared }));
          const context = { ...supplied, facts: { ...supplied?.facts,
            flowkitRunBinding: hostBindings.runWorkflow, flowkitResumeBinding: hostBindings.resumeWorkflow } };
          const discovery = await localGraph.match(goal, { context, signal: shared, request: (body, { signal: selected }) =>
            runLocalModel(() => model.execution.request(body, { signal: selected }), selected) });
          return { ...discovery, hostBindings };
        } } : {}),
        ...(model.planDesign ? { design: createDesign, cancelDesign } : {}),
        ...(model.planLayout ? { relayout: relayoutCandidate } : {}) } } : null);

    async function web(req, res) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'same-origin');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin)) {
        return json(res, 403, { error: 'Only the configured loopback origin is allowed' });
      }
      const url = new URL(req.url, origin);
      if (url.pathname === mcpPath) {
        // Local MCP is stateless. Codex may keep a socket idle while the user reviews an export.
        res.setHeader('Connection', 'close');
        return mcp(req, res);
      }
      const [, route, ref, action] = url.pathname.split('/');
      if (route === 'operator' && req.method === 'GET' && !bootstrapUsed && exact(ref, bootstrap)) {
        bootstrapUsed = true;
        res.writeHead(303, { Location: '/', 'Set-Cookie': operatorCookie + '=' + seal('operator', workspaceId) + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400' });
        return res.end();
      }
      if (url.pathname === '/' && req.method === 'GET' && operator(req)) {
        return html(res, sourcePanel);
      }
      if (route==='runs' && ref && action==='fork' && url.pathname==='/runs/'+ref+'/fork' &&
          dependencies.forkRun && dependencies.resolveRunViewer && ['GET','POST'].includes(req.method)) {
        if (!operator(req) || (req.method==='POST' && req.headers.origin!==origin)) {
          return json(res,403,{error:'需要本机操作员授权。'});
        }
        try {
          const runId=decodeURIComponent(ref);
          const view=await resolveRunBinding(runId);
          if (!view || view.standardTrace) return json(res,404,{error:'找不到可复跑的运行。'});
          await view.auth.readRunView(view.ref,view.options);
          if (req.method==='GET') {
            const before=url.searchParams.get('beforeRevision');
            return json(res,200,await listInteractiveForkPoints({ref:view.ref,nodeId:url.searchParams.get('nodeId'),
              ...(before===null?{}:{beforeRevision:Number(before)})},{...view.options,auth:view.auth}));
          }
          const input=JSON.parse(await readBody(req,4096));
          if (!input || Object.keys(input).length!==4 || !Number.isSafeInteger(input.revision) || input.revision<0 ||
              !Number.isSafeInteger(input.entryRevision) || input.entryRevision<0 || input.entryRevision>input.revision ||
              typeof input.startKey!=='string' || !/^[a-zA-Z0-9_.:@-]{1,128}$/.test(input.startKey) ||
              typeof input.redoWrites!=='boolean') return json(res,400,{error:'复跑请求不合法。'});
          const {revision,entryRevision,startKey,redoWrites}=input;
          const result=await dependencies.forkRun({source:view.ref,revision,entryRevision,startKey,redoWrites},{view,requestContext:context});
          if (!result?.runId || result.runId===runId) throw new Error('Host did not return a distinct Run');
          let runUrl=null;
          try {
            const next=await resolveRunBinding(result.runId);
            if (next?.ref.artifactHash===view.ref.artifactHash && next.ref.graphDigest===view.ref.graphDigest &&
                next.ref.candidateHash===view.ref.candidateHash && next.ref.collectionId===view.ref.collectionId &&
                next.ref.approvalRef===view.ref.approvalRef) {
              await next.auth.readRunView(next.ref,next.options);
              runUrl=origin+'/runs/'+encodeURIComponent(result.runId);
            }
          } catch { /* A launched Run remains valid even if its viewer is temporarily unavailable. */ }
          return json(res,200,{runId:result.runId,status:result.status,runUrl});
        } catch(error) {
          if (['FK_I_HOST_DENIED','FK_I_PROGRAM_MISMATCH'].includes(error?.code)) return json(res,403,{error:'宿主未授权复跑。'});
          if (['FK_I_FORK_UNAVAILABLE','FK_I_START_CONFLICT'].includes(error?.code)) return json(res,409,{error:'复跑点当前不可用。'});
          if (error instanceof SyntaxError || error?.code==='FK_I_INVALID_TRANSITION') return json(res,400,{error:'复跑请求不合法。'});
          return json(res,503,{error:'暂时无法发起复跑。'});
        }
      }
      if (route==='runs' && ref && ['artifacts','artifact-content'].includes(action) &&
        url.pathname==='/runs/'+ref+'/'+action && req.method==='GET' && dependencies.resolveRunViewer) {
        if (!operator(req)) return json(res,403,{error:'请先建立本机操作员会话。'});
        const runId=decodeURIComponent(ref);
        const signal=AbortSignal.timeout(resourceReadTimeoutMs);
        try {
          const view=await resolveRunBinding(runId);
          if (!view || view.standardTrace) return json(res,404,{error:'运行或产物不可用。'});
          const options={...view.options,signal};
          if (action==='artifacts') {
            const after=Number(url.searchParams.get('after')??0);
            return json(res,200,await workflowRunArtifacts({...view,options,after}));
          }
          const artifactId=url.searchParams.get('artifactId'), versionId=url.searchParams.get('versionId');
          const audience=dependencies.readArtifactContent;
          if (typeof audience!=='function') return json(res,404,{error:'宿主未提供正文。'});
          const content=await view.auth.readRunArtifactContent({ref:view.ref,artifactId,versionId},options,
            version=>audience({...version,requestContext:context}));
          return content?json(res,200,content):json(res,404,{error:'该版本没有可阅读正文。'});
        } catch (error) {
          if (error.code==='FK_I_INVALID_OPERATION') return json(res,400,{error:'产物标识或分页位置不合法。'});
          if (error.code==='FK_I_ARTIFACT_CONTENT_INVALID') return json(res,409,{error:'正文与登记版本不符，无法打开。'});
          if (['FK_I_HOST_DENIED','FK_I_PROGRAM_MISMATCH','FK_I_BINDING_MISSING'].includes(error.code)) {
            return json(res,404,{error:'运行或产物不可用。'});
          }
          return json(res,503,{error:'暂时无法读取产物。'});
        }
      }
      if (route === 'runs' && ref && (!action || action==='progress') && req.method === 'GET' && dependencies.resolveRunViewer) {
        if (!operator(req)) return json(res, 403, { error: '请先建立本机操作员会话。' });
        const runId = decodeURIComponent(ref);
        const progress=action==='progress';
        const afterRevision=url.searchParams.has('afterRevision') ? Number(url.searchParams.get('afterRevision')) : undefined;
        const artifactAfter = Number(url.searchParams.get('artifactAfter') ?? 0);
        if (url.pathname !== '/runs/' + ref + (progress?'/progress':'') || !runId || runId.length>256 ||
            (afterRevision!==undefined && (!Number.isSafeInteger(afterRevision) || afterRevision< -1)) ||
            (progress && url.searchParams.has('artifactAfter')) ||
            !Number.isSafeInteger(artifactAfter) || artifactAfter < 0) {
          return json(res, 400, { error: '运行标识或分页位置不合法。' });
        }
        try {
          const view=await resolveRunBinding(runId);
          if (!view) return json(res, 404, { error: '找不到可查看的运行。' });
          if (view.standardTrace) {
            if (progress || (afterRevision??-1)!==-1 || artifactAfter!==0) return json(res,400,{error:'单次调用记录没有持久分页。'});
            return html(res,await workflowTracePage({...view,requestContext:context}));
          }
          if (progress) return json(res,200,await workflowRunProgress({...view,afterRevision}));
          return html(res,await workflowRunPage({...view,requestContext:context,afterRevision,artifactAfter,
            forkEnabled:typeof dependencies.forkRun==='function',
            artifactContentEnabled:typeof dependencies.readArtifactContent==='function'}));
        } catch (error) {
          if (error.code === 'FK_I_HOST_DENIED' || error.code === 'FK_I_PROGRAM_MISMATCH') {
            return json(res, 404, { error: '找不到可查看的运行。' });
          }
          if (error.code === 'FK_I_INVALID_TRANSITION') return json(res, 400, { error: '运行分页位置不合法。' });
          if (progress) return json(res,503,{error:'暂时无法读取运行进度。'});
          throw error;
        }
      }
      if (route === 'sources' && req.method === 'POST' && operator(req) && req.headers.origin === origin) {
        const form = new URLSearchParams(await readBody(req, 16 * 1024 * 1024));
        if ([...form.keys()].some(key => key !== 'source') || form.getAll('source').length !== 1) {
          return json(res, 400, { error: '仅接受一个工作流来源字段 source。独立插件安装由宿主负责。' });
        }
        const source = JSON.parse(form.get('source'));
        if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('来源必须是工作流文件对象或可信候选。');
        const hashes = Object.fromEntries(deliveryNames.filter(name => typeof source[name] === 'string')
          .map(name => [name, artifactDigest(source[name])]));
        const provenance = deliveryNames.every(name => Object.hasOwn(hashes,name)) && get('export-source:' + authorIdentity(hashes));
        const changed = !provenance && Object.keys(hashes).length > 0 && Object.keys(hashes).some(name =>
          Boolean(get('export-member:' + name + ':' + hashes[name])));
        const portable = !provenance && !changed ? readPortableExport(source, trustedExports) : {};
        const sourceRef = randomUUID();
        insert('upload:' + sourceRef, { candidate: portable.candidate ?? (compatible(source) ? source : null), provenance,
          changed: changed || portable.invalid === true, portable: !!portable.candidate, untrusted: portable.untrusted === true,
          exporterKey: portable.publicKey ?? null });
        return json(res, 200, { sourceRef });
      }
      if (route === 'exports' && req.method === 'GET' && deliveryNames.includes(action)) {
        const id = unseal('export', ref);
        const entry = id && get('export:' + id);
        if (!entry) return json(res, 403, { error: 'Invalid export link' });
        try {
          const draft = await authorHost.readDraft({ draftId: entry.draftId }, context);
          if (!granted(draft.collectionId)) return json(res, 403, { error: 'Invalid export scope' });
        } catch { return json(res, 403, { error: 'Invalid export scope' }); }
        const contents = await readFile(path.join(entry.directory, action));
        if (artifactDigest(contents) !== entry.hashes[action]) return json(res, 409, { error: 'Export file changed' });
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="' + action + '"' });
        return res.end(contents);
      }
      if (route==='designs' && ref && action==='evidence' && req.method==='GET' && url.pathname==='/designs/'+ref+'/evidence') {
        if (!operator(req)) return json(res,403,{error:'请先建立本机操作员会话。'});
        const key=unseal('design',ref),record=key&&get(key);
        const sourceId=url.searchParams.get('source'),rangeId=url.searchParams.get('range');
        const source=record?.summary?.sources?.find(item=>item.id===sourceId);
        const range=rangeId&&record?.summary?.ranges?.find(item=>item.id===rangeId&&item.sourceId===sourceId);
        if (!record?.result || !ownsDesign(record, context, designCollection(record)) || !source || rangeId&&!range) {
          return json(res,404,{error:'没有可打开的材料引用。'});
        }
        const selected=record.selection?.filter(item=>item.id===source.id);
        if (selected?.length!==1) return json(res,404,{error:'此导出仅保留来源引用。'});
        try {
          const signal=AbortSignal.timeout(resourceReadTimeoutMs);
          const {materials}=await resolveSources(selected,context,signal,designCollection(record),false);
          const evidence=designEvidence(source,materials[0],range);
          return evidence?json(res,200,evidence):json(res,413,{error:'原文件较大，请从节点选择具体证据片段。'});
        } catch {
          return json(res,404,{error:'无法取得已授权的原始版本。'});
        }
      }
      if (route === 'designs' && req.method === 'GET' && legacyDesignNames.includes(action)) {
        const key = unseal('design', ref);
        const record = key && get(key);
        const entry = record?.result;
        if (!entry || !ownsDesign(record, context, designCollection(record))) return json(res, 403, { error: 'Invalid design link' });
        if (!designNames(entry).includes(action)) return json(res, 404, { error: 'Design file is unavailable' });
        if (record.selection?.some(source => source.kind === 'material')) {
          const signal = AbortSignal.timeout(resourceReadTimeoutMs);
          try { await resolveDesignMaterials(record, context, signal, designCollection(record)); }
          catch { return json(res, 403, { error: 'Design materials are unavailable' }); }
        }
        const contents = await readFile(path.join(entry.directory, action));
        if (artifactDigest(contents) !== entry.hashes[action]) return json(res, 409, { error: 'Design file changed' });
        if (action === 'design.html') return html(res, contents);
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': 'attachment; filename="design.mmd"' });
        return res.end(contents);
      }
      const preview = route === 'preview' && unseal('preview', ref);
      if (preview) {
        const draft = await readDraft(preview.draftId, preview.candidateHash);
        const collectionId = draft.collectionId;
        if (preview.layoutRevision && preview.layoutRevision !== layoutRevisionOf(preview.candidateHash)) {
          return json(res, 409, { error: '布局版本已变更，请打开当前预览。' });
        }
        const label = draft.candidate.manifest.name + ' ' + draft.candidate.manifest.version +
          ' / ' + registeredCollection(collectionId).name;
        if (req.method === 'GET' && !action) {
          const current = operator(req);
          const graph = checkCandidate(draft.candidate);
          await preparePreviewLayout(draft.candidate.hash, graph, current && (draft.savedReceipt || trustedDraft(draft)));
          const unavailable = [];
          if (current && trustedDraft(draft) && (draft.operation === 'import' || draft.savedReceipt)) {
            const scope = { collectionId, candidateHash: draft.candidate.hash, requestContext: context,
              signal: AbortSignal.timeout(resourceReadTimeoutMs) };
            for (const pin of draft.candidate.manifest.professionalSkills.filter(item => item.source)) {
              const resolved = await resolveTrustedProfessionalPin(binding.store, pin, { collectionId,
                resolve: resolveApprovedSkill, scope }).catch(() => null);
              if (!resolved) unavailable.push(`${pin.id} ${pin.version} (${pin.source})`);
            }
          }
          const viewLayout = selectedLayout(draft.candidate.hash);
          const layoutRevision = layoutRevisionOf(draft.candidate.hash);
          if (preview.layoutRevision && preview.layoutRevision !== layoutRevision) {
            return json(res, 409, { error: '布局版本已变更，请打开当前预览。' });
          }
          const challenge = seal('confirm', { ...preview, stateVersion: draft.stateVersion, layoutRevision });
          const skillDrafts = !draft.savedReceipt && !draft.approvalReceipt ? draft.resources?.skillDrafts ?? [] : [];
          const skillReview = current ? skillDrafts.map(({ manifest, files }) => '<details><summary>复审关联 Skill ' +
            escapeHtml(manifest.name + ' ' + manifest.version) + '</summary><pre>' +
            escapeHtml(files['SKILL.md']) + '</pre></details>').join('') : '';
          const pinned = preview.operation && draft.previousHash &&
            binding.store.readVersion(collectionId, draft.candidate.manifest.skillId, draft.previousHash);
          const controls = !draft.savedReceipt && !trustedDraft(draft) ? '<p>' + escapeHtml(untrustedReason) + '</p>' :
            preview.operation && draft.savedReceipt ? '<p>该版本已保存。</p>' :
            preview.operation && activeHash(draft) !== draft.previousHash ? '<p>' + escapeHtml(changedTargetReason) + '</p>' :
            draft.reviewReceipt?.qualified && current ? skillReview +
            (pinned ? '<p>当前版本 ' + escapeHtml(pinned.manifest.version) + '，更新到 ' + escapeHtml(draft.candidate.manifest.version) + '。</p>' : '') +
            '<form method="post" action="/preview/' + ref + '/confirm"><input type="hidden" name="challenge" value="' + challenge +
            '"><button type="submit" disabled>' + (pinned ? '确认并更新 FlowKit 工作流' :
              preview.operation ? '确认并加入 FlowKit' : '确认这个候选') + '</button></form>' :
            '<p>' + (current ? '候选需要通过复审。' : '请用本机启动信息建立操作员会话后刷新。') + '</p>';
          const dependencyStatus = unavailable.length ? '<p>当前宿主无法核对依赖，运行前需由宿主补齐或重新授权。</p><ul>' +
            unavailable.map(item => '<li>' + escapeHtml(item) + '</li>').join('') + '</ul>' : '';
          return html(res, workflowPage({ graph, candidateHash: draft.candidate.hash, controls: dependencyStatus + controls,
            mermaid: draft.candidate.files['workflow.mmd'], definition: draft.candidate.manifest.workflowDefinition,
            executionManifest: draft.candidate.manifest, pendingSkillDigests: new Set(skillDrafts.map(skill => skill.manifest.digest)), viewLayout }));
        }
        if (req.method === 'POST' && action === 'confirm' && operator(req) && req.headers.origin === origin) {
          const challenge = unseal('confirm', new URLSearchParams(await readBody(req, 8192)).get('challenge'));
          if (!challenge || challenge.draftId !== draft.id || challenge.candidateHash !== draft.candidate.hash ||
              challenge.stateVersion !== draft.stateVersion || challenge.operation !== preview.operation ||
              challenge.layoutRevision !== layoutRevisionOf(draft.candidate.hash) || !draft.reviewReceipt?.qualified) {
            return json(res, 409, { error: '候选已变更或未通过复审，请刷新。' });
          }
          const operation = preview.operation && get(journalKey('add', context, draft.collectionId, preview.operation));
          if (preview.operation && (!operation || operation.draftId !== draft.id || operation.candidateHash !== draft.candidate.hash)) {
            return json(res, 409, { error: '添加请求已变更。' });
          }
          if (!draft.savedReceipt && !trustedDraft(draft)) return json(res, 403, { error: untrustedReason });
          if (operation && draft.savedReceipt) return json(res, 409, { error: '该版本已保存。请在 Codex 读取添加结果。' });
          if (operation && !draft.savedReceipt && activeHash(draft) !== draft.previousHash) {
            return json(res, 409, { error: changedTargetReason });
          }
          const approvalRef = randomUUID();
          const record = { draftId: draft.id, candidateHash: draft.candidate.hash, previousHash: draft.previousHash,
            contentHash: draft.contentHash, reviewRef: draft.reviewReceipt.reviewRef, publicationId: operation?.publicationId };
          insert('approval:' + approvalRef, record);
          await authorHost.recordApproval({ ...record, approvalRef, expectedStateVersion: draft.stateVersion }, context);
          put('approval:' + approvalRef, { ...record, confirmed: true });
          if (operation) {
            const result = await add(operation.input, context);
            if (!req.headers.accept?.includes('text/html')) return json(res, 200, result);
            const message = ({
              added: '已加入 FlowKit',
              already_added: '此版本已在 FlowKit 集合中',
              saved_pending_discovery: '已保存，等待集合发现'
            })[result.status] ?? result.reason ?? '请在 Codex 读取添加结果';
            return html(res, '<!doctype html><meta charset="UTF-8"><title>添加工作流</title><h1>' +
              escapeHtml(message) + '</h1><p>' + escapeHtml(label) + '</p>');
          }
          return html(res, '<!doctype html><meta charset="UTF-8"><title>已确认</title><h1>已确认 ' + escapeHtml(label) + '</h1><p>可在 Codex 请求导出或添加。</p>');
        }
      }
      return json(res, 404, { error: 'FlowKit endpoint not found' });
    }
    const httpRequests = new Set();
    let closing = false, hostDrain, storageCleanup;
    server = createServer((req,res) => {
      if (closing) return json(res, 503, { error: 'FlowKit service is closing' });
      const pending = Promise.resolve().then(() => {
        if (closing) {
          if (!res.destroyed) json(res, 503, { error: 'FlowKit service is closing' });
          return;
        }
        return web(req,res);
      }).catch(error => {
        if (res.destroyed || res.writableEnded) return;
        if (!res.headersSent) json(res, 400, { error: error.message });
        else res.end();
      });
      httpRequests.add(pending);
      const settled = () => httpRequests.delete(pending);
      void pending.then(settled, settled);
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
    origin = 'http://' + host + ':' + server.address().port;

    return {
      url: origin + mcpPath, collectionId, operatorUrl: origin + '/operator/' + bootstrap, exportPublicKey: exportKey.publicKey,
      async close({ timeoutMs = 5000 } = {}) {
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) throw new TypeError('Invalid close observation timeout');
        const deadline = performance.now() + timeoutMs;
        if (!hostDrain) {
          closing = true;
          // Stop admission before closing connections. Socket closure is not physical completion.
          const listener = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
          server.closeAllConnections();
          layoutAbort.abort();
          hostDrain = (async () => {
            await listener;
            // No further HTTP admission; wait for the consumers before the work they may have started.
            await Promise.allSettled([...httpRequests]);
            await Promise.allSettled([...Array.from(designRequests.values(), job => job.pending)]);
            await Promise.allSettled([...layoutRequests.values()]);
            await Promise.allSettled([...modelLayoutCalls]);
          })();
        }
        // Author cancellation starts now, not after a potentially non-cooperative Design/HTTP job.
        const outcome = await authorHost.close({ mode: 'cancel', waitFor: hostDrain,
          timeoutMs: Math.max(1, Math.floor(deadline - performance.now())) });
        if (!outcome.closed) return { ...outcome, local: { http: httpRequests.size,
          design: designRequests.size, layout: layoutRequests.size, model: modelLayoutCalls.size } };
        // Cleanup is single-flight. A failed cleanup must not advertise a safely closed service.
        storageCleanup ??= closeStorage();
        let timer;
        try {
          const finished = await Promise.race([storageCleanup.then(() => true),
            new Promise(resolve => { timer = setTimeout(() => resolve(false), Math.max(1, deadline - performance.now())); })]);
          return finished ? outcome : { closed: false, outstanding: 1, storageCleanup: true };
        } finally { clearTimeout(timer); }
      }
    };
  } catch (error) {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    try { if (authorHost) await authorHost.close({ mode: 'cancel' }); }
    finally { await closeStorage(); }
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4 || process.argv[2] !== '--config') throw new Error('Usage: npm run mcp:local -- --config <file>');
    const config = JSON.parse(await readFile(path.resolve(process.argv[3]), 'utf8'));
    const service = await startLocalMcp(config);
    process.stdout.write(JSON.stringify({ url: service.url, collectionId: service.collectionId, operatorUrl: service.operatorUrl,
      exportPublicKey: service.exportPublicKey }) + '\n');
    const stop = async () => {
      try {
        const outcome = await service.close();
        if (!outcome.closed) {
          process.stderr.write('FlowKit shutdown is draining: ' + JSON.stringify(outcome) + '\\n');
          process.exitCode = 1;
        }
      }
      catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }
}
