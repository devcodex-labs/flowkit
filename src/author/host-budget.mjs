import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { modelSizeDiagnostic } from '../shared/contracts.mjs';
import { during } from '../runtime/tasks.mjs';
import { artifactDigest } from '../shared/artifact-identity.mjs';
import { observeProviderResponse, summarizeProviderTokens } from '../shared/provider-response.mjs';

const codes = { 'author-executor': 'FKA_HOST_BINDING_MISSING', 'author-input': 'FKA_INVALID_INPUT', 'author-size': 'FKA_SIZE_LIMIT',
  'author-conflict': 'FKA_CONFLICT', 'author-unauthorized': 'FKA_SCOPE_DENIED', 'author-budget': 'FKA_BUDGET_EXHAUSTED',
  'author-deadline': 'FKA_DEADLINE', 'author-repair-limit': 'FKA_REPAIR_EXHAUSTED', 'author-fenced': 'FKA_STALE_EXECUTION',
  'author-capacity': 'FKA_CAPACITY', 'author-closed': 'FKA_CLOSED', 'author-target': 'FKA_TARGET_INVALID',
  'author-approval': 'FKA_APPROVAL_REQUIRED', 'author-review': 'FKA_REVIEW_REQUIRED', 'author-resource': 'FKA_RESOURCE_GAP',
  'author-settlement': 'FKA_SETTLEMENT_INVALID', 'author-busy': 'FKA_INFLIGHT', 'author-reconcile': 'FKA_RECONCILIATION_REQUIRED',
  'author-expired': 'FKA_IDEMPOTENCY_EXPIRED', 'author-draft-missing': 'FKA_DRAFT_NOT_FOUND', 'author-terminal': 'FKA_TERMINAL',
  'author-turn-missing': 'FKA_TURN_NOT_FOUND', 'author-cancelled': 'FKA_CANCELLED' };
export const authorError = (reasonCode, message) => Object.assign(new Error(message), {
  code: codes[reasonCode] ?? reasonCode, reasonCode, retryable: false, sideEffectStatus: 'none' });
export const isIntentModelOutputError = error =>
  ['MODEL_OUTPUT_INVALID', 'MODEL_OUTPUT_INCOMPLETE'].includes(error?.code) &&
  (error.sideEffectStatus === undefined || error.sideEffectStatus === 'none');
export const jsonBytes = value => Buffer.byteLength(JSON.stringify(value) ?? 'null');
export const positive = (value, fallback, name) => {
  if (value === undefined) value = fallback;
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`Finite positive ${name} is required`);
  return value;
};

export function budgetPolicy(options = {}, inherited = {}) {
  const defaults = { durationMs: undefined, maxRequests: 24, maxToolCalls: 32,
    maxIoCalls: 96, maxBytes: 16 * 1024 * 1024, maxResponseBytes: 262144, ...inherited };
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(options)) ||
      Reflect.ownKeys(options).some(key => !Object.hasOwn(defaults, key))) {
    throw new TypeError('Unknown Author budget field');
  }
  const { durationMs: inheritedDuration, ...limits } = defaults;
  const policy = Object.fromEntries(Object.entries(limits).map(([key, fallback]) => [key, positive(options[key], fallback, key)]));
  if (options.durationMs !== undefined || inheritedDuration !== undefined) {
    policy.durationMs = positive(options.durationMs, inheritedDuration, 'durationMs');
    if (policy.durationMs > 2147483647) throw new TypeError('Turn duration exceeds the supported finite timer range');
  }
  return policy;
}

export function newTurnBudget(policy) {
  return { ...(policy.durationMs === undefined ? {} : { deadlineMs: Date.now() + policy.durationMs }), limits: policy,
    used: { requests: 0, toolCalls: 0, ioCalls: 0, bytes: 0 }, repairs: [], reservations: {}, toolOperations: {} };
}

/** Reserve before actual dispatch, not around a black-box completed turn. Unknown usage stays charged. */
export function createTurnPorts({ changeTurn, signal, requestContext, execution, track, beforeDispatch }) {
  const modelObservation = new AsyncLocalStorage();
  let dispatchFailure;
  const guarded = (promise, kind) => promise.catch(error => { dispatchFailure ??= { error, kind }; throw error; });
  function check(turn) {
    signal.throwIfAborted();
    if (turn.budget.deadlineMs !== undefined && Date.now() >= turn.budget.deadlineMs) {
      throw authorError('author-deadline', 'Turn deadline exhausted');
    }
    if (turn.executionToken === null || turn.status !== 'running') throw authorError('author-fenced', 'Turn execution was fenced');
  }
  async function call(kind, input, operation, supplied = {}) {
    const operationSignal = supplied.signal && supplied.signal !== signal
      ? AbortSignal.any([signal, supplied.signal]) : signal;
    operationSignal.throwIfAborted();
    await beforeDispatch(kind, input, supplied);
    const id = randomUUID();
    const measured = kind === 'request' ? execution.measureRequest?.(input) : undefined;
    const inputBytes = measured?.actualBytes ?? jsonBytes(input);
    if (!Number.isSafeInteger(inputBytes) || inputBytes < 0) throw authorError('author-executor', 'Invalid Host request byte measurement');
    const namedStage = modelObservation.getStore()?.stage ?? supplied.stage;
    const stage = typeof namedStage === 'string' && /^[a-z0-9-]{1,80}$/.test(namedStage) ? namedStage : 'request';
    const field = { request: 'requests', tool: 'toolCalls', io: 'ioCalls' }[kind];
    const operationKey = kind === 'tool' ? supplied.operationKey : undefined;
    const ledgerKey = operationKey ? artifactDigest(JSON.stringify([supplied.toolName ?? null, operationKey])) : null;
    const ownerScopeHash = artifactDigest(JSON.stringify([requestContext.principalId, requestContext.workspaceId]));
    const sideEffect = kind === 'tool' ? supplied.sideEffect : 'read';
    if (kind === 'tool' && (!['read', 'write'].includes(sideEffect) || sideEffect === 'write' &&
      (typeof operationKey !== 'string' || !operationKey || typeof supplied.toolName !== 'string' || !supplied.toolName))) throw authorError('author-executor', 'Tool binding requires trusted sideEffect, toolName and a stable write operationKey');
    const fingerprint = artifactDigest(JSON.stringify({ input, toolName: supplied.toolName ?? null }));
    let maximum, replay;
    function releaseReceiptReserve(turn, receipt) {
      if (receipt.receiptReserveBytes === undefined) return;
      turn.budget.receiptReserveBytes -= receipt.receiptReserveBytes;
      delete receipt.receiptReserveBytes;
    }
    changeTurn((turn, state) => {
      check(turn);
      const { limits, used } = turn.budget;
      maximum = limits.maxResponseBytes;
      turn.budget.toolOperations ??= {};
      const entry = ledgerKey && (turn.budget.toolOperations[ledgerKey] ?? state.findToolOperation(ledgerKey));
      if (entry) {
        if (entry.ownerScopeHash !== ownerScopeHash) throw authorError('author-reconcile', 'Tool operation belongs to another authenticated scope; Host reconciliation is required');
        if (entry.fingerprint !== fingerprint) throw authorError('author-conflict', 'Tool operationKey has different input');
        if (entry.status === 'completed') { replay = { value: entry.result }; turn.budget.toolOperations[ledgerKey] = entry; return; }
        if (entry.status !== 'no-effect' && entry.status !== 'not-sent') throw authorError('author-reconcile', 'An earlier Tool effect must be reconciled before retry');
      }
      const limit = { request: 'maxRequests', tool: 'maxToolCalls', io: 'maxIoCalls' }[kind];
      if (used[field] >= limits[limit]) {
        throw authorError('author-budget', `Turn ${limit}/byte budget exhausted`);
      }
      if (inputBytes > limits.maxBytes - used.bytes - maximum) {
        const error = authorError('author-budget', `Turn ${limit}/byte budget exhausted`);
        if (measured) error.size = modelSizeDiagnostic({ ...measured, source: 'host-turn',
          limitBytes: Math.max(0, limits.maxBytes - used.bytes - maximum) }, stage);
        throw error;
      }
      used[field]++; used.bytes += inputBytes + maximum;
      turn.budget.reservations[id] = { kind, inputBytes, outputReserved: maximum, status: 'reserved',
        sideEffect, sideEffectStatus: sideEffect === 'write' ? 'unknown' : 'none', operationKey: operationKey ?? null,
        ...(kind === 'request' ? { stage } : {}) };
      if (turn.settlementReserveBytes !== undefined) {
        // Only Tool writes retain the response body in their durable operation receipt.
        const reserve = sideEffect === 'write' ? maximum + 1024 : 768;
        turn.budget.receiptReserveBytes = (turn.budget.receiptReserveBytes ?? 0) + reserve;
        turn.budget.reservations[id].receiptReserveBytes = reserve;
      }
      if (ledgerKey) turn.budget.toolOperations[ledgerKey] = { fingerprint, ownerScopeHash, operationKey, toolName: supplied.toolName,
        dispatchId: id, status: 'running', sideEffect };
    });
    if (replay) return structuredClone(replay.value);
    let dispatched = false;
    let dispatchUnobserved = false;
    let processingOutput = false;
    let transport, provider, transportMismatch = false;
    const onProviderDispatch = value => {
      const reported = value === 'http' || value === 'codex-cli' ? value : 'host-port';
      if (dispatched && reported === transport) return;
      const changed = dispatched && transport !== reported;
      dispatched = true;
      transport ??= reported;
      if (supplied.onProviderDispatch?.(reported, id) === false || changed) {
        transportMismatch = true;
        provider = undefined;
      }
    };
    const onProviderResponse = (result, response) => {
      // A headers-only observation must preserve a result already reported by the binding.
      if (!dispatched || transportMismatch || result === undefined && provider !== undefined &&
          (transport === 'codex-cli' || response?.ok !== false)) return;
      provider = observeProviderResponse(result, response, transport);
      supplied.onProviderResponse?.(result, response);
    };
    function recordProvider(turn, receipt) {
      if (kind !== 'request' || !dispatched) return;
      const { usage, tokenCoverage, ...metadata } = provider ?? observeProviderResponse(undefined, undefined, transport);
      receipt.provider = { transport, ...metadata };
      receipt.tokenCoverage = tokenCoverage;
      const observed = Object.keys(usage).length;
      receipt.usageStatus = tokenCoverage.inputTokens === 'known' && tokenCoverage.outputTokens === 'known'
        ? 'observed' : observed ? 'partial' : 'unknown';
      if (observed) receipt.usage = usage;
      else delete receipt.usage;
      const observations = Object.values(turn.budget.reservations)
        .filter(item => item.kind === 'request' && item.status !== 'not-sent' && !item.dispatchUnobserved && (item.provider || item.usageStatus))
        .map(item => item.usage);
      const summary = summarizeProviderTokens(observations);
      if (Object.keys(summary.usage).length) turn.budget.observedTokens = summary.usage;
      else delete turn.budget.observedTokens;
      turn.budget.tokenCoverage = summary.tokenCoverage;
      if (summary.overflowedTokens) turn.budget.overflowedTokens = summary.overflowedTokens;
      else delete turn.budget.overflowedTokens;
      return summary.overflowedTokens;
    }
    // Track the real operation promise, even if the caller stops awaiting after logical cancellation.
    const pending = Promise.resolve().then(async () => {
      operationSignal.throwIfAborted();
      await beforeDispatch(kind, input, supplied);
      operationSignal.throwIfAborted(); changeTurn(check, { read: true });
      if (kind !== 'request') dispatched = true;
      else if (execution.reportsProviderDispatch !== true) onProviderDispatch('host-port');
      return operation(input, { ...supplied, signal: operationSignal, requestContext,
        ...(kind === 'request' ? { onProviderDispatch, onProviderResponse, maxResponseBytes: maximum } : {}) });
    }).then(async value => {
      processingOutput = true;
      if (kind === 'request' && !dispatched) {
        dispatchUnobserved = true;
        if (value instanceof Response) await value.body?.cancel().catch(() => {});
        throw authorError('provider-dispatch-unobserved', 'Host request did not report a Provider dispatch');
      }
      if (kind === 'tool' && (value instanceof Response || JSON.stringify(value) === undefined)) throw authorError('author-executor', 'Tool result must be JSON data');
      if (value instanceof Response) {
        if (kind === 'request') onProviderResponse(undefined, value);
        const reader = value.body?.getReader();
        const chunks = []; let size = 0;
        try {
          if (reader) for (;;) {
            const part = await reader.read();
            if (part.done) break;
            size += part.value.byteLength;
            if (size > maximum) throw Object.assign(authorError('author-size', 'Port response exceeds reserved bytes'), {
              size: modelSizeDiagnostic({ source: 'host-turn', object: 'port-response', transport: transport ?? 'host-port',
                actualBytes: size, limitBytes: maximum }, stage)
            });
            chunks.push(part.value);
          }
        } finally { await reader?.cancel().catch(() => {}); }
        const bytes = Buffer.concat(chunks);
        if (kind === 'request' && value.ok) {
          try { onProviderResponse(JSON.parse(bytes.toString('utf8')), value); }
          catch { /* A malformed envelope supplies no usage. */ }
        }
        return { value: new Response([204, 205, 304].includes(value.status) ? null : bytes,
          { status: value.status, statusText: value.statusText, headers: value.headers }), size, hash: artifactDigest(bytes) };
      }
      const size = value instanceof Uint8Array ? value.byteLength : value?.bytes instanceof Uint8Array ?
        value.bytes.byteLength + jsonBytes({ ...value, bytes: null }) - 4 : jsonBytes(value);
      if (size > maximum) throw Object.assign(authorError('author-size', 'Port response exceeds reserved bytes'), {
        size: modelSizeDiagnostic({ source: 'host-turn', object: 'port-response', transport: transport ?? 'host-port',
          actualBytes: size, limitBytes: maximum }, stage)
      });
      return { value, size };
    }).then(result => {
      if (transportMismatch) {
        throw authorError('provider-transport-mismatch', 'Reported Provider transport differs from the Host binding or an earlier dispatch report');
      }
      return result;
    });
    const settled = pending.then(result => {
      let overflowedTokens;
      changeTurn(turn => {
        const receipt = turn.budget.reservations[id];
        receipt.status = receipt.status === 'unknown' ? 'late-completed' : 'completed'; receipt.outputBytes = result.size;
        receipt.sideEffectStatus = sideEffect === 'write' ? 'known' : 'none';
        if (sideEffect === 'write' && turn.failure?.sideEffectStatus === 'unknown' &&
            !Object.values(turn.budget.reservations).some(item => item.sideEffectStatus === 'unknown')) {
          turn.failure.sideEffectStatus = 'known';
        }
        receipt.resultHash = result.hash ?? artifactDigest(JSON.stringify(result.value) ?? 'null');
        overflowedTokens = recordProvider(turn, receipt);
        turn.budget.used.bytes -= maximum - result.size;
        if (ledgerKey) Object.assign(turn.budget.toolOperations[ledgerKey], { status: 'completed', result: structuredClone(result.value) });
        releaseReceiptReserve(turn, receipt);
      }, { settlement: true });
      // Commit the actual individual usage and release the reservation before rejecting the result.
      if (overflowedTokens) throw authorError('invalid-usage', 'Provider token usage exceeds the safe Author turn aggregate range');
      return result;
    }, error => {
      changeTurn(turn => {
        const receipt = turn.budget.reservations[id];
        receipt.status = dispatched || dispatchUnobserved ? 'unknown' : 'not-sent';
        receipt.sideEffectStatus = 'none';
        if (dispatched && sideEffect === 'write') {
          // An output error cannot confirm what happened in the Host.
          // A no-effect decision after dispatch requires explicit settlement.
          receipt.sideEffectStatus = !processingOutput && error?.sideEffectStatus === 'known' ? 'known' : 'unknown';
        }
        if (dispatchUnobserved && !dispatched) {
          receipt.dispatchUnobserved = true;
          receipt.usageStatus = 'unknown';
          receipt.tokenCoverage = summarizeProviderTokens([]).tokenCoverage;
        } else if (!dispatched) {
          turn.budget.used[field]--;
          turn.budget.used.bytes -= inputBytes + maximum;
        }
        recordProvider(turn, receipt);
        if (!dispatched || sideEffect !== 'write') releaseReceiptReserve(turn, receipt);
        if (ledgerKey) turn.budget.toolOperations[ledgerKey].status = receipt.status;
      }, { settlement: true });
      throw error;
    });
    track(settled);
    try {
      const result = await during(operationSignal, () => settled);
      operationSignal.throwIfAborted();
      return result.value;
    } catch (error) {
      let observedEffect;
      changeTurn(turn => {
        const receipt = turn.budget.reservations[id];
        if (receipt.status === 'reserved') receipt.status = 'unknown';
        if (!receipt.provider && receipt.status === 'unknown') recordProvider(turn, receipt);
        observedEffect = receipt.sideEffectStatus;
      }, { settlement: true });
      // Port failures must expose the same conservative effect status as the durable reservation.
      if (sideEffect === 'write' && (error?.sideEffectStatus !== observedEffect ||
          observedEffect !== 'none' && error?.retryable === true)) {
        throw Object.assign(new Error(error?.message ?? String(error), { cause: error }), {
          name: error?.name ?? 'Error', code: error?.code, reasonCode: error?.reasonCode,
          retryable: observedEffect === 'none' && error?.retryable === true, sideEffectStatus: observedEffect });
      }
      throw error;
    }
  }
  const port = kind => async (input, context) => {
    if (typeof execution[kind] !== 'function') throw authorError('author-executor', `Host ${kind} port is unavailable`);
    const observation = kind === 'request' && modelObservation.getStore();
    if (observation) observation.started = true;
    try {
      const value = await guarded(call(kind, input, execution[kind], context), kind);
      if (observation) observation.completed = true;
      return value;
    } catch (error) {
      if (observation) observation.failure = error;
      throw error;
    }
  };
  return Object.freeze({ request: port('request'), tool: port('tool'), io: port('io'),
    read: (input, operation) => guarded(call('io', input, operation), 'io'),
    retryIntentOutput(error) {
      if (error && !isIntentModelOutputError(error)) throw error;
      if (dispatchFailure && (!error || dispatchFailure.error !== error || dispatchFailure.kind !== 'request')) throw dispatchFailure.error;
      changeTurn(turn => {
        check(turn);
        if (Object.values(turn.budget.reservations).some(item => item.sideEffect === 'write' && item.status !== 'not-sent')) {
          throw authorError('author-reconcile', 'Intent output cannot be retried after a Tool write');
        }
      }, { read: true });
      dispatchFailure = undefined;
    },
    repair(repairId) {
      changeTurn(turn => {
        check(turn);
        if (turn.budget.repairs.includes(repairId)) return;
        if (turn.budget.repairs.length >= 2) throw authorError('author-repair-limit', 'Shared two-repair budget exhausted');
        turn.budget.repairs.push(repairId);
      });
    },
    async observeModel(operation, stage = 'model') {
      const observation = { stage, started: false, completed: false };
      const value = await modelObservation.run(observation, operation);
      if (observation.completed) return value;
      const failed = value?.status === 'failed' || value?.status === 'cancelled';
      const aborted = ['AbortError', 'TimeoutError'].includes(observation.failure?.name);
      if (Object.hasOwn(observation, 'failure') && !(failed && aborted)) {
        const error = observation.failure;
        const size = modelSizeDiagnostic(error?.size, stage);
        if (size) error.size = size;
        throw error;
      }
      if (failed) {
        const reported = value.status === 'cancelled' ? 'cancelled' : value.failure?.code;
        const reason = typeof reported === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(reported) ? reported : 'unavailable';
        const phase = observation.started ? 'request not completed' : 'before guarded request';
        const error = authorError('FKA_MODEL_REQUEST_NOT_COMPLETED', `Model stage ${stage}: ${phase} (adapter: ${reason}).`);
        const size = modelSizeDiagnostic(value.failure?.size, stage);
        if (size) error.size = size;
        throw error;
      }
      throw authorError('author-unobserved', 'Execution bypassed the guarded model request port');
    },
    check(coreFailure) {
      if (dispatchFailure) throw dispatchFailure.error;
      changeTurn(turn => {
        check(turn);
        if (coreFailure && Object.values(turn.budget.reservations).some(item => item.sideEffectStatus !== 'none')) {
          throw coreFailure;
        }
      }, { read: true });
    }
  });
}
