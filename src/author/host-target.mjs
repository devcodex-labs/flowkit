import { authorError } from './host-budget.mjs';
import { checkCandidate } from './standard-artifact.mjs';
import { artifactDigest } from '../shared/artifact-identity.mjs';
import { types } from 'node:util';

export const authorIdentity = value => artifactDigest(JSON.stringify(value, (_key, item) => item && typeof item === 'object' &&
  !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item));

/** Compare already validated SemVer values, ignoring build metadata. */
export function isNewerWorkflowVersion(next, previous) {
  const parts = version => {
    const [, core, prerelease] = version.match(/^([^-+]+)(?:-([^+]+))?/);
    return [core.split('.').map(BigInt), prerelease?.split('.')];
  };
  const [nextCore, nextPre] = parts(next);
  const [previousCore, previousPre] = parts(previous);
  for (const [i, number] of nextCore.entries()) {
    if (number !== previousCore[i]) return number > previousCore[i];
  }
  if (!nextPre || !previousPre) return !nextPre && !!previousPre;
  for (const [i, value] of nextPre.entries()) {
    const base = previousPre[i];
    if (base === undefined) return true;
    if (value === base) continue;
    const numeric = /^\d+$/.test(value), baseNumeric = /^\d+$/.test(base);
    if (numeric !== baseNumeric) return baseNumeric;
    return numeric ? BigInt(value) > BigInt(base) : value > base;
  }
  return false;
}

export function sameSignedWorkflowOrigin(left, right) {
  return !!left?.issuer && left.issuer === right?.issuer &&
    left.collectionId === right.collectionId && left.skillId === right.skillId;
}

function authorData(value, maxBytes, object, stage, maxMembers) {
  let members = 0, bytes = 0;
  const shape = () => authorError('author-input', `Author ${object} must contain plain JSON data properties without getters, hidden members, or cycles`);
  function limit(unit, actual, maximum) {
    const limitName = unit === 'bytes' ? 'byte' : unit === 'members' ? 'member' : 'depth';
    throw Object.assign(authorError(unit === 'bytes' ? 'author-size' : 'author-input',
      `Author ${object} exceeds its ${limitName} limit`), { dtoLimit: { object, stage, unit, actual, limit: maximum } });
  }
  function charge(count) {
    bytes += count;
    if (bytes > maxBytes) limit('bytes', bytes, maxBytes);
  }
  function chargeString(text) {
    // The raw UTF-8 length is a lower bound on the quoted JSON length.
    const minimum = Buffer.byteLength(text) + 2;
    if (minimum > maxBytes - bytes) limit('bytes', bytes + minimum, maxBytes);
    charge(Buffer.byteLength(JSON.stringify(text)));
  }
  function copy(item, depth = 0, active = new Set()) {
    if (typeof item === 'string') { chargeString(item); return item; }
    if (item === null || typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item)) {
      charge(JSON.stringify(item).length); return item;
    }
    if (!item || typeof item !== 'object' || types.isProxy(item) || active.has(item)) throw shape();
    if (depth > 32) limit('depth', depth, 32);
    const array = Array.isArray(item), prototype = Object.getPrototypeOf(item);
    if (array ? prototype !== Array.prototype : prototype !== null && prototype !== Object.prototype) throw shape();
    active.add(item);
    const keys = Reflect.ownKeys(item), result = array ? [] : {};
    if (array && keys.length !== item.length + 1) throw shape();
    charge(2);
    let written = 0;
    for (const key of keys) {
      if (array && key === 'length') continue;
      if (typeof key !== 'string' || array && key !== String(written)) throw shape();
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw shape();
      if (maxMembers !== undefined && ++members > maxMembers) limit('members', members, maxMembers);
      // Preserve the prior omission of unset optional object fields.
      if (descriptor.value === undefined && !array) continue;
      if (written++) charge(1);
      if (!array) { chargeString(key); charge(1); }
      Object.defineProperty(result, key, { value: copy(descriptor.value, depth + 1, active),
        enumerable: true, writable: true, configurable: true });
    }
    active.delete(item); return result;
  }
  return copy(value);
}

/** SDK and MCP input. The Host's Turn byte policy applies alongside the admission shape limits. */
export function authorInput(value, maxBytes) {
  return authorData(value, maxBytes, 'input', 'admission', 10000);
}

/** Only called with state selected by the fixed Author Core after stage validation. */
export function authorStage(value, maxBytes, stage) {
  const dto = authorData(value, maxBytes, 'validated-stage', stage);
  if (!dto?.effectiveIntent || !dto.authorizedRequest || stage !== 'intent' && !dto.currentPlan ||
      stage === 'candidate' && (!dto.candidate || !dto.resourceSnapshot)) {
    throw authorError('author-input', 'Invalid validated-stage DTO');
  }
  return dto;
}

/** Only called after the fixed Core returns a complete result. */
export function authorCoreResult(value, maxBytes) {
  const dto = authorData(value, maxBytes, 'core-result', 'prepare-result');
  if (!dto || !['candidate-ready', 'needs-clarification', 'needs-revision'].includes(dto.outcome) ||
      !dto.coreIdentity || !dto.state || typeof dto.state !== 'object' || Array.isArray(dto.state)) {
    throw authorError('author-input', 'Invalid complete Core result DTO');
  }
  return dto;
}

/** The trusted settlement callback supplies proof fields, not a Core result or arbitrary payload. */
export function authorSettlement(value, maxBytes) {
  const dto = authorData(value, maxBytes, 'settlement-proof', 'settlement', 10000);
  const ids = ['draftId', 'turnId', 'attemptId', 'evidenceRef'];
  const keys = [...ids, 'verified', 'physicalDone', 'noEffect', 'resultHash'];
  if (!dto || !ids.every(key => typeof dto[key] === 'string' && dto[key].length > 0 && dto[key].length <= 256) ||
      dto.verified !== true || typeof dto.physicalDone !== 'boolean' ||
      dto.noEffect !== undefined && typeof dto.noEffect !== 'boolean' ||
      dto.resultHash != null && (typeof dto.resultHash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(dto.resultHash)) ||
      Object.keys(dto).some(key => !keys.includes(key))) throw authorError('author-settlement', 'Invalid trusted settlement proof DTO');
  return dto;
}

/** Display names never select an update target. The Host must pin the actual previous identity. */
export function authorTarget(input, store) {
  const operation = input.operation ?? 'create';
  if (!['create', 'update', 'import'].includes(operation)) throw authorError('author-target', 'Choose create, update or import');
  if (operation === 'import' && input.targetRef && input.importSource?.mode !== 'new-collection') {
    throw authorError('author-target', 'Only a cross-collection import can pin an existing Workflow version');
  }
  if (operation !== 'update' && !(operation === 'import' && input.targetRef)) {
    if (operation === 'create' && input.targetRef) throw authorError('author-target', 'Create cannot replace a pinned previous version');
    if (operation === 'create' && input.target?.skillId && store.readActive(input.collectionId, input.target.skillId)) {
      throw authorError('author-target', 'New Skill ID is already occupied');
    }
    return { operation, previous: null };
  }
  const ref = input.targetRef;
  if (!ref || ref.collectionId !== input.collectionId || !ref.skillId || !ref.baseArtifactHash || !ref.baseVersion) {
    throw Object.assign(authorError('author-target', 'Update requires an exact TargetRef; choose a matching Skill explicitly'),
      { options: store.readCollectionMetadata(input.collectionId, { limit: 10001 })?.skills.map(item => ({
        skillId: item.manifest.skillId, name: item.manifest.name, hash: item.hash, version: item.manifest.version })) ?? [], recommended: 'select-existing' });
  }
  const previous = store.readActive(ref.collectionId, ref.skillId);
  if (!previous || previous.manifest.artifactHash !== ref.baseArtifactHash || previous.manifest.version !== ref.baseVersion || previous.manifest.kind === 'professional') throw authorError('author-target', 'Pinned Workflow baseline is missing, changed or a different Skill kind');
  checkCandidate(previous);
  if (store.readActive(ref.collectionId, ref.skillId)?.hash !== previous.hash) throw authorError('author-conflict', 'Active target changed; review and rebase explicitly');
  if (input.target?.skillId && input.target.skillId !== ref.skillId || input.target?.version === ref.baseVersion) {
    throw authorError('author-target', 'Update preserves Skill ID and needs an unused version');
  }
  return { operation, previous };
}
