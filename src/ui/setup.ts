/**
 * The editor's base: what `basicSetup` gives, with VS Code's look — Light+ /
 * Dark+ colours following the app theme, fold chevrons that show on gutter
 * hover, indent guides, and a find widget floating at the top right.
 */
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
import { lintKeymap } from '@codemirror/lint';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { EditorState, type Extension } from '@codemirror/state';
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view';
import { tags as t } from '@lezer/highlight';
import { indentationMarkers } from '@replit/codemirror-indentation-markers';
import { createFindPanel } from './find';

const CHEVRON_OPEN =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const CHEVRON_CLOSED =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function foldMarker(open: boolean): HTMLElement {
  const marker = document.createElement('span');
  marker.className = open ? 'cm-fold-open' : 'cm-fold-closed';
  marker.innerHTML = open ? CHEVRON_OPEN : CHEVRON_CLOSED;
  return marker;
}

/** Token colours are CSS variables (style.css), so one style serves both themes. */
export const vscodeHighlight = HighlightStyle.define([
  { tag: [t.keyword, t.definitionKeyword, t.modifier, t.operatorKeyword, t.self], color: 'var(--tk-keyword)' },
  { tag: [t.controlKeyword, t.moduleKeyword], color: 'var(--tk-control)' },
  { tag: [t.bool, t.null, t.atom], color: 'var(--tk-keyword)' },
  { tag: [t.string, t.special(t.string), t.character], color: 'var(--tk-string)' },
  { tag: [t.regexp], color: 'var(--tk-regexp)' },
  { tag: [t.escape], color: 'var(--tk-escape)' },
  { tag: [t.number, t.integer, t.float], color: 'var(--tk-number)' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: 'var(--tk-comment)' },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName), t.function(t.definition(t.variableName)), t.macroName],
    color: 'var(--tk-function)',
  },
  { tag: [t.typeName, t.className, t.namespace, t.standard(t.typeName)], color: 'var(--tk-type)' },
  { tag: [t.variableName, t.definition(t.variableName), t.propertyName, t.definition(t.propertyName)], color: 'var(--tk-variable)' },
  { tag: [t.constant(t.variableName), t.constant(t.propertyName), t.special(t.variableName)], color: 'var(--tk-constant)' },
  { tag: [t.tagName], color: 'var(--tk-tag)' },
  { tag: [t.attributeName], color: 'var(--tk-attribute)' },
  { tag: [t.attributeValue], color: 'var(--tk-attr-value)' },
  { tag: [t.meta, t.annotation, t.processingInstruction], color: 'var(--tk-meta)' },
  { tag: [t.heading], color: 'var(--tk-heading)', fontWeight: '600' },
  { tag: [t.link, t.url], color: 'var(--tk-link)', textDecoration: 'underline' },
  { tag: [t.emphasis], fontStyle: 'italic' },
  { tag: [t.strong], fontWeight: '600' },
  { tag: [t.strikethrough], textDecoration: 'line-through' },
  { tag: [t.inserted], color: 'var(--tk-inserted)' },
  { tag: [t.deleted], color: 'var(--tk-deleted)' },
  { tag: [t.invalid], color: 'var(--tk-invalid)' },
  { tag: [t.operator, t.punctuation, t.separator, t.bracket], color: 'var(--tk-operator)' },
]);

const baseTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--ed-bg)',
    color: 'var(--ed-fg)',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--ed-font-size)',
    lineHeight: 'var(--ed-line-height)',
  },
  '.cm-content': { padding: '6px 0 40vh', caretColor: 'var(--ed-cursor)' },
  '.cm-line': { padding: '0 16px 0 4px' },
  '.cm-cursor, .cm-dropCursor': { borderLeft: '2px solid var(--ed-cursor)' },
  '.cm-gutters': {
    backgroundColor: 'var(--ed-bg)',
    color: 'var(--ed-line-number)',
    border: 'none',
  },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 4px 0 10px', minWidth: '34px' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--ed-line-number-active)' },
  '.cm-activeLine': { backgroundColor: 'var(--ed-line-highlight)' },
  '.cm-selectionBackground': { background: 'var(--ed-selection-inactive) !important' },
  '&.cm-focused .cm-selectionBackground': { background: 'var(--ed-selection) !important' },
  '.cm-selectionMatch': { backgroundColor: 'var(--ed-selection-match)' },
  '.cm-searchMatch': { backgroundColor: 'var(--ed-find-match)', borderRadius: '2px' },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'var(--ed-find-current)',
    outline: '1px solid var(--ed-find-current-border)',
  },
  '&.cm-focused .cm-matchingBracket, .cm-matchingBracket': {
    backgroundColor: 'var(--ed-bracket-bg)',
    outline: '1px solid var(--ed-bracket-border)',
    borderRadius: '1px',
  },
  '.cm-nonmatchingBracket': { color: 'var(--tk-invalid)' },
  '.cm-foldGutter .cm-gutterElement': {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '18px',
    color: 'var(--ed-line-number)',
    cursor: 'pointer',
  },
  '.cm-foldGutter svg': { width: '14px', height: '14px' },
  '.cm-foldGutter .cm-fold-open': { opacity: '0', transition: 'opacity .15s' },
  '.cm-gutters:hover .cm-foldGutter .cm-fold-open': { opacity: '1' },
  '.cm-foldGutter .cm-gutterElement:hover': { color: 'var(--ed-fg)' },
  '.cm-foldPlaceholder': {
    margin: '0 4px',
    padding: '0 6px',
    border: 'none',
    borderRadius: '3px',
    background: 'var(--ed-fold-bg)',
    color: 'var(--ed-line-number)',
  },
  '.cm-tooltip': {
    border: '1px solid var(--ed-widget-border)',
    borderRadius: '6px',
    backgroundColor: 'var(--ed-widget-bg)',
    color: 'var(--ed-fg)',
    boxShadow: 'var(--ed-widget-shadow)',
  },
  '.cm-tooltip-autocomplete': { padding: '3px' },
  '.cm-tooltip-autocomplete > ul': { fontFamily: 'var(--font-mono)', fontSize: '12px', maxHeight: '16em' },
  '.cm-tooltip-autocomplete > ul > li': { padding: '2px 8px', borderRadius: '4px', lineHeight: '20px' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
    backgroundColor: 'var(--ed-list-active)',
    color: 'var(--ed-list-active-fg)',
  },
  '.cm-completionDetail': { marginLeft: '12px', fontStyle: 'normal', opacity: '0.6' },
  '.cm-completionMatchedText': { textDecoration: 'none', fontWeight: '600', color: 'var(--ed-match-fg)' },
  '.cm-tooltip.cm-completionInfo': { padding: '6px 10px', maxWidth: '28rem' },
  '.cm-panels': { backgroundColor: 'transparent', color: 'var(--ed-fg)' },
  '.cm-panels.cm-panels-top': { border: 'none' },
  '.cm-panels.cm-panels-bottom': {
    borderTop: '1px solid var(--ed-widget-border)',
    backgroundColor: 'var(--ed-widget-bg)',
  },
  '.cm-diagnostic': { padding: '4px 10px', borderLeftWidth: '3px' },
  '.cm-diagnostic-error': { borderLeftColor: 'var(--ed-error)' },
  '.cm-diagnostic-warning': { borderLeftColor: 'var(--ed-warning)' },
  '.cm-diagnostic-info': { borderLeftColor: 'var(--ed-info)' },
  '.cm-panel.cm-panel-lint ul [aria-selected]': { backgroundColor: 'var(--ed-list-active)', color: 'inherit' },
  '.cm-specialChar': { color: 'var(--tk-invalid)' },
});

export function editorSetup(): Extension {
  return [
    lineNumbers(),
    foldGutter({ markerDOM: foldMarker }),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    syntaxHighlighting(vscodeHighlight),
    bracketMatching(),
    closeBrackets(),
    autocompletion(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    search({ top: true, createPanel: createFindPanel }),
    indentationMarkers({
      thickness: 1,
      colors: {
        light: 'var(--ed-indent-guide)',
        dark: 'var(--ed-indent-guide)',
        activeLight: 'var(--ed-indent-guide-active)',
        activeDark: 'var(--ed-indent-guide-active)',
      },
    }),
    baseTheme,
    keymap.of([
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...searchKeymap,
      ...historyKeymap,
      ...foldKeymap,
      ...completionKeymap,
      ...lintKeymap,
    ]),
  ];
}
