import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { authorCoreResult, authorInput, authorStage } from '../../src/author/host-target.mjs';
import { authorDocumentWork } from '../../src/author/document-work.mjs';
import { checkCandidate, prepareStandardSkill } from '../../src/author/standard-artifact.mjs';
import { createWorkflowPlan } from '../../src/author/workflow-plan.mjs';
import { loadInteractiveProgram } from '../../src/interactive/load.mjs';
import { evalWhen, isControlSignal, runArtifact } from '../../src/index.mjs';
import { artifactDigest } from '../../src/shared/artifact-identity.mjs';
import { defaultLayout, readWorkflowPageData } from '../../scripts/workflow-viewer.mjs';
import { exportTrust, newExportKey, publicDelivery, readPortableExport } from '../../scripts/local-mcp-artifacts.mjs';

test('Author retains large validated DTOs, separately from external admission and shape budgets', () => {
  const entries = Array.from({ length: 11642 }, (_, value) => ({ value }));
  const stage = { effectiveIntent: {}, authorizedRequest: {}, currentPlan: { entries }, candidate: {}, resourceSnapshot: {} };
  const result = { outcome: 'candidate-ready', coreIdentity: {}, state: stage };
  const budget = Buffer.byteLength(JSON.stringify(result));
  assert.deepEqual(authorStage(stage, budget, 'candidate'), stage);
  assert.deepEqual(authorCoreResult(result, budget), result);
  assert.throws(() => authorInput({ entries }, budget), { dtoLimit: {
    object: 'input', stage: 'admission', unit: 'members', actual: 10001, limit: 10000 } });
  assert.throws(() => authorCoreResult(result, budget - 1), error => error.dtoLimit?.object === 'core-result' &&
    error.dtoLimit.unit === 'bytes' && error.dtoLimit.actual === budget);
  const cyclic = {}; cyclic.self = cyclic;
  let reads = 0;
  const hidden = Object.defineProperty({}, 'hidden', { value: true });
  const accessor = { get unsafe() { reads++; throw new Error('not data'); } };
  for (const value of [hidden, accessor, cyclic, new Date(), Array(1), new Proxy({}, { ownKeys: () => { reads++; return []; } })]) {
    assert.throws(() => authorStage({ ...stage, value }, budget, 'candidate'), /plain JSON/);
  }
  const deep = Array.from({ length: 33 }).reduce(value => ({ value }), {});
  assert.throws(() => authorStage({ ...stage, deep }, budget * 2, 'candidate'), error => error.dtoLimit?.unit === 'depth');
  assert.equal(reads, 0);
});

test('long-document outline materializes every node and coverage fragment past 500', async () => {
  const nodes = Array.from({ length: 501 }, (_, index) => ({ id: `n-${index}`, name: `Step ${index}`,
    kind: index === 500 ? 'terminal' : 'action', purpose: `Purpose for step ${index}` }));
  const receipts = [], counts = { fragment: 0 };
  const work = authorDocumentWork({
    context: { materials: [{ id: 'probe', title: 'Fixture', content: 'Keep exact requirements and review rules.\n'.repeat(600) }] },
    request: { goal: 'Use the declared steps' }, readStep: () => undefined, saveStep: receipt => receipts.push(receipt),
    async runModel(kind, _description, input) {
      let value;
      if (kind === 'outline') value = { entryNodeId: nodes[0].id, nodes, coverage: [] };
      else if (kind === 'coverage') value = { coverage: [{ intentId: 'goal', status: 'covered', coveredBy: [nodes.at(-1).id] }] };
      else {
        assert.equal(kind, 'fragment');
        assert.equal(input.outline.length, nodes.length);
        counts.fragment++;
        value = { nodes: input.selected.map(({ id, kind: type }) => ({ id, options: type === 'terminal' ?
          { status: 'succeeded' } : { action: 'inspect', next: `n-${Number(id.slice(2)) + 1}` } })) };
      }
      return { value, execution: { requestId: 'fixture-' + kind } };
    },
  });
  const plan = await work.plan({ authorizedRequest: {}, effectiveIntent: { goals: [{ id: 'goal' }] } }, 'Use every section');
  assert.equal(counts.fragment, Math.ceil(nodes.length / 8));
  assert.equal(receipts.length, counts.fragment + 2);
  assert.deepEqual(plan.nodes.map(({ id }) => id), nodes.map(({ id }) => id));
  assert.deepEqual(plan.nodes.at(-1).options, { status: 'succeeded' });
  assert.deepEqual(plan.coverage[0].coveredBy, [nodes.at(-1).id]);
});

function branchWorkflow(size, dense, mode) {
  const at = index => index === size - 1 ? 'done' : `n-${index}`;
  const nodes = [];
  const effect = mode === 'standard' ? '' : "effect:'read-only',reads:[],";
  const action = (index, next) => `action('${at(index)}',{name:'Step ${index}',action:'read',${effect}writes:[],next:'${next}'})`;
  for (let index = 0; index < size - 1;) {
    if (dense && index + 3 < size - 1) {
      const arms = [1, 2, 3].map(offset => ({ when: ['flag === 1', 'flag === 2', 'true'][offset - 1], next: at(index + offset) }));
      nodes.push(`condition('${at(index)}',{name:'Choose ${index}',branches:${JSON.stringify(arms)}})`);
      for (let offset = 1; offset <= 3; offset++) nodes.push(action(index + offset, at(index + 4)));
      index += 4;
    } else {
      nodes.push(action(index, at(index + 1))); index++;
    }
  }
  nodes.push("terminal('done',{name:'Done',status:'succeeded'})");
  return `import {defineWorkflow,action,condition,terminal} from '@devcodex-labs/flowkit/dsl';\n` +
    `export default defineWorkflow({id:'scale',name:'Scale',version:'1.0.0',nodes:[${nodes.join(',\n')}]});`;
}

test('compiled graph, Program and signed fixture preserve the complete large workflow', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'flowkit-scale-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [mode, size, dense] of [['standard', 500, false], ['standard', 501, false],
    ['standard', 1000, true], ['interactive-p2', 500, false], ['interactive-p2', 501, false], ['interactive-p2', 1000, true]]) {
    await t.test(`${mode} ${size}${dense ? ' branching' : ' linear'}`, async () => {
      const file = path.join(dir, 'scale.workflow.js');
      await writeFile(file, branchWorkflow(size, dense, mode));
      const { candidate, diagnostics } = await prepareStandardSkill({ file, executionMode: mode,
        collectionId: 'scale', skillId: 'scale', name: 'scale', description: 'Size probe', version: '1.0.0', buildId: 'probe',
        hostProfile: { id: 'scale', digest: artifactDigest('scale') },
        safetyPolicies: [], compilerOptions: { projectRoot: dir, skillCheck: false } });
      assert.equal(diagnostics.length, 0, JSON.stringify(diagnostics.slice(0, 3)));
      const graph = checkCandidate(candidate);
      assert.equal(graph.nodes.length, size);
      assert.ok(graph.executionEdges.length >= size - 1);
      const programBytes = Buffer.from(candidate.files['workflow.js']);
      let blocks;
      if (mode === 'interactive-p2') {
        const program = await loadInteractiveProgram(programBytes, graph.artifactHash);
        assert.equal(Object.keys(program.programTable.nodes).length, size);
        blocks = program.programTable.blocks.length;
        if (size === 1000) assert.ok(blocks > 3500);
      }
      if (size === 1000) {
        const plan = createWorkflowPlan({ id: 'scale', operation: 'create', goal: 'Follow the defined branches', choices: { executionMode: mode } }, {
          intentRef: { effectiveIntentHash: artifactDigest('scale-intent') }, goals: [{ id: 'goal' }],
          constraints: [{ id: 'route', statement: 'Choose the matching route or the default path' }],
          coverage: 'complete', issues: [], unresolved: [],
        }, {
          entryNodeId: graph.entryNodeId,
          nodes: candidate.manifest.workflowDefinition.nodes.map(({ id, name, type: kind, effect }) => ({ id, name, kind, effect })),
          edges: graph.executionEdges.map(({ from, to }) => ({ from, to, kind: 'control' })),
          coverage: { goal: [graph.entryNodeId], route: [graph.entryNodeId] },
        });
        assert.equal(plan.status, 'ready-for-dsl');
        assert.equal(plan.nodes.length, size);
        assert.equal(plan.edges.length, graph.executionEdges.length);
        const layout = defaultLayout(graph);
        assert.equal(layout.nodes.length, size);
        assert.deepEqual(layout, defaultLayout(graph));
        const key = newExportKey(), trust = exportTrust([key.publicKey]);
        const delivery = publicDelivery(candidate, key, layout);
        assert.equal(readWorkflowPageData(delivery['workflow.html']).graph.graphDigest, graph.graphDigest);
        assert.deepEqual(readPortableExport(delivery, trust).candidate, candidate);
        assert.deepEqual(readPortableExport({ ...delivery, 'workflow.js': delivery['workflow.js'] + '\n' }, trust), { invalid: true });
        if (mode === 'standard') {
          const invoked = new Set();
          const artifactFile = path.join(dir, 'workflow.js');
          await writeFile(artifactFile, programBytes);
          const terminal = await runArtifact(artifactFile, graph.artifactHash, { isControlSignal, evalWhen,
            runAction: (_id, name) => { assert.ok(!invoked.has(name)); invoked.add(name); } }, {});
          assert.equal(terminal.status, 'succeeded');
          assert.equal(invoked.size, 252);
        }
        t.diagnostic(JSON.stringify({ mode, planBytes: Buffer.byteLength(JSON.stringify(plan)),
          candidateBytes: Buffer.byteLength(JSON.stringify(candidate)), maxRssKiB: process.resourceUsage().maxRSS }));
      }
      t.diagnostic(JSON.stringify({ mode, size, dense, blocks, programBytes: programBytes.length,
        graphBytes: Buffer.byteLength(candidate.manifest.graphSnapshotJson), edges: graph.executionEdges.length }));
    });
  }
});
