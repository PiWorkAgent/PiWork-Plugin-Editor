import { basicSetup } from 'codemirror';
import { indentWithTab } from '@codemirror/commands';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { HighlightStyle, LanguageDescription, syntaxHighlighting } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { tags } from '@lezer/highlight';
import { setDiagnostics } from '@codemirror/lint';
import { lspExtensions, lspLanguageFor, mapLspDiagnostics } from './lsp';
import {
  chunkPosition,
  goToNextChunk,
  goToPreviousChunk,
  hasChunks,
  reviewCompartment,
  reviewExtension,
  reviewKeys,
  type ReviewHandlers,
} from './review';
import './style.css';
import { installTooltips, setTip } from './tooltip';

interface PiMessage {
  event?: string;
  data?: unknown;
}

interface PiSDK {
  readonly tabId: string;
  readonly workspace: string | null;
  request(method: string, params?: Record<string, unknown>): Promise<any>;
  onMessage(callback: (message: PiMessage) => void): void;
}

declare global {
  interface Window {
    piSDK: PiSDK;
  }
}

const sdk = window.piSDK;
const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const nameEl = byId<HTMLSpanElement>('name');
const dirtyEl = byId<HTMLSpanElement>('dirty');
const saveBtn = byId<HTMLButtonElement>('save');
const reloadBtn = byId<HTMLButtonElement>('reload');
const changesBtn = byId<HTMLButtonElement>('changes');
const bannerEl = byId<HTMLDivElement>('banner');
const bannerText = byId<HTMLSpanElement>('banner-text');
const bannerReload = byId<HTMLButtonElement>('banner-reload');
const bannerOverwrite = byId<HTMLButtonElement>('banner-overwrite');
const statusEl = byId<HTMLSpanElement>('status');
const lspEl = byId<HTMLSpanElement>('lsp');
/** CodeMirror's built-in UI text (search panel, folding, completion, lint, merge). */
const PHRASES: Record<string, string> = {
  Find: '查找',
  Replace: '替换',
  next: '下一个',
  previous: '上一个',
  all: '全部',
  'match case': '区分大小写',
  regexp: '正则',
  'by word': '全字匹配',
  replace: '替换',
  'replace all': '全部替换',
  close: '关闭',
  'current match': '当前匹配',
  'on line': '位于第',
  'replaced $ matches': '已替换 $ 处',
  'replaced match on line $': '已替换第 $ 行的匹配',
  'Go to line': '跳转到行',
  go: '跳转',
  'Fold line': '折叠',
  'Unfold line': '展开',
  'folded code': '已折叠的代码',
  unfold: '展开',
  to: '至',
  'Folded lines': '已折叠',
  'Unfolded lines': '已展开',
  'Control character': '控制字符',
  'Selection deleted': '已删除选中内容',
  Completions: '补全',
  Diagnostics: '诊断',
  'No diagnostics': '没有诊断',
  Accept: '保留',
  Reject: '撤销',
  'Revert this chunk': '撤销这处改动',
  '$ unchanged lines': '$ 行未改动',
};
const LSP_ON_TIP = '语言服务已连接：补全、悬停说明、跳转定义、重命名和错误提示';
const LSP_OFF_TIP = '这个语言的语言服务没有启动：补全、跳转和错误提示不可用';
const hostEl = byId<HTMLDivElement>('editor');
const reviewEl = byId<HTMLDivElement>('review');
const reviewChunkPos = byId<HTMLSpanElement>('review-chunk-pos');
const reviewFilesEl = byId<HTMLDivElement>('review-files');
const reviewFilePos = byId<HTMLSpanElement>('review-file-pos');
const reviewPrevChunk = byId<HTMLButtonElement>('review-prev-chunk');
const reviewNextChunk = byId<HTMLButtonElement>('review-next-chunk');
const reviewPrevFile = byId<HTMLButtonElement>('review-prev-file');
const reviewNextFile = byId<HTMLButtonElement>('review-next-file');
const reviewUndoFile = byId<HTMLButtonElement>('review-undo-file');
const reviewKeepFile = byId<HTMLButtonElement>('review-keep-file');

const languageConf = new Compartment();

const editorTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'transparent',
    color: 'hsl(var(--foreground, 0 0% 5%))',
  },
  '.cm-content': {
    caretColor: 'hsl(var(--foreground, 0 0% 5%))',
    padding: '4px 0',
  },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    color: 'hsl(var(--muted-foreground, 0 0% 45%))',
    borderRight: '1px solid hsl(var(--border, 0 0% 91%))',
  },
  '.cm-activeLine': { backgroundColor: 'hsl(var(--accent, 0 0% 94%) / 0.5)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent' },
  '&.cm-focused': { outline: 'none' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
    backgroundColor: 'hsl(var(--accent, 0 0% 94%))',
  },
  '.cm-cursor': { borderLeftColor: 'hsl(var(--foreground, 0 0% 5%))' },
});

const highlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: 'hsl(var(--cm-keyword, 265 45% 42%))' },
  { tag: [tags.name, tags.propertyName], color: 'hsl(var(--cm-name, 0 0% 22%))' },
  {
    tag: [tags.function(tags.variableName), tags.labelName],
    color: 'hsl(var(--cm-function, 210 60% 40%))',
  },
  {
    tag: [tags.typeName, tags.className, tags.namespace],
    color: 'hsl(var(--cm-type, 185 50% 32%))',
  },
  {
    tag: [tags.number, tags.bool, tags.atom, tags.constant(tags.name)],
    color: 'hsl(var(--cm-number, 25 65% 38%))',
  },
  {
    tag: [tags.string, tags.inserted, tags.special(tags.string)],
    color: 'hsl(var(--cm-string, 145 45% 30%))',
  },
  {
    tag: [tags.comment, tags.meta],
    color: 'hsl(var(--cm-comment, 0 0% 52%))',
    fontStyle: 'italic',
  },
  {
    tag: [tags.operator, tags.operatorKeyword, tags.escape, tags.regexp],
    color: 'hsl(var(--cm-operator, 0 0% 28%))',
  },
  { tag: tags.heading, color: 'hsl(var(--cm-heading, 0 0% 10%))', fontWeight: 'bold' },
  { tag: tags.link, color: 'hsl(var(--cm-link, 210 60% 40%))', textDecoration: 'underline' },
  { tag: tags.invalid, color: 'hsl(var(--cm-invalid, 0 0% 45%))' },
]);

let file: string | null = null;
let workspaceId: string | null = null;
let baseline = '';
let mtime: number | undefined;
let dirty = false;
let saving = false;
let view: EditorView | null = null;
let languageName = '纯文本';
let eol: 'LF' | 'CRLF' = 'LF';
let pendingLine = 1;
let lspLanguage: string | null = null;
let lspStarted = false;
let lspTimer: ReturnType<typeof setTimeout> | null = null;

/** Inline review state: the baseline shown, and the conversation's pending files. */
let reviewOriginal: string | null = null;
let reviewCreated = false;
let reviewFiles: string[] = [];
let reviewSeq = 0;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function setBanner(text: string | null, isError = false): void {
  bannerEl.classList.toggle('error', isError);
  bannerText.textContent = text ?? '';
  bannerEl.hidden = !text;
}

function setDirty(next: boolean): void {
  dirtyEl.style.display = next ? 'block' : 'none';
  saveBtn.disabled = !next || saving;
  if (dirty === next) return;
  dirty = next;
  // Pin a dirty buffer so LRU cannot drop it; release when clean.
  void sdk.request('editor.setDirty', { dirty: next }).catch(() => {});
}

function updateStatus(): void {
  if (!view) return;
  const main = view.state.selection.main;
  const line = view.state.doc.lineAt(main.head);
  const parts = [`行 ${line.number}，列 ${main.head - line.from + 1}`];
  if (main.to > main.from) parts.push(`已选 ${main.to - main.from}`);
  parts.push(languageName);
  parts.push(eol);
  statusEl.textContent = parts.join('  ·  ');
}

function scrollToLine(line: number): void {
  if (!view) return;
  const target = Math.min(Math.max(Math.floor(line), 1), view.state.doc.lines);
  const info = view.state.doc.line(target);
  view.dispatch({ selection: { anchor: info.from }, scrollIntoView: true });
  view.focus();
}

function scheduleLspChange(content: string): void {
  if (!lspStarted || !file || !workspaceId || !lspLanguage) return;
  if (lspTimer) clearTimeout(lspTimer);
  lspTimer = setTimeout(() => {
    void sdk
      .request('lsp.change', { file, workspaceId, languageId: lspLanguage, content })
      .catch(() => {});
  }, 400);
}

function createView(content: string): void {
  view?.destroy();
  const languageLsp =
    lspLanguage && workspaceId && file
      ? lspExtensions({
          file,
          workspaceId,
          languageId: lspLanguage,
          onError: (message) => setBanner(message, true),
        })
      : [];
  view = new EditorView({
    state: EditorState.create({
      doc: content,
      extensions: [
        reviewCompartment.of([]),
        keymap.of([
          {
            key: 'Mod-s',
            run: () => {
              void save();
              return true;
            },
          },
          // Tab indents (Shift-Tab outdents) instead of moving focus out of
          // the document. `basicSetup` leaves Tab unbound.
          indentWithTab,
        ]),
        basicSetup,
        EditorState.phrases.of(PHRASES),
        EditorView.lineWrapping,
        syntaxHighlighting(highlightStyle),
        editorTheme,
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            setDirty(true);
            scheduleLspChange(update.state.doc.toString());
          }
          if (update.docChanged || update.selectionSet) updateStatus();
        }),
        ...languageLsp,
        languageConf.of([]),
      ],
    }),
    parent: hostEl,
  });

  const description = file ? LanguageDescription.matchFilename(languages, file) : null;
  languageName = description?.name ?? '纯文本';
  if (description) {
    void description
      .load()
      .then((support) => {
        if (view) view.dispatch({ effects: languageConf.reconfigure(support) });
      })
      .catch(() => {});
  }
  updateStatus();
}

// ── Inline review ──

const reviewHandlers: ReviewHandlers = {
  onKeep(original) {
    reviewOriginal = original;
    void sdk.request('review.keep', { file, content: original }).catch((error) => {
      setBanner(errorText(error), true);
    });
  },
  onUndo() {
    // Cursor applies an undo to disk at once; only a buffer that already held
    // unsaved work of the user's stays dirty for them to save.
    const wasDirty = dirty;
    setTimeout(() => {
      if (!wasDirty) void save();
    }, 0);
  },
  keepFile() {
    void keepFile();
  },
  undoFile() {
    void undoFile();
  },
  onChunksChanged() {
    renderReview();
  },
};

function applyReview(original: string | null): void {
  if (!view) return;
  if (original === reviewOriginal) {
    renderReview();
    return;
  }
  reviewOriginal = original;
  view.dispatch({
    effects: reviewCompartment.reconfigure(
      original === null ? [] : reviewExtension(original, reviewHandlers),
    ),
  });
  renderReview();
}

async function refreshReview(): Promise<void> {
  if (!file || !view) return;
  const seq = (reviewSeq += 1);
  try {
    const state = await sdk.request('review.state', { file });
    if (seq !== reviewSeq) return;
    reviewFiles = Array.isArray(state?.files) ? state.files : [];
    const entry = state?.file;
    const reviewable = entry && !entry.omitted && typeof entry.current === 'string';
    reviewCreated = Boolean(reviewable && entry.baseline === null);
    applyReview(reviewable ? (entry.baseline ?? '') : null);
  } catch {
    if (seq === reviewSeq) applyReview(null);
  }
}

function renderReview(): void {
  const active = reviewOriginal !== null && view !== null && hasChunks(view);
  reviewEl.hidden = !active;
  if (!active || !view) return;
  const { index, total } = chunkPosition(view);
  reviewChunkPos.textContent = `${index || '–'} / ${total}`;
  const at = file ? reviewFiles.indexOf(file) : -1;
  reviewFilesEl.hidden = reviewFiles.length <= 1 || at < 0;
  reviewFilePos.textContent = `${at + 1} / ${reviewFiles.length} 个文件`;
}

function openSiblingFile(step: number): void {
  if (!file || reviewFiles.length === 0) return;
  const at = reviewFiles.indexOf(file);
  const next = reviewFiles[(at + step + reviewFiles.length) % reviewFiles.length];
  if (next && next !== file) void sdk.request('review.open', { file: next }).catch(() => {});
}

async function keepFile(): Promise<void> {
  if (!view || reviewOriginal === null) return;
  if (dirty) {
    await save();
    if (dirty) return;
  }
  try {
    await sdk.request('review.keepFile', { file });
  } catch (error) {
    setBanner(errorText(error), true);
  }
}

async function undoFile(): Promise<void> {
  if (reviewOriginal === null) return;
  if (dirty && !window.confirm('放弃未保存的更改，并撤销这个文件的全部改动？')) return;
  const created = reviewCreated;
  setDirty(false);
  try {
    const result = await sdk.request('review.undoFile', { file });
    if (result?.ok === false) {
      setBanner('撤销失败', true);
      return;
    }
    // The agent created this file; undoing it deleted it, so the tab goes too.
    if (created) void sdk.request('editor.closeSelf').catch(() => {});
  } catch (error) {
    setBanner(errorText(error), true);
  }
}

reviewKeepFile.querySelector('kbd')!.textContent = reviewKeys.keepFile;
reviewUndoFile.querySelector('kbd')!.textContent = reviewKeys.undoFile;
setTip(reviewKeepFile, `保留智能体在这个文件里的全部改动（${reviewKeys.keepFile}）`);
setTip(reviewUndoFile, `撤销智能体在这个文件里的全部改动（${reviewKeys.undoFile}）`);
setTip(reviewPrevChunk, '上一处改动');
setTip(reviewNextChunk, '下一处改动');
setTip(reviewPrevFile, '上一个待审阅的文件');
setTip(reviewNextFile, '下一个待审阅的文件');
setTip(saveBtn, `保存（${/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘S' : 'Ctrl+S'}）`);
reviewPrevChunk.addEventListener('click', () => {
  if (view && goToPreviousChunk(view)) view.focus();
});
reviewNextChunk.addEventListener('click', () => {
  if (view && goToNextChunk(view)) view.focus();
});
reviewPrevFile.addEventListener('click', () => openSiblingFile(-1));
reviewNextFile.addEventListener('click', () => openSiblingFile(1));
reviewKeepFile.addEventListener('click', () => void keepFile());
reviewUndoFile.addEventListener('click', () => void undoFile());

async function load(): Promise<void> {
  if (!file) return;
  try {
    const result = await sdk.request('editor.read', { file, workspaceId });
    baseline = typeof result?.content === 'string' ? result.content : '';
    mtime = typeof result?.mtime === 'number' ? result.mtime : undefined;
    eol = result?.eol === 'CRLF' ? 'CRLF' : 'LF';
    lspLanguage = lspLanguageFor(file);
    reviewOriginal = null;
    createView(baseline);
    setDirty(false);
    setBanner(null);
    scrollToLine(pendingLine);
    void refreshReview();

    if (lspLanguage && workspaceId) {
      if (!lspStarted) {
        void sdk
          .request('lsp.start', {
            file,
            workspaceId,
            languageId: lspLanguage,
            content: baseline,
          })
          .then((started) => {
            lspStarted = started?.ok !== false;
            lspEl.textContent = lspStarted ? 'LSP' : 'LSP 不可用';
            setTip(lspEl, lspStarted ? LSP_ON_TIP : LSP_OFF_TIP);
          })
          .catch(() => {
            lspStarted = false;
            lspEl.textContent = 'LSP 不可用';
            setTip(lspEl, LSP_OFF_TIP);
          });
      } else {
        // A reload (external change) reuses the open document; tell the server
        // what the file now contains.
        void sdk
          .request('lsp.change', {
            file,
            workspaceId,
            languageId: lspLanguage,
            content: baseline,
          })
          .catch(() => {});
      }
    }
  } catch (error) {
    setBanner(errorText(error), true);
  }
}

async function save(force = false): Promise<void> {
  if (!file || !workspaceId || saving) return;
  const content = view ? view.state.doc.toString() : baseline;
  saving = true;
  saveBtn.disabled = true;
  try {
    const result = await sdk.request('editor.write', {
      file,
      workspaceId,
      content,
      ...(!force && mtime !== undefined ? { expectedMtime: mtime } : {}),
    });
    baseline = content;
    if (typeof result?.mtime === 'number') mtime = result.mtime;
    setDirty(false);
    setBanner(null);
    if (lspStarted && lspLanguage) {
      void sdk
        .request('lsp.change', { file, workspaceId, languageId: lspLanguage, content })
        .catch(() => {});
    }
  } catch (error) {
    const text = errorText(error);
    if (text.startsWith('conflict:') || text.includes('conflict: file changed')) {
      setBanner('文件已在外部被修改，重新加载或覆盖？', true);
    } else {
      setBanner(text, true);
    }
  } finally {
    saving = false;
    saveBtn.disabled = !dirty;
  }
}

function reload(): void {
  if (dirty && !window.confirm('放弃未保存的更改并重新加载？')) return;
  void load();
}

saveBtn.addEventListener('click', () => void save());
reloadBtn.addEventListener('click', reload);
changesBtn.addEventListener('click', () => {
  void sdk.request('changes.show').catch(() => {});
});
bannerReload.addEventListener('click', reload);
bannerOverwrite.addEventListener('click', () => void save(true));

sdk.onMessage((message) => {
  if (!message || typeof message.event !== 'string') return;
  if (message.event === 'editor.line') {
    const line = (message.data as { line?: unknown } | undefined)?.line;
    if (typeof line === 'number') {
      pendingLine = line;
      scrollToLine(line);
    }
    return;
  }
  if (message.event === 'lsp.diagnostics') {
    const data = message.data as { file?: unknown; diagnostics?: unknown } | undefined;
    if (data?.file !== file || !view) return;
    view.dispatch(setDiagnostics(view.state, mapLspDiagnostics(view.state, data.diagnostics)));
    return;
  }
  if (message.event === 'review.refresh') {
    void refreshReview();
    return;
  }
  if (message.event === 'editor.externalChange') {
    const data = message.data as { path?: unknown; source?: unknown; mtime?: unknown } | undefined;
    const path = data?.path;
    if (typeof path !== 'string' || path !== file) return;
    // Our own save echoing back: the buffer already holds these bytes.
    if (data?.source === 'editor' && (saving || data.mtime === mtime)) return;
    if (dirty) setBanner('文件已在外部被修改，重新加载或覆盖？', true);
    else void load();
    return;
  }
  if (message.event === 'editor.confirmClose') {
    const allow = window.confirm('有未保存的更改，确定关闭吗？');
    void sdk.request('editor.closeDecision', { allow }).catch(() => {});
  }
});

/**
 * `editor.state` can be empty on the first ask: the page and its request
 * boot before the host's panel-mounted report reaches the backend, and a
 * packaged build reports each mount once (dev's StrictMode reported it
 * twice, which hid this). A tab opened from a cold view was left blank until
 * the page happened to reload. Poll briefly instead of giving up.
 */
async function initialState(): Promise<any> {
  let state = await sdk.request('editor.state');
  for (let attempt = 0; !state?.file && attempt < 12; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    state = await sdk.request('editor.state');
  }
  return state;
}

installTooltips();

// CodeMirror gives some controls a native `title` (fold markers); show those in
// the same tooltip instead.
function adoptTitle(el: HTMLElement): void {
  if (!el.title) return;
  el.dataset.tip = el.title;
  el.removeAttribute('title');
}
new MutationObserver((records) => {
  for (const record of records) {
    if (record.type === 'attributes') adoptTitle(record.target as HTMLElement);
    for (const node of record.addedNodes) {
      if (!(node instanceof HTMLElement)) continue;
      adoptTitle(node);
      node.querySelectorAll<HTMLElement>('[title]').forEach(adoptTitle);
    }
  }
}).observe(hostEl, { subtree: true, childList: true, attributes: true, attributeFilter: ['title'] });

void (async () => {
  try {
    const state = await initialState();
    file = typeof state?.file === 'string' ? state.file : null;
    workspaceId =
      typeof state?.workspaceId === 'string' ? state.workspaceId : sdk.workspace;
    pendingLine = typeof state?.line === 'number' ? state.line : 1;
    if (!file) {
      nameEl.textContent = '未选择文件';
      setBanner('没有可打开的文件', true);
      return;
    }
    nameEl.textContent = file.split(/[/\\]/).pop() || file;
    setTip(nameEl, file);
    await load();
  } catch (error) {
    setBanner(errorText(error), true);
  }
})();
