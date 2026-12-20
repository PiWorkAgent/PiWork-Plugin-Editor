/**
 * The breadcrumb folder picker, as in VS Code / Cursor: clicking a folder in
 * the path opens its parent's tree with that folder expanded and selected;
 * folders expand in place (one level per request), a file opens.
 *
 * Shares the menu's look and its one-popup-at-a-time slot. ↑/↓ move, → opens
 * a folder or steps into it, ← closes it or steps out, Enter activates.
 */
import { claimPopup, releasePopup } from './menu';

export interface TreeEntry {
  name: string;
  path: string;
  kind: 'dir' | 'file';
}

export interface TreeListing {
  entries: TreeEntry[];
  truncated: boolean;
}

export interface TreePickerOptions {
  /** The folder whose entries form the top level. */
  root: string;
  /** Folders to show expanded from the start (the selected item's ancestors). */
  expanded: string[];
  /** The row to highlight and start the keyboard on. */
  selected: string;
  list(dir: string): Promise<TreeListing>;
  fileIcon(name: string): HTMLElement;
  open(file: string): void;
  x: number;
  y: number;
}

const FOLDER =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.75 3.5h4.1l1.5 1.5h6.9v7.75H1.75z" fill="none" stroke="currentColor" stroke-width="1.15" stroke-linejoin="round"/></svg>';
const FOLDER_OPEN =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.75 12.75V3.5h4.1l1.5 1.5h5.4v1.75M1.75 12.75l2-6h10.5l-2 6z" fill="none" stroke="currentColor" stroke-width="1.15" stroke-linejoin="round"/></svg>';

/** Paths compared regardless of separator or a trailing slash. */
export function samePath(a: string, b: string): boolean {
  const norm = (path: string): string => path.replace(/\\/g, '/').replace(/\/+$/, '');
  return norm(a) === norm(b);
}

export function showTreePicker(options: TreePickerOptions): void {
  const key = (path: string): string => path.replace(/\\/g, '/').replace(/\/+$/, '');
  const children = new Map<string, TreeListing | 'loading' | Error>();
  const expanded = new Set(options.expanded.map(key));
  let focused = options.selected;

  const menu = document.createElement('div');
  menu.className = 'menu tree';
  menu.setAttribute('role', 'tree');
  let closed = false;

  const close = (): void => {
    if (closed) return;
    closed = true;
    releasePopup(close);
    document.removeEventListener('pointerdown', onPointer, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('blur', close);
    window.removeEventListener('resize', close);
    menu.remove();
  };
  const onPointer = (event: Event): void => {
    if (event.target instanceof Node && menu.contains(event.target)) return;
    close();
  };

  const load = (dir: string): void => {
    if (children.has(key(dir))) return;
    children.set(key(dir), 'loading');
    options
      .list(dir)
      .then((listing) => children.set(key(dir), listing))
      .catch((error: unknown) => children.set(key(dir), error instanceof Error ? error : new Error(String(error))))
      .finally(() => {
        if (!closed) render();
      });
  };

  const toggle = (dir: string, open = !expanded.has(key(dir))): void => {
    if (open) {
      expanded.add(key(dir));
      load(dir);
    } else {
      expanded.delete(key(dir));
    }
    focused = dir;
    render();
  };

  const activate = (entry: TreeEntry): void => {
    if (entry.kind === 'dir') {
      toggle(entry.path);
      return;
    }
    close();
    options.open(entry.path);
  };

  const note = (text: string, depth: number): HTMLElement => {
    const row = document.createElement('div');
    row.className = 'menu-item tree-note';
    row.style.paddingLeft = `${10 + depth * 14}px`;
    row.textContent = text;
    return row;
  };

  // Flat rows in display order, each knowing its entry, depth and parent.
  let rows: { entry: TreeEntry; depth: number; parent: string | null; el: HTMLButtonElement }[] = [];

  const render = (): void => {
    const scroll = menu.scrollTop;
    menu.replaceChildren();
    rows = [];
    const walk = (dir: string, depth: number, parent: string | null): void => {
      const listing = children.get(key(dir));
      if (listing === undefined || listing === 'loading') {
        menu.append(note('加载中…', depth));
        return;
      }
      if (listing instanceof Error) {
        menu.append(note('无法读取这个文件夹', depth));
        return;
      }
      if (listing.entries.length === 0) {
        menu.append(note('空文件夹', depth));
        return;
      }
      for (const entry of listing.entries) {
        const open = entry.kind === 'dir' && expanded.has(key(entry.path));
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'menu-item tree-row';
        row.setAttribute('role', 'treeitem');
        if (entry.kind === 'dir') row.setAttribute('aria-expanded', String(open));
        row.style.paddingLeft = `${8 + depth * 14}px`;
        const icon = entry.kind === 'dir' ? document.createElement('span') : options.fileIcon(entry.name);
        if (entry.kind === 'dir') {
          icon.className = 'tree-folder';
          icon.innerHTML = open ? FOLDER_OPEN : FOLDER;
        }
        icon.classList.add('tree-icon');
        const label = document.createElement('span');
        label.className = 'menu-label';
        label.textContent = entry.name;
        row.append(icon, label);
        if (samePath(entry.path, options.selected)) row.classList.add('current');
        row.addEventListener('mousedown', (event) => event.preventDefault());
        row.addEventListener('click', () => activate(entry));
        row.addEventListener('pointermove', () => {
          if (document.activeElement !== row) row.focus({ preventScroll: true });
          focused = entry.path;
        });
        menu.append(row);
        rows.push({ entry, depth, parent, el: row });
        if (open) walk(entry.path, depth + 1, entry.path);
      }
      if (listing.truncated) menu.append(note('文件太多，只显示了一部分', depth));
    };
    walk(options.root, 0, null);
    menu.scrollTop = scroll;
    const target = rows.find((row) => samePath(row.entry.path, focused));
    target?.el.focus({ preventScroll: true });
  };

  const onKey = (event: KeyboardEvent): void => {
    const at = rows.findIndex((row) => row.el === document.activeElement);
    const row = at >= 0 ? rows[at] : undefined;
    const handled = ((): boolean => {
      switch (event.key) {
        case 'Escape':
          close();
          return true;
        case 'ArrowDown':
        case 'ArrowUp': {
          if (rows.length === 0) return true;
          const step = event.key === 'ArrowDown' ? 1 : -1;
          const next = rows[(at + step + rows.length) % rows.length];
          focused = next.entry.path;
          next.el.focus();
          next.el.scrollIntoView({ block: 'nearest' });
          return true;
        }
        case 'ArrowRight':
          if (row?.entry.kind !== 'dir') return true;
          if (!expanded.has(key(row.entry.path))) toggle(row.entry.path, true);
          else {
            const child = rows[at + 1];
            if (child && child.parent && samePath(child.parent, row.entry.path)) {
              focused = child.entry.path;
              child.el.focus();
            }
          }
          return true;
        case 'ArrowLeft':
          if (!row) return true;
          if (row.entry.kind === 'dir' && expanded.has(key(row.entry.path))) toggle(row.entry.path, false);
          else if (row.parent) {
            const parent = rows.find((candidate) => samePath(candidate.entry.path, row.parent ?? ''));
            if (parent) {
              focused = parent.entry.path;
              parent.el.focus();
            }
          }
          return true;
        case 'Enter':
        case ' ':
          if (row) activate(row.entry);
          return true;
        default:
          return false;
      }
    })();
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  claimPopup(close);
  load(options.root);
  for (const dir of options.expanded) load(dir);
  render();

  menu.style.left = '0px';
  menu.style.top = '0px';
  document.body.append(menu);
  menu.style.left = `${Math.max(4, Math.min(options.x, window.innerWidth - 300))}px`;
  menu.style.top = `${Math.max(4, options.y)}px`;
  menu.style.maxHeight = `${Math.max(160, window.innerHeight - options.y - 8)}px`;
  document.addEventListener('pointerdown', onPointer, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('blur', close);
  window.addEventListener('resize', close);

  // Listings arrive asynchronously; centre the selected row once it exists.
  const reveal = (tries: number): void => {
    if (closed) return;
    const target = rows.find((row) => samePath(row.entry.path, options.selected));
    if (target) {
      target.el.focus({ preventScroll: true });
      target.el.scrollIntoView({ block: 'center' });
    } else if (tries > 0) {
      setTimeout(() => reveal(tries - 1), 40);
    }
  };
  reveal(25);
}
