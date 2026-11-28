import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createServer} from 'node:http';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {SkillsClient} from '@modelcontextprotocol/client/ext/skills';
import {createFlowkitHttpHandler} from '../../src/mcp.mjs';
import {fixtureOptions} from './mcp-fixture.mjs';
import {prepareProfessionalSkill,publishProfessionalSkill} from '../../src/author/professional-skills.mjs';
import {createIndependentAgentAdapter} from '../../src/host.mjs';

test('1026 approved Skills use bounded metadata pages and keep identical logical IDs isolated across authenticated projects',async()=>{
  const directory=await mkdtemp(path.join(tmpdir(),'flowkit-scale-'));
  const hosts=new Map(),clients=[];let server;
  try {
    for(const tenant of ['alpha','beta']) {
      const fixture=await fixtureOptions(path.join(directory,tenant+'.sqlite'),'test-collection',tenant);
      hosts.set(tenant,fixture);
      fixture.options.limits={pageSize:16,maxResourceBytes:32768,maxMetadataEntries:2048};
      const collection=fixture.options.store.readCollectionMetadata('test-collection').collection;
      for(let i=0;i<512;i++) {
        const candidate=prepareProfessionalSkill(collection,{id:'same-'+i,name:'load-'+String(i).padStart(4,'0'),
          version:'1.0.0',description:'Local scale fixture',body:'# '+tenant+' instruction',
          resources:{'references/payload.md':tenant+' '+ 'x'.repeat(16384)}});
        await publishProfessionalSkill(candidate,{reviewRef:'review',approvalRef:'fixture-approved',previousHash:null},fixture.options.store);
      }
      let bodyReads=0;const store=fixture.options.store;
      assert.equal(store.readCollectionMetadata('test-collection',{limit:3}).skills.length,3);
      assert.throws(()=>store.readCollectionMetadata('test-collection',{limit:-1}));
      fixture.options.store={...store,readCollection(){assert.fail('MCP must use metadata-only queries');},
        readVersion(...args){bodyReads++;return store.readVersion(...args);}};
      fixture.bodyReads=()=>bodyReads;
    }
    server=createServer(createFlowkitHttpHandler(request=>hosts.get(request.headers.authorization)?.options??null));
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const url=new URL(`http://127.0.0.1:${server.address().port}/mcp`);
    let foreignCursor;
    for(const tenant of ['alpha','beta']) {
      const client=new Client({name:'scale',version:'1'},{skills:true});clients.push(client);
      await client.connect(new StreamableHTTPClientTransport(url,{requestInit:{headers:{Authorization:tenant}}}));
      const skills=new SkillsClient(client);const page=await skills.list({cursor:'0'});
      assert.equal(page.skills.length,16);assert.match(page.nextCursor,/^[a-f0-9]{64}:16$/);
      const rootEntries=page.skills.filter(skill=>skill.frontmatter.name==='fixture-flows');
      assert.equal(rootEntries.length,1);
      assert.equal(hosts.get(tenant).bodyReads(),16-rootEntries.length);
      if(foreignCursor)await assert.rejects(skills.list({cursor:foreignCursor}),/inventory changed|cursor is invalid/);
      foreignCursor=page.nextCursor;
      assert.ok(Buffer.byteLength(JSON.stringify(page))<32768);
      assert.ok(!JSON.stringify(page).includes('x'.repeat(50)));
      const selected=page.skills.find(skill=>skill.frontmatter.name==='load-0000');assert.ok(selected);
      const payload=await skills.read(selected,'references/payload.md');assert.equal(payload.verified,true);
      assert.ok(payload.text.startsWith(tenant+' '));
      const foreign=selected.uri.replace(`skill://${tenant}/`,`skill://${tenant==='alpha'?'beta':'alpha'}/`);
      await assert.rejects(client.readResource({uri:foreign}));
      assert.ok(!(await client.listTools()).tools.some(tool=>tool.name==='flowkit_collection'));
      const next=await skills.list({cursor:page.nextCursor});
      assert.equal(next.skills.length,16);
      assert.match(next.nextCursor,/^[a-f0-9]{64}:32$/);
      assert.ok(next.skills.every(skill=>!page.skills.some(first=>first.uri===skill.uri)));
      const all=(await skills.list()).skills;
      assert.equal(all.length,514);
      assert.equal(new Set(all.map(skill=>skill.uri)).size,514);
      assert.equal(all.filter(skill=>skill.frontmatter.name==='fixture-flows').length,1);
      const store=hosts.get(tenant).options.store;
      const collection=store.readCollectionMetadata('test-collection').collection;
      const added=prepareProfessionalSkill(collection,{id:'after-page',name:'after-page',version:'1.0.0',
        description:'Inventory drift fixture',body:'# Added during enumeration'});
      await publishProfessionalSkill(added,{reviewRef:'review',approvalRef:'fixture-approved',previousHash:null},store);
      await assert.rejects(skills.list({cursor:page.nextCursor}),/inventory changed|cursor is invalid/);
      await assert.rejects(skills.list({cursor:'16'}),/inventory changed|cursor is invalid/);
      const restarted=await skills.list({cursor:'0'});
      assert.notEqual(restarted.nextCursor,page.nextCursor);
      const refreshed=(await skills.list()).skills;
      assert.equal(refreshed.length,515);
      assert.equal(new Set(refreshed.map(skill=>skill.uri)).size,515);
      assert.ok(refreshed.some(skill=>skill.frontmatter.name==='after-page'));
      // Explicitly pinned historical bytes remain readable after inventory changes.
      assert.equal((await skills.read(selected,'references/payload.md')).text,payload.text);
    }
  } finally {
    for(const client of clients)await client.close();
    if(server)await new Promise(resolve=>server.close(resolve));
    for(const fixture of hosts.values())await fixture.close();
    await rm(directory,{recursive:true,force:true});
  }
});

test('64 concurrent Host attempts never exceed four physical slots and all completed sessions can be reclaimed',async()=>{
  let finish;const barrier=new Promise(resolve=>{finish=resolve;});
  const adapter=createIndependentAgentAdapter({scope:'pressure',limits:{maxConcurrent:4,maxSessions:8},authorize:()=>true,
    select:async({artifactHash,runId,nodeId})=>({artifactHash,runId,nodeId,subjectId:runId,sessionId:runId,
      workspaceRef:runId,permissionRef:'test',runAgentTask:async()=>{await barrier;return {status:'succeeded',result:{},events:[]};}})});
  const task=runId=>({task:{workflow:{artifactHash:'approved'},run:{runId},node:{id:'work'},execution:{}}});
  const operations=Array.from({length:64},(_,index)=>adapter.runAgentTask(task('run-'+index)));
  assert.equal(adapter.status().activeExecutions,4);finish();
  const results=await Promise.all(operations);
  assert.equal(results.filter(result=>result.status==='succeeded').length,4);
  assert.equal(results.filter(result=>result.failure?.code==='agent-capacity').length,60);
  for(let i=0;i<64;i++)adapter.releaseRun('approved','run-'+i);
  assert.deepEqual(adapter.status(),{activeExecutions:0,sessionBindings:0});
});
