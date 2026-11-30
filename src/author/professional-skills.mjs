import { collectionSkill } from './collections.mjs';
import { artifactDigest, professionalSkillFileHashes } from '../shared/artifact-identity.mjs';
import { isSemVer } from '../shared/task-spec.mjs';
import { skillDocument, validateSkillName } from './skill-document.mjs';
import { publishReviewedCandidate } from './standard-artifact.mjs';

const resourceFolders = new Set(['references', 'scripts', 'assets']);

function professionalResource(file) {
  const [root, ...segments] = file.split('/');
  return resourceFolders.has(root) && segments.length > 0 && segments.every(segment =>
    /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/.test(segment) && !['skills', 'skill.md'].includes(segment.toLowerCase()) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment));
}

/** Build one Professional Skill candidate under the same collection namespace. */
export function prepareProfessionalSkill(collection, { id, name, version, description, body, resources = {} }) {
  const { collectionId, skillId } = collectionSkill(collection, { id, name });
  if (!isSemVer(version) || typeof body !== 'string' || !body.trim() ||
    Object.entries(resources).some(([file, content]) => !professionalResource(file) || typeof content !== 'string')) {
    throw new TypeError('Professional Skill requires a version, body and portable resource paths');
  }
  const files = Object.freeze({ 'SKILL.md': skillDocument(name, description, body),
    ...Object.fromEntries(Object.entries(resources).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) });
  const fileHashes = Object.freeze(professionalSkillFileHashes(files));
  const manifest = Object.freeze({ kind: 'professional', collectionId, skillId, name, version,
    description, files: fileHashes, digest: artifactDigest(JSON.stringify(fileHashes)) });
  const candidate = Object.freeze({ files, manifest, hash: artifactDigest(JSON.stringify(manifest)) });
  checkProfessionalSkill(candidate);
  return candidate;
}

export function checkProfessionalSkill({ files, manifest, hash }) {
  validateSkillName(manifest.name);
  const names = Object.keys(files);
  const identity = value => typeof value === 'string' && value.trim() && !/\s/.test(value);
  const entry = skillDocument(manifest.name, manifest.description, '');
  const native = manifest.format === 'codex-native';
  if (manifest.kind !== 'professional' || (manifest.format !== undefined && !native) ||
    !identity(manifest.collectionId) || !identity(manifest.skillId) ||
    !isSemVer(manifest.version) || !Object.hasOwn(files, 'SKILL.md') ||
    names.length !== new Set(names.map(name => name.toLowerCase())).size ||
    names.length !== Object.keys(manifest.files).length ||
    names.some(file => file !== 'SKILL.md' && !professionalResource(file) || typeof files[file] !== 'string' ||
      artifactDigest(files[file]) !== manifest.files[file]) ||
    (!native && !files['SKILL.md'].startsWith(entry.slice(0, -1))) ||
    manifest.digest !== artifactDigest(JSON.stringify(manifest.files)) || hash !== artifactDigest(JSON.stringify(manifest))) {
    throw new TypeError('Professional Skill candidate bytes or manifest differ');
  }
}

export function publishProfessionalSkill(candidate, receipts, host) {
  if (candidate.manifest.format === 'codex-native') throw new TypeError('An existing native Skill stays in its Host catalog');
  return publishReviewedCandidate(candidate, receipts, host, checkProfessionalSkill);
}

/** Resolve an exact Skill only from the receiving Host's authorized source. */
export async function resolveTrustedProfessionalPin(store, pin, { collectionId, resolve, scope }) {
  const local = pin.source === 'collection:' + collectionId;
  const readLocal = local && store.readProfessionalVersion;
  const resolved = resolve ? await resolve(pin, scope) : readLocal && {
    source: pin.source, authorized: true, candidate: store.readProfessionalVersion(collectionId, pin.id, pin.version)
  };
  if (resolved?.authorized !== true || !resolved.candidate?.manifest || resolved.source !== pin.source) return null;
  const { candidate } = resolved;
  const { collectionId: origin, skillId, version, digest } = candidate.manifest;
  if ((candidate.manifest.format === 'codex-native' && !pin.source.startsWith('codex-skill:')) ||
      skillId !== pin.id || version !== pin.version || digest !== pin.digest ||
      pin.source.startsWith('collection:') && pin.source !== 'collection:' + origin) return null;
  try { checkProfessionalSkill(candidate); } catch { return null; }
  return { logicalId: skillId, resolvedVersion: version, digest, source: pin.source, files: { ...candidate.files } };
}

/** Parse only an explicit exact source/ID/version/content pin, not a display name. */
export function professionalSelection(value) {
  if (typeof value !== 'string') return null;
  try {
    const pin = JSON.parse(value);
    return Array.isArray(pin) && pin.length === 4 && pin.every(part => typeof part === 'string' && part.length > 0) &&
      /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,159}$/.test(pin[0]) && !/\s/.test(pin[1]) &&
      isSemVer(pin[2]) && /^sha256:[a-f0-9]{64}$/.test(pin[3]) ? pin : null;
  } catch { return null; }
}

export const professionalMatchKey = ({ source, candidate: { manifest } }) =>
  JSON.stringify([source, manifest.skillId, manifest.version, manifest.digest]);

const normalizePurpose = value => typeof value === 'string'
  ? value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase() : '';

export function matchesProfessionalMetadata(need, entry) {
  return entry.id === need.id || entry.name === need.id ||
    normalizePurpose(entry.description) === normalizePurpose(need.description);
}

/** Match already authorized metadata. Read only selected bodies; the caller's guarded
 * ports own the real request/byte/time budget. Positive matches do not prove absence
 * or uniqueness throughout the inventory. No pagination, directory scan or cache. */
export async function matchProfessionalCandidates(need, entries, { selection, selectCandidates, verifyApplicability,
  readCandidate, signal, inventoryComplete = true, occupied = false, unresolvedCandidates = false }) {
  const indexed = new Map(entries.map(entry => [JSON.stringify([entry.source, entry.id]), entry]));
  const matches = [], checked = new Set();
  let uncertain = indexed.size !== entries.length;
  const result = () => ({
    complete: inventoryComplete && !uncertain && !unresolvedCandidates && checked.size === entries.length,
    ...(uncertain || unresolvedCandidates ? { unresolvedCandidates: true } : {}),
    occupied, matches
  });
  if (uncertain) return result();
  const pin = selection === undefined ? null : professionalSelection(selection);
  if (selection !== undefined && !pin) return { ...result(), complete: false };
  async function inspect(keys) {
    for (const key of keys) {
      if (checked.has(key)) continue;
      signal?.throwIfAborted();
      checked.add(key);
      const entry = indexed.get(key);
      try {
        const candidate = await readCandidate(entry);
        if (!candidate || candidate.manifest.skillId !== entry.id || candidate.manifest.name !== entry.name) {
          uncertain = true; continue;
        }
        checkProfessionalSkill(candidate);
        const match = { candidate, source: entry.source, approved: true };
        if (pin && professionalMatchKey(match) !== JSON.stringify(pin)) { uncertain = true; continue; }
        const applicable = await verifyApplicability(need, candidate, entry);
        signal?.throwIfAborted();
        if (applicable === true) matches.push(match);
        else if (applicable !== false) uncertain = true;
      } catch (error) {
        if (signal?.aborted || error?.code === 'FKA_SCOPE_DENIED') throw error;
        uncertain = true;
        if (error?.code === 'FKA_BUDGET_EXHAUSTED' || error?.code === 'FKA_DEADLINE') return;
      }
    }
  }
  if (pin) {
    const key = JSON.stringify(pin.slice(0, 2));
    if (indexed.has(key)) await inspect([key]);
    return { ...result(), complete: false }; // A targeted read is not an absence proof.
  }
  const exact = [...indexed].filter(([, entry]) => matchesProfessionalMetadata(need, entry)).map(([key]) => key);
  await inspect(exact);
  if (uncertain) return result();
  const remaining = [...indexed].filter(([key]) => !checked.has(key));
  if (!remaining.length) return result();
  // A positive exact match usually finishes the search. If the catalog named
  // unreadable alternatives, let the existing selector assess their purpose.
  const hasMatch = matches.length > 0;
  if (hasMatch) {
    if (!remaining.some(([, entry]) => entry.unavailable)) return result();
    if (!selectCandidates) {
      uncertain = true;
      return result();
    }
  }
  let selected;
  try {
    const [firstKey, firstEntry] = remaining[0];
    selected = remaining.length === 1 && !firstEntry.unavailable ? [firstKey] : await selectCandidates?.(need,
      remaining.map(([key, { id, name, description, source }]) => ({ key, id, name, description, source })));
  } catch (error) {
    if (signal?.aborted || error?.code === 'FKA_SCOPE_DENIED') throw error;
    uncertain = hasMatch;
    return { ...result(), complete: false };
  }
  signal?.throwIfAborted();
  if (!Array.isArray(selected) || selected.some(key => !indexed.has(key))) {
    uncertain = hasMatch;
    return { ...result(), complete: false };
  }
  await inspect([...new Set(selected)]);
  return result();
}

/** Only independent authorized results contribute matches. Absence requires every
 * relevant source to finish; an explicitly denied source contributes no candidates. */
export function mergeProfessionalSearchResults(results) {
  const valid = results.filter(result => result && result.denied !== true && Array.isArray(result.matches));
  const matches = new Map(), conflicts = new Set();
  for (const result of valid) for (const match of result.matches) {
    const key = professionalMatchKey(match);
    if (matches.has(key) && matches.get(key).candidate.hash !== match.candidate.hash) conflicts.add(key);
    else matches.set(key, match);
  }
  for (const key of conflicts) matches.delete(key);
  const unresolvedCandidates = conflicts.size > 0 || valid.some(result => result.unresolvedCandidates === true);
  return { complete: results.length > 0 && valid.length === results.length && !unresolvedCandidates && valid.every(result => result.complete === true),
    ...(unresolvedCandidates ? { unresolvedCandidates: true } : {}),
    occupied: results.some(result => result?.occupied === true),
    denied: results.length > 0 && results.every(result => result?.denied === true), matches: [...matches.values()] };
}
