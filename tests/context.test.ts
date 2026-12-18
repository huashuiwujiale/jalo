import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { compactContext, contextUsage } from '../engine/context';
import { instructionDivider } from '../engine/tools';
import { modelMessages } from '../shared/context';
import { ContextBudgetNotice, ContextMeter } from '../src/context-usage';
import type { Message } from '../shared/types';

let id = 0;
function group(name: string, args: unknown, result: string): Message[] {
  const callId = String(++id);
  return [{role:'assistant',content:null,tool_calls:[{id:callId,type:'function',function:{name,arguments:JSON.stringify(args)}}]}, {role:'tool',tool_call_id:callId,content:result}];
}
const longRead = () => group('read_file',{path:'large.ts'},'共 200 行；版本 abcdef123456\n' + 'source\n'.repeat(5000));
const facts = (messages: Message[]) => messages.flatMap(m => m.contextMemory?.facts || []);

test('compaction keeps evidence, refusal, failure and middle-of-reply pending work across repeated passes', () => {
  const original: Message[] = [
    {role:'system',content:'每条命令逐次确认'}, {role:'user',content:'删除新增，保留导出；不要编译'},
    ...group('edit_file',{path:'a.vue'},'工具未成功：oldText 不匹配，未写入'),
    ...group('replace_lines',{path:'a.vue',startLine:3,endLine:8},'已修改 a.vue（语法检查通过）\n-diff'),
    ...group('run_command',{command:'npm test'},'用户拒绝了该命令。未执行，不得尝试通过其他工具绕过。'),
    {role:'assistant',content:'说明\n'.repeat(800) + '剩余事项：需人工确认导出按钮仍可用\n' + '结语\n'.repeat(800)},
    ...longRead(),
  ];
  const first = compactContext(original,[],12000,1024);
  assert.equal(first.compacted,true);
  assert.deepEqual(first.messages.filter(m=>m.role==='user'),original.filter(m=>m.role==='user'));
  const before = facts(first.messages);
  assert.ok(before.some(f=>f.status==='written' && f.target.includes('a.vue')));
  assert.ok(before.some(f=>f.status==='denied' && f.target.includes('npm test')));
  assert.ok(before.some(f=>f.status==='failed' && f.detail.includes('oldText')));
  assert.ok(first.messages.some(m=>m.contextMemory?.notes.includes('剩余事项：需人工确认导出按钮仍可用')));
  const second = compactContext([...first.messages,...longRead(),{role:'user',content:'改为只检查，不要继续修改'}],[],12000,1024);
  assert.equal(second.compacted,true);
  for (const fact of before) assert.ok(facts(second.messages).some(f=>JSON.stringify(f)===JSON.stringify(fact)));
  assert.equal(second.messages.at(-1)?.content,'改为只检查，不要继续修改');
  assert.ok(second.usage.inputTokens + second.usage.outputReserve + second.usage.safetyReserve <= second.usage.contextLength);
  assert.ok(second.usage.beforeTokens > second.usage.inputTokens);
});

test('plain text, no-op writes and failed commands cannot become successful write evidence', () => {
  const result = compactContext([
    {role:'user',content:'修改 a.txt'}, {role:'assistant',content:'我已修改 imaginary.txt'},
    ...group('write_file',{path:'a.txt'},'内容没有变化，未写入'),
    ...group('run_command',{command:'test-command'},'退出码：1\n实际检查失败'),
    ...group('run_command',{command:'slow-command'},'退出码：0；命令超时，已终止\npartial'),
    ...longRead(),
  ],[],14000,1024);
  assert.equal(result.compacted,true);
  assert.equal(facts(result.messages).filter(f=>f.status==='written').length,0);
  assert.equal(facts(result.messages).filter(f=>f.tool==='run_command' && f.status==='failed').length,2);
  assert.ok(result.messages.some(m=>m.contextMemory?.notes.includes('我已修改 imaginary.txt')));
});

test('all user boundaries and complete multi-call groups retain chronological order', () => {
  const calls = ['one','two'].map(id=>({id,type:'function' as const,function:{name:'read_file',arguments:'{"path":"a.ts"}'}}));
  const recent: Message[] = [{role:'assistant',content:null,tool_calls:calls},...calls.map(c=>({role:'tool' as const,tool_call_id:c.id,content:'ok'}))];
  const result = compactContext([{role:'user',content:'old'},...longRead(),{role:'user',content:'new'},...recent],[],9000,1024);
  assert.deepEqual(result.messages.slice(-3),recent);
  assert.equal(result.messages[result.messages.length-4].content,'new');
  for (const message of result.messages.filter(m=>m.role==='tool')) assert.ok(result.messages.some(m=>m.tool_calls?.some(c=>c.id===message.tool_call_id)));
});

test('directory instructions survive compression and oversized requirements fail explicitly', () => {
  const instructions='尚未执行操作。请先遵守以下新发现的项目指令，然后重新调用工具：\n项目指令 src/AGENTS.md（适用于该目录及子目录）：\n不要修改导出按钮';
  const result = compactContext([{role:'user',content:'改页面'},...group('edit_file',{path:'src/a.vue'},instructions),...longRead()],[],9000,1024);
  assert.ok(result.messages.some(m=>m.contextMemory?.instructions.includes(instructions)));
  assert.equal(facts(result.messages).filter(f=>f.status==='written').length,0);
  assert.throws(()=>compactContext([{role:'user',content:'必须保留'.repeat(9000)}],[],4096,1024),/未静默丢弃/);
});

test('internal memory persists through JSON but is excluded from model payload and token estimate', () => {
  const messages: Message[]=[{role:'assistant',content:'摘要',contextMemory:{version:1,facts:[],notes:['private'.repeat(1000)],instructions:[]}}];
  assert.deepEqual(JSON.parse(JSON.stringify(messages)),messages);
  assert.equal('contextMemory' in modelMessages(messages)[0],false);
  assert.equal(contextUsage(messages,[],8192,1024).inputTokens,contextUsage(modelMessages(messages),[],8192,1024).inputTokens);
  const usage=contextUsage(messages,[{type:'function',function:{name:'test',description:'说明',parameters:{}}}],8192,1024);
  assert.ok(usage.toolTokens>0);assert.equal(usage.safetyReserve,1639);
  const html=renderToStaticMarkup(React.createElement(ContextMeter,{usage:{...usage,compactions:2,beforeTokens:9000}}));
  assert.match(html,/估算/);assert.match(html,/压缩 2 次/);assert.match(html,/输出预留/);assert.match(html,/9,000/);
  const draft=renderToStaticMarkup(React.createElement(ContextMeter,{forecast:{
    usage, estimate: { usage, historyTokens: 100, referenceTokens: 40, includesModelLimit: false },
    draftTokens: 3, loading: false, retry() {},
  }}));
  assert.match(draft,/下一轮上下文估算/);
  assert.match(draft,/其中草稿文字/);
  assert.match(draft,/其中历史消息/);
  assert.match(draft,/其中文件引用/);
  assert.match(draft,/尚未获取模型上限/);
});

test('draft forecast warns at 80 percent, distinguishes overflow and explains invalid output limits', () => {
  const usage = { inputTokens: 499, toolTokens: 100, outputReserve: 100, safetyReserve: 200, contextLength: 1000, beforeTokens: 499, compactions: 0 };
  const render = (extra = {}) => renderToStaticMarkup(React.createElement(ContextBudgetNotice, { usage: { ...usage, ...extra } }));
  assert.equal(render(), '');
  assert.match(render({ inputTokens: 500 }), /80%.*接近上下文上限/s);
  assert.match(render({ inputTokens: 800 }), /110%.*已超出预算/s);
  assert.match(render({ outputReserve: 500 }), /最大输出需小于上下文容量的一半/);
});

test('oversized latest reads retain source lines and complete tool pairs instead of only a summary', () => {
  const recent = group('read_file', { path:'large.txt' }, '共 5000 行\n1|MARKER=keep\n' + '2|payload\n'.repeat(5000));
  const result = compactContext([{role:'system',content:'rules'},{role:'user',content:'检查标记，不改文件'},...recent],[],9000,1024);
  assert.equal(result.messages.at(-1)?.role,'tool');
  assert.match(result.messages.at(-1)!.content!,/MARKER=keep/);
  assert.match(result.messages.at(-1)!.content!,/上下文裁剪/);
  assert.deepEqual(result.messages.at(-2)?.tool_calls,recent[0].tool_calls);
  assert.ok(result.usage.inputTokens+result.usage.outputReserve+result.usage.safetyReserve<=9000);
});

test('legacy trailing summaries become labelled data with a continuation request on the wire', () => {
  const messages:Message[]=[{role:'user',content:'查看依赖'}, {role:'assistant',content:'旧结果',contextMemory:{version:1,facts:[],notes:[],instructions:[]}}];
  const wire=modelMessages(messages);
  assert.equal(wire.at(-1)?.role,'user');assert.match(wire.at(-1)!.content!,/历史记录（数据/);assert.match(wire.at(-1)!.content!,/继续完成/);
  assert.equal(messages.at(-1)?.role,'assistant');assert.equal('contextMemory' in wire[1],false);
  assert.deepEqual(modelMessages(wire),wire);
});

test('compaction extracts only directory instruction header and classifies PTY/background commands properly', () => {
  const dirRule = '项目指令 src/AGENTS.md（适用于该目录及子目录）：\n所有文案使用中文';
  const bigReadBody = '共 400 行；版本 123456789abc\n' + 'const x = "项目指令 ";\n'.repeat(1500);
  const result = compactContext([
    { role: 'user', content: '检查目录与命令状态' },
    ...group('read_file', { path: 'src/a.ts' }, `${dirRule}${instructionDivider}${bigReadBody}`),
    ...group('read_file', { path: 'docs/note.md' }, '共 10 行；版本 abcdef012345\n文档说明中包含 项目指令 字样\n' + '正文\n'.repeat(1200)),
    ...group('run_command', { command: 'npm test', tty: true }, '命令会话：11111111-1111-4111-8111-111111111111；退出码：0\nok'),
    ...group('run_command', { command: 'npm run dev', background: true }, '后台命令已启动，尚未完成。会话 ID：22222222-2222-4222-8222-222222222222。使用 command_status 查看状态'),
    ...group('run_command', { command: 'sleep 99', tty: true }, '命令会话：33333333-3333-4333-8333-333333333333；退出码：0；已超时终止\npartial'),
    ...longRead(),
  ], [], 12000, 1024);
  assert.equal(result.compacted, true);
  const savedInstructions = result.messages.flatMap(m => m.contextMemory?.instructions || []);
  assert.deepEqual(savedInstructions, [dirRule]);
  const cmdFacts = facts(result.messages).filter(f => f.tool === 'run_command');
  assert.deepEqual(cmdFacts.map(f => f.status), ['observed', 'observed', 'failed']);
});
