// The workbench owns presentation; commands and document state stay in app.js.
export function mountWorkbench(actions) {
  const elements = new Map([...document.querySelectorAll('[id]')].map(element => [element.id, element]));
  const $ = (id) => document.getElementById(id) || elements.get(id);
  const toolbar = document.querySelector('.toolbar');
  const workspace = document.querySelector('.workspace');
  const shell = document.querySelector('.app-shell');
  const inspector = document.querySelector('.inspector');
  const move = (parent, ...ids) => ids.forEach(id => parent.append($(id)));
  const node = (tag, className) => Object.assign(document.createElement(tag), { className });
  const translated = (element, en, zh) => {
    element.dataset.labelEn = en;
    element.dataset.labelZh = zh;
    element.textContent = en;
    return element;
  };
  const button = (id, en, zh, action, icon) => {
    const element = translated(node('button', ''), en, zh);
    element.type = 'button';
    element.id = id;
    elements.set(id, element);
    if (action) element.addEventListener('click', action);
    if (icon) setIcon(element, icon);
    return element;
  };
  const command = (id, en, zh, commandId, icon) => {
    const element = button(id, en, zh, () => actions.command(commandId), icon);
    element.dataset.command = commandId;
    return element;
  };
  const setIcon = (element, name, only = false) => {
    element.style.setProperty('--icon', `url("/icons/${name}.svg")`);
    element.classList.add(only ? 'icon-button' : 'with-icon');
    element.setAttribute('aria-label', element.textContent.trim() || element.title);
    return element;
  };

  const menubar = node('nav', 'menubar');
  menubar.setAttribute('aria-label', 'Application');
  const brand = button('homeButton', 'OpenCSV', 'OpenCSV', () => actions.home(), 'table-2');
  brand.classList.add('app-brand');
  menubar.append(brand);
  const menus = new Map();
  function menu(id, en, zh) {
    const details = node('details', 'app-menu');
    details.id = `${id}Menu`;
    const summary = translated(node('summary', ''), en, zh);
    const content = node('div', 'menu-content');
    summary.setAttribute('aria-haspopup', 'true');
    details.append(summary, content);
    menubar.append(details);
    menus.set(id, details);
    details.addEventListener('toggle', () => {
      summary.setAttribute('aria-expanded', String(details.open));
      if (details.open) for (const other of menus.values()) if (other !== details) other.open = false;
    });
    details.addEventListener('keydown', event => {
      const items = [summary, ...content.querySelectorAll('button:not(:disabled), select:not(:disabled), input:not(:disabled)')];
      if (event.key === 'Escape') { details.open = false; summary.focus(); event.stopPropagation(); }
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        details.open = true;
        const index = items.indexOf(document.activeElement);
        const next = event.key === 'Home' ? 1 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[next].focus();
      }
    });
    return content;
  }
  const fileMenu = menu('file', 'File', '文件');
  const editMenu = menu('edit', 'Edit', '编辑');
  const viewMenu = menu('view', 'View', '视图');
  const dataMenu = menu('data', 'Data', '数据');
  const formatMenu = menu('format', 'Format', '格式');
  fileMenu.append(command('newFileMenuButton', 'New File', '新建文件', 'file.new', 'file-plus-2'));
  fileMenu.append(button('openFileMenuButton', 'Open...', '打开...', () => openFileDialog(), 'folder-open'));
  move(fileMenu, 'saveButton', 'saveAsButton', 'restoreBackupButton');
  fileMenu.append(document.createElement('hr'));
  move(fileMenu, 'exportFormatSelect', 'exportButton', 'exportXlsxButton');
  fileMenu.append(document.createElement('hr'));
  const recentMenu = node('div', 'recent-menu-files');
  recentMenu.id = 'recentMenuFiles';
  fileMenu.append(recentMenu);
  editMenu.append(command('undoButton', 'Undo', '撤销', 'edit.undo', 'undo-2'), command('redoButton', 'Redo', '重做', 'edit.redo', 'redo-2'));
  editMenu.append(document.createElement('hr'));
  editMenu.append(button('findMenuButton', 'Find', '查找', () => actions.find(), 'search'));
  $('findMenuButton').dataset.command = 'edit.find';
  editMenu.append(button('replaceMenuButton', 'Replace', '替换', () => showFind(true), 'replace'));
  $('replaceMenuButton').dataset.command = 'edit.replace';
  editMenu.append(document.createElement('hr'));
  move(editMenu, 'copyFormatSelect', 'copyFormatButton');
  editMenu.append(document.querySelector('.copy-header-toggle'));
  move(editMenu, 'readOnlyButton');
  move(viewMenu, 'gridTabButton', 'profileTabButton', 'splitEditorButton', 'splitOrientationButton', 'focusEditorGroupButton', 'moveEditorTabButton', 'closeSplitEditorButton');
  viewMenu.append(document.createElement('hr'));
  move(viewMenu, 'settingsTabButton', 'shortcutsTabButton');
  viewMenu.append(command('aboutMenuButton', 'About & Support', '关于与支持', 'help.aboutSupport'));
  dataMenu.append(button('filterMenuButton', 'Filter by text', '按文本筛选', () => showFind(), 'filter'));
  $('filterMenuButton').dataset.command = 'view.filter';
  move(dataMenu, 'recentFilterSelect', 'diffButton');
  move(formatMenu, 'formatPresetSelect', 'saveFormatPresetButton', 'applyFormatPresetButton', 'formatRuleInput', 'saveFormatRuleButton');
  formatMenu.append(button('fileFormatButton', 'File format...', '文件格式...', () => toggleInspector(true), 'settings-2'));
  formatMenu.append(button('workbookRegionButton', 'XLSX format region...', 'XLSX 格式地区...', () => actions.workbookRegion(), 'settings-2'));
  const topActions = node('div', 'top-actions');
  move(topActions, 'paletteButton');
  setIcon($('paletteButton'), 'list-filter', true);
  topActions.append(button('settingsQuickButton', 'Settings', '设置', () => actions.command('settings.open'), 'settings-2'));
  setIcon($('settingsQuickButton'), 'settings-2', true);
  menubar.append(topActions);

  const tabs = node('div', 'tab-strip');
  tabs.id = 'tabStrip';
  move(tabs, 'fileList');
  const newTab = button('newTabButton', 'New File', '新建文件', () => actions.command('file.new'), 'plus');
  setIcon(newTab, 'plus', true);
  tabs.append(newTab);
  const tools = node('div', 'editor-tools');
  const search = button('searchToggleButton', 'Find', '查找', () => actions.find(), 'search');
  search.dataset.command = 'edit.find';
  setIcon(search, 'search', true);
  tools.append(search);
  move(tools, 'sortButton', 'filterBuilderButton', 'sqlTabButton');
  for (const [id, icon] of [['sortButton', 'arrow-down-up'], ['filterBuilderButton', 'filter'], ['sqlTabButton', 'database']]) setIcon($(id), icon, true);
  const inspect = button('inspectorToggleButton', 'Cell and column', '单元格与列', () => toggleInspector(), 'panel-right');
  setIcon(inspect, 'panel-right', true);
  inspect.setAttribute('aria-pressed', 'false');
  tools.append(inspect);
  tabs.append(tools);

  const findBar = node('section', 'find-bar');
  findBar.id = 'findBar';
  findBar.hidden = true;
  const findRow = node('div', 'find-row');
  const replaceToggle = button('replaceToggleButton', 'Replace', '替换', () => showFind(replaceRow.hidden), 'chevron-right');
  setIcon(replaceToggle, 'chevron-right', true);
  replaceToggle.setAttribute('aria-expanded', 'false');
  findRow.append(replaceToggle);
  const searchField = node('div', 'search-field');
  move(searchField, 'commandInput');
  searchField.append(document.querySelector('.find-options'));
  findRow.append(searchField);
  move(findRow, 'findScopeSelect', 'findMatchCount', 'findPrevButton', 'findNextButton', 'findButton', 'cancelFindButton', 'filterButton');
  for (const [id, icon] of [['findPrevButton', 'arrow-up'], ['findNextButton', 'arrow-down'], ['findButton', 'search'], ['filterButton', 'filter'], ['cancelFindButton', 'square'], ['findSelectionButton', 'scan']]) setIcon($(id), icon, true);
  const closeFind = button('closeFindButton', 'Close find', '关闭查找', () => { findBar.hidden = true; actions.focusGrid(); }, 'x');
  setIcon(closeFind, 'x', true);
  findRow.append(closeFind);
  const replaceRow = node('div', 'replace-row');
  replaceRow.id = 'replaceRow';
  replaceRow.hidden = true;
  move(replaceRow, 'replaceInput', 'replacePreviewButton', 'replaceButton', 'replaceAllButton');
  findBar.append(findRow, replaceRow);
  move(findBar, 'findSourcePreview');
  findBar.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); findBar.hidden = true; actions.focusGrid(); }
  });
  const largeReadBar = $('largeReadBar');
  const viewChips = $('viewChips');
  const form = $('openForm');
  toolbar.replaceChildren(menubar, tabs, $('workbookViewBar'), findBar, viewChips, largeReadBar, $('largeViewBar'), $('workbookNotice'));
  document.querySelector('.sidebar').remove();

  const welcome = node('section', 'welcome');
  welcome.id = 'welcomeScreen';
  welcome.innerHTML = '<div class="welcome-content"><h1><span class="welcome-mark" aria-hidden="true"></span>OpenCSV</h1><div class="welcome-columns"><section><h2 id="startHeading"></h2><div id="welcomeActions"></div></section><section><h2 id="recentHeading"></h2><div id="recentFiles"></div></section></div></div>';
  translated($in(welcome, 'startHeading'), 'Start', '开始');
  translated($in(welcome, 'recentHeading'), 'Recent', '最近打开');
  workspace.insertBefore(welcome, $('editorGroups'));
  const dialog = node('dialog', 'open-file-dialog');
  dialog.id = 'openFileDialog';
  const dialogTitle = translated(node('h2', ''), 'Open File', '打开文件');
  dialogTitle.id = 'openFileTitle';
  dialog.setAttribute('aria-labelledby', dialogTitle.id);
  const dialogHeader = node('div', 'dialog-heading');
  const closeOpen = button('closeOpenFileButton', 'Close', '关闭', () => dialog.close(), 'x');
  setIcon(closeOpen, 'x', true);
  dialogHeader.append(dialogTitle, closeOpen);
  const pathLabel = translated(node('label', ''), 'File path', '文件路径');
  pathLabel.htmlFor = 'pathInput';
  const browse = button('browseFileButton', 'Choose file...', '选择文件...', () => $('fileInput').click(), 'folder-open');
  const encodingLabel = translated(node('label', ''), 'CSV encoding', 'CSV 编码');
  encodingLabel.htmlFor = 'openEncodingSelect';
  const encoding = node('select', '');
  encoding.id = 'openEncodingSelect';
  for (const [value, label] of [['auto', 'Automatic'], ['utf-8', 'UTF-8'], ['utf-16le', 'UTF-16 LE'],
    ['utf-16be', 'UTF-16 BE'], ['shift-jis', 'Shift-JIS'], ['gbk', 'GBK'],
    ['windows-1252', 'Windows-1252'], ['legacy-single-byte', 'ISO-8859-1']]) {
    const option = node('option', '');
    option.value = value;
    if (value === 'auto') translated(option, label, '自动识别');
    else option.textContent = label;
    encoding.append(option);
  }
  const encodingField = node('div', 'open-encoding-field');
  encodingField.append(encodingLabel, encoding);
  const regionLabel = translated(node('label', ''), 'XLSX format region', 'XLSX 格式地区');
  regionLabel.htmlFor = 'openWorkbookRegionSelect';
  const region = node('select', '');
  region.id = 'openWorkbookRegionSelect';
  for (const [value, en, zh] of [['raw', 'Unspecified', '未指定'], ['zh-cn', 'China (mainland)', '中国大陆'],
    ['zh-tw', 'Taiwan', '台湾'], ['ja-jp', 'Japan', '日本'], ['ko-kr', 'Korea', '韩国']]) {
    const option = translated(node('option', ''), en, zh);
    option.value = value;
    region.append(option);
  }
  const regionField = node('div', 'open-encoding-field');
  regionField.append(regionLabel, region);
  dialog.append(dialogHeader, pathLabel, form, encodingField, regionField, browse);
  document.body.append(dialog);
  dialog.addEventListener('close', () => {
    // A queued close event can arrive after the dialog has been reopened.
    if (!dialog.open) actions.closeOpen?.();
  });
  dialog.addEventListener('click', event => { if (event.target === dialog) { const r = dialog.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dialog.close(); } });
  const inspectorHeading = node('div', 'inspector-heading');
  inspectorHeading.append(translated(node('strong', ''), 'Inspector', '检查器'));
  const closeInspector = button('closeInspectorButton', 'Close inspector', '关闭检查器', () => toggleInspector(false), 'x');
  setIcon(closeInspector, 'x', true);
  inspectorHeading.append(closeInspector);
  inspector.prepend(inspectorHeading);
  inspector.hidden = true;
  setIcon($('focusSecondaryGroupButton'), 'panel-right', true);
  setIcon($('closeSecondaryGroupButton'), 'x', true);
  shell.classList.add('compact-workbench');

  const scrollbars = {};
  let scrollState = { x: 0, y: 0, maxX: 0, maxY: 0 };
  for (const axis of ['x', 'y']) {
    const bar = node('div', `grid-scrollbar grid-scrollbar-${axis}`);
    bar.id = axis === 'x' ? 'gridHorizontalScroll' : 'gridVerticalScroll';
    bar.tabIndex = 0;
    bar.setAttribute('aria-label', axis === 'x' ? 'Scroll columns' : 'Scroll rows');
    const spacer = node('div', 'scrollbar-spacer');
    bar.append(spacer);
    document.querySelector('.grid-frame').append(bar);
    const scrollbar = { bar, spacer, syncedOffset: 0 };
    bar.addEventListener('keydown', event => event.stopPropagation());
    bar.addEventListener('scroll', () => {
      const maximum = axis === 'x' ? scrollState.maxX : scrollState.maxY;
      const nativeMaximum = axis === 'x' ? bar.scrollWidth - bar.clientWidth : bar.scrollHeight - bar.clientHeight;
      const offset = axis === 'x' ? bar.scrollLeft : bar.scrollTop;
      // Native events are deferred; an old programmatic echo must not undo a new jump.
      if (offset === scrollbar.syncedOffset) return;
      const value = nativeMaximum > 0 ? offset / nativeMaximum * maximum : 0;
      if (Math.abs(value - scrollState[axis]) > 1) actions.scroll(axis, value);
    }, { passive: true });
    scrollbars[axis] = scrollbar;
  }

  document.addEventListener('pointerdown', event => {
    for (const details of menus.values()) if (!details.contains(event.target)) details.open = false;
  });
  menubar.addEventListener('click', event => {
    if (event.target.closest('.menu-content button')) for (const details of menus.values()) details.open = false;
  });

  function openFileDialog(options = {}) {
    actions.openDialog?.(options);
    const workbook = options.reopen === 'workbook';
    translated(dialogTitle, workbook ? 'Reopen XLSX' : options.reopen ? 'Reopen CSV' : 'Open File', workbook ? '重新读取 XLSX' : options.reopen ? '重新读取 CSV' : '打开文件');
    translated($('openButton'), options.reopen ? 'Reopen' : 'Open', options.reopen ? '重新读取' : '打开');
    $('pathInput').readOnly = Boolean(options.reopen);
    if (options.path !== undefined) $('pathInput').value = options.path;
    encoding.value = options.encodingName || 'auto';
    if (!encoding.value) encoding.value = 'utf-8';
    region.value = options.numberFormatRegion || 'raw';
    regionField.hidden = Boolean(options.reopen) && !workbook;
    encodingField.hidden = workbook;
    browse.hidden = Boolean(options.reopen);
    localize(document.documentElement.lang || 'en');
    error.hidden = true;
    if (!dialog.open) dialog.showModal();
    if (workbook) region.focus();
    else if (options.reopen) encoding.focus();
    else { $('pathInput').focus(); $('pathInput').select(); }
  }
  function showFind(replace = false) {
    findBar.hidden = false;
    replaceRow.hidden = !replace;
    replaceToggle.setAttribute('aria-expanded', String(replace));
    setIcon(replaceToggle, replace ? 'chevron-down' : 'chevron-right', true);
    (replace ? $('replaceInput') : $('commandInput')).focus();
  }
  function toggleInspector(open = inspector.hidden) {
    inspector.hidden = !open;
    shell.classList.toggle('inspector-open', open);
    inspect.setAttribute('aria-pressed', String(open));
  }
  function localize(locale) {
    const zh = locale.startsWith('zh');
    for (const element of document.querySelectorAll('[data-label-en]')) {
      element.textContent = zh ? element.dataset.labelZh : element.dataset.labelEn;
    }
    for (const element of document.querySelectorAll('.icon-button')) {
      element.setAttribute('aria-label', element.dataset.labelEn ? element.textContent : element.title || element.textContent.trim());
      if (element.dataset.labelEn) element.title = element.textContent;
    }
  }
  function sync({ hasDocument, mode }) {
    welcome.hidden = hasDocument || mode !== 'grid';
    $('editorGroups').hidden = !welcome.hidden;
    tabs.classList.toggle('empty-tabs', !hasDocument);
    document.body.dataset.hasDocument = String(hasDocument);
    document.body.dataset.workbenchView = mode;
  }
  function syncScroll({ x, y, maxX, maxY }) {
    scrollState = { x, y, maxX, maxY };
    for (const axis of ['x', 'y']) {
      const { bar, spacer } = scrollbars[axis];
      const maximum = axis === 'x' ? maxX : maxY;
      bar.hidden = maximum <= 0;
      const viewport = axis === 'x' ? bar.clientWidth : bar.clientHeight;
      // Cap native scroll extents; very large files map proportionally to real offsets.
      const dimension = Math.min(1_000_000, maximum + viewport);
      const size = `${dimension}px`;
      const property = axis === 'x' ? 'width' : 'height';
      if (spacer.style[property] !== size) spacer.style[property] = size;
      const nativeMaximum = Math.max(0, dimension - viewport);
      const offset = maximum > 0 ? scrollState[axis] / maximum * nativeMaximum : 0;
      if (axis === 'x') bar.scrollLeft = offset;
      else bar.scrollTop = offset;
      scrollbars[axis].syncedOffset = axis === 'x' ? bar.scrollLeft : bar.scrollTop;
    }
  }
  const error = node('p', 'open-file-error');
  error.id = 'openFileError';
  error.setAttribute('role', 'alert');
  error.hidden = true;
  dialog.append(error);
  $('pathInput').addEventListener('input', () => { error.hidden = true; actions.openPathChanged?.(); });
  return { openFileDialog, openEncodingName: () => encoding.value, openWorkbookRegion: () => region.value, closeOpen: () => dialog.close(), showOpenError: message => { error.textContent = message; error.hidden = false; }, showFind, toggleInspector, localize, sync, syncScroll, setIcon };
}

function $in(parent, id) { return parent.querySelector(`#${id}`); }
