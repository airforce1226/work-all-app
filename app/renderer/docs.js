// MD editor: server markdown with an editor, a preview or both (like JetBrains).
'use strict';
/* global el, askYesBox, load, save, errText, fmtSize, fmtTime, wa, markdownit, DOMPurify, hljs */

let md = null;
function markdown() {
  if (!md) {
    md = markdownit({
      html: false, linkify: true, typographer: false,
      highlight: (code, lang) => {
        try {
          if (lang && hljs.getLanguage(lang)) return `<pre class="hljs"><code>${hljs.highlight(code, { language: lang, ignoreIllegals: true }).value}</code></pre>`;
        } catch { /* plain below */ }
        return '';
      },
    });
  }
  return md;
}

const dirname = (p) => p.replace(/\/[^/]*$/, '') || '/';
function joinPath(dir, rel) {
  const parts = (rel.startsWith('/') ? rel : `${dir}/${rel}`).split('/');
  const out = [];
  for (const x of parts) { if (x === '..') out.pop(); else if (x && x !== '.') out.push(x); }
  return (rel.startsWith('/') || dir.startsWith('/') ? '/' : '') + out.join('/');
}

// The editor page, in a side-panel tab (openDocs) or its own window (docs-window.js). places: [[folder, label]];
// onDetach(state): shows 새 창으로 and hands over the open document, unsaved text included; onChange(file, dirty).
// -> { page, bClose, confirmLeave, dirty, forget, start(initialFile, state) }.
function docsView({ places, onDetach, onChange }) {
  const page = el('div', 'page docs');
  const doc = { file: null, mtime: 0, saved: '', root: null };
  let lastListed = null;

  const head = el('div', 'page-head');
  const bClose = el('button', null, '닫기');
  const headBtns = el('div', 'buttons');
  if (onDetach) {
    const bDetach = el('button', null, '새 창으로');
    bDetach.title = '이 편집기를 별도 창으로 옮깁니다. 저장하지 않은 내용도 함께 옮깁니다.';
    bDetach.addEventListener('click', () => onDetach({ places, dir: lastListed, file: doc.file, mtime: doc.mtime, saved: doc.saved, text: editor.value }));
    headBtns.appendChild(bDetach);
  }
  headBtns.appendChild(bClose);
  head.append(el('h1', null, 'MD 편집/조회'), headBtns);
  const left = el('div', 'docs-left');
  const place = el('select');
  for (const [v, label] of places) { const o = el('option', null, label); o.value = v; place.appendChild(o); }
  const lastDir = load('wa.docsDir', null);
  if (lastDir && places.some(([v]) => v === lastDir)) place.value = lastDir;
  const bList = el('button', 'docs-refresh', '⟳');
  bList.title = '목록 새로고침 (새로 만들거나 지운 파일 반영)';
  const placeRow = el('div', 'docs-place');
  placeRow.append(place, bList);
  const custom = el('input');
  custom.placeholder = '다른 폴더: /경로 또는 ~/경로 후 Enter';
  custom.spellcheck = false;
  const filter = el('input');
  filter.placeholder = '파일 이름으로 찾기';
  filter.spellcheck = false;
  const fileList = el('ul', 'docs-files');
  left.append(placeRow, custom, filter, fileList);

  const right = el('div', 'docs-right');
  const bar = el('div', 'docs-bar');
  const title = el('span', 'docs-title', '파일을 고르세요');
  const modes = el('div', 'seg');
  const bSave = el('button', 'primary', '저장');
  const bReload = el('button', null, '다시 읽기');
  bar.append(title, modes, bReload, bSave);
  const body = el('div', 'docs-body split');
  const editor = el('textarea', 'docs-editor');
  editor.spellcheck = false;
  editor.placeholder = '왼쪽에서 마크다운 파일을 고르세요.';
  const preview = el('div', 'docs-preview markdown-body');
  body.append(editor, preview);
  const status = el('div', 'docs-status muted');
  right.append(bar, body, status);
  const main_ = el('div', 'docs-main');
  main_.append(left, right);
  page.append(head, main_);

  let mode = load('wa.docsMode', 'split');
  for (const [key, label] of [['edit', '편집'], ['split', '분할'], ['preview', '미리보기']]) {
    const b = el('button', key === mode ? 'on' : '', label);
    b.addEventListener('click', () => {
      mode = key;
      save('wa.docsMode', mode);
      for (const x of modes.children) x.classList.toggle('on', x === b);
      body.className = 'docs-body ' + mode;
      renderPreview();
    });
    modes.appendChild(b);
  }
  body.className = 'docs-body ' + mode;

  const dirty = () => doc.file && editor.value !== doc.saved;
  const showTitle = () => {
    title.textContent = doc.file ? (dirty() ? '● ' : '') + doc.file : '파일을 고르세요';
    bSave.disabled = !dirty();
    if (onChange) onChange(doc.file, !!dirty());
  };
  const say = (t, cls) => { status.textContent = t; status.className = 'docs-status ' + (cls || 'muted'); };
  // -> Promise<boolean>: true when nothing is unsaved or the user lets it go.
  const confirmLeave = async () => !dirty() || askYesBox(`${doc.file}에 저장하지 않은 내용이 있습니다. 버리고 계속할까요?`, '버리고 계속');

  let previewTimer = null;
  function renderPreview() {
    clearTimeout(previewTimer);
    if (mode === 'edit') return;
    previewTimer = setTimeout(() => {
      preview.innerHTML = DOMPurify.sanitize(markdown().render(editor.value), { USE_PROFILES: { html: true } });
      syncScroll();
    }, 120);
  }
  function syncScroll() {
    if (mode !== 'split') return;
    const max = editor.scrollHeight - editor.clientHeight;
    preview.scrollTop = max > 0 ? (editor.scrollTop / max) * (preview.scrollHeight - preview.clientHeight) : 0;
  }
  editor.addEventListener('scroll', syncScroll);
  editor.addEventListener('input', () => { showTitle(); renderPreview(); });
  editor.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      const { selectionStart: a, selectionEnd: b } = editor;
      editor.setRangeText('  ', a, b, 'end');
      editor.dispatchEvent(new Event('input'));
    }
  });
  page.addEventListener('keydown', (e) => {
    if (appMod(e) && !e.shiftKey && e.code === 'KeyS') { e.preventDefault(); saveDoc(); }
  });
  preview.addEventListener('click', (e) => {
    const a = e.target.closest('a');
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href)) { wa.openExternal(href); return; }
    if (doc.file && !href.startsWith('#') && /\.(md|markdown)(#.*)?$/i.test(href)) openFile(joinPath(dirname(doc.file), decodeURIComponent(href.replace(/#.*$/, ''))));
  });

  async function openFile(file) {
    if (file === doc.file || !(await confirmLeave())) return;
    say('읽는 중입니다…');
    try {
      const r = await wa.docsRead(file);
      Object.assign(doc, { file, mtime: r.mtime, saved: r.text });
      editor.value = r.text;
      editor.scrollTop = 0;
      save('wa.docsFile', file);
      showTitle();
      renderPreview();
      for (const li of fileList.children) li.classList.toggle('active', li.dataset.file === file);
      say(`${fmtSize(r.size)} · 서버에서 읽음`);
    } catch (err) { say('열지 못했습니다: ' + errText(err), 'result error'); }
  }

  async function saveDoc(force) {
    if (!dirty() && !force) return;
    bSave.disabled = true;
    say('저장하는 중입니다…');
    try {
      const text = editor.value;
      const r = await wa.docsWrite(doc.file, text, doc.mtime);
      if (r.conflict) {
        const overwrite = await askYesBox('이 파일은 연 뒤에 서버에서 바뀌었습니다.\n다른 사람이나 agent가 고쳤을 수 있습니다. 저장하지 않으면 다시 읽기로 서버 내용을 볼 수 있습니다.', '내 내용으로 덮어쓰기', '저장하지 않기');
        if (overwrite) { doc.mtime = r.mtime; return saveDoc(true); }
        say('서버에서 바뀐 파일이라 저장하지 않았습니다.', 'result error');
        return;
      }
      doc.saved = text;
      doc.mtime = r.mtime;
      say('저장했습니다', 'result ok');
    } catch (err) { say('저장하지 못했습니다: ' + errText(err), 'result error'); } finally { showTitle(); }
  }

  async function loadList(dir) {
    fileList.replaceChildren(el('li', 'muted', '목록을 불러오는 중입니다…'));
    try {
      const r = await wa.docsList(dir);
      doc.root = r.root;
      lastListed = dir;
      save('wa.docsDir', dir);
      const draw = () => {
        const q = filter.value.trim().toLowerCase();
        const shown = r.files.filter((f) => !q || f.path.toLowerCase().includes(q));
        fileList.replaceChildren(...(shown.length ? shown.map((f) => {
          const full = `${r.root}/${f.path}`;
          const li = el('li', full === doc.file ? 'active' : '');
          li.dataset.file = full;
          const base = f.path.split('/').pop();
          const where = f.path.includes('/') ? f.path.slice(0, f.path.length - base.length - 1) : '';
          li.append(el('span', 'name', base), el('span', 'where', where));
          li.title = `${f.path}\n${fmtSize(f.size)} · ${fmtTime(f.mtime)}`;
          li.addEventListener('click', () => openFile(full));
          return li;
        }) : [el('li', 'muted', '마크다운 파일이 없습니다')]));
      };
      filter.oninput = draw;
      draw();
    } catch (err) { fileList.replaceChildren(el('li', 'result error', errText(err))); }
  }

  place.addEventListener('change', () => loadList(place.value));
  bList.addEventListener('click', () => loadList(lastListed || place.value)); // the filter stays as typed
  custom.addEventListener('keydown', (e) => { if (e.key === 'Enter' && custom.value.trim()) loadList(custom.value.trim()); });
  bReload.addEventListener('click', async () => { if (!doc.file || !(await confirmLeave())) return; const f = doc.file; doc.file = null; await openFile(f); });
  bSave.addEventListener('click', () => saveDoc());
  return {
    page, bClose, confirmLeave, dirty, file: () => doc.file,
    forget() { doc.file = null; }, // handed over: nothing here is lost when the tab closes
    start(initialFile, state) {
      showTitle();
      const dir = state && state.dir;
      if (dir && !places.some(([v]) => v === dir)) custom.value = dir;
      else if (dir) place.value = dir;
      loadList(dir || place.value);
      if (state && state.file) {
        Object.assign(doc, { file: state.file, mtime: state.mtime, saved: state.saved });
        editor.value = state.text;
        showTitle();
        renderPreview();
        return;
      }
      const reopen = initialFile || load('wa.docsFile', null);
      if (reopen) openFile(reopen);
    },
  };
}
