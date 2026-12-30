import test from 'node:test';
import assert from 'node:assert/strict';
import { indexChapter, rangeFor } from '../public/document-model.js';
import { assembleContext, anchorFor } from '../public/context-assembler.js';
import { architectPlan } from '../lib/story-tools.js';
import { validateScope } from '../lib/story-service.js';

const content = 'Uma heard a bell. 🐚\r\n\r\nA foghorn answered.\r\n\r\n## Night\r\n\r\nUma waited at the gate.';
function sample() {
  const chapter = {id:'c',title:'The gate',content,summary:'A stranger arrives.'};
  const book = {meta:{id:'b',synopsis:'The village vanishes.'},outline:{chapters:[chapter]},
    bible:{characters:[{name:'Uma',description:'Pilot'}]}};
  const doc = chapter.document = indexChapter(chapter);
  return {book,chapter,doc};
}

test('document slices reproduce Unicode and CRLF exactly, preserving IDs across edits and splits', () => {
  const {chapter,doc} = sample();
  assert.equal(doc.scenes.length,2);
  const all = doc.scenes.flatMap(s=>s.paragraphs);
  assert.equal(all.map(p=>content.slice(p.start,p.end)).join(''),content);
  assert.equal(all[0].next,all[1].id);
  assert.equal(all[0].parent,doc.scenes[0].id);
  assert.equal(doc.scenes[1].previous,doc.scenes[0].id);
  assert.ok(all.every(p=>p.tokens>0));
  const edited = indexChapter({...chapter,content:content.replace('a bell','a loud bell')},doc);
  assert.deepEqual(edited.scenes.flatMap(s=>s.paragraphs.map(p=>p.id)),all.map(p=>p.id));
  assert.equal(edited.scenes[1].id,doc.scenes[1].id);
  const split = indexChapter(chapter,doc,{offset:all[1].start});
  assert.equal(split.scenes.length,3);
  assert.equal(split.scenes[1].paragraphs[0].id,all[1].id);
  assert.equal(indexChapter(chapter,split,{offset:all[1].start,merge:true}).scenes.length,2);
  assert.throws(()=>indexChapter(chapter,doc,{offset:content.indexOf('🐚')+1}));
  assert.deepEqual(rangeFor(doc,{first:doc.scenes[0].id,last:doc.scenes[1].id}),{start:0,end:content.length});
});

test('context packing reserves the exact target and prioritizes referenced cards before summaries and buffers',()=>{
  const input = sample();
  const {doc,chapter,book} = input;
  const scope = {type:'span',start:0,end:3};
  const opts = {...input,scope,maximum:9000,output:128,measure:s=>s.length,
    render:(context,target)=>[{role:'user',content:context+'\nTARGET '+target}]};
  const first = assembleContext(opts);
  assert.ok(first.context.indexOf('Pilot') >= 0);
  assert.ok(first.context.indexOf('Pilot') < first.context.indexOf(book.meta.synopsis));
  assert.match(first.messages[0].content,/TARGET Uma$/);
  assert.deepEqual(assembleContext(opts),first);
  const tight = assembleContext({...opts,maximum:first.usage.required+first.usage.overhead+128});
  assert.equal(tight.usage.input,tight.usage.required);
  assert.ok(tight.omitted.length);
  assert.throws(()=>assembleContext({...opts,maximum:64}),/context/);
  assert.throws(()=>anchorFor(book,chapter,doc,{type:'span',start:0,end:content.indexOf('🐚')+1}));
  assert.throws(()=>validateScope(book,{scope,chapterId:'c',source:'old'}));
});

test('planner permits only scoped read operations and returns its trace',async()=>{
  const input = sample();
  const anchor = anchorFor(input.book,input.chapter,input.doc,{type:'chapter'});
  const opts = {...input,anchor,allowance:5000,instructions:'Check pacing'};
  let calls=0;
  const result = await architectPlan({...opts,call:async messages=>{
    if (calls++) {
      assert.match(messages.at(-1).content,/Pilot/);
      return {brief:'Keep the bell.',calls:[]};
    }
    return {brief:'Look up the pilot.',calls:[{tool:'search_bible',argument:'Uma'}]};
  }});
  assert.deepEqual(result.trace,['search_bible']);
  assert.equal(result.brief,'Keep the bell.');
  await assert.rejects(architectPlan({...opts,call:async()=>({brief:'',calls:[{tool:'save',argument:'c'}]})}));
});
