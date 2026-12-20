/**
 * VS Code's find widget for CodeMirror's search: floats at the top right
 * (style.css), shows "3/12", toggles case / whole word / regexp, and expands
 * into replace. CodeMirror's search state and commands do the work, so match
 * highlighting, ⌘G and F3 behave as before.
 */
import {
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  openSearchPanel,
  replaceAll,
  replaceNext,
  SearchQuery,
  setSearchQuery,
} from '@codemirror/search';
import type { EditorView, Panel, ViewUpdate } from '@codemirror/view';
import { setTip } from './tooltip';

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const ALT = IS_MAC ? '⌥' : 'Alt+';
/** Counting stops here; VS Code shows "1000+" past its own cap too. */
const MAX_COUNT = 9999;

const ICONS = {
  chevron:
    '<svg viewBox="0 0 16 16"><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  up: '<svg viewBox="0 0 16 16"><path d="M8 13V3M3.5 7.5L8 3l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  down: '<svg viewBox="0 0 16 16"><path d="M8 3v10M3.5 8.5L8 13l4.5-4.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  close:
    '<svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
  replace:
    '<svg viewBox="0 0 16 16"><path d="M3 4.5h6.5a2.5 2.5 0 010 5H5M6.5 7.5L4.5 9.5l2 2" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  replaceAll:
    '<svg viewBox="0 0 16 16"><path d="M2.5 3.5h6a2.5 2.5 0 010 5H5M6 6.5L4 8.5l2 2M10.5 11.5h3M10.5 13.5h3" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

const panels = new WeakMap<EditorView, { showReplace(): void }>();

/** ⌥⌘F: the find widget with replace expanded. */
export function openReplacePanel(view: EditorView): boolean {
  openSearchPanel(view);
  panels.get(view)?.showReplace();
  return true;
}

function iconButton(icon: string, label: string, tip: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'find-btn';
  button.innerHTML = icon;
  button.setAttribute('aria-label', label);
  setTip(button, tip);
  // Keep focus in the input the user is typing in.
  button.addEventListener('mousedown', (event) => event.preventDefault());
  return button;
}

function toggle(text: string, label: string, tip: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'find-toggle';
  button.textContent = text;
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-pressed', 'false');
  setTip(button, tip);
  button.addEventListener('mousedown', (event) => event.preventDefault());
  return button;
}

export function createFindPanel(view: EditorView): Panel {
  const dom = document.createElement('div');
  dom.className = 'find';
  dom.setAttribute('role', 'search');

  const expand = iconButton(ICONS.chevron, '切换替换', `切换替换（${IS_MAC ? '⌥⌘F' : 'Ctrl+H'}）`);
  expand.classList.add('find-expand');

  const findInput = document.createElement('input');
  findInput.className = 'find-input';
  findInput.placeholder = '查找';
  findInput.setAttribute('aria-label', '查找');
  // `openSearchPanel` focuses and selects the field marked main-field.
  findInput.setAttribute('main-field', 'true');
  findInput.spellcheck = false;

  const caseBtn = toggle('Aa', '区分大小写', `区分大小写（${ALT}C）`);
  const wordBtn = toggle('ab', '全字匹配', `全字匹配（${ALT}W）`);
  wordBtn.classList.add('word');
  const regexpBtn = toggle('.*', '正则表达式', `使用正则表达式（${ALT}R）`);
  const findField = document.createElement('div');
  findField.className = 'find-field';
  findField.append(findInput, caseBtn, wordBtn, regexpBtn);

  const count = document.createElement('span');
  count.className = 'find-count';
  const prev = iconButton(ICONS.up, '上一个', '上一个匹配（⇧Enter）');
  const next = iconButton(ICONS.down, '下一个', '下一个匹配（Enter）');
  const close = iconButton(ICONS.close, '关闭', '关闭（Esc）');

  const findRow = document.createElement('div');
  findRow.className = 'find-row';
  findRow.append(findField, count, prev, next, close);

  const replaceInput = document.createElement('input');
  replaceInput.className = 'find-input';
  replaceInput.placeholder = '替换';
  replaceInput.setAttribute('aria-label', '替换');
  replaceInput.spellcheck = false;
  const replaceField = document.createElement('div');
  replaceField.className = 'find-field';
  replaceField.append(replaceInput);
  const replaceOne = iconButton(ICONS.replace, '替换', '替换（Enter）');
  const replaceEvery = iconButton(ICONS.replaceAll, '全部替换', `全部替换（${IS_MAC ? '⌘' : 'Ctrl+'}Enter）`);
  const replaceRow = document.createElement('div');
  replaceRow.className = 'find-row find-replace';
  replaceRow.append(replaceField, replaceOne, replaceEvery);

  const rows = document.createElement('div');
  rows.className = 'find-rows';
  rows.append(findRow, replaceRow);
  dom.append(expand, rows);

  let caseSensitive = false;
  let wholeWord = false;
  let regexp = false;
  let replacing = false;

  const setReplacing = (on: boolean): void => {
    replacing = on;
    dom.classList.toggle('replacing', on);
    expand.setAttribute('aria-expanded', String(on));
  };
  setReplacing(false);

  const query = (): SearchQuery =>
    new SearchQuery({
      search: findInput.value,
      replace: replaceInput.value,
      caseSensitive,
      wholeWord,
      regexp,
    });

  const updateCount = (): void => {
    const current = getSearchQuery(view.state);
    if (!current.search) {
      count.textContent = '无结果';
      count.classList.remove('none');
      findField.classList.remove('invalid');
      return;
    }
    if (!current.valid) {
      count.textContent = '无效的正则';
      count.classList.add('none');
      findField.classList.add('invalid');
      return;
    }
    findField.classList.remove('invalid');
    const selection = view.state.selection.main;
    const cursor = current.getCursor(view.state);
    let total = 0;
    let index = 0;
    for (let step = cursor.next(); !step.done; step = cursor.next()) {
      total += 1;
      if (step.value.from === selection.from && step.value.to === selection.to) index = total;
      if (total > MAX_COUNT) break;
    }
    count.classList.toggle('none', total === 0);
    const shown = total > MAX_COUNT ? `${MAX_COUNT}+` : `${total}`;
    count.textContent = total === 0 ? '无结果' : index ? `${index}/${shown}` : `${shown} 项`;
  };

  const commit = (): void => {
    const next = query();
    if (!next.eq(getSearchQuery(view.state))) view.dispatch({ effects: setSearchQuery.of(next) });
    updateCount();
  };

  const syncToggles = (): void => {
    caseBtn.setAttribute('aria-pressed', String(caseSensitive));
    wordBtn.setAttribute('aria-pressed', String(wholeWord));
    regexpBtn.setAttribute('aria-pressed', String(regexp));
  };
  const flip = (which: 'case' | 'word' | 'regexp'): void => {
    if (which === 'case') caseSensitive = !caseSensitive;
    else if (which === 'word') wholeWord = !wholeWord;
    else regexp = !regexp;
    syncToggles();
    commit();
  };

  const onKey = (event: KeyboardEvent, input: 'find' | 'replace'): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeSearchPanel(view);
      view.focus();
      return;
    }
    if (event.altKey && !event.metaKey && !event.ctrlKey) {
      const key = event.code;
      if (key === 'KeyC' || key === 'KeyW' || key === 'KeyR') {
        event.preventDefault();
        flip(key === 'KeyC' ? 'case' : key === 'KeyW' ? 'word' : 'regexp');
        return;
      }
    }
    if (event.key !== 'Enter') return;
    event.preventDefault();
    commit();
    if (input === 'replace') {
      if (event.metaKey || event.ctrlKey) replaceAll(view);
      else replaceNext(view);
    } else if (event.shiftKey) {
      findPrevious(view);
    } else {
      findNext(view);
    }
    updateCount();
  };

  findInput.addEventListener('input', commit);
  replaceInput.addEventListener('input', commit);
  findInput.addEventListener('keydown', (event) => onKey(event, 'find'));
  replaceInput.addEventListener('keydown', (event) => onKey(event, 'replace'));
  caseBtn.addEventListener('click', () => flip('case'));
  wordBtn.addEventListener('click', () => flip('word'));
  regexpBtn.addEventListener('click', () => flip('regexp'));
  prev.addEventListener('click', () => {
    commit();
    findPrevious(view);
    updateCount();
  });
  next.addEventListener('click', () => {
    commit();
    findNext(view);
    updateCount();
  });
  close.addEventListener('click', () => {
    closeSearchPanel(view);
    view.focus();
  });
  expand.addEventListener('click', () => {
    setReplacing(!replacing);
    (replacing ? replaceInput : findInput).focus();
  });
  replaceOne.addEventListener('click', () => {
    commit();
    replaceNext(view);
    updateCount();
  });
  replaceEvery.addEventListener('click', () => {
    commit();
    replaceAll(view);
    updateCount();
  });

  const fromState = (): void => {
    const current = getSearchQuery(view.state);
    findInput.value = current.search;
    replaceInput.value = current.replace;
    caseSensitive = current.caseSensitive;
    wholeWord = current.wholeWord;
    regexp = current.regexp;
    syncToggles();
  };

  panels.set(view, {
    showReplace() {
      setReplacing(true);
      replaceInput.focus();
    },
  });

  return {
    dom,
    top: true,
    mount() {
      fromState();
      updateCount();
      findInput.select();
    },
    update(update: ViewUpdate) {
      const external = update.transactions.some((tr) =>
        tr.effects.some((effect) => effect.is(setSearchQuery) && !effect.value.eq(query())),
      );
      if (external) fromState();
      if (external || update.docChanged || update.selectionSet) updateCount();
    },
    destroy() {
      panels.delete(view);
    },
  };
}
