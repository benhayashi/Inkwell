import test from 'node:test';
import assert from 'node:assert/strict';
import { identifyCards, mergeCards, proposal, enforceLocks } from '../public/canon.js';
import { mergeOutlineFacts } from '../public/outline-facts.js';
import { mergeChapterCards, buildStoryGraphModel } from '../public/story-graph.js';

test('merging preserves evidence, relationships and graph identity across repeated alias extraction', () => {
  const bible = identifyCards({
    characters: [
      {name:'Nia',description:'Pilot',chapterStates:{c1:{note:'Hidden'}}},
      {name:'Captain Nia',description:'Sailor',chapterStates:{c1:{note:'Returns'},c2:{age:'32'}}},
      {name:'Jules',relationships:[{target:'Captain Nia',type:'ally'}]},
    ], themeLinks:[{name:'Home',linkedEntities:['Captain Nia']}],
  });
  const [keep, drop] = bible.characters;
  const merged = mergeCards(bible,'characters',keep.id,drop.id);
  assert.equal(bible.characters.length,3);
  assert.deepEqual(merged.characters[0].aliases,['Captain Nia']);
  assert.equal(merged.characters[0].chapterStates.c1.note,'Hidden\nReturns');
  assert.equal(merged.characters[0].chapterStates.c2.age,'32');
  assert.equal(merged.characters[1].relationships[0].target,'Nia');
  assert.deepEqual(merged.themeLinks[0].linkedEntities,['Nia']);
  const facts = {characters:[{name:'CAPTAIN   NIA',description:'Diver'}],locations:[],themes:[],events:[]};
  mergeOutlineFacts(merged,facts,'Wharf');
  const {bible:next} = mergeChapterCards(merged,facts,'c1');
  assert.equal(next.characters.length,2);
  const graph = buildStoryGraphModel({bible:next,outline:{chapters:[]}});
  assert.ok(graph.nodes.some(n=>n.id===keep.id));
});

test('AI cannot erase missing cards or overwrite protected details, even on direct persistence', () => {
  const before = identifyCards({ characters:[{name:'Lia', locked:true, role:'Chef'}, {name:'Kira', locks:['age'], age:'41',role:'Pilot'}, {name:'Sol'}] });
  const suggestion = { characters:[{name:'Lia',role:'Singer'},{name:'Kira',role:'Chief',age:'42'},{name:'Max'}] };
  const draft = proposal(before,suggestion);
  assert.equal(draft.blocked.length,2);
  const approved = draft.apply();
  assert.deepEqual(approved.characters.map(c=>c.name),['Lia','Kira','Sol','Max']);
  assert.equal(approved.characters[1].role,'Pilot');
  enforceLocks(before,approved);
  approved.characters[1].age='44';
  assert.throws(()=>enforceLocks(before,approved));
  assert.throws(()=>enforceLocks(before,{characters:[]}));
});
