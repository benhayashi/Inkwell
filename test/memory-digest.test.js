import test from 'node:test';
import assert from 'node:assert/strict';
import { digest, suggestions, factKey, cleanupRows, applyRows } from '../public/memory-digest.js';

test('section repeats count once per chapter and variants collapse across sources',()=>{
  const section = {characters:[{name:'Mia',description:'Captain.'}],themes:['Home'],events:['The bridge falls.']};
  const chapter = digest([section,section]);
  assert.deepEqual(chapter.characters,section.characters);
  const first = {title:'Dawn',facts:chapter};
  assert.equal(suggestions({},[first]).rows.length,0);
  const second = {title:'Dusk',facts:digest([{characters:[{name:'MIA',description:'captain'}],themes:['Home.']}])};
  const {rows} = suggestions({},[first,second]);
  assert.deepEqual(rows.map(r=>r.value),['Captain.','Home']);
  assert.equal(suggestions({timeline:['Old title — The bridge falls']},[first],{events:true}).rows.length,0);
});

test('compact approval consumes repeated alias evidence and surfaces only fresh details',()=>{
  const bible = {characters:[{name:'Mia',aliases:['Captain'],description:'Sailor',role:'Lead'}]};
  const evidence = title=>({title,facts:digest([{characters:[{name:'Captain',description:'Owns a ferry'}]}])});
  const [row] = suggestions(bible,[evidence('Dawn')]).rows;
  assert.equal(row.selected,false);
  const next = applyRows(bible,[{...row,selected:true,value:'Ferry owner'}]);
  const reviewed = {[factKey(row.group,row.name,'Owns a ferry')]:true};
  assert.equal(suggestions(next,[evidence('Dusk')],{reviewed}).rows.length,0);
  const extra = {title:'Fog',facts:digest([{characters:[{name:'Mia',description:'Sister of Eli'}]}])};
  const fresh = suggestions(next,[evidence('Dusk'),extra],{reviewed});
  assert.equal(fresh.rows[0].value,'Ferry owner\nSister of Eli');
  assert.equal(next.characters[0].role,'Lead');
  assert.equal(bible.characters[0].description,'Sailor');
});

test('cleanup preserves protected facts and rich timeline records',()=>{
  const bible = {characters:[{name:'A',locked:true,description:'one\ntwo'},{name:'B',locks:['description'],description:'x\ny'}],
    timeline:[{event:'Arrival'},'Departure'],themes:['Love','Loyalty'],locations:[{name:'Inn',description:'Old\nVery old'}]};
  const rows = cleanupRows(bible);
  assert.deepEqual(rows.map(r=>r.name).sort(),['Inn','themes']);
  assert.deepEqual(applyRows(bible,rows),bible);
  const changed = applyRows(bible,rows.map(r=>({...r,value:'Ancient',selected:r.name==='Inn'})));
  assert.equal(changed.locations[0].description,'Ancient');
  assert.deepEqual(changed.timeline,bible.timeline);
  assert.deepEqual(changed.characters,bible.characters);
});
