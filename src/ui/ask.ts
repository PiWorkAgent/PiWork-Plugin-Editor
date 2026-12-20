/**
 * Cursor's ⌘L, for this editor: select code, and a「询问 AI」chip appears over
 * the selection; it (or ⌘L) opens a small composer under the code. The
 * question goes to the current conversation as a request card quoting the
 * code and where it came from — the answer lands in the chat, beside the file,
 * where it can be followed up.
 *
 * Both layers live inside the editor's scroller, so they scroll with the code
 * and never leave this pane.
 */
import { type EditorState, type Extension, Prec } from '@codemirror/state';
import { EditorView, keymap, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { setTip } from './tooltip';

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
export const ASK_KEY = IS_MAC ? '⌘L' : 'Ctrl+L';

export interface AskRequest {
  question: string;
  /** Empty when asking about the whole file. */
  from: number;
  to: number;
}

export interface AskOptions {
  /** e.g. "main.ts:12-20"; `null` range means the whole file. */
  label(state: EditorState, range: { from: number; to: number } | null): string;
  send(request: AskRequest): Promise<void>;
}

const QUICK = ['解释这段代码', '找出潜在问题', '如何改进', '写单元测试'];

const SPARK =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M7 1.5l1.3 3.7L12 6.5 8.3 7.8 7 11.5 5.7 7.8 2 6.5l3.7-1.3zM12.5 10l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z" fill="currentColor"/></svg>';

class AskPlugin {
  readonly chip: HTMLButtonElement;
  composer: HTMLElement | null = null;
  private dragging = false;
  private range: { from: number; to: number } | null = null;

  constructor(
    readonly view: EditorView,
    readonly options: AskOptions,
  ) {
    this.chip = document.createElement('button');
    this.chip.type = 'button';
    this.chip.className = 'ask-chip';
    this.chip.innerHTML = `${SPARK}<span>询问 AI</span><kbd>${ASK_KEY}</kbd>`;
    setTip(this.chip, '就选中的代码向 AI 提问，回答会出现在对话里');
    this.chip.hidden = true;
    this.chip.addEventListener('mousedown', (event) => event.preventDefault());
    this.chip.addEventListener('click', () => this.open());
    view.scrollDOM.append(this.chip);

    view.contentDOM.addEventListener('pointerdown', this.onDown);
    document.addEventListener('pointerup', this.onUp, true);
    this.schedule();
  }

  private onDown = (): void => {
    this.dragging = true;
    this.chip.hidden = true;
  };

  private onUp = (): void => {
    if (!this.dragging) return;
    this.dragging = false;
    this.schedule();
  };

  update(update: ViewUpdate): void {
    if (this.composer && update.docChanged) this.close();
    if (update.selectionSet || update.docChanged || update.focusChanged || update.geometryChanged) {
      this.schedule();
    }
  }

  private schedule(): void {
    this.view.requestMeasure({
      key: this,
      read: (view) => {
        const selection = view.state.selection.main;
        const showChip = !this.composer && !this.dragging && view.hasFocus && !selection.empty;
        const scroller = view.scrollDOM.getBoundingClientRect();
        const start = showChip ? view.coordsAtPos(selection.from) : null;
        const end = showChip ? view.coordsAtPos(selection.to) : null;
        const anchor = this.composer && this.range ? view.coordsAtPos(Math.max(this.range.to, this.range.from)) : null;
        return {
          showChip: showChip && start !== null,
          start,
          end,
          anchor,
          scroller,
          scrollTop: view.scrollDOM.scrollTop,
          scrollLeft: view.scrollDOM.scrollLeft,
          width: view.scrollDOM.clientWidth,
          chipWidth: this.chip.offsetWidth || 110,
          gutter: view.dom.querySelector<HTMLElement>('.cm-gutters')?.offsetWidth ?? 0,
        };
      },
      write: (m) => {
        this.chip.hidden = !m.showChip;
        if (m.showChip && m.start) {
          // Above the selection's first line, at the right; below its last
          // line when the first is at the top edge.
          let top = m.start.top - m.scroller.top + m.scrollTop - 30;
          if (top < m.scrollTop + 2 && m.end) top = m.end.bottom - m.scroller.top + m.scrollTop + 6;
          this.chip.style.top = `${top}px`;
          this.chip.style.left = `${m.scrollLeft + m.width - m.chipWidth - 18}px`;
        }
        if (this.composer) {
          const lineBottom = m.anchor ? m.anchor.bottom - m.scroller.top + m.scrollTop : m.scrollTop + 8;
          this.composer.style.top = `${lineBottom + 6}px`;
          this.composer.style.left = `${m.scrollLeft + m.gutter + 4}px`;
          this.composer.style.width = `${Math.max(240, Math.min(560, m.width - m.gutter - 22))}px`;
        }
      },
    });
  }

  open(): void {
    const selection = this.view.state.selection.main;
    this.range = selection.empty ? null : { from: selection.from, to: selection.to };
    this.composer?.remove();
    this.chip.hidden = true;

    const card = document.createElement('div');
    card.className = 'ask-card';
    const head = document.createElement('div');
    head.className = 'ask-head';
    const title = document.createElement('span');
    title.className = 'ask-title';
    title.innerHTML = `${SPARK}<span>询问 AI</span>`;
    const source = document.createElement('span');
    source.className = 'ask-source';
    source.textContent = this.options.label(this.view.state, this.range);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'ask-close';
    close.textContent = '×';
    close.setAttribute('aria-label', '关闭');
    setTip(close, '关闭（Esc）');
    head.append(title, source, close);

    const input = document.createElement('textarea');
    input.className = 'ask-input';
    input.rows = 1;
    input.placeholder = this.range ? '就这段代码问点什么…' : '就这个文件问点什么…';
    input.spellcheck = false;

    const foot = document.createElement('div');
    foot.className = 'ask-foot';
    const chips = document.createElement('div');
    chips.className = 'ask-quick';
    for (const text of QUICK) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.textContent = text;
      chip.addEventListener('click', () => void this.submit(text));
      chips.append(chip);
    }
    const send = document.createElement('button');
    send.type = 'button';
    send.className = 'ask-send';
    send.textContent = '发送';
    setTip(send, '发送到当前对话（Enter）；Shift+Enter 换行');
    foot.append(chips, send);
    card.append(head, input, foot);

    const fit = (): void => {
      input.style.height = '';
      input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
    };
    input.addEventListener('input', fit);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        this.close();
        this.view.focus();
      } else if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void this.submit(input.value);
      }
    });
    close.addEventListener('click', () => {
      this.close();
      this.view.focus();
    });
    send.addEventListener('click', () => void this.submit(input.value));
    // Typing here must not reach the editor's keymap.
    card.addEventListener('keydown', (event) => event.stopPropagation());

    this.composer = card;
    this.view.scrollDOM.append(card);
    this.schedule();
    requestAnimationFrame(() => {
      input.focus();
      // Keep the composer in view when the selection ends near the bottom.
      card.scrollIntoView({ block: 'nearest' });
    });
  }

  private async submit(question: string): Promise<void> {
    const text = question.trim();
    if (!text || !this.composer) return;
    const range = this.range;
    const card = this.composer;
    card.classList.add('sending');
    try {
      await this.options.send({ question: text, from: range?.from ?? 0, to: range?.to ?? 0 });
      this.close();
      this.view.focus();
    } catch {
      card.classList.remove('sending');
    }
  }

  close(): void {
    this.composer?.remove();
    this.composer = null;
    this.range = null;
    this.schedule();
  }

  destroy(): void {
    this.view.contentDOM.removeEventListener('pointerdown', this.onDown);
    document.removeEventListener('pointerup', this.onUp, true);
    this.chip.remove();
    this.composer?.remove();
  }
}

export function askExtension(options: AskOptions): { extension: Extension; open(view: EditorView): void } {
  const plugin = ViewPlugin.define((view) => new AskPlugin(view, options));
  const open = (view: EditorView): boolean => {
    const instance = view.plugin(plugin);
    if (!instance) return false;
    instance.open();
    return true;
  };
  return {
    extension: [
      plugin,
      // Not CodeMirror's select-line: ⌘L is "ask about this" in Cursor.
      Prec.high(keymap.of([{ key: 'Mod-l', run: open }])),
    ],
    open: (view) => void open(view),
  };
}
