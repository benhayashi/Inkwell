import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { linkNodes } from '../public/graph-controls.js';
import { buildStoryGraphModel } from '../public/story-graph.js';
import { indexChapter, textKey } from '../public/document-model.js';
import { anchorFor } from '../public/context-assembler.js';
import { breakUnits, resolveEdit, navigation, planWithTools } from '../lib/scene-agent.js';

function sample() {
  const chapter={id:'c1',title:'Departure',content:'🌊 “Wait,”  said Nia.\n\nWait. Wait.\n\n## Dawn\n\nJules took the ferry.'};
  const doc=chapter.document=indexChapter(chapter);
  const book={meta:{id:'b1'},outline:{chapters:[chapter]},bible:{
    characters:[{id:'n',name:'Nia',aliases:['Captain'],location:'East Island'},{id:'j',name:'Jules'}],
    locations:[{id:'l',name:'East Island'}],themeLinks:[{id:'t',name:'Duty'}],
  }};
  return {book,chapter,doc,anchor:anchorFor(book,chapter,doc,{type:'chapter'})};
}

test('plain text scene candidates address sentences and single line breaks without editing the chapter',()=>{
  const chapter={id:'plain',content:'Fog closes in. Nia waits.\nAt dawn, Jules sails.'};
  const doc=indexChapter(chapter);
  const units=breakUnits(chapter,doc,4000);
  assert.deepEqual(units.map(u=>chapter.content.slice(u.start,u.end).trim()),['Fog closes in.','Nia waits.','At dawn, Jules sails.']);
  assert.equal(new Set(units.map(u=>u.id)).size,3);
  assert.deepEqual(doc.boundaries,[]);
});

test('anchor edits respect scene and selection, with unique whitespace and quote normalization',()=>{
  const input=sample();
  const {doc,chapter,book}=input;
  const edit={scene_id:doc.scenes[0].id,target_excerpt:'"Wait," said Nia.',replacement_text:'“Stay,” said Nia.'};
  const result=resolveEdit(input,edit);
  assert.equal(result.fuzzy,true);
  assert.equal(result.target_excerpt,'“Wait,”  said Nia.');
  assert.equal(result.anchor.target,textKey(result.target_excerpt));
  assert.equal(chapter.content.slice(result.anchor.start,result.anchor.end),result.target_excerpt);
  assert.equal(result.anchor.first,result.anchor.last);
  assert.throws(()=>resolveEdit(input,{...edit,target_excerpt:'Wait.'}),/repeated/);
  assert.throws(()=>resolveEdit(input,{...edit,target_excerpt:'Jules'}));
  assert.throws(()=>resolveEdit(input,{...edit,scene_id:'x'}));
  input.anchor=anchorFor(book,chapter,doc,{type:'span',start:0,end:7});
  assert.throws(()=>resolveEdit(input,edit));
});

test('story tools scope reads to this manuscript and resolve aliases, summaries and buffers',()=>{
  const {book,doc}=sample();
  doc.scenes[0].summary='Nia waits. Jules leaves.';
  const nav=navigation(book);
  assert.equal(nav.get_manuscript_tree()[0].scenes[0].summary,'Nia waits.');
  const scene=nav.read_scene({scene_id:doc.scenes[1].id,buffer_words:2});
  assert.equal(scene.before,'Wait. Wait.');
  assert.match(scene.header,/Departure/);
  assert.equal(nav.query_story_bible({entity_names:['Captain']})[0].name,'Nia');
  assert.throws(()=>nav.read_scene({scene_id:'other-book'}));
});

test('links between people, locations and themes appear once without mutating the source',()=>{
  const {book}=sample();
  const {nodes}=buildStoryGraphModel(book);
  const [n,j,l,t]=['n','j','l','t'].map(id=>nodes.find(node=>node.id===id));
  const linked=linkNodes(book.bible,n,j,'mentor');
  assert.equal(book.bible.characters[0].relationships,undefined);
  const bible=linkNodes(linkNodes(linked,n,j,'mentor'),t,l,'');
  const {edges}=buildStoryGraphModel({...book,bible});
  assert.equal(edges.filter(e=>e.from==='n' && e.to==='j').length,1);
  assert.ok(edges.some(e=>e.from==='t' && e.to==='l'));
  assert.ok(edges.some(e=>e.from==='n' && e.to==='l'));
  assert.throws(()=>linkNodes(bible,j,j,'self'));
});

test('mid-paragraph splits survive edits at the boundary and invalidate only affected summaries',()=>{
  const chapter={id:'c',content:'North. Ferry. South.'};
  let doc=indexChapter(chapter);
  for(const offset of [7,14]) doc=indexChapter(chapter,doc,{offset});
  for(const s of doc.scenes){s.summary='Approved.';s.stale=false;delete s.continuityStale;}
  const changed=indexChapter({...chapter,content:'North. Boat. South.'},doc,null,chapter.content);
  assert.deepEqual(changed.scenes.map(s=>s.id),doc.scenes.map(s=>s.id));
  assert.deepEqual(changed.scenes.map(s=>s.start),[0,7,13]);
  assert.deepEqual(changed.scenes.map(s=>!!s.stale),[false,true,false]);
  assert.deepEqual(changed.scenes.map(s=>!!s.continuityStale),[false,false,true]);
});

const root=await fs.mkdtemp(path.join(os.tmpdir(),'inkwell-scene-'));
process.env.INKWELL_BOOKS=path.join(root,'books');
test.after(()=>fs.rm(root,{recursive:true,force:true}));

test('later chapters keep their summaries and flag continuity, and file imports reject stale lists',async ()=>{
  const store=await import('../lib/store.js');
  const {id}=await store.importBook('River',['East','West'].map(title=>({title,content:title,beats:[],summary:''})));
  const {outline}=await store.indexedBook(id);
  const [a,b]=outline.chapters;
  await store.chapterDocument(id,b.id,{metadata:{id:b.document.scenes[0].id,summary:'Across the river.'}});
  const anchor=anchorFor({meta:{id}},a,a.document,{type:'chapter'});
  await assert.rejects(store.saveChapter(id,a.id,'Far east','East',{...anchor,sceneIds:['other']}),/changed/);
  assert.equal(await store.readChapter(id,a.id),'East');
  await store.saveChapter(id,a.id,'Far east','East',anchor);
  const scene=(await store.indexedBook(id)).outline.chapters[1].document.scenes[0];
  assert.equal(scene.continuityStale,true);
  assert.equal(scene.stale,false);
  assert.equal(scene.summary,'Across the river.');
  const entries=[{title:'Return',content:'Home.'}];
  await store.saveOutline(id,structuredClone(outline),entries);
  await assert.rejects(store.saveOutline(id,outline,entries),/chapter list changed/);
  assert.equal((await store.getBook(id)).outline.chapters.at(-1).content,'Home.');
});

test('OpenAI-compatible planning pairs tool call IDs and excludes reasoning from the brief',async t=>{
  const store=await import('../lib/store.js');
  const requests=[];
  const server=http.createServer(async(req,res)=>{
    let raw='';
    for await(const chunk of req) raw+=chunk;
    requests.push(JSON.parse(raw));
    const message=requests.length===1 ? {role:'assistant',tool_calls:[{id:'nav',type:'function',function:{name:'get_manuscript_tree',arguments:'{}'}}]}
      : {role:'assistant',content:'<think>internal</think>Keep the ferry.'};
    res.end(JSON.stringify({choices:[{message}]}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  await store.saveSettings({network:{enabled:true,type:'openai',baseUrl:'http://127.0.0.1:'+server.address().port,apiKey:''}});
  const limits={model:'network::qwen4',context:8192,output:1024};
  const plan=await planWithTools(sample(),{},limits,'Tighten the dialogue.');
  assert.deepEqual(plan,{brief:'Keep the ferry.',trace:['get_manuscript_tree']});
  assert.equal(requests[1].messages.at(-1).tool_call_id,'nav');
  assert.equal(requests[0].tools.length,3);
});
