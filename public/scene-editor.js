import { estimatedTokens } from './budget.js';
import { rangeFor, indexChapter, validPoint } from './document-model.js';

export function setupScenes({ state, api, currentChapter, flush, toast, splitChapter, suggest }) {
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
      <div class="scene-grid">
        <label>Minimum tokens<input id="sceneMin" type="number" min="1" value="500"></label>
        <label>Maximum tokens<input id="sceneMax" type="number" min="1" value="1500"></label>
        <button id="sceneLock">Lock edit target</button>
      </div>
      <p id="sceneStats"></p>
      <div id="sceneSizes" class="scene-actions"></div>
      <p id="sceneModels"></p>
      <button id="sceneCount">Count selected text</button>
      <div class="scene-actions">
        <button id="sceneSplit">Split scene at cursor</button><button id="sceneChapter">Split chapter at cursor</button><button id="sceneMerge">Merge with previous</button>
        <button id="sceneAuto">Auto-detect scene breaks</button><button id="sceneReset">Reset breaks</button>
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
        <div class="scene-actions"><button id="sceneSummarize">Draft summary for this passage</button>
        <button id="sceneSave">Save notes</button></div>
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
  let chapter, book, doc, span, request, lastPlan, caret, locked;
  const ranges = () => [Number($('Min').value),Number($('Max').value)];
  function badge(tokens) {
    const [low,high] = ranges();
    return '~'+tokens+' tokens'+(tokens>high ? ' · Oversized' : tokens<low ? ' · Short' : '');
  }
  function sizes() {
    const [low,high] = ranges();
    if (!Number.isInteger(low) || !Number.isInteger(high) || low<1 || low>high) {
      $('Sizes').textContent = 'Enter a positive range with maximum ≥ minimum.';
      return;
    }
    try { localStorage.setItem('inkwell.chunkRange',JSON.stringify([low,high])); } catch {}
    $('Sizes').replaceChildren(...doc.scenes.map((s,i)=>{
      const button = document.createElement('button');
      button.className = 'chipbtn';
      button.classList.toggle('over-range',s.tokens>high);
      button.textContent = 'Scene '+(i+1)+' · '+badge(s.tokens)+(s.stale?' · Refresh summary':'')+(s.continuityStale?' · Check continuity':'');
      button.disabled = !!locked;
      button.onclick = ()=>{ $('First').value=s.id; $('First').onchange(); };
      return button;
    }));
  }
  try {
    const range = JSON.parse(localStorage.getItem('inkwell.chunkRange'));
    if (range) [$('Min').value,$('Max').value] = range;
  } catch {}
  $('Min').oninput = $('Max').oninput = sizes;
  const targets = new WeakMap();
  function lockState() {
    for (const key of ['First','Last','Scope','Node']) $(key).disabled = !!locked;
    $('Lock').textContent = locked ? 'Unlock edit target' : 'Lock edit target';
    $('Lock').disabled = !locked && span.start===span.end;
    $('Chapter').disabled = $('Split').disabled = !!locked || !caret || caret===chapter.content.length || !validPoint(chapter.content,caret);
    $('Merge').disabled = !!locked || !selected().start;
    for (const key of ['Reset','Auto']) $(key).disabled = !!locked;
    sizes();
  }
  $('Lock').onclick = ()=>{
    if (locked) { targets.delete(chapter); locked=null; }
    else {
      locked = {source:chapter.content,span:{...span}};
      targets.set(chapter,locked);
      $('Scope').value='span';
    }
    $('Cuts').replaceChildren();
    update();
  };
  $('Chapter').onclick = ()=>{ dialog.close(); splitChapter(chapter,caret); };
  let liveTimer;
  const maps = new WeakMap();
  function remember() {
    maps.set(chapter,{document:doc,source:chapter.content});
  }
  function liveSize() {
    const ch = currentChapter();
    if (!ch) return;
    clearTimeout(liveTimer);
    liveTimer = setTimeout(()=>{
      if (ch!==currentChapter()) return;
      const saved = maps.get(ch);
      const live = saved?.source===editor.value ? saved.document :
        indexChapter({...ch,content:editor.value},saved?.document || {},null,saved?.source);
      const active = live.scenes.findLast(s=>s.start<=editor.selectionStart);
      $('Open').textContent = 'Scenes · '+badge(active.tokens);
      $('Open').classList.toggle('over-range',active.tokens>ranges()[1]);
    },200);
  }
  editor.addEventListener('input',()=>{ targets.delete(currentChapter()); liveSize(); });
  editor.addEventListener('selectionchange',liveSize);
  const scope = () => {
    if (locked) return locked.span;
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
    lockState();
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
        lockState();
        $('Draft').disabled = !passage(rangeFor(doc,scope())).trim();
      }
    }
  }
  function save(options,at=selected().start) {
    return run(async post=>{
      doc = await post('/books/'+book.meta.id+'/chapters/'+chapter.id+'/document',
        {expected:chapter.content,revision:doc.hash,...options});
      remember();
      if (!locked) $('Scope').value = 'scenes';
      populate(at);
      $('Status').textContent = 'Scene map saved.';
    });
  }
  $('Open').onclick = async () => {
    const ch = currentChapter();
    if (!ch) return toast('Open a chapter first.','err');
    if (request) return;
    caret = editor.selectionStart;
    locked = targets.get(ch);
    if (locked?.source !== editor.value) locked = null;
    span = locked?.span || {type:'span',start:caret,end:editor.selectionEnd};
    const profile = task=>state.settings.profiles?.[task]?.model || state.model || 'Choose in Settings';
    $('Models').textContent = 'Planner · '+profile('plan')+'   /   Prose · '+profile('refine');
    try {
      await flush();
      if (currentChapter() !== ch) return;
      chapter = ch;
      book = state.book;
      doc = await api('/books/'+book.meta.id+'/chapters/'+ch.id+'/document',{method:'POST',body:{expected:ch.content}});
      if (currentChapter() !== ch || editor.value !== ch.content) return toast('Reopen Scenes after saving.','err');
      remember();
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
  dialog.onclose = ()=>{ request?.abort(); liveSize(); };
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
  $('Summarize').onclick = ()=>run(async post=>{
    const node = [selected(),...selected().paragraphs].find(n=>n.id===$('Node').value);
    const result = await post('/story/plan',{...payload(),mode:'summary',scope:{type:'span',start:node.start,end:node.end}});
    $('Summary').value = result.summary;
    $('Status').textContent = 'Review the draft summary, then save notes to confirm it.';
  });
  $('Save').onclick = ()=>save({metadata:{id:$('Node').value,pov:$('Pov').value,location:$('Location').value,
    transition:$('Transition').value,characters:$('Characters').value.split(','),summary:$('Summary').value}});
  $('Split').onclick = ()=>save({boundaries:[{offset:caret}]},caret);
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
      label.className = 'break-preview';
      const marker = document.createElement('span');
      marker.textContent = chapter.content.slice(Math.max(0,offset-60),offset).trimEnd()+'\n✂ '+reason+'\n'+chapter.content.slice(offset,offset+75).trimStart();
      label.append(check,marker);
      cuts.append(label);
    }
    const apply = document.createElement('button');
    apply.className = 'btn ghost sm';
    apply.textContent = 'Apply selected breaks';
    apply.onclick = ()=>{ if (!chosen.size) $('Status').textContent='Select a proposed break first.'; else save({boundaries:[...chosen].map(offset=>({offset}))}); };
    const dismiss = document.createElement('button');
    dismiss.className = 'btn ghost sm';
    dismiss.textContent = 'Dismiss breaks';
    dismiss.onclick = ()=>{ cuts.replaceChildren(); clear(); };
    cuts.append(apply,dismiss);
  });
  $('Plan').onclick = ()=>run(async post=>{
    const notes = $('Notes').value.split(/(?:^|\n\n)Planner brief\n/)[0].trim();
    if (notes.length>1800) throw new Error('Leave at least 200 characters for the planner brief.');
    const result = await post('/story/plan',{...payload(),notes});
    lastPlan = JSON.stringify(scope());
    $('Notes').value = [notes, 'Planner brief\n'+result.brief].filter(Boolean).join('\n\n').slice(0,2000);
    $('Status').textContent = 'Plan from '+result.model+' · '+(result.trace.join(', ') || 'passage only')+' · Edit the instructions before previewing.';
  });
  async function inspect(post,previewRevision) {
    if (lastPlan && lastPlan!==JSON.stringify(scope())) throw new Error('The target changed. Clear the notes or plan again.');
    const result = await post('/story/inspect',{...payload(),previewRevision});
    if (previewRevision) {
      if (!result.text?.trim()) throw new Error('No prose returned. Check the response budget.');
      const {start,end} = result.anchor;
      const original = chapter.content.slice(start,end);
      if (result.target_excerpt!==original) throw new Error('The edit target changed. Reopen Scenes.');
      const text = result.replacement_text;
      suggest({source:chapter.content,bookId:book.meta.id,chapterId:chapter.id,selStart:start,selEnd:end,text,anchor:result.anchor,fuzzy:result.fuzzy});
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
  return async function showSize() {
    const ch=currentChapter();
    if (!ch) return;
    if (!maps.has(ch)) {
      const source=ch.content;
      try {
        const document=await api('/books/'+state.book.meta.id+'/chapters/'+ch.id+'/document',
          {method:'POST',body:{expected:source,localOnly:true}});
        if (!maps.has(ch)) maps.set(ch,{source,document});
      } catch { /* Keep structural counts available while writing offline. */ }
    }
    if (ch===currentChapter()) liveSize();
  };
}
