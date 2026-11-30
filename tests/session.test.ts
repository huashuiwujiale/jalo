import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { SessionStore } from '../electron/session';
import { emptySession, emptyView, maxSessionViews, rememberView, restoreView, viewKey } from '../shared/session';
import type { Snapshot, Task } from '../shared/types';

test('model choices remain isolated by chat; legacy chats inherit their last model and new drafts follow the default', () => {
  const p = randomUUID(), t = randomUUID(), u = randomUUID(), state = emptySession();
  const snapshot = { projects: [{ id:p, name:'p', path:'/p' }], tasks: [{ id:t, projectId:p, model:'last-a' }, { id:u, projectId:p, model:'last-b' }] } as Pick<Snapshot,'projects'|'tasks'>;
  rememberView(state, { ...emptyView(p,t), prompt:'旧草稿' });
  assert.equal(restoreView(state,snapshot,{projectId:p,taskId:t}).model,'last-a');
  assert.equal(restoreView(state,snapshot,{projectId:p,taskId:u}).model,'last-b');
  assert.equal(restoreView(state,snapshot,{projectId:p,taskId:''}).model,undefined);
  rememberView(state, { ...emptyView(p,t), model:'chosen-a' });
  rememberView(state, { ...emptyView(p,u), model:'chosen-b' });
  assert.equal(restoreView(state,snapshot,{projectId:p,taskId:t}).model,'chosen-a');
  assert.equal(restoreView(state,snapshot,{projectId:p,taskId:u}).model,'chosen-b');
  rememberView(state, { ...emptyView(p,t), model:'' });
  assert.equal(restoreView(state,snapshot,{projectId:p,taskId:t}).model,'');
});

test('model selections survive reopening without discarding old version-1 drafts', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(),'jalo-model-session-'));
  try {
    const file=path.join(home,'ui-session.json'), p=randomUUID(), t=randomUUID(), u=randomUUID();
    const old=emptySession(); rememberView(old,{...emptyView(p,t),prompt:'旧版未发送内容'});
    await fs.writeFile(file,JSON.stringify(old));
    const store=new SessionStore(file); assert.equal(store.read().warning,undefined);
    assert.equal(store.read().state.views[viewKey(p,t)].prompt,'旧版未发送内容');
    await store.save({...emptyView(p,t),model:'a',thinking:'off',prompt:'草稿 A'});
    await store.save({...emptyView(p,u),model:'b',thinking:'on'});
    await store.save({...emptyView(p),model:''});
    const reopened=new SessionStore(file).read(); assert.equal(reopened.warning,undefined);
    assert.equal(reopened.state.version,1);
    assert.equal(reopened.state.views[viewKey(p,t)].model,'a');
    assert.equal(reopened.state.views[viewKey(p,t)].thinking,'off');
    assert.equal(reopened.state.views[viewKey(p,u)].thinking,'on');
    assert.equal(reopened.state.views[viewKey(p,u)].model,'b');
    assert.equal(reopened.state.views[viewKey(p,'')].model,'');
  } finally { await fs.rm(home,{recursive:true,force:true}); }
});

test('task and project drafts restore independently including references, mode, run and scroll',()=>{
  const p=randomUUID(),q=randomUUID(),t=randomUUID(),u=randomUUID(),run=randomUUID();
  const state=emptySession(), a={...emptyView(p,t),prompt:'A 的未提交要求',mode:'review' as const,runId:run,references:[{projectId:p,path:'a.vue',startLine:2,endLine:5,version:'a'.repeat(64)}],scroll:{top:350,follow:false,anchor:'event-a',offset:-12,expanded:['event-a']}};
  rememberView(state,a);rememberView(state,{...emptyView(p,u),prompt:'同项目另一任务'});
  rememberView(state,{...emptyView(p),prompt:'新任务草稿'});rememberView(state,{...emptyView(q),prompt:'另一个项目'});
  const snapshot={projects:[{id:p,name:'same',path:'/a'},{id:q,name:'same',path:'/b'}],tasks:[{id:t,projectId:p,runs:[{id:run}]},{id:u,projectId:p,runs:[]}]} as Pick<Snapshot,'projects'|'tasks'>;
  assert.deepEqual(restoreView(state,snapshot,{projectId:p,taskId:t}),a);
  assert.equal(restoreView(state,snapshot,{projectId:p,taskId:''}).prompt,'新任务草稿');
  assert.equal(restoreView(state,snapshot).prompt,'另一个项目');
  const restored=restoreView(state,snapshot,{projectId:p,taskId:t});restored.references.length=0;
  assert.equal(state.views[viewKey(p,t)].references.length,1);
  rememberView(state,{...a,prompt:'',references:[]});assert.equal(state.views[viewKey(p,u)].prompt,'同项目另一任务');
});
test('missing projects, mismatched tasks and obsolete run selection fall back without leaking drafts',()=>{
  const p=randomUUID(),q=randomUUID(),t=randomUUID();const state=emptySession();
  rememberView(state,{...emptyView(q,t),prompt:'已移除项目草稿'});
  rememberView(state,{...emptyView(p),prompt:'可用项目草稿'});
  const snapshot={projects:[{id:p,name:'p',path:'/p'}],tasks:[{id:t,projectId:q}]} as Pick<Snapshot,'projects'|'tasks'>;
  assert.equal(restoreView(state,snapshot,{projectId:q,taskId:t}).prompt,'可用项目草稿');
  assert.equal(restoreView(state,snapshot,{projectId:p,taskId:t}).taskId,'');
  const task: Task={id:t,projectId:p,title:'archived',status:'completed',model:'mock',createdAt:1,events:[],messages:[],changes:[],archivedAt:1};
  rememberView(state,{...emptyView(p,t),runId:randomUUID(),prompt:'已归档草稿'});
  const view=restoreView(state,{...snapshot,tasks:[task]});assert.equal(view.taskId,t);assert.equal(view.runId,'');assert.equal(view.prompt,'已归档草稿');
  assert.equal(state.views[viewKey(q,t)].prompt,'已移除项目草稿');
});
test('batched session saves and synchronous close flush survive reopening with private file permissions',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'jalo-session-test-'));
  try{
    const file=path.join(home,'ui-session.json'), store=new SessionStore(file),view=emptyView(randomUUID(),randomUUID());
    const one=store.save({...view,prompt:'第一版'}),two=store.save({...view,prompt:'最新版本'});
    store.update({...view,prompt:'退出前最后输入'});store.flush();await Promise.all([one,two]);
    const saved=new SessionStore(file).read().state;
    assert.equal(saved.views[viewKey(view.projectId,view.taskId)].prompt,'退出前最后输入');assert.deepEqual(saved.selected,{projectId:view.projectId,taskId:view.taskId});
    assert.equal((await fs.stat(file)).mode&0o777,0o600);assert.deepEqual(await fs.readdir(home),['ui-session.json']);
  }finally{await fs.rm(home,{recursive:true,force:true});}
});
test('corrupt sessions preserve originals, and failed disk saves keep the in-memory draft',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'jalo-session-test-'));
  try{
    const file=path.join(home,'ui-session.json');await fs.writeFile(file,'{broken');
    const store=new SessionStore(file);assert.ok(store.read().warning);
    const backup=(await fs.readdir(home)).find(n=>n.includes('.unreadable-'))!;assert.equal(await fs.readFile(path.join(home,backup),'utf8'),'{broken');
    const blocked=path.join(home,'blocked');await fs.writeFile(blocked,'ordinary file');
    const failing=new SessionStore(path.join(blocked,'session.json')),view={...emptyView(randomUUID()),prompt:'保留草稿'};
    await assert.rejects(failing.save(view),/草稿保存失败/);
    assert.equal(failing.read().state.views[viewKey(view.projectId,'')].prompt,'保留草稿');
  }finally{await fs.rm(home,{recursive:true,force:true});}
});

test('rememberView enforces LRU capacity and prioritizes retaining non-empty drafts', () => {
  const state = emptySession(), p = randomUUID();
  const keptId = randomUUID();
  rememberView(state, { ...emptyView(p, keptId), prompt: '重要草稿' });
  for (let i = 0; i < maxSessionViews + 10; i++) {
    rememberView(state, emptyView(p, randomUUID()));
  }
  assert.equal(Object.keys(state.views).length, maxSessionViews);
  assert.equal(state.views[viewKey(p, keptId)]?.prompt, '重要草稿');
});

test('async session save and synchronous flush preserve latest draft without leaving tmp files', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'jalo-session-async-'));
  try {
    const file = path.join(home, 'ui-session.json'), store = new SessionStore(file), p = randomUUID(), t = randomUUID();
    const pending = store.save({ ...emptyView(p, t), prompt: '异步旧版' });
    await new Promise(r => setTimeout(r, 205));
    store.update({ ...emptyView(p, t), prompt: '同步最新' });
    store.flush();
    await pending;
    assert.equal(store.selectedTaskId(), t);
    assert.equal(new SessionStore(file).read().state.views[viewKey(p, t)].prompt, '同步最新');
    assert.deepEqual(await fs.readdir(home), ['ui-session.json']);
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});
