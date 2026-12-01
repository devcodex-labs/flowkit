export const tokenFields = ['inputTokens', 'outputTokens', 'cachedInputTokens'];
const validCount = value => Number.isSafeInteger(value) && value >= 0;
const identity = value => typeof value === 'string' && /^[\w.:/-]{1,128}$/.test(value) ? value : undefined;

export function observeProviderResponse(result, response, transport) {
  const usage = {}, invalidUsage = [];
  const httpError = transport !== 'codex-cli' && response?.ok === false;
  const tokens = httpError ? undefined : result?.usage;
  const cached = tokens?.input_tokens_details;
  for (const [field, sources] of [
    ['inputTokens', [[tokens, 'input_tokens']]],
    ['outputTokens', [[tokens, 'output_tokens']]],
    ['cachedInputTokens', transport === 'codex-cli'
      ? [[tokens, 'cached_input_tokens'], [cached, 'cached_tokens']] : [[cached, 'cached_tokens']]]
  ]) {
    const values = sources.filter(([source, key]) => source && Object.hasOwn(source, key)).map(([source, key]) => source[key]);
    if (!values.length) continue;
    if (!values.every(value => validCount(value) && value === values[0]) ||
        field === 'cachedInputTokens' && (invalidUsage.includes('inputTokens') ||
          usage.inputTokens !== undefined && values[0] > usage.inputTokens)) {
      invalidUsage.push(field);
    } else usage[field] = values[0];
  }
  const refusal = Array.isArray(result?.output) && result.output.some(item =>
    item?.type === 'message' && Array.isArray(item.content) && item.content.some(part => part?.type === 'refusal'));
  const status = httpError ? 'http-error' : refusal ? 'refused' :
    result?.status === 'incomplete' ? (result.incomplete_details?.reason === 'max_output_tokens' ? 'truncated' : 'incomplete') :
    result?.status === 'completed' ? 'completed' : result?.status === 'failed' ? 'failed' : 'unknown';
  const requestId = identity(response?.headers.get('x-request-id'));
  const responseId = identity(result?.id);
  const model = identity(result?.model);
  const responseStatus = ['completed', 'incomplete', 'failed', 'cancelled', 'in_progress', 'queued'].includes(result?.status)
    ? result.status : undefined;
  return { providerStatus: status, ...(response && transport !== 'codex-cli' ? { httpStatus: response.status } : {}),
    ...(responseStatus ? { responseStatus } : {}),
    ...(requestId ? { requestId } : {}),
    ...(responseId ? { [transport === 'codex-cli' ? 'traceId' : 'responseId']: responseId } : {}),
    ...(model ? { model } : {}),
    ...(invalidUsage.length ? { invalidUsage } : {}), ...summarizeProviderTokens([usage]) };
}

export function summarizeProviderTokens(observations) {
  const usage = {}, tokenCoverage = {}, overflowedTokens = [];
  for (const field of tokenFields) {
    const counts = observations.map(item => item?.[field]).filter(validCount);
    const sum = counts.reduce((total, value) => total + value, 0);
    const safe = Number.isSafeInteger(sum);
    if (!safe) overflowedTokens.push(field);
    const observed = counts.length && safe;
    if (observed) usage[field] = sum;
    tokenCoverage[field] = observed ? counts.length === observations.length ? 'known' : 'partial' : 'unknown';
  }
  return { usage, tokenCoverage, ...(overflowedTokens.length ? { overflowedTokens } : {}) };
}
