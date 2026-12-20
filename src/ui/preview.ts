/**
 * Live preview of the buffer, as in VS Code / Cursor: Markdown (GFM, code
 * blocks highlighted with the editor's own parsers, ```mermaid diagrams),
 * HTML, Mermaid and SVG files. It renders what is being typed, not what is
 * on disk.
 *
 * Trust: the file is workspace content, and this page holds the plugin SDK.
 * Markdown is sanitized before it enters the page; HTML runs in a sandboxed
 * iframe with an opaque origin; SVG is shown through <img>, which runs no
 * script. Relative assets load through the host's `__ws` route.
 */
import DOMPurify from 'dompurify';
import { LanguageDescription, type Language } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { highlightCode } from '@lezer/highlight';
import { marked, type TokensList } from 'marked';
import { vscodeHighlight } from './setup';

export type PreviewKind = 'markdown' | 'html' | 'mermaid';

const KINDS: Record<string, PreviewKind> = {
  md: 'markdown',
  markdown: 'markdown',
  mdown: 'markdown',
  mkd: 'markdown',
  html: 'html',
  htm: 'html',
  mmd: 'mermaid',
  mermaid: 'mermaid',
};

export function previewKind(path: string | null): PreviewKind | null {
  const ext = path ? /\.([^./\\]+)$/.exec(path)?.[1]?.toLowerCase() : undefined;
  return ext ? (KINDS[ext] ?? null) : null;
}

export interface PreviewInput {
  kind: PreviewKind;
  text: string;
  /** Folder URL the file's relative links resolve against; null outside a workspace. */
  base: string | null;
  dark: boolean;
}

export interface PreviewHooks {
  /** A relative link in the preview: a workspace file by URL under `base`. */
  openLink(url: URL): void;
  /** Double-click in a Markdown preview: the source line of that block. */
  revealLine(line: number): void;
}

const HTML_SANDBOX = 'allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock';

// ── Mermaid (lazy: about 1 MB that most files never need) ──

type Mermaid = typeof import('mermaid')['default'];
let mermaidModule: Promise<Mermaid> | null = null;
let mermaidTheme: string | null = null;
let mermaidSeq = 0;
const svgCache = new Map<string, string>();

async function renderMermaid(code: string, dark: boolean): Promise<string> {
  const theme = dark ? 'dark' : 'default';
  const key = `${theme}\n${code}`;
  const cached = svgCache.get(key);
  if (cached) return cached;
  mermaidModule ??= import('mermaid').then((module) => module.default);
  const mermaid = await mermaidModule;
  if (mermaidTheme !== theme) {
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme, fontFamily: 'inherit' });
    mermaidTheme = theme;
  }
  const id = `mermaid-${++mermaidSeq}`;
  try {
    const { svg } = await mermaid.render(id, code);
    if (svgCache.size > 64) svgCache.clear();
    svgCache.set(key, svg);
    return svg;
  } finally {
    // A failed render leaves its scratch node in <body>.
    document.getElementById(id)?.remove();
    document.getElementById(`d${id}`)?.remove();
  }
}

// ── Code blocks: the editor's own grammars and colours ──

const loadedLanguages = new Map<string, Promise<Language | null>>();

function languageFor(name: string): Promise<Language | null> {
  const key = name.toLowerCase();
  let pending = loadedLanguages.get(key);
  if (!pending) {
    const description = LanguageDescription.matchLanguageName(languages, key, true);
    pending = description
      ? description.load().then((support) => support.language, () => null)
      : Promise.resolve(null);
    loadedLanguages.set(key, pending);
  }
  return pending;
}

async function highlightBlock(code: HTMLElement, lang: string): Promise<void> {
  const language = await languageFor(lang);
  if (!language || !code.isConnected) return;
  const text = code.textContent ?? '';
  const out = document.createDocumentFragment();
  highlightCode(
    text,
    language.parser.parse(text),
    vscodeHighlight,
    (chunk, classes) => {
      if (!classes) {
        out.append(chunk);
        return;
      }
      const span = document.createElement('span');
      span.className = classes;
      span.textContent = chunk;
      out.append(span);
    },
    () => out.append('\n'),
  );
  code.replaceChildren(out);
}

// ── Markdown ──

/** Top-level blocks wrapped with the source line they start on, for scroll sync. */
function markdownHtml(text: string): string {
  const tokens = marked.lexer(text, { gfm: true });
  const parts: string[] = [];
  let line = 1;
  for (const token of tokens) {
    if (token.type !== 'space') {
      const html = marked.parser(Object.assign([token], { links: tokens.links }) as TokensList, { gfm: true });
      parts.push(`<div class="md-block" data-line="${line}">${html}</div>`);
    }
    line += (token.raw.match(/\n/g) ?? []).length;
  }
  return parts.join('');
}

/** GitHub's heading anchors: lowercase, punctuation dropped, spaces → dashes. */
function slug(text: string, seen: Map<string, number>): string {
  const base =
    text
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replace(/\s+/g, '-') || 'section';
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
}

function isRelative(url: string): boolean {
  return url !== '' && !url.startsWith('#') && !/^[a-z][a-z0-9+.-]*:/i.test(url) && !url.startsWith('//');
}

export class Preview {
  private readonly body: HTMLElement;
  private frame: HTMLIFrameElement | null = null;
  private generation = 0;
  private kind: PreviewKind | null = null;
  private base: string | null = null;

  constructor(
    private readonly host: HTMLElement,
    private readonly hooks: PreviewHooks,
  ) {
    this.body = document.createElement('div');
    this.body.className = 'preview-doc';
    host.append(this.body);
    host.addEventListener('click', this.onClick);
    host.addEventListener('dblclick', this.onDoubleClick);
  }

  async render(input: PreviewInput): Promise<void> {
    const generation = ++this.generation;
    const kindChanged = this.kind !== input.kind;
    this.kind = input.kind;
    this.base = input.base;
    this.host.dataset.kind = input.kind;

    if (input.kind === 'html') {
      this.body.replaceChildren();
      this.renderHtml(input);
      return;
    }
    this.frame?.remove();
    this.frame = null;

    if (input.kind === 'mermaid') {
      const holder = document.createElement('div');
      holder.className = 'preview-mermaid';
      if (kindChanged) this.body.replaceChildren();
      try {
        const svg = input.text.trim() ? await renderMermaid(input.text, input.dark) : '';
        if (generation !== this.generation) return;
        holder.innerHTML = svg || '<p class="preview-empty">空白图表</p>';
      } catch (error) {
        if (generation !== this.generation) return;
        holder.replaceChildren(this.errorBox(error));
      }
      this.body.replaceChildren(holder);
      return;
    }

    // Markdown: keep the reader's place across re-renders.
    const scroll = this.host.scrollTop;
    const html = DOMPurify.sanitize(markdownHtml(input.text), {
      ADD_ATTR: ['data-line'],
      FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select'],
    });
    const doc = document.createElement('div');
    doc.className = 'markdown-body';
    doc.innerHTML = html;
    // GFM task lists: marked's checkboxes become static boxes; no other input survives.
    doc.querySelectorAll('input').forEach((input) => {
      if (input.type !== 'checkbox') {
        input.remove();
        return;
      }
      const box = document.createElement('span');
      box.className = `task-box${input.checked ? ' done' : ''}`;
      input.closest('li')?.classList.add('task');
      input.replaceWith(box);
    });
    const seen = new Map<string, number>();
    doc.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6').forEach((heading) => {
      heading.id = slug(heading.textContent ?? '', seen);
    });
    if (input.base) {
      const base = input.base;
      doc.querySelectorAll<HTMLElement>('img[src], video[src], audio[src], source[src]').forEach((el) => {
        const src = el.getAttribute('src') ?? '';
        if (isRelative(src)) el.setAttribute('src', new URL(src, base).href);
      });
    }
    const pending: Promise<void>[] = [];
    doc.querySelectorAll<HTMLElement>('pre > code').forEach((code) => {
      const lang = /language-([\w#+.-]+)/.exec(code.className)?.[1] ?? '';
      const pre = code.parentElement as HTMLElement;
      if (lang.toLowerCase() === 'mermaid') {
        const holder = document.createElement('div');
        holder.className = 'preview-mermaid';
        const source = code.textContent ?? '';
        pre.replaceWith(holder);
        pending.push(
          renderMermaid(source, input.dark).then(
            (svg) => {
              holder.innerHTML = svg;
            },
            (error: unknown) => {
              holder.replaceChildren(this.errorBox(error));
            },
          ),
        );
      } else if (lang) {
        pre.dataset.lang = lang;
        pending.push(highlightBlock(code, lang));
      }
    });
    if (generation !== this.generation) return;
    this.body.replaceChildren(doc);
    this.host.scrollTop = scroll;
    await Promise.all(pending);
  }

  /** Scroll so the block holding source `line` sits at the top. */
  syncToLine(line: number): void {
    if (this.kind !== 'markdown') return;
    const blocks = [...this.body.querySelectorAll<HTMLElement>('[data-line]')];
    if (blocks.length === 0) return;
    let index = 0;
    while (index + 1 < blocks.length && Number(blocks[index + 1].dataset.line) <= line) index++;
    const block = blocks[index];
    const start = Number(block.dataset.line);
    const next = blocks[index + 1];
    const end = next ? Number(next.dataset.line) : start + 1;
    const top = block.offsetTop;
    const bottom = next ? next.offsetTop : top + block.offsetHeight;
    const ratio = end > start ? Math.min(1, Math.max(0, (line - start) / (end - start))) : 0;
    this.host.scrollTop = Math.max(0, top + (bottom - top) * ratio - 12);
  }

  clear(): void {
    ++this.generation;
    this.kind = null;
    this.body.replaceChildren();
    this.frame?.remove();
    this.frame = null;
  }

  private renderHtml(input: PreviewInput): void {
    if (!this.frame) {
      this.frame = document.createElement('iframe');
      this.frame.className = 'preview-frame';
      this.frame.setAttribute('sandbox', HTML_SANDBOX);
      this.frame.title = 'HTML 预览';
      this.host.append(this.frame);
    }
    const base = input.base ? `<base href="${input.base.replace(/"/g, '&quot;')}">` : '';
    const text = input.text;
    // <base> must precede anything that loads; put it at the top of <head>.
    const withBase = /<head[^>]*>/i.test(text)
      ? text.replace(/<head[^>]*>/i, (head) => head + base)
      : base + text;
    this.frame.srcdoc = withBase;
  }

  private errorBox(error: unknown): HTMLElement {
    const box = document.createElement('div');
    box.className = 'preview-error';
    const title = document.createElement('strong');
    title.textContent = 'Mermaid 语法错误';
    const detail = document.createElement('pre');
    detail.textContent = error instanceof Error ? error.message : String(error);
    box.append(title, detail);
    return box;
  }

  private onClick = (event: MouseEvent): void => {
    const link = (event.target as Element | null)?.closest?.('a[href]');
    if (!link || !this.body.contains(link)) return;
    event.preventDefault();
    const href = link.getAttribute('href') ?? '';
    if (href.startsWith('#')) {
      const target = this.body.querySelector(`[id="${CSS.escape(decodeURIComponent(href.slice(1)))}"]`);
      target?.scrollIntoView({ block: 'start' });
      return;
    }
    if (/^(https?:|mailto:)/i.test(href)) {
      // The host hands http(s) to the system browser.
      window.open(href, '_blank');
      return;
    }
    if (isRelative(href) && this.base) this.hooks.openLink(new URL(href, this.base));
  };

  private onDoubleClick = (event: MouseEvent): void => {
    if (this.kind !== 'markdown') return;
    const block = (event.target as Element | null)?.closest?.('[data-line]');
    if (block instanceof HTMLElement) this.hooks.revealLine(Number(block.dataset.line));
  };
}
