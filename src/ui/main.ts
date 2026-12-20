import { indentWithTab, toggleComment } from '@codemirror/commands';
import { foldAll, indentUnit, LanguageDescription, syntaxTree, unfoldAll } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { forEachDiagnostic, openLintPanel, setDiagnostics } from '@codemirror/lint';
import { gotoLine, openSearchPanel } from '@codemirror/search';
import { Compartment, EditorState, Prec } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { askExtension } from './ask';
import { openReplacePanel } from './find';
import { lspExtensions, lspLanguageFor, mapLspDiagnostics, type LspActions } from './lsp';
import { closeMenu, showMenu, type MenuEntry } from './menu';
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
import { editorSetup } from './setup';
import { documentSymbols, symbolPath, type DocSymbol, type SymbolKind } from './symbols';
import './style.css';
import { installTooltips, setTip } from './tooltip';
import { showTreePicker, type TreeListing } from './tree-picker';
import { Preview, previewKind, type PreviewKind } from './preview';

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

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = IS_MAC ? '⌘' : 'Ctrl+';
const ALT = IS_MAC ? '⌥' : 'Alt+';
const SHIFT = IS_MAC ? '⇧' : 'Shift+';

const crumbsEl = byId<HTMLElement>('crumbs');
const dirtyEl = byId<HTMLSpanElement>('dirty');
const changesBtn = byId<HTMLButtonElement>('changes');
const moreBtn = byId<HTMLButtonElement>('more');
const bannerEl = byId<HTMLDivElement>('banner');
const bannerText = byId<HTMLSpanElement>('banner-text');
const bannerReload = byId<HTMLButtonElement>('banner-reload');
const bannerOverwrite = byId<HTMLButtonElement>('banner-overwrite');
const problemsBtn = byId<HTMLButtonElement>('problems');
const flashEl = byId<HTMLSpanElement>('flash');
const cursorBtn = byId<HTMLButtonElement>('cursor-pos');
const indentBtn = byId<HTMLButtonElement>('indent');
const eolEl = byId<HTMLSpanElement>('eol');
const languageEl = byId<HTMLSpanElement>('language');
const lspEl = byId<HTMLSpanElement>('lsp');
const previewBtn = byId<HTMLButtonElement>('preview-toggle');
const previewLabelEl = byId<HTMLSpanElement>('preview-label');
const previewCloseBtn = byId<HTMLDivElement>('view-tabs').querySelector<HTMLElement>('.view-tab-close')!;
const sourceBarEl = byId<HTMLDivElement>('source-bar');
const previewBarEl = byId<HTMLDivElement>('preview-bar');
const paneActionsEl = byId<HTMLDivElement>('pane-actions');
const sourceCloseBtn = byId<HTMLSpanElement>('source-close');
const workbenchEl = byId<HTMLDivElement>('workbench');
const previewBodyEl = byId<HTMLDivElement>('preview-body');
const previewSplitter = byId<HTMLDivElement>('preview-splitter');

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
  Diagnostics: '问题',
  'No diagnostics': '没有问题',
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
const wrapConf = new Compartment();
const indentConf = new Compartment();
const themeConf = new Compartment();

let file: string | null = null;
let workspaceId: string | null = null;
let baseline = '';
let mtime: number | undefined;
let dirty = false;
let saving = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** Pause after the last edit before writing it. ⌘S and blurring save at once. */
const AUTO_SAVE_DELAY = 800;
let view: EditorView | null = null;
let languageName = '纯文本';
let languageAlias = '';
let eol: 'LF' | 'CRLF' = 'LF';
let pendingLine = 1;
let lspLanguage: string | null = null;
let lspStarted = false;
let lspTimer: ReturnType<typeof setTimeout> | null = null;
let lspActions: LspActions | null = null;
let indent = { unit: '  ', label: '空格: 2' };
let wrap = false;
/** off: source only; split: source and preview; full: the source tab was closed. */
type PreviewMode = 'off' | 'split' | 'full';
let previewMode: PreviewMode = 'off';
let previewTimer: ReturnType<typeof setTimeout> | null = null;
let scrollFrame = 0;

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

let flashTimer: ReturnType<typeof setTimeout> | null = null;
/** A short-lived note in the status bar ("已发送到对话"). */
function flash(text: string): void {
  flashEl.textContent = text;
  flashEl.hidden = false;
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    flashEl.hidden = true;
  }, 2600);
}

function setDirty(next: boolean): void {
  dirtyEl.hidden = !next;
  if (dirty === next) return;
  dirty = next;
  renderCrumbs();
  // Pin a dirty buffer so LRU cannot drop it; release when clean.
  void sdk.request('editor.setDirty', { dirty: next }).catch(() => {});
}

// ── Theme ──

/** The host injects its theme as CSS variables; follow its lightness. */
function syncTheme(): void {
  const root = document.documentElement;
  const background = getComputedStyle(root).getPropertyValue('--background').trim();
  const lightness = Number(/([\d.]+)%\s*$/.exec(background)?.[1] ?? 100);
  const theme = lightness < 50 ? 'dark' : 'light';
  if (root.dataset.theme === theme) return;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  view?.dispatch({ effects: themeConf.reconfigure(EditorView.darkTheme.of(theme === 'dark')) });
  if (previewMode !== 'off') renderPreviewNow();
}
new MutationObserver(syncTheme).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ['style'],
});
syncTheme();

// ── Paths and breadcrumbs ──

function relativePath(path: string): string {
  const root = workspaceId?.replace(/[/\\]+$/, '');
  if (root && (path.startsWith(`${root}/`) || path.startsWith(`${root}\\`))) return path.slice(root.length + 1);
  return path;
}

function baseName(path: string): string {
  return path.split(/[/\\]/).pop() || path;
}

function parentDir(path: string): string {
  return path.replace(/[/\\][^/\\]*$/, '');
}

const FILE_BADGE: Record<string, [string, string]> = {
  ts: ['TS', 'ts'],
  tsx: ['TS', 'ts'],
  mts: ['TS', 'ts'],
  cts: ['TS', 'ts'],
  js: ['JS', 'js'],
  jsx: ['JS', 'js'],
  mjs: ['JS', 'js'],
  cjs: ['JS', 'js'],
  json: ['{}', 'json'],
  jsonc: ['{}', 'json'],
  md: ['M↓', 'md'],
  mdx: ['M↓', 'md'],
  py: ['PY', 'py'],
  rs: ['RS', 'rs'],
  go: ['GO', 'go'],
  java: ['J', 'java'],
  kt: ['K', 'java'],
  html: ['<>', 'html'],
  vue: ['V', 'vue'],
  css: ['#', 'css'],
  scss: ['#', 'css'],
  less: ['#', 'css'],
  sh: ['$', 'sh'],
  zsh: ['$', 'sh'],
  yml: ['Y', 'yaml'],
  yaml: ['Y', 'yaml'],
  toml: ['T', 'yaml'],
  sql: ['DB', 'sql'],
  c: ['C', 'c'],
  h: ['H', 'c'],
  cpp: ['C+', 'c'],
  swift: ['S', 'rs'],
};

function fileBadge(path: string): HTMLElement {
  const ext = /\.([^./\\]+)$/.exec(path)?.[1]?.toLowerCase() ?? '';
  const [text, kind] = FILE_BADGE[ext] ?? ['', 'plain'];
  const badge = document.createElement('span');
  badge.className = `file-badge fb-${kind}`;
  badge.textContent = text;
  return badge;
}

const SYMBOL_GLYPH: Record<SymbolKind, [string, string]> = {
  function: ['ƒ', '函数'],
  method: ['ƒ', '方法'],
  class: ['C', '类'],
  interface: ['I', '接口'],
  enum: ['E', '枚举'],
  type: ['T', '类型'],
  module: ['{}', '模块'],
  variable: ['x', '变量'],
  constant: ['≡', '常量'],
  heading: ['#', '标题'],
};

let symbolCache: { tree: unknown; symbols: DocSymbol[] } | null = null;
function currentSymbols(): DocSymbol[] {
  if (!view) return [];
  const tree = syntaxTree(view.state);
  if (symbolCache?.tree !== tree) symbolCache = { tree, symbols: documentSymbols(view.state) };
  return symbolCache.symbols;
}

function showOutline(anchor: HTMLElement): void {
  if (!view) return;
  const symbols = currentSymbols();
  const rect = anchor.getBoundingClientRect();
  if (symbols.length === 0) {
    showMenu([{ label: '这个文件里没有找到符号', disabled: true, run: () => {} }], rect.left, rect.bottom + 2);
    return;
  }
  const path = symbolPath(symbols, view.state.selection.main.head);
  const here = path[path.length - 1];
  showMenu(
    symbols.map((symbol) => ({
      label: symbol.name,
      indent: symbol.depth,
      icon: { text: SYMBOL_GLYPH[symbol.kind][0], className: `sym sym-${symbol.kind}` },
      current: symbol === here,
      run: () => {
        if (!view) return;
        view.dispatch({
          selection: { anchor: symbol.from },
          effects: EditorView.scrollIntoView(symbol.from, { y: 'center' }),
        });
        view.focus();
      },
    })),
    rect.left,
    rect.bottom + 2,
  );
}

let crumbsFrame = 0;
function scheduleCrumbs(): void {
  if (crumbsFrame) return;
  crumbsFrame = requestAnimationFrame(() => {
    crumbsFrame = 0;
    renderCrumbs();
  });
}

/** The outline under the innermost breadcrumb, wherever it was asked for. */
function openOutline(): void {
  const crumbs = crumbsEl.querySelectorAll<HTMLElement>('.crumb');
  showOutline(crumbs[crumbs.length - 1] ?? crumbsEl);
}

function crumbLabel(text: string): HTMLSpanElement {
  const label = document.createElement('span');
  label.className = 'crumb-label';
  label.textContent = text;
  return label;
}

function crumbSeparator(): HTMLElement {
  const sep = document.createElement('span');
  sep.className = 'crumb-sep';
  sep.innerHTML =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  return sep;
}

const FILE_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 1.75h6l3 3v9.5h-9z M9.5 1.75v3h3" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>';

function treeFileIcon(name: string): HTMLElement {
  const badge = fileBadge(name);
  if (badge.textContent) return badge;
  const icon = document.createElement('span');
  icon.className = 'tree-file';
  icon.innerHTML = FILE_ICON;
  return icon;
}

/**
 * The tree under `root`, opened at `selected` (a folder or file in the path):
 * every folder between them starts expanded.
 */
function showFolderPicker(anchor: HTMLElement, root: string, selected: string): void {
  const expanded: string[] = [];
  for (let dir = parentDir(selected); dir.length > root.length; dir = parentDir(dir)) expanded.unshift(dir);
  if (selected !== file) expanded.push(selected);
  const rect = anchor.getBoundingClientRect();
  showTreePicker({
    root,
    expanded,
    selected,
    list: (dir) => sdk.request('editor.listDir', { path: dir }) as Promise<TreeListing>,
    fileIcon: treeFileIcon,
    open: (path) => {
      if (path === file) {
        view?.focus();
        return;
      }
      void sdk.request('editor.openFile', { path }).catch((error: unknown) => flash(`打开失败：${errorText(error)}`));
    },
    x: rect.left,
    y: rect.bottom + 2,
  });
}

/** VS Code's breadcrumbs: folders › file › the symbols around the cursor. */
function renderCrumbs(): void {
  crumbsEl.replaceChildren();
  if (!file) {
    const empty = document.createElement('span');
    empty.className = 'crumb';
    empty.textContent = '未选择文件';
    crumbsEl.append(empty);
    return;
  }
  const current = file;
  const rel = relativePath(current);
  // Folders are only browsable inside the workspace: the host refuses the rest.
  const root = rel !== current && workspaceId ? workspaceId.replace(/[/\\]+$/, '') : null;
  const sep = current.includes('\\') && !current.includes('/') ? '\\' : '/';
  const parts = rel.split(/[/\\]/);
  const name = parts.pop() ?? rel;
  parts.forEach((part, index) => {
    const relDir = parts.slice(0, index + 1).join('/');
    const partWrap = document.createElement('span');
    partWrap.className = 'crumb-part';
    if (!root) {
      const crumb = document.createElement('span');
      crumb.className = 'crumb dir';
      crumb.append(crumbLabel(part));
      partWrap.append(crumb, crumbSeparator());
      crumbsEl.append(partWrap);
      return;
    }
    const dir = [root, ...parts.slice(0, index + 1)].join(sep);
    const crumb = document.createElement('button');
    crumb.type = 'button';
    crumb.className = 'crumb dir';
    crumb.append(crumbLabel(part));
    setTip(crumb, `${relDir}\n点击浏览这一层的文件`);
    crumb.addEventListener('click', () => showFolderPicker(crumb, parentDir(dir), dir));
    partWrap.append(crumb, crumbSeparator());
    crumbsEl.append(partWrap);
  });
  const fileCrumb = document.createElement('button');
  fileCrumb.type = 'button';
  fileCrumb.className = 'crumb file';
  fileCrumb.append(fileBadge(name), crumbLabel(name));
  if (root) {
    setTip(fileCrumb, `${rel}\n点击查看同一文件夹里的文件`);
    fileCrumb.addEventListener('click', () => showFolderPicker(fileCrumb, parentDir(current), current));
  } else {
    setTip(fileCrumb, `${current}\n点击查看文件大纲`);
    fileCrumb.addEventListener('click', () => showOutline(fileCrumb));
  }
  // The unsaved dot sits on the filename, and stays there when folders ellipsize.
  const fileWrap = document.createElement('span');
  fileWrap.className = 'crumb-file';
  fileWrap.append(fileCrumb, dirtyEl);
  crumbsEl.append(fileWrap);

  // While a preview is open this bar is the source tab, so it names the file.
  // The heading under the cursor stays on the breadcrumb only when there is no preview.
  if (previewMode !== 'off') return;

  const path = view ? symbolPath(currentSymbols(), view.state.selection.main.head) : [];
  for (const symbol of path) {
    const crumb = document.createElement('button');
    crumb.type = 'button';
    crumb.className = 'crumb symbol';
    const icon = document.createElement('span');
    icon.className = `sym sym-${symbol.kind}`;
    icon.textContent = SYMBOL_GLYPH[symbol.kind][0];
    crumb.append(icon, crumbLabel(symbol.name));
    setTip(crumb, `${SYMBOL_GLYPH[symbol.kind][1]} ${symbol.name}\n点击查看文件大纲`);
    crumb.addEventListener('click', () => showOutline(crumb));
    const partWrap = document.createElement('span');
    partWrap.className = 'crumb-part symbol-part';
    partWrap.append(crumbSeparator(), crumb);
    crumbsEl.append(partWrap);
  }
}

// ── Status bar ──

function problemCounts(): { errors: number; warnings: number } {
  let errors = 0;
  let warnings = 0;
  if (view) {
    forEachDiagnostic(view.state, (diagnostic) => {
      if (diagnostic.severity === 'error') errors += 1;
      else if (diagnostic.severity === 'warning') warnings += 1;
    });
  }
  return { errors, warnings };
}

function updateProblems(): void {
  const { errors, warnings } = problemCounts();
  problemsBtn.innerHTML =
    `<svg class="sb-error" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path d="M6 6l4 4M10 6l-4 4"/></svg>${errors}` +
    `<svg class="sb-warning" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5l6 11H2z"/><path d="M8 6.5v3.2M8 11.6v.1"/></svg>${warnings}`;
  problemsBtn.classList.toggle('has-errors', errors > 0);
  setTip(
    problemsBtn,
    errors + warnings > 0 ? `${errors} 个错误，${warnings} 个警告\n点击查看问题列表（${MOD}${SHIFT}M）` : '没有问题',
  );
}

function updateStatus(): void {
  if (!view) return;
  const main = view.state.selection.main;
  const line = view.state.doc.lineAt(main.head);
  const selected = main.to - main.from;
  cursorBtn.textContent = `行 ${line.number}，列 ${main.head - line.from + 1}${selected > 0 ? `（已选 ${selected}）` : ''}`;
  setTip(cursorBtn, `跳转到行（${IS_MAC ? '⌃G' : 'Ctrl+G'}）`);
  indentBtn.textContent = indent.label;
  setTip(indentBtn, '缩进方式：点击切换');
  eolEl.textContent = eol;
  setTip(eolEl, eol === 'CRLF' ? '换行符：CRLF（Windows）' : '换行符：LF（Unix）');
  languageEl.textContent = languageName;
  setTip(languageEl, `语言模式：${languageName}`);
}

/** VS Code's guess: the most common step between consecutive indented lines. */
function detectIndent(text: string): { unit: string; label: string } {
  let tabs = 0;
  let spaced = 0;
  let previous = 0;
  const steps = new Map<number, number>();
  const lines = text.split('\n', 4000);
  for (const line of lines) {
    const match = /^([ \t]*)\S/.exec(line);
    if (!match) continue;
    const lead = match[1];
    if (lead.startsWith('\t')) {
      tabs += 1;
      continue;
    }
    const width = lead.length;
    const step = Math.abs(width - previous);
    if (step > 0 && step <= 8) {
      steps.set(step, (steps.get(step) ?? 0) + 1);
      spaced += 1;
    }
    previous = width;
  }
  if (tabs > spaced) return { unit: '\t', label: '制表符' };
  let best = 2;
  let bestCount = 0;
  for (const [step, count] of steps) {
    if (count > bestCount || (count === bestCount && step < best)) {
      best = step;
      bestCount = count;
    }
  }
  return { unit: ' '.repeat(best), label: `空格: ${best}` };
}

function setIndent(next: { unit: string; label: string }): void {
  indent = next;
  view?.dispatch({ effects: indentConf.reconfigure(indentUnit.of(next.unit)) });
  updateStatus();
}

// ── Wrapping ──

const PROSE = /\.(md|mdx|markdown|txt|rst|adoc|log)$/i;
const wrapKey = (): string => (file && PROSE.test(file) ? 'editor.wrap.prose' : 'editor.wrap.code');
function wrapDefault(): boolean {
  try {
    const stored = localStorage.getItem(wrapKey());
    if (stored !== null) return stored === '1';
  } catch {
    // Storage unavailable: fall through to the default.
  }
  // VS Code wraps nothing by default; prose reads better wrapped.
  return Boolean(file && PROSE.test(file));
}
function toggleWrap(): boolean {
  wrap = !wrap;
  try {
    localStorage.setItem(wrapKey(), wrap ? '1' : '0');
  } catch {
    // Not persisted.
  }
  view?.dispatch({ effects: wrapConf.reconfigure(wrap ? EditorView.lineWrapping : []) });
  flash(wrap ? '已开启自动换行' : '已关闭自动换行');
  return true;
}

// ── Clipboard and paths ──

async function copyText(text: string, note: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    flash(note);
  } catch {
    flash('无法写入剪贴板');
  }
}

function selectionText(): string {
  if (!view) return '';
  return view.state.selection.ranges.map((range) => view!.state.sliceDoc(range.from, range.to)).join('\n');
}

async function cutOrCopy(cut: boolean): Promise<void> {
  if (!view) return;
  const main = view.state.selection.main;
  // VS Code copies the whole line when nothing is selected.
  const line = view.state.doc.lineAt(main.head);
  const text = main.empty ? `${line.text}\n` : selectionText();
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    flash('无法写入剪贴板');
    return;
  }
  if (cut) {
    view.dispatch(
      main.empty
        ? { changes: { from: line.from, to: Math.min(line.to + 1, view.state.doc.length) }, userEvent: 'delete.cut' }
        : { ...view.state.replaceSelection(''), userEvent: 'delete.cut' },
    );
  }
  view.focus();
}

async function paste(): Promise<void> {
  if (!view) return;
  try {
    const text = await navigator.clipboard.readText();
    view.dispatch({ ...view.state.replaceSelection(text), userEvent: 'input.paste', scrollIntoView: true });
    view.focus();
  } catch {
    flash(`无法读取剪贴板，请用 ${MOD}V 粘贴`);
  }
}

// ── Ask AI (⌘L) ──

function lineSpan(state: EditorState, range: { from: number; to: number }): { start: number; end: number } {
  const start = state.doc.lineAt(range.from).number;
  // A selection ending at a line start does not include that line.
  const endPos = range.to > range.from && state.doc.lineAt(range.to).from === range.to ? range.to - 1 : range.to;
  return { start, end: state.doc.lineAt(endPos).number };
}

function spanLabel(name: string, span: { start: number; end: number } | null): string {
  if (!span) return `${name}（整个文件）`;
  return span.start === span.end ? `${name}:${span.start}` : `${name}:${span.start}-${span.end}`;
}

function lineRangeLabel(state: EditorState, range: { from: number; to: number } | null): string {
  return spanLabel(file ? baseName(file) : '', range ? lineSpan(state, range) : null);
}

const ask = askExtension({
  label: lineRangeLabel,
  async send({ question, from, to }) {
    if (!view || !file) return;
    const state = view.state;
    const span = to > from ? lineSpan(state, { from, to }) : null;
    const label = spanLabel(relativePath(file), span);
    try {
      await sdk.request('editor.ask', {
        question,
        label,
        language: languageAlias,
        line: state.doc.lineAt(state.selection.main.head).number,
        ...(span ? { code: state.sliceDoc(from, to), startLine: span.start, endLine: span.end } : {}),
      });
      flash('已发送到对话');
    } catch (error) {
      flash(`发送失败：${errorText(error)}`);
      throw error;
    }
  },
});

// ── Menus ──

function contextEntries(pos: number): MenuEntry[] {
  const current = view;
  if (!current) return [];
  const hasSelection = !current.state.selection.main.empty;
  const entries: MenuEntry[] = [];
  if (lspActions) {
    const actions = lspActions;
    entries.push(
      { label: '转到定义', hint: 'F12', run: () => void actions.goToDefinition(current, pos) },
      { label: '重命名符号', hint: 'F2', run: () => void actions.rename(current, pos) },
      'separator',
    );
  }
  entries.push(
    { label: hasSelection ? '询问 AI（选中的代码）' : '询问 AI（这个文件）', hint: `${MOD}L`, run: () => ask.open(current) },
    'separator',
    { label: '剪切', hint: `${MOD}X`, run: () => void cutOrCopy(true) },
    { label: '复制', hint: `${MOD}C`, run: () => void cutOrCopy(false) },
    { label: '粘贴', hint: `${MOD}V`, run: () => void paste() },
    'separator',
    { label: '查找', hint: `${MOD}F`, run: () => void openSearchPanel(current) },
    { label: '替换', hint: IS_MAC ? '⌥⌘F' : 'Ctrl+H', run: () => void openReplacePanel(current) },
    { label: '切换行注释', hint: `${MOD}/`, run: () => void toggleComment(current) },
    'separator',
    { label: '复制路径', run: () => file && void copyText(file, '已复制路径') },
    { label: '复制相对路径', run: () => file && void copyText(relativePath(file), '已复制相对路径') },
  );
  return entries;
}

function moreEntries(): MenuEntry[] {
  const current = view;
  return [
    { label: '保存', hint: `${MOD}S`, disabled: !dirty, run: () => saveSoon() },
    { label: '从磁盘重新加载', run: reload },
    'separator',
    ...(previewKind(file)
      ? ([
          {
            label: previewMode === 'off' ? '打开预览' : previewMode === 'full' ? '显示源码' : '关闭预览',
            hint: `${SHIFT}${MOD}V`,
            run: () => togglePreview(),
          },
          'separator',
        ] satisfies MenuEntry[])
      : []),
    { label: '查找', hint: `${MOD}F`, disabled: !current, run: () => current && void openSearchPanel(current) },
    { label: '替换', hint: IS_MAC ? '⌥⌘F' : 'Ctrl+H', disabled: !current, run: () => current && void openReplacePanel(current) },
    { label: '跳转到行…', hint: IS_MAC ? '⌃G' : 'Ctrl+G', disabled: !current, run: () => current && void gotoLine(current) },
    { label: '转到符号…', hint: `${SHIFT}${MOD}O`, disabled: !current, run: openOutline },
    'separator',
    { label: '自动换行', hint: `${ALT}Z`, checked: wrap, run: () => void toggleWrap() },
    { label: '全部折叠', disabled: !current, run: () => current && void foldAll(current) },
    { label: '全部展开', disabled: !current, run: () => current && void unfoldAll(current) },
    'separator',
    { label: '复制路径', disabled: !file, run: () => file && void copyText(file, '已复制路径') },
    { label: '复制相对路径', disabled: !file, run: () => file && void copyText(relativePath(file), '已复制相对路径') },
    'separator',
    { label: '打开变更面板', run: () => void sdk.request('changes.show').catch(() => {}) },
  ];
}

moreBtn.addEventListener('click', () => {
  const rect = moreBtn.getBoundingClientRect();
  showMenu(moreEntries(), rect.right, rect.bottom + 2, 'right');
});

indentBtn.addEventListener('click', () => {
  const rect = indentBtn.getBoundingClientRect();
  const options = [
    { unit: '  ', label: '空格: 2' },
    { unit: '    ', label: '空格: 4' },
    { unit: '\t', label: '制表符' },
  ];
  showMenu(
    [
      ...options.map((option) => ({
        label: option.unit === '\t' ? '使用制表符缩进' : `使用 ${option.unit.length} 个空格缩进`,
        checked: option.unit === indent.unit,
        run: () => setIndent(option),
      })),
      'separator',
      { label: '按文件内容重新检测', run: () => view && setIndent(detectIndent(view.state.doc.toString())) },
    ],
    rect.right,
    rect.top - 4,
    'right',
  );
  // Open upwards from the status bar.
  const menu = document.querySelector<HTMLElement>('.menu');
  if (menu) menu.style.top = `${Math.max(4, rect.top - menu.offsetHeight - 4)}px`;
});

cursorBtn.addEventListener('click', () => {
  if (view) gotoLine(view);
});
problemsBtn.addEventListener('click', () => {
  if (view) openLintPanel(view);
});

// ── The editor ──

function scrollToLine(line: number): void {
  if (!view) return;
  const target = Math.min(Math.max(Math.floor(line), 1), view.state.doc.lines);
  const info = view.state.doc.line(target);
  view.dispatch({ selection: { anchor: info.from }, effects: EditorView.scrollIntoView(info.from, { y: 'center' }) });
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
  closeMenu();
  const lsp =
    lspLanguage && workspaceId && file
      ? lspExtensions({
          file,
          workspaceId,
          languageId: lspLanguage,
          onError: (message) => setBanner(message, true),
        })
      : null;
  lspActions = lsp?.actions ?? null;
  indent = detectIndent(content);
  wrap = wrapDefault();
  view = new EditorView({
    state: EditorState.create({
      doc: content,
      extensions: [
        reviewCompartment.of([]),
        Prec.high(
          keymap.of([
            {
              key: 'Mod-s',
              run: () => {
                saveSoon();
                return true;
              },
            },
            { key: 'Alt-z', run: toggleWrap },
            { key: 'Mod-Alt-f', run: openReplacePanel },
            { key: 'Ctrl-h', run: openReplacePanel },
            { key: 'Ctrl-g', run: gotoLine },
            { key: 'Mod-Shift-m', run: openLintPanel },
            { key: 'Mod-Shift-v', run: togglePreview },
            {
              key: 'Mod-k v',
              run: () => {
                if (!previewKind(file)) return false;
                setPreviewMode('split');
                return true;
              },
            },
            {
              key: 'Mod-Shift-o',
              run: () => {
                openOutline();
                return true;
              },
            },
          ]),
        ),
        // Tab indents (Shift-Tab outdents) instead of moving focus out of
        // the document.
        keymap.of([indentWithTab]),
        editorSetup(),
        EditorState.phrases.of(PHRASES),
        ask.extension,
        wrapConf.of(wrap ? EditorView.lineWrapping : []),
        indentConf.of(indentUnit.of(indent.unit)),
        themeConf.of(EditorView.darkTheme.of(document.documentElement.dataset.theme === 'dark')),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            setDirty(true);
            scheduleLspChange(update.state.doc.toString());
            schedulePreview();
            scheduleAutoSave();
          }
          if (update.focusChanged && !update.view.hasFocus) saveSoon();
          if (update.docChanged || update.selectionSet) updateStatus();
          if (update.docChanged || update.selectionSet || syntaxTree(update.state) !== syntaxTree(update.startState)) {
            scheduleCrumbs();
          }
        }),
        EditorView.domEventHandlers({
          contextmenu: (event, current) => {
            const pos = current.posAtCoords({ x: event.clientX, y: event.clientY });
            if (pos == null) return false;
            event.preventDefault();
            // Right-clicking outside the selection moves the cursor there, as in VS Code.
            const main = current.state.selection.main;
            if (pos < main.from || pos > main.to) current.dispatch({ selection: { anchor: pos } });
            current.focus();
            showMenu(contextEntries(pos), event.clientX, event.clientY);
            return true;
          },
        }),
        ...(lsp?.extensions ?? []),
        languageConf.of([]),
      ],
    }),
    parent: hostEl,
  });
  view.scrollDOM.addEventListener('scroll', onEditorScroll, { passive: true });

  const description = file ? LanguageDescription.matchFilename(languages, file) : null;
  languageName = description?.name ?? '纯文本';
  languageAlias = description?.alias[0] ?? description?.name.toLowerCase() ?? '';
  if (description) {
    void description
      .load()
      .then((support) => {
        if (view) view.dispatch({ effects: languageConf.reconfigure(support) });
      })
      .catch(() => {});
  }
  updateStatus();
  updateProblems();
  renderCrumbs();
  syncPreviewAvailability();
}

// ── Preview ──
//
// The preview stays inside this editor and opens beside the source. Both then
// show as tabs in the path bar (not host tabs in the window title bar), each
// with its own ×, as in VS Code: closing the source tab leaves the preview
// alone, closing the preview tab leaves the source.

const PREVIEW_SIZE_KEY = 'editor.preview.size';
const PREVIEW_LABEL: Record<PreviewKind, string> = {
  markdown: 'Markdown 预览',
  html: 'HTML 预览',
  mermaid: 'Mermaid 预览',
};

function assetPrefix(): string | null {
  return workspaceId ? `${location.protocol}//${location.host}/__ws/${encodeURIComponent(workspaceId)}/` : null;
}

function assetBase(): string | null {
  const prefix = assetPrefix();
  if (!prefix || !file) return null;
  const rel = relativePath(file);
  if (rel === file) return null;
  const dir = rel.split(/[/\\]/).slice(0, -1).map(encodeURIComponent).join('/');
  return prefix + (dir ? `${dir}/` : '');
}

const preview = new Preview(previewBodyEl, {
  openLink: (url) => {
    const prefix = assetPrefix();
    const href = url.href.split('#')[0];
    if (!prefix || !workspaceId || !href.startsWith(prefix)) return;
    const path = `${workspaceId.replace(/[/\\]+$/, '')}/${decodeURIComponent(href.slice(prefix.length))}`;
    void sdk.request('editor.openFile', { path }).catch((error: unknown) => flash(`打开失败：${errorText(error)}`));
  },
  revealLine: (line) => {
    if (previewMode === 'full') setPreviewMode('split');
    scrollToLine(line);
  },
});

const PREVIEW_TIP: Record<PreviewMode, string> = {
  off: '打开预览',
  split: '关闭预览',
  full: '显示源码',
};

function setPreviewMode(mode: PreviewMode): void {
  const kind = previewKind(file);
  previewMode = kind ? mode : 'off';
  const open = previewMode !== 'off';
  // Actions stay at the right edge of the window: the source bar when it is
  // the only column, the preview bar once that column exists.
  const actionsHost = open ? previewBarEl : sourceBarEl;
  if (paneActionsEl.parentElement !== actionsHost) actionsHost.append(paneActionsEl);
  workbenchEl.dataset.preview = previewMode;
  sourceCloseBtn.hidden = !open;
  previewLabelEl.textContent = kind ? PREVIEW_LABEL[kind] : '预览';
  renderCrumbs();
  previewBtn.hidden = !kind;
  previewBtn.dataset.open = String(open);
  setTip(previewBtn, `${PREVIEW_TIP[previewMode]}（${SHIFT}${MOD}V）`);
  if (!open) {
    preview.clear();
    view?.focus();
  } else {
    renderPreviewNow();
  }
  view?.requestMeasure();
}

/** The eye button: open the preview beside the source, or bring the source back. */
function togglePreview(): boolean {
  if (!previewKind(file)) return false;
  setPreviewMode(previewMode === 'split' ? 'off' : 'split');
  return true;
}

function syncPreviewAvailability(): void {
  const kind = previewKind(file);
  previewBtn.hidden = !kind;
  if (!kind) {
    if (previewMode !== 'off') setPreviewMode('off');
    return;
  }
  if (previewMode !== 'off') setPreviewMode(previewMode);
  else setTip(previewBtn, `${PREVIEW_TIP.off}（${SHIFT}${MOD}V）`);
}

function schedulePreview(): void {
  if (previewMode === 'off') return;
  if (previewTimer) clearTimeout(previewTimer);
  previewTimer = setTimeout(renderPreviewNow, previewKind(file) === 'html' ? 600 : 160);
}

function renderPreviewNow(): void {
  if (previewTimer) {
    clearTimeout(previewTimer);
    previewTimer = null;
  }
  const kind = previewKind(file);
  if (!kind || previewMode === 'off') return;
  void preview
    .render({
      kind,
      text: view ? view.state.doc.toString() : baseline,
      base: assetBase(),
      dark: document.documentElement.dataset.theme === 'dark',
    })
    .then(syncPreviewScroll);
}

function syncPreviewScroll(): void {
  if (!view || previewMode !== 'split') return;
  const block = view.lineBlockAtHeight(view.scrollDOM.scrollTop);
  preview.syncToLine(view.state.doc.lineAt(block.from).number);
}

function onEditorScroll(): void {
  if (previewMode !== 'split' || scrollFrame) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0;
    syncPreviewScroll();
  });
}

previewBtn.addEventListener('click', () => togglePreview());
previewCloseBtn.addEventListener('click', () => setPreviewMode('off'));
sourceCloseBtn.addEventListener('click', () => setPreviewMode('full'));
setTip(sourceCloseBtn, '关闭源码，只看预览');
document.addEventListener('keydown', (event) => {
  if (view?.hasFocus) return;
  if ((IS_MAC ? event.metaKey : event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'v') {
    if (togglePreview()) event.preventDefault();
  }
});

const savedSize = localStorage.getItem(PREVIEW_SIZE_KEY);
if (savedSize && /^\d+(\.\d+)?%$/.test(savedSize)) workbenchEl.style.setProperty('--preview-size', savedSize);
new ResizeObserver(([entry]) => {
  workbenchEl.classList.toggle('stacked', entry.contentRect.width < 520);
}).observe(workbenchEl);

previewSplitter.addEventListener('pointerdown', (event) => {
  event.preventDefault();
  previewSplitter.setPointerCapture(event.pointerId);
  previewSplitter.classList.add('dragging');
  workbenchEl.classList.add('resizing');
  const rect = workbenchEl.getBoundingClientRect();
  const stacked = workbenchEl.classList.contains('stacked');
  const move = (moveEvent: PointerEvent): void => {
    const ratio = stacked
      ? (rect.bottom - moveEvent.clientY) / rect.height
      : (rect.right - moveEvent.clientX) / rect.width;
    workbenchEl.style.setProperty('--preview-size', `${Math.round(Math.min(80, Math.max(20, ratio * 100)))}%`);
  };
  const end = (): void => {
    previewSplitter.removeEventListener('pointermove', move);
    previewSplitter.classList.remove('dragging');
    workbenchEl.classList.remove('resizing');
    localStorage.setItem(PREVIEW_SIZE_KEY, workbenchEl.style.getPropertyValue('--preview-size'));
    view?.requestMeasure();
  };
  previewSplitter.addEventListener('pointermove', move);
  previewSplitter.addEventListener('pointerup', end, { once: true });
  previewSplitter.addEventListener('pointercancel', end, { once: true });
});
previewSplitter.addEventListener('dblclick', () => {
  workbenchEl.style.setProperty('--preview-size', '50%');
  localStorage.setItem(PREVIEW_SIZE_KEY, '50%');
});
setTip(previewSplitter, '拖动调整宽度，双击恢复一半');
setPreviewMode('off');

// ── Inline review ──

const reviewHandlers: ReviewHandlers = {
  onKeep(original) {
    reviewOriginal = original;
    void sdk.request('review.keep', { file, content: original }).catch((error) => {
      setBanner(errorText(error), true);
    });
  },
  onUndo() {
    // Reverting a block edits the buffer; write that, along with anything the
    // user had typed, instead of waiting for the auto-save pause.
    setTimeout(() => saveSoon(), 0);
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
setTip(dirtyEl, `有未写入磁盘的更改，即将自动保存（${MOD}S 立即保存）`);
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

// ── Load and save ──

function cancelAutoSave(): void {
  if (!saveTimer) return;
  clearTimeout(saveTimer);
  saveTimer = null;
}

/** Write the buffer after typing pauses. A save already in flight is retried. */
function scheduleAutoSave(): void {
  cancelAutoSave();
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void save();
  }, AUTO_SAVE_DELAY);
}

/** ⌘S, blur, and reverting an agent edit: write now. */
function saveSoon(): void {
  cancelAutoSave();
  if (dirty) void save();
}

async function load(): Promise<void> {
  if (!file) return;
  cancelAutoSave();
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
            setLspStatus(lspStarted);
          })
          .catch(() => {
            lspStarted = false;
            setLspStatus(false);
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

function setLspStatus(on: boolean): void {
  lspEl.hidden = false;
  lspEl.classList.toggle('off', !on);
  lspEl.textContent = on ? '语言服务' : '语言服务不可用';
  setTip(lspEl, on ? LSP_ON_TIP : LSP_OFF_TIP);
}

async function save(force = false): Promise<void> {
  if (!file || !workspaceId || saving) return;
  const content = view ? view.state.doc.toString() : baseline;
  // Typed back to what is already on disk: nothing to write.
  if (!force && content === baseline) {
    setDirty(false);
    return;
  }
  saving = true;
  let wrote = false;
  try {
    const result = await sdk.request('editor.write', {
      file,
      workspaceId,
      content,
      ...(!force && mtime !== undefined ? { expectedMtime: mtime } : {}),
    });
    baseline = content;
    if (typeof result?.mtime === 'number') mtime = result.mtime;
    wrote = true;
    const latest = view ? view.state.doc.toString() : content;
    if (latest !== content) {
      // Edits landed while the write was in flight. Keep them dirty and
      // schedule the follow-up once `saving` is clear.
      setDirty(true);
    } else {
      setDirty(false);
      setBanner(null);
    }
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
    if (wrote && view && view.state.doc.toString() !== baseline) scheduleAutoSave();
  }
}

function reload(): void {
  if (dirty && !window.confirm('放弃未保存的更改并重新加载？')) return;
  void load();
}

window.addEventListener('blur', () => saveSoon());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') saveSoon();
});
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
    updateProblems();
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
    if (dirty) {
      // Don't let a pending auto-save overwrite the bytes that just landed
      // (an agent edit, a rename, a revert). The banner offers reload or overwrite.
      cancelAutoSave();
      setBanner('文件已在外部被修改，重新加载或覆盖？', true);
    } else void load();
    return;
  }
  if (message.event === 'editor.confirmClose') {
    void (async () => {
      if (dirty) await save();
      const allow = !dirty || window.confirm('有未保存的更改，确定关闭吗？');
      void sdk.request('editor.closeDecision', { allow }).catch(() => {});
    })();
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
    renderCrumbs();
    if (!file) {
      setBanner('没有可打开的文件', true);
      return;
    }
    await load();
  } catch (error) {
    setBanner(errorText(error), true);
  }
})();
