/**
 * Menus drawn inside this plugin page: the editor's right-click menu and the
 * header's「…」menu.
 *
 * The page is its own native view, so an absolutely positioned menu cannot be
 * covered by anything and needs no host freeze. It closes on any press outside
 * it, Escape, window blur or resize; ↑/↓ and Enter work as in VS Code.
 */

export type MenuEntry =
  | {
      label: string;
      hint?: string;
      checked?: boolean;
      disabled?: boolean;
      /** Outline entries: a small coloured glyph and a nesting level. */
      icon?: { text: string; className: string };
      indent?: number;
      /** Where the keyboard starts (the outline's current symbol). */
      current?: boolean;
      run: () => void;
    }
  | 'separator';

let closeOpen: (() => void) | null = null;

export function closeMenu(): void {
  closeOpen?.();
}

/** Other popups (the breadcrumb folder picker) take the same one-at-a-time slot. */
export function claimPopup(close: () => void): void {
  closeMenu();
  closeOpen = close;
}

export function releasePopup(close: () => void): void {
  if (closeOpen === close) closeOpen = null;
}

export function showMenu(entries: MenuEntry[], x: number, y: number, align: 'left' | 'right' = 'left'): void {
  closeMenu();
  // No leading, trailing or doubled separators once optional groups drop out.
  const items = entries.filter(
    (entry, index, all) =>
      entry !== 'separator' ||
      (index > 0 && index < all.length - 1 && all[index - 1] !== 'separator'),
  );
  if (items.length === 0) return;

  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.setAttribute('role', 'menu');
  const buttons: HTMLButtonElement[] = [];
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    closeOpen = null;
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
  const move = (step: number): void => {
    const enabled = buttons.filter((button) => !button.disabled);
    if (enabled.length === 0) return;
    const at = enabled.indexOf(document.activeElement as HTMLButtonElement);
    enabled[(at + step + enabled.length) % enabled.length].focus();
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      move(event.key === 'ArrowDown' ? 1 : -1);
    }
  };

  for (const entry of items) {
    if (entry === 'separator') {
      const line = document.createElement('div');
      line.className = 'menu-sep';
      line.setAttribute('role', 'separator');
      menu.append(line);
      continue;
    }
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'menu-item';
    row.setAttribute('role', entry.checked === undefined ? 'menuitem' : 'menuitemcheckbox');
    if (entry.checked !== undefined) row.setAttribute('aria-checked', String(entry.checked));
    row.disabled = entry.disabled === true;
    const check = document.createElement('span');
    check.className = 'menu-check';
    check.textContent = entry.checked ? '✓' : '';
    const label = document.createElement('span');
    label.className = 'menu-label';
    label.textContent = entry.label;
    row.append(check);
    if (entry.indent) row.style.paddingLeft = `${8 + entry.indent * 14}px`;
    if (entry.icon) {
      const icon = document.createElement('span');
      icon.className = `menu-icon ${entry.icon.className}`;
      icon.textContent = entry.icon.text;
      row.append(icon);
    }
    if (entry.current) row.classList.add('current');
    row.append(label);
    if (entry.hint) {
      const hint = document.createElement('span');
      hint.className = 'menu-hint';
      hint.textContent = entry.hint;
      row.append(hint);
    }
    // Keep the editor's selection and focus: the action needs the position
    // the click resolved into, not wherever focus would land.
    row.addEventListener('mousedown', (event) => event.preventDefault());
    row.addEventListener('click', () => {
      close();
      entry.run();
    });
    row.addEventListener('pointermove', () => {
      if (!row.disabled && document.activeElement !== row) row.focus({ preventScroll: true });
    });
    buttons.push(row);
    menu.append(row);
  }

  menu.style.left = '0px';
  menu.style.top = '0px';
  document.body.append(menu);
  const rect = menu.getBoundingClientRect();
  const left = align === 'right' ? x - rect.width : x;
  menu.style.left = `${Math.max(4, Math.min(left, window.innerWidth - rect.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - rect.height - 4))}px`;
  document.addEventListener('pointerdown', onPointer, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('blur', close);
  window.addEventListener('resize', close);
  closeOpen = close;
  const current = buttons.find((button) => button.classList.contains('current'));
  if (current) {
    current.focus({ preventScroll: true });
    current.scrollIntoView({ block: 'center' });
  }
}
