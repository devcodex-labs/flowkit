import { setTimeout as delay } from 'node:timers/promises';
import { canonicalBytes } from '../interactive/canonical.mjs';
import { artifactDigest } from '../shared/artifact-identity.mjs';
import { observeProviderResponse, summarizeProviderTokens } from '../shared/provider-response.mjs';
import { modelSizeDiagnostic } from '../shared/contracts.mjs';
import { activityDeadline, during, taskDeadlineSignal } from '../runtime/tasks.mjs';

function fail(code, message, sideEffectStatus, reason, size) {
  throw Object.assign(new Error(message), { code, sideEffectStatus, reason, size });
}

function effectWithFailure(observed, reported) {
  if (observed === 'unknown' || reported === 'unknown') return 'unknown';
  if (observed === 'known' || reported === 'known') return 'known';
  return 'none';
}

function checkSize(actualBytes, limitBytes, label, transport, object) {
  if (actualBytes > limitBytes) fail('size-limit', label + ' exceeds the configured byte budget', undefined, undefined,
    { source: 'adapter', object, transport, actualBytes, limitBytes });
}

function sized(value, maximum, label, transport, object) {
  const text = JSON.stringify(value);
  if (text === undefined) fail('size-limit', `${label} has no JSON representation`);
  checkSize(Buffer.byteLength(text), maximum, label, transport, object);
  return text;
}

function waitForCleanup(signal, cancel) {
  const pending = Promise.resolve().then(cancel);
  pending.catch(() => {});
  return during(signal, () => pending);
}

async function readResponse(response, maximum, signal, transport) {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await during(signal, () => reader.read());
      if (done) break;
      size += value.byteLength;
      checkSize(size, maximum, 'Provider response', transport, transport === 'http' ? 'http-response' : 'codex-response');
      chunks.push(value);
    }
    if (!response.ok && response.status !== 400) return undefined;
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
    catch (error) {
      if (response.ok) throw error;
      return undefined;
    }
  } finally {
    await waitForCleanup(signal, () => reader.cancel()).catch(() => {});
  }
}

/** A Host API adapter. Its request port supplies credentials and the actual Provider endpoint. */
export function createApiAgentAdapter({ scope, model, request, tools = [], authorizeTool,
  supportsTools = true, requiresTools = () => false, ledger = new Map(), limits = {}, retryDelaysMs = [100, 250],
  transport = 'http', reportsProviderDispatch = false, measureRequest }) {
  if (typeof scope !== 'string' || !scope || typeof model !== 'string' || !model || typeof request !== 'function' ||
    typeof requiresTools !== 'function' || typeof supportsTools !== 'boolean' || typeof reportsProviderDispatch !== 'boolean' ||
    measureRequest !== undefined && typeof measureRequest !== 'function' ||
    !['http', 'codex-cli'].includes(transport)) throw new TypeError('API adapter needs an explicit Host scope, model and request port');
  const defaults = { maxRequests: 4, maxToolCalls: 8, maxInputBytes: 262144, maxOutputBytes: 262144,
    maxToolResultBytes: 65536, maxArgumentBytes: 65536,
    maxLedgerEntries: 128 };
  if (!limits || typeof limits !== 'object' || Array.isArray(limits) ||
      Reflect.ownKeys(limits).some(key => !['maxOutputTokens', 'maxTotalTokens', 'timeoutMs'].includes(key) && !Object.hasOwn(defaults, key))) {
    throw new TypeError('Unknown API budget field');
  }
  const { timeoutMs, ...configured } = limits;
  const budget = { ...defaults, ...configured };
  if (!Object.values(budget).every(value => Number.isSafeInteger(value) && value > 0) ||
    timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) ||
    !Array.isArray(retryDelaysMs) || retryDelaysMs.some(value => !Number.isSafeInteger(value) || value < 0 || value > 2147483647)) {
    throw new TypeError('API limits and retry delays must be finite positive budgets');
  }
  if (transport === 'codex-cli' && budget.maxOutputTokens !== undefined) {
    throw new TypeError('Codex CLI cannot send an explicit maxOutputTokens policy');
  }
  if (transport === 'codex-cli' && !reportsProviderDispatch) {
    throw new TypeError('Codex CLI requires an actual spawn dispatch report');
  }
  const selected = new Map();
  for (const tool of tools) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name) || selected.has(tool.name) ||
      typeof tool.execute !== 'function' || typeof tool.validate !== 'function' || !['read', 'write'].includes(tool.sideEffect) ||
      tool.sideEffect === 'write' && typeof tool.operationKey !== 'function') throw new TypeError('Invalid or duplicate Host tool binding');
    selected.set(tool.name, Object.freeze({ ...tool, parameters: structuredClone(tool.parameters) }));
  }
  if (selected.size && typeof authorizeTool !== 'function') throw new TypeError('Tools require Host authorization');
  const wireTools = supportsTools ? [...selected.values()].map(({ name, description, parameters }) =>
    ({ type: 'function', name, description, parameters, strict: false })) : [];

  return Object.freeze({
    async runAgentTask(prepared, context = {}) {
      const started = Date.now();
      const taskDeadline = prepared.task.execution.deadlineMs;
      const enclosingDeadline = taskDeadline === undefined ? context.deadlineMs :
        Math.min(context.deadlineMs ?? taskDeadline, taskDeadline);
      const deadline = activityDeadline(enclosingDeadline, timeoutMs);
      const timer = deadline === undefined ? undefined : taskDeadlineSignal(deadline);
      const signal = timer && context.signal ? AbortSignal.any([context.signal, timer]) :
        timer ?? taskDeadlineSignal(undefined, context.signal);
      let toolCalls = 0;
      const events = [];
      const dispatches = [];
      let sideEffects = 'none';
      const replayedCalls = new Map();
      const task = prepared.task;
      function check() {
        signal.throwIfAborted();
        context.budget?.check();
        if (deadline !== undefined && Date.now() >= deadline) fail('deadline-exceeded', 'API task deadline exceeded', sideEffects);
      }
      function remainingTokens() {
        if (budget.maxTotalTokens === undefined) return undefined;
        // Subtraction stays exact when individually valid counts would overflow a sum.
        let remaining = budget.maxTotalTokens;
        for (const { usage } of dispatches) {
          remaining -= usage?.inputTokens ?? 0;
          if (remaining < 0) return remaining;
          remaining -= usage?.outputTokens ?? 0;
          if (remaining < 0) return remaining;
        }
        return remaining;
      }
      function canContinue() {
        check();
        if (remainingTokens() <= 0) fail('token-limit', 'API task token budget exhausted', sideEffects);
        if (budget.maxTotalTokens !== undefined &&
            dispatches.some(({ providerStatus, usage }) => providerStatus !== 'http-error' &&
              (usage?.inputTokens === undefined || usage?.outputTokens === undefined))) {
          fail('token-usage-unknown', 'Host token budget requires observed input and output usage before continuing', sideEffects);
        }
      }
      const tokenSummary = () => summarizeProviderTokens(dispatches.map(event => event.usage));
      function finalUsage() {
        const { usage, ...coverage } = tokenSummary();
        return { ...usage, toolCalls, providerRequests: dispatches.length, durationMs: Date.now() - started, ...coverage };
      }

      try {
        check();
        if (!supportsTools && requiresTools(prepared)) fail('capability-unavailable', 'This task needs tools that the Provider cannot call');
        const skillCount = task.task?.requiredSkills?.length ?? 0;
        if (skillCount && (prepared.skills?.length !== skillCount || prepared.skills.some(skill =>
            typeof skill?.files?.['SKILL.md'] !== 'string' || !skill.files['SKILL.md'].trim()))) {
          fail('required-skill-missing', 'The reference API adapter requires the prepared Professional Skill contents');
        }
        const material = { task, descriptionResources: prepared.descriptionResources, skills: prepared.skills };
        let body = { model, input: [{ role: 'user', content: 'Return a JSON object matching the supplied output schema. ' +
          'Use only the tools provided by this Host. Task and prepared resources follow.\n' +
          (measureRequest ? JSON.stringify(material) : sized(material, budget.maxInputBytes, 'Prepared task', transport, 'prepared-task')) }],
        text: { format: { type: 'json_object' } }, tools: wireTools, parallel_tool_calls: false };
        for (let round = 0; ; round++) {
          canContinue();
          if (transport === 'http' && (budget.maxOutputTokens !== undefined || budget.maxTotalTokens !== undefined)) {
            body.max_output_tokens = Math.min(budget.maxOutputTokens ?? Infinity, remainingTokens() ?? Infinity);
          }
          if (measureRequest) {
            const bytes = measureRequest(body);
            if (!Number.isSafeInteger(bytes) || bytes < 0) fail('invalid-request', 'Host request measurement must be a non-negative byte count');
            checkSize(bytes, budget.maxInputBytes, 'Provider request', transport, transport === 'http' ? 'http-request' : 'codex-stdin');
          } else sized(body, budget.maxInputBytes, 'API request', transport, transport === 'http' ? 'http-request' : 'prepared-task');
          let response, event;
          for (let retry = 0; ; retry++) {
            check();
            if (dispatches.length >= budget.maxRequests) fail('request-limit', 'API request budget exhausted', sideEffects);
            const dispatchId = `${task.execution.requestId}:provider:${dispatches.length}`;
            if (context.budget?.dispatchProvider) await during(signal, () => context.budget.dispatchProvider({
              operationId: dispatchId }));
            let dispatch;
            const onProviderDispatch = (reported, reservationId) => {
              const actual = ['http', 'codex-cli'].includes(reported) ? reported : 'host-port';
              if (!dispatch) {
                dispatch = { type: 'provider-response', dispatchId: reservationId ?? dispatchId, stage: task.node?.id ?? 'agent',
                  transport: actual, request: dispatches.length + 1, ...observeProviderResponse(undefined, undefined, actual) };
                dispatches.push(dispatch);
                events.push(dispatch);
              }
              if (actual !== transport) {
                dispatch.expectedTransport = transport;
                for (const key of ['status', 'httpStatus', 'requestId', 'responseId', 'traceId', 'model', 'responseStatus', 'invalidUsage']) {
                  delete dispatch[key];
                }
                Object.assign(dispatch, observeProviderResponse(undefined, undefined, dispatch.transport));
              }
              return dispatch.expectedTransport === undefined;
            };
            response = await during(signal, () => {
              check();
              if (!reportsProviderDispatch) onProviderDispatch(transport);
              return request(body, { signal, idempotencyKey: `${scope}:${task.execution.requestId}:${round}`,
                ...(reportsProviderDispatch ? { onProviderDispatch, onProviderResponse(result, response) {
                  if (dispatch && !dispatch.expectedTransport) Object.assign(dispatch, observeProviderResponse(result, response, transport));
                } } : {}) });
            });
            event = dispatch;
            if (!event || event.expectedTransport) {
              await waitForCleanup(signal, () => response.body?.cancel()).catch(() => {});
              if (!event) fail('provider-dispatch-unobserved', 'Host request did not report a Provider dispatch', sideEffects);
              fail('provider-transport-mismatch', 'Reported Provider transport differs from the Host binding', sideEffects);
            }
            if (transport === 'http') event.status = response.status;
            if (!response.ok || !event.responseStatus && !Object.keys(event.usage).length) {
              Object.assign(event, observeProviderResponse(undefined, response, transport));
            }
            if (transport !== 'http' || ![429, 500, 502, 503, 504].includes(response.status) || retry >= retryDelaysMs.length) break;
            await waitForCleanup(signal, () => response.body?.cancel());
            await delay(retryDelaysMs[retry], undefined, { signal });
          }
          let result;
          try { result = await readResponse(response, budget.maxOutputBytes, signal, transport); }
          catch (error) {
            if (error instanceof SyntaxError) fail('invalid-result', 'Provider response envelope is not valid JSON', sideEffects);
            throw error;
          }
          if (event.expectedTransport) fail('provider-transport-mismatch', 'Reported Provider transport differs from the Host binding', sideEffects);
          if (!response.ok) {
            const contextLimit = transport === 'http' && response.status === 400 && result?.error?.code === 'context_length_exceeded';
            fail('provider-error', contextLimit ? 'Provider context window exceeded' : transport === 'http'
              ? `Provider returned HTTP ${response.status}` : 'Codex CLI binding returned an unsuccessful response',
            sideEffects, contextLimit ? 'provider-context-limit' : undefined, contextLimit ?
              { source: 'provider', object: 'context-window', transport, actualBytes: null, limitBytes: null } : undefined);
          }
          Object.assign(event, observeProviderResponse(result, response, transport));
          check();
          if (tokenSummary().overflowedTokens) fail('invalid-usage', 'Provider token usage exceeds the safe aggregate range', sideEffects);
          if (remainingTokens() < 0) fail('token-limit', 'API task token budget exceeded', sideEffects);
          if (event.invalidUsage) fail('invalid-usage', 'Provider returned invalid or conflicting token usage', sideEffects);
          if (event.providerStatus === 'truncated') {
            fail('invalid-result', 'Provider output was truncated at its output token limit', sideEffects, 'provider-output-truncated');
          }
          if (event.providerStatus === 'refused') fail('provider-refused', 'Provider refused the task', sideEffects);
          if (event.providerStatus !== 'completed' || !Array.isArray(result.output)) fail('invalid-result', 'Provider did not complete the task', sideEffects);
          const calls = result.output.filter(item => item.type === 'function_call');
          if (calls.length === 0) {
            const text = result.output.filter(item => item.type === 'message').flatMap(item => item.content ?? [])
              .filter(item => item.type === 'output_text').map(item => item.text).join('');
            let value;
            try { value = JSON.parse(text); }
            catch { fail('invalid-result', 'Agent result is not valid JSON', sideEffects, 'model-output-format'); }
            if (!value || Array.isArray(value) || typeof value !== 'object') {
              fail('invalid-result', 'Agent result must be a JSON object', sideEffects, 'model-output-format');
            }
            return { status: 'succeeded', result: value, sideEffectStatus: sideEffects, usage: finalUsage(), events };
          }
          if (!supportsTools) fail('capability-unavailable', 'Provider attempted an unavailable tool');
          const outputs = [];
          for (const call of calls) {
            canContinue();
            if (toolCalls >= budget.maxToolCalls) fail('tool-limit', 'Tool call budget exhausted', sideEffects);
            toolCalls++;
            const tool = selected.get(call.name);
            if (!tool || typeof call.call_id !== 'string' || !call.call_id || typeof call.arguments !== 'string' ||
              Buffer.byteLength(call.arguments) > budget.maxArgumentBytes) fail('invalid-tool-call', 'Provider requested an invalid Host tool', sideEffects);
            const args = JSON.parse(call.arguments);
            const errors = tool.validate(args);
            if (!Array.isArray(errors) || errors.length) fail('invalid-tool-arguments', 'Tool arguments failed Host validation', sideEffects);
            if (await during(signal, () => authorizeTool({ scope, task, name: call.name, args, signal })) !== true) {
              fail('tool-access-denied', 'Host denied the tool invocation', sideEffects);
            }
            const fingerprint = artifactDigest(canonicalBytes({ name: call.name, args }, budget.maxArgumentBytes));
            const previous = replayedCalls.get(call.call_id);
            if (previous && previous !== fingerprint) fail('tool-call-conflict', 'A repeated call ID changed its tool or arguments', sideEffects);
            replayedCalls.set(call.call_id, fingerprint);
            const operationId = tool.sideEffect === 'write' ? await during(signal, () => tool.operationKey(args, task)) : `${task.execution.requestId}:${call.call_id}`;
            if (typeof operationId !== 'string' || !operationId) fail('invalid-operation-key', 'Host tool operation key is missing', sideEffects);
            if (tool.sideEffect==='write' && ['P0-B','P1','P2'].includes(task.workflow.implementedStage)) {
              const {controller,auth}=context.interactiveOperations??{};
              if (!controller || !auth) fail('durable-operation-required','Interactive tool write requires the durable operation controller',sideEffects);
              const {runId}=task.run;
              const {requestId}=task.execution;
              const businessKey=artifactDigest(canonicalBytes(operationId));
              const operationKey=artifactDigest(canonicalBytes([requestId,businessKey]));
              const compensationPlan=tool.compensationPlan
                ? await during(signal,()=>tool.compensationPlan(args,task)) : undefined;
              const claim=await controller.claim({runId,requestId,operationKey,inputHash:fingerprint,businessKey,
                ...(compensationPlan?{compensationPlan}:{})},auth);
              let output;
              if (claim.claimed) {
                sideEffects='unknown';
                const value=await during(signal,()=>tool.execute(args,{signal,operationId,task}));
                output=sized(value,budget.maxToolResultBytes,'Tool result');
                await controller.settle({runId,operationKey,inputHash:fingerprint,effect:'applied',
                  evidenceHash:artifactDigest(canonicalBytes([operationKey,output])),result:output},auth);
              } else if (claim.settlement?.effect==='applied' && typeof claim.settlement.result==='string') {
                output=claim.settlement.result;
                if (Buffer.byteLength(output)>budget.maxToolResultBytes) fail('size-limit','Stored tool output exceeds budget','known');
              } else {
                fail('tool-outcome-unknown','Reconcile the earlier operation before retrying it','unknown');
              }
              sideEffects='known';
              events.push({type:'tool-result',name:tool.name,callId:call.call_id,operationId,replayed:!claim.claimed});
              outputs.push({type:'function_call_output',call_id:call.call_id,output});
              continue;
            }
            const key = JSON.stringify([scope, task.run.runId, task.node.id, tool.name, operationId]);
            let entry = ledger.get(key);
            if (entry && entry.fingerprint !== fingerprint) fail('tool-operation-conflict', 'An operation key was reused for different arguments', sideEffects);
            if (entry && entry.status !== 'completed') fail('tool-outcome-unknown', 'Reconcile the earlier operation before retrying it', 'unknown');
            if (entry && tool.sideEffect === 'write') sideEffects = 'known';
            if (!entry) {
              if (ledger.size >= budget.maxLedgerEntries) fail('ledger-limit', 'Host tool receipt budget exhausted', sideEffects);
              entry = { fingerprint, status: 'pending' };
              ledger.set(key, entry);
              if (tool.sideEffect === 'write') sideEffects = 'unknown';
              try {
                entry.output = sized(await during(signal, () => tool.execute(args, { signal, operationId, task })),
                  budget.maxToolResultBytes, 'Tool result');
                entry.status = 'completed';
                if (tool.sideEffect === 'write') sideEffects = 'known';
              } catch (error) {
                if (tool.sideEffect === 'read') ledger.delete(key);
                throw error;
              }
            }
            events.push({ type: 'tool-result', name: tool.name, callId: call.call_id, operationId, replayed: !!previous });
            outputs.push({ type: 'function_call_output', call_id: call.call_id, output: entry.output });
          }
          if (typeof result.id !== 'string' || !result.id) fail('invalid-result', 'Provider continuation identity is missing', sideEffects);
          body = { ...body, previous_response_id: result.id, input: outputs };
        }
      } catch (error) {
        const effect = effectWithFailure(sideEffects, error?.sideEffectStatus);
        // A valid terminal result may use the exact budget. A failed result at
        // that boundary must not be sent to a fresh TaskV2 as a format fallback.
        let failureCode = typeof error?.code === 'string' ? error.code : 'api-task-failed';
        if (failureCode === 'invalid-result' && remainingTokens() === 0) failureCode = 'token-limit';
        // The combined signal preserves the first cancellation source. A later
        // parent abort must not relabel an already expired API task.
        const adapterExpired = timer?.aborted && signal.reason === timer.reason;
        if (!adapterExpired && context.signal?.aborted && signal.aborted && signal.reason === context.signal.reason) {
          return { status: 'cancelled', reason: 'Host cancelled the API task',
            sideEffectStatus: effect, usage: finalUsage(), events: events.map(event => ({ ...event })) };
        }
        const size = !signal.aborted && modelSizeDiagnostic(error?.size, task.node?.id);
        return { status: 'failed', failure: { code: signal.aborted ? 'deadline-exceeded' : failureCode,
          message: failureCode === 'token-limit' && error.code === 'invalid-result'
            ? `API task token budget exhausted: ${error.message}` : String(error?.message ?? error),
          ...(!signal.aborted && failureCode === error?.code &&
            ['provider-context-limit', 'provider-output-truncated', 'model-output-format'].includes(error?.reason) ? { reason: error.reason } : {}),
          ...(size ? { size } : {}), retryable: false, sideEffectStatus: effect }, usage: finalUsage(), events: events.map(event => ({ ...event })) };
      }
    }
  });
}
