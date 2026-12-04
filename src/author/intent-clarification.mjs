import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { INTENT_CONTRACT_VERSION } from '@devcodex/intent-runtime';
import { authorError } from './host-budget.mjs';

export { INTENT_CONTRACT_VERSION };
export const intentSettlementOnBlock = Symbol('intentSettlementOnBlock');

export function intentClarification(draft, reply, requestContext) {
  const bindings = draft.questions.flatMap(question => question.clarification ? [question.clarification.binding] : []);
  if (reply === undefined && !bindings.length) return;
  const scopeRef = draft.id;
  if (reply !== undefined) {
    const scope = draft.ownerScope;
    if (!reply || reply.scopeRef !== scopeRef || scope.principalId !== requestContext.principalId ||
      scope.workspaceId !== requestContext.workspaceId || !Array.isArray(reply.responses) || !reply.responses.length ||
      Object.keys(reply).some(key => key !== 'scopeRef' && key !== 'responses') ||
      reply.responses.some(response => !response || !bindings.some(binding =>
        binding.ref === response.ref && binding.revision === response.revision && binding.state === 'pending'))) {
      throw authorError('author-conflict', 'Reply must address a current clarification in this draft and owner scope');
    }
  }
  return { scopeRef, bindings, responses: reply?.responses ?? [] };
}

/** Preserve the current result branch across native and MCP-backed Host bindings. */
export function intentResultForRequest(value, input, clarification) {
  const result = value?.kind === 'local_result' && input === undefined ? value.result : value;
  const local = input === undefined;
  if (result?.schemaVersion !== INTENT_CONTRACT_VERSION || result.effective?.schemaVersion !== INTENT_CONTRACT_VERSION ||
    !Array.isArray(result.turn?.clarificationResults) || !Array.isArray(result.turn?.changes) ||
    !Array.isArray(result.issues) || !Array.isArray(result.effective.unresolved) ||
    (local ? Object.hasOwn(result, 'input') || result.turn.kind !== 'answer' ||
      Object.hasOwn(result.turn, 'normalizedInput') || result.turn.changes.length !== 0 :
      result.input !== input || typeof result.turn?.normalizedInput !== 'string')) {
    throw authorError('FKA_INTENT_RESULT_INVALID', 'Intent result does not match the current contract or input branch');
  }
  const responses = clarification?.responses ?? [];
  const receipts = result.turn.clarificationResults;
  const refs = new Set(receipts.map(receipt => receipt.answerRef?.ref));
  if (receipts.length !== responses.length || refs.size !== receipts.length || receipts.some(({ answerRef, status }) =>
    answerRef?.kind !== 'answer' || answerRef.scopeRef !== clarification?.scopeRef ||
    !['resolved', 'unresolved', 'declined'].includes(status) ||
    !responses.some(response => response.ref === answerRef.ref && response.revision === answerRef.revision))) {
    throw authorError('FKA_INTENT_RESULT_INVALID', 'Intent answer receipts do not match the admitted responses');
  }
  return result;
}

export function unansweredIntentQuestions(questions, receipts) {
  return questions.filter(({ clarification }) => {
    if (!clarification) return true;
    const { scopeRef, binding } = clarification;
    return !receipts.some(({ answerRef, status }) => status !== 'unresolved' &&
      answerRef.scopeRef === scopeRef && answerRef.ref === binding.ref && answerRef.revision === binding.revision);
  });
}

export function settledChoiceEvidence(turns, scopeRef, throughVersion) {
  const evidence = [];
  const seen = new Set();
  const committed = turns.filter(turn => turn.draftId === scopeRef && turn.intentContract === INTENT_CONTRACT_VERSION &&
    turn.intentClarification?.scopeRef === scopeRef).flatMap(turn => {
    const entries = [...(turn.intentSettlement ?? [])];
    if (turn.result?.id === scopeRef) {
      entries.push({ stateVersion: turn.result.stateVersion, clarificationResults: turn.result.clarificationResults ?? [] });
    }
    return entries.filter(entry => entry.stateVersion <= throughVersion).map(entry => ({ ...entry, clarification: turn.intentClarification }));
  });
  committed.sort((left, right) => left.stateVersion - right.stateVersion);
  for (const { clarification: { bindings, responses }, clarificationResults } of committed) {
    for (const receipt of clarificationResults) {
      const { answerRef, status, selectedOptionId } = receipt;
      if (status !== 'resolved' || answerRef?.kind !== 'answer' || answerRef.scopeRef !== scopeRef || !selectedOptionId) continue;
      const matches = item => item.ref === answerRef.ref && item.revision === answerRef.revision;
      const binding = bindings.find(matches);
      if (binding?.target.kind === 'field' || binding?.answerForm.kind !== 'choice' ||
          !responses.some(item => matches(item) && item.kind === 'choice' && item.optionId === selectedOptionId)) continue;
      const option = binding.answerForm.options.find(item => item.id === selectedOptionId);
      const identity = JSON.stringify([answerRef.ref, answerRef.revision]);
      if (!option || seen.has(identity)) continue;
      seen.add(identity);
      evidence.push({ target: binding.target, option, receipt });
    }
  }
  return evidence;
}

// Only these target coordinates are exclusive in the Intent 3.0 binding contract.
// A proposed label is never an identity, even when its owner and wording match.
function exclusiveTarget(target) {
  switch (target?.kind) {
    case 'field': {
      const { container, intentId, field, path } = target.location;
      return JSON.stringify(['field', container, intentId, field, path]);
    }
    case 'constraint': return JSON.stringify(['constraint', target.constraintId]);
    case 'reference': return JSON.stringify(['reference', target.intentId, target.referenceId]);
    case 'facet': return JSON.stringify(['facet', target.intentId, target.facet]);
    default: return undefined;
  }
}

export function intentQuestion(issue, draftId, pending) {
  const { target, basis, questionIndex, binding: previous } = issue.clarification;
  // Existing bindings keep their issued form and identity. They cannot be reissued from model text.
  if (previous) return {};
  const { question, optionIds = [] } = issue.questions[questionIndex];
  const choices = optionIds.map(id => {
    const { description } = issue.candidates.find(candidate => candidate.id === id);
    return { id, description };
  });
  const field = target.kind === 'field';
  const nested = field && target.location.path !== fieldPath(target.location.field);
  // Intent issue candidates provide labels and IDs, without the values required by structured field choices.
  const choiceOptions = field ? [] : choices;
  const hints = field && choices.length ? ` Suggested text replies include ${choices.map(({ description }) => description).join(', ')}.` : '';
  const binding = {
    target, issue: { category: issue.category, code: issue.code },
    origin: 'issued', state: 'pending', answerForm: choiceOptions.length ? { kind: 'choice', options: choiceOptions } : { kind: 'open' }
  };
  const key = exclusiveTarget(target);
  const match = key && pending.find(item => exclusiveTarget(item.clarification?.binding.target) === key);
  if (match) {
    const { scopeRef, basis: issuedBasis, binding: { ref, revision, ...issued } } = match.clarification;
    return { conflict: scopeRef !== draftId || issuedBasis !== basis || !isDeepStrictEqual(issued, binding) };
  }
  Object.assign(binding, { ref: randomUUID(), revision: 1 });
  return { question: { id: 'intent:' + binding.ref, question: question + hints + (nested ? ' Answer this field in text.' : ''),
    options: choiceOptions.map(({ id, description }) => ({ value: id, label: description })),
    recommended: 'keep-draft', customAllowed: true,
    clarification: { scopeRef: draftId, binding, basis, questionIndex } } };
}

const fieldPath = field => '/' + field.replaceAll('~', '~0').replaceAll('/', '~1');
const rootField = item => item?.container === 'facts' && item.intentId === null &&
  typeof item.field === 'string' && item.path === fieldPath(item.field);
const present = (report, value) => value === null ? report.status === 'explicit_null' : report.status === 'present';

/** Project only verified root writes from the admitted structured reply and its SDK receipt. */
export function localRootFactAnswers(prior, result, clarification) {
  let facts;
  for (const { answerRef, status, fieldEffect } of result.turn.clarificationResults) {
    if (status !== 'resolved' || !fieldEffect) continue;
    const sameBinding = item => item.ref === answerRef.ref && item.revision === answerRef.revision;
    const binding = clarification.bindings.find(sameBinding);
    if (binding?.target.kind !== 'field' || !rootField(binding.target.location)) continue;
    const { field, path } = binding.target.location;
    const response = clarification.responses.find(sameBinding);
    const supplied = response.kind === 'value' ? response : response.kind === 'choice' &&
      binding.answerForm.options?.find(option => option.id === response.optionId);
    const index = /^\/fieldResults\/(0|[1-9][0-9]*)$/u.exec(fieldEffect.fieldResultPointer)?.[1];
    const report = result.fieldResults[index];
    const value = result.turn.facts[field];
    if (!supplied || !Object.hasOwn(supplied, 'value') || !Object.hasOwn(result.turn.facts, field) ||
      !isDeepStrictEqual(value, supplied.value) || fieldEffect.valuePointer !== '/turn/facts' + path ||
      !rootField(report) || report.field !== field || report.trigger !== 'selection' || !present(report, value)) {
      throw authorError('FKA_INTENT_RESULT_INVALID', 'Root fact effect does not match the admitted answer and verified field');
    }
    facts ??= new Map(prior.map(item => [item.field, item]));
    facts.set(field, { field, value, answerRef, fieldEffect });
  }
  return facts && [...facts.values()];
}

export function rootFactHistory(answers) {
  return { facts: Object.fromEntries(answers.map(({ field, value }) => [field, value])),
    provenance: answers.map(({ field, answerRef, fieldEffect }) => ({ field, answerRef, fieldEffect })) };
}

export function reportsMissingRootFact(issue, answers) {
  if (!['FIELD_REQUIRED_MISSING', 'INTENT_INFORMATION_MISSING'].includes(issue.code)) return false;
  const location = issue.clarification?.target.location ?? { ...issue, intentId: issue.intentId ?? null };
  return rootField(location) && location.path === fieldPath(location.field) && answers.some(item => item.field === location.field);
}

/** A newer verified removal, replacement, or rejection ends a local answer's applicability. */
export function reconcileRootFactAnswers(answers, intent, history, historyPath) {
  let conflict = false;
  const retained = answers.filter(({ field, value }) => {
    const report = intent.fieldResults?.find(item => rootField(item) && item.field === field);
    if (report?.status === 'invalidated' && report.trigger === 'invalidation') return false;
    const fromInput = report?.sourceRefs?.some(ref => ref.root === 'input' && ref.pointer === '');
    if (fromInput && ['removed', 'not_applicable'].includes(report.status)) return false;
    if (report?.status === 'invalid' && report.trigger === 'selection') {
      const pointer = historyPath + fieldPath(field);
      const onlyHistory = refs => refs?.length && refs.every(ref => ref.root === 'context' && ref.pointer === pointer);
      if (history && Object.hasOwn(history.facts, field) && isDeepStrictEqual(history.facts[field], value) &&
          !Object.hasOwn(intent.facts ?? {}, field) && onlyHistory(report.sourceRefs) && intent.issues.some(issue =>
            issue.category === 'data' && issue.code === 'FIELD_VALUE_INVALID' &&
            rootField({ ...issue, intentId: issue.intentId ?? null }) && issue.field === field && onlyHistory(issue.sourceRefs))) return false;
      // An invalid replacement with only current input as evidence does not invalidate the saved value.
      if (!(fromInput && report.sourceRefs.every(ref => ref.root === 'input' && ref.pointer === ''))) conflict = true;
    }
    if (report && Object.hasOwn(intent.facts ?? {}, field) && present(report, intent.facts[field]) &&
      !isDeepStrictEqual(value, intent.facts[field])) {
      if (fromInput) return false;
      conflict = true;
    }
    return true;
  });
  return { retained, conflict: conflict || intent.issues.some(issue => reportsMissingRootFact(issue, retained)) };
}
