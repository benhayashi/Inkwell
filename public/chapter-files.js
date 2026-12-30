export function setupChapterFiles({state,currentChapter,add,append,toast}) {
  const picker = document.getElementById('chapterFiles');
  const button = document.getElementById('chapterDrop');
  let working = false;
  async function load(files,target) {
    const book = state.book;
    if (working || !book || !files.length) return;
    working = button.disabled = true;
    try {
      if (files.reduce((sum,f)=>sum+f.size,0)>4*1024*1024) throw new Error('Choose up to 4 MB of text at a time.');
      const entries = [];
      for (const file of files) {
        if (!/\.(txt|md|markdown)$/i.test(file.name)) throw new Error('Choose UTF-8 text or Markdown files.');
        const content = new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer()).replace(/\r\n?/g,'\n');
        if (!content.trim() || content.includes('\0')) throw new Error('Check the text in '+file.name+'.');
        entries.push({title:file.name.replace(/\.[^.]+$/,'') || 'Chapter',content});
      }
      if (book!==state.book) return;
      const question = target ? 'Append to “'+target.title+'”?' : 'Add '+entries.length+' new chapters to “'+book.meta.title+'”?';
      if (!confirm(question+'\n\n'+entries.map(e=>e.title).join('\n'))) return;
      if (target) await append(book,target,entries.map(e=>e.content).join('\n\n'));
      else await add(book,entries);
      toast('Chapter text saved.','ok');
    } catch(error) { toast(error.message,'err'); }
    finally { working = button.disabled = false; picker.value=''; }
  }
  button.onclick = ()=>picker.click();
  picker.onchange = ()=>load([...picker.files]);
  for (const el of [button,document.getElementById('chapterList'),document.getElementById('editor')]) {
    el.addEventListener('dragover',e=>{
      if (!e.dataTransfer.types.includes('Files')) return;
      e.preventDefault();
      el.classList.add('file-over');
    });
    el.addEventListener('dragleave',()=>el.classList.remove('file-over'));
    el.addEventListener('drop',e=>{
      if (!e.dataTransfer.files.length) return;
      e.preventDefault();
      el.classList.remove('file-over');
      const id = e.target.closest('[data-ch]')?.dataset.ch;
      const chapter = el.id==='editor' ? currentChapter() : state.book?.outline.chapters.find(ch=>ch.id===id);
      load([...e.dataTransfer.files],chapter);
    });
  }
}
