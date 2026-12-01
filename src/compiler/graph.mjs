import { diagnostic } from './source.mjs';
import { declaredWrites } from './dataflow.mjs';
import { EXIT, adjacency, reachableFrom, findBackEdges, dominators, forwardAnalysis } from './graph-algorithms.mjs';

const edgeKey = edge => JSON.stringify([edge.from, edge.to, edge.role, edge.path]);
const repairWitnessLimit = 8;
const repairEdge = ({ from, to, role, path }) => ({ from, to, role, optionPath: path });

/** Build reference, execution and folded graphs separately; they have different edge semantics. */
export function analyzeGraph(literal, context) {
  const nodes = literal.definition.nodes;
  const byId = new Map(nodes.map(node => [node.id, node]));
  const ids = [...byId.keys()];
  const diagnostics = [];
  const indices = new Map(ids.map((id, index) => [id, index]));
  const edges = [];
  const regions = new Map();
  const owners = new Map();
  const parallelOwners = new Map();
  const subflowBranches = new Map();
  const loops = new Map(nodes.filter(node => node.type === 'loop').map(node => [node.id, node]));
  const report = (code, id, path, message, repair) => {
    const pointer = `/nodes/${indices.get(repair?.edge?.from ?? id)}`;
    const location = literal.locations.get(pointer + (repair?.edge?.optionPath ?? path)) ?? literal.locations.get(pointer);
    diagnostics.push(diagnostic(context.source, code, message, location, id, repair));
  };
  const add = (node, target, role, path) => {
    if (target === undefined) return;
    edges.push({ from: node.id, to: target, role, path });
    if (!byId.has(target)) report('FK_C015', node.id, path, `Unknown referenced node: ${target}`);
  };
  for (const node of nodes) {
    if (['agent', 'action'].includes(node.type)) {
      add(node, node.next, 'next', '/next');
      if (node.type === 'action') add(node, node.onError, 'action-error', '/onError');
    }
    else if (node.type === 'verification') {
      add(node, node.onSuccess, 'verification-success', '/onSuccess'); add(node, node.onFailure, 'verification-failure', '/onFailure');
    } else if (node.type === 'condition') node.branches.forEach((branch, index) => add(node, branch.next, 'condition-branch', `/branches/${index}/next`));
    else if (node.type === 'parallel') {
      node.branches.forEach((id, index) => add(node, id, 'parallel-member', `/branches/${index}`));
      add(node, node.join.next, 'parallel-join', '/join/next');
    } else if (node.type === 'loop') {
      add(node, node.body, 'loop-body', '/body'); add(node, node.onSuccess, 'loop-success', '/onSuccess'); add(node, node.onMaxExceeded, 'loop-exhausted', '/onMaxExceeded');
    } else if (node.type === 'human') {
      add(node, node.onApprove, 'human-approve', '/onApprove'); add(node, node.onReject, 'human-reject', '/onReject');
      add(node, node.onDecline, 'human-decline', '/onDecline');
    }
  }
  if (diagnostics.length) return { graph: null, diagnostics };
  function humanRepair(node, rule, edge, incoming) {
    const decline = byId.get(node.onDecline);
    const detail = { ownerHumanId: node.id, rule, expectedReturn: node.id,
      ...(decline?.type === 'terminal' && decline.status === 'failed' ? { expectedFailureExit: decline.id } : {}),
      ...(edge ? { edge: repairEdge(edge) } : {}) };
    if (edge && incoming) {
      const witness = [detail.edge];
      let previous = incoming.get(edge.from);
      while (previous && witness.length < repairWitnessLimit) {
        witness.push(repairEdge(previous));
        previous = incoming.get(previous.from);
      }
      detail.witness = witness.reverse();
      if (previous) detail.witnessTruncated = true;
    }
    return detail;
  }
  for (const edge of edges.filter(edge => edge.role === 'human-decline')) {
    const node = byId.get(edge.from);
    const decline=byId.get(node.onDecline);
    if (decline.type!=='terminal' || decline.status!=='failed') {
      report('FK_C060',node.id,'/onDecline','Decline must route to a failed terminal',humanRepair(node,'decline-failed-terminal',edge));
    }
  }
  const reached = reachableFrom(ids[0], adjacency(ids, edges));
  for (const id of ids) if (!reached.has(id)) report('FK_C017', id, '/id', 'Node is unreachable from the first declaration');
  function own(region, id, code, repair) {
    if (owners.has(id) && owners.get(id) !== region.id) report(code, region.id, '', `Node ${id} belongs to multiple regions`, repair);
    else owners.set(id, region.id);
    region.members.add(id);
  }
  for (const node of nodes.filter(node => node.type === 'parallel')) {
    const region = { id: node.id, kind: 'parallel', members: new Set(), backEdges: new Set() };
    regions.set(node.id, region);
    if (node.branchMode==='subflow') {
      const byBranch=new Map();
      subflowBranches.set(node.id,byBranch);
      const boundary=node.join.next;
      const groupMembers=new Set();
      for (const [index,id] of node.branches.entries()) {
        const membership=new Set();
        const queue=[id];
        while (queue.length) {
          const target=queue.pop();
          if (target===boundary || membership.has(target)) continue;
          if (target===node.id || target===ids[0]) {
            report('FK_C024',node.id,`/branches/${index}`,'A subflow cannot enter its own group or the workflow entry');
            continue;
          }
          membership.add(target);
          for (const edge of edges) if (edge.from===target) queue.push(edge.to);
        }
        if (!membership.size || [...membership].some(member=>groupMembers.has(member))) {
          report('FK_C024',node.id,`/branches/${index}`,'Subflows must have nonempty, disjoint interiors and meet only at the join');
        }
        for (const member of membership) groupMembers.add(member);
        byBranch.set(id,membership);
        for (const edge of edges) {
          if (membership.has(edge.to) && !membership.has(edge.from)
            && !(edge.from===node.id && edge.to===id && edge.role==='parallel-member')) {
            report('FK_C024',edge.from,edge.path,'Reference enters an isolated parallel subflow');
          }
        }
      }
      continue;
    }
    node.branches.forEach((id, index) => {
      if (!['agent', 'action', 'verification'].includes(byId.get(id).type)) report('FK_C022', node.id, `/branches/${index}`, 'Invalid parallel member type');
      if (parallelOwners.has(id)) report('FK_C024', node.id, `/branches/${index}`, 'Parallel members must have a single occurrence and owner');
      parallelOwners.set(id, node.id); own(region, id, 'FK_C024');
    });
  }
  for (const edge of edges) if (parallelOwners.has(edge.to) &&
    !(edge.role === 'parallel-member' && parallelOwners.get(edge.to) === edge.from)) {
    report('FK_C024', edge.from, edge.path, 'Parallel member referenced outside its owner');
  }
  if (subflowBranches.size) {
    const members=[...subflowBranches.values()].flatMap(branches=>[...branches.values()]);
    for (const id of ids) if (members.filter(branch=>branch.has(id)).length>8) {
      report('FK_C022',id,'/id','Interactive subflows allow up to eight nested branch scopes');
    }
  }

  const repairEdges=id=>edges.filter(edge=>edge.from===id && edge.role!=='parallel-member');
  function repairRegion(node, kind, start, stop) {
    const region = { id: node.id, kind, members: new Set(), backEdges: new Set(), body: kind === 'loop' ? stop : undefined };
    regions.set(node.id, region);
    const isFailureExit = edge => kind === 'human' && edge.to === node.onDecline
      && ['verification-failure','action-error'].includes(edge.role);
    region.hasFailureExit = false;
    if (kind === 'loop') own(region, stop, 'FK_C042');
    const failureEdge = edges.find(edge => edge.from === (kind === 'loop' ? stop : node.id) &&
      edge.role === (kind === 'loop' ? 'verification-failure' : 'human-reject'));
    const incoming = new Map();
    const humanDetail = (rule, edge) => kind === 'human' ? humanRepair(node, rule, edge, incoming) : undefined;
    if (!failureEdge) {
      report(kind === 'loop' ? 'FK_C042' : 'FK_C060', node.id, kind === 'loop' ? '/body' : '/onReject',
        'Repair must begin with a declared failure route outside a leaf parallel group', humanDetail('repair-entry'));
      return region;
    }
    const stack = [failureEdge];
    const repair = new Set();
    let invalidEdge;
    let failureExitEdge;
    while (stack.length) {
      const item = stack.pop();
      if (item.to === stop) { region.backEdges.add(edgeKey(item)); continue; }
      if (isFailureExit(item)) { region.hasFailureExit = true; failureExitEdge ??= item; continue; }
      if (repair.has(item.to)) continue;
      const current = byId.get(item.to);
      if (kind === 'loop' && item.to === node.id) { report('FK_C047', item.from, '', 'Repair must return to the body, not the loop container'); continue; }
      const allowed = kind === 'loop' ? ['agent', 'action', 'condition']
        : node.onDecline ? ['agent','action','condition','verification'] : ['agent', 'action'];
      if (!allowed.includes(current.type) && !(context.subflows && kind==='loop' && current.type==='parallel')) {
        const code = kind === 'human' ? 'FK_C061' : current.type === 'parallel' ? 'FK_C043'
          : current.type === 'loop' ? 'FK_C045' : current.type === 'human' ? 'FK_C046' : 'FK_C042';
        invalidEdge ??= item;
        const failureExit = kind === 'human' && item.to === node.onDecline;
        const message = failureExit ? 'Only Verification.onFailure or Action.onError can use the declared repair failure exit'
          : `Invalid ${kind} repair member: ${current.type}`;
        report(code, current.id, '', message, humanDetail(failureExit ? 'repair-failure-exit' : 'repair-member', item));
        continue;
      }
      repair.add(current.id);
      if (kind === 'human') incoming.set(current.id, item);
      own(region, current.id, kind === 'loop' ? 'FK_C042' : 'FK_C060',
        owners.has(current.id) && owners.get(current.id) !== node.id ? humanDetail('repair-region-owner', item) : undefined);
      for (const edge of repairEdges(current.id)) stack.push(edge);
    }
    // A repair must be able to return. Failure exits must share the Human's failed terminal.
    const returning = new Set([stop]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const id of repair) if (!returning.has(id)) {
        const successors = repairEdges(id);
        if (successors.length && successors.every(edge => returning.has(edge.to) || isFailureExit(edge))) {
          returning.add(id); changed = true;
        }
      }
    }
    if (!region.backEdges.size || !returning.has(start) || [...repair].some(id => !returning.has(id))) {
      const blocked = kind === 'human' && [...repair].find(id => !returning.has(id));
      const edge = invalidEdge ?? (blocked ? repairEdges(blocked).find(edge => !returning.has(edge.to) && !isFailureExit(edge)) : undefined)
        ?? failureExitEdge ?? failureEdge;
      report(kind === 'loop' ? 'FK_C042' : 'FK_C060', node.id, kind === 'loop' ? '/body' : '/onReject',
        kind === 'human' && !region.backEdges.size ? 'Human repair needs a path back to its owner'
          : 'Repair paths must return to their owner or use the declared failure exit',
        humanDetail('repair-return', edge));
    }
    return region;
  }
  for (const node of loops.values()) {
    const body = byId.get(node.body);
    if (body.type !== 'verification') { report('FK_C041', node.id, '/body', 'Loop body must be a verification'); continue; }
    if (body.onSuccess !== node.id) report('FK_C042', body.id, '/onSuccess', 'Loop body success must return to its loop');
    if (body.onFailure === body.id) report('FK_C042', body.id, '/onFailure', 'Loop failure must enter its repair chain');
    repairRegion(node, 'loop', body.onFailure, body.id);
  }
  for (const node of nodes.filter(node => node.type === 'human')) repairRegion(node, 'human', node.onReject, node.id);

  for (const edge of edges) {
    const owner = owners.get(edge.to);
    if (owner && owners.get(edge.from) !== owner && edge.from !== owner) {
      const region = regions.get(owner);
      const code = region.kind === 'parallel' ? 'FK_C024'
        : byId.get(edge.from).type === 'action' ? 'FK_C044' : 'FK_C042';
      // Parallel diagnostics were already emitted with the explicit reference check.
      if (region.kind === 'loop' && ![...subflowBranches].some(([group,branches])=>
        owners.get(group)===owner && byId.get(group).join.next===edge.to
        && [...branches.values()].some(members=>members.has(edge.from)))) {
        report(code, edge.from, edge.path, 'Reference enters the interior of another region');
      }
      const review = byId.get(owner);
      if (region.kind === 'human' && review.onDecline && edge.to !== review.onReject) {
        report('FK_C060',edge.from,edge.path,'A bounded repair can only be entered at onReject',humanRepair(review,'repair-entry',edge));
      }
    }
    if (loops.has(edge.to)) {
      const target = regions.get(edge.to);
      const pass = target?.body === edge.from && edge.role === 'verification-success';
      if (!pass && owners.has(edge.from)) report('FK_C047', edge.from, edge.path, 'Illegal loop container reference from a region');
    }
  }
  if (owners.has(ids[0])) {
    const owner=regions.get(owners.get(ids[0]));
    const review = byId.get(owner.id);
    if (owner.kind !== 'human' || review.onDecline && ids[0] !== review.onReject) {
      report(owner.kind==='parallel'?'FK_C024':owner.kind==='human'?'FK_C060':'FK_C042',
        ids[0],'/id','Workflow entry cannot be an interior region member',
        owner.kind==='human' ? humanRepair(review,'repair-workflow-entry') : undefined);
    }
  }
  // A repair return may be shared, but normal approval/success/exhaustion cannot use it to loop.
  for (const region of regions.values()) {
    const node = byId.get(region.id);
    const exits = region.kind === 'human' ? ['onApprove','onDecline'] : region.kind === 'loop' ? ['onSuccess', 'onMaxExceeded'] : [];
    for (const field of exits) if (node[field] === region.id || region.members.has(node[field])) {
      report('FK_C080', region.id, `/${field}`, 'Region exit cannot re-enter its own body or repair chain');
    }
  }
  const writeSets = declaredWrites(nodes, parallelOwners);
  for (const node of nodes.filter(node => node.type === 'parallel')) {
    const written = new Set();
    node.branches.forEach((id, index) => {
      const members=subflowBranches.get(node.id)?.get(id);
      const keys=members ? new Set([...members].flatMap(member=>[...writeSets.get(member)])) : writeSets.get(id);
      for (const key of keys) {
        if (members && node.join.strategy==='any') continue;
        if (written.has(key)) report('FK_C026', node.id, `/branches/${index}`, `Parallel branches both declare key ${key}`);
        written.add(key);
      }
    });
  }
  for (const node of nodes.filter(node => node.type === 'human')) {
    if (nodes.some(other => other.id !== node.id && writeSets.get(other.id).has(node.id))) report('FK_C026', node.id, '/id', 'Human id conflicts with another declared write key');
  }
  if (diagnostics.length) return { graph: null, diagnostics };

  const executionEdges = [];
  const legalBackEdges = new Set([...regions.values()].flatMap(region => [...region.backEdges]));
  const repairJoin = group=>edges.some(edge=>edge.from===group && edge.role==='parallel-join' && legalBackEdges.has(edgeKey(edge)));
  for (const [id,branches] of subflowBranches) if (repairJoin(id)) {
    for (const edge of edges) if (edge.to===byId.get(id).join.next
      && [...branches.values()].some(members=>members.has(edge.from))) legalBackEdges.add(edgeKey(edge));
  }
  for (const edge of edges) {
    if (['loop-success', 'loop-exhausted', 'parallel-join'].includes(edge.role)) continue;
    const owner = owners.get(edge.from);
    if (owner && regions.get(owner).kind === 'loop' && regions.get(owner).body === edge.from) {
      const loop = byId.get(owner);
      if (edge.role === 'verification-success') executionEdges.push({ ...edge, to: loop.onSuccess, role: 'loop-pass' });
      else {
        executionEdges.push({ ...edge, role: 'loop-repair' });
        executionEdges.push({ ...edge, to: loop.onMaxExceeded, role: 'loop-exhausted' });
      }
    } else executionEdges.push({ ...edge, role: legalBackEdges.has(edgeKey(edge)) ? 'repair-return' : edge.role });
  }
  for (const [id, owner] of parallelOwners) executionEdges.push({ from: id, to: byId.get(owner).join.next,
    role:repairJoin(owner)?'repair-return':'parallel-return',path:'' });
  const acyclic = executionEdges.filter(edge => edge.role !== 'repair-return');
  for (const edge of findBackEdges(ids, acyclic)) report('FK_C080', edge.from, edge.path, 'Cycle is not an agreed repair return');
  if (diagnostics.length) return { graph: null, diagnostics };

  const outgoing = adjacency(ids, executionEdges);
  const domination = dominators(ids, executionEdges, ids[0]);
  const rootIds = ids.filter(id => !owners.has(id));
  const representative = id => owners.get(id) ?? id;
  // Retain the actual target so folding a human never skips a valid initial repair prefix.
  const foldedEdges = executionEdges.map(edge => ({ ...edge, sourceNode: edge.from, targetNode: edge.to,
    from: representative(edge.from), to: representative(edge.to) }))
    .filter(edge => edge.from !== edge.to);
  for (const edge of findBackEdges(rootIds, foldedEdges.filter(edge=>edge.role!=='repair-return'))) {
    report('FK_C080', edge.sourceNode, edge.path, 'Cycle crosses region boundaries');
  }
  if (diagnostics.length) return { graph: null, diagnostics };
  for (const node of nodes.filter(node => node.type === 'terminal')) foldedEdges.push({ from: node.id, to: EXIT, role: 'exit', path: '' });
  const forward = { ...forwardAnalysis(rootIds, foldedEdges, representative(ids[0])), entryTarget: ids[0] };
  for (const region of regions.values()) {
    const localIds = [region.id, ...region.members];
    const localSet = new Set(localIds);
    const localEdges = executionEdges.filter(edge => localSet.has(edge.from)).map(edge => ({ ...edge,
      sourceNode: edge.from, targetNode: edge.to, to: localSet.has(edge.to) ? edge.to : EXIT }));
    region.entryTargets = new Set([region.id, ...executionEdges.filter(edge => !localSet.has(edge.from) && localSet.has(edge.to)).map(edge => edge.to)]);
    if (localSet.has(ids[0])) region.entryTargets.add(ids[0]);
    region.entryForwards = new Map();
    for (const entry of region.entryTargets) {
      // Human repair prefixes may be entered before the first approval. Each entry has its own iteration cut.
      const cuts = region.kind === 'human' ? new Set(findBackEdges([entry, ...localIds.filter(id => id !== entry)], localEdges).map(edgeKey)) : null;
      const iterationEdges = localEdges.map(edge => ({ ...edge,
        to: cuts ? cuts.has(edgeKey(edge)) ? EXIT : edge.to : edge.role === 'repair-return' ? EXIT : edge.to }));
      region.entryForwards.set(entry, forwardAnalysis(localIds, iterationEdges, entry));
    }
    region.forward = region.entryForwards.get(region.id);
  }
  return { graph: { byId, referenceEdges: edges, executionEdges, outgoing, incoming: adjacency(ids, executionEdges, true),
    regions, owners, parallelOwners, subflowBranches, legalBackEdges, writeSets, dominators: domination, forward }, diagnostics };
}
