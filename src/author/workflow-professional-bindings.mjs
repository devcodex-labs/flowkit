import { checkProfessionalSkill, prepareProfessionalSkill, professionalMatchKey } from './professional-skills.mjs';
import { isWorkflowId } from '../shared/contracts.mjs';
import { authorIdentity } from './host-target.mjs';

function professionalNodeContract(node, proposal, constraints) {
  const { description, descriptionRefs, inputs = [], output } = node.options ?? {};
  const input = proposal.contract?.input;
  // These are declarations at workflow entry. A previous node can change the runtime value.
  const properties = Object.fromEntries(Object.entries(input?.properties ?? {}).filter(([key]) => inputs.includes(key)));
  const required = input?.required?.filter(key => inputs.includes(key)) ?? [];
  const coverage = proposal.coverage;
  const assigned = Array.isArray(coverage)
    ? coverage.filter(row => row?.status === 'covered' && Array.isArray(row.coveredBy) && row.coveredBy.includes(node.id))
      .map(row => row.intentId ?? row.constraintId)
    : Object.entries(coverage ?? {}).filter(([, nodes]) => Array.isArray(nodes) && nodes.includes(node.id)).map(([id]) => id);
  const applicableConstraints = constraints.filter(item => assigned.includes(item.id) &&
    (item.confidence === 'confirmed' || item.sourceRefs?.length))
    .map(({ id, statement, kind, expression }) => ({ id, statement, kind, ...(expression === undefined ? {} : { expression }) }));
  return {
    inputs,
    ...(Object.keys(properties).length || required.length ? { workflowInput: { properties, required } } : {}),
    ...(output === undefined ? {} : { output }),
    ...(node.description === undefined ? {} : { duty: node.description }),
    ...(description === undefined ? {} : { description }),
    ...(descriptionRefs === undefined ? {} : { descriptionRefs }),
    ...(node.requiredRole === undefined ? {} : { requiredRole: node.requiredRole }),
    ...(applicableConstraints.length ? { constraints: applicableConstraints } : {})
  };
}

/** Search always precedes drafting. Only Host-supplied material can become a Plan pin. */
export async function bindProfessionalNeeds(proposal, { catalog, collection, requestContext, signal, constraints = [],
  read, draftSkill, drafts, selectionFor, selectCandidates, verifyApplicability }) {
  const requirements = [...(proposal.resourceRequirements ?? [])];
  const question = (node, need, reason, candidates = []) => ({
    id: `skill-${node.id}-${need.id}`, kind: 'resource-gap', blocking: true, relatedIntentIds: [],
    description: `${node.id}/${need.id}: ${reason}`,
    options: [
      ...candidates.slice(0, 3).map(({ source, candidate: { manifest } }) => ({
        value: JSON.stringify([source, manifest.skillId, manifest.version, manifest.digest]),
        label: `${manifest.name} ${manifest.version} (${source})`, reason: 'Use this exact approved Skill and source.'
      })),
      { value: 'resolve-catalog', label: 'Review Skill access and selection', reason: 'Narrow the request by name or source, or provide an exact [source, ID, version, digest] pin; keep the workflow blocked until verified.' },
      { value: 'revise-workflow', label: 'Revise the workflow requirement', reason: 'Change the explicit Skill requirement in a new reviewed Plan.' }
    ], recommended: 'resolve-catalog'
  });
  const issues = [], nodes = [], verifiedLocalSearches = new Map();
  for (const node of proposal.nodes) {
    const needs = node.professionalNeeds;
    if (needs === undefined) { nodes.push(node); continue; }
    if (node.kind !== 'agent' || !Array.isArray(needs) || !needs.length || needs.length > 8 ||
        needs.some(need => !isWorkflowId(need?.id) || typeof need.description !== 'string' || !need.description.trim() ||
          need.description.length > 500) ||
        new Set(needs.map(need => need.id)).size !== needs.length || node.options?.requiredSkills?.length) {
      throw new TypeError('Agent Professional Skill needs require unique IDs and descriptions, outside DSL options');
    }
    const requiredSkills = [];
    const contract = professionalNodeContract(node, proposal, constraints);
    for (const { id, description } of needs) {
      const selection = selectionFor(node.id, id);
      const need = { id, description, node: contract };
      const needHash = authorIdentity(need);
      const result = catalog && await read({ findProfessionalSkill: id }, () =>
        catalog.search({ ...need, selection, collection, requestContext, signal,
          ...(selectCandidates && { selectCandidates: (_need, entries) => selectCandidates(need, entries) }),
          ...(verifyApplicability && { verifyApplicability: (_need, candidate) => verifyApplicability(need, candidate) }),
          async reuseVerifiedLocalSearch(snapshot, search) {
            const key = authorIdentity([requestContext ?? null, collection.id, snapshot, needHash, selection ?? null]);
            signal?.throwIfAborted();
            if (verifiedLocalSearches.has(key)) return verifiedLocalSearches.get(key);
            const found = await search();
            signal?.throwIfAborted();
            if (found?.complete === true && !found.denied && !found.unresolvedCandidates &&
                found.matches?.length === 1 && found.matches[0].approved === true &&
                found.matches[0].source === 'collection:' + collection.id) {
              verifiedLocalSearches.set(key, found);
            }
            return found;
          } }));
      const unresolvedCandidates = result?.unresolvedCandidates === true;
      if (result?.denied === true || !Array.isArray(result?.matches) ||
        (!result.matches.length && (result.complete !== true || unresolvedCandidates))) {
        issues.push(question(node, { id }, result?.denied ? 'Skill discovery was denied' : 'Skill discovery was incomplete or unavailable'));
        continue;
      }
      const matches = result.matches.map(match => {
        const { candidate, source, approved } = match;
        if (approved !== true || typeof source !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,159}$/.test(source)) {
          throw new TypeError('Catalog matches must identify an approved Skill and authorized source');
        }
        checkProfessionalSkill(candidate);
        if (candidate.manifest.format === 'codex-native' && !source.startsWith('codex-skill:') ||
            source.startsWith('collection:') && source !== 'collection:' + candidate.manifest.collectionId) {
          throw new TypeError('An existing Skill must bind to its exact authorized source');
        }
        return match;
      });
      let matched = selection === undefined && !unresolvedCandidates && matches.length === 1 ? matches[0] : matches.find(match =>
        selection === professionalMatchKey(match));
      if (!matched && !matches.length && result.occupied) {
        issues.push(question(node, { id }, 'Existing Skill does not satisfy this procedure. Select a different Skill ID or review the existing one.'));
        continue;
      }
      if (!matched && (matches.length > 0 || selection !== undefined)) {
        issues.push(question(node, { id }, unresolvedCandidates
          ? 'Some relevant Skill candidates could not be verified. Select an exact approved Skill or recheck the catalog.'
          : 'Select an approved exact Skill from the current catalog', matches));
        continue;
      }
      if (!matched) {
        const previous = drafts.get(id);
        if (previous && previous.needHash !== needHash) {
          issues.push(question(node, { id }, 'Different procedures require different logical Skill IDs'));
          continue;
        }
        let candidate = previous?.candidate;
        if (!candidate) {
          const body = await draftSkill({ ...need, lookup: { complete: true, matches: 0 } });
          if (!body) { issues.push(question(node, { id }, 'No matching Skill exists and the Host did not produce a draft')); continue; }
          candidate = prepareProfessionalSkill(collection, { id, name: id, version: '1.0.0', description, body });
          drafts.set(id, { candidate, needHash });
        }
        matched = { candidate, source: 'collection:' + collection.id, approved: false };
      }
      const { skillId, version, digest } = matched.candidate.manifest;
      if (requiredSkills.some(skill => skill.id === skillId)) {
        if (!requirements.some(pin => pin.nodeId === node.id && pin.id === skillId && pin.version === version &&
            pin.digest === digest && pin.source === matched.source)) {
          issues.push(question(node, { id }, 'Conflicting versions or sources use the same logical Skill ID'));
        }
        continue;
      }
      requiredSkills.push({ id: skillId, version });
      requirements.push({ kind: 'professional-skill', nodeId: node.id, needId: id, id: skillId, version, digest, source: matched.source,
        required: true, lookup: { complete: result.complete === true, matches: matches.length, resolution: matched.approved ? 'reuse-approved' : 'draft-after-no-match' },
        ...(selection === undefined ? {} : { selection }) });
    }
    nodes.push({ ...node, options: { ...node.options, requiredSkills } });
  }
  return { ...proposal, nodes, resourceRequirements: requirements, unresolvedIssues: [...(proposal.unresolvedIssues ?? []), ...issues] };
}
