// Pure helper for desktop/drawer/collapsed layout sizing (also unit-tested in Node).
export function computePanelMetrics({ room, available, active, narrow, left, preference }) {
  const min = left ? 210 : 290;
  const max = Math.floor(Math.min(available, left ? 430 : 560));
  const drawer = narrow || max < min;
  const width = Math.min(max, Math.max(min, preference?.width || min));
  const docked = Boolean(active && !drawer && !preference?.closed);
  return {
    min,
    max,
    drawer,
    width,
    docked,
    state: !active ? 'off' : drawer ? 'drawer' : docked ? 'dock' : 'off',
    nextAvailable: docked ? available - width : available,
    showEdgeTab: Boolean(active && !drawer && preference?.closed),
  };
}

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
      const { node, toggle, divider, collapseBtn, edgeTab, left, preference, view } = panel;
      const active = book && (!view || !view.hidden);
      const metrics = computePanelMetrics({ room, available, active, narrow, left, preference });
      available = metrics.nextAvailable;
      panel.drawer = metrics.drawer;
      panel.width = metrics.width;
      panel.min = metrics.min;
      node.dataset.panel = metrics.state;
      toggle.hidden = !active;
      const expanded = metrics.docked || (metrics.drawer && node.classList.contains('open'));
      toggle.setAttribute('aria-expanded', String(expanded));
      divider.hidden = !metrics.docked;
      collapseBtn.hidden = !metrics.docked;
      edgeTab.hidden = !metrics.showEdgeTab;
      edgeTab.setAttribute('aria-expanded', String(metrics.docked));
      if (metrics.docked) {
        divider.setAttribute('aria-valuenow', metrics.width);
        divider.setAttribute('aria-valuemin', metrics.min);
        divider.setAttribute('aria-valuemax', metrics.max);
        divider.style[left ? 'left' : 'right'] = (metrics.width - 5) + 'px';
      }
      workspace.style.setProperty('--' + node.id + '-width', (metrics.docked ? metrics.width : 0) + 'px');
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
    divider.title = 'Drag to resize (drag to edge to collapse). Double-click to reset.';
    divider.tabIndex = 0;
    workspace.append(divider);

    const collapseRow = document.createElement('div');
    collapseRow.className = 'panel-collapse-row' + (left ? ' left' : ' right');
    const collapseBtn = document.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.className = 'chipbtn panel-collapse-btn';
    collapseBtn.setAttribute('aria-controls', node.id);
    collapseBtn.setAttribute('aria-label', 'Collapse ' + title);
    collapseBtn.title = 'Collapse ' + title;
    collapseBtn.textContent = left ? '« Collapse' : 'Collapse »';
    collapseRow.append(collapseBtn);

    const edgeTab = document.createElement('button');
    edgeTab.type = 'button';
    edgeTab.className = 'panel-edge-tab ' + (left ? 'left' : 'right');
    edgeTab.setAttribute('aria-controls', node.id);
    edgeTab.setAttribute('aria-expanded', 'false');
    edgeTab.setAttribute('aria-label', 'Expand ' + title);
    edgeTab.title = 'Expand ' + title;
    edgeTab.textContent = left ? '»' : '«';
    edgeTab.hidden = true;
    workspace.append(edgeTab);

    const panel = { node, toggle, divider, collapseBtn, edgeTab, left, preference, view, min: left ? 210 : 290 };
    panels.push(panel);
    toggle.setAttribute('aria-controls', node.id);
    toggle.setAttribute('aria-label', 'Toggle ' + title);
    toggle.title = 'Toggle ' + title;
    function remember() {
      try { localStorage.setItem(key, JSON.stringify(preference)); } catch { /* Private browsing */ }
    }
    collapseBtn.onclick = () => {
      preference.closed = true;
      remember();
      layout();
      edgeTab.focus({ preventScroll: true });
    };
    edgeTab.onclick = () => {
      preference.closed = false;
      remember();
      layout();
      collapseBtn.focus({ preventScroll: true });
    };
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
    let pendingCollapse = false;
    divider.onpointerdown = e => {
      if (e.button !== 0) return;
      divider.setPointerCapture(e.pointerId);
      const start = panel.width;
      pendingCollapse = false;
      divider.onpointermove = event => {
        const raw = start + (event.clientX - e.clientX) * (left ? 1 : -1);
        pendingCollapse = raw < Math.min(110, panel.min * 0.45);
        divider.classList.toggle('will-collapse', pendingCollapse);
        if (!pendingCollapse) resize(raw);
      };
    };
    divider.onlostpointercapture = () => {
      divider.onpointermove = null;
      divider.classList.remove('will-collapse');
      if (pendingCollapse) {
        pendingCollapse = false;
        preference.closed = true;
        layout();
      }
      remember();
    };
    divider.ondblclick = () => { preference.width = initial; preference.closed = false; layout(); remember(); };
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
    node.prepend(collapseRow, dismiss);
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
