/**
 * Document symbols from the syntax tree, for the breadcrumb bar (where the
 * cursor is) and its outline menu (jump anywhere). No language server needed:
 * the Lezer grammars name their declarations consistently enough
 * (FunctionDeclaration, ClassDefinition, MethodDeclaration, FunctionItem…),
 * and Markdown headings nest by level.
 */
import { syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';

export type SymbolKind =
  | 'function'
  | 'method'
  | 'class'
  | 'interface'
  | 'enum'
  | 'type'
  | 'module'
  | 'variable'
  | 'constant'
  | 'heading';

export interface DocSymbol {
  name: string;
  kind: SymbolKind;
  /** Where to jump: the name itself. */
  from: number;
  /** The whole declaration, to tell whether the cursor is inside it. */
  start: number;
  end: number;
  depth: number;
}

const DECLARATION =
  /^(Function|Method|Class|Interface|Enum|Struct|Trait|Impl|Module|Namespace|TypeAlias|Type|Object|Func)(Declaration|Definition|Item|Decl|Spec|Statement)$/;
const NAME = /^(VariableDefinition|PropertyDefinition|PropertyName|VariableName|TypeDefinition|TypeName|TypeIdentifier|Identifier|Name|BoundIdentifier|FieldIdentifier|PrivatePropertyDefinition)$/;
const FUNCTION_VALUE = /^(ArrowFunction|FunctionExpression)$/;
const MAX_SYMBOLS = 400;

function kindOf(type: string, parent: SyntaxNode | null): SymbolKind | null {
  if (/^Method/.test(type)) return 'method';
  if (/^(Class|Struct|Object)/.test(type)) return 'class';
  if (/^(Interface|Trait)/.test(type)) return 'interface';
  if (/^Enum/.test(type)) return 'enum';
  if (/^(TypeAlias|Type)/.test(type)) return 'type';
  if (/^(Module|Namespace|Impl)/.test(type)) return 'module';
  if (/^(Function|Func)/.test(type)) {
    // A function defined in a class body reads as a method.
    return parent && /ClassBody|Body$|Block$/.test(parent.type.name) && /Class/.test(parent.parent?.type.name ?? '')
      ? 'method'
      : 'function';
  }
  return null;
}

function nameChild(node: SyntaxNode): SyntaxNode | null {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (NAME.test(child.type.name)) return child;
  }
  return null;
}

function isTopLevel(node: SyntaxNode): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type.name === 'Script') return true;
  return parent.type.name === 'ExportDeclaration' && parent.parent?.type.name === 'Script';
}

function symbolAt(state: EditorState, node: SyntaxNode, depth: number): DocSymbol | null {
  const type = node.type.name;
  if (DECLARATION.test(type)) {
    const kind = kindOf(type, node.parent);
    const name = nameChild(node);
    if (!kind || !name) return null;
    return { name: state.sliceDoc(name.from, name.to), kind, from: name.from, start: node.from, end: node.to, depth };
  }
  // Top-level `const NAME = value`. Function values are listed by the
  // branch below instead, as functions.
  if (type === 'VariableDeclaration' && isTopLevel(node)) {
    let name: SyntaxNode | null = null;
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (FUNCTION_VALUE.test(child.type.name)) return null;
      if (!name && child.type.name === 'VariableDefinition') name = child;
    }
    if (!name) return null;
    const keyword = state.sliceDoc(node.from, node.from + 5);
    return {
      name: state.sliceDoc(name.from, name.to),
      kind: keyword === 'const' ? 'constant' : 'variable',
      from: name.from,
      start: node.from,
      end: node.to,
      depth,
    };
  }
  // `const handler = () => {}` and `{ handler() {} }`-free object members:
  // the function is anonymous, the binding names it.
  if (FUNCTION_VALUE.test(type)) {
    const parent = node.parent;
    if (!parent || !/^(VariableDeclaration|Property|PropertyDeclaration)$/.test(parent.type.name)) return null;
    let name: SyntaxNode | null = null;
    for (let child = parent.firstChild; child && child.from < node.from; child = child.nextSibling) {
      if (NAME.test(child.type.name)) name = child;
    }
    if (!name) return null;
    return {
      name: state.sliceDoc(name.from, name.to),
      kind: parent.type.name === 'VariableDeclaration' ? 'function' : 'method',
      from: name.from,
      start: parent.from,
      end: parent.to,
      depth,
    };
  }
  return null;
}

function markdownSymbols(state: EditorState): DocSymbol[] {
  const headings: { level: number; symbol: DocSymbol }[] = [];
  const tree = syntaxTree(state);
  for (let node = tree.topNode.firstChild; node && headings.length < MAX_SYMBOLS; node = node.nextSibling) {
    const match = /^(ATX|Setext)Heading(\d)$/.exec(node.type.name);
    if (!match) continue;
    const text = state
      .sliceDoc(node.from, node.to)
      .split('\n')[0]
      .replace(/^#+\s*/, '')
      .replace(/\s*#+\s*$/, '')
      .trim();
    headings.push({
      level: Number(match[2]),
      symbol: { name: text || '（空标题）', kind: 'heading', from: node.from, start: node.from, end: 0, depth: 0 },
    });
  }
  const stack: number[] = [];
  headings.forEach(({ level, symbol }, index) => {
    while (stack.length > 0 && stack[stack.length - 1] >= level) stack.pop();
    symbol.depth = stack.length;
    stack.push(level);
    // A section runs to the next heading at its level or above.
    const next = headings.slice(index + 1).find((entry) => entry.level <= level);
    symbol.end = next ? next.symbol.from - 1 : state.doc.length;
  });
  return headings.map((entry) => entry.symbol);
}

/** Every symbol in document order, nested by depth. */
export function documentSymbols(state: EditorState): DocSymbol[] {
  const tree = syntaxTree(state);
  if (tree.topNode.type.name === 'Document') {
    const headings = markdownSymbols(state);
    if (headings.length > 0) return headings;
  }
  const out: DocSymbol[] = [];
  const walk = (node: SyntaxNode, depth: number): void => {
    for (let child = node.firstChild; child && out.length < MAX_SYMBOLS; child = child.nextSibling) {
      const symbol = symbolAt(state, child, depth);
      if (symbol) out.push(symbol);
      walk(child, symbol ? depth + 1 : depth);
    }
  };
  walk(tree.topNode, 0);
  return out;
}

/** The symbols enclosing `pos`, outermost first. */
export function symbolPath(symbols: DocSymbol[], pos: number): DocSymbol[] {
  return symbols.filter((symbol) => symbol.start <= pos && pos <= symbol.end);
}
