import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DESCRIPTION_MAX_BYTES, isSemVer } from '../shared/task-spec.mjs';
import { artifactDigest, professionalSkillFileHashes } from '../shared/artifact-identity.mjs';
import { createDescriptionResources } from './task-resources.mjs';

const deadlineSignals = new WeakMap();
const maximumTimerDelay = 2147483647;
export const DEFAULT_TASK_BYTES = 1024 * 1024;
const failure = (kind, message, cause) => Object.assign(new Error(`FK_R004 ${message}`, { cause }),
  { code: 'FK_R004', kind });

function snapshot(value, active = new WeakSet()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
      typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'object' || active.has(value) ||
      !Array.isArray(value) && ![null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    throw failure('invalid-task', 'Task data must be serializable JSON');
  }
  active.add(value);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const read = key => {
    const descriptor = descriptors[key];
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
      throw failure('invalid-task', 'Task data must contain own data values');
    }
    return snapshot(descriptor.value, active);
  };
  const copy = Array.isArray(value) ? Array.from({ length: value.length }, (_, index) => read(index)) :
    Object.fromEntries(Object.keys(value).map(key => [key, read(key)]));
  active.delete(value);
  return Object.freeze(copy);
}

function positive(value, fallback, label) {
  const limit = value ?? fallback;
  if (!Number.isSafeInteger(limit) || limit < 1) throw failure('invalid-task', `Invalid ${label}`);
  return limit;
}

export function createBudget(policy, signal, persisted) {
  const deadline = persisted?.deadlineMs ?? policy.deadlineMs;
  const deadlineMs = deadline == null ? undefined : positive(deadline, undefined, 'deadlineMs');
  const maxDispatches = positive(policy.maxDispatches, 1024, 'maxDispatches');
  const maxProviderRequests = positive(policy.maxProviderRequests, Number.MAX_SAFE_INTEGER, 'maxProviderRequests');
  const limits = policy.hostProfile?.resourceLimits;
  const maxResourceBytes = Math.min(positive(policy.maxResourceBytes, DESCRIPTION_MAX_BYTES, 'maxResourceBytes'),
    positive(limits?.maxResourceBytes, Number.MAX_SAFE_INTEGER, 'Host maxResourceBytes'));
  const maxTotalResourceBytes = positive(policy.maxTotalResourceBytes, 1048576, 'maxTotalResourceBytes');
  const maxTaskBytes = Math.min(positive(policy.maxTaskBytes, DEFAULT_TASK_BYTES, 'maxTaskBytes'),
    positive(limits?.maxTaskBytes, Number.MAX_SAFE_INTEGER, 'Host maxTaskBytes'));
  let used = persisted?.dispatches ?? 0;
  let providerRequests = persisted?.providerRequests ?? 0;
  function check() {
    if (signal?.aborted) throw failure('cancelled', 'Task was cancelled', signal.reason);
    checkTaskDeadline(deadlineMs);
  }
  return Object.freeze({ deadlineMs, maxResourceBytes, maxTotalResourceBytes, maxTaskBytes, check,
    snapshot() { return {...(deadlineMs === undefined ? {} : {deadlineMs}), dispatches: used,
      ...(providerRequests ? { providerRequests } : {})}; },
    dispatchProvider() {
      check();
      if (providerRequests >= maxProviderRequests) throw failure('provider-request-limit', 'Run provider request limit reached');
      providerRequests++;
    },
    dispatch() {
      check();
      if (used >= maxDispatches) throw failure('dispatch-limit', 'Run dispatch limit reached');
      used++;
    } });
}

export function checkTaskDeadline(deadlineMs) {
  if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
    throw failure('node-deadline-exceeded', 'Task deadline exceeded');
  }
}

/** A Host-selected activity window may tighten any explicit enclosing deadline. */
export function activityDeadline(deadlineMs, activityTimeoutMs) {
  if (activityTimeoutMs === undefined) return deadlineMs;
  return Math.min(deadlineMs ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER,
    Date.now() + positive(activityTimeoutMs, undefined, 'activityTimeoutMs'));
}

/** Provide a signal without creating a deadline when none was declared. */
export function taskDeadlineSignal(deadlineMs, signal) {
  if (deadlineMs === undefined) return signal ?? new AbortController().signal;
  const remaining = deadlineMs - Date.now();
  let combined;
  if (remaining <= maximumTimerDelay) {
    const timeout = remaining <= 0 ? AbortSignal.abort(new DOMException('Task deadline exceeded', 'TimeoutError')) :
      AbortSignal.timeout(remaining);
    combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    deadlineSignals.set(combined,{deadlineMs,parent:signal});
  } else {
    const controller = new AbortController();
    combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    deadlineSignals.set(combined,{deadlineMs,parent:signal,controller});
    scheduleLongDeadline(new WeakRef(combined),deadlineMs);
  }
  return combined;
}

function scheduleLongDeadline(ref,deadlineMs) {
  const signal=ref.deref();
  if (!signal || signal.aborted) return;
  const remaining=deadlineMs-Date.now();
  if (remaining<=0) {
    deadlineSignals.get(signal).controller.abort(new DOMException('Task deadline exceeded','TimeoutError'));
    return;
  }
  // A long timer should not keep the finished attempt or its parent alive.
  const timer=setTimeout(()=>{
    ref.deref()?.removeEventListener('abort',stop);
    scheduleLongDeadline(ref,deadlineMs);
  },Math.min(remaining,maximumTimerDelay)).unref();
  const stop=()=>clearTimeout(timer);
  signal.addEventListener('abort',stop,{once:true});
}

function abortReason(signal) {
  const timing=deadlineSignals.get(signal);
  return timing && !timing.parent?.aborted && Date.now()>=timing.deadlineMs
    ? Object.assign(failure('node-deadline-exceeded','Task deadline exceeded',signal.reason),{name:'TimeoutError'}) : signal.reason;
}

export function during(signal, action) {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const abort = () => reject(abortReason(signal));
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return action();
    }).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function validateSize(value, limit, label, object) {
  const bytes = Buffer.byteLength(JSON.stringify(value));
  if (bytes > limit) throw Object.assign(failure('task-limit', `${label} uses ${bytes} bytes, maximum ${limit}`), {
    taskSize: { object, unit: 'bytes', actual: bytes, limit },
  });
}

function validateResultEnvelope(value) {
  const result = snapshot(value);
  if (!result || !Array.isArray(result.events) || !['succeeded', 'failed', 'cancelled'].includes(result.status)) {
    throw failure('invalid-result', 'Expected an AgentExecutionResult envelope');
  }
  if (result.status === 'succeeded' && (!result.result || Array.isArray(result.result) || typeof result.result !== 'object')) {
    throw failure('invalid-result', 'Successful agent result must contain a JSON object');
  }
  if (result.status === 'succeeded' && result.sideEffectStatus !== undefined &&
      !['none', 'known', 'unknown'].includes(result.sideEffectStatus)) {
    throw failure('invalid-result', 'Invalid successful Agent side-effect observation');
  }
  if (result.status === 'failed' && (!result.failure || typeof result.failure.code !== 'string' ||
      typeof result.failure.message !== 'string' || typeof result.failure.retryable !== 'boolean' ||
      !['none', 'known', 'unknown'].includes(result.failure.sideEffectStatus))) {
    throw failure('invalid-result', 'Failed agent result must classify retry and side effects');
  }
  if (result.status === 'cancelled' && (typeof result.reason !== 'string' ||
      !['none', 'known', 'unknown'].includes(result.sideEffectStatus))) {
    throw failure('invalid-result', 'Cancelled agent result must classify its side effects');
  }
  const usage = result.usage;
  if (usage !== undefined) {
    if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
      throw failure('invalid-result', 'Usage must be an object');
    }
    for (const name of ['inputTokens', 'outputTokens', 'cachedInputTokens', 'toolCalls', 'durationMs']) {
      if (Object.hasOwn(usage, name) && (!Number.isSafeInteger(usage[name]) || usage[name] < 0)) {
        throw failure('invalid-result', `Invalid usage value: ${name}`);
      }
    }
    if (Object.hasOwn(usage, 'tokenCoverage')) {
      const coverage = usage.tokenCoverage;
      if (!coverage || !['inputTokens', 'outputTokens', 'cachedInputTokens'].every(name =>
        ['known', 'partial', 'unknown'].includes(coverage[name]))) {
        throw failure('invalid-result', 'Invalid token coverage observation');
      }
    }
    if (Object.hasOwn(usage, 'cost') && (!usage.cost || !Number.isFinite(usage.cost.amount) || usage.cost.amount < 0 ||
        typeof usage.cost.currency !== 'string' || !usage.cost.currency || !['billed', 'estimated'].includes(usage.cost.basis))) {
      throw failure('invalid-result', 'Invalid cost observation');
    }
  }
  return result;
}

function writeResult(target, result) {
  for (const key of Object.keys(result)) {
    Object.defineProperty(target, key, { value: result[key], enumerable: true, writable: true, configurable: true });
  }
}

export function assertPreparedProfessionalSkills(pins, nodeId, skills) {
  const expected = pins.filter(pin => pin.nodeId === nodeId);
  if (skills.length !== expected.length || expected.some((pin, index) => {
    const resolved = skills[index];
    return resolved.logicalId !== pin.id || resolved.resolvedVersion !== pin.version || resolved.digest !== pin.digest ||
      pin.source !== undefined && (resolved.source !== pin.source || !resolved.files);
  })) throw failure('required-skill-changed', 'Prepared Professional Skills differ from the approved Run bindings');
}

/** Shared Standard/P0-A resource preparation; Host supplies discovery and actual permissions. */
export async function prepareTaskV2(task, runtime, policy, context, mode = 'standard') {
  const {signal, descriptionResources, budget} = context;
  validateSize(task, budget.maxTaskBytes, 'Task', 'task');
  const requiredSkills = task.task.requiredSkills ?? [];
  if (requiredSkills.length && typeof runtime.prepareAgentTask !== 'function') {
    throw failure('required-skill-missing', 'Required Skills need host preparation');
  }
  const profile = policy.hostProfile;
  if (requiredSkills.length && (profile?.schemaVersion !== 1 || !Array.isArray(profile.executionModes) || !profile.executionModes.includes(mode) ||
    !['nativeSkillDiscovery','skillResourceLoading'].some(key => profile.capabilities?.[key] === 'supported'))) {
    throw failure('capability-unavailable', 'Required Skill capability is unknown or unsupported for the current Host');
  }
  const prepared = snapshot(typeof runtime.prepareAgentTask === 'function' ?
    await during(signal, () => runtime.prepareAgentTask(task, context)) :
    {protocolVersion: 2, task, descriptionResources, skills: []});
  if (prepared?.protocolVersion !== 2 || !isDeepStrictEqual(prepared.task, task) ||
    !isDeepStrictEqual(prepared.descriptionResources, descriptionResources) || !Array.isArray(prepared.skills) ||
    prepared.skills.length !== requiredSkills.length || requiredSkills.some((skill,index) => {
      const bound = prepared.skills[index];
      return !bound || bound.logicalId !== skill.id || !isSemVer(bound.resolvedVersion) ||
        skill.version && bound.resolvedVersion !== skill.version || !/^sha256:[0-9a-f]{64}$/.test(bound.digest) ||
        bound.source !== undefined && (typeof bound.source !== 'string' || !bound.source || !bound.files) ||
        bound.files !== undefined && (!bound.files || Array.isArray(bound.files) ||
          !Object.hasOwn(bound.files, 'SKILL.md') || Object.values(bound.files).some(content => typeof content !== 'string') ||
          artifactDigest(JSON.stringify(professionalSkillFileHashes(bound.files))) !== bound.digest);
    })) throw failure('invalid-preparation', 'Prepared task or required Skill identity differs');
  const resources = [...descriptionResources.map(({uri,role,digest,byteLength}) => ({logicalId:uri,role,digest,byteLength})),
    ...prepared.skills.map(({logicalId,resolvedVersion,digest,source}) => ({logicalId,resolvedVersion,digest,...(source ? { source } : {})}))];
  const manifestHash = artifactDigest(JSON.stringify(resources));
  const dispatched = snapshot({...prepared,resourceManifest:{manifestId:manifestHash,manifestHash,resources}});
  validateSize(dispatched, budget.maxTaskBytes, 'Prepared task', 'prepared-task');
  return dispatched;
}

/** Host calls handle actual preparation and dispatch; compiled code retains control and business writes. */
export function createPreparedAgentRunner(ctx, options, artifact, checkPreparedSkills) {
  const { runtime, signal, runId } = ctx;
  const policy = runtime.taskPolicy ?? {};
  let sharedBudget;
  return async function runPreparedAgent(spec, step, checkStep, verifyStep) {
    if (!artifact || typeof runtime.runAgentTask !== 'function' || typeof runtime.validateResult !== 'function') {
      throw failure('capability-unavailable', 'Prepared task execution requires an artifact, runAgentTask and validateResult');
    }
    const budget = sharedBudget ??= createBudget(policy, signal);
    budget.check();
    function activity() {
      const deadlineMs = activityDeadline(budget.deadlineMs, policy.activityTimeoutMs);
      return { deadlineMs, taskSignal: taskDeadlineSignal(deadlineMs, signal) };
    }
    let { deadlineMs, taskSignal } = activity();
    const { state } = ctx;
    const input = snapshot(Object.fromEntries(spec.inputs.filter(key => Object.hasOwn(state, key)).map(key => [key, state[key]])));
    const missing = spec.inputs.filter(key => !Object.hasOwn(state, key));
    const activationId = randomUUID();
    const descriptionResources = await during(taskSignal, () =>
      createDescriptionResources(spec.task.descriptionRefs ?? [], policy, options, budget, taskSignal));
    let reasons = [];
    let frozenManifest;
    const checkState = () => {
      if (ctx.state !== state) throw failure('state-replaced', 'Workflow State was replaced during Agent activation');
    };
    for (let attempt = 1; attempt <= spec.retries + 1; attempt++) {
      budget.check();
      if (attempt > 1 && policy.activityTimeoutMs !== undefined) ({ deadlineMs, taskSignal } = activity());
      checkState();
      const task = snapshot({
        protocolVersion: 2,
        workflow: { ...spec.workflow, ...artifact },
        run: { runId },
        node: { id: spec.id, name: spec.name },
        task: spec.task,
        input,
        missing,
        outputSchema: spec.output,
        execution: { activationId, requestId: randomUUID(), ...(deadlineMs === undefined ? {} : {deadlineMs}),
          attempt, reasons, ...(spec.overview ? { overviewStep: step } : {}) }
      });
      const context = Object.freeze({ signal: taskSignal, deadlineMs, budget, projectRoot: policy.projectRoot,
        hostProfile: policy.hostProfile, authorizationContextRef: policy.authorizationContextRef,
        descriptionResources });
      const prepared = await prepareTaskV2(task, runtime, policy, context);
      if (checkPreparedSkills) {
        checkTaskDeadline(deadlineMs);
        await during(taskSignal, () => checkPreparedSkills(task.node.id, prepared.skills));
      }
      const manifestHash = prepared.resourceManifest.manifestHash;
      if (frozenManifest !== undefined && manifestHash !== frozenManifest) {
        throw failure('invalid-preparation', 'Required resource identity changed within one activation');
      }
      frozenManifest = manifestHash;
      checkTaskDeadline(deadlineMs);
      budget.dispatch();
      const envelope = validateResultEnvelope(await during(taskSignal, () => runtime.runAgentTask(prepared, context)));
      runtime.recordAgentResult?.(task, envelope);
      budget.check();
      checkTaskDeadline(deadlineMs);
      async function authorizeRetry(reasons) {
        checkTaskDeadline(deadlineMs);
        const effect = envelope.status === 'failed' ? envelope.failure.sideEffectStatus : envelope.sideEffectStatus;
        if (effect !== 'none' || typeof policy.authorizeRetry !== 'function' ||
            await during(taskSignal, () => policy.authorizeRetry({ task, envelope, reasons: [...reasons], signal: taskSignal })) !== true) {
          throw failure('retry-not-authorized', 'Agent redispatch requires Host authorization and observed no side effect');
        }
      }
      if (envelope.status === 'cancelled') throw failure('cancelled', envelope.reason);
      if (envelope.status === 'failed') {
        const outcome = envelope.failure;
        if (!outcome.retryable || outcome.sideEffectStatus !== 'none') throw failure(outcome.code, outcome.message);
        reasons = [outcome.message];
        if (attempt <= spec.retries) await authorizeRetry(reasons);
        continue;
      }
      const result = envelope.result;
      reasons = runtime.validateResult(spec.output, result);
      if (!Array.isArray(reasons)) {
        throw failure('invalid-result', 'validateResult must return validation messages');
      }
      for (let index = 0; index < reasons.length; index++) {
        if (!Object.hasOwn(reasons, index) || typeof reasons[index] !== 'string') {
          throw failure('invalid-result', 'validateResult must return validation messages');
        }
      }
      if (!reasons.length && checkStep) {
        checkTaskDeadline(deadlineMs);
        const message = await during(taskSignal, () => checkStep({ id: spec.id, name: spec.name, attempt }, result, ctx));
        if (typeof message === 'string') reasons = [message];
        else if (message != null) throw failure('invalid-result', 'checkStep returned an invalid value');
      }
      if (!reasons.length && spec.verify !== null) {
        checkTaskDeadline(deadlineMs);
        const candidate = { ...state, ...result };
        if (!await during(taskSignal, () => verifyStep(spec.id, spec.verify, spec.name, { ...ctx, state: candidate }))) {
          reasons = [`verify ${spec.verify} failed`];
        }
      }
      budget.check();
      checkTaskDeadline(deadlineMs);
      taskSignal.throwIfAborted();
      checkState();
      if (!reasons.length) {
        // Wire snapshots are immutable, but a subsequent Action owns mutable business State.
        writeResult(state, structuredClone(result));
        return;
      }
      if (attempt <= spec.retries) await authorizeRetry(reasons);
    }
    throw failure('attempt-limit', `${spec.name}: ${reasons.join('; ')}`);
  };
}
