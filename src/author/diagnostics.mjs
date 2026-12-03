import { types } from 'node:util';
import { authorDtoLimit, modelSizeDiagnostic } from '../shared/contracts.mjs';

// CandidateViolationCode in @devcodex/intent-runtime 2.0.4.
const intentViolationRules = new Set(['STRUCTURE', 'MISSING_REQUIRED', 'TYPE_MISMATCH', 'UNKNOWN_KEY', 'DUPLICATE_ID',
  'REFERENCE_NOT_FOUND', 'SOURCE_INVALID', 'FIELD_OWNERSHIP', 'SEMANTIC_INVARIANT']);
const intentViolationCollections = new Set(['relatedKeys', 'nodes', 'constraints', 'references', 'relations', 'priorTargets',
  'changes', 'observations', 'issues', 'inferences', 'evidence', 'suggestions', 'sources', 'children', 'intentIds',
  'candidates', 'questions', 'optionKeys', 'deltaHints', 'fieldResults']);
const intentViolationMembers = new Set([...intentViolationCollections, 'version', 'kind', 'normalizedInput', 'historyCoverage',
  'usedHistory', 'messages', 'turn', 'effective', 'key', 'parentKey', 'priorRef', 'root', 'pointer', 'quote', 'ownerKey',
  'referenceKey', 'intentKey', 'fromKey', 'toKey', 'operation', 'effect', 'targetKind', 'targetKey', 'conditionKey',
  'inputs', 'facts', 'goal', 'description', 'condition', 'fieldTarget', 'container', 'field', 'path', 'expressionJson',
  'valueJson', 'semantic', 'scope', 'resolved', 'entityRef', 'understanding', 'expectedOutput', 'action', 'domain',
  'target', 'optional', 'code', 'message', 'text', 'extensions']);
const intentValidatorKeywords = new Set(['type', 'required', 'additionalProperties', 'enum', 'const', 'format',
  'pattern', 'minLength', 'maxLength', 'minItems', 'maxItems', 'uniqueItems', 'anyOf', 'oneOf', 'allOf']);
const ownData = (value, key) => value && typeof value === 'object' && !types.isProxy(value)
  ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;

function intentViolationPath(path, maxLength) {
  if (typeof path !== 'string' || path.length > maxLength || (path !== '' && !path.startsWith('/'))) return;
  // SDK pointers can include names taken from the candidate, including unexpected property names.
  return path.split('/').map((part, index, parts) => index === 0 || intentViolationMembers.has(part) ||
    (intentViolationCollections.has(parts[index - 1]) && /^(?:0|[1-9][0-9]{0,3})$/.test(part)) ? part : '*').join('/');
}

function safeIntentViolations(violations, compact = false) {
  if (types.isProxy(violations) || !Array.isArray(violations)) return [];
  const safe = [];
  for (let index = 0; index < Math.min(violations.length, 20); index++) {
    const entry = ownData(violations, index);
    const rule = ownData(entry, 'rule'), code = ownData(entry, 'code');
    const path = intentViolationPath(ownData(entry, 'path'), compact ? 64 : 192);
    const field = ownData(entry, 'field'), validator = ownData(entry, 'validator');
    const diagnostic = { ...(intentViolationRules.has(rule) ? { rule } : {}),
      ...(code === 'MODEL_OUTPUT_INVALID' || intentViolationRules.has(code) ? { code } : {}),
      ...(path !== undefined ? { path } : {}), ...(intentViolationMembers.has(field) ? { field } : {}),
      ...(intentValidatorKeywords.has(validator) ? { validator } : {}) };
    if (Object.keys(diagnostic).length) {
      safe.push(diagnostic);
      if (compact) break;
    }
  }
  return safe;
}

export function sanitizeIntentViolations(error, compact = false) {
  if (ownData(error, 'code') !== 'MODEL_OUTPUT_INVALID') return [];
  const details = ownData(error, 'details') ?? ownData(ownData(error, 'cause'), 'details');
  return safeIntentViolations(ownData(details, 'violations'), compact);
}

/** Project diagnostics for Author and authorized MCP clients without local source locations. */
export function authorDiagnostic(diagnostic) {
  if (types.isProxy(diagnostic)) return {};
  const { code, message, nodeId, repair, size, dtoLimit } = diagnostic;
  const measured = modelSizeDiagnostic(size);
  const boundary = authorDtoLimit(dtoLimit);
  const intentViolations = code === 'MODEL_OUTPUT_INVALID' ? safeIntentViolations(ownData(diagnostic, 'intentViolations')) : [];
  const view = { code, message, ...(typeof nodeId === 'string' ? { nodeId } : {}), ...(measured ? { size: measured } : {}),
    ...(boundary ? { dtoLimit: boundary } : {}), ...(intentViolations.length ? { intentViolations } : {}) };
  if (!repair || (code !== 'FK_C060' && code !== 'FK_C061')) return view;
  const { edge, witness, ...detail } = repair;
  const last = Array.isArray(witness) ? witness.at(-1) : undefined;
  // The offending edge already carries the final step of this witness.
  if (edge && last && edge.from === last.from && edge.to === last.to &&
    edge.role === last.role && edge.optionPath === last.optionPath) {
    return { ...view, repair: { ...detail, edge, witnessPrefix: witness.slice(0, -1) } };
  }
  return { ...view, repair };
}
