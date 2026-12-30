const $ = id => document.getElementById(id);
const group = {character:'characters',location:'locations',theme:'themeLinks'};

export function linkNodes(bible,from,to,label) {
  if (from.id === to.id) throw new Error('Choose two different cards.');
  const next = structuredClone(bible);
  const find = node => next[group[node.kind]].find(c=>c.id===node.id);
  const source = find(from), target = find(to);
  if (!source || !target) throw new Error('Reopen the graph after editing the cards.');
  if (from.kind==='theme' || to.kind==='theme') {
    const theme = from.kind==='theme' ? source : target;
    const other = theme===source ? target : source;
    theme.linkedEntities = [...new Set([...(theme.linkedEntities || []),other.name])];
  } else {
    const key = from.kind==='character' ? 'relationships' : 'links';
    const type = label.trim();
    if (!type) throw new Error('Name the relationship.');
    const links = source[key] ||= [];
    if (!links.some(r=>r.type===type && r.target===target.name)) links.push({type,target:target.name,note:''});
  }
  return next;
}

export function setupGraph({state,collect,persist,refresh,merge,toast}) {
  const svg = $('storyGraphSvg');
  const dialog = $('graphConnect');
  const relation = $('graphRelation');
  const select = $('graphTarget');
  let view, original, key, pan, nodes, source, book;
  function draw() {
    svg.setAttribute('viewBox',[view.x,view.y,view.width,view.height].join(' '));
    $('graphZoom').textContent = Math.round(100*original.width/view.width)+'%';
  }
  function fit() { view={...original}; draw(); }
  function point(e) {
    return new DOMPoint(e.clientX,e.clientY).matrixTransform(svg.getScreenCTM().inverse());
  }
  function zoom(factor,at) {
    if (!view) return;
    const center = at || {x:view.x+view.width/2,y:view.y+view.height/2};
    const ratio = Math.max(original.width/24,Math.min(original.width*2,view.width*factor))/view.width;
    view.x = center.x+(view.x-center.x)*ratio;
    view.y = center.y+(view.y-center.y)*ratio;
    view.width *= ratio;
    view.height *= ratio;
    draw();
  }
  $('graphIn').onclick = ()=>zoom(.75);
  $('graphOut').onclick = ()=>zoom(4/3);
  $('graphFit').onclick = fit;
  svg.addEventListener('wheel',e=>{
    e.preventDefault();
    zoom(Math.exp(Math.max(-.4,Math.min(.4,e.deltaY*.002))),point(e));
  },{passive:false});
  svg.onpointerdown = e=>{
    if (e.button!==0 || e.target.closest('.sg-node')) return;
    pan = point(e);
    svg.setPointerCapture(e.pointerId);
  };
  svg.onpointermove = e=>{
    if (!pan) return;
    const now = point(e);
    view.x += pan.x-now.x;
    view.y += pan.y-now.y;
    draw();
  };
  svg.onlostpointercapture = ()=>{pan=null;};
  const target = ()=>nodes.find(n=>n.id===select.value);
  select.onchange = ()=>{
    const other = target();
    $('graphMerge').hidden = source.kind!==other.kind;
    const theme = source.kind==='theme' || other.kind==='theme';
    relation.parentElement.hidden = theme;
    relation.value = source.kind==='location' ? 'connects to' : other.kind==='location' ? 'at' : 'ally';
    $('graphLink').textContent = theme ? 'Link theme' : 'Save relationship';
  };
  function connect(node,other) {
    source = node;
    book = state.book;
    const options = nodes.filter(n=>n.id!==node.id);
    if (!options.length) return toast('Add another card first.');
    select.replaceChildren(...options.map(n=>new Option(n.name+' · '+n.kind,n.id)));
    if (other) select.value=other.id;
    $('graphFrom').textContent = node.name;
    $('graphError').textContent = '';
    select.onchange();
    dialog.showModal();
  }
  $('graphCancel').onclick = ()=>dialog.close();
  $('graphMerge').onclick = ()=>{
    if (book !== state.book) return dialog.close();
    dialog.close();
    merge(group[source.kind],target().id,source.id);
  };
  $('graphLink').onclick = async ()=>{
    if (book !== state.book) return dialog.close();
    $('graphLink').disabled = true;
    try {
      await persist(book,linkNodes(collect(),source,target(),relation.value));
      dialog.close();
      if (book===state.book) refresh();
    } catch(e) { $('graphError').textContent=e.message; }
    finally { $('graphLink').disabled=false; }
  };
  return {connect,reset(){key=null;},set(model,visible,filter){
    nodes=model.nodes;
    const id=state.book.meta.id+'-'+filter;
    const x=Math.min(...visible.map(n=>n.x-95),visible.length?Infinity:0);
    const y=Math.min(...visible.map(n=>n.y-55),visible.length?Infinity:0);
    original={x,y,width:Math.max(390,...visible.map(n=>n.x+95-x)),height:Math.max(230,...visible.map(n=>n.y+55-y))};
    if (!visible.length) original={x:0,y:0,width:920,height:420};
    if (key!==id || !view) fit();
    else draw();
    key=id;
  }};
}
