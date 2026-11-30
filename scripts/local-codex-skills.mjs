import { spawn } from 'node:child_process';
import { lstat, mkdir, readdir, realpath, rename, symlink, unlink } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { artifactDigest, professionalSkillFileHashes } from '../src/shared/artifact-identity.mjs';
import { validateSkillName } from '../src/author/skill-document.mjs';
import { collectionRootSkillPath } from '../src/author/collections.mjs';
import { matchProfessionalCandidates, matchesProfessionalMetadata, professionalSelection } from '../src/author/professional-skills.mjs';
import { readRegularResource } from '../src/runtime/task-resources.mjs';

const inside = (root, file) => {
  const relative = path.relative(root, file);
  return !!relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
const optionalStat = file => lstat(file).catch(error => {
  if (error.code !== 'ENOENT') throw error;
});
const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const nativeSource = file => 'codex-skill:' + artifactDigest(file).slice(7);

/** Ask a separate Codex App Server for its native catalog, without waiting on the calling agent. */
function codexSkills(workspace, signal) {
  const timeout = AbortSignal.timeout(15000);
  const effectiveSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  effectiveSignal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn('codex', ['app-server', '--listen', 'stdio://'], {
      cwd: workspace, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], signal: effectiveSignal
    });
    let result, failure;
    const stop = error => {
      failure ??= error;
      child.stdin.end();
      if (error) child.kill();
    };
    const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    child.stderr.resume();
    child.stdin.on('error', error => { if (!result) stop(error); });
    child.on('error', error => { failure ??= error; });
    createInterface({ input: child.stdout }).on('line', line => {
      if (Buffer.byteLength(line) > 4 * 1024 * 1024) return stop(new Error('Codex Skill catalog exceeds the local read budget'));
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (!message.id) return;
      if (message.error) return stop(new Error('Codex Skill catalog is unavailable'));
      if (message.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'skills/list', params: { cwds: [workspace], forceReload: true } });
      } else if (message.id === 2) {
        result = message.result?.data?.[0];
        stop();
      }
    });
    child.once('close', code => {
      if (failure || !result || code || effectiveSignal.aborted) {
        reject(failure ?? effectiveSignal.reason ?? new Error('Codex Skill catalog closed without a result'));
      } else resolve(result);
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'flowkit-local', version: '1' } } });
  });
}

async function nativeCandidate(entry, file, collection, signal) {
  const directory = path.dirname(file);
  const files = {};
  let total = 0;
  async function add(relative) {
    const candidate = path.join(directory, relative);
    const limit = Math.min(262144, 1048576 - total);
    if (Object.keys(files).length >= 64 || limit < 1) {
      throw new Error('Codex Skill files are not within the portable text resource budget');
    }
    const bytes = await readRegularResource(candidate, limit, signal, directory);
    total += bytes.length;
    files[relative] = text.decode(bytes);
  }
  async function walk(relative) {
    const root = path.join(directory, relative);
    const stat = await optionalStat(root);
    if (!stat) return;
    if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(root) !== root) {
      throw new Error('Codex Skill resources contain an unowned link');
    }
    for (const member of await readdir(root, { withFileTypes: true })) {
      if (!/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(member.name) || member.isSymbolicLink()) {
        throw new Error('Codex Skill resources contain an unsupported name or link');
      }
      const child = relative + '/' + member.name;
      if (member.isDirectory()) await walk(child);
      else await add(child);
    }
  }
  validateSkillName(entry.name);
  await add('SKILL.md');
  for (const folder of ['references', 'scripts', 'assets']) await walk(folder);
  const fileHashes = professionalSkillFileHashes(files);
  const digest = artifactDigest(JSON.stringify(fileHashes));
  const manifest = { kind: 'professional', format: 'codex-native', collectionId: collection.id, skillId: entry.name,
    name: entry.name, version: '0.0.0+' + digest.slice(7, 23), description: entry.description, files: fileHashes, digest };
  return { files, manifest, hash: artifactDigest(JSON.stringify(manifest)) };
}

/** Adapt the authority of one explicitly authorized workspace to the existing publication and Skill ports. */
export async function createLocalCodexSkills({ workspace, root, collection, collectionIds = [collection.id],
  knownCollectionIds = collectionIds, resolveCollection = id => id === collection.id ? collection : null,
  resolveProjection = id => resolveCollection(id), allowProjection = () => true, get, put, readCatalog = codexSkills }) {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) throw new TypeError('codexSkillsWorkspace must be an absolute directory');
  const cwd = await realpath(workspace);
  const agents = path.join(cwd, '.agents');
  const skills = path.join(agents, 'skills');
  for (const directory of [agents, skills]) {
    const stat = await optionalStat(directory);
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error('Codex Skill root must be a workspace-owned directory');
  }
  await mkdir(skills, { recursive: true });
  if (!inside(cwd, await realpath(skills))) throw new Error('Codex Skills directory is outside its authorized workspace');
  await mkdir(root, { recursive: true });
  root = await realpath(root);
  const authorized = new Set(collectionIds), known = new Set([...knownCollectionIds, ...collectionIds]);
  const paths = id => {
    const name = 'flowkit-' + artifactDigest(id).slice(7, 27);
    return { name, active: path.join(skills, name), backup: path.join(agents, name + '.previous') };
  };
  if (new Set([...known].map(id => paths(id).name)).size !== known.size) throw new Error('Native collection mapping identity collision');
  const ownedPaths = [...known].map(id => paths(id).active);
  const ownedPath = file => inside(root, file) || ownedPaths.some(directory => inside(directory, file));
  function scopeId(scope = {}) {
    const id = scope.collectionId ?? scope.collection?.id ?? (authorized.size === 1 ? authorized.values().next().value : undefined);
    if (!authorized.has(id) || scope.collection?.id && scope.collection.id !== id ||
        scope.requestContext && !scope.requestContext.authorizedCollections?.includes(id)) {
      throw Object.assign(new Error('Native collection scope is not authorized'), { code: 'FKA_SCOPE_DENIED' });
    }
    return id;
  }
  const receiptKey = target => 'codex-skill-generation:' + artifactDigest(target);
  const suspendedKey = id => 'codex-skill-suspended:' + artifactDigest(id);
  const sourceKey = source => 'codex-skill-source:' + source;
  let mappingWork = Promise.resolve();
  function withMapping(operation) {
    const next = mappingWork.then(operation);
    mappingWork = next.catch(() => {});
    return next;
  }
  async function projectionTarget(id, receipt, { verifyEntry = true } = {}) {
    const projected = await resolveProjection(id, receipt);
    if (!projected || projected.id !== id) throw new Error('Native generation does not belong to the selected collection');
    const generation = await realpath(receipt.discoveryRoot);
    const target = await realpath(path.join(generation, projected.directory));
    if (path.dirname(generation) !== root || path.dirname(target) !== generation) {
      throw new Error('Codex generation is outside the publication root');
    }
    if (verifyEntry) {
      const rootSkill = path.join(generation, collectionRootSkillPath(projected));
      if (!(await lstat(rootSkill)).isFile() || !inside(target, await realpath(rootSkill))) {
        throw new Error('Codex generation is missing its collection entry');
      }
    }
    return target;
  }
  async function readLink(link, id, options) {
    const stat = await optionalStat(link);
    if (!stat) return;
    if (!stat.isSymbolicLink()) throw new Error('Refusing to replace an existing Codex Skill directory');
    const target = await realpath(link);
    const receipt = get(receiptKey(target));
    if (!receipt || !inside(root, target) || await projectionTarget(id, receipt, options) !== target) {
      throw new Error('Codex Skill mapping is not owned by this collection');
    }
    return { target, receipt };
  }
  async function mapped(id) {
    const { active, backup } = paths(id);
    const current = await readLink(active, id);
    if (current) return current;
    const previous = await readLink(backup, id);
    if (previous && await allowProjection(id, previous.receipt)) {
      await rename(backup, active);
      return previous;
    }
  }
  async function switchMapping(id, expected, next, signal) {
    const { name, active, backup } = paths(id);
    signal?.throwIfAborted();
    const current = await mapped(id);
    if (JSON.stringify(current?.receipt ?? null) !== JSON.stringify(expected)) return false;
    if (next && !await allowProjection(id, next)) return false;
    const target = next && await projectionTarget(id, next);
    if (await readLink(backup, id)) await unlink(backup);
    if (!next) {
      if (current) await unlink(active);
      if (get(suspendedKey(id))) put(suspendedKey(id), null);
      return true;
    }
    const prior = get(receiptKey(target));
    if (prior && JSON.stringify(prior) !== JSON.stringify(next)) throw new Error('Native generation receipt differs');
    put(receiptKey(target), next);
    const staged = path.join(agents, name + '.stage-' + randomUUID());
    await symlink(target, staged, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      signal?.throwIfAborted();
      if (!await allowProjection(id, next)) return false;
      if (current) await rename(active, backup);
      await rename(staged, active);
      if (current) await unlink(backup);
    } catch (error) {
      await mapped(id);
      throw error;
    } finally {
      if (await optionalStat(staged)) await unlink(staged);
    }
    if (get(suspendedKey(id))) put(suspendedKey(id), null);
    return true;
  }
  // Only withdraw links for known, exact owned projections. Keep their
  // generation and the original saved operation; never delete Skill files.
  async function reconcile({ ids = [...known], restore, signal } = {}) {
    return withMapping(async () => {
      // Revocation needs the exact link and its receipt, even if its projected entry is missing.
      const ownershipOnly = { verifyEntry: false };
      const eligible = (id, receipt) => authorized.has(id) && allowProjection(id, receipt);
      const remaining = [];
      const failures = [];
      const recordFailure = error => {
        signal?.throwIfAborted();
        failures.push(error);
      };
      const withdrawLink = async (id, link, expected) => {
        if (!expected) return;
        signal?.throwIfAborted();
        const actual = await readLink(link, id, ownershipOnly);
        if (!actual) return;
        if (actual.target !== expected.target) throw new Error('Native projection changed during withdrawal: ' + id);
        signal?.throwIfAborted();
        await unlink(link);
      };
      const withdraw = async ({ id, active, backup, current, previous }) => {
        put(suspendedKey(id), (current ?? previous).receipt);
        await withdrawLink(id, active, current).catch(recordFailure);
        await withdrawLink(id, backup, previous).catch(recordFailure);
      };
      // Complete independent withdrawals before a damaged projection can stop startup.
      for (const id of ids) {
        if (!known.has(id)) throw new Error('Unknown native mapping identity');
        signal?.throwIfAborted();
        const { active, backup } = paths(id);
        const beforeRead = failures.length;
        const current = await readLink(active, id, ownershipOnly).catch(recordFailure);
        const previous = await readLink(backup, id, ownershipOnly).catch(recordFailure);
        const candidate = current ?? previous;
        const mapping = { id, active, backup, current, previous, ownershipUncertain: failures.length !== beforeRead };
        try {
          if (candidate && !await eligible(id, candidate.receipt)) await withdraw(mapping);
          else remaining.push(mapping);
        } catch (error) { recordFailure(error); }
      }
      for (const mapping of remaining) {
        signal?.throwIfAborted();
        const { id, current, previous, active, backup, ownershipUncertain } = mapping;
        const candidate = current ?? previous;
        const suspended = suspendedKey(id);
        try {
          // The Host verifier checks all bytes of the immutable generation.
          if (candidate) {
            try {
              if (restore) await restore(id, candidate.receipt, signal);
              else await projectionTarget(id, candidate.receipt);
            } catch (cause) {
              recordFailure(Object.assign(new Error('Native projection requires reconciliation for ' + id, { cause }),
                { code: 'FKA_DISCOVERY_PENDING' }));
              await withdraw(mapping);
              continue;
            }
          }
          // Uncertain link ownership blocks promotion and clearing recovery state for this collection.
          if (ownershipUncertain) continue;
          if (candidate) {
            if (current) await withdrawLink(id, backup, previous);
            else {
              const pending = await readLink(backup, id, ownershipOnly);
              if (pending?.target !== previous.target || await optionalStat(active)) {
                throw new Error('Native projection changed during restoration: ' + id);
              }
              signal?.throwIfAborted();
              await rename(backup, active);
            }
            if (get(suspended)) put(suspended, null);
          } else {
            const receipt = get(suspended);
            if (receipt && restore && await eligible(id, receipt)) {
              await restore(id, receipt, signal);
              if (!await switchMapping(id, null, receipt, signal)) throw new Error('Native projection changed during restoration');
            }
          }
        } catch (error) { recordFailure(error); }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) {
        throw Object.assign(new AggregateError(failures, 'Native projection requires reconciliation\n' +
          failures.map(error => error?.message ?? String(error)).join('\n')), { code: 'FKA_DISCOVERY_PENDING' });
      }
    });
  }

  function allowedEntry(entry) {
    return entry.scope === 'repo' && typeof entry.path === 'string' && path.isAbsolute(entry.path) &&
      path.basename(entry.path).toLowerCase() === 'skill.md' && typeof entry.name === 'string' &&
      (inside(cwd, entry.path) || inside(root, entry.path));
  }

  async function resolveExact(pin, scope = {}) {
    const { signal } = scope;
    if (!pin.source?.startsWith('codex-skill:')) return { status: 'unavailable' };
    const id = scopeId(scope), collection = await resolveCollection(id);
    if (!collection) return { status: 'denied' };
    try {
      const page = await readCatalog(cwd, signal);
      const remembered = get?.(sourceKey(pin.source));
      for (const entry of page.skills ?? []) {
        if (!allowedEntry(entry) || entry.name !== pin.id) continue;
        const catalogPath = path.resolve(entry.path);
        if (ownedPath(catalogPath)) continue;
        const sameCatalogPath = nativeSource(catalogPath) === pin.source || catalogPath === remembered?.catalogPath;
        let file;
        try { file = await realpath(entry.path); }
        catch (error) {
          if (sameCatalogPath && (error.code !== 'ENOENT' || entry.enabled === false)) {
            return { status: 'denied' };
          }
          continue;
        }
        if (nativeSource(file) !== pin.source && !sameCatalogPath) continue;
        if (entry.enabled === false || !inside(cwd, file) || inside(root, file) || nativeSource(file) !== pin.source) {
          return { status: 'denied' };
        }
        const candidate = await nativeCandidate(entry, file, collection, signal);
        if (candidate.manifest.version !== pin.version || candidate.manifest.digest !== pin.digest) return { status: 'denied' };
        put?.(sourceKey(pin.source), { catalogPath, file });
        return { status: 'resolved', value: { candidate, source: pin.source, authorized: true } };
      }
      // Losing catalog authorization is distinct from the installed material disappearing.
      const knownFile = remembered && (await optionalStat(remembered.catalogPath) || await optionalStat(remembered.file));
      return { status: knownFile || page.errors?.length || !Array.isArray(page.skills) ? 'denied' : 'unavailable' };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { status: 'denied' };
    }
  }

  return {
    discovery: {
      root,
      readMapping: (scope = {}) => withMapping(async () => {
        const mapping = await mapped(scopeId(scope));
        return mapping?.receipt ?? null;
      }),
      observeMapping: scope => withMapping(async () => {
        const { mapping, files, signal, withdrawn } = scope;
        const id = scopeId(scope);
        const physical = await mapped(id);
        if (!physical || JSON.stringify(physical.receipt) !== JSON.stringify(mapping)) return false;
        let page;
        try { page = await readCatalog(cwd, signal); }
        catch (error) {
          if (signal?.aborted) throw error;
          return false;
        }
        signal?.throwIfAborted();
        if (!Array.isArray(page?.skills)) return false;
        // This receipt proves the exact projection was observed. Catalog errors
        // outside it matter only when searching for the absence of a Skill.
        const active = paths(id).active;
        for (const { path: errorPath } of page.errors ?? []) {
          if (typeof errorPath !== 'string' || !path.isAbsolute(errorPath)) return false;
          const reported = path.resolve(errorPath);
          if (reported === active || inside(active, reported)) return false;
          const file = await realpath(reported).catch(() => reported);
          if (file === physical.target || inside(physical.target, file)) return false;
        }
        const observed = new Set();
        const previous = withdrawn?.previousMapping && await projectionTarget(id, withdrawn.previousMapping).catch(() => null);
        const withdrawnPaths = withdrawn ? [active, previous].filter(Boolean).map(directory =>
          path.join(directory, 'skills', withdrawn.name, 'SKILL.md')) : [];
        for (const entry of page.skills) {
          if (!allowedEntry(entry) || entry.enabled === false) continue;
          const file = await realpath(entry.path).catch(() => null);
          if (withdrawnPaths.includes(path.resolve(entry.path)) || file && withdrawnPaths.includes(file)) return false;
          if (file && inside(physical.target, file)) observed.add(file);
        }
        return files.every(file => observed.has(path.join(mapping.discoveryRoot, file)));
      }),
      compareAndSetMapping: scope => withMapping(() =>
        switchMapping(scopeId(scope), scope.expected, scope.next, scope.signal)),
      // A legitimate revocation/rename withdrawal is distinguishable from
      // a missing or manually replaced mapping. Only this exact receipt can
      // authorize a pending publication to CAS from an empty mapping.
      confirmWithdrawnMapping: scope => withMapping(async () => {
        const id = scopeId(scope), { active, backup } = paths(id);
        if (await optionalStat(active) || await optionalStat(backup)) return false;
        const receipt = get(suspendedKey(id));
        return !!receipt && JSON.stringify(receipt) === JSON.stringify(scope.expected) &&
          !!await resolveProjection(id, receipt);
      })
    },
    reconcile,
    async search(scope) {
      const { id, description, node, signal } = scope;
      const collection = await resolveCollection(scopeId(scope));
      if (!collection) return { denied: true, complete: false, matches: [] };
      try {
        const selected = professionalSelection(scope.selection);
        if (selected?.[0].startsWith('codex-skill:')) {
          const [source, skillId, version, digest] = selected;
          const resolved = await resolveExact({ source, id: skillId, version, digest }, { ...scope, signal });
          if (resolved.status !== 'resolved') return { complete: false, matches: [], denied: resolved.status === 'denied' };
          const candidate = resolved.value.candidate;
          return matchProfessionalCandidates({ id, description, node }, [{ source, id: skillId,
            name: candidate.manifest.name, description: candidate.manifest.description }], { ...scope,
            inventoryComplete: false, readCandidate: () => candidate });
        }
        const page = await readCatalog(cwd, signal);
        if (!Array.isArray(page?.skills)) return { complete: false, matches: [] };
        let inventoryComplete = !page.errors?.length, occupied = false, unresolvedCandidates = false;
        const markUnavailable = entry => {
          inventoryComplete = false;
          unresolvedCandidates ||= matchesProfessionalMetadata(scope, { ...entry, id: entry.name });
        };
        const entries = new Map();
        for (const entry of page.skills.filter(allowedEntry)) {
          const catalogPath = path.resolve(entry.path);
          // Our publication is a projection, not a second authority.
          if (ownedPath(catalogPath)) continue;
          if (entry.enabled === false) { occupied ||= entry.name === id; continue; }
          const file = await realpath(entry.path).catch(() => null);
          if (file && inside(root, file)) continue;
          if (!inside(cwd, file ?? catalogPath)) { markUnavailable(entry); continue; }
          occupied ||= entry.name === id;
          if (typeof entry.description !== 'string' || !entry.description.trim()) { markUnavailable(entry); continue; }
          // Keep authorized metadata available to purpose matching while the
          // body is missing. Only a verified real path can supply Skill bytes.
          if (!file) inventoryComplete = false;
          const source = nativeSource(file ?? catalogPath);
          entries.set(JSON.stringify([source, entry.name]), { id: entry.name, name: entry.name,
            description: entry.description, source, entry, file, unavailable: !file });
        }
        const result = await matchProfessionalCandidates({ id, description, node }, [...entries.values()], { ...scope,
          inventoryComplete, occupied, unresolvedCandidates,
          readCandidate: ({ entry, file }) => file && nativeCandidate(entry, file, collection, signal) });
        for (const match of result.matches) {
          const { entry, file } = entries.get(JSON.stringify([match.source, match.candidate.manifest.skillId]));
          put?.(sourceKey(match.source), { catalogPath: path.resolve(entry.path), file });
        }
        return result;
      } catch (error) {
        if (signal?.aborted || error?.code === 'FKA_SCOPE_DENIED') throw error;
        return { complete: false, matches: [] };
      }
    },
    resolveExact,
    async resolve(pin, scope) { return (await resolveExact(pin, scope)).value ?? null; }
  };
}
