import { estimatedTokens } from './budget.js';
import { rangeFor } from './document-model.js';

export function setupScenes({ state, api, currentChapter, flush, toast, suggest }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'modal scene-dialog';
  dialog.setAttribute('aria-labelledby','sceneTitle');
  dialog.innerHTML = `
    <div class="modal-head"><h2 id="sceneTitle">Scenes</h2><button class="btn ghost sm" data-close>Close</button></div>
    <div class="modal-body">
      <div class="scene-grid">
        <label>Start<select id="sceneFirst"></select></label>
        <label>Through<select id="sceneLast"></select></label>
        <label>Revision scope<select id="sceneScope"><option value="scenes">Scene range</option>
          <option value="span">Text selection</option><option value="chapter">Full chapter</option></select></label>
      </div>
      <p id="sceneStats"></p>
      <button id="sceneCount">Count selected text</button>
      <div class="scene-actions">
        <button id="sceneSplit">Split at cursor</button><button id="sceneMerge">Merge with previous</button>
        <button id="sceneAuto">Suggest breaks</button><button id="sceneReset">Reset breaks</button>
      </div>
      <div id="sceneCuts"></div>
      <details>
        <summary>Scene and paragraph notes</summary>
        <label>Annotate<select id="sceneNode"></select></label>
        <div class="scene-grid">
          <label>POV<input id="scenePov"></label><label>Location<input id="sceneLocation"></label>
          <label>Transition<input id="sceneTransition" placeholder="After the storm"></label>
        </div>
        <label>Characters, comma separated<input id="sceneCharacters"></label>
        <label>Summary<textarea rows="2" maxlength="600" id="sceneSummary"></textarea></label>
        <button id="sceneSave">Save notes</button>
      </details>
      <label>Editorial instructions<textarea rows="3" id="sceneNotes" maxlength="2000" placeholder="Keep the same POV and tighten the dialogue."></textarea></label>
      <div class="scene-actions">
        <label>Words each side<input id="sceneBuffer" type="number" min="0" max="3000" value="300"></label>
        <button id="scenePlan">Plan edit</button><button id="sceneInspect">Inspect context</button>
      </div>
      <p id="sceneStatus" role="status"></p>
      <pre id="scenePreview" hidden></pre>
    </div>
    <div class="modal-foot"><button class="btn ghost" id="sceneSelect">Select in editor</button>
      <button class="btn primary" id="sceneDraft">Preview revision</button></div>`;
  document.body.append(dialog);
  const $ = key => document.getElementById('scene'+key);
  const editor = document.getElementById('editor');
  for (const button of dialog.querySelectorAll('.modal-body button')) button.className = 'btn ghost sm';
  let chapter, book, doc, span, request, lastPlan;
  const scope = () => {
    const type = $('Scope').value;
    if (type === 'span') return span;
    return {type,first:$('First').value,last:$('Last').value};
  };
  const passage = node => chapter.content.slice(node.start,node.end);
  const selected = () => doc.scenes[$('First').selectedIndex];
  function metadata() {
    const item = [selected(),...selected().paragraphs].find(n=>n.id===$('Node').value);
    for (const key of ['Pov','Location','Transition']) $(key).value = item.meta?.[key.toLowerCase()] || '';
    $('Characters').value = (item.meta?.characters || []).join(', ');
    $('Summary').value = item.summary || '';
    $('Summary').placeholder = item.stale ? 'Check this summary against your edits' : '';
  }
  function clear() {
    $('Preview').textContent = $('Status').textContent = '';
    $('Preview').hidden = true;
  }
  function update() {
    clear();
    if ($('Last').selectedIndex < $('First').selectedIndex) $('Last').value = $('First').value;
    const first = selected();
    $('Merge').disabled = first.start === 0;
    $('Node').replaceChildren(new Option('Scene '+($('First').selectedIndex+1),first.id),
      ...first.paragraphs.map((p,i)=>new Option('¶ '+(i+1)+' · ~'+p.tokens+' tokens · '+passage(p).trim().slice(0,60),p.id)));
    metadata();
    const range = rangeFor(doc,scope());
    $('Stats').textContent = 'Characters '+range.start+'–'+range.end+' · ~'+estimatedTokens(passage(range))+' tokens · '+doc.scenes.length+
      ' scenes'+(doc.unresolved.length ? ' · Review displaced breaks after edits' : '');
    $('Draft').disabled = !passage(range).trim();
  }
  function populate(at) {
    $('Cuts').replaceChildren();
    for (const name of ['First','Last']) {
      $(name).replaceChildren(...doc.scenes.map((s,i)=>new Option((i+1)+' · '+(s.meta?.pov || passage(s).trim().slice(0,55) || 'Empty')+' · ~'+s.tokens,s.id)));
      $(name).selectedIndex = Math.max(0,doc.scenes.findLastIndex(s=>s.start<=at));
    }
    update();
  }

  async function run(work) {
    if (request) return;
    const ctl = request = new AbortController();
    const disabled = [...dialog.querySelectorAll('button:disabled')];
    for (const el of dialog.querySelectorAll('button:not([data-close]),input,select,textarea')) el.disabled = true;
    clear();
    $('Status').textContent = 'Working…';
    try {
      await work((path,body)=>api(path,{method:'POST',body,signal:ctl.signal}));
    } catch (e) {
      if (!ctl.signal.aborted) $('Status').textContent = e.message;
    } finally {
      request = null;
      for (const el of dialog.querySelectorAll('button,input,select,textarea')) el.disabled = disabled.includes(el);
      if (doc && dialog.open) {
        $('Merge').disabled = !selected().start;
        $('Draft').disabled = !passage(rangeFor(doc,scope())).trim();
      }
    }
  }
  function save(options,at=selected().start) {
    return run(async post=>{
      doc = await post('/books/'+book.meta.id+'/chapters/'+chapter.id+'/document',
        {expected:chapter.content,revision:doc.hash,...options});
      $('Scope').value = 'scenes';
      populate(at);
      $('Status').textContent = 'Scene map saved.';
    });
  }
  $('Open').onclick = async () => {
    const ch = currentChapter();
    if (!ch) return toast('Open a chapter first.','err');
    if (request) return;
    span = {type:'span',start:editor.selectionStart,end:editor.selectionEnd};
    try {
      await flush();
      if (currentChapter() !== ch) return;
      chapter = ch;
      book = state.book;
      doc = await api('/books/'+book.meta.id+'/chapters/'+ch.id+'/document',{method:'POST',body:{expected:ch.content}});
      if (currentChapter() !== ch || editor.value !== ch.content) return toast('Reopen Scenes after saving.','err');
      $('Notes').value = '';
      lastPlan = null;
      $('Scope').options[1].disabled = span.start === span.end;
      $('Scope').value = span.start === span.end ? 'scenes' : 'span';
      $('Split').disabled = !span.start || span.start === ch.content.length;
      populate(span.start);
      dialog.showModal();
    } catch(e) { toast(e.message,'err'); }
  };
  dialog.querySelector('[data-close]').onclick = ()=>dialog.close();
  dialog.onclose = ()=>request?.abort();
  $('Node').onchange = metadata;
  $('Scope').onchange = update;
  $('First').onchange = () => {
    $('Last').value = $('First').value;
    $('Scope').value = 'scenes';
    update();
  };
  $('Last').onchange = ()=>{ $('Scope').value = 'scenes'; update(); };
  $('Node').addEventListener('change',()=>{
    const node = selected().paragraphs.find(p=>p.id===$('Node').value);
    if (node) {
      span = {type:'span',start:node.start,end:node.end};
      $('Scope').options[1].disabled = false;
      $('Scope').value = 'span';
      clear();
      $('Stats').textContent = 'Paragraph · '+node.start+'–'+node.end+' · ~'+node.tokens+' tokens';
      $('Draft').disabled = !passage(node).trim();
    } else { $('Scope').value = 'scenes'; update(); }
  });
  $('Notes').oninput = () => { if (!$('Notes').value.trim()) lastPlan = null; clear(); };
  $('Buffer').oninput = clear;
  $('Save').onclick = ()=>save({metadata:{id:$('Node').value,pov:$('Pov').value,location:$('Location').value,
    transition:$('Transition').value,characters:$('Characters').value.split(','),summary:$('Summary').value}});
  $('Split').onclick = ()=>save({boundaries:[{offset:span.start}]},span.start);
  $('Merge').onclick = ()=>save({boundaries:[{offset:selected().start,merge:true}]});
  $('Reset').onclick = ()=>{ if (confirm('Restore automatic breaks? This discards manual scene boundaries.')) save({reset:true}); };
  $('Select').onclick = ()=>{
    const {start,end} = rangeFor(doc,scope());
    dialog.close();
    editor.focus();
    editor.setSelectionRange(start,end);
  };

  function payload() {
    return {model:state.model,bookId:book.meta.id,chapterId:chapter.id,source:doc.hash,scope:scope(),
      buffer:Number($('Buffer').value), notes:$('Notes').value.trim()};
  }
  $('Auto').onclick = ()=>run(async post=>{
    const {candidates} = await post('/story/plan',{...payload(),scope:{type:'chapter'},mode:'boundaries'});
    $('Status').textContent = candidates.length+' suggested scene breaks';
    const cuts = $('Cuts');
    cuts.replaceChildren();
    if (!candidates.length) return;
    const chosen = new Set();
    for (const {offset,reason} of candidates) {
      const label = document.createElement('label');
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.onchange = ()=>check.checked ? chosen.add(offset) : chosen.delete(offset);
      label.append(check,' '+chapter.content.slice(offset,offset+45)+'… · '+reason);
      cuts.append(label);
    }
    const apply = document.createElement('button');
    apply.className = 'btn ghost sm';
    apply.textContent = 'Apply selected breaks';
    apply.onclick = ()=>{ if (chosen.size) save({boundaries:[...chosen].map(offset=>({offset}))}); };
    cuts.append(apply);
  });
  $('Plan').onclick = ()=>run(async post=>{
    const result = await post('/story/plan',payload());
    lastPlan = JSON.stringify(scope());
    $('Notes').value = [$('Notes').value.trim(),result.brief].filter(Boolean).join('\n\n').slice(0,2000);
    $('Status').textContent = 'Plan from '+result.model+' · '+(result.trace.join(', ') || 'passage only')+' · Edit the instructions before previewing.';
  });
  async function inspect(post,previewRevision) {
    if (lastPlan && lastPlan!==JSON.stringify(scope())) throw new Error('The target changed. Clear the notes or plan again.');
    const result = await post('/story/inspect',{...payload(),previewRevision});
    if (previewRevision) {
      if (!result.text?.trim()) throw new Error('No prose returned. Check the response budget.');
      const {start,end} = result.anchor;
      const original = chapter.content.slice(start,end);
      const text = original.match(/^\s*/)[0]+result.text.trim()+original.match(/\s*$/)[0];
      suggest({source:chapter.content,bookId:book.meta.id,chapterId:chapter.id,selStart:start,selEnd:end,text,anchor:result.anchor});
      dialog.close();
      return;
    }
    const {input,output,maximum,overhead} = result.usage;
    $('Status').textContent = result.model+' · '+(result.usage.estimated ? '~' : '')+input+' input + '+output+' output + '+overhead+' reserve / '+maximum+
      ' tokens. Omitted: '+(result.omitted.join(', ') || 'none');
    $('Preview').textContent = result.messages.map(m=>m.content).join('\n\n');
    $('Preview').hidden = false;
    $('Preview').scrollIntoView({block:'nearest'});
  }
  $('Count').onclick = ()=>run(async post=>{
    const model = state.settings.profiles?.refine?.model || state.model;
    const result = await post('/story/count',{model,content:passage(rangeFor(doc,scope()))});
    $('Status').textContent = (result.estimated ? 'Estimated ' : 'Tokenizer · ')+result.tokens+' tokens · '+model;
  });
  $('Inspect').onclick = ()=>run(post=>inspect(post,false));
  $('Draft').onclick = ()=>run(post=>inspect(post,true));
}
