import path from 'node:path';
import {readFile} from 'node:fs/promises';
import { runVerifiedArtifact } from '../runtime/run.mjs';
import { assertPreparedProfessionalSkills } from '../runtime/tasks.mjs';
import {createInteractiveCoordinator} from '../interactive/coordinator.mjs';
import {loadInteractiveProgram} from '../interactive/load.mjs';
import {canonicalBytes, sha256Bytes} from '../interactive/canonical.mjs';
import {artifactDigest, professionalSkillFileHashes} from '../shared/artifact-identity.mjs';
import { checkCandidate } from './standard-artifact.mjs';
import { interactiveStageForMode } from '../interactive/protocol.mjs';
import { restrictInteractiveHostContext, start as startInteractive } from '../interactive/versioned.mjs';
import { resolveTrustedProfessionalPin } from './professional-skills.mjs';
import { executionContracts, pinExecutionContracts } from './execution-contracts.mjs';

async function approvedWorkflow(store, { collectionId, skillId, candidateHash, skillDirectory, executionRef },
  { hostProfile, authorizeExecution, resolveRunProfessionalSkill, hostExecutionContracts, resolveApplicableSafetyPolicies },
  verifyStart = true) {
  if (typeof executionRef !== 'string' || !executionRef.trim() || typeof authorizeExecution !== 'function') {
    throw new Error('Host execution authorization is required');
  }
  if (typeof resolveApplicableSafetyPolicies !== 'function') {
    throw new Error('Host denied Workflow Skill execution: an applicable safety policy resolver is required');
  }
  const candidate = store.readVersion(collectionId, skillId, candidateHash);
  if (!candidate || candidate.manifest.collectionId !== collectionId || candidate.manifest.skillId !== skillId ||
    candidate.hash !== candidateHash) throw new Error('No approved Workflow Skill at the requested identity');
  checkCandidate(candidate);
  const manifest = candidate.manifest;
  if (!hostProfile || hostProfile.id !== manifest.hostProfile.id || hostProfile.digest !== manifest.hostProfile.digest) {
    throw new Error('Current Host profile differs from the approved Workflow Skill');
  }
  if (manifest.nodeExecutionContracts && JSON.stringify(manifest.nodeExecutionContracts) !== JSON.stringify(
    pinExecutionContracts(manifest.workflowDefinition, executionContracts(hostExecutionContracts), manifest.nodeRoles, manifest.mode))) {
    throw new Error('Current Host execution contracts differ from the approved Workflow Skill');
  }
  const workflowFile = path.join(path.resolve(skillDirectory), 'workflow.js');
  const safetyPolicies = Object.freeze(manifest.safetyPolicies.map(binding => Object.freeze({ ...binding })));
  const authorization = Object.freeze({ collectionId, skillId, candidateHash, executionRef, workflowFile,
    artifactHash: manifest.artifactHash, safetyPolicies });
  const policyKeys = bindings => bindings.map(({ nodeId, policyRef }) => JSON.stringify([nodeId, policyRef])).sort();
  const approvedPolicies = JSON.stringify(policyKeys(safetyPolicies));
  const allowed = async () => {
    if (await authorizeExecution(authorization) !== true) return false;
    const applicable = await resolveApplicableSafetyPolicies(authorization);
    return Array.isArray(applicable) && applicable.every(binding =>
      typeof binding?.nodeId === 'string' && typeof binding.policyRef === 'string') &&
      JSON.stringify(policyKeys(applicable)) === approvedPolicies;
  };
  if (verifyStart && !await allowed()) throw new Error('Host denied Workflow Skill execution');
  const bindings = manifest.professionalSkills;
  const checkPreparedSkills = (nodeId, preparedSkills) => assertPreparedProfessionalSkills(bindings, nodeId, preparedSkills);
  const policyPins = bindings.length ? { professionalSkillPins: bindings } : {};
  const sourced = bindings.filter(pin => pin.source !== undefined);
  async function read(pin, signal) {
    signal?.throwIfAborted();
    const scope = { ...authorization, signal };
    const material = await resolveTrustedProfessionalPin(store, pin, { collectionId, resolve: resolveRunProfessionalSkill, scope });
    signal?.throwIfAborted();
    if (!material) throw Object.assign(new Error(`Approved Professional Skill is unavailable: ${pin.id}@${pin.version}`),
      { code: 'FKA_DEPENDENCY_UNAVAILABLE' });
    return material;
  }
  async function checkSources(signal, nodeId) {
    for (const pin of sourced) if (nodeId === undefined || pin.nodeId === nodeId) await read(pin, signal);
  }
  function prepareWithPins(previous) {
    return async (task, context) => {
      const base = previous ? await previous(task, context) :
        { protocolVersion: 2, task, descriptionResources: context.descriptionResources, skills: [] };
      const skills = [];
      for (const [index, requirement] of (task.task.requiredSkills ?? []).entries()) {
        const pin = sourced.find(item => item.nodeId === task.node.id && item.id === requirement.id);
        const supplied = base.skills[index];
        if (!pin) { skills.push(supplied); continue; }
        if (supplied && (supplied.logicalId !== pin.id || supplied.resolvedVersion !== pin.version || supplied.digest !== pin.digest ||
            supplied.source !== undefined && supplied.source !== pin.source ||
            supplied.files !== undefined && artifactDigest(JSON.stringify(professionalSkillFileHashes(supplied.files))) !== pin.digest)) {
          throw Object.assign(new Error('Host prepared a different Professional Skill identity'), { code: 'FKA_DEPENDENCY_UNAVAILABLE' });
        }
        skills.push(await read(pin, context.signal));
      }
      return { ...base, skills };
    };
  }
  return { manifest, workflowFile, allowed, checkPreparedSkills, policyPins, checkSources, prepareWithPins, hasSourcedPins: sourced.length > 0 };
}

async function approvedProgram({ manifest, workflowFile }) {
  const bytes = await readFile(workflowFile);
  if (artifactDigest(bytes) !== manifest.artifactHash) throw new Error('Installed Program differs from the approved artifact');
  const program = await loadInteractiveProgram(bytes, manifest.artifactHash);
  return { bytes, identity: { ...program.interactiveProgram.identity, artifactHash: program.artifactHash } };
}

function runtimeWithBindings(runtime, overrides, allow) {
  return new Proxy({}, {
    get(_holder, key) {
      if (Object.hasOwn(overrides, key)) return overrides[key];
      const method = Reflect.get(runtime, key, runtime);
      if (typeof method !== 'function') return method;
      if (!allow || !guardedMethods.has(key)) return method.bind(runtime);
      return async (...args) => {
        if (!await allow()) throw new Error('Current Host no longer authorizes the approved Workflow Skill');
        return method.apply(runtime, args);
      };
    }
  });
}

const guardedMethods = new Set(['runAction', 'runAgent', 'runAgentTask', 'runVerification', 'runHuman']);

function replaceImplementation({ id, version, mode }, implementation) {
  return { id, version, mode, implementation };
}

function bindInteractive(approved, candidateHash, { runtime, interactive }) {
  const stage = interactiveStageForMode(approved.manifest.mode);
  if (!stage || !interactive?.programRegistry || interactive.policy?.capabilityStage !== stage) {
    throw new Error('Approved Interactive execution requires a matching versioned Host');
  }
  const { artifactHash } = approved.manifest;
  const policy = { ...interactive.policy, approvedSkillHash: candidateHash, ...approved.policyPins };
  const policyHash = sha256Bytes(canonicalBytes(policy));
  const auth = restrictInteractiveHostContext(interactive.auth, {
    async authorize(request) {
      // The original operation is still entitled to settlement under its existing Run identity.
      if (request.action !== 'operation:settle' && !await approved.allowed()) return false;
      if (request.action === 'run:create') return request.artifactHash === artifactHash;
      const checkpoint = await interactive.store.load(request.runId);
      if (checkpoint?.program.artifactHash !== artifactHash || checkpoint.policyIdentity.policyHash !== policyHash) return false;
      // The P0-A receipt path authorizes through the original Runtime callback.
      // Recheck the source here as well for a new, still-pending receipt.
      if (stage === 'P0-A' && request.action === 'run:complete') {
        const pending = checkpoint.pending.find(task => task.requestId === request.requestId);
        if (pending) await approved.checkSources(interactive.signal, pending.nodeId);
      }
      return true;
    },
    async authorizeTask(request) {
      if (!await approved.allowed()) return false;
      await approved.checkSources(interactive.signal, request.nodeId);
      return true;
    }
  });
  const overrides = {};
  const prepare = runtime.prepareAgentTask;
  if (prepare && approved.hasSourcedPins && typeof prepare.implementation === 'function') {
    overrides.prepareAgentTask = replaceImplementation(prepare, approved.prepareWithPins(prepare.implementation.bind(prepare)));
  }
  const authorize = runtime.authorizeAgentTask;
  if (authorize && typeof authorize.implementation === 'function') {
    overrides.authorizeAgentTask = replaceImplementation(authorize, async (prepared, context) => {
      approved.checkPreparedSkills(prepared.task.node.id, prepared.skills);
      try { await approved.checkSources(context.signal, prepared.task.node.id); }
      catch (error) {
        if (error.code !== 'FKA_DEPENDENCY_UNAVAILABLE') throw error;
        return false;
      }
      return authorize.implementation(prepared, context);
    });
  }
  return { runtime: runtimeWithBindings(runtime, overrides), options: { ...interactive, auth, policy } };
}

/** Rebind the same approved workflow to a versioned Interactive Host before continuing an existing Run. */
export async function bindApprovedInteractiveWorkflow(store, target, host) {
  const approved = await approvedWorkflow(store, target, host, false);
  return bindInteractive(approved, target.candidateHash, host);
}

/** Execute a version the Host approved and installed. Keep required Skill resources pinned for the Run. */
export async function runApprovedCollectionWorkflow(store, target, host, state, options) {
  const approved = await approvedWorkflow(store, target, host);
  const { manifest, workflowFile, checkPreparedSkills, policyPins } = approved;
  const { candidateHash } = target;
  const { runtime, interactive } = host;
  const stage = interactiveStageForMode(manifest.mode);
  if (stage && (stage !== 'P0-A' || interactive?.programRegistry)) {
    const bound = bindInteractive(approved, candidateHash, host);
    const { bytes, identity } = await approvedProgram(approved);
    const reference = await interactive.programRegistry.putImmutable(bytes, identity);
    return startInteractive(reference, bound.runtime, state, bound.options);
  }
  const overrides = {};
  if (approved.hasSourcedPins) {
    overrides.prepareAgentTask = approved.prepareWithPins(runtime.prepareAgentTask?.bind(runtime));
  }
  if (stage) {
    const { bytes, identity: programIdentity } = await approvedProgram(approved);
    if (!interactive?.store || typeof runtime.authorizeAgentTask !== 'function') {
      throw new Error('Approved Interactive execution requires Host persistence and task authorization');
    }
    overrides.authorizeAgentTask = async (prepared, context) => {
      if (!await approved.allowed()) return false;
      checkPreparedSkills(prepared.task.node.id,prepared.skills);
      await approved.checkSources(context.signal, prepared.task.node.id);
      return runtime.authorizeAgentTask(prepared,context);
    };
    const api = createInteractiveCoordinator({store:interactive.store,runtime:runtimeWithBindings(runtime, overrides),
      policy:{...interactive.policy,approvedSkillHash:candidateHash,...policyPins}});
    return api.start({programBytes:bytes,programIdentity,state,startKey:interactive.startKey,runId:interactive.runId});
  }
  const pinnedRuntime = runtimeWithBindings(runtime, overrides, approved.allowed);
  return runVerifiedArtifact(workflowFile, manifest.artifactHash, pinnedRuntime, state, options, async (nodeId, skills) => {
    if (!await approved.allowed()) throw new Error('Current Host no longer authorizes the approved Workflow Skill');
    checkPreparedSkills(nodeId, skills);
  });
}
