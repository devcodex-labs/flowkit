import { randomUUID } from 'node:crypto';
import { INTENT_CONTRACT_VERSION } from '@devcodex/intent-runtime';
import { authorError } from './host-budget.mjs';

export { INTENT_CONTRACT_VERSION };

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

export function intentQuestion(issue, draftId) {
  const { target, basis, questionIndex, binding: previous } = issue.clarification;
  // Existing bindings keep their issued form and identity. They cannot be reissued from model text.
  if (previous) return;
  const { question, optionIds = [] } = issue.questions[questionIndex];
  const choices = optionIds.map(id => {
    const { description } = issue.candidates.find(candidate => candidate.id === id);
    return { id, description };
  });
  const binding = {
    ref: randomUUID(), revision: 1, target, issue: { category: issue.category, code: issue.code },
    origin: 'issued', state: 'pending', answerForm: choices.length ? { kind: 'choice', options: choices } : { kind: 'open' }
  };
  return { id: 'intent:' + binding.ref, question,
    options: choices.map(({ id, description }) => ({ value: id, label: description })),
    recommended: 'keep-draft', customAllowed: true,
    clarification: { scopeRef: draftId, binding, basis, questionIndex } };
}
