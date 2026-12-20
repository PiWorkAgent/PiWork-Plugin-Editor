import { Compartment, Prec, type Extension } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import {
  acceptChunk,
  getChunks,
  getOriginalDoc,
  goToNextChunk,
  goToPreviousChunk,
  rejectChunk,
  unifiedMergeView,
} from '@codemirror/merge';

/**
 * Inline review of the agent's pending changes, modelled on Cursor: the file
 * opens as an inline diff against its review baseline (what it held before
 * the agent, or what the user last kept). Each changed block offers 撤销 /
 * 保留, and a floating bar walks the blocks and the conversation's other
 * pending files, with file-level 撤销文件 / 保留文件.
 *
 * Semantics follow the host's keep/undo model (protocol 15):
 * - keeping a block moves the baseline to the merged text (a partial keep);
 * - undoing a block edits the buffer back and saves it, like Cursor applying
 *   the undo to disk at once;
 * - 保留文件 / 撤销文件 resolve the whole file in one step.
 */

export const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const mod = isMac ? '⌘' : 'Ctrl+';
const shift = isMac ? '⇧' : 'Shift+';

export const reviewKeys = {
  keep: `${mod}Y`,
  undo: isMac ? `${shift}${mod}Y` : `${mod}${shift}Y`,
  keepFile: isMac ? `${shift}${mod}⏎` : `${mod}${shift}Enter`,
  undoFile: isMac ? `${shift}${mod}⌫` : `${mod}${shift}Backspace`,
};

export interface ReviewHandlers {
  /** A block was kept; `original` is the new baseline text. */
  onKeep(original: string, remaining: number): void;
  /** A block was undone in the buffer. */
  onUndo(): void;
  keepFile(): void;
  undoFile(): void;
  /** Cursor or chunk set moved: refresh the bar's position. */
  onChunksChanged(): void;
}

export const reviewCompartment = new Compartment();

function controlButton(type: 'accept' | 'reject', action: (e: MouseEvent) => void): HTMLElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = type === 'accept' ? 'cm-review-keep' : 'cm-review-undo';
  const label = document.createElement('span');
  label.textContent = type === 'accept' ? '保留' : '撤销';
  const key = document.createElement('kbd');
  key.textContent = type === 'accept' ? reviewKeys.keep : reviewKeys.undo;
  button.append(label, key);
  button.dataset.tip =
    type === 'accept' ? `保留这处改动（${reviewKeys.keep}）` : `撤销这处改动，恢复原来的内容（${reviewKeys.undo}）`;
  button.addEventListener('mousedown', action);
  return button;
}

const reviewTheme = EditorView.theme({
  '&.cm-merge-b .cm-changedLine': { backgroundColor: 'var(--rv-added-line)' },
  '&.cm-merge-b .cm-changedText': { background: 'var(--rv-added-text)', borderRadius: '2px' },
  '.cm-deletedChunk': {
    backgroundColor: 'var(--rv-removed-line)',
    paddingLeft: '4px',
    position: 'relative',
  },
  '.cm-deletedChunk .cm-deletedText': { background: 'var(--rv-removed-text)', borderRadius: '2px' },
  '.cm-deletedChunk del': { textDecoration: 'none' },
  '.cm-changeGutter': { width: '3px', paddingLeft: '0' },
  '&.cm-merge-b .cm-changedLineGutter': { background: 'var(--rv-added-bar)' },
  '.cm-deletedLineGutter': { background: 'var(--rv-removed-bar)' },
  // Inside the block's top right, over the end of its first line, so they
  // never cover the unchanged line above (Cursor's placement).
  '.cm-deletedChunk .cm-chunkButtons': {
    position: 'absolute',
    insetInlineEnd: '14px',
    top: '1px',
    zIndex: '2',
    display: 'flex',
    flexDirection: 'row-reverse',
    gap: '4px',
  },
  '.cm-deletedChunk .cm-chunkButtons button': {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    margin: '0',
    padding: '0 7px',
    height: '19px',
    border: '1px solid hsl(var(--border, 0 0% 91%))',
    borderRadius: '4px',
    font: '500 11px/1.6 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
    cursor: 'pointer',
    boxShadow: '0 1px 3px rgba(0, 0, 0, 0.12)',
  },
  '.cm-deletedChunk .cm-chunkButtons kbd': {
    font: 'inherit',
    fontSize: '10px',
    opacity: '0.7',
  },
  '.cm-deletedChunk .cm-chunkButtons .cm-review-undo': {
    background: 'var(--ed-widget-bg)',
    color: 'var(--ed-fg)',
  },
  '.cm-deletedChunk .cm-chunkButtons .cm-review-undo:hover': { background: 'var(--ed-list-hover)' },
  '.cm-deletedChunk .cm-chunkButtons .cm-review-keep': {
    background: 'var(--rv-keep-bg)',
    color: 'var(--rv-keep-fg)',
    borderColor: 'transparent',
  },
  '.cm-deletedChunk .cm-chunkButtons .cm-review-keep:hover': { filter: 'brightness(1.08)' },
});

/** The review extension for one file: diff against `original`. */
export function reviewExtension(original: string, handlers: ReviewHandlers): Extension {
  return [
    unifiedMergeView({
      original,
      mergeControls: controlButton,
      highlightChanges: true,
      gutter: true,
      syntaxHighlightDeletions: true,
    }),
    reviewTheme,
    Prec.highest(
      keymap.of([
        { key: 'Mod-y', run: (view) => acceptChunk(view) },
        // Not Cursor's Mod-n: the host's menu owns it (New Window).
        { key: 'Mod-Shift-y', run: (view) => rejectChunk(view) },
        {
          key: 'Mod-Shift-Enter',
          run: () => {
            handlers.keepFile();
            return true;
          },
        },
        {
          key: 'Mod-Shift-Backspace',
          run: () => {
            handlers.undoFile();
            return true;
          },
        },
        { key: 'Alt-F5', run: goToNextChunk, shift: goToPreviousChunk },
      ]),
    ),
    EditorView.updateListener.of((update) => {
      let kept = false;
      let undone = false;
      for (const tr of update.transactions) {
        if (tr.isUserEvent('accept')) kept = true;
        if (tr.isUserEvent('revert')) undone = true;
      }
      if (kept) {
        handlers.onKeep(
          getOriginalDoc(update.state).toString(),
          getChunks(update.state)?.chunks.length ?? 0,
        );
      }
      if (undone) handlers.onUndo();
      if (kept || undone || update.docChanged || update.selectionSet) handlers.onChunksChanged();
    }),
  ];
}

/** Where the cursor sits among the changed blocks: 1-based, 0 when none. */
export function chunkPosition(view: EditorView): { index: number; total: number } {
  const chunks = getChunks(view.state)?.chunks ?? [];
  if (chunks.length === 0) return { index: 0, total: 0 };
  const head = view.state.selection.main.head;
  let index = chunks.findIndex((chunk) => head <= chunk.endB);
  if (index < 0) index = chunks.length - 1;
  return { index: index + 1, total: chunks.length };
}

export function hasChunks(view: EditorView): boolean {
  return (getChunks(view.state)?.chunks.length ?? 0) > 0;
}

export { goToNextChunk, goToPreviousChunk };
