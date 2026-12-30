// Desktop widths belong to this browser. A temporary squeeze never changes a preference.
export function setupPanels() {
  const shell = document.querySelector('.shell');
  const workspace = document.getElementById('workspace');
  const editor = document.getElementById('view-write');
  const panels = [];
  function layout() {
    const room = workspace.clientWidth;
    const focus = shell.classList.contains('focus-mode');
    const book = !workspace.classList.contains('solo') && !focus;
    const narrow = matchMedia('(max-width: 860px)').matches;
    let available = room - 440;
    for (const panel of panels) {
      const { node, toggle, divider, left, preference, view } = panel;
      const active = book && (!view || !view.hidden);
      const min = left ? 210 : 290;
      const max = Math.floor(Math.min(available, left ? 430 : 560));
      const drawer = narrow || max < min;
      const width = Math.min(max, Math.max(min, preference.width));
      const docked = active && !drawer && !preference.closed;
      if (docked) available -= width;
      panel.drawer = drawer;
      panel.width = width;
      node.dataset.panel = !active ? 'off' : drawer ? 'drawer' : docked ? 'dock' : 'off';
      toggle.hidden = !active;
      toggle.setAttribute('aria-expanded', String(docked || (drawer && node.classList.contains('open'))));
      divider.hidden = !docked;
      if (docked) {
        divider.setAttribute('aria-valuenow', width);
        divider.setAttribute('aria-valuemin', min);
        divider.setAttribute('aria-valuemax', max);
        divider.style[left ? 'left' : 'right'] = (width - 5) + 'px';
      }
      workspace.style.setProperty('--' + node.id + '-width', (docked ? width : 0) + 'px');
    }
  }

  function register(node, toggle, title, initial, view) {
    const key = 'inkwell.panel.' + node.id;
    const left = !view;
    const preference = { width: initial, closed: false };
    try { Object.assign(preference, JSON.parse(localStorage.getItem(key))); } catch {}
    const divider = document.createElement('div');
    divider.className = 'panel-divider';
    divider.setAttribute('role', 'separator');
    divider.setAttribute('aria-orientation', 'vertical');
    divider.setAttribute('aria-label', 'Resize ' + title);
    divider.title = 'Drag or use arrow keys to resize. Double-click to reset.';
    divider.tabIndex = 0;
    workspace.append(divider);
    const panel = { node, toggle, divider, left, preference, view };
    panels.push(panel);
    toggle.setAttribute('aria-controls', node.id);
    toggle.setAttribute('aria-label', 'Toggle ' + title);
    toggle.title = 'Toggle ' + title;
    function remember() {
      try { localStorage.setItem(key, JSON.stringify(preference)); } catch { /* Private browsing */ }
    }
    toggle.onclick = () => {
      const opening = toggle.getAttribute('aria-expanded') !== 'true';
      close();
      if (panel.drawer) {
        node.classList.toggle('open', opening);
        document.body.classList.toggle('drawered', opening);
        document.getElementById('scrim').hidden = !opening;
        if (opening) dismiss.focus({ preventScroll: true });
      } else {
        preference.closed = !opening;
        remember();
      }
      layout();
    };
    function resize(value) {
      preference.width = Math.min(+divider.getAttribute('aria-valuemax'), Math.max(+divider.getAttribute('aria-valuemin'), value));
      layout();
    }
    divider.onpointerdown = e => {
      if (e.button !== 0) return;
      divider.setPointerCapture(e.pointerId);
      const start = panel.width;
      divider.onpointermove = event => resize(start + (event.clientX - e.clientX) * (left ? 1 : -1));
    };
    divider.onlostpointercapture = () => { divider.onpointermove = null; remember(); };
    divider.ondblclick = () => { preference.width = initial; layout(); remember(); };
    divider.onkeydown = e => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      const step = (e.key === 'ArrowLeft' ? -16 : 16) * (left ? 1 : -1);
      resize(e.key === 'Home' ? 0 : e.key === 'End' ? Infinity : panel.width + step);
      remember();
    };
    const dismiss = document.createElement('button');
    dismiss.className = 'chipbtn close-panel';
    dismiss.textContent = 'Close ' + title;
    dismiss.onclick = () => { toggle.click(); toggle.focus(); };
    node.prepend(dismiss);
  }

  function close() {
    for (const { node, toggle } of panels) {
      if (node.classList.contains('open') && node.contains(document.activeElement)) toggle.focus();
      node.classList.remove('open');
    }
    document.body.classList.remove('drawered');
    document.getElementById('scrim').hidden = true;
    layout();
  }
  register(document.getElementById('sidebar'), document.getElementById('menuBtn'), 'books and chapters', 260);
  register(document.getElementById('context'), document.getElementById('compassToggle'), 'story compass', 350, document.getElementById('view-outline'));
  register(document.querySelector('.aipanel'), document.getElementById('studioToggle'), 'writing assistant', 360, editor);
  document.getElementById('scrim').onclick = close;
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && document.body.classList.contains('drawered') && !document.querySelector('dialog[open]')) close();
  });
  let previousWidth = 0;
  new ResizeObserver(() => {
    if (previousWidth === workspace.clientWidth) return;
    previousWidth = workspace.clientWidth;
    if (document.body.classList.contains('drawered')) close();
    else layout();
  }).observe(workspace);
  return { layout, close };
}
