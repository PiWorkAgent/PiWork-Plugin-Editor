import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { plugin, type PanelMeta, type PluginContext } from '@pi/plugin-sdk';
import {
  LspClient,
  applyWorkspaceEditText,
  pickDefinition,
  serverForLanguage,
  workspaceEditFiles,
} from './lsp';

/**
 * Editor plugin backend.
 *
 * It owns per-tab state (which file, dirty, a pending close decision) and is
 * the only side allowed to call the host's `workspace.file.*` capabilities.
 * The page is a dumb editor view: it asks for a file, saves bytes back, and
 * reports dirtiness.
 */

const PANEL = 'editor';
const MAX_BYTES = 8 * 1024 * 1024;
/** Code quoted into an ⌘L question; past this the agent reads the file. */
const MAX_ASK_CODE = 30_000;

interface TabState {
  file?: string;
  line?: number;
  workspaceId?: string;
  dirty: boolean;
  /** Set while the host is waiting for a beforeClose decision. */
  resolveClose?: (allow: boolean) => void;
}

const tabs = new Map<string, TabState>();

/**
 * The conversation whose agent changes the editor reviews inline (Cursor's
 * keep/undo model). Every panel mount reports it, and `session.changed`
 * follows the user switching conversations.
 */
let sessionId: string | undefined;

interface PendingFile {
  path: string;
  baseline: string | null;
  current: string | null;
  omitted?: string;
}

/** Tell every editor tab to re-read its review state. */
function broadcastReviewRefresh(ctx: PluginContext): void {
  for (const tabId of tabs.keys()) ctx.send(PANEL, 'review.refresh', {}, tabId);
}

/** One LSP client per (workspace, language), shared by that language's tabs. */
const lspClients = new Map<string, LspClient>();

function lspClientFor(
  ctx: PluginContext,
  workspaceId: string,
  languageId: string,
): LspClient {
  const key = `${workspaceId}::${languageId}`;
  let client = lspClients.get(key);
  if (!client) {
    client = new LspClient(ctx, workspaceId, languageId, (path, diagnostics) => {
      for (const [tabId, state] of tabs) {
        if (state.file === path) {
          ctx.send(PANEL, 'lsp.diagnostics', { file: path, diagnostics }, tabId);
        }
      }
    });
    lspClients.set(key, client);
  }
  return client;
}

function readString(params: Record<string, unknown>, key: string): string {
  return String(params[key] ?? '');
}

function lspPosition(params: Record<string, unknown>): { line: number; character: number } {
  const position = params.position as { line?: unknown; character?: unknown } | undefined;
  return {
    line: typeof position?.line === 'number' ? position.line : 0,
    character: typeof position?.character === 'number' ? position.character : 0,
  };
}

function tabState(meta?: PanelMeta): [string, TabState] {
  const tabId = meta?.tabId ?? PANEL;
  let state = tabs.get(tabId);
  if (!state) {
    state = { dirty: false };
    tabs.set(tabId, state);
  }
  return [tabId, state];
}

function paramsFile(params: unknown): { file?: string; line?: number } {
  if (!params || typeof params !== 'object') return {};
  const value = params as { file?: unknown; line?: unknown };
  return {
    file: typeof value.file === 'string' && value.file ? value.file : undefined,
    line: typeof value.line === 'number' && value.line > 0 ? Math.floor(value.line) : undefined,
  };
}

function fileAndWorkspace(
  params: Record<string, unknown>,
  state: TabState,
): { file: string; workspaceId: string } {
  const file = String(params.file ?? state.file ?? '');
  const workspaceId = String(params.workspaceId ?? state.workspaceId ?? '');
  if (!file || !workspaceId) throw new Error('editor: missing file or workspace');
  state.file = file;
  state.workspaceId = workspaceId;
  return { file, workspaceId };
}

plugin({
  async onPanelMounted(panelId, params, ctx, meta) {
    if (meta?.sessionId && meta.sessionId !== sessionId) {
      sessionId = meta.sessionId;
      broadcastReviewRefresh(ctx);
    }
    const [tabId, state] = tabState(meta);
    const open = paramsFile(params);
    const hadFile = Boolean(state.file);
    if (open.file) state.file = open.file;
    if (open.line) state.line = open.line;
    // The shell re-reports the mount whenever the active workspace changes.
    // A tab is bound to the workspace its file came from: adopting the new
    // id would re-resolve the same absolute path against another project's
    // root (and fail its containment check). Only a tab that has not picked
    // up its file yet may take the reported workspace.
    if (meta?.workspaceId && (!state.workspaceId || (!hadFile && Boolean(open.file)))) {
      state.workspaceId = meta.workspaceId;
    }
    // The host tab strip shows the panel title by default; name each editor
    // tab after its file.
    if (state.file) {
      void ctx
        .call('panel.updateTab', { panelId: PANEL, tabId, title: basename(state.file) })
        .catch(() => {});
    }
  },

  async onPanelActivated(panelId, params, ctx, meta) {
    const [tabId, state] = tabState(meta);
    const open = paramsFile(params);
    if (open.line) state.line = open.line;
    if (state.file && state.line) {
      ctx.send(panelId, 'editor.line', { line: state.line }, tabId);
    }
  },

  async onRequest(_panelId, method, params, ctx, meta) {
    const [tabId, state] = tabState(meta);
    switch (method) {
      case 'editor.state':
        return {
          file: state.file ?? null,
          line: state.line ?? 1,
          workspaceId: state.workspaceId ?? meta?.workspaceId ?? null,
          dirty: state.dirty,
        };

      case 'editor.read': {
        const { file, workspaceId } = fileAndWorkspace(params, state);
        return ctx.call('workspace.file.read', {
          workspaceId,
          path: file,
          maxBytes: MAX_BYTES,
        });
      }

      case 'editor.write': {
        const { file, workspaceId } = fileAndWorkspace(params, state);
        return ctx.call('workspace.file.write', {
          workspaceId,
          path: file,
          content: String(params.content ?? ''),
          expectedMtime:
            typeof params.expectedMtime === 'number' ? params.expectedMtime : undefined,
          source: 'editor',
        });
      }

      case 'editor.setDirty': {
        state.dirty = params.dirty === true;
        // A dirty tab must survive LRU; a clean one can hibernate.
        await ctx
          .call('panel.setTabState', {
            panelId: PANEL,
            tabId,
            keepAlive: state.dirty ? 'always' : 'lru',
          })
          .catch(() => undefined);
        return { ok: true };
      }

      case 'editor.closeDecision': {
        const allow = params.allow === true;
        state.resolveClose?.(allow);
        state.resolveClose = undefined;
        return { ok: true };
      }

      // ── Inline review (protocol 15) ──
      // The page shows this file's pending agent change as an inline diff and
      // a review bar that walks every pending file of the conversation.
      case 'review.state': {
        const target = readString(params, 'file') || state.file || '';
        if (!sessionId || !target) return { sessionId: sessionId ?? null, file: null, files: [] };
        const result = (await ctx.call('changes.pending', { sessionId })) as
          | { files?: PendingFile[] }
          | undefined;
        const files = Array.isArray(result?.files) ? result.files : [];
        const entry = files.find((f) => f.path === target) ?? null;
        return {
          sessionId,
          file: entry,
          files: files.map((f) => f.path),
        };
      }

      case 'review.keep': {
        if (!sessionId) throw new Error('review.keep: no conversation');
        const target = readString(params, 'file') || state.file || '';
        const content = params.content === null ? null : String(params.content ?? '');
        return ctx.call('changes.setBaseline', { sessionId, path: target, content });
      }

      case 'review.keepFile': {
        if (!sessionId) throw new Error('review.keepFile: no conversation');
        const target = readString(params, 'file') || state.file || '';
        return ctx.call('changes.keepFile', { sessionId, path: target });
      }

      case 'review.undoFile': {
        if (!sessionId) throw new Error('review.undoFile: no conversation');
        const target = readString(params, 'file') || state.file || '';
        return ctx.call('changes.undoFile', { sessionId, path: target });
      }

      case 'review.open': {
        // Walk to another pending file: same tab identity rule as go-to-definition.
        const target = readString(params, 'file');
        if (!target) throw new Error('review.open: missing file');
        await ctx.call('panel.open', {
          panelId: PANEL,
          focus: true,
          params: { file: target },
          identity: `file:${target}`,
        });
        return { ok: true };
      }

      case 'editor.closeSelf':
        // An undo deleted the file the agent had created: the tab has nothing left to show.
        await ctx.call('panel.close', { panelId: PANEL, tabId });
        return { ok: true };

      case 'editor.ask': {
        // ⌘L: the question goes to the conversation as a request card; the
        // agent answers in the chat, where it can read and edit the file.
        const file = state.file;
        if (!file) throw new Error('editor.ask: no file');
        const question = readString(params, 'question').trim().slice(0, 4000);
        if (!question) throw new Error('editor.ask: empty question');
        const code = typeof params.code === 'string' ? params.code : '';
        const startLine = typeof params.startLine === 'number' ? params.startLine : 0;
        const endLine = typeof params.endLine === 'number' ? params.endLine : startLine;
        const cursorLine = typeof params.line === 'number' ? params.line : 1;
        const language = readString(params, 'language');
        const label = readString(params, 'label') || basename(file);
        const excerpt = code.length > MAX_ASK_CODE ? `${code.slice(0, MAX_ASK_CODE)}\n…（已截断）` : code;
        const fence = '`'.repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map((run) => run[0].length + 1)));
        const agentText = code
          ? [
              `用户在代码编辑器里选中了 ${file} 第 ${startLine}–${endLine} 行，就这段代码提问。`,
              `问题：${question}`,
              `${fence}${language}\n${excerpt}\n${fence}`,
              '需要更多上下文时读取这个文件；要修改代码就直接改这个文件。',
            ].join('\n\n')
          : [
              `用户在代码编辑器里打开了 ${file}（光标在第 ${cursorLine} 行），就这个文件提问。`,
              `问题：${question}`,
              '先读取这个文件再回答；要修改代码就直接改这个文件。',
            ].join('\n\n');
        return ctx.call('chat.send', {
          title: '询问代码',
          text: question,
          ...(code ? { quote: code } : {}),
          agentText,
          source: { label },
          ...(state.workspaceId ? { workspaceId: state.workspaceId } : {}),
        });
      }

      case 'editor.listDir': {
        // Breadcrumb folder picker: one level at a time, expanded on demand.
        const workspaceId = state.workspaceId ?? meta?.workspaceId;
        if (!workspaceId) throw new Error('editor.listDir: no workspace');
        return ctx.call('workspace.dir.list', {
          workspaceId,
          path: typeof params.path === 'string' ? params.path : '',
        });
      }

      case 'editor.openFile': {
        // Through the host's routing, so an image opens in its viewer and an
        // already-open file just comes to the front.
        const workspaceId = state.workspaceId ?? meta?.workspaceId;
        if (!workspaceId) throw new Error('editor.openFile: no workspace');
        return ctx.call('workspace.file.open', { workspaceId, path: readString(params, 'path') });
      }

      case 'changes.show':
        // The 改动 panel lives in its own plugin (protocol 15); the host finds
        // whichever one provides it. Preselect the file this tab is showing.
        return ctx.call('changes.show', state.file ? { file: state.file } : {});

      case 'lsp.start': {
        const file = readString(params, 'file');
        const workspaceId = readString(params, 'workspaceId');
        const languageId = readString(params, 'languageId');
        if (!file || !workspaceId || !languageId) {
          throw new Error('lsp.start: missing file/workspace/language');
        }
        if (!serverForLanguage(languageId)) return { ok: false, error: 'unsupported-language' };
        const client = lspClientFor(ctx, workspaceId, languageId);
        await client.open(file, String(params.content ?? ''), languageId);
        return { ok: true };
      }

      case 'lsp.change': {
        const file = readString(params, 'file');
        const workspaceId = readString(params, 'workspaceId');
        const languageId = readString(params, 'languageId');
        if (!file || !workspaceId || !languageId) return { ok: false };
        lspClientFor(ctx, workspaceId, languageId).change(file, String(params.content ?? ''));
        return { ok: true };
      }

      case 'lsp.hover':
      case 'lsp.completion':
      case 'lsp.definition':
      case 'lsp.rename': {
        const file = readString(params, 'file');
        const workspaceId = readString(params, 'workspaceId');
        const languageId = readString(params, 'languageId');
        if (!file || !workspaceId || !languageId) {
          throw new Error(`${method}: missing file/workspace/language`);
        }
        const client = lspClientFor(ctx, workspaceId, languageId);
        await client.ensure();
        const textDocument = { uri: pathToFileURL(file).href };
        const position = lspPosition(params);

        if (method === 'lsp.hover') {
          return client.request('textDocument/hover', { textDocument, position });
        }
        if (method === 'lsp.completion') {
          return client.request('textDocument/completion', {
            textDocument,
            position,
            context: { triggerKind: 1 },
          });
        }
        if (method === 'lsp.definition') {
          const result = await client.request('textDocument/definition', {
            textDocument,
            position,
          });
          const target = pickDefinition(result);
          if (target) {
            await ctx.call('panel.open', {
              panelId: PANEL,
              focus: true,
              params: { file: target.path, line: target.line },
              identity: `file:${target.path}`,
            });
          }
          return { ok: true, target };
        }

        // lsp.rename: apply the WorkspaceEdit through the workspace file API;
        // the host's file.changed events reload every open tab.
        const result = await client.request('textDocument/rename', {
          textDocument,
          position,
          newName: String(params.newName ?? ''),
        });
        const changed: string[] = [];
        for (const entry of workspaceEditFiles(result)) {
          const before = (await ctx.call('workspace.file.read', {
            workspaceId,
            path: entry.path,
          })) as { content?: string; mtime?: number };
          const after = applyWorkspaceEditText(
            String(before.content ?? ''),
            entry.edits as Array<{ range?: { start?: { line: number; character: number }; end?: { line: number; character: number } }; newText?: string }>,
          );
          if (after === before.content) continue;
          await ctx.call('workspace.file.write', {
            workspaceId,
            path: entry.path,
            content: after,
            expectedMtime: before.mtime,
            source: 'rename',
          });
          changed.push(entry.path);
        }
        return { ok: true, changed };
      }

      default:
        throw new Error(`unknown method: ${method}`);
    }
  },

  /**
   * The host is asking to close this tab. A clean tab allows immediately; a
   * dirty one asks the page (an in-page confirm), and a timeout vetoes so the
   * buffer is never discarded silently.
   */
  onPanelBeforeClose(panelId, tabId, ctx) {
    const state = tabs.get(tabId);
    if (!state?.dirty) return true;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        state.resolveClose = undefined;
        resolve(false);
      }, 7_000);
      state.resolveClose = (allow) => {
        clearTimeout(timer);
        resolve(allow);
      };
      ctx.send(panelId, 'editor.confirmClose', {}, tabId);
    });
  },

  onEvent(_panelId, event, data, _ctx, meta) {
    if (event === 'panel.closed') {
      const tabId = (data as { tabId?: unknown } | undefined)?.tabId ?? meta?.tabId;
      if (typeof tabId === 'string' && tabId) {
        const file = tabs.get(tabId)?.file;
        tabs.delete(tabId);
        if (file) {
          for (const client of lspClients.values()) client.close(file);
        }
      }
    }
  },

  onHostEvent(event, data, ctx) {
    // Managed process traffic from the host (protocol 12).
    if (event.startsWith('subprocess.')) {
      const payload = data as
        | { sessionId?: unknown; dataB64?: unknown }
        | undefined;
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
      if (!sessionId) return;
      for (const client of lspClients.values()) {
        if (!client.matchesSession(sessionId)) continue;
        if (event === 'subprocess.stdout' && typeof payload?.dataB64 === 'string') {
          client.handleOutput(sessionId, Buffer.from(payload.dataB64, 'base64'));
        } else if (event === 'subprocess.exit') {
          client.handleExit(sessionId);
        }
        return;
      }
      return;
    }

    if (event === 'session.changed') {
      const next = (data as { sessionId?: unknown } | undefined)?.sessionId;
      if (typeof next === 'string' && next && next !== sessionId) {
        sessionId = next;
        broadcastReviewRefresh(ctx);
      }
      return;
    }
    // A keep moved a baseline without writing a file.
    if (event === 'changes.reviewChanged') {
      broadcastReviewRefresh(ctx);
      return;
    }

    // A file changed on disk (agent edit, checkpoint revert, rename).
    if (event !== 'file.changed') return;
    // Any write can add, change or settle a pending review.
    broadcastReviewRefresh(ctx);
    const path = (data as { path?: unknown } | undefined)?.path;
    if (typeof path !== 'string') return;
    for (const [tabId, state] of tabs) {
      if (state.file === path) ctx.send(PANEL, 'editor.externalChange', data, tabId);
    }
  },
});
