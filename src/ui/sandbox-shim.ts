/// <reference types="vite/client" />
import { stripLiteral } from 'strip-literal';
import jquerySource from 'jquery/dist/jquery.min.js?raw';
import jqueryLicense from 'jquery/LICENSE.txt?raw';
import { withHelperScriptIds } from '../core/helper-scripts';
import { DEFAULT_TAVERN_PRESET } from '../core/tavern-helper-compat';
import type { TavernHelperScript } from '../core/types';
import { IFRAME_EVENT_TYPES, ST_EVENT_TYPES } from './st-context';
import { createChatApiFetch } from './sandbox-api-proxy';
import { buildSandboxExportBridgeScript } from './export-bridge';

const licensedJQuery = '/*' + jqueryLicense + '*/\n' + jquerySource;

function sandboxJQueryScript(opaque: boolean): string {
  // The Node-side DOM fixture uses the lightweight shim. In a browser every
  // library installation runs in the child document, before its card scripts.
  if (typeof window === 'undefined') return '';
  if (opaque) {
    // Opaque prose frames cannot read their parent or load a parent blob URL.
    return '<script>' + licensedJQuery.replace(/<\/script(?=[\s/>])/gi, '<\\/script') + '</script>';
  }
  const host = window as Window & { __TAVERN_JQUERY_SOURCE__?: string };
  host.__TAVERN_JQUERY_SOURCE__ = licensedJQuery;
  return `<script>(function(){
    const library = document.createElement('script');
    library.textContent = window.parent.__TAVERN_JQUERY_SOURCE__;
    document.head.appendChild(library);
    library.remove();
  })();</script>`;
}

/**
 * Lazily evaluates the single bundled `jquery/dist/jquery.min.js?raw` source on the host window
 * when the user explicitly enables `allowHostDomHelperMount`, avoiding bundling a second copy of jQuery.
 */
export function ensureHostJQuery(): unknown {
  if (typeof window === 'undefined') return null;
  const host = window as Window & {
    jQuery?: unknown;
    $?: unknown;
    __TAVERN_JQUERY_SOURCE__?: string;
    __TAVERN_HOST_JQUERY_INSTANCE__?: unknown;
  };
  if (typeof host.jQuery === 'function') {
    if (typeof host.$ !== 'function') host.$ = host.jQuery;
    return host.jQuery;
  }
  if (typeof host.__TAVERN_HOST_JQUERY_INSTANCE__ === 'function') {
    host.jQuery = host.__TAVERN_HOST_JQUERY_INSTANCE__;
    host.$ = host.__TAVERN_HOST_JQUERY_INSTANCE__;
    return host.__TAVERN_HOST_JQUERY_INSTANCE__;
  }
  host.__TAVERN_JQUERY_SOURCE__ = licensedJQuery;
  if (typeof document !== 'undefined' && document.head) {
    try {
      const library = document.createElement('script');
      library.textContent = licensedJQuery;
      document.head.appendChild(library);
      library.remove();
    } catch {
      // ignore if host CSP blocks inline script evaluation
    }
  }
  if (typeof host.jQuery === 'function') {
    host.__TAVERN_HOST_JQUERY_INSTANCE__ = host.jQuery;
    if (typeof host.$ !== 'function') host.$ = host.jQuery;
    return host.jQuery;
  }
  return null;
}

export interface SandboxWorldbookEntry {
  uid: string | number;
  entryKey?: string;
  name?: string;
  comment?: string;
  enabled?: boolean;
  disable?: boolean;
  content: string;
  keys?: string[];
  secondary_keys?: string[];
  constant?: boolean;
  selective?: boolean;
  selective_logic?: number;
  order?: number;
  position?: string;
  depth?: number;
  role?: string;
  case_sensitive?: boolean;
  match_whole_words?: boolean;
  exclude_recursion?: boolean;
  prevent_recursion?: boolean;
  delay_until_recursion?: boolean;
  strategy?: {
    type?: 'constant' | 'selective' | 'vectorized';
    keys?: string[];
    keys_secondary?: { logic?: string; keys?: string[] };
    scan_depth?: number | 'same_as_global';
  };
}

export interface SandboxWorldbookSnapshot {
  id: string;
  name: string;
  isEmbedded?: boolean;
  entries: SandboxWorldbookEntry[];
}

export interface SandboxCharData {
  name: string;
  avatar?: string;
  description?: string;
  personality?: string;
  scenario?: string;
  first_mes?: string;
  tags?: string[];
}

export interface SandboxRegexScript {
  findRegex: string;
  replaceString: string;
  disabled?: boolean;
  placement?: number[];
  trimStrings?: string[];
  markdownOnly?: boolean;
  promptOnly?: boolean;
  minDepth?: number | null;
  maxDepth?: number | null;
}

export interface SandboxScopedVariables {
  chat?: Record<string, unknown>;
  character?: Record<string, unknown>;
  preset?: Record<string, unknown>;
  global?: Record<string, unknown>;
  script?: Record<string, Record<string, unknown>>;
}

export interface StatWriteScope {
  cardId?: string;
  chatSlot?: string;
  turnId?: string | null;
  greetingIndex?: number;
  messageVariables?: boolean;
}
export type SandboxStatUpdate = (statData: Record<string, unknown>, scope?: StatWriteScope) => void;

/** A single cross-frame floor mutation requested by card scripts (setChatMessages & friends). */
export interface SandboxMessageOp {
  kind: 'edit' | 'create' | 'delete';
  message_id?: number;
  message?: string;
  role?: 'user' | 'assistant' | 'system';
  message_ids?: number[];
}
export interface SandboxMessageResult {
  ok: boolean;
  reason?: string;
}
export type SandboxMessageMutator = (ops: SandboxMessageOp[]) => Promise<SandboxMessageResult[]>;

const MAX_SCRIPT_MESSAGE_CHARS = 200_000;

/** Validates postMessage payloads coming from card iframes before they reach the MCP tools. */
export function normalizeSandboxMessageOps(raw: unknown): SandboxMessageOp[] {
  if (!Array.isArray(raw)) return [];
  const out: SandboxMessageOp[] = [];
  for (const item of raw.slice(0, 50)) {
    if (!item || typeof item !== 'object') continue;
    const op = item as Record<string, unknown>;
    if (op.kind === 'edit' && Number.isInteger(op.message_id) && typeof op.message === 'string') {
      out.push({ kind: 'edit', message_id: op.message_id as number, message: op.message.slice(0, MAX_SCRIPT_MESSAGE_CHARS) });
    } else if (op.kind === 'create' && typeof op.message === 'string'
      && (op.role === 'user' || op.role === 'assistant' || op.role === 'system')) {
      out.push({ kind: 'create', role: op.role, message: op.message.slice(0, MAX_SCRIPT_MESSAGE_CHARS) });
    } else if (op.kind === 'delete' && Array.isArray(op.message_ids)) {
      const ids = op.message_ids.filter((value): value is number => Number.isInteger(value)).slice(0, 200);
      if (ids.length > 0) out.push({ kind: 'delete', message_ids: ids });
    }
  }
  return out;
}

export interface SandboxShimOptions {
  widgetId: string;
  cardId?: string;
  charName: string;
  userName: string;
  chatSlot?: string;
  statData: Record<string, unknown>;
  /** Initial non-message scoped variables (chat/script/character/preset/global) synced from parent & backend */
  scopedVariables?: SandboxScopedVariables;
  /** Current floor message_id (e.g. 0 for opening, 1..N for turns) */
  currentMessageId?: number;
  /** Raw narrative of the current floor so preset widgets reading current message get original tags */
  currentNarrative?: string;
  /** All opening greetings ([firstMessage, ...alternateGreetings]) for message #0 swipes */
  greetings?: string[];
  /** Currently active opening greeting index (0-based) */
  activeGreetingIndex?: number;
  storyTurns?: Array<{ turnId?: string; index: number; userMessage?: string; narrative: string; statData?: Record<string, unknown> }>;
  customExtensions?: Record<string, unknown>;
  /** Active worldbooks (optional preloaded snapshots for tests/inline widgets) */
  worldbooks?: SandboxWorldbookSnapshot[];
  /** Lightweight list of active worldbook names for on-demand async getWorldbook() */
  worldbookNames?: string[];
  /** Name of the active character's primary (embedded) worldbook, if any */
  charWorldbookName?: string | null;
  /** Active character metadata for getCharData() */
  charData?: SandboxCharData;
  /** Active display regex scripts backing `formatAsTavernRegexedString()` inside the sandbox */
  regexScripts?: SandboxRegexScript[];
  /** Preset names & active preset in TavernHelper Preset format for getPreset/replacePreset/updatePresetWith */
  presetNames?: string[];
  activePresetName?: string | null;
  activePresetData?: Record<string, unknown> | null;
  /** TavernRegex lists for getTavernRegexes / replaceTavernRegexes */
  globalRegexes?: Record<string, unknown>[];
  presetRegexes?: Record<string, unknown>[];
  charRegexes?: Record<string, unknown>[];
  /** Lightweight mode for per-floor prose beautifiers: omits full storyTurns/greetings serialization */
  liteProseMode?: boolean;
  helperRuntime?: boolean;
  /** Explicit opt-in for bridging helperRuntime DOM/jQuery/Popup onto the host document (default true when omitted for direct tests; App passes config.allowHostDomHelperMount which defaults to false) */
  allowHostDomMount?: boolean;
  /** Runtime partition ('global' | 'scoped') used for host ToolManager & TavernHelper facade coordination */
  scopeMode?: 'scoped' | 'global';
  previewSettlement?: boolean;
}

export interface ParsedSlashAction {
  action: 'send' | 'setInput' | 'selectGreeting';
  text: string;
  index?: number;
}

/**
 * Parses SillyTavern / JS-Slash-Runner slash commands triggered by preset/card buttons:
 * - `/send ...` or `/sendas ...` -> `{ action: 'send', text }`
 * - `/setinput ...` -> `{ action: 'setInput', text }`
 */
export function parseSlashCommandAction(rawCmd: string): ParsedSlashAction | null {
  const trimmed = String(rawCmd || '').trim();
  if (!trimmed) return null;

  const parts = trimmed.split(/\|\|/).map((p) => p.trim()).filter(Boolean);
  for (const part of parts) {
    if (/^\/trigger\b/i.test(part)) continue;
    const swipesGoMatch = part.match(/^\/swipes-go\s+(\d+)$/i);
    if (swipesGoMatch?.[1]) {
      const idx = Math.max(0, Number(swipesGoMatch[1]) - 1);
      return { action: 'selectGreeting', text: '', index: idx };
    }
    const setInputMatch = part.match(/^\/setinput\s+([\s\S]+)$/i);
    if (setInputMatch?.[1]?.trim()) {
      return { action: 'setInput', text: setInputMatch[1].trim() };
    }
    const sendMatch = part.match(/^\/send\s+([\s\S]+)$/i);
    if (sendMatch?.[1]?.trim()) {
      return { action: 'send', text: sendMatch[1].trim() };
    }
    const sendAsMatch = part.match(/^\/sendas\s+(?:name=(?:"[^"]*"|'[^']*'|\S+)\s+)?([\s\S]+)$/i);
    if (sendAsMatch?.[1]?.trim()) {
      return { action: 'send', text: sendAsMatch[1].trim() };
    }
  }

  if (!trimmed.startsWith('/')) {
    return { action: 'send', text: trimmed };
  }
  return null;
}

/** Back-compat helper returning only send text */
export function parseSlashCommandToMessage(rawCmd: string): string | null {
  const parsed = parseSlashCommandAction(rawCmd);
  return parsed?.text ?? null;
}

/**
 * Safely serializes arbitrary JSON for embedding inside an HTML `<script>` tag.
 * Escapes `<`, `>`, `&`, and JS line separators so embedded `</script>` or `<!--`
 * inside card extensions, greetings, or story turns can never break out of `<script>`.
 */
export function safeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Detects SillyTavern prose-beautifier helper scripts that style/enhance `#chat .mes .mes_text`
 * (e.g. manuscript typography, bilingual dialogue frames, interactive glossary popups),
 * excluding MVU schema scripts and massive standalone full-screen frontend hosts.
 */
export function isProseBeautifierScript(content: string): boolean {
  if (!content || content.length > 200_000) return false;
  if (/\b(?:registerMvuSchema|registerVariableSchema)\b/.test(content)) return false;
  const stylesMesText =
    /#chat\b[\s\S]{0,80}\.mes(?:_text)?\b/.test(content) ||
    /\.mes_text(?:\.[a-zA-Z0-9_-]+|\s*\{|\s+[a-zA-Z.#[]|['"`])/.test(content);
  const touchesDom =
    /\bcreateElement\b|\bMutationObserver\b|\bquerySelector(?:All)?\b|\bgetElementById\b|\bappendChild\b|\binsertAdjacentHTML\b|\binnerHTML\b|\$\s*\(|\bjQuery\b|<style\b/i.test(content);
  return stylesMesText && touchesDom;
}

function escapeHtmlBasic(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function proseTextToStMesHtml(text: string, separateLines = false): string {
  // Code spans can contain literal HTML comments. Escape every input fragment before adding markup.
  const formatText = (part: string) => escapeHtmlBasic(part)
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(/“[^”\n]+”|「[^」\n]+」|『[^』\n]+』/g, '<q>$&</q>');
  let escaped = '';
  let offset = 0;
  for (const token of text.matchAll(/<!--[\s\S]*?-->|(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g)) {
    escaped += formatText(text.slice(offset, token.index));
    if (token[1]) escaped += '<code>' + escapeHtmlBasic(token[2].replace(/\r?\n/g, ' ')) + '</code>';
    offset = token.index + token[0].length;
  }
  escaped += formatText(text.slice(offset));
  const lines = escaped.split(/\r?\n/);
  const blocks: string[] = [];
  let para: string[] = [];

  const flushPara = () => {
    if (para.length === 0) return;
    const joined = para.join('<br>');
    blocks.push(`<p>${joined}</p>`);
    para = [];
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushPara();
      continue;
    }
    if (/^[-*_]{3,}$/.test(trimmed)) {
      flushPara();
      blocks.push('<hr>');
      continue;
    }
    if (trimmed.startsWith('&gt;')) {
      flushPara();
      blocks.push('<blockquote class="story-quote">' + trimmed.replace(/^&gt;\s*/, '') + '</blockquote>');
      continue;
    }
    para.push(trimmed);
    if (separateLines) flushPara();
  }
  flushPara();
  return blocks.join('\n');
}

/**
 * Builds an isolated SillyTavern-compatible prose stage (`#chat > .mes > .mes_block > .mes_text`)
 * so card prose-beautifier scripts run safely inside `sandbox="allow-scripts"` with full DOM/CSS/event support.
 */
export function buildProseBeautifierSrcDoc(
  proseText: string,
  scripts: InlineHelperScript[],
  opts: SandboxShimOptions,
): string {
  const mesId = opts.currentMessageId ?? 0;
  const safeChar = escapeHtmlBasic(opts.charName || 'Character');
  const mesHtml = proseTextToStMesHtml(proseText);
  const scriptTags = buildInlineHelperTags(scripts);

  const bodyHtml = `<style>
#chat { width: 100%; }
#chat .mes { width: 100%; }
#chat .mes_text { font-size: 14.5px; line-height: 1.85; color: #e5d9c3; word-break: break-word; }
#chat .mes_text p { margin: 0 0 0.85em 0; }
#chat .mes_text p:last-child { margin-bottom: 0; }
#chat .mes_text q { quotes: none; color: #99c69b; }
</style>
<div id="chat">
  <div class="mes" mesid="${mesId}" is_user="false" ch_name="${safeChar}">
    <div class="mes_block">
      <div class="mes_text">${mesHtml}</div>
    </div>
  </div>
</div>
${scriptTags}
<script>
window.addEventListener('DOMContentLoaded', function(){
  try {
    if (typeof window.eventEmit === 'function' && window.tavern_events) {
      window.eventEmit(window.tavern_events.CHARACTER_MESSAGE_RENDERED, ${mesId});
    }
  } catch (e) {}
});
</script>`;

  return buildSandboxedSrcDoc(bodyHtml, { ...opts, liteProseMode: true });
}

type InlineHelperScript = Pick<TavernHelperScript, 'name' | 'content' | 'id' | 'button' | 'info'>;

const sanitizedInlineScriptCache = new Map<string, string>();

/** Only rewrite module declarations. Cards often embed example scripts in template strings. */
export function sanitizeHelperScriptForInlineStage(content: string): string {
  const cacheKey = content.length >= 4096
    ? `${content.length}:${content.slice(0, 64)}:${content.slice(-64)}`
    : '';
  if (cacheKey) {
    const cached = sanitizedInlineScriptCache.get(cacheKey);
    if (cached !== undefined) return cached;
  }
  let result = '';
  let cursor = 0;
  if (/^[\t ]*(?:import|export)\b/m.test(content)) {
    const code = stripLiteral(content, { fillChar: '_' });
    // Must also catch `...;import{...}from'...'` inside minified single-line scripts:
    // anchoring on line start silently skipped every import after the first one.
    const tokens = /(?<![\w$.])(?:import|export)\b|[()[\]{}]/gm;
    const staticImport = /import\s*(?:(?:[$\p{ID_Continue}]+\s*,?\s*)?(?:\{[^}]*\}|\*\s+as\s+[$\p{ID_Continue}]+)?\s*from\s*)?(['"])[^'"\r\n]*\1(?:\s*(?:with|assert)\s*\{[^}]*\})?[ \t]*;?/uy;
    const exportPrefix = /export\s*(?:(\{[^}]*\}[ \t]*;?)|(default\b)\s*|(?=(?:const|let|var|function|async\s+function|class)\b))/y;
    const namedDeclaration = /^(?:(?:async\s+)?function\b\s*\*?\s*|class\s+)(?!extends\b)[$_\p{ID_Start}]/u;
    let depth = 0;
    for (const match of code.matchAll(tokens)) {
      if (match.index < cursor) continue;
      const token = match[0].trimStart();
      if (token.length === 1) {
        depth += '([{'.includes(token) ? 1 : -1;
        continue;
      }
      if (depth !== 0) continue;
      const index = match.index + match[0].length - token.length;
      const isImport = code.startsWith('import', index);
      const pattern = isImport ? staticImport : exportPrefix;
      pattern.lastIndex = index;
      const statement = pattern.exec(code);
      if (!statement) continue;
      const end = pattern.lastIndex;
      let replacement = '';
      if (isImport) {
        const specifier = index + statement[0].indexOf(statement[1]) + 1;
        if (!/^https?:\/\//i.test(content.slice(specifier, specifier + 8))) continue;
      } else if (statement[1]) {
        replacement = '// [stripped export]\n';
      } else if (statement[2] && !namedDeclaration.test(code.slice(end))) {
        let binding = '__tavernDefaultExport';
        while (code.includes(binding)) binding += '_';
        replacement = 'const ' + binding + ' = ';
      }
      result += content.slice(cursor, index) + replacement;
      cursor = end;
    }
  }
  const finalized = (result + content.slice(cursor)).replace(/<\/script(?=[\s/>])/gi, tag => '<\\/' + tag.slice(2));
  if (cacheKey) {
    if (sanitizedInlineScriptCache.size > 32) sanitizedInlineScriptCache.clear();
    sanitizedInlineScriptCache.set(cacheKey, finalized);
  }
  return finalized;
}

function buildInlineHelperTags(scripts: InlineHelperScript[]): string {
  const resolved = withHelperScriptIds(scripts);
  // In Tavern Helper each installer receives its own window. Preserve its private teardown slot
  // if two installers use the same literal in our shared stage; parent-window singletons stay shared.
  const registrations = resolved.map(({ content }) => {
    const declaration = /^[\t ]*const slot\s*=\s*(['"])(__[\w$]+__)\1;/m.exec(content);
    return declaration && /\bW\[slot\]\?\.(?:destroy|dispose)\(/.test(content) &&
      /\bW\[slot\]\s*=/.test(content) && /\b\w+\(window,/.test(content) ? declaration : null;
  });
  const slotCounts = new Map<string, number>();
  for (const match of registrations) if (match) slotCounts.set(match[2], (slotCounts.get(match[2]) ?? 0) + 1);
  const metadata = resolved.map(({ id, name, button, info }) => [id, { id, name, info: info ?? '', inferButtons: !button, buttons: button?.buttons ?? [] }]);
  const tags = [`<script>window.__TAVERN_SCRIPT_REGISTRY__ = new Map(${safeJsonForInlineScript(metadata)});</script>`];
  for (const [index, script] of resolved.entries()) {
    const match = registrations[index];
    let content = script.content;
    if (match && (slotCounts.get(match[2]) ?? 0) > 1) {
      content = content.slice(0, match.index) + 'const slot = ' + JSON.stringify(match[2] + ':' + script.id) + ';' +
        content.slice(match.index + match[0].length);
    }
    const id = safeJsonForInlineScript(script.id);
    const name = safeJsonForInlineScript(script.name);
    tags.push(
      `<script>window.__TAVERN_CURRENT_SCRIPT__ = ${name}; window.__TAVERN_CURRENT_SCRIPT_ID__ = ${id};</script>`,
      `<script>
(async function(){
  const getScriptId = () => ${id};
  const getScriptName = () => ${name};
  const getScriptInfo = (targetId) => window.__tavernGetScriptInfo(targetId ?? ${id});
  const replaceScriptInfo = (info, targetId) => window.__tavernReplaceScriptInfo(targetId ?? ${id}, info);
  const getButtonEvent = (name) => window.__tavernGetButtonEvent(${id}, name);
  const getScriptButtons = (targetId) => window.__tavernGetScriptButtons(targetId ?? ${id});
  const replaceScriptButtons = (arg1, arg2) => Array.isArray(arg1) ? window.__tavernReplaceScriptButtons(${id}, arg1) : window.__tavernReplaceScriptButtons(arg1 || ${id}, arg2);
  const appendInexistentScriptButtons = (arg1, arg2) => Array.isArray(arg1) ? window.__tavernAppendInexistentScriptButtons(${id}, arg1) : window.__tavernAppendInexistentScriptButtons(arg1 || ${id}, arg2);
  const updateScriptButtonsWith = (arg1, arg2) => typeof arg1 === 'function' ? window.__tavernUpdateScriptButtonsWith(${id}, arg1) : window.__tavernUpdateScriptButtonsWith(arg1 || ${id}, arg2);
  const { eventOn, eventOnButton, eventOnce, eventMakeFirst, eventMakeLast, eventClearEvent, eventClearAll, $, jQuery } = window.__tavernScriptCallbacks(${name}, ${id});
  const TavernHelper = Object.assign(Object.create(window.TavernHelper), {
    getScriptId, getScriptName, getScriptInfo, replaceScriptInfo, getButtonEvent, getScriptButtons, replaceScriptButtons, appendInexistentScriptButtons, updateScriptButtonsWith,
    eventOn, eventOnButton, eventOnce, eventMakeFirst, eventMakeLast, eventClearEvent, eventClearAll,
  });
  try {
${sanitizeHelperScriptForInlineStage(content)}
  } catch (e) { window.__tavernReportScriptError(${name}, e); }
})();
</script>`,
      "<script>window.__TAVERN_CURRENT_SCRIPT__ = ''; window.__TAVERN_CURRENT_SCRIPT_ID__ = '';</script>",
    );
  }
  return tags.join('\n');
}

export function buildHelperScriptsStageHtml(scripts: InlineHelperScript[]): string {
  return `<div id="tavern-helper-stage" style="min-height:1px;position:relative;"></div>\n${buildInlineHelperTags(scripts)}`;
}

/**
 * Builds a self-contained HTML `srcDoc` with a rich, CSP-safe runtime shim supporting
 * `getCurrentMessageId()`, range-aware `getChatMessages(range)`, `getLastMessageId()`,
 * `triggerSlash('/send ...' | '/setinput ...')`, `replaceVariables`, `_` (lodash), `toastr`,
 * `window.z` (Zod v4), `window.Mvu`, `registerMvuSchema`, and `waitGlobalInitialized`.
 */
export function buildSandboxedSrcDoc(rawHtml: string, opts: SandboxShimOptions): string {
  const chatMessages = opts.liteProseMode
    ? []
    : (opts.storyTurns ?? []).map((t) => ({
        message_id: t.index,
        name: opts.charName,
        role: 'assistant',
        is_user: false,
        is_system: false,
        is_hidden: false,
        mes: t.narrative,
        message: t.narrative,
        data: t.statData === undefined ? undefined : { stat_data: t.statData },
        extra: {},
      }));

  const currentId =
    typeof opts.currentMessageId === 'number'
      ? opts.currentMessageId
      : chatMessages.length > 0
        ? chatMessages[chatMessages.length - 1].message_id
        : 0;
  // A historical opening has no saved turn snapshot. Its form still uses live chat variables.
  const statFloorId = currentId === 0 && (opts.storyTurns?.length ?? 0) > 0 ? null : currentId;
  const currentRow = chatMessages.find(row => row.message_id === statFloorId);
  if (currentRow) currentRow.data = { stat_data: opts.statData };

  const allGreetings = opts.liteProseMode
    ? (currentId === 0 ? (opts.greetings?.length ? opts.greetings.map(() => '') : ['']) : [])
    : Array.isArray(opts.greetings) && opts.greetings.length > 0
      ? opts.greetings
      : typeof opts.currentNarrative === 'string' && currentId === 0
        ? [opts.currentNarrative]
        : [];
  const activeGreetingIdx =
    typeof opts.activeGreetingIndex === 'number'
      ? Math.max(0, Math.min(Math.max(0, allGreetings.length - 1), opts.activeGreetingIndex))
      : 0;

  // Ensure message #0 (opening) always exists with swipes[] & swipe_id for multi-greeting cards
  if (allGreetings.length > 0) {
    const existingZero = chatMessages.findIndex((m) => m.message_id === 0);
    const zeroObj = {
      message_id: 0,
      name: opts.charName,
      role: 'assistant',
      is_user: false,
      is_system: false,
      is_hidden: false,
      mes: allGreetings[activeGreetingIdx] ?? allGreetings[0] ?? '',
      message: allGreetings[activeGreetingIdx] ?? allGreetings[0] ?? '',
      swipe_id: activeGreetingIdx,
      swipes: allGreetings,
      data: statFloorId === 0 ? { stat_data: opts.statData } : undefined,
      extra: {},
    };
    if (existingZero >= 0) {
      chatMessages[existingZero] = zeroObj;
    } else {
      chatMessages.unshift(zeroObj);
    }
  }

  // Ensure the current floor message is always present in CHAT with its raw narrative
  if (typeof opts.currentNarrative === 'string' && currentId !== 0) {
    const existingIdx = chatMessages.findIndex((m) => m.message_id === currentId);
    const currentStatData = existingIdx >= 0 ? (chatMessages[existingIdx].data?.stat_data ?? opts.statData) : opts.statData;
    const currentObj = {
      message_id: currentId,
      name: opts.charName,
      role: 'assistant',
      is_user: false,
      is_system: false,
      is_hidden: false,
      mes: opts.currentNarrative,
      message: opts.currentNarrative,
      data: { stat_data: currentStatData },
      extra: {},
    };
    if (existingIdx >= 0) {
      chatMessages[existingIdx] = currentObj;
    } else {
      chatMessages.push(currentObj);
      chatMessages.sort((a, b) => a.message_id - b.message_id);
    }
  }

  const bridgeScript = sandboxJQueryScript(Boolean(opts.liteProseMode)) + `<script>
(function(){
  const WID = ${safeJsonForInlineScript(opts.widgetId)};
  const RUNTIME_SCOPE = ${safeJsonForInlineScript(opts.scopeMode ?? 'scoped')};
  const HOST_PARENT = window.parent;
  let STAT = ${safeJsonForInlineScript(opts.statData ?? {})};
  const INITIAL_SCOPED_VARS = ${safeJsonForInlineScript(opts.scopedVariables ?? {})};
  let CARD_ID = ${safeJsonForInlineScript(opts.cardId ?? '')};
  let CHAR = ${safeJsonForInlineScript(opts.charName || 'Character')};
  const USER = ${safeJsonForInlineScript(opts.userName || 'User')};
  let chatId = ${safeJsonForInlineScript(opts.chatSlot || 'default')};
  const CHAT = ${safeJsonForInlineScript(chatMessages)};
  const CURRENT_ID = ${safeJsonForInlineScript(currentId)};
  let LAST_MESSAGE_ID = CHAT.length > 0 ? CHAT[CHAT.length - 1].message_id : CURRENT_ID;
  // Text handed to the composer by createChatMessages()/\/setinput, so a following /trigger can send it.
  let STAGED_INPUT = '';
  const FIXED_STAT_FLOOR = ${safeJsonForInlineScript(opts.currentMessageId === undefined ? false : statFloorId)};
  let writeTurnId = ${safeJsonForInlineScript(opts.storyTurns?.at(-1)?.turnId ?? null)};
  let writeGreetingIndex = ${safeJsonForInlineScript(opts.activeGreetingIndex ?? null)};
  function statWriteScope(){
    return { cardId: CARD_ID || undefined,
      chatSlot: chatId, turnId: writeTurnId, greetingIndex: writeGreetingIndex ?? undefined };
  }
  let LAST_PUSHED_STAT_JSON = '';
  let pendingHostWrite = null;
  let EXT = ${safeJsonForInlineScript(opts.customExtensions ?? {})};
  let WORLDBOOKS = ${safeJsonForInlineScript(opts.liteProseMode ? [] : (opts.worldbooks ?? []))};
  let WORLDBOOK_NAMES = ${safeJsonForInlineScript(
    opts.liteProseMode
      ? []
      : Array.isArray(opts.worldbookNames)
        ? opts.worldbookNames
        : (opts.worldbooks ?? []).map((b) => b.name),
  )};
  let CHAR_WORLDBOOK_NAME = ${safeJsonForInlineScript(opts.charWorldbookName ?? null)};
  let CHAR_DATA = ${safeJsonForInlineScript(opts.charData ?? { name: opts.charName || 'Character' })};
  let REGEX_SCRIPTS = ${safeJsonForInlineScript(
    (opts.regexScripts ?? []).map((r) => ({
      findRegex: r.findRegex,
      replaceString: r.replaceString,
      disabled: Boolean(r.disabled),
      placement: Array.isArray(r.placement) ? r.placement : [],
      strictPlacement: Boolean((r as { strictPlacement?: boolean }).strictPlacement),
      trimStrings: Array.isArray(r.trimStrings) ? r.trimStrings : [],
      markdownOnly: Boolean(r.markdownOnly),
      promptOnly: Boolean(r.promptOnly),
      minDepth: typeof r.minDepth === 'number' ? r.minDepth : null,
      maxDepth: typeof r.maxDepth === 'number' ? r.maxDepth : null,
      substituteRegex: typeof (r as { substituteRegex?: number }).substituteRegex === 'number' ? (r as { substituteRegex?: number }).substituteRegex : 0,
    })),
  )};
  const WORLDBOOK_CACHE = new Map();
  const PENDING_WB_REQS = new Map();
  const PENDING_MSG_REQS = new Map();
  let wbReqSeq = 0;
  let msgReqSeq = 0;
  if (Array.isArray(WORLDBOOKS)) {
    for (let i = 0; i < WORLDBOOKS.length; i++) {
      const b = WORLDBOOKS[i];
      if (b && b.name) {
        WORLDBOOK_CACHE.set(b.name, cloneDeep(b.entries || []));
        if (WORLDBOOK_NAMES.indexOf(b.name) === -1) WORLDBOOK_NAMES.push(b.name);
      }
    }
  }
  const LISTENERS = new Map();
  const apiRequests = new Map();
  if (typeof window.fetch === 'function') {
    const requestPrefix = Math.random().toString(36).slice(2);
    let sequence = 0;
    window.fetch = (${createChatApiFetch.toString()})(window.fetch.bind(window), function(mode, payload, signal){
      return new Promise(function(resolve, reject){
        const requestId = requestPrefix + '-' + (++sequence);
        function finish(){
          clearTimeout(timer);
          apiRequests.delete(requestId);
          if (signal) signal.removeEventListener('abort', abort);
        }
        function abort(){ finish(); reject(signal.reason); }
        const timer = setTimeout(function(){ finish(); reject(new Error('外部模型转发超时')); }, mode === 'generate' ? 190000 : 40000);
        apiRequests.set(requestId, function(result){ finish(); resolve(result); });
        if (signal && signal.aborted) return abort();
        if (signal) signal.addEventListener('abort', abort, { once: true });
        HOST_PARENT.postMessage({ widgetId: WID, type: 'tavern:apiProxy', requestId, mode, payload }, '*');
      });
    }, document.baseURI);
  }
  ${buildSandboxExportBridgeScript()}
  if (${opts.helperRuntime ? 'true' : 'false'}) {
    window.alert = text => HOST_PARENT.postMessage({ type: 'tavern:alert', widgetId: WID, text: String(text) }, '*');
  }

  function reportScriptError(scriptName, err){
    try {
      const msg = (err && typeof err === 'object' && err.message) ? String(err.message) : String(err || 'Unknown script error');
      HOST_PARENT.postMessage({ widgetId: WID, type: 'tavern:scriptError', scriptName: String(scriptName || window.__TAVERN_CURRENT_SCRIPT__ || 'script'), message: msg }, '*');
    } catch(e){}
  }
  window.__tavernReportScriptError = reportScriptError;
  window.addEventListener('error', function(evt){
    if (evt && evt.message) reportScriptError(window.__TAVERN_CURRENT_SCRIPT__ || 'runtime', evt.error || evt.message);
  });
  window.addEventListener('unhandledrejection', function(evt){
    if (evt && evt.reason) reportScriptError(window.__TAVERN_CURRENT_SCRIPT__ || 'async', evt.reason);
  });

  function cloneDeep(v){
    try { return JSON.parse(JSON.stringify(v)); } catch(e){ return v; }
  }
  function canonicalizeJson(v){
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(canonicalizeJson);
    const out = {};
    const keys = Object.keys(v).sort();
    for (let i = 0; i < keys.length; i++){
      const k = keys[i];
      if (v[k] !== undefined) out[k] = canonicalizeJson(v[k]);
    }
    return out;
  }
  function canonicalJson(v){
    try { return JSON.stringify(canonicalizeJson(v)); } catch(e){ return JSON.stringify(v); }
  }
  function getByPath(obj, path, def){
    if (obj == null || !path) return obj === undefined ? def : obj;
    const parts = Array.isArray(path) ? path : String(path).replace(/\\[(\\d+)\\]/g, '.$1').split('.').filter(Boolean);
    let cur = obj;
    for (let i = 0; i < parts.length; i++){
      if (cur == null || typeof cur !== 'object') return def;
      cur = cur[parts[i]];
    }
    return cur === undefined ? def : cur;
  }
  function reservedKey(key){
    return key === '__proto__' || key === 'constructor' || key === 'prototype';
  }
  function setByPath(obj, path, val){
    if (obj == null || !path) return obj;
    const parts = Array.isArray(path) ? path : String(path).replace(/\\[(\\d+)\\]/g, '.$1').split('.').filter(Boolean);
    if (parts.some(reservedKey)) return obj;
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++){
      const k = parts[i];
      if (cur[k] == null || typeof cur[k] !== 'object') cur[k] = {};
      cur = cur[k];
    }
    if (parts.length > 0) cur[parts[parts.length - 1]] = val;
    return obj;
  }
  function mergeDeep(target){
    for (let i = 1; i < arguments.length; i++){
      const src = arguments[i];
      if (!src || typeof src !== 'object') continue;
      Object.keys(src).forEach(function(k){
        if (reservedKey(k)) return;
        if (src[k] && typeof src[k] === 'object' && !Array.isArray(src[k]) && target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) {
          mergeDeep(target[k], src[k]);
        } else {
          target[k] = cloneDeep(src[k]);
        }
      });
    }
    return target;
  }

  function unsetByPath(obj, path){
    if (obj == null || !path) return false;
    const parts = Array.isArray(path) ? path : String(path).replace(/\\[(\\d+)\\]/g, '.$1').split('.').filter(Boolean);
    if (parts.some(reservedKey)) return false;
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++){
      if (cur == null || typeof cur !== 'object') return false;
      cur = cur[parts[i]];
    }
    if (cur == null || typeof cur !== 'object' || parts.length === 0) return false;
    const last = parts[parts.length - 1];
    if (Array.isArray(cur)) {
      const idx = Number(last);
      if (Number.isNaN(idx) || idx < 0 || idx >= cur.length) return false;
      cur.splice(idx, 1);
      return true;
    }
    if (last in cur) { delete cur[last]; return true; }
    return false;
  }

  // Expose authentic full Lodash, Zod v4 & js-yaml from parent MCP App bundle (zero external CDN dependency)
  try {
    if (!window._ && HOST_PARENT && HOST_PARENT.__TAVERN_LODASH__) {
      window._ = HOST_PARENT.__TAVERN_LODASH__;
    }
    if (!window.z && HOST_PARENT && HOST_PARENT.__TAVERN_ZOD4__) {
      window.z = HOST_PARENT.__TAVERN_ZOD4__;
    }
    if (!window.YAML && HOST_PARENT && HOST_PARENT.__TAVERN_YAML__) {
      window.YAML = HOST_PARENT.__TAVERN_YAML__;
    }
  } catch(e){}

  if (!window._) {
    window._ = {
      get: getByPath,
      set: setByPath,
      unset: unsetByPath,
      add: function(a, b){ return (Number(a) || 0) + (Number(b) || 0); },
      has: function(o, p){ return getByPath(o, p, Symbol.for('__missing__')) !== Symbol.for('__missing__'); },
      cloneDeep: cloneDeep,
      merge: mergeDeep,
      assign: Object.assign,
      isEmpty: function(v){ return v == null || (Array.isArray(v) || typeof v === 'string' ? v.length === 0 : typeof v === 'object' ? Object.keys(v).length === 0 : false); },
      isObject: function(v){ return v !== null && typeof v === 'object'; },
      isArray: Array.isArray,
      isString: function(v){ return typeof v === 'string'; },
      isNumber: function(v){ return typeof v === 'number' && !Number.isNaN(v); },
      clamp: function(n, min, max){ return Math.min(Math.max(n, min), max); },
      debounce: function(fn, wait){ let t; return function(){ const a = arguments, c = this; clearTimeout(t); t = setTimeout(function(){ fn.apply(c, a); }, wait || 100); }; },
      throttle: function(fn, wait){ let last = 0; return function(){ const now = Date.now(); if (now - last >= (wait || 100)) { last = now; return fn.apply(this, arguments); } }; },
    };
  }

  if (!window.toastr) {
    let parentToastr = null;
    try {
      if (HOST_PARENT && HOST_PARENT !== window && HOST_PARENT.toastr && typeof HOST_PARENT.toastr.info === 'function') {
        parentToastr = HOST_PARENT.toastr;
      }
    } catch {}
    const toastrOptions = Object.assign(
      { timeOut: 3500, extendedTimeOut: 1000, closeButton: false, progressBar: false, escapeHtml: true },
      parentToastr && parentToastr.options && typeof parentToastr.options === 'object' ? parentToastr.options : {},
    );
    if (parentToastr) {
      // Wrap parentToastr with iframe-local options so one script mutating toastr.options never pollutes others
      const forward = (level) => function(msg, title, overrides){
        const merged = Object.assign({}, toastrOptions, overrides && typeof overrides === 'object' ? overrides : {});
        return parentToastr[level](msg, title, merged);
      };
      window.toastr = {
        options: toastrOptions,
        info: forward('info'),
        success: forward('success'),
        warning: forward('warning'),
        error: forward('error'),
        clear: (el) => parentToastr.clear && parentToastr.clear(el),
        remove: (el) => parentToastr.remove && parentToastr.remove(el),
      };
    } else {
      const emitToast = (level) => function(msg, title, overrides){
        try {
          HOST_PARENT.postMessage({
            widgetId: WID,
            type: 'tavern:toast',
            level,
            text: String(msg ?? ''),
            title: title != null ? String(title) : '',
            options: Object.assign({}, toastrOptions, overrides && typeof overrides === 'object' ? overrides : {}),
          }, '*');
        } catch(e){}
        return null;
      };
      const clearToast = () => {
        try { HOST_PARENT.postMessage({ widgetId: WID, type: 'tavern:toastClear' }, '*'); } catch {}
      };
      window.toastr = {
        options: toastrOptions,
        info: emitToast('info'),
        success: emitToast('success'),
        warning: emitToast('warning'),
        error: emitToast('error'),
        clear: clearToast,
        remove: clearToast,
      };
    }
  }

  function ownedCallback(fn, ownerScript = String(window.__TAVERN_CURRENT_SCRIPT__ || ''), ownerId = String(window.__TAVERN_CURRENT_SCRIPT_ID__ || '')){
    return function(...args){
      const prevName = window.__TAVERN_CURRENT_SCRIPT__;
      const prevId = window.__TAVERN_CURRENT_SCRIPT_ID__;
      window.__TAVERN_CURRENT_SCRIPT__ = ownerScript;
      window.__TAVERN_CURRENT_SCRIPT_ID__ = ownerId;
      try {
        const result = fn.apply(this, args);
        if (result && typeof result.then === 'function') return Promise.resolve(result).catch(e => reportScriptError(ownerScript || 'async', e));
        return result;
      } catch (e) { reportScriptError(ownerScript || 'runtime', e); }
      finally {
        window.__TAVERN_CURRENT_SCRIPT__ = prevName;
        window.__TAVERN_CURRENT_SCRIPT_ID__ = prevId;
      }
    };
  }
  const MESSAGE_ID_EVENTS = new Set([
    'message_swiped',
    'message_sent',
    'message_received',
    'message_edited',
    'message_updated',
    'user_message_rendered',
    'character_message_rendered',
  ]);
  function normalizeEventArgs(evt, args){
    if (!MESSAGE_ID_EVENTS.has(evt)) return args;
    const raw = args[0];
    let parsed = NaN;
    if (typeof raw === 'number' && Number.isInteger(raw)) {
      parsed = raw;
    } else if (typeof raw === 'string' && /^-?\\d+$/.test(raw.trim())) {
      parsed = Number(raw.trim());
    }
    if (!Number.isFinite(parsed)) {
      try { console.warn('[TavernEvents] Ignored "' + evt + '" with invalid message_id:', raw); } catch {}
      return null;
    }
    const next = args.slice();
    next[0] = parsed;
    return next;
  }
  function cloneEventArgs(args){
    if (!Array.isArray(args) || args.length === 0) return [];
    return args.map(function(item){
      if (item === null || item === undefined) return item;
      const t = typeof item;
      if (t === 'string' || t === 'number' || t === 'boolean') return item;
      if (t === 'function' || t === 'symbol') return undefined;
      try { return JSON.parse(JSON.stringify(item)); } catch { return undefined; }
    });
  }
  function dispatchListeners(evt, args, seen, pending){
    const normalized = normalizeEventArgs(evt, args);
    if (!normalized) return;
    for (const entry of (LISTENERS.get(evt) || []).slice()) {
      if (entry.once) eventRemoveListener(evt, entry.fn);
      if (seen && seen.has(entry.fn)) continue;
      if (seen) seen.add(entry.fn);
      const res = entry.invoke(...normalized);
      if (pending && res && typeof res.then === 'function') pending.push(res);
    }
  }
  async function dispatchListenersAsync(evt, args, seen){
    const normalized = normalizeEventArgs(evt, args);
    if (!normalized) return;
    for (const entry of (LISTENERS.get(evt) || []).slice()) {
      if (entry.once) eventRemoveListener(evt, entry.fn);
      if (seen && seen.has(entry.fn)) continue;
      if (seen) seen.add(entry.fn);
      try {
        await entry.invoke(...normalized);
      } catch (e) {
        reportScriptError(window.__TAVERN_CURRENT_SCRIPT__ || 'runtime', e);
      }
    }
  }
  let mvuUpdateEndedDepth = 0;
  function isMvuUpdateEndedEvent(evt){
    return evt === 'mag_variable_update_ended' || evt === 'mvu_variable_update_ended';
  }
  function emitLocalTracked(evt, args){
    const aliases = MVU_ALIASES.get(evt);
    const seen = aliases ? new Set() : null;
    const pending = [];
    dispatchListeners(evt, args, seen, pending);
    for (const alias of aliases || []) {
      if (LISTENERS.get(alias)?.length) dispatchListeners(alias, args, seen, pending);
    }
    return pending;
  }
  function emitLocal(evt, args){
    const trackMvu = isMvuUpdateEndedEvent(evt);
    if (trackMvu) mvuUpdateEndedDepth += 1;
    let pending = [];
    try {
      pending = emitLocalTracked(evt, args);
    } finally {
      if (trackMvu) {
        const release = () => { mvuUpdateEndedDepth = Math.max(0, mvuUpdateEndedDepth - 1); };
        if (pending.length > 0) Promise.allSettled(pending).then(release);
        else release();
      }
    }
    return pending.length > 0 ? Promise.all(pending).then(() => undefined) : Promise.resolve();
  }
  function relayEventToHost(evt, args){
    if (evt === 'VARIABLES_UPDATED' || typeof evt !== 'string' || !evt) return;
    try {
      if (HOST_PARENT && HOST_PARENT !== window) {
        HOST_PARENT.postMessage({
          widgetId: WID,
          type: 'tavern:eventBroadcast',
          event: evt,
          args: cloneEventArgs(args),
        }, '*');
      }
    } catch {}
  }
  function eventEmit(evt, ...args){
    const done = emitLocal(evt, args);
    relayEventToHost(evt, args);
    return done;
  }
  async function emitLocalAsync(evt, args){
    const trackMvu = isMvuUpdateEndedEvent(evt);
    if (trackMvu) mvuUpdateEndedDepth += 1;
    try {
      const aliases = MVU_ALIASES.get(evt);
      const seen = new Set();
      await dispatchListenersAsync(evt, args, seen);
      for (const alias of aliases || []) {
        if (LISTENERS.get(alias)?.length) await dispatchListenersAsync(alias, args, seen);
      }
    } finally {
      if (trackMvu) mvuUpdateEndedDepth = Math.max(0, mvuUpdateEndedDepth - 1);
    }
  }
  async function eventEmitAndWait(evt, ...args){
    await emitLocalAsync(evt, args);
    relayEventToHost(evt, args);
  }
  async function emitPairAndWait(primary, secondary, ...args){
    await emitPairAndWaitOpts(true, primary, secondary, ...args);
  }
  async function emitPairAndWaitOpts(emitHost, primary, secondary, ...args){
    const seen = new Set();
    await dispatchListenersAsync(primary, args, seen);
    if (secondary && secondary !== primary) {
      await dispatchListenersAsync(secondary, args, seen);
    }
    if (emitHost) {
      const hostEvents = parentContext()?.eventSource;
      if (hostEvents && hostEvents !== eventSource && hostEvents.emit) await hostEvents.emit(secondary || primary, ...args);
    }
  }
  const INJECTED_PROMPTS = new Map();
  let injectedPromptSeq = 0;
  function injectPrompts(prompts){
    if (!Array.isArray(prompts)) return;
    for (let i = 0; i < prompts.length; i++){
      const item = prompts[i];
      if (!item || typeof item !== 'object') continue;
      const id = (typeof item.id === 'string' && item.id.trim()) ? item.id : ('injected-' + (++injectedPromptSeq));
      INJECTED_PROMPTS.set(id, {
        id,
        content: typeof item.content === 'string' ? item.content : String(item.content ?? ''),
        position: typeof item.position === 'string' ? item.position : 'in_chat',
        depth: typeof item.depth === 'number' && Number.isFinite(item.depth) ? item.depth : 0,
        role: (item.role === 'user' || item.role === 'assistant' || item.role === 'system') ? item.role : 'system',
        should_scan: Boolean(item.should_scan),
        filter: typeof item.filter === 'function' ? item.filter : null,
      });
    }
  }
  function uninjectPrompts(ids){
    if (!Array.isArray(ids)) return;
    for (let i = 0; i < ids.length; i++){
      INJECTED_PROMPTS.delete(String(ids[i]));
    }
  }
  async function resolveActiveInjectedPrompts(){
    const out = [];
    for (const entry of INJECTED_PROMPTS.values()){
      if (!entry || entry.position === 'none') continue;
      if (typeof entry.filter === 'function'){
        let keep = true;
        try { keep = Boolean(await entry.filter()); } catch (e) { reportScriptError('injectPrompts.filter', e); keep = false; }
        if (!keep) continue;
      }
      const content = typeof entry.content === 'string' ? entry.content.trim() : '';
      if (!content) continue;
      out.push({
        id: entry.id,
        content,
        position: entry.position,
        depth: entry.depth,
        role: entry.role,
        should_scan: entry.should_scan,
      });
    }
    return out;
  }
  function registerListener(evt, fn, mode, owner, id){
    const stop = () => eventRemoveListener(evt, fn);
    if (typeof fn !== 'function') return { stop };
    if (mode === 'first' || mode === 'last') stop();
    const list = LISTENERS.get(evt) || [];
    const priority = mode === 'first' ? -1 : mode === 'last' ? 1 : 0;
    const resolvedOwnerId = String(id || window.__TAVERN_CURRENT_SCRIPT_ID__ || '');
    const entry = { fn, invoke: ownedCallback(fn, owner, id), once: mode === 'once', priority, ownerId: resolvedOwnerId };
    if (!list.some(item => item.fn === fn)) {
      if (mode === 'first') {
        list.unshift(entry);
      } else if (mode === 'last') {
        list.push(entry);
      } else {
        const firstLastIdx = list.findIndex(item => item.priority > 0);
        if (firstLastIdx >= 0) list.splice(firstLastIdx, 0, entry);
        else list.push(entry);
      }
      LISTENERS.set(evt, list);
      const scriptId = id || getScriptId();
      const registry = window.__TAVERN_SCRIPT_REGISTRY__?.get(scriptId);
      const prefix = 'script_button::' + scriptId + '::';
      if (registry?.inferButtons && typeof evt === 'string' && evt.startsWith(prefix)) {
        const name = evt.slice(prefix.length);
        if (name && !registry.buttons.some(button => button.name === name)) setButtons(scriptId, [{ name, visible: true }], true);
      }
    }
    return { stop };
  }
  function eventOn(evt, fn){ return registerListener(evt, fn, 'on'); }
  function eventOnButton(name, fn){ return registerListener(getButtonEvent(name), fn, 'on'); }
  function eventMakeLast(evt, fn){ return registerListener(evt, fn, 'last'); }
  function eventMakeFirst(evt, fn){ return registerListener(evt, fn, 'first'); }
  function eventOnce(evt, fn){ return registerListener(evt, fn, 'once'); }
  function eventRemoveListener(evt, fn){
    const list = LISTENERS.get(evt) || [];
    LISTENERS.set(evt, list.filter(entry => entry.fn !== fn));
  }
  function eventClearEvent(evt, ownerId){
    const scopeOwner = ownerId !== undefined ? String(ownerId || '') : String(window.__TAVERN_CURRENT_SCRIPT_ID__ || '');
    if (!scopeOwner) {
      LISTENERS.delete(evt);
      return;
    }
    const list = LISTENERS.get(evt);
    if (!list) return;
    const kept = list.filter(entry => entry.ownerId !== scopeOwner);
    if (kept.length > 0) LISTENERS.set(evt, kept);
    else LISTENERS.delete(evt);
  }
  function eventClearListener(fn){
    if (typeof fn !== 'function') return;
    LISTENERS.forEach(function(list, evt){
      const next = list.filter(entry => entry.fn !== fn);
      if (next.length > 0) LISTENERS.set(evt, next);
      else LISTENERS.delete(evt);
    });
  }
  function eventClearAll(ownerId){
    const scopeOwner = ownerId !== undefined ? String(ownerId || '') : String(window.__TAVERN_CURRENT_SCRIPT_ID__ || '');
    if (!scopeOwner) {
      LISTENERS.clear();
      return;
    }
    LISTENERS.forEach(function(list, evt){
      const kept = list.filter(entry => entry.ownerId !== scopeOwner);
      if (kept.length > 0) LISTENERS.set(evt, kept);
      else LISTENERS.delete(evt);
    });
  }

  function normalizeVarPath(path){
    if (Array.isArray(path)) return path[0] === 'stat_data' ? path.slice(1) : path;
    const s = String(path || '').trim();
    if (s === 'stat_data') return '';
    return s.startsWith('stat_data.') ? s.slice('stat_data.'.length) : s;
  }
  function insertMissingDeep(target, src){
    if (!src || typeof src !== 'object') return target;
    Object.keys(src).forEach(function(k){
      if (reservedKey(k)) return;
      if (!(k in target) || target[k] === undefined) {
        target[k] = cloneDeep(src[k]);
      } else if (src[k] && typeof src[k] === 'object' && !Array.isArray(src[k]) && target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) {
        insertMissingDeep(target[k], src[k]);
      }
    });
    return target;
  }

  let LAST_SCOPED_REV = 0;
  const SCOPED_VARS = {
    global: cloneDeep(INITIAL_SCOPED_VARS.global || {}),
    preset: cloneDeep(INITIAL_SCOPED_VARS.preset || {}),
    character: cloneDeep(INITIAL_SCOPED_VARS.character || {}),
    chat: cloneDeep(INITIAL_SCOPED_VARS.chat || {}),
    script: Object.assign(Object.create(null), cloneDeep(INITIAL_SCOPED_VARS.script || {})),
  };
  function getScriptScopeBucket(scriptId){
    const key = String(scriptId || getScriptId() || '__default__');
    if (!Object.prototype.hasOwnProperty.call(SCOPED_VARS.script, key)) {
      SCOPED_VARS.script[key] = {};
    }
    return SCOPED_VARS.script[key];
  }
  function setScriptScopeBucket(scriptId, nextObj){
    const key = String(scriptId || getScriptId() || '__default__');
    SCOPED_VARS.script[key] = nextObj;
    return key;
  }
  function pushScopedVarUpdate(scope, data, scriptId){
    try {
      HOST_PARENT.postMessage({
        widgetId: WID,
        type: 'tavern:updateScopedVars',
        scope: scope,
        scriptId: scriptId,
        data: cloneDeep(data || {}),
      }, '*');
    } catch(e){}
    eventEmit('VARIABLES_UPDATED', STAT);
  }
  function resolveMessage(id){
    const host = helperHostChat();
    const rows = host || CHAT;
    const latest = id === undefined || id === null || id === '' || id === 'latest';
    const num = latest ? -1 : Number(id);
    const row = latest ? rows.findLast(r => !r.is_system)
      : Number.isInteger(num) && (num < 0 ? rows.at(num) : host ? rows[num] : rows.find(r => r.message_id === num));
    if (!row && !(latest && rows.length)) throw new RangeError('Message not found: ' + String(id ?? 'latest'));
    return { row, rows, fromHost: Boolean(host) };
  }
  function requireWritableMessage(option){
    if (option?.type !== 'message') return;
    const { row, rows, fromHost } = resolveMessage(option.message_id);
    const active = rows.findLast(r => !r.is_user && !r.is_system);
    if (!row || row !== active || (!fromHost && FIXED_STAT_FLOOR !== false && FIXED_STAT_FLOOR !== row.message_id)
        || ${opts.currentMessageId !== undefined && currentId < (opts.storyTurns?.at(-1)?.index ?? currentId)}) {
      throw new Error('Only the active assistant message can update MVU variables');
    }
    if (option.swipe_id !== undefined && option.swipe_id !== 'current' && option.swipe_id !== (row.swipe_id ?? 0)) {
      throw new Error('Only the current swipe can update MVU variables');
    }
  }
  function isScopeOption(val){
    return Boolean(val && typeof val === 'object' && !Array.isArray(val) && typeof val.type === 'string');
  }
  function readScopeTarget(option){
    if (!isScopeOption(option) || option.type === 'message') {
      if (isScopeOption(option) && option.type === 'message' && option.message_id !== undefined && option.message_id !== 'latest' && option.message_id !== -1 && option.message_id !== '-1') {
        const { row, fromHost } = resolveMessage(option.message_id);
        const vars = row ? (messageVariables(row, fromHost)[row.swipe_id ?? 0] ?? {}) : {};
        const sd = (vars && typeof vars === 'object' && vars.stat_data && typeof vars.stat_data === 'object') ? vars.stat_data : vars;
        return { kind: 'message', data: sd || {}, hasExplicitMessage: true, rawMessageVars: vars };
      }
      return { kind: 'message', data: STAT, hasExplicitMessage: false };
    }
    const t = option.type;
    if (t === 'script') {
      return { kind: 'script', scriptId: option.script_id, data: getScriptScopeBucket(option.script_id) };
    }
    if (t === 'chat' || t === 'global' || t === 'character' || t === 'preset') {
      return { kind: t, data: SCOPED_VARS[t] };
    }
    return { kind: 'chat', data: SCOPED_VARS.chat };
  }
  function writeScopeTarget(target, nextObj, option){
    const cleaned = cloneDeep(nextObj && typeof nextObj === 'object' ? nextObj : {});
    if (target.kind === 'message') {
      requireWritableMessage(option);
      const unwrapped = (cleaned.stat_data && typeof cleaned.stat_data === 'object') ? cleaned.stat_data : cleaned;
      if (Object.prototype.hasOwnProperty.call(unwrapped, 'stat_data')) {
        delete unwrapped.stat_data;
      }
      pushStatUpdate(unwrapped, undefined, option);
      return getVariables();
    }
    if (target.kind === 'script') {
      const resolvedKey = setScriptScopeBucket(target.scriptId, cleaned);
      pushScopedVarUpdate('script', cleaned, resolvedKey);
      return cloneDeep(cleaned);
    }
    SCOPED_VARS[target.kind] = cleaned;
    pushScopedVarUpdate(target.kind, cleaned, undefined);
    return cloneDeep(cleaned);
  }
  function getVariables(option){
    if (option?.type === 'message') {
      const { row, fromHost } = resolveMessage(option.message_id);
      if (!row) return {};
      const vars = messageVariables(row, fromHost)[row.swipe_id ?? 0];
      return vars ? cloneDeep(vars) : {};
    }
    const target = readScopeTarget(option);
    const snap = cloneDeep(target.data || {});
    if (target.kind === 'message') {
      return Object.assign({ stat_data: snap }, snap);
    }
    return snap;
  }
  function getAllVariables(){
    const statSnap = cloneDeep(STAT);
    return Object.assign(
      {},
      cloneDeep(SCOPED_VARS.global),
      cloneDeep(SCOPED_VARS.preset),
      cloneDeep(SCOPED_VARS.character),
      cloneDeep(SCOPED_VARS.chat),
      statSnap,
      { stat_data: statSnap },
    );
  }
  function getVariable(path, defOrOption, maybeDef){
    const hasOpt = isScopeOption(defOrOption);
    const target = hasOpt ? readScopeTarget(defOrOption) : readScopeTarget(undefined);
    const def = hasOpt ? maybeDef : defOrOption;
    const norm = target.kind === 'message' ? normalizeVarPath(path) : (Array.isArray(path) ? path : String(path || '').trim());
    if (!norm || (Array.isArray(norm) && norm.length === 0)) return cloneDeep(target.data || {});
    return getByPath(target.data || {}, norm, def);
  }
  function pushStatUpdate(nextStat, prevSnap = makeMvuSnapshot(STAT), option, notifyMvu = true){
    const cleaned = cloneDeep(nextStat || {});
    if (cleaned && typeof cleaned === 'object' && Object.prototype.hasOwnProperty.call(cleaned, 'stat_data')) {
      delete cleaned.stat_data;
    }
    STAT = cleaned;
    syncFloorVariables();
    const activeRow = helperHostChat()?.findLast(row => !row.is_user && !row.is_system);
    pendingHostWrite = activeRow ? { row: activeRow, swipe: activeRow.swipe_id ?? 0, stat: STAT } : null;
    LAST_PUSHED_STAT_JSON = canonicalJson(STAT);
    try {
      HOST_PARENT.postMessage({ widgetId: WID, type: 'tavern:updateStat', statData: STAT,
        scope: { ...statWriteScope(), messageVariables: option?.type === 'message' } }, '*');
    } catch(e){}
    eventEmit('VARIABLES_UPDATED', STAT);
    if (notifyMvu && mvuUpdateEndedDepth === 0) emitMvuEvent(MVU_EVENTS.VARIABLE_UPDATE_ENDED, makeMvuSnapshot(STAT), prevSnap);
  }
  function replaceVariables(next, option){
    const target = readScopeTarget(option);
    return writeScopeTarget(target, next || {}, option);
  }
  function insertVariables(patch, option){
    const target = readScopeTarget(option);
    const raw = (target.kind === 'message' && patch && typeof patch === 'object' && patch.stat_data && typeof patch.stat_data === 'object')
      ? patch.stat_data
      : (patch || {});
    const merged = insertMissingDeep(cloneDeep(target.data || {}), raw);
    return writeScopeTarget(target, merged, option);
  }
  function insertOrAssignVariables(patchOrPath, maybeValOrOption, maybeOption){
    if (typeof patchOrPath === 'string') {
      const target = readScopeTarget(maybeOption);
      const norm = target.kind === 'message' ? normalizeVarPath(patchOrPath) : patchOrPath.trim();
      const next = cloneDeep(target.data || {});
      if (!norm && maybeValOrOption && typeof maybeValOrOption === 'object') {
        return writeScopeTarget(target, maybeValOrOption, maybeOption);
      } else if (norm) {
        setByPath(next, norm, cloneDeep(maybeValOrOption));
        return writeScopeTarget(target, next, maybeOption);
      }
      return getVariables(maybeOption);
    }
    const target = readScopeTarget(maybeValOrOption);
    const raw = (target.kind === 'message' && patchOrPath && typeof patchOrPath === 'object' && patchOrPath.stat_data && typeof patchOrPath.stat_data === 'object')
      ? patchOrPath.stat_data
      : (patchOrPath || {});
    const merged = mergeDeep(cloneDeep(target.data || {}), raw);
    return writeScopeTarget(target, merged, maybeValOrOption);
  }
  function deleteVariable(path, option){
    const target = readScopeTarget(option);
    if (target.kind === 'message') requireWritableMessage(option);
    const norm = target.kind === 'message' ? normalizeVarPath(path) : (Array.isArray(path) ? path : String(path || '').trim());
    if (!norm || (Array.isArray(norm) && norm.length === 0)) {
      return { variables: getVariables(option), delete_occurred: false };
    }
    const next = cloneDeep(target.data || {});
    const occurred = unsetByPath(next, norm);
    if (occurred) writeScopeTarget(target, next, option);
    return { variables: getVariables(option), delete_occurred: occurred };
  }
  function updateVariablesWith(updater, option){
    const target = readScopeTarget(option);
    const prevSnap = cloneDeep(target.data || {});
    const prevJson = JSON.stringify(prevSnap);
    if (target.kind !== 'message') {
      const draft = cloneDeep(prevSnap);
      const slot = chatId;
      const finishScoped = (res) => {
        if (target.kind === 'chat' && (slot !== chatId || prevJson !== JSON.stringify(getVariables(option)))) {
          throw new Error('Chat variables changed while updating');
        }
        const nextObj = (res && typeof res === 'object') ? res : draft;
        return writeScopeTarget(target, nextObj, option);
      };
      try {
        const res = typeof updater === 'function' ? updater(draft) : draft;
        return res && typeof res.then === 'function' ? Promise.resolve(res).then(finishScoped) : finishScoped(res);
      } catch(e){
        reportScriptError('updateVariablesWith', e);
        return getVariables(option);
      }
    }
    requireWritableMessage(option);
    const originalScope = JSON.stringify(statWriteScope());
    const draft = Object.assign({ stat_data: cloneDeep(prevSnap) }, cloneDeep(prevSnap));
    const finish = (res) => {
      const targetObj = (res && typeof res === 'object') ? res : draft;
      const topClone = cloneDeep(targetObj);
      const sd = (targetObj.stat_data && typeof targetObj.stat_data === 'object') ? cloneDeep(targetObj.stat_data) : null;
      delete topClone.stat_data;
      const sdChanged = sd !== null && JSON.stringify(sd) !== prevJson;
      const nextStat = sdChanged || (sd && Object.keys(topClone).length === 0) ? sd : topClone;
      return writeScopeTarget(target, nextStat, option);
    };
    try {
      const res = typeof updater === 'function' ? updater(draft) : draft;
      if (res && typeof res.then === 'function') {
        return Promise.resolve(res).then((value) => {
          if (originalScope !== JSON.stringify(statWriteScope()) || prevJson !== JSON.stringify(STAT)) {
            throw new Error('MVU variables changed while the update was pending');
          }
          requireWritableMessage(option);
          return finish(value);
        });
      }
      return finish(res);
    } catch(e){
      reportScriptError('updateVariablesWith', e);
      return getVariables(option);
    }
  }

  function getCurrentMessageId(){
    const host = helperHostChat();
    if (host) {
      const idx = host.findIndex(r => !r.is_user && r.tavernTurnIndex === CURRENT_ID);
      if (idx >= 0) return idx;
    }
    return CURRENT_ID;
  }
  function getLastMessageId(){
    const chat = helperHostChat();
    return chat ? chat.length - 1 : LAST_MESSAGE_ID;
  }
  function parentContext(){
    try { return HOST_PARENT !== window ? HOST_PARENT.SillyTavern?.getContext?.(RUNTIME_SCOPE) : null; } catch { return null; }
  }
  // The host chat includes the greeting and both sides of each story turn.
  // Share the same 0-based sequence across both helper and floor same-origin iframes.
  function helperHostChat(){
    const hostMessages = parentContext()?.chat;
    return Array.isArray(hostMessages) ? hostMessages : null;
  }
  function messageVariables(row, fromHost){
    if (fromHost) {
      const variables = row.variables ?? row.swipes_data ?? (row.data ? { [row.swipe_id ?? 0]: row.data } : {});
      if (pendingHostWrite?.row === row && pendingHostWrite.swipe === (row.swipe_id ?? 0)) {
        return { ...variables, [pendingHostWrite.swipe]: { ...variables[pendingHostWrite.swipe], stat_data: pendingHostWrite.stat } };
      }
      return variables;
    }
    if (!row.data && !row.__pendingUser) {
      const saved = parentContext()?.chat?.find(r => r.tavernTurnIndex === row.message_id);
      if (saved?.variables) return saved.variables;
    }
    return row.data ? { [row.swipe_id ?? 0]: row.data } : {};
  }
  function contextChat(){
    const host = helperHostChat();
    if (host) return host;
    for (const row of CHAT) {
      row.swipe_id ??= 0;
      const variables = messageVariables(row, false);
      row.variables = (row.swipes ?? [row.message]).map((_, i) => variables[i] ?? {});
    }
    return CHAT;
  }
  function syncFloorVariables(){
    const floorId = FIXED_STAT_FLOOR === false ? LAST_MESSAGE_ID : FIXED_STAT_FLOOR;
    const row = CHAT.find(r => r.message_id === floorId && !r.is_user && !r.is_system);
    if (row) row.data = { stat_data: cloneDeep(STAT) };
  }
  function getChatMessages(range, options){
    const hostMessages = helperHostChat();
    const messages = hostMessages ? hostMessages.map((row, i) => ({
      ...row, message_id: i, role: row.is_user ? 'user' : row.is_system ? 'system' : 'assistant', message: row.mes,
    })) : CHAT;
    let selected = selectChatRange(messages, range);
    if (options?.role && options.role !== 'all') selected = selected.filter(row => row.role === options.role);
    if (options?.hide_state === 'hidden') selected = selected.filter(row => Boolean(row.is_hidden));
    else if (options?.hide_state === 'unhidden') selected = selected.filter(row => !row.is_hidden);
    return selected.map(row => {
      const swipe = row.swipe_id ?? 0;
      const swipes = row.swipes ?? [row.message];
      const variables = messageVariables(hostMessages?.[row.message_id] ?? row, Boolean(hostMessages));
      const swipesData = swipes.map((_, i) => variables[i] ?? {});
      return cloneDeep({ extra: {}, ...row, data: swipesData[swipe] ?? {}, swipe_id: swipe, swipes, swipes_data: swipesData });
    });
  }
  function selectChatRange(messages, range){
    if (range === undefined || range === null || range === '') {
      return messages;
    }
    const tail = () => (messages.length > 0 ? [messages[messages.length - 1]] : []);
    let raw = String(range).trim();
    if (raw === '-1') return tail();
    const currentMsgId = getCurrentMessageId();
    // A bare currentMessageId macro must keep the "fall back to the newest floor" behaviour,
    // so it is resolved before generic macro substitution.
    if (raw === '{{currentMessageId}}') {
      const cur = messages.find(function(m){ return m.message_id === currentMsgId; });
      return cur ? [cur] : tail();
    }
    // SillyTavern ranges routinely embed macros, e.g. '0-{{lastMessageId}}' or '{{n}}-{{lastMessageId}}'.
    // Resolve them first so the numeric patterns below actually match instead of falling back to "all".
    if (raw.indexOf('{{') >= 0) {
      raw = raw.replace(/\\{\\{\\s*([^{}]+?)\\s*\\}\\}/g, function(full, key){
        const name = String(key).toLowerCase();
        if (name === 'lastmessageid') return String(messages.length > 0 ? messages[messages.length - 1].message_id : -1);
        if (name === 'currentmessageid') return String(currentMsgId);
        return full;
      }).trim();
    }
    if (raw.indexOf('{{') >= 0) return messages;
    if (raw === '-1') return tail();
    const asMessageId = value => value < 0 ? messages.at(value)?.message_id : value;
    const sliceByRange = function(startValue, endValue){
      const start = asMessageId(startValue);
      const end = asMessageId(endValue);
      if (start === undefined || end === undefined || start > end) return [];
      return messages.filter(function(m){ return m.message_id >= start && m.message_id <= end; });
    };
    const rangeMatch = raw.match(/^(-?\\d+)\\s*-\\s*(-?\\d+)$/);
    if (rangeMatch) {
      return sliceByRange(Number(rangeMatch[1]), Number(rangeMatch[2]));
    }
    // Open-ended ranges such as '0-' or '-5-' run through the newest floor.
    const openEndMatch = raw.match(/^(-?\\d+)\\s*-\\s*$/);
    if (openEndMatch) {
      const lastId = messages.length > 0 ? messages[messages.length - 1].message_id : undefined;
      if (lastId === undefined) return [];
      return sliceByRange(Number(openEndMatch[1]), lastId);
    }
    const num = Number(raw);
    if (!Number.isNaN(num)) {
      if (num < 0) {
        const idx = messages.length + num;
        return idx >= 0 && idx < messages.length ? [messages[idx]] : [];
      }
      const found = messages.find(function(m){ return m.message_id === num; });
      return found ? [found] : [];
    }
    return messages;
  }

  // Floor text/hide/swipe edits and floor creation/deletion live in the host: the true chat is
  // derived from the JSONL story log, never from sandbox memory. This bridge mirrors the
  // worldbook request/response pattern so scripts still get a promise they can await.
  function requestMessageMutation(ops){
    if (!Array.isArray(ops) || ops.length === 0) return Promise.resolve([]);
    // The prose beautifier runs in an isolated (cross-origin) iframe with no host bridge; fail fast
    // instead of leaving the script waiting on the 15s fallback timer.
    if (${Boolean(opts.liteProseMode)}) {
      console.warn('[TavernHelper] 正文美化沙箱不支持楼层写回，请改在卡片脚本中调用。');
      return Promise.resolve(ops.map(function(){ return { ok: false, reason: 'no-host' }; }));
    }
    if (!HOST_PARENT || HOST_PARENT === window) {
      console.warn('[TavernHelper] 楼层写回不可用：当前 iframe 没有宿主桥接。');
      return Promise.resolve(ops.map(function(){ return { ok: false, reason: 'no-host' }; }));
    }
    return new Promise(function(resolve){
      const reqId = 'msg-' + (++msgReqSeq) + '-' + Date.now();
      // Never reject: a timeout in a decorative iframe must not break the card script.
      const timer = setTimeout(function(){
        PENDING_MSG_REQS.delete(reqId);
        console.warn('[TavernHelper] 楼层写回超时，宿主未响应。');
        resolve(ops.map(function(){ return { ok: false, reason: 'timeout' }; }));
      }, 15000);
      PENDING_MSG_REQS.set(reqId, {
        resolve: function(results){
          clearTimeout(timer);
          PENDING_MSG_REQS.delete(reqId);
          resolve(Array.isArray(results) ? results : []);
        },
      });
      try {
        HOST_PARENT.postMessage({ widgetId: WID, type: 'tavern:mutateMessages', requestId: reqId, ops: ops }, '*');
      } catch(e){
        clearTimeout(timer);
        PENDING_MSG_REQS.delete(reqId);
        console.warn('[TavernHelper] 楼层写回不可用：' + String(e));
        resolve(ops.map(function(){ return { ok: false, reason: 'no-host' }; }));
      }
    });
  }

  function setChatMessages(messages, options){
    const ops = [];
    if (Array.isArray(messages)) {
      // Check the entire batch before sending even a greeting selection or a stat write.
      for (const item of messages) {
        if (!item || (!item.data?.stat_data && !Array.isArray(item.swipes_data))) continue;
        requireWritableMessage({ type: 'message', message_id: item.message_id, swipe_id: item.swipe_id });
        if (Array.isArray(item.swipes_data)) {
          const { row, fromHost } = resolveMessage(item.message_id);
          const vars = messageVariables(row, fromHost);
          if (item.swipes_data.some((data, i) => i !== (row.swipe_id ?? 0) && JSON.stringify(data ?? {}) !== JSON.stringify(vars[i] ?? {}))) {
            throw new Error('Only the current swipe can update MVU variables');
          }
        }
      }
      for (let i = 0; i < messages.length; i++){
        const item = messages[i];
        if (!item || typeof item !== 'object') continue;
        const hasVariables = item.data?.stat_data !== undefined || Array.isArray(item.swipes_data);
        if (item.message_id === 0 && typeof item.swipe_id === 'number' && !hasVariables) {
          try {
            HOST_PARENT.postMessage({ widgetId: WID, type: 'tavern:selectGreeting', index: item.swipe_id }, '*');
          } catch(e){}
        }
        let data = item.data;
        if (Array.isArray(item.swipes_data)) {
          const { row, fromHost } = resolveMessage(item.message_id);
          const swipe = row.swipe_id ?? 0;
          const before = messageVariables(row, fromHost)[swipe] ?? {};
          const supplied = item.swipes_data[swipe];
          if (supplied && (!data || JSON.stringify(supplied) !== JSON.stringify(before))) data = supplied;
        }
        if (data?.stat_data && typeof data.stat_data === 'object') {
          replaceVariables(data.stat_data, { type: 'message', message_id: item.message_id, swipe_id: item.swipe_id });
        }
        if (typeof item.message !== 'string' || item.message_id === undefined || item.message_id === null) continue;
        let current;
        let resolvedId;
        try {
          const resolved = resolveMessage(item.message_id);
          const vars = messageVariables(resolved.row, resolved.fromHost)[resolved.row.swipe_id ?? 0] ?? {};
          current = typeof resolved.row.mes === 'string' ? resolved.row.mes : (typeof resolved.row.message === 'string' ? resolved.row.message : String(vars.message ?? ''));
          resolvedId = resolved.fromHost ? resolved.rows.indexOf(resolved.row) : resolved.row.message_id;
        } catch(e){
          continue;
        }
        if (typeof resolvedId !== 'number' || !Number.isInteger(resolvedId) || resolvedId < 0) continue;
        if (item.message !== current) {
          ops.push({ kind: 'edit', message_id: resolvedId, message: item.message });
        }
      }
    }
    if (ops.length === 0) return Promise.resolve();
    return requestMessageMutation(ops).then(function(results){
      warnMutationFailures('setChatMessages', results);
      return undefined;
    });
  }

  function warnMutationFailures(label, results){
    if (!Array.isArray(results)) return;
    for (let i = 0; i < results.length; i++){
      const res = results[i];
      if (res && res.ok === false && res.reason && res.reason !== 'timeout' && res.reason !== 'no-host') {
        console.warn('[TavernHelper] ' + label + ' 未生效：' + res.reason);
      }
    }
  }

  function createChatMessages(messages, options){
    const ops = [];
    if (Array.isArray(messages)) {
      for (const item of messages) {
        if (!item || typeof item !== 'object') continue;
        if (typeof item.message !== 'string') continue;
        const role = item.role === 'user' ? 'user' : item.role === 'assistant' ? 'assistant' : 'system';
        if (role === 'user') STAGED_INPUT = item.message;
        ops.push({ kind: 'create', role: role, message: item.message });
      }
    }
    if (ops.length === 0) return Promise.resolve();
    return requestMessageMutation(ops).then(function(results){
      warnMutationFailures('createChatMessages', results);
      return undefined;
    });
  }

  function deleteChatMessages(ids, options){
    const list = (Array.isArray(ids) ? ids : [ids])
      .map(function(value){
        const num = Number(value);
        if (!Number.isInteger(num)) return NaN;
        if (num < 0) {
          try {
            const resolved = resolveMessage(num);
            return resolved.fromHost ? resolved.rows.indexOf(resolved.row) : resolved.row.message_id;
          } catch(e) {
            return num;
          }
        }
        return num;
      })
      .filter(function(value){ return Number.isInteger(value); });
    if (list.length === 0) return Promise.resolve();
    return requestMessageMutation([{ kind: 'delete', message_ids: list }]).then(function(results){
      warnMutationFailures('deleteChatMessages', results);
      return undefined;
    });
  }

  function rotateChatMessages(){
    console.warn('[TavernHelper] rotateChatMessages 未支持：TavernInAGY 的楼层顺序由 JSONL 故事日志决定。');
    return Promise.resolve();
  }

  function substitudeMacros(text){
    const raw = String(text ?? '');
    const lastMsg = CHAT.length > 0 ? String(CHAT[CHAT.length - 1].message || '') : '';
    return raw.replace(/\\{\\{([^{}]+)\\}\\}/g, function(full, inner){
      const key = String(inner || '').trim();
      const lower = key.toLowerCase();
      if (lower === 'char') return CHAR;
      if (lower === 'user') return USER;
      if (lower === 'lastmessageid') return String(getLastMessageId());
      if (lower === 'currentmessageid') return String(CURRENT_ID);
      if (lower === 'lastmessage' || lower === 'lastcharmessage') return lastMsg;
      if (lower === 'newline') return '\\n';
      const getVarMatch = key.match(/^(?:getvar|getglobalvar|get_message_variable|get_chat_variable)::(.*)$/i);
      if (getVarMatch) {
        const val = getVariable(getVarMatch[1].trim(), '');
        if (val === undefined || val === null) return '';
        return typeof val === 'object' ? JSON.stringify(val) : String(val);
      }
      return full;
    });
  }
  const substituteMacros = substitudeMacros;

  function splitSlashPipeline(raw){
    const segments = [];
    let buf = '';
    let quote = '';
    let piped = false;
    for (let i = 0; i < raw.length; i++){
      const ch = raw[i];
      if (quote) {
        if (ch === '\\\\' && i + 1 < raw.length) {
          buf += ch + raw[++i];
          continue;
        }
        if (ch === quote) quote = '';
        buf += ch;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        buf += ch;
        continue;
      }
      if (ch === '|') {
        const isDouble = raw[i + 1] === '|';
        const trimmed = buf.trim();
        if (trimmed) segments.push({ text: trimmed, piped: piped });
        buf = '';
        piped = !isDouble;
        if (isDouble) i++;
        continue;
      }
      buf += ch;
    }
    const tail = buf.trim();
    if (tail) segments.push({ text: tail, piped: piped });
    return segments;
  }
  function parseSlashArgs(rest){
    const named = Object.create(null);
    let idx = 0;
    const len = rest.length;
    while (idx < len) {
      while (idx < len && /\\s/.test(rest[idx])) idx++;
      if (idx >= len) break;
      const m = rest.slice(idx).match(/^([a-zA-Z_][a-zA-Z0-9_-]*)=/);
      if (!m) break;
      const key = m[1].toLowerCase();
      idx += m[0].length;
      let val = '';
      if (idx < len && (rest[idx] === '"' || rest[idx] === "'")) {
        const q = rest[idx++];
        while (idx < len && rest[idx] !== q) {
          if (rest[idx] === '\\\\' && idx + 1 < len) {
            val += rest[idx + 1];
            idx += 2;
          } else {
            val += rest[idx++];
          }
        }
        if (idx < len && rest[idx] === q) idx++;
      } else {
        const start = idx;
        while (idx < len && !/\\s/.test(rest[idx])) idx++;
        val = rest.slice(start, idx);
      }
      named[key] = val;
    }
    while (idx < len && /\\s/.test(rest[idx])) idx++;
    const rawPos = rest.slice(idx).trim();
    const hasPositional = rawPos.length > 0;
    let positional = rawPos;
    if ((positional.startsWith('"') && positional.endsWith('"')) || (positional.startsWith("'") && positional.endsWith("'"))) {
      if (positional.length >= 2) positional = positional.slice(1, -1);
    }
    return { named: named, positional: positional, hasPositional: hasPositional };
  }
  function readWorldbookEntryField(entry, fieldName){
    const f = String(fieldName || 'content').toLowerCase();
    if (f === 'content') return typeof entry.content === 'string' ? entry.content : '';
    if (f === 'comment' || f === 'name') return String(entry.comment ?? entry.name ?? '');
    if (f === 'key' || f === 'keys') return Array.isArray(entry.keys) ? entry.keys.join(', ') : String(entry.keys ?? '');
    if (f === 'keysecondary' || f === 'secondary_keys') return Array.isArray(entry.secondary_keys) ? entry.secondary_keys.join(', ') : '';
    if (f === 'disable' || f === 'disabled') return String(Boolean(entry.disable ?? !entry.enabled));
    if (f === 'enabled') return String(Boolean(entry.enabled ?? !entry.disable));
    if (f === 'constant') return String(Boolean(entry.constant));
    if (f === 'selective') return String(Boolean(entry.selective));
    if (f === 'order') return String(entry.order ?? 100);
    if (f === 'depth') return String(entry.depth ?? 4);
    if (f === 'position') return String(entry.position ?? '');
    if (f === 'uid') return String(entry.uid ?? '');
    const v = entry[fieldName] !== undefined ? entry[fieldName] : entry[f];
    if (v === undefined || v === null) return '';
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  }
  function writeWorldbookEntryField(entry, fieldName, rawValue){
    const f = String(fieldName || 'content').toLowerCase();
    const s = String(rawValue ?? '');
    const toBool = function(x){
      const low = String(x).trim().toLowerCase();
      return low === 'true' || low === '1' || low === 'yes' || low === 'on';
    };
    if (f === 'content') { entry.content = s; return s; }
    if (f === 'comment' || f === 'name') { entry.comment = s; entry.name = s; return s; }
    if (f === 'key' || f === 'keys') {
      const arr = s ? s.split(',').map(function(k){ return k.trim(); }).filter(Boolean) : [];
      entry.keys = arr;
      if (entry.strategy && typeof entry.strategy === 'object') entry.strategy.keys = arr;
      return arr.join(', ');
    }
    if (f === 'keysecondary' || f === 'secondary_keys') {
      const arr = s ? s.split(',').map(function(k){ return k.trim(); }).filter(Boolean) : [];
      entry.secondary_keys = arr;
      if (entry.strategy && entry.strategy.keys_secondary) entry.strategy.keys_secondary.keys = arr;
      return arr.join(', ');
    }
    if (f === 'disable' || f === 'disabled') {
      const b = toBool(s);
      entry.disable = b;
      entry.enabled = !b;
      return String(b);
    }
    if (f === 'enabled') {
      const b = toBool(s);
      entry.enabled = b;
      entry.disable = !b;
      return String(b);
    }
    if (f === 'constant') {
      const b = toBool(s);
      entry.constant = b;
      entry.selective = !b;
      if (entry.strategy && typeof entry.strategy === 'object') entry.strategy.type = b ? 'constant' : 'selective';
      return String(b);
    }
    if (f === 'selective') {
      const b = toBool(s);
      entry.selective = b;
      return String(b);
    }
    if (f === 'order' || f === 'depth') {
      const num = Number(s);
      if (!Number.isNaN(num)) entry[f] = num;
      return String(entry[f]);
    }
    entry[fieldName] = s;
    return s;
  }

  async function triggerSlash(cmd){
    const raw = String(cmd || '').trim();
    if (!raw) return '';
    const segments = splitSlashPipeline(raw);
    let lastResult = '';
    const forwarded = [];
    let hasSendCommand = false;
    for (let i = 0; i < segments.length; i++){
      const seg = segments[i];
      const part = seg.text.replace(/\\{\\{pipe\\}\\}/gi, lastResult);
      const setVarNamed = part.match(/^\\/setvar\\s+key=([^\\s]+)\\s+([\\s\\S]+)$/i);
      const setVarSimple = !setVarNamed && part.match(/^\\/setvar\\s+([^\\s=]+)\\s+([\\s\\S]+)$/i);
      if (setVarNamed || setVarSimple) {
        const m = setVarNamed || setVarSimple;
        const k = m[1].replace(/^["']|["']$/g, '');
        const vRaw = substitudeMacros(m[2].trim());
        const num = Number(vRaw);
        const val = (vRaw !== '' && !Number.isNaN(num) && /^-?\\d+(?:\\.\\d+)?$/.test(vRaw)) ? num : vRaw;
        insertOrAssignVariables(k, val);
        lastResult = String(val);
        continue;
      }
      const addVarMatch = part.match(/^\\/addvar\\s+(?:key=)?([^\\s]+)\\s+([\\s\\S]+)$/i);
      if (addVarMatch) {
        const k = addVarMatch[1].replace(/^["']|["']$/g, '');
        const delta = Number(substitudeMacros(addVarMatch[2].trim()));
        const prev = Number(getVariable(k, 0)) || 0;
        const nextVal = Number.isNaN(delta) ? prev : prev + delta;
        insertOrAssignVariables(k, nextVal);
        lastResult = String(nextVal);
        continue;
      }
      const getVarMatch = part.match(/^\\/getvar\\s+(?:key=)?([^\\s]+)$/i);
      if (getVarMatch) {
        const k = getVarMatch[1].replace(/^["']|["']$/g, '');
        const val = getVariable(k, '');
        lastResult = val == null ? '' : (typeof val === 'object' ? JSON.stringify(val) : String(val));
        continue;
      }
      const echoMatch = part.match(/^\\/echo(?:\\s+([\\s\\S]+))?$/i);
      if (echoMatch) {
        const msgText = substitudeMacros((echoMatch[1] !== undefined ? echoMatch[1].trim() : (seg.piped ? lastResult : '')));
        if (window.toastr && typeof window.toastr.info === 'function') window.toastr.info(msgText);
        lastResult = msgText;
        continue;
      }
      if (/^\\/(?:getcharbook|getchatbook)\\b/i.test(part)) {
        lastResult = resolveWorldbookName('');
        continue;
      }
      const findEntryMatch = part.match(/^\\/findentry(?:\\s+([\\s\\S]*))?$/i);
      if (findEntryMatch) {
        const parsed = parseSlashArgs(substitudeMacros(findEntryMatch[1] || ''));
        const book = resolveWorldbookName(parsed.named.file || parsed.named.book || '');
        const field = (parsed.named.field || 'comment').toLowerCase();
        const fuzzy = String(parsed.named.fuzzy || '').toLowerCase() === 'true';
        const query = (parsed.positional || (seg.piped ? lastResult : '')).trim();
        try {
          const entries = await getWorldbook(book);
          const qLow = query.toLowerCase();
          const hit = entries.find(function(e){
            if (field === 'key' || field === 'keys') {
              const arr = Array.isArray(e.keys) ? e.keys : [];
              return arr.some(function(k){
                const kl = String(k).toLowerCase();
                return fuzzy ? kl.includes(qLow) : kl === qLow;
              });
            }
            const v = readWorldbookEntryField(e, field);
            return fuzzy ? v.toLowerCase().includes(qLow) : v === query || v.toLowerCase() === qLow;
          });
          lastResult = hit ? String(hit.uid) : '';
        } catch {
          lastResult = '';
        }
        continue;
      }
      const getEntryMatch = part.match(/^\\/getentryfield(?:\\s+([\\s\\S]*))?$/i);
      if (getEntryMatch) {
        const parsed = parseSlashArgs(substitudeMacros(getEntryMatch[1] || ''));
        const book = resolveWorldbookName(parsed.named.file || parsed.named.book || '');
        const field = parsed.named.field || 'content';
        const uid = String(parsed.named.uid || parsed.positional || (seg.piped ? lastResult : '')).trim();
        try {
          const entries = await getWorldbook(book);
          const hit = entries.find(function(e){ return String(e.uid) === uid; });
          lastResult = hit ? readWorldbookEntryField(hit, field) : '';
        } catch {
          lastResult = '';
        }
        continue;
      }
      const setEntryMatch = part.match(/^\\/setentryfield(?:\\s+([\\s\\S]*))?$/i);
      if (setEntryMatch) {
        const usedPipeMacro = /\\{\\{pipe\\}\\}/i.test(seg.text);
        const parsed = parseSlashArgs(substitudeMacros(setEntryMatch[1] || ''));
        const book = resolveWorldbookName(parsed.named.file || parsed.named.book || '');
        const field = parsed.named.field || 'content';
        let uid = parsed.named.uid ? String(parsed.named.uid).trim() : '';
        const hasExplicitVal = parsed.named.value !== undefined || parsed.hasPositional;
        let value = parsed.named.value !== undefined ? parsed.named.value : parsed.positional;
        if (!uid && value) {
          const splitUid = value.match(/^([^\\s]+)(?:\\s+([\\s\\S]*))?$/);
          if (splitUid) {
            uid = splitUid[1];
            value = splitUid[2] !== undefined ? splitUid[2] : (seg.piped && !usedPipeMacro ? lastResult : '');
          }
        } else if (!hasExplicitVal && seg.piped && !usedPipeMacro) {
          value = lastResult;
        }
        try {
          const entries = await getWorldbook(book);
          const hit = entries.find(function(e){ return String(e.uid) === uid; });
          if (hit) {
            lastResult = writeWorldbookEntryField(hit, field, value);
            await replaceWorldbook(book, entries);
          } else {
            lastResult = '';
          }
        } catch {
          lastResult = '';
        }
        continue;
      }
      const createEntryMatch = part.match(/^\\/createentry(?:\\s+([\\s\\S]*))?$/i);
      if (createEntryMatch) {
        const parsed = parseSlashArgs(substitudeMacros(createEntryMatch[1] || ''));
        const book = resolveWorldbookName(parsed.named.file || parsed.named.book || '');
        const keyStr = parsed.named.key || parsed.named.keys || '';
        const keysArr = keyStr ? keyStr.split(',').map(function(k){ return k.trim(); }).filter(Boolean) : [];
        const comment = parsed.named.comment || parsed.named.name || keysArr[0] || '';
        const content = parsed.positional || (seg.piped ? lastResult : '');
        try {
          const res = await createWorldbookEntries(book, [{ name: comment, comment: comment, keys: keysArr, content: content }]);
          lastResult = res && res.new_entries && res.new_entries[0] ? String(res.new_entries[0].uid) : '';
        } catch {
          lastResult = '';
        }
        continue;
      }
      const setInputMatch = part.match(/^\\/setinput\\s+([\\s\\S]+)$/i);
      if (setInputMatch) STAGED_INPUT = substitudeMacros(setInputMatch[1].trim());
      if (/^\\/(?:send|sendas)\\b/i.test(part)) {
        hasSendCommand = true;
      } else if (/^\\/trigger\\b/i.test(part) && hasSendCommand) {
        // Our /send already triggers generation; swallow trailing /trigger in the same chain cleanly.
        continue;
      } else if (/^\\/trigger\\b/i.test(part)) {
        // SillyTavern's /trigger sends whatever is currently in the composer. Card scripts almost
        // always reach here right after createChatMessages() or /setinput, so replay that text.
        const staged = String(STAGED_INPUT || '');
        if (!staged.trim()) {
          console.warn('[TavernSlash] /trigger 需要先用 createChatMessages 或 /setinput 提供输入文本。');
          continue;
        }
        const waitForReply = /\\bawait\\s*=\\s*true\\b/i.test(part);
        if (waitForReply) console.warn('[TavernSlash] /trigger await=true 暂无法等待生成结束，已按非等待方式发送。');
        // A preceding /setinput would win the host's first-match dispatch, so fold it into this send.
        for (let f = forwarded.length - 1; f >= 0; f--){
          if (/^\\/setinput\\b/i.test(forwarded[f])) forwarded.splice(f, 1);
        }
        forwarded.push('/send ' + staged);
        STAGED_INPUT = '';
        hasSendCommand = true;
        continue;
      }
      if (part.startsWith('/') && !/^\\/(?:send|sendas|setinput|swipes-go|trigger)\\b/i.test(part)) {
        console.warn('[TavernSlash] Unsupported slash command:', part);
      }
      forwarded.push(part);
    }
    if (forwarded.length > 0) {
      try {
        HOST_PARENT.postMessage({ widgetId: WID, type: 'tavern:slash', cmd: forwarded.join(' || ') }, '*');
      } catch(e){}
    }
    return lastResult;
  }
  function parseSandboxRegex(rawPattern){
    if (!rawPattern) return null;
    const trimmed = String(rawPattern).trim();
    if (!trimmed) return null;
    const m = trimmed.match(/^\\/([\\s\\S]+)\\/([gimsuyd]*)$/);
    try {
      return m ? new RegExp(m[1], m[2]) : new RegExp(trimmed, 'g');
    } catch {
      return null;
    }
  }
  const regex_placement = {
    MD_DISPLAY: 0,
    USER_INPUT: 1,
    AI_OUTPUT: 2,
    SLASH_COMMAND: 3,
    WORLD_INFO: 5,
    REASONING: 6,
  };
  function resolveRegexPlacement(placement){
    if (typeof placement === 'number' && !Number.isNaN(placement)) return placement;
    if (typeof placement === 'string') {
      const k = placement.trim().toUpperCase();
      if (Object.prototype.hasOwnProperty.call(regex_placement, k)) return regex_placement[k];
      const num = Number(k);
      if (!Number.isNaN(num)) return num;
    }
    return regex_placement.AI_OUTPUT;
  }
  function escapeRegExpLiteral(text){
    return String(text).replace(/[.*+?^$()|[\\]\\\\{}]/g, '\\\\$&');
  }
  function applyTrimStrings(text, trims){
    let val = String(text ?? '');
    for (let t = 0; t < trims.length; t++){
      if (trims[t]) val = val.split(trims[t]).join('');
    }
    return val;
  }
  function formatAsTavernRegexedString(str, placement, viewOrOption, maybeOption){
    let out = String(str ?? '');
    if (!out || !Array.isArray(REGEX_SCRIPTS) || REGEX_SCRIPTS.length === 0) return out;
    const targetPlacement = resolveRegexPlacement(placement);
    const option = (typeof viewOrOption === 'object' && viewOrOption !== null)
      ? viewOrOption
      : (typeof maybeOption === 'object' && maybeOption !== null ? maybeOption : {});
    const isPrompt = typeof viewOrOption === 'string'
      ? viewOrOption.trim().toLowerCase() === 'prompt'
      : Boolean(option.is_prompt);
    const hasDepth = typeof option.depth === 'number' && Number.isFinite(option.depth);
    const depth = hasDepth ? option.depth : null;
    for (let i = 0; i < REGEX_SCRIPTS.length; i++){
      const sc = REGEX_SCRIPTS[i];
      if (!sc || sc.disabled || !sc.findRegex) continue;
      if (sc.strictPlacement && (!Array.isArray(sc.placement) || sc.placement.length === 0)) continue;
      if (Array.isArray(sc.placement) && sc.placement.length > 0 && sc.placement.indexOf(targetPlacement) === -1) continue;
      if (!isPrompt && sc.promptOnly && !sc.markdownOnly) continue;
      if (isPrompt && sc.markdownOnly && !sc.promptOnly) continue;
      if (hasDepth && typeof sc.minDepth === 'number' && depth < sc.minDepth) continue;
      if (hasDepth && typeof sc.maxDepth === 'number' && depth > sc.maxDepth) continue;
      let patternStr = String(sc.findRegex);
      if (sc.substituteRegex === 1) {
        patternStr = substitudeMacros(patternStr);
      } else if (sc.substituteRegex === 2) {
        patternStr = patternStr.replace(/\\{\\{[^{}]+\\}\\}/g, function(m){ return escapeRegExpLiteral(substitudeMacros(m)); });
      }
      const re = parseSandboxRegex(patternStr);
      if (!re) continue;
      // Expand macros in template BEFORE interpolating matched prose so prose {{...}} stays untouched
      const rawReplace = substitudeMacros(String(sc.replaceString ?? ''));
      const trims = Array.isArray(sc.trimStrings) ? sc.trimStrings : [];
      try {
        out = out.replace(re, function(){
          const args = Array.prototype.slice.call(arguments);
          const matched = applyTrimStrings(args[0], trims);
          const maybeGroups = args[args.length - 1];
          const namedGroups = (maybeGroups && typeof maybeGroups === 'object' && !Array.isArray(maybeGroups)) ? maybeGroups : null;
          let rep = rawReplace.split('{{match}}').join(matched);
          rep = rep.replace(/\\$(\\$|&|<([^>]+)>|(\\d+))/g, function(full, token, groupName, gIdx){
            if (token === '$') return '$';
            if (token === '&') return matched;
            if (groupName !== undefined) {
              const gVal = namedGroups && typeof namedGroups[groupName] === 'string' ? namedGroups[groupName] : '';
              return applyTrimStrings(gVal, trims);
            }
            const idx = Number(gIdx);
            if (idx === 0) return matched;
            const val = args[idx];
            return typeof val === 'string' ? applyTrimStrings(val, trims) : '';
          });
          return rep;
        });
      } catch(e){
        reportScriptError('formatAsTavernRegexedString', e);
      }
    }
    return out;
  }

  function resolveWorldbookName(name){
    const target = String(name || '').trim();
    if (target) return target;
    if (CHAR_WORLDBOOK_NAME) return CHAR_WORLDBOOK_NAME;
    return WORLDBOOK_NAMES.length > 0 ? WORLDBOOK_NAMES[0] : '';
  }
  function normalizeWorldbookEntryInput(raw, fallbackUid){
    const obj = (raw && typeof raw === 'object') ? cloneDeep(raw) : {};
    const uid = obj.uid !== undefined && obj.uid !== null && String(obj.uid) !== '' ? obj.uid : String(fallbackUid);
    const name = typeof obj.name === 'string' ? obj.name : (typeof obj.comment === 'string' ? obj.comment : '');
    const comment = typeof obj.comment === 'string' ? obj.comment : name;
    const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : (typeof obj.disable === 'boolean' ? !obj.disable : true);
    const stratKeys = obj.strategy && Array.isArray(obj.strategy.keys) ? obj.strategy.keys : null;
    const keys = Array.isArray(obj.keys) ? obj.keys.map(String) : (stratKeys ? stratKeys.map(String) : []);
    const stratSec = obj.strategy && obj.strategy.keys_secondary && Array.isArray(obj.strategy.keys_secondary.keys) ? obj.strategy.keys_secondary.keys : null;
    const secondaryKeys = Array.isArray(obj.secondary_keys) ? obj.secondary_keys.map(String) : (stratSec ? stratSec.map(String) : []);
    const constant = typeof obj.constant === 'boolean' ? obj.constant : (obj.strategy && obj.strategy.type === 'constant');
    return Object.assign({}, obj, {
      uid: uid,
      name: name,
      comment: comment,
      enabled: enabled,
      disable: !enabled,
      content: typeof obj.content === 'string' ? obj.content : '',
      keys: keys,
      secondary_keys: secondaryKeys,
      constant: Boolean(constant),
      selective: obj.selective !== undefined ? Boolean(obj.selective) : !constant,
      order: typeof obj.order === 'number' ? obj.order : 100,
      strategy: Object.assign({ type: constant ? 'constant' : 'selective', keys: keys, keys_secondary: { logic: 'and_any', keys: secondaryKeys } }, obj.strategy || {}),
    });
  }
  function getWorldbookNames(){
    return WORLDBOOK_NAMES.slice();
  }
  function getCharWorldbookNames(){
    const primary = CHAR_WORLDBOOK_NAME || null;
    const additional = WORLDBOOK_NAMES.filter(function(n){ return n !== primary; });
    return { primary: primary, additional: additional };
  }
  function getCharLorebooks(){
    return getCharWorldbookNames();
  }
  function getLorebookSettings(){
    return {
      selected_global_lorebooks: WORLDBOOK_NAMES.slice(),
      scan_depth: 4,
      context_percentage: 25,
      budget_cap: 0,
      min_activations: 0,
      max_depth: 0,
      max_recursion_steps: 2,
      insertion_strategy: 'character_first',
      include_names: true,
      recursive: true,
      case_sensitive: false,
      match_whole_words: false,
      use_group_scoring: false,
      overflow_alert: false,
    };
  }
  function getTavernHelperVersion(){
    return '4.12.2';
  }
  function getTavernVersion(){
    return '1.12.14';
  }
  function getWorldbook(name){
    const target = resolveWorldbookName(name);
    if (!target) return Promise.reject(new Error('Worldbook name is empty'));
    if (WORLDBOOK_CACHE.has(target)) {
      return Promise.resolve(cloneDeep(WORLDBOOK_CACHE.get(target)));
    }
    if (!HOST_PARENT || HOST_PARENT === window) {
      return Promise.reject(new Error('Worldbook host bridge unavailable: ' + target));
    }
    return new Promise(function(resolve, reject){
      const reqId = 'wb-' + (++wbReqSeq) + '-' + Date.now();
      const timer = setTimeout(function(){
        PENDING_WB_REQS.delete(reqId);
        reject(new Error('Timed out loading worldbook: ' + target));
      }, 12000);
      PENDING_WB_REQS.set(reqId, {
        bookName: target,
        resolve: function(entries, found){
          clearTimeout(timer);
          if (found && Array.isArray(entries)) {
            WORLDBOOK_CACHE.set(target, cloneDeep(entries));
            resolve(cloneDeep(entries));
          } else {
            reject(new Error('Worldbook not found: ' + target));
          }
        },
      });
      try {
        HOST_PARENT.postMessage({
          widgetId: WID,
          type: 'tavern:worldbookGet',
          requestId: reqId,
          bookName: target,
        }, '*');
      } catch(e){
        clearTimeout(timer);
        PENDING_WB_REQS.delete(reqId);
        reject(e);
      }
    });
  }
  function replaceWorldbook(name, entries, options){
    const target = resolveWorldbookName(name);
    if (!target) return Promise.reject(new Error('Worldbook name is required'));
    if (!Array.isArray(entries)) {
      return Promise.reject(new Error('replaceWorldbook requires an array of entries'));
    }
    if (!WORLDBOOK_CACHE.has(target)) {
      return Promise.reject(new Error('Worldbook must be loaded via getWorldbook() before replacing: ' + target));
    }
    const prevEntries = WORLDBOOK_CACHE.get(target);
    const allowEmpty = Boolean(options && options.allowEmpty === true);
    if (entries.length === 0 && Array.isArray(prevEntries) && prevEntries.length > 0 && !allowEmpty) {
      return Promise.reject(new Error('Refusing to empty non-empty worldbook "' + target + '" without { allowEmpty: true }'));
    }
    const prevNormalized = Array.isArray(prevEntries)
      ? prevEntries.map(function(e, idx){
          return normalizeWorldbookEntryInput(e, 'wb-prev-' + idx);
        })
      : null;
    const normalized = entries.map(function(e, idx){
      return normalizeWorldbookEntryInput(e, 'wb-' + Date.now() + '-' + idx);
    });
    if (prevNormalized && canonicalJson(prevNormalized) === canonicalJson(normalized)) {
      return Promise.resolve(cloneDeep(normalized));
    }
    WORLDBOOK_CACHE.set(target, cloneDeep(normalized));
    try {
      HOST_PARENT.postMessage({
        widgetId: WID,
        type: 'tavern:worldbookReplace',
        bookName: target,
        entries: normalized,
        allowEmpty: allowEmpty,
      }, '*');
    } catch(e){}
    return Promise.resolve(cloneDeep(normalized));
  }
  async function updateWorldbookWith(name, updater){
    const target = resolveWorldbookName(name);
    const current = await getWorldbook(target);
    if (typeof updater !== 'function') return current;
    const next = await updater(current);
    const finalEntries = Array.isArray(next) ? next : current;
    return replaceWorldbook(target, finalEntries);
  }
  async function createWorldbookEntries(name, newEntries){
    const target = resolveWorldbookName(name);
    const current = await getWorldbook(target);
    const added = (Array.isArray(newEntries) ? newEntries : []).map(function(e, idx){
      return normalizeWorldbookEntryInput(e, 'wb-' + Date.now() + '-' + idx + '-' + Math.random().toString(36).slice(2, 6));
    });
    const next = current.concat(added);
    const saved = await replaceWorldbook(target, next);
    return { worldbook: saved, new_entries: cloneDeep(added) };
  }
  async function deleteWorldbookEntries(name, predicateOrUids){
    const target = resolveWorldbookName(name);
    const current = await getWorldbook(target);
    const isFn = typeof predicateOrUids === 'function';
    const uidSet = !isFn && Array.isArray(predicateOrUids) ? new Set(predicateOrUids.map(String)) : null;
    const kept = [];
    const deleted = [];
    for (let i = 0; i < current.length; i++){
      const entry = current[i];
      const shouldDelete = isFn ? Boolean(predicateOrUids(entry)) : (uidSet ? uidSet.has(String(entry.uid)) : false);
      if (shouldDelete) deleted.push(entry);
      else kept.push(entry);
    }
    const saved = await replaceWorldbook(target, kept, { allowEmpty: deleted.length > 0 });
    return { worldbook: saved, deleted_entries: cloneDeep(deleted) };
  }

  window.__TAVERN_SCRIPT_REGISTRY__ = new Map();
  function getScriptId(){ return String(window.__TAVERN_CURRENT_SCRIPT_ID__ || WID); }
  function buttonEvent(id, name){ return 'script_button::' + id + '::' + String(name || ''); }
  function scriptButtons(id){ return cloneDeep(window.__TAVERN_SCRIPT_REGISTRY__.get(id)?.buttons || []); }
  function setButtons(id, buttons, append){
    if (!Array.isArray(buttons)) return scriptButtons(id);
    const registry = window.__TAVERN_SCRIPT_REGISTRY__;
    const script = registry.get(id) || { id, name: getScriptName(), info: '', buttons: [] };
    const next = append ? script.buttons.slice() : [];
    for (const button of buttons) {
      if (button && typeof button.name === 'string' && button.name && (!append || !next.some(b => b.name === button.name))) {
        next.push({ name: button.name, visible: button.visible !== false });
      }
    }
    if (JSON.stringify(script.buttons) !== JSON.stringify(next)) {
      script.buttons = next;
      registry.set(id, script);
      HOST_PARENT.postMessage({ widgetId: WID, type: 'tavern:scriptButtonsSync', scriptId: id, buttons: next }, '*');
    }
    return cloneDeep(script.buttons);
  }
  function updateButtonsWith(id, updater){
    const current = scriptButtons(id);
    const next = typeof updater === 'function' ? updater(current) : current;
    return setButtons(id, Array.isArray(next) ? next : current, false);
  }
  function getLocalEnabledScriptButtons(){
    const out = {};
    window.__TAVERN_SCRIPT_REGISTRY__.forEach((entry, id) => {
      if (entry && Array.isArray(entry.buttons)) {
        out[id] = entry.buttons
          .filter(b => b && b.visible !== false)
          .map(b => ({ button_id: buttonEvent(id, b.name), button_name: b.name }));
      }
    });
    return out;
  }
  function getAllEnabledScriptButtons(){
    const merged = Object.assign({}, getLocalEnabledScriptButtons());
    try {
      const stack = HOST_PARENT && HOST_PARENT !== window && Array.isArray(HOST_PARENT.__tavernRuntimeStack)
        ? HOST_PARENT.__tavernRuntimeStack
        : null;
      if (stack) {
        for (let i = 0; i < stack.length; i++){
          const item = stack[i];
          if (!item || item.wid === WID || typeof item.getLocalButtons !== 'function') continue;
          const peerBtns = item.getLocalButtons();
          if (peerBtns && typeof peerBtns === 'object') {
            const keys = Object.keys(peerBtns);
            for (let k = 0; k < keys.length; k++){
              if (!(keys[k] in merged)) merged[keys[k]] = peerBtns[keys[k]];
            }
          }
        }
      }
    } catch {}
    return merged;
  }
  function getScriptInfoById(id){
    return String(window.__TAVERN_SCRIPT_REGISTRY__.get(id)?.info ?? '');
  }
  function replaceScriptInfoById(id, info){
    const registry = window.__TAVERN_SCRIPT_REGISTRY__;
    const script = registry.get(id) || { id, name: getScriptName(), info: '', buttons: [] };
    script.info = String(info ?? '');
    registry.set(id, script);
    return script.info;
  }
  window.__tavernGetButtonEvent = buttonEvent;
  window.__tavernGetScriptButtons = scriptButtons;
  window.__tavernReplaceScriptButtons = (id, buttons) => setButtons(id, buttons, false);
  window.__tavernAppendInexistentScriptButtons = (id, buttons) => setButtons(id, buttons, true);
  window.__tavernUpdateScriptButtonsWith = updateButtonsWith;
  window.__tavernGetScriptInfo = getScriptInfoById;
  window.__tavernReplaceScriptInfo = replaceScriptInfoById;
  const getButtonEvent = name => buttonEvent(getScriptId(), name);
  const getScriptButtons = (id) => scriptButtons(id || getScriptId());
  const replaceScriptButtons = (arg1, arg2) => Array.isArray(arg1) ? setButtons(getScriptId(), arg1, false) : setButtons(arg1 || getScriptId(), arg2, false);
  const appendInexistentScriptButtons = (arg1, arg2) => Array.isArray(arg1) ? setButtons(getScriptId(), arg1, true) : setButtons(arg1 || getScriptId(), arg2, true);
  const updateScriptButtonsWith = (arg1, arg2) => typeof arg1 === 'function' ? updateButtonsWith(getScriptId(), arg1) : updateButtonsWith(arg1 || getScriptId(), arg2);
  const getScriptInfo = (id) => getScriptInfoById(id || getScriptId());
  const replaceScriptInfo = (info, id) => replaceScriptInfoById(id || getScriptId(), info);
  function getScriptName(){ return String(window.__TAVERN_CURRENT_SCRIPT__ || 'tavern-helper'); }
  function getIframeName(){ return WID; }
  function getCurrentCharacterName(){ return CHAR; }
  function getCharData(){
    return {
      name: CHAR,
      avatar: CHAR_DATA.avatar || CHAR + '.png',
      description: CHAR_DATA.description || '',
      personality: CHAR_DATA.personality || '',
      scenario: CHAR_DATA.scenario || '',
      first_mes: CHAR_DATA.first_mes || '',
      tags: Array.isArray(CHAR_DATA.tags) ? CHAR_DATA.tags.slice() : [],
      data: {
        name: CHAR,
        description: CHAR_DATA.description || '',
        personality: CHAR_DATA.personality || '',
        scenario: CHAR_DATA.scenario || '',
        first_mes: CHAR_DATA.first_mes || '',
        tags: Array.isArray(CHAR_DATA.tags) ? CHAR_DATA.tags.slice() : [],
        extensions: { ...cloneDeep(EXT), world: EXT.world || CHAR_WORLDBOOK_NAME || '' },
      },
    };
  }

  // ---- Script-driven completion (TavernHelper.generate / generateRaw) ----
  // TavernInAGY has no default backend completion channel, so both functions require the card to
  // supply an OpenAI-compatible endpoint via custom_api (opt-in: 设置 → 允许外部模型 API 转发).
  function pickFirstString(){
    for (let i = 0; i < arguments.length; i++){
      const value = arguments[i];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return '';
  }
  function resolveCustomApi(customApi, params){
    const src = (customApi && typeof customApi === 'object') ? customApi : {};
    const raw = (params && typeof params === 'object') ? params : {};
    return {
      custom_url: pickFirstString(src.apiurl, src.api_url, src.url, src.custom_url, raw.custom_url, raw.reverse_proxy),
      proxy_password: pickFirstString(src.key, src.apiKey, src.api_key, src.password, src.proxy_password, raw.proxy_password),
      model: pickFirstString(src.model, raw.model),
    };
  }
  function generationHistory(maxHistory){
    let rows = [];
    try { rows = getChatMessages('0-{{lastMessageId}}'); } catch(e){ rows = []; }
    const limit = typeof maxHistory === 'number' && maxHistory >= 0 ? Math.floor(maxHistory) : rows.length;
    const selected = limit >= rows.length ? rows : rows.slice(rows.length - limit);
    const out = [];
    for (let i = 0; i < selected.length; i++){
      const row = selected[i];
      const content = typeof row.message === 'string' ? row.message : '';
      if (!content) continue;
      out.push({ role: row.role === 'user' ? 'user' : row.role === 'system' ? 'system' : 'assistant', content: content });
    }
    return out;
  }
  function buildGenerationMessages(params){
    const ordered = Array.isArray(params.ordered_prompts) ? params.ordered_prompts : null;
    const out = [];
    const push = function(role, content){
      const text = substitudeMacros(String(content == null ? '' : content));
      if (!text) return;
      out.push({ role: role === 'user' || role === 'assistant' ? role : 'system', content: text });
    };
    if (!ordered || ordered.length === 0){
      if (typeof params.user_input === 'string' && params.user_input.trim()) {
        push('user', params.user_input);
      } else {
        const history = generationHistory(params.max_chat_history);
        for (let i = 0; i < history.length; i++) out.push(history[i]);
      }
      return out;
    }
    for (let i = 0; i < ordered.length; i++){
      const item = ordered[i];
      if (typeof item === 'string'){
        const key = item.trim().toLowerCase();
        if (key === 'chat_history') {
          const history = generationHistory(params.max_chat_history);
          for (let h = 0; h < history.length; h++) out.push(history[h]);
        } else if (key === 'user_input') {
          push('user', params.user_input);
        } else if (key === 'char_description') {
          push('system', CHAR_DATA.description);
        } else if (key === 'char_personality') {
          push('system', CHAR_DATA.personality);
        } else if (key === 'scenario') {
          push('system', CHAR_DATA.scenario);
        } else if (key === 'world_info_before' || key === 'world_info_after' || key === 'persona_description' || key === 'dialogue_examples') {
          // Not assembled here: TavernInAGY injects world info through its own prompt pipeline.
        } else {
          console.warn('[TavernHelper] generate: 未支持的 ordered_prompts 标识 ' + item);
        }
        continue;
      }
      if (item && typeof item === 'object' && typeof item.content === 'string') push(item.role, item.content);
    }
    return out;
  }
  async function runScriptGeneration(params, isRaw){
    const request = (params && typeof params === 'object') ? params : {};
    const generationId = pickFirstString(request.generation_id) || ('gen-' + Date.now());
    const api = resolveCustomApi(request.custom_api, request);
    const label = isRaw ? 'generateRaw' : 'generate';
    if (!api.custom_url) {
      const reason = label + ' 需要卡片在 custom_api.apiurl 中填写外部模型地址；TavernInAGY 不提供默认补全通道。';
      console.warn('[TavernHelper] ' + reason);
      throw new Error(reason);
    }
    const messages = buildGenerationMessages(request);
    const injects = (!isRaw && Array.isArray(request.injects)) ? request.injects : [];
    for (let i = 0; i < injects.length; i++){
      const injection = injects[i];
      if (!injection || typeof injection.content !== 'string' || !injection.content.trim()) continue;
      const depth = typeof injection.depth === 'number' && injection.depth >= 0 ? Math.floor(injection.depth) : 0;
      const index = Math.max(0, messages.length - depth);
      messages.splice(index, 0, {
        role: injection.role === 'user' || injection.role === 'assistant' ? injection.role : 'system',
        content: substitudeMacros(injection.content),
      });
    }
    if (messages.length === 0) throw new Error(label + ' 没有可发送的消息');
    try { await emitPairAndWait(iframe_events.GENERATION_STARTED, null, generationId); } catch(e){}
    let text = '';
    let failure = '';
    try {
      const payload = { messages: messages, model: api.model || '', stream: false, custom_url: api.custom_url };
      if (api.proxy_password) payload.proxy_password = api.proxy_password;
      const response = await fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      let body = null;
      try { body = await response.json(); } catch(e){ body = null; }
      if (!response.ok) {
        failure = (body && body.error && body.error.message) || ('HTTP ' + response.status);
      } else {
        const choice = body && Array.isArray(body.choices) ? body.choices[0] : null;
        let content = choice ? (choice.message ? choice.message.content : choice.text) : (body ? body.text : '');
        if (Array.isArray(content)) content = content.map(function(part){ return part && typeof part.text === 'string' ? part.text : ''; }).join('');
        text = typeof content === 'string' ? content : '';
      }
    } catch(e){
      failure = String(e && e.message ? e.message : e);
    }
    if (request.should_stream) {
      try { await emitPairAndWait(iframe_events.STREAM_TOKEN_RECEIVED_FULLY, null, text, generationId); } catch(e){}
    }
    try { await emitPairAndWait(iframe_events.GENERATION_ENDED, null, text, generationId); } catch(e){}
    if (failure) {
      console.warn('[TavernHelper] ' + label + ' 失败：' + failure);
      throw new Error(failure);
    }
    return text;
  }
  function generate(params){ return runScriptGeneration(params, false); }
  function generateRaw(params){ return runScriptGeneration(params, true); }

  // ---- TavernHelper Preset & Regex APIs (JS-Slash-Runner v4 compatible) ----
  const PRESET_SYS_IDS = new Set(['main', 'nsfw', 'jailbreak', 'enhanceDefinitions']);
  const PRESET_PH_IDS = new Set([
    'worldInfoBefore', 'personaDescription', 'charDescription', 'charPersonality',
    'scenario', 'worldInfoAfter', 'dialogueExamples', 'chatHistory',
  ]);
  function isPresetSystemPrompt(prompt){ return Boolean(prompt && PRESET_SYS_IDS.has(prompt.id)); }
  function isPresetPlaceholderPrompt(prompt){ return Boolean(prompt && PRESET_PH_IDS.has(prompt.id)); }
  function isPresetNormalPrompt(prompt){ return Boolean(prompt) && !isPresetSystemPrompt(prompt) && !isPresetPlaceholderPrompt(prompt); }

  const DEFAULT_PRESET = ${safeJsonForInlineScript(DEFAULT_TAVERN_PRESET)};
  let PRESET_NAMES = ${safeJsonForInlineScript(opts.presetNames ?? [])};
  let ACTIVE_PRESET_NAME = ${safeJsonForInlineScript(opts.activePresetName ?? '')};
  let LAST_CONFIRMED_PRESET_NAME = ACTIVE_PRESET_NAME;
  const PRESET_CACHE = new Map();
  const INITIAL_ACTIVE_PRESET = ${safeJsonForInlineScript(opts.activePresetData ?? null)};
  if (INITIAL_ACTIVE_PRESET && typeof INITIAL_ACTIVE_PRESET === 'object') {
    PRESET_CACHE.set('in_use', cloneDeep(INITIAL_ACTIVE_PRESET));
    if (ACTIVE_PRESET_NAME) PRESET_CACHE.set(ACTIVE_PRESET_NAME, cloneDeep(INITIAL_ACTIVE_PRESET));
  }
  const REGEX_BUCKETS = {
    global: ${safeJsonForInlineScript(opts.globalRegexes ?? [])},
    preset: ${safeJsonForInlineScript(opts.presetRegexes ?? [])},
    character: ${safeJsonForInlineScript(opts.charRegexes ?? [])},
  };
  const CHAR_REGEX_CACHE = new Map();
  if (CHAR) CHAR_REGEX_CACHE.set(CHAR, cloneDeep(REGEX_BUCKETS.character));
  const PENDING_PRESET_MUTATIONS = new Map();
  const PENDING_PRESET_GETS = new Map();
  const PENDING_REGEX_GETS = new Map();
  let presetReqSeq = 0;

  function tavernRegexToRuntimeScript(r){
    const src = (r && r.source && typeof r.source === 'object') ? r.source : {};
    const dest = (r && r.destination && typeof r.destination === 'object') ? r.destination : {};
    const placement = [];
    if (src.user_input) placement.push(1);
    if (src.ai_output) placement.push(2);
    if (src.slash_command) placement.push(3);
    if (src.world_info) placement.push(5);
    if (src.reasoning) placement.push(6);
    return {
      findRegex: String(r?.find_regex ?? ''),
      replaceString: String(r?.replace_string ?? ''),
      disabled: r?.enabled === false,
      placement,
      strictPlacement: placement.length === 0,
      trimStrings: Array.isArray(r?.trim_strings) ? r.trim_strings.map(String) : [],
      markdownOnly: Boolean(dest.display),
      promptOnly: Boolean(dest.prompt),
      minDepth: typeof r?.min_depth === 'number' ? r.min_depth : null,
      maxDepth: typeof r?.max_depth === 'number' ? r.max_depth : null,
      substituteRegex: typeof r?.substitute_regex === 'number' ? r.substitute_regex : 0,
    };
  }
  function syncLiveRegexScriptsFromBuckets(){
    const combined = []
      .concat(REGEX_BUCKETS.global || [])
      .concat(REGEX_BUCKETS.preset || [])
      .concat(REGEX_BUCKETS.character || []);
    REGEX_SCRIPTS = combined.map(tavernRegexToRuntimeScript);
  }

  function makeEmptyPreset(){
    return cloneDeep(DEFAULT_PRESET);
  }
  function deepMergePreset(target, patch){
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch;
    const base = target && typeof target === 'object' && !Array.isArray(target) ? cloneDeep(target) : {};
    const keys = Object.keys(patch);
    for (let i = 0; i < keys.length; i++){
      const k = keys[i];
      const v = patch[k];
      if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
        base[k] = deepMergePreset(base[k], v);
      } else if (v !== undefined) {
        base[k] = cloneDeep(v);
      }
    }
    return base;
  }
  function postPresetMutation(payload){
    return new Promise((resolve) => {
      const requestId = 'pm-' + (++presetReqSeq) + '-' + Date.now();
      const timer = setTimeout(() => {
        PENDING_PRESET_MUTATIONS.delete(requestId);
        resolve({ ok: false });
      }, 15000);
      PENDING_PRESET_MUTATIONS.set(requestId, (result) => {
        clearTimeout(timer);
        PENDING_PRESET_MUTATIONS.delete(requestId);
        if (result && typeof result === 'object') resolve(result);
        else resolve({ ok: Boolean(result) });
      });
      try {
        HOST_PARENT.postMessage(Object.assign({ widgetId: WID, requestId }, payload), '*');
      } catch {
        clearTimeout(timer);
        PENDING_PRESET_MUTATIONS.delete(requestId);
        resolve({ ok: false });
      }
    });
  }
  function fetchPresetAsync(name){
    const key = String(name || '');
    if (!key) return Promise.resolve(null);
    return new Promise((resolve) => {
      const requestId = 'pg-' + (++presetReqSeq) + '-' + Date.now();
      const timer = setTimeout(() => {
        PENDING_PRESET_GETS.delete(requestId);
        resolve(null);
      }, 12000);
      PENDING_PRESET_GETS.set(requestId, (found, preset) => {
        clearTimeout(timer);
        PENDING_PRESET_GETS.delete(requestId);
        if (found && preset && typeof preset === 'object') {
          const cloned = cloneDeep(preset);
          PRESET_CACHE.set(key, cloned);
          if (key === ACTIVE_PRESET_NAME || key === 'in_use') {
            PRESET_CACHE.set('in_use', cloneDeep(cloned));
            if (ACTIVE_PRESET_NAME) PRESET_CACHE.set(ACTIVE_PRESET_NAME, cloneDeep(cloned));
          }
          resolve(cloneDeep(cloned));
        } else {
          resolve(null);
        }
      });
      try {
        HOST_PARENT.postMessage({ widgetId: WID, type: 'tavern:presetGet', requestId, name: key }, '*');
      } catch {
        clearTimeout(timer);
        PENDING_PRESET_GETS.delete(requestId);
        resolve(null);
      }
    });
  }
  function prefetchPreset(name){
    if (!name || name === 'in_use' || PRESET_CACHE.has(name)) return;
    void fetchPresetAsync(name);
  }
  async function ensurePresetLoaded(preset_name){
    const key = !preset_name || preset_name === 'in_use' ? 'in_use' : String(preset_name);
    if (key === 'in_use' || (ACTIVE_PRESET_NAME && key === ACTIVE_PRESET_NAME)) {
      const cur = PRESET_CACHE.get('in_use') || (ACTIVE_PRESET_NAME ? PRESET_CACHE.get(ACTIVE_PRESET_NAME) : null);
      if (cur) return cloneDeep(cur);
      const fetched = await fetchPresetAsync(ACTIVE_PRESET_NAME || 'in_use');
      if (fetched) return fetched;
      throw new Error('No active preset loaded');
    }
    if (PRESET_CACHE.has(key)) return cloneDeep(PRESET_CACHE.get(key));
    try {
      const parentCache = HOST_PARENT && HOST_PARENT.__tavernPresetCache;
      if (parentCache && typeof parentCache.get === 'function' && parentCache.has(key)) {
        const hit = parentCache.get(key);
        PRESET_CACHE.set(key, cloneDeep(hit));
        return cloneDeep(hit);
      }
    } catch {}
    if (PRESET_NAMES.includes(key)) {
      const fetched = await fetchPresetAsync(key);
      if (fetched) return fetched;
    }
    throw new Error('Preset not found: ' + key);
  }
  function fetchRegexesAsync(scope, targetName){
    return new Promise((resolve) => {
      const requestId = 'rg-' + (++presetReqSeq) + '-' + Date.now();
      const timer = setTimeout(() => {
        PENDING_REGEX_GETS.delete(requestId);
        resolve({ found: false, regexes: [] });
      }, 12000);
      PENDING_REGEX_GETS.set(requestId, (found, regexes) => {
        clearTimeout(timer);
        PENDING_REGEX_GETS.delete(requestId);
        const list = Array.isArray(regexes) ? cloneDeep(regexes) : [];
        if (found && scope === 'character' && targetName) {
          CHAR_REGEX_CACHE.set(targetName, cloneDeep(list));
        }
        resolve({ found: Boolean(found), regexes: list });
      });
      try {
        HOST_PARENT.postMessage({ widgetId: WID, type: 'tavern:regexGet', requestId, scope, targetName }, '*');
      } catch {
        clearTimeout(timer);
        PENDING_REGEX_GETS.delete(requestId);
        resolve({ found: false, regexes: [] });
      }
    });
  }
  function getPresetNames(){
    const rest = PRESET_NAMES.filter((n) => n !== 'in_use');
    return ['in_use'].concat(rest);
  }
  function getLoadedPresetName(){
    return ACTIVE_PRESET_NAME || '';
  }
  function getPreset(preset_name){
    const key = !preset_name || preset_name === 'in_use' ? 'in_use' : String(preset_name);
    if (key === 'in_use' || (ACTIVE_PRESET_NAME && key === ACTIVE_PRESET_NAME)) {
      const cur = PRESET_CACHE.get('in_use') || (ACTIVE_PRESET_NAME ? PRESET_CACHE.get(ACTIVE_PRESET_NAME) : null);
      if (!cur) throw new Error('No active preset loaded');
      return cloneDeep(cur);
    }
    if (PRESET_CACHE.has(key)) return cloneDeep(PRESET_CACHE.get(key));
    try {
      const parentCache = HOST_PARENT && HOST_PARENT.__tavernPresetCache;
      if (parentCache && typeof parentCache.get === 'function' && parentCache.has(key)) {
        const hit = parentCache.get(key);
        PRESET_CACHE.set(key, cloneDeep(hit));
        return cloneDeep(hit);
      }
    } catch {}
    if (PRESET_NAMES.includes(key)) {
      prefetchPreset(key);
      throw new Error('Preset "' + key + '" is not yet cached locally; retry shortly or use await updatePresetWith/setPreset.');
    }
    throw new Error('Preset not found: ' + key);
  }
  async function replacePreset(preset_name, preset, _options){
    const key = !preset_name || preset_name === 'in_use' ? 'in_use' : String(preset_name);
    if (key !== 'in_use' && !PRESET_NAMES.includes(key) && !PRESET_CACHE.has(key)) {
      throw new Error('Preset not found: ' + key);
    }
    const next = cloneDeep(preset && typeof preset === 'object' ? preset : makeEmptyPreset());
    const isActive = key === 'in_use' || (ACTIVE_PRESET_NAME && key === ACTIVE_PRESET_NAME);
    const prevInUse = isActive && PRESET_CACHE.has('in_use') ? cloneDeep(PRESET_CACHE.get('in_use')) : null;
    const prevKey = PRESET_CACHE.has(key) ? cloneDeep(PRESET_CACHE.get(key)) : null;
    const prevPresetRegex = isActive ? cloneDeep(REGEX_BUCKETS.preset) : null;

    if (isActive) {
      PRESET_CACHE.set('in_use', cloneDeep(next));
      if (ACTIVE_PRESET_NAME) PRESET_CACHE.set(ACTIVE_PRESET_NAME, cloneDeep(next));
      if (next.extensions && Array.isArray(next.extensions.regex_scripts)) {
        REGEX_BUCKETS.preset = cloneDeep(next.extensions.regex_scripts);
        syncLiveRegexScriptsFromBuckets();
      }
    } else {
      PRESET_CACHE.set(key, cloneDeep(next));
    }
    const res = await postPresetMutation({ type: 'tavern:presetReplace', name: key, preset: next, createIfMissing: false });
    if (!res.ok) {
      // Roll back optimistic cache update on failure
      if (isActive) {
        if (prevInUse) PRESET_CACHE.set('in_use', prevInUse); else PRESET_CACHE.delete('in_use');
        if (ACTIVE_PRESET_NAME) {
          if (prevInUse) PRESET_CACHE.set(ACTIVE_PRESET_NAME, cloneDeep(prevInUse));
          else PRESET_CACHE.delete(ACTIVE_PRESET_NAME);
        }
        if (prevPresetRegex) {
          REGEX_BUCKETS.preset = prevPresetRegex;
          syncLiveRegexScriptsFromBuckets();
        }
      } else if (prevKey) {
        PRESET_CACHE.set(key, prevKey);
      } else {
        PRESET_CACHE.delete(key);
      }
      throw new Error('Failed to save preset: ' + key);
    }
    if (res.preset && typeof res.preset === 'object') {
      const canonical = cloneDeep(res.preset);
      if (isActive) {
        PRESET_CACHE.set('in_use', cloneDeep(canonical));
        if (ACTIVE_PRESET_NAME) PRESET_CACHE.set(ACTIVE_PRESET_NAME, cloneDeep(canonical));
        if (canonical.extensions && Array.isArray(canonical.extensions.regex_scripts)) {
          REGEX_BUCKETS.preset = cloneDeep(canonical.extensions.regex_scripts);
          syncLiveRegexScriptsFromBuckets();
        }
      } else {
        PRESET_CACHE.set(key, canonical);
      }
    }
    if (isActive) {
      const activeName = ACTIVE_PRESET_NAME || key;
      try { await eventEmit(eventTypes.PRESET_CHANGED, { apiId: 'openai', name: activeName }); } catch {}
      try { await eventEmit(eventTypes.OAI_PRESET_CHANGED_AFTER, { name: activeName }); } catch {}
    }
  }
  async function setPreset(preset_name, partialPreset, options){
    const current = await ensurePresetLoaded(preset_name);
    const merged = deepMergePreset(current, partialPreset);
    await replacePreset(preset_name, merged, options);
    return cloneDeep(merged);
  }
  async function updatePresetWith(preset_name, updater, options){
    const current = await ensurePresetLoaded(preset_name);
    const result = typeof updater === 'function' ? await updater(current) : current;
    const next = result && typeof result === 'object' ? result : current;
    await replacePreset(preset_name, next, options);
    return cloneDeep(next);
  }
  async function createPreset(preset_name, preset){
    const key = String(preset_name || '').trim();
    if (!key || key === 'in_use' || PRESET_NAMES.includes(key)) return false;
    const next = cloneDeep(preset && typeof preset === 'object' ? preset : makeEmptyPreset());
    const res = await postPresetMutation({ type: 'tavern:presetReplace', name: key, preset: next, createIfMissing: true });
    if (!res.ok) return false;
    PRESET_NAMES.push(key);
    PRESET_CACHE.set(key, cloneDeep(res.preset && typeof res.preset === 'object' ? res.preset : next));
    return true;
  }
  async function createOrReplacePreset(preset_name, preset, options){
    const key = !preset_name || preset_name === 'in_use' ? 'in_use' : String(preset_name);
    if (key !== 'in_use' && !PRESET_NAMES.includes(key)) {
      return await createPreset(key, preset);
    }
    await replacePreset(key, preset || makeEmptyPreset(), options);
    return false;
  }
  async function deletePreset(preset_name){
    const key = String(preset_name || '').trim();
    if (!key || key === 'in_use' || !PRESET_NAMES.includes(key)) return false;
    const res = await postPresetMutation({ type: 'tavern:presetDelete', name: key });
    if (!res.ok) return false;
    PRESET_NAMES = PRESET_NAMES.filter((n) => n !== key);
    PRESET_CACHE.delete(key);
    if (ACTIVE_PRESET_NAME === key) {
      ACTIVE_PRESET_NAME = '';
      LAST_CONFIRMED_PRESET_NAME = '';
      PRESET_CACHE.delete('in_use');
    }
    try { await eventEmit(eventTypes.PRESET_DELETED, { apiId: 'openai', name: key }); } catch {}
    return true;
  }
  async function renamePreset(preset_name, new_name){
    const oldKey = String(preset_name || '').trim();
    const nextKey = String(new_name || '').trim();
    if (!oldKey || !nextKey || oldKey === 'in_use' || nextKey === 'in_use') return false;
    const idx = PRESET_NAMES.indexOf(oldKey);
    if (idx === -1 || (nextKey !== oldKey && PRESET_NAMES.includes(nextKey))) return false;
    try { await eventEmit(eventTypes.PRESET_RENAMED_BEFORE, { apiId: 'openai', oldName: oldKey, newName: nextKey }); } catch {}
    const res = await postPresetMutation({ type: 'tavern:presetRename', name: oldKey, newName: nextKey });
    if (!res.ok) return false;
    PRESET_NAMES[idx] = nextKey;
    if (PRESET_CACHE.has(oldKey)) {
      PRESET_CACHE.set(nextKey, PRESET_CACHE.get(oldKey));
      PRESET_CACHE.delete(oldKey);
    }
    if (ACTIVE_PRESET_NAME === oldKey) ACTIVE_PRESET_NAME = nextKey;
    if (LAST_CONFIRMED_PRESET_NAME === oldKey) LAST_CONFIRMED_PRESET_NAME = nextKey;
    try { await eventEmit(eventTypes.PRESET_RENAMED, { apiId: 'openai', oldName: oldKey, newName: nextKey }); } catch {}
    return true;
  }
  function loadPreset(preset_name){
    const key = String(preset_name || '').trim();
    if (!key || key === 'in_use' || !PRESET_NAMES.includes(key)) return false;
    const prevName = ACTIVE_PRESET_NAME;
    const prevInUse = PRESET_CACHE.has('in_use') ? cloneDeep(PRESET_CACHE.get('in_use')) : null;
    const prevPresetRegex = cloneDeep(REGEX_BUCKETS.preset);
    try { void eventEmit(eventTypes.OAI_PRESET_CHANGED_BEFORE, { name: prevName, nextName: key }); } catch {}
    ACTIVE_PRESET_NAME = key;
    if (PRESET_CACHE.has(key)) {
      const target = cloneDeep(PRESET_CACHE.get(key));
      PRESET_CACHE.set('in_use', target);
      if (target.extensions && Array.isArray(target.extensions.regex_scripts)) {
        REGEX_BUCKETS.preset = cloneDeep(target.extensions.regex_scripts);
        syncLiveRegexScriptsFromBuckets();
      }
    } else {
      // Avoid serving stale previous preset as 'in_use' while loading target
      PRESET_CACHE.delete('in_use');
      void fetchPresetAsync(key).then((loaded) => {
        if (loaded && ACTIVE_PRESET_NAME === key) {
          PRESET_CACHE.set('in_use', cloneDeep(loaded));
          if (loaded.extensions && Array.isArray(loaded.extensions.regex_scripts)) {
            REGEX_BUCKETS.preset = cloneDeep(loaded.extensions.regex_scripts);
            syncLiveRegexScriptsFromBuckets();
          }
        }
      });
    }
    void postPresetMutation({ type: 'tavern:presetLoad', name: key }).then((res) => {
      if (!res.ok && ACTIVE_PRESET_NAME === key) {
        // Roll back optimistic state on host failure
        ACTIVE_PRESET_NAME = prevName;
        if (prevInUse) PRESET_CACHE.set('in_use', prevInUse);
        else PRESET_CACHE.delete('in_use');
        REGEX_BUCKETS.preset = prevPresetRegex;
        syncLiveRegexScriptsFromBuckets();
      }
      // PRESET_CHANGED & OAI_PRESET_CHANGED_AFTER are emitted uniformly via host tavern:presetSync
      // to avoid double broadcasts across peer iframes.
    });
    return true;
  }

  function isCharacterTavernRegexesEnabled(){ return true; }
  function getTavernRegexes(option){
    if (!option || option.type === undefined) {
      const scope = (option && option.scope) || 'all';
      const enableState = (option && option.enable_state) || 'all';
      let list = [];
      if (scope === 'all' || scope === 'global') {
        list = list.concat(REGEX_BUCKETS.global.map((r) => Object.assign({}, cloneDeep(r), { scope: 'global' })));
      }
      if (scope === 'all' || scope === 'character') {
        list = list.concat(REGEX_BUCKETS.character.map((r) => Object.assign({}, cloneDeep(r), { scope: 'character' })));
      }
      if (enableState === 'enabled') list = list.filter((r) => Boolean(r.enabled));
      else if (enableState === 'disabled') list = list.filter((r) => !r.enabled);
      return list;
    }
    if (option.type === 'global') return cloneDeep(REGEX_BUCKETS.global);
    if (option.type === 'character') {
      const targetName = option.name;
      if (!targetName || targetName === 'current' || targetName === CHAR) {
        return cloneDeep(REGEX_BUCKETS.character);
      }
      if (CHAR_REGEX_CACHE.has(targetName)) {
        return cloneDeep(CHAR_REGEX_CACHE.get(targetName));
      }
      void fetchRegexesAsync('character', targetName);
      return [];
    }
    if (option.type === 'preset') {
      const targetName = option.name || 'in_use';
      if (targetName === 'in_use' || targetName === ACTIVE_PRESET_NAME) {
        return cloneDeep(REGEX_BUCKETS.preset);
      }
      try {
        const p = getPreset(targetName);
        return cloneDeep((p.extensions && Array.isArray(p.extensions.regex_scripts)) ? p.extensions.regex_scripts : []);
      } catch {
        return [];
      }
    }
    return [];
  }
  async function replaceTavernRegexes(regexes, option){
    const arr = Array.isArray(regexes) ? cloneDeep(regexes) : [];
    for (let i = 0; i < arr.length; i++){
      if (arr[i] && arr[i].script_name === '') arr[i].script_name = '未命名-' + (arr[i].id || i);
    }
    if (!option || option.type === undefined) {
      const scope = (option && option.scope) || 'all';
      if (scope === 'all' || scope === 'global') {
        const g = scope === 'global'
          ? arr.filter((r) => !r.scope || r.scope === 'global')
          : arr.filter((r) => r.scope === 'global');
        const res = await postPresetMutation({ type: 'tavern:regexReplace', scope: 'global', regexes: g });
        if (!res.ok) throw new Error('Failed to save global regexes');
        REGEX_BUCKETS.global = cloneDeep(Array.isArray(res.regexes) ? res.regexes : g);
      }
      if (scope === 'all' || scope === 'character') {
        const c = scope === 'character'
          ? arr.filter((r) => !r.scope || r.scope === 'character')
          : arr.filter((r) => r.scope === 'character');
        const res = await postPresetMutation({ type: 'tavern:regexReplace', scope: 'character', regexes: c });
        if (!res.ok) throw new Error('Failed to save character regexes');
        REGEX_BUCKETS.character = cloneDeep(Array.isArray(res.regexes) ? res.regexes : c);
        if (CHAR) CHAR_REGEX_CACHE.set(CHAR, cloneDeep(REGEX_BUCKETS.character));
      }
      syncLiveRegexScriptsFromBuckets();
      return;
    }
    if (option.type === 'global') {
      const res = await postPresetMutation({ type: 'tavern:regexReplace', scope: 'global', regexes: arr });
      if (!res.ok) throw new Error('Failed to save global regexes');
      REGEX_BUCKETS.global = cloneDeep(Array.isArray(res.regexes) ? res.regexes : arr);
      syncLiveRegexScriptsFromBuckets();
    } else if (option.type === 'character') {
      const targetName = option.name;
      const res = await postPresetMutation({ type: 'tavern:regexReplace', scope: 'character', targetName, regexes: arr });
      if (!res.ok) throw new Error('Failed to save character regexes');
      const saved = cloneDeep(Array.isArray(res.regexes) ? res.regexes : arr);
      if (!targetName || targetName === 'current' || targetName === CHAR) {
        REGEX_BUCKETS.character = saved;
        if (CHAR) CHAR_REGEX_CACHE.set(CHAR, cloneDeep(saved));
        syncLiveRegexScriptsFromBuckets();
      } else {
        CHAR_REGEX_CACHE.set(targetName, saved);
      }
    } else if (option.type === 'preset') {
      const targetName = option.name || 'in_use';
      const res = await postPresetMutation({ type: 'tavern:regexReplace', scope: 'preset', targetName, regexes: arr });
      if (!res.ok) throw new Error('Failed to save preset regexes');
      const saved = cloneDeep(Array.isArray(res.regexes) ? res.regexes : arr);
      if (targetName === 'in_use' || targetName === ACTIVE_PRESET_NAME) {
        REGEX_BUCKETS.preset = saved;
        const cur = PRESET_CACHE.get('in_use');
        if (cur && cur.extensions) cur.extensions.regex_scripts = cloneDeep(saved);
        if (ACTIVE_PRESET_NAME && PRESET_CACHE.has(ACTIVE_PRESET_NAME)) {
          const cached = PRESET_CACHE.get(ACTIVE_PRESET_NAME);
          if (cached && cached.extensions) cached.extensions.regex_scripts = cloneDeep(saved);
        }
        syncLiveRegexScriptsFromBuckets();
      } else if (PRESET_CACHE.has(targetName)) {
        const cached = PRESET_CACHE.get(targetName);
        if (cached && cached.extensions) cached.extensions.regex_scripts = cloneDeep(saved);
      }
    }
  }
  async function updateTavernRegexesWith(updater, option){
    let current;
    if (option && option.type === 'preset') {
      const targetName = option.name || 'in_use';
      if (targetName !== 'in_use' && targetName !== ACTIVE_PRESET_NAME && !PRESET_CACHE.has(targetName)) {
        const loaded = await ensurePresetLoaded(targetName);
        current = cloneDeep((loaded.extensions && Array.isArray(loaded.extensions.regex_scripts)) ? loaded.extensions.regex_scripts : []);
      } else {
        current = getTavernRegexes(option);
      }
    } else if (option && option.type === 'character' && option.name && option.name !== 'current' && option.name !== CHAR && !CHAR_REGEX_CACHE.has(option.name)) {
      const fetched = await fetchRegexesAsync('character', option.name);
      if (!fetched.found) throw new Error('Character not found: ' + option.name);
      current = fetched.regexes;
    } else {
      current = getTavernRegexes(option);
    }
    const result = typeof updater === 'function' ? await updater(current) : current;
    const next = Array.isArray(result) ? result : current;
    await replaceTavernRegexes(next, option);
    return cloneDeep(next);
  }

  // Convert TavernPreset <-> native ST OpenAI settings object for SillyTavern.getContext().getPresetManager('openai')
  function tavernPresetToOaiSettings(tp){
    const p = tp && typeof tp === 'object' ? tp : makeEmptyPreset();
    const s = p.settings || {};
    const toOaiPrompt = (item) => {
      const isPh = isPresetPlaceholderPrompt(item);
      const isSys = isPresetSystemPrompt(item);
      return {
        identifier: item.id,
        name: item.name,
        enabled: Boolean(item.enabled),
        role: item.role || 'system',
        content: isPh ? undefined : (item.content ?? ''),
        system_prompt: isSys || isPh,
        marker: isPh,
        injection_position: item.position && item.position.type === 'in_chat' ? 1 : 0,
        injection_depth: item.position && typeof item.position.depth === 'number' ? item.position.depth : 4,
        injection_order: item.position && typeof item.position.order === 'number' ? item.position.order : 100,
        forbid_overrides: false,
        ...(item.extra && typeof item.extra === 'object' ? { extra: cloneDeep(item.extra) } : {}),
      };
    };
    const activePrompts = (Array.isArray(p.prompts) ? p.prompts : []).map(toOaiPrompt);
    const unusedPrompts = (Array.isArray(p.prompts_unused) ? p.prompts_unused : []).map(toOaiPrompt);
    const prompts = activePrompts.concat(unusedPrompts);
    const order = activePrompts.map((item) => ({ identifier: item.identifier, enabled: Boolean(item.enabled) }));
    const oaiRegex = (p.extensions && Array.isArray(p.extensions.regex_scripts) ? p.extensions.regex_scripts : []).map((r) => ({
      id: r.id,
      scriptName: r.script_name,
      disabled: !r.enabled,
      findRegex: r.find_regex,
      replaceString: r.replace_string,
      trimStrings: r.trim_strings || [],
      placement: [
        ...(r.source && r.source.user_input ? [1] : []),
        ...(r.source && r.source.ai_output ? [2] : []),
        ...(r.source && r.source.slash_command ? [3] : []),
        ...(r.source && r.source.world_info ? [5] : []),
        ...(r.source && r.source.reasoning ? [6] : []),
      ],
      markdownOnly: Boolean(r.destination && r.destination.display),
      promptOnly: Boolean(r.destination && r.destination.prompt),
      runOnEdit: Boolean(r.run_on_edit),
      minDepth: r.min_depth ?? null,
      maxDepth: r.max_depth ?? null,
      substituteRegex: typeof r.substitute_regex === 'number' ? r.substitute_regex : (typeof r.substituteRegex === 'number' ? r.substituteRegex : 0),
    }));
    const prefixToNamesBehavior = (v) => {
      if (v === 'completion' || v === 1) return 1;
      if (v === 'content' || v === 2) return 2;
      if (v === 'none' || v === -1) return -1;
      return 0;
    };
    return {
      openai_max_context: s.max_context ?? 200000,
      openai_max_tokens: s.max_completion_tokens ?? 4096,
      n: s.reply_count ?? 1,
      temperature: s.temperature ?? 1,
      top_p: s.top_p ?? 1,
      top_k: s.top_k ?? 0,
      top_a: s.top_a ?? 0,
      min_p: s.min_p ?? 0,
      frequency_penalty: s.frequency_penalty ?? 0,
      presence_penalty: s.presence_penalty ?? 0,
      repetition_penalty: s.repetition_penalty ?? 1,
      seed: s.seed ?? -1,
      stream_openai: Boolean(s.should_stream ?? true),
      squash_system_messages: Boolean(s.squash_system_messages ?? false),
      reasoning_effort: s.reasoning_effort ?? 'auto',
      show_thoughts: Boolean(s.request_thoughts ?? false),
      request_images: Boolean(s.request_images ?? false),
      function_calling: Boolean(s.enable_function_calling ?? false),
      enable_web_search: Boolean(s.enable_web_search ?? false),
      image_inlining: s.allow_sending_images && s.allow_sending_images !== 'disabled',
      inline_image_quality: s.allow_sending_images && s.allow_sending_images !== 'disabled' ? s.allow_sending_images : 'auto',
      video_inlining: Boolean(s.allow_sending_videos ?? false),
      names_behavior: prefixToNamesBehavior(s.character_name_prefix ?? s.names_behavior),
      wrap_in_quotes: Boolean(s.wrap_user_messages_in_quotes ?? false),
      prompts,
      prompt_order: [{ character_id: 100001, order }],
      extensions: Object.assign({}, p.extensions || {}, { regex_scripts: oaiRegex }),
    };
  }
  function createPresetManagerShim(){
    let workingOai = null;
    let workingPresetKey = '';
    const listRealPresets = () => PRESET_NAMES.filter((n) => n !== 'in_use');
    const ensureWorking = (forceRefresh) => {
      const curKey = ACTIVE_PRESET_NAME || 'in_use';
      if (!forceRefresh && workingOai && workingPresetKey === curKey) return workingOai;
      workingPresetKey = curKey;
      try { workingOai = tavernPresetToOaiSettings(getPreset('in_use')); }
      catch { workingOai = tavernPresetToOaiSettings(makeEmptyPreset()); }
      return workingOai;
    };
    const savePresetImpl = async (name, settings) => {
      const target = name || getLoadedPresetName() || 'in_use';
      const payload = settings || ensureWorking(false);
      const res = await postPresetMutation({
        type: 'tavern:presetReplace',
        name: target,
        preset: payload,
        createIfMissing: target !== 'in_use' && !PRESET_NAMES.includes(target),
      });
      if (!res.ok) return false;
      if (target !== 'in_use' && !PRESET_NAMES.includes(target)) PRESET_NAMES.push(target);
      if (res.preset && typeof res.preset === 'object') {
        const canonical = cloneDeep(res.preset);
        const isActive = target === 'in_use' || target === ACTIVE_PRESET_NAME;
        if (isActive) {
          PRESET_CACHE.set('in_use', cloneDeep(canonical));
          if (ACTIVE_PRESET_NAME) PRESET_CACHE.set(ACTIVE_PRESET_NAME, cloneDeep(canonical));
          if (canonical.extensions && Array.isArray(canonical.extensions.regex_scripts)) {
            REGEX_BUCKETS.preset = cloneDeep(canonical.extensions.regex_scripts);
            syncLiveRegexScriptsFromBuckets();
          }
          workingOai = tavernPresetToOaiSettings(canonical);
          workingPresetKey = ACTIVE_PRESET_NAME || 'in_use';
        } else {
          PRESET_CACHE.set(target, canonical);
        }
      }
      return true;
    };
    return {
      apiId: 'openai',
      getAllPresets: () => listRealPresets(),
      getSelectedPresetName: () => getLoadedPresetName(),
      getSelectedPreset: () => {
        const idx = listRealPresets().indexOf(getLoadedPresetName());
        return idx >= 0 ? idx : undefined;
      },
      findPreset: (name) => {
        const idx = listRealPresets().indexOf(String(name ?? ''));
        return idx >= 0 ? String(idx) : undefined;
      },
      getPresetList: () => {
        const names = listRealPresets();
        const preset_names = {};
        const presets = names.map((n, idx) => {
          preset_names[n] = idx;
          try { return tavernPresetToOaiSettings(getPreset(n)); }
          catch { return tavernPresetToOaiSettings(makeEmptyPreset()); }
        });
        return { presets, preset_names, settings: ensureWorking(false) };
      },
      getCompletionPresetByName: (name) => {
        try { return tavernPresetToOaiSettings(getPreset(name)); } catch { return undefined; }
      },
      getPresetSettings: (name) => {
        const target = name || getLoadedPresetName() || 'in_use';
        try { return tavernPresetToOaiSettings(getPreset(target)); } catch { return undefined; }
      },
      savePreset: savePresetImpl,
      updatePreset: savePresetImpl,
      deletePreset: async (name) => deletePreset(name),
      renamePreset: async (oldName, newName) => renamePreset(oldName, newName),
      selectPreset: (nameOrIdx) => {
        const names = listRealPresets();
        if (typeof nameOrIdx === 'number') {
          const resolved = names[nameOrIdx];
          return resolved ? loadPreset(resolved) : false;
        }
        if (typeof nameOrIdx === 'string') {
          const trimmed = nameOrIdx.trim();
          if (names.includes(trimmed)) return loadPreset(trimmed);
          if (/^\\d+$/.test(trimmed)) {
            const resolved = names[Number(trimmed)];
            return resolved ? loadPreset(resolved) : false;
          }
        }
        return loadPreset(nameOrIdx);
      },
      readPresetExtensionField: ({ path, name } = {}) => {
        try {
          const p = getPreset(name || 'in_use');
          if (!path) return cloneDeep(p.extensions || {});
          return cloneDeep(getByPath(p.extensions || {}, path));
        } catch {
          return undefined;
        }
      },
      writePresetExtensionField: async ({ path, value, name } = {}) => {
        if (!path) return false;
        await updatePresetWith(name || 'in_use', (p) => {
          if (!p.extensions || typeof p.extensions !== 'object') p.extensions = {};
          setByPath(p.extensions, path, cloneDeep(value));
          return p;
        });
        return true;
      },
      saveSettings: async () => {
        if (workingOai) {
          await savePresetImpl('in_use', workingOai);
        }
      },
    };
  }
  const presetManagerShim = createPresetManagerShim();

  const TavernHelper = {
    getVariables,
    getAllVariables,
    getVariable,
    replaceVariables,
    insertVariables,
    insertOrAssignVariables,
    deleteVariable,
    updateVariablesWith,
    getChatMessages,
    setChatMessages,
    createChatMessages,
    deleteChatMessages,
    rotateChatMessages,
    getCurrentMessageId,
    getLastMessageId,
    initializeGlobal,
    waitGlobalInitialized,
    triggerSlash,
    substitudeMacros,
    substituteMacros,
    eventOn,
    eventOnButton,
    eventOnce,
    eventEmit,
    eventEmitAndWait,
    eventMakeLast,
    eventMakeFirst,
    eventRemoveListener,
    eventClearEvent,
    eventClearListener,
    eventClearAll,
    injectPrompts,
    uninjectPrompts,
    generate,
    generateRaw,
    formatAsTavernRegexedString,
    getWorldbookNames,
    getCharWorldbookNames,
    getCharLorebooks,
    getLorebookSettings,
    getTavernHelperVersion,
    getTavernVersion,
    getWorldbook,
    replaceWorldbook,
    updateWorldbookWith,
    createWorldbookEntries,
    deleteWorldbookEntries,
    getLorebookEntries: getWorldbook,
    setLorebookEntries: replaceWorldbook,
    createLorebookEntries: createWorldbookEntries,
    deleteLorebookEntries: deleteWorldbookEntries,
    registerVariableSchema: registerVariableSchemaUiOnly,
    getScriptId,
    getScriptName,
    getScriptInfo,
    replaceScriptInfo,
    getButtonEvent,
    getScriptButtons,
    replaceScriptButtons,
    appendInexistentScriptButtons,
    updateScriptButtonsWith,
    getAllEnabledScriptButtons,
    getIframeName,
    getMessageId: getCurrentMessageId,
    reloadIframe: () => { try { window.location.reload(); } catch {} },
    getScriptTrees: () => [],
    getCurrentCharacterName,
    getCharData,
    default_preset: DEFAULT_PRESET,
    isPresetNormalPrompt,
    isPresetSystemPrompt,
    isPresetPlaceholderPrompt,
    getPresetNames,
    getLoadedPresetName,
    getPreset,
    replacePreset,
    setPreset,
    updatePresetWith,
    createPreset,
    createOrReplacePreset,
    deletePreset,
    renamePreset,
    loadPreset,
    isCharacterTavernRegexesEnabled,
    getTavernRegexes,
    replaceTavernRegexes,
    updateTavernRegexesWith,
  };
  function buildChatMetadataSnapshot(){
    return { variables: getVariables({ type: 'chat' }) };
  }
  const eventTypes = ${safeJsonForInlineScript(ST_EVENT_TYPES)};
  const eventSource = { on: eventOn, once: eventOnce, makeFirst: eventMakeFirst, makeLast: eventMakeLast, off: eventRemoveListener, removeListener: eventRemoveListener, emit: eventEmit, emitAndWait: eventEmitAndWait };
  const getRequestHeaders = () => ({ 'Content-Type': 'application/json' });
  const POPUP_TYPE_FALLBACK = { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4, CROP: 5 };
  const POPUP_RESULT_FALLBACK = {
    AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null,
    CUSTOM1: 1001, CUSTOM2: 1002, CUSTOM3: 1003, CUSTOM4: 1004, CUSTOM5: 1005,
    CUSTOM6: 1006, CUSTOM7: 1007, CUSTOM8: 1008, CUSTOM9: 1009,
  };
  function hostPopupApi(){
    try {
      const pSt = HOST_PARENT !== window ? HOST_PARENT.SillyTavern : null;
      if (pSt && typeof pSt.callGenericPopup === 'function') return pSt;
    } catch {}
    return null;
  }
  function callGenericPopup(content, type, inputValue, options){
    const h = hostPopupApi();
    if (h) return h.callGenericPopup(content, type, inputValue, options);
    if (type === POPUP_TYPE_FALLBACK.INPUT) return Promise.resolve(inputValue ?? '');
    return Promise.resolve(POPUP_RESULT_FALLBACK.AFFIRMATIVE);
  }
  function PopupCompat(content, type, inputValue, options){
    const h = hostPopupApi();
    if (h && typeof h.Popup === 'function') return new h.Popup(content, type, inputValue, options);
    return { show: () => callGenericPopup(content, type, inputValue, options), complete: () => Promise.resolve() };
  }
  PopupCompat.show = {
    text: (header, text, options) => {
      const h = hostPopupApi();
      if (h && h.Popup && h.Popup.show) return h.Popup.show.text(header, text, options);
      return callGenericPopup(header ? ('<h3>' + header + '</h3><div>' + text + '</div>') : text, POPUP_TYPE_FALLBACK.TEXT, '', options);
    },
    confirm: (header, text, options) => {
      const h = hostPopupApi();
      if (h && h.Popup && h.Popup.show) return h.Popup.show.confirm(header, text, options);
      return callGenericPopup(header ? ('<h3>' + header + '</h3><div>' + text + '</div>') : text, POPUP_TYPE_FALLBACK.CONFIRM, '', options);
    },
    input: (header, text, defaultValue, options) => {
      const h = hostPopupApi();
      if (h && h.Popup && h.Popup.show) return h.Popup.show.input(header, text, defaultValue, options);
      return callGenericPopup(header ? ('<h3>' + header + '</h3><div>' + text + '</div>') : text, POPUP_TYPE_FALLBACK.INPUT, defaultValue ?? '', options);
    },
    display: (content, options) => {
      const h = hostPopupApi();
      if (h && h.Popup && h.Popup.show) return h.Popup.show.display(content, options);
      return callGenericPopup(content, POPUP_TYPE_FALLBACK.DISPLAY, '', options);
    },
  };
  PopupCompat.util = {
    isPopupOpen: () => {
      const h = hostPopupApi();
      return Boolean(h && h.Popup && h.Popup.util && h.Popup.util.isPopupOpen());
    },
  };
  const EXTENSION_SETTINGS = (() => {
    try {
      const saved = window.localStorage.getItem('__tavern_extension_settings__');
      if (saved) return JSON.parse(saved);
    } catch {}
    return {};
  })();
  let extSettingsTimer = null;
  async function saveSettings(){
    try { window.localStorage.setItem('__tavern_extension_settings__', JSON.stringify(EXTENSION_SETTINGS)); } catch {}
    try { await presetManagerShim.saveSettings(); } catch {}
  }
  function saveSettingsDebounced(){
    clearTimeout(extSettingsTimer);
    extSettingsTimer = setTimeout(() => { void saveSettings(); }, 300);
  }
  async function writeExtensionField(characterId, key, value){
    setByPath(EXT, key, cloneDeep(value));
    saveSettingsDebounced();
  }
  function setExtensionPrompt(key, value, position, depth, scan, role){
    const id = 'ext_prompt_' + String(key || 'default');
    const text = typeof value === 'string' ? value : '';
    if (!text) {
      uninjectPrompts([id]);
      return;
    }
    const roleName = role === 1 || role === 'user' ? 'user' : (role === 2 || role === 'assistant' ? 'assistant' : 'system');
    injectPrompts([{
      id,
      content: text,
      position: position === 1 ? 'in_chat' : 'in_chat',
      depth: typeof depth === 'number' && Number.isFinite(depth) ? depth : 0,
      role: roleName,
      should_scan: Boolean(scan),
    }]);
  }
  function executeSlashCommandsWithOptions(command){
    return triggerSlash(String(command ?? ''));
  }
  const SillyTavern = {
    get name1(){ return USER; },
    get name2(){ return CHAR; },
    mainApi: 'openai',
    characterId: 0,
    groupId: null,
    get chatId(){ return chatId; },
    onlineStatus: 'connected',
    isSendPress: false,
    extensionSettings: EXTENSION_SETTINGS,
    saveSettings,
    saveSettingsDebounced,
    saveChat: () => Promise.resolve(),
    saveMetadata: () => Promise.resolve(),
    substituteParams: substitudeMacros,
    writeExtensionField,
    setExtensionPrompt,
    executeSlashCommandsWithOptions,
    POPUP_TYPE: POPUP_TYPE_FALLBACK,
    POPUP_RESULT: POPUP_RESULT_FALLBACK,
    Popup: PopupCompat,
    callGenericPopup,
    getPresetManager: (apiId) => (!apiId || apiId === 'openai') ? presetManagerShim : presetManagerShim,
    getCurrentChatId: () => chatId,
    get characters(){ return [getCharData()]; },
    get chat(){ return contextChat(); },
    get chatMetadata(){ return buildChatMetadataSnapshot(); },
    getContext: function(){
      const host = parentContext();
      return {
        ...(host && { loadWorldInfo: host.loadWorldInfo, saveWorldInfo: host.saveWorldInfo, reloadWorldInfoEditor: host.reloadWorldInfoEditor,
          chatCompletionSettings: host.chatCompletionSettings, getTokenCountAsync: host.getTokenCountAsync,
          ToolManager: host.ToolManager, registerFunctionTool: host.registerFunctionTool,
          unregisterFunctionTool: host.unregisterFunctionTool, canPerformToolCalls: host.canPerformToolCalls }),
        name1: USER,
        name2: CHAR,
        mainApi: 'openai',
        characterId: 0,
        groupId: null,
        chatId,
        onlineStatus: 'connected',
        isSendPress: false,
        extensionSettings: EXTENSION_SETTINGS,
        saveSettings,
        saveSettingsDebounced,
        saveChat: () => Promise.resolve(),
        saveMetadata: () => Promise.resolve(),
        substituteParams: substitudeMacros,
        writeExtensionField,
        setExtensionPrompt,
        executeSlashCommandsWithOptions,
        POPUP_TYPE: POPUP_TYPE_FALLBACK,
        POPUP_RESULT: POPUP_RESULT_FALLBACK,
        Popup: PopupCompat,
        callGenericPopup,
        getPresetManager: (apiId) => (!apiId || apiId === 'openai') ? presetManagerShim : presetManagerShim,
        getCurrentChatId: () => chatId,
        eventSource, eventTypes, getRequestHeaders,
        characters: [getCharData()],
        chat: contextChat(),
        chatMetadata: buildChatMetadataSnapshot(),
      };
    },
  };

  const REGISTERED_SCHEMAS = [];
  function runRegisteredSchemas(inputStat, emitUpdateIfChanged){
    if (REGISTERED_SCHEMAS.length === 0 || !inputStat || typeof inputStat !== 'object') return inputStat;
    let current = cloneDeep(inputStat);
    const beforeJson = canonicalJson(current);
    for (let i = 0; i < REGISTERED_SCHEMAS.length; i++){
      const schema = REGISTERED_SCHEMAS[i];
      if (!schema || typeof schema.safeParse !== 'function') continue;
      try {
        const res = schema.safeParse(current);
        if (res && res.success && res.data && typeof res.data === 'object') {
          current = res.data;
        }
      } catch(e){
        console.error('[MVU Zod schema]', e);
      }
    }
    const afterJson = canonicalJson(current);
    if (afterJson !== beforeJson) {
      STAT = cloneDeep(current);
      syncFloorVariables();
      if (emitUpdateIfChanged) {
        LAST_PUSHED_STAT_JSON = afterJson;
        try {
          HOST_PARENT.postMessage({ widgetId: WID, type: 'tavern:updateStat', statData: STAT, scope: statWriteScope() }, '*');
        } catch(e){}
      }
    }
    return current;
  }

  const MVU_EVENTS = {
    BEFORE_MESSAGE_UPDATE: 'mag_before_message_update',
    COMMAND_PARSED: 'mag_command_parsed',
    VARIABLE_INITIALIZED: 'mag_variable_initialized',
    VARIABLE_UPDATE_STARTED: 'mag_variable_update_started',
    SINGLE_VARIABLE_UPDATED: 'mag_variable_updated',
    VARIABLE_UPDATE_ENDED: 'mag_variable_update_ended',
    MESSAGE_RECEIVED: eventTypes.MESSAGE_RECEIVED,
    MESSAGE_SENT: eventTypes.MESSAGE_SENT,
  };

  const MVU_ALIASES = new Map([
    [MVU_EVENTS.BEFORE_MESSAGE_UPDATE, ['mvu_before_message_update']],
    [MVU_EVENTS.COMMAND_PARSED, ['mvu_command_parsed']],
    [MVU_EVENTS.VARIABLE_INITIALIZED, ['mag_variable_initiailized', 'mvu_variable_initialized']],
    [MVU_EVENTS.VARIABLE_UPDATE_STARTED, ['mvu_variable_update_started']],
    [MVU_EVENTS.SINGLE_VARIABLE_UPDATED, ['mvu_single_variable_updated']],
    [MVU_EVENTS.VARIABLE_UPDATE_ENDED, ['mvu_variable_update_ended']],
    // Backward-compatible aliases for scripts written against pre-v0.8.6 uppercase/legacy event names
    [eventTypes.CHAT_CHANGED, ['chat_changed', 'CHAT_CHANGED']],
    [eventTypes.MESSAGE_RECEIVED, ['MESSAGE_RECEIVED']],
    [eventTypes.MESSAGE_SENT, ['MESSAGE_SENT']],
    [eventTypes.MESSAGE_UPDATED, ['MESSAGE_UPDATED']],
    [eventTypes.MESSAGE_EDITED, ['MESSAGE_EDITED']],
    [eventTypes.MESSAGE_SWIPED, ['MESSAGE_SWIPED']],
    [eventTypes.MESSAGE_DELETED, ['MESSAGE_DELETED']],
    [eventTypes.GENERATION_STARTED, ['GENERATION_STARTED']],
    [eventTypes.GENERATION_ENDED, ['GENERATION_ENDED']],
    [eventTypes.GENERATION_STOPPED, ['GENERATION_STOPPED']],
    [eventTypes.USER_MESSAGE_RENDERED, ['USER_MESSAGE_RENDERED']],
    [eventTypes.CHARACTER_MESSAGE_RENDERED, ['CHARACTER_MESSAGE_RENDERED']],
  ]);

  function makeMvuSnapshot(statObj){
    const s = cloneDeep(statObj || {});
    return {
      stat_data: s,
      display_data: cloneDeep(s),
      delta_data: {},
      initialized_lorebooks: {},
    };
  }

  function emitMvuEvent(evtName, detailObj){
    const extra = Array.prototype.slice.call(arguments, 1);
    const trackMvu = isMvuUpdateEndedEvent(evtName);
    if (trackMvu) mvuUpdateEndedDepth += 1;
    let pending = [];
    try {
      pending = emitLocalTracked(evtName, extra);
      try {
        if (typeof document !== 'undefined' && typeof CustomEvent !== 'undefined') {
          document.dispatchEvent(new CustomEvent(evtName, { detail: detailObj }));
        }
      } catch(e){}
    } finally {
      if (trackMvu) {
        const release = () => { mvuUpdateEndedDepth = Math.max(0, mvuUpdateEndedDepth - 1); };
        if (pending.length > 0) Promise.allSettled(pending).then(release);
        else release();
      }
    }
  }

  let mvuInitEmitted = false;
  function registerMvuSchema(schemaOrFactory){
    let schema = schemaOrFactory;
    if (typeof schemaOrFactory === 'function') {
      try { schema = schemaOrFactory(); } catch(e){ console.error('[MVU Zod schema factory]', e); return false; }
    }
    if (!schema || typeof schema.safeParse !== 'function') return false;
    REGISTERED_SCHEMAS.push(schema);
    try {
      HOST_PARENT.postMessage({ widgetId: WID, type: 'tavern:schemaRegistered', count: REGISTERED_SCHEMAS.length }, '*');
    } catch(e){}
    if (STAT && Object.keys(STAT).length > 0) {
      runRegisteredSchemas(STAT, true);
      if (!mvuInitEmitted) {
        mvuInitEmitted = true;
        emitMvuEvent(MVU_EVENTS.VARIABLE_INITIALIZED, makeMvuSnapshot(STAT), CURRENT_ID);
      }
    }
    return true;
  }

  // SillyTavern's registerVariableSchema(schema, {type}) only feeds the variable-manager
  // panel's JSON editor; it never takes part in runtime variable updates. Forwarding it to
  // registerMvuSchema used to push a { stat_data: ... }-shaped schema into REGISTERED_SCHEMAS,
  // where a successful safeParse would replace STAT with a zod-stripped clone. Keep it an
  // explicit no-op instead (registerMvuSchema remains the only runtime schema entry point).
  function registerVariableSchemaUiOnly(schema, option){
    try {
      console.debug('[TavernInAGY] registerVariableSchema is UI-only in SillyTavern; ignored at runtime.',
        option && typeof option === 'object' && option.type ? '(type=' + option.type + ')' : '');
    } catch(e){}
    return true;
  }

  const Mvu = {
    events: MVU_EVENTS,
    registerMvuSchema: registerMvuSchema,
    getMvuData: function(option){
      if (option && typeof option === 'object' && (option.type === 'message' || typeof option.message_id === 'number' || typeof option.message_id === 'string')) {
        const vars = getVariables(Object.assign({}, option, { type: 'message' }));
        return Object.assign(makeMvuSnapshot(vars.stat_data), vars);
      }
      return makeMvuSnapshot(STAT);
    },
    replaceMvuData: function(next, option){
      requireWritableMessage(option);
      const prevSnap = makeMvuSnapshot(STAT);
      const unwrapped = (next && typeof next === 'object' && next.stat_data && typeof next.stat_data === 'object') ? next.stat_data : next;
      const derived = runRegisteredSchemas(unwrapped || {}, false);
      pushStatUpdate(derived, prevSnap, option);
      return makeMvuSnapshot(STAT);
    },
    setMvuVariable: function(mvuData, path, value){
      const target = (mvuData && typeof mvuData === 'object' && mvuData.stat_data) ? mvuData.stat_data : mvuData;
      if (target && typeof target === 'object') {
        const previous = getByPath(target, path);
        setByPath(target, path, value);
        if (previous !== value) emitMvuEvent(MVU_EVENTS.SINGLE_VARIABLE_UPDATED, target, path, previous, value);
      }
      return mvuData;
    },
    getRecordFromMvuData: function(mvuData, path){
      const target = (mvuData && typeof mvuData === 'object' && mvuData.stat_data) ? mvuData.stat_data : mvuData;
      return getByPath(target, path);
    },
  };

  const IS_HELPER_RUNTIME = ${opts.helperRuntime ? 'true' : 'false'};
  const ALLOW_HOST_DOM_MOUNT = ${opts.helperRuntime && opts.allowHostDomMount !== false ? 'true' : 'false'};
  const ALLOW_SHARED_GLOBAL_HOST_WRITE = ${opts.allowHostDomMount !== false ? 'true' : 'false'};
  function getSharedGlobalHost(){
    try {
      if (HOST_PARENT && HOST_PARENT !== window && HOST_PARENT.document) return HOST_PARENT;
    } catch {}
    return window;
  }
  const sharedGlobalHost = getSharedGlobalHost();
  if (${Boolean(!opts.liteProseMode && !opts.helperRuntime && rawHtml.includes('DSHStatus435'))} && sharedGlobalHost !== window) {
    // The Daliang status page opens in a second iframe and looks for the pack API
    // on its launcher. The pack helper publishes it on the app document.
    const baseGallery = Object.freeze({ gallery: base => base });
    Object.defineProperty(window, 'DSHLocalPacks', {
      configurable: true,
      get: () => sharedGlobalHost.DSHLocalPacks || baseGallery
    });
  }
  const sharedGlobals = ALLOW_SHARED_GLOBAL_HOST_WRITE
    ? (sharedGlobalHost.__TAVERN_SHARED_GLOBALS__ || (sharedGlobalHost.__TAVERN_SHARED_GLOBALS__ = new Map()))
    : new Map();
  const sharedPendingGlobals = ALLOW_SHARED_GLOBAL_HOST_WRITE
    ? (sharedGlobalHost.__TAVERN_PENDING_GLOBALS__ || (sharedGlobalHost.__TAVERN_PENDING_GLOBALS__ = new Map()))
    : new Map();
  const ownPublishedGlobals = new Set();

  function waitGlobalInitialized(name){
    if (name in window) return Promise.resolve(window[name]);
    if (sharedGlobals.has(name)) {
      const val = sharedGlobals.get(name);
      try { window[name] = val; } catch {}
      return Promise.resolve(val);
    }
    if (ALLOW_SHARED_GLOBAL_HOST_WRITE && sharedGlobalHost !== window && name in sharedGlobalHost) {
      const val = sharedGlobalHost[name];
      try { window[name] = val; } catch {}
      return Promise.resolve(val);
    }
    if (!sharedPendingGlobals.has(name)) {
      let resolve;
      const promise = new Promise(function(done){ resolve = done; });
      sharedPendingGlobals.set(name, { promise, resolve });
    }
    return sharedPendingGlobals.get(name).promise.then(function(val){
      try { window[name] = val; } catch {}
      return val;
    });
  }

  function initializeGlobal(name, value){
    window[name] = value;
    sharedGlobals.set(name, value);
    if (ALLOW_SHARED_GLOBAL_HOST_WRITE && sharedGlobalHost !== window) {
      try {
        sharedGlobalHost[name] = value;
        ownPublishedGlobals.add(name);
      } catch {}
    }
    const waiting = sharedPendingGlobals.get(name);
    if (waiting) {
      sharedPendingGlobals.delete(name);
      waiting.resolve(value);
    }
  }
  window.addEventListener('pagehide', function(){
    for (const name of ownPublishedGlobals) {
      try {
        if (sharedGlobals.get(name) === window[name]) sharedGlobals.delete(name);
        if (ALLOW_SHARED_GLOBAL_HOST_WRITE && sharedGlobalHost !== window && sharedGlobalHost[name] === window[name]) {
          delete sharedGlobalHost[name];
        }
      } catch {}
    }
    ownPublishedGlobals.clear();
  }, { once: true });

  function errorCatched(fn){
    if (typeof fn !== 'function') return fn;
    return function(){
      try {
        const res = fn.apply(this, arguments);
        if (res && typeof res.catch === 'function') {
          return res.catch(function(err){ console.error('[Sandbox errorCatched]', err); });
        }
        return res;
      } catch (err) {
        console.error('[Sandbox errorCatched]', err);
      }
    };
  }

  // Lightweight jQuery-compatible shim for SillyTavern status bars & cards (cross-iframe safe)
  function createJQueryShim(){
    function isDomNode(v){
      return Boolean(v && typeof v === 'object' && (v.nodeType === 1 || v.nodeType === 9 || v.nodeType === 11));
    }
    function isWindowLike(v){
      return Boolean(v && typeof v === 'object' && v.window === v);
    }
    function ownerDocOf(node){
      if (!node) return document;
      if (node.nodeType === 9) return node;
      if (node.ownerDocument) return node.ownerDocument;
      if (node.document && node.document.nodeType === 9) return node.document;
      return document;
    }
    function toEls(sel, root){
      if (!sel) return [];
      if (sel._isJq) return sel._els.slice();
      if (isDomNode(sel) || isWindowLike(sel)) return [sel];
      if (Array.isArray(sel) || (typeof sel === 'object' && typeof sel.length === 'number' && typeof sel !== 'function')) return Array.from(sel);
      if (typeof sel === 'string') {
        const s = sel.trim();
        if (s.startsWith('<')) {
          const targetDoc = ownerDocOf(root);
          const tpl = targetDoc.createElement('template');
          tpl.innerHTML = s;
          return Array.from(tpl.content.children);
        }
        try { return Array.from((root || document).querySelectorAll(s)); } catch { return []; }
      }
      return [];
    }
    function camelToKebab(k){ return String(k).replace(/[A-Z]/g, function(m){ return '-' + m.toLowerCase(); }); }
    function wrap(els){
      const arr = Array.isArray(els) ? els.filter(Boolean) : [];
      const obj = {
        _isJq: true,
        _els: arr,
        length: arr.length,
        get: function(i){ return i === undefined ? arr.slice() : arr[i < 0 ? arr.length + i : i]; },
        eq: function(i){ const idx = i < 0 ? arr.length + i : i; return wrap(arr[idx] ? [arr[idx]] : []); },
        first: function(){ return wrap(arr.length ? [arr[0]] : []); },
        last: function(){ return wrap(arr.length ? [arr[arr.length - 1]] : []); },
        each: function(fn){ for (let i = 0; i < arr.length; i++){ if (fn.call(arr[i], i, arr[i]) === false) break; } return obj; },
        map: function(fn){ return wrap(arr.map(function(el, i){ return fn.call(el, i, el); }).filter(function(x){ return x !== null && x !== undefined; })); },
        find: function(sel){
          const out = [];
          for (const el of arr) { if (el && el.querySelectorAll) out.push(...Array.from(el.querySelectorAll(sel))); }
          return wrap(Array.from(new Set(out)));
        },
        children: function(sel){
          const out = [];
          for (const el of arr) {
            for (const c of Array.from((el && el.children) || [])) {
              if (!sel || (c.matches && c.matches(sel))) out.push(c);
            }
          }
          return wrap(out);
        },
        parent: function(sel){
          const out = [];
          for (const el of arr) {
            const p = el && el.parentElement;
            if (p && (!sel || (p.matches && p.matches(sel)))) out.push(p);
          }
          return wrap(Array.from(new Set(out)));
        },
        closest: function(sel){
          const out = [];
          for (const el of arr) {
            const c = el && el.closest ? el.closest(sel) : null;
            if (c) out.push(c);
          }
          return wrap(Array.from(new Set(out)));
        },
        siblings: function(sel){
          const out = [];
          for (const el of arr) {
            const p = el && el.parentElement;
            if (!p) continue;
            for (const c of Array.from(p.children)) {
              if (c !== el && (!sel || (c.matches && c.matches(sel)))) out.push(c);
            }
          }
          return wrap(Array.from(new Set(out)));
        },
        text: function(val){
          if (val === undefined) return arr.map(function(el){ return el.textContent || ''; }).join('');
          for (const el of arr) el.textContent = String(val);
          return obj;
        },
        html: function(val){
          if (val === undefined) return arr[0] ? arr[0].innerHTML : '';
          for (const el of arr) el.innerHTML = String(val);
          return obj;
        },
        val: function(val){
          if (val === undefined) return arr[0] ? arr[0].value : undefined;
          for (const el of arr) el.value = val;
          return obj;
        },
        attr: function(name, val){
          if (typeof name === 'object' && name) {
            for (const [k, v] of Object.entries(name)) obj.attr(k, v);
            return obj;
          }
          if (val === undefined) return arr[0] && arr[0].getAttribute ? arr[0].getAttribute(name) : undefined;
          for (const el of arr) { if (el.setAttribute) el.setAttribute(name, String(val)); }
          return obj;
        },
        removeAttr: function(name){ for (const el of arr){ if (el.removeAttribute) el.removeAttribute(name); } return obj; },
        prop: function(name, val){
          if (val === undefined) return arr[0] ? arr[0][name] : undefined;
          for (const el of arr) el[name] = val;
          return obj;
        },
        data: function(key, val){
          if (key === undefined) return arr[0] && arr[0].dataset ? Object.assign({}, arr[0].dataset) : {};
          const attrName = 'data-' + camelToKebab(key);
          if (val === undefined) {
            const el = arr[0];
            if (!el) return undefined;
            if (el._jqData && key in el._jqData) return el._jqData[key];
            const raw = el.getAttribute ? el.getAttribute(attrName) : null;
            if (raw === null) return undefined;
            if (raw === 'true') return true;
            if (raw === 'false') return false;
            if (raw !== '' && !Number.isNaN(Number(raw))) return Number(raw);
            return raw;
          }
          for (const el of arr) {
            if (!el._jqData) el._jqData = {};
            el._jqData[key] = val;
            if (typeof val !== 'object' && el.setAttribute) el.setAttribute(attrName, String(val));
          }
          return obj;
        },
        css: function(prop, val){
          if (typeof prop === 'object' && prop) {
            for (const [k, v] of Object.entries(prop)) obj.css(k, v);
            return obj;
          }
          if (val === undefined) {
            if (!arr[0]) return '';
            const view = (arr[0].ownerDocument && arr[0].ownerDocument.defaultView) || window;
            return view.getComputedStyle(arr[0]).getPropertyValue(camelToKebab(prop));
          }
          for (const el of arr) { if (el.style) el.style[prop] = String(val); }
          return obj;
        },
        addClass: function(cls){
          const parts = String(cls || '').trim().split(/\s+/).filter(Boolean);
          for (const el of arr) { if (el.classList) parts.forEach(function(c){ el.classList.add(c); }); }
          return obj;
        },
        removeClass: function(cls){
          const parts = String(cls || '').trim().split(/\s+/).filter(Boolean);
          for (const el of arr) {
            if (!el.classList) continue;
            if (parts.length === 0) el.className = '';
            else parts.forEach(function(c){ el.classList.remove(c); });
          }
          return obj;
        },
        toggleClass: function(cls, force){
          const parts = String(cls || '').trim().split(/\s+/).filter(Boolean);
          for (const el of arr) {
            if (!el.classList) continue;
            parts.forEach(function(c){ force === undefined ? el.classList.toggle(c) : el.classList.toggle(c, Boolean(force)); });
          }
          return obj;
        },
        hasClass: function(cls){ return arr.some(function(el){ return el.classList && el.classList.contains(cls); }); },
        on: function(evts, selOrFn, maybeFn){
          const delegate = typeof selOrFn === 'string' ? selOrFn : null;
          const handler = delegate ? maybeFn : selOrFn;
          if (typeof handler !== 'function') return obj;
          const names = String(evts || '').trim().split(/\s+/).filter(Boolean);
          for (const el of arr) {
            if (!el.addEventListener) continue;
            if (!el._jqListeners) el._jqListeners = [];
            for (const rawName of names) {
              const evtName = rawName.split('.')[0];
              const listener = delegate
                ? function(e){
                    const matched = e.target && e.target.closest ? e.target.closest(delegate) : null;
                    if (matched && el.contains(matched)) handler.call(matched, e);
                  }
                : function(e){ handler.call(el, e); };
              el.addEventListener(evtName, listener);
              el._jqListeners.push({ rawName, evtName, handler, listener });
            }
          }
          return obj;
        },
        off: function(evts, handler){
          const names = evts ? String(evts).trim().split(/\s+/).filter(Boolean) : null;
          for (const el of arr) {
            if (!el._jqListeners) continue;
            el._jqListeners = el._jqListeners.filter(function(item){
              const nameMatch = !names || names.some(function(n){ return n === item.rawName || n === item.evtName; });
              const fnMatch = !handler || item.handler === handler;
              if (nameMatch && fnMatch) {
                el.removeEventListener(item.evtName, item.listener);
                return false;
              }
              return true;
            });
          }
          return obj;
        },
        one: function(evts, fn){
          if (typeof fn !== 'function') return obj;
          const wrapped = function(e){ obj.off(evts, wrapped); return fn.call(this, e); };
          return obj.on(evts, wrapped);
        },
        click: function(fn){ return typeof fn === 'function' ? obj.on('click', fn) : obj.trigger('click'); },
        trigger: function(evtName){
          for (const el of arr) { if (el.dispatchEvent) el.dispatchEvent(new Event(evtName, { bubbles: true })); }
          return obj;
        },
        empty: function(){ for (const el of arr) el.innerHTML = ''; return obj; },
        append: function(content){
          for (const el of arr) {
            if (typeof content === 'string') el.insertAdjacentHTML('beforeend', content);
            else for (const child of toEls(content)) el.appendChild(child);
          }
          return obj;
        },
        prepend: function(content){
          for (const el of arr) {
            if (typeof content === 'string') el.insertAdjacentHTML('afterbegin', content);
            else for (const child of toEls(content).reverse()) el.insertBefore(child, el.firstChild);
          }
          return obj;
        },
        remove: function(){ for (const el of arr){ if (el.parentNode) el.parentNode.removeChild(el); } return obj; },
        show: function(){ for (const el of arr){ if (el.style) el.style.display = ''; } return obj; },
        hide: function(){ for (const el of arr){ if (el.style) el.style.display = 'none'; } return obj; },
        toggle: function(force){
          for (const el of arr) {
            if (!el.style) continue;
            const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
            const hidden = force !== undefined ? !force : view.getComputedStyle(el).display === 'none';
            el.style.display = hidden ? '' : 'none';
          }
          return obj;
        },
        ready: function(fn){
          if (typeof fn !== 'function') return obj;
          const targetDoc = ownerDocOf(arr[0]);
          const callback = ownedCallback(fn);
          if (targetDoc && targetDoc.readyState === 'loading') {
            targetDoc.addEventListener('DOMContentLoaded', () => callback(jQ), { once: true });
          } else {
            callback(jQ);
          }
          return obj;
        },
        is: function(sel){ return arr.some(function(el){ return el.matches && el.matches(sel); }); },
      };
      for (let i = 0; i < arr.length; i++) obj[i] = arr[i];
      return obj;
    }
    function jQ(sel, ctx){
      if (typeof sel === 'function') {
        const callback = ownedCallback(sel);
        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', () => callback(jQ), { once: true });
        } else {
          callback(jQ);
        }
        return wrap([document]);
      }
      return wrap(toEls(sel, ctx));
    }
    jQ.fn = {};
    jQ.extend = Object.assign;
    return jQ;
  }

  // Helper-runtime parent jQuery + cleanup_protector (matches JS-Slash-Runner parent_jquery.js & cleanup_protector.js)
  let jQueryShim = typeof window.jQuery === 'function' ? window.jQuery : createJQueryShim();
  if (ALLOW_HOST_DOM_MOUNT && HOST_PARENT && HOST_PARENT !== window) {
    try {
      const parentJQuery = typeof HOST_PARENT.$ === 'function' ? HOST_PARENT.$ : (typeof HOST_PARENT.jQuery === 'function' ? HOST_PARENT.jQuery : null);
      const parentDoc = HOST_PARENT.document;
      if (parentJQuery && parentDoc) {
        const recordedParentWrites = new Map();
        const writeOwners = (HOST_PARENT.__tavernParentWriteOwners instanceof Map)
          ? HOST_PARENT.__tavernParentWriteOwners
          : (HOST_PARENT.__tavernParentWriteOwners = new Map());
        const trackedHostListeners = [];
        const trackedJqEventTargets = new Set();
        const jqNs = '.th_' + String(WID).replace(/[^a-zA-Z0-9_-]/g, '_');
        const addJqNamespace = (events) => {
          if (typeof events === 'string') {
            return events
              .split(/\\s+/)
              .filter(Boolean)
              .map((tok) => (tok.endsWith(jqNs) ? tok : tok + jqNs))
              .join(' ');
          }
          if (events && typeof events === 'object') {
            const mapped = {};
            const keys = Object.keys(events);
            for (let i = 0; i < keys.length; i++){
              mapped[addJqNamespace(keys[i])] = events[keys[i]];
            }
            return mapped;
          }
          return events;
        };
        const markElementTree = (el) => {
          if (!el || typeof el !== 'object') return;
          if (el.nodeType === 1) {
            try { el.setAttribute('data-th-iframe-id', WID); } catch {}
          } else if (el.nodeType !== 11) {
            return;
          }
          let child = el.firstElementChild;
          while (child) {
            markElementTree(child);
            child = child.nextElementSibling;
          }
        };
        const isHtmlString = (str) => {
          if (typeof str !== 'string') return false;
          const trimmed = str.trim();
          return trimmed.length >= 3 && trimmed.startsWith('<') && trimmed.endsWith('>');
        };
        const stripInlineScripts = (html) =>
          String(html).replace(new RegExp('<script\\\\b[^>]*>[\\\\s\\\\S]*?</' + 'script\\\\s*>', 'gi'), '');
        const convertHtmlArgs = (args) => {
          const out = [];
          for (let i = 0; i < args.length; i++) {
            const arg = args[i];
            if (typeof arg === 'string' && /<[a-zA-Z!/]/.test(arg)) {
              if (typeof parentJQuery.parseHTML === 'function') {
                try {
                  const parsed = parentJQuery.parseHTML(arg, parentDoc, false) || [];
                  for (let j = 0; j < parsed.length; j++) markElementTree(parsed[j]);
                  out.push(parsed);
                  continue;
                } catch {}
              } else if (isHtmlString(arg)) {
                try {
                  const safeArg = stripInlineScripts(arg);
                  if (!safeArg.trim()) {
                    out.push([]);
                    continue;
                  }
                  const jq = parentJQuery(safeArg);
                  jq.each(function(){ markElementTree(this); });
                  out.push(jq);
                  continue;
                } catch {}
              }
            } else if (arg && typeof arg === 'object') {
              if (typeof arg.nodeType === 'number') {
                markElementTree(arg);
              } else if (Array.isArray(arg) || arg.jquery || typeof arg.length === 'number') {
                for (let j = 0; j < arg.length; j++) {
                  if (arg[j] && typeof arg[j] === 'object' && typeof arg[j].nodeType === 'number') {
                    markElementTree(arg[j]);
                  }
                }
              }
            }
            out.push(arg);
          }
          return out;
        };
        let parentDocumentProxy = null;
        let parentProxy = null;
        const unwrapParentTarget = (target) => {
          if (target === parentProxy) return HOST_PARENT;
          if (target === parentDocumentProxy) return parentDoc;
          if (Array.isArray(target)) {
            let changed = false;
            const mapped = target.map((item) => {
              if (item === parentProxy) { changed = true; return HOST_PARENT; }
              if (item === parentDocumentProxy) { changed = true; return parentDoc; }
              return item;
            });
            return changed ? mapped : target;
          }
          return target;
        };
        const customJQuery = function(selector, context){
          // Never mutate prototype of jQuery's shared rootjQuery singleton returned by $(readyFn)
          if (typeof selector === 'function') {
            return parentJQuery(selector);
          }
          selector = unwrapParentTarget(selector);
          if (context === parentProxy) context = HOST_PARENT;
          else if (context === parentDocumentProxy) context = parentDoc;
          if (isHtmlString(selector)) {
            if (typeof parentJQuery.parseHTML === 'function' && (context === undefined || context === parentDoc || context === document)) {
              const parsed = parentJQuery.parseHTML(selector, parentDoc, false) || [];
              for (let j = 0; j < parsed.length; j++) markElementTree(parsed[j]);
              const res = parentJQuery(parsed);
              if (res && typeof res === 'object') Object.setPrototypeOf(res, customJQuery.fn);
              return res;
            }
            const safeSelector = stripInlineScripts(selector);
            const res = parentJQuery(safeSelector, context);
            if (res && typeof res === 'object') Object.setPrototypeOf(res, customJQuery.fn);
            if (res && typeof res.each === 'function') res.each(function(){ markElementTree(this); });
            return res;
          }
          const res = parentJQuery(selector, context);
          if (res && typeof res === 'object') Object.setPrototypeOf(res, customJQuery.fn);
          return res;
        };
        Object.setPrototypeOf(customJQuery, parentJQuery);
        customJQuery.fn = customJQuery.prototype = Object.create(parentJQuery.fn);
        customJQuery.fn.constructor = customJQuery;
        ['append', 'prepend', 'before', 'after', 'html', 'replaceWith', 'wrap'].forEach((method) => {
          if (typeof parentJQuery.fn[method] !== 'function') return;
          customJQuery.fn[method] = function(...args){
            const converted = convertHtmlArgs(args);
            const res = parentJQuery.fn[method].apply(this, converted);
            if (res && res.jquery) Object.setPrototypeOf(res, customJQuery.fn);
            return res;
          };
        });
        if (typeof parentJQuery.fn.on === 'function') {
          customJQuery.fn.on = function(events, ...rest){
            for (let i = 0; i < this.length; i++) {
              if (this[i]) trackedJqEventTargets.add(this[i]);
            }
            const nsEvents = addJqNamespace(events);
            const res = parentJQuery.fn.on.apply(this, [nsEvents, ...rest]);
            if (res && res.jquery) Object.setPrototypeOf(res, customJQuery.fn);
            return res;
          };
        }
        if (typeof parentJQuery.fn.one === 'function') {
          customJQuery.fn.one = function(events, ...rest){
            for (let i = 0; i < this.length; i++) {
              if (this[i]) trackedJqEventTargets.add(this[i]);
            }
            const nsEvents = addJqNamespace(events);
            const res = parentJQuery.fn.one.apply(this, [nsEvents, ...rest]);
            if (res && res.jquery) Object.setPrototypeOf(res, customJQuery.fn);
            return res;
          };
        }
        if (typeof parentJQuery.fn.off === 'function') {
          customJQuery.fn.off = function(events, ...rest){
            const nsEvents = events === undefined ? jqNs : addJqNamespace(events);
            const res = parentJQuery.fn.off.apply(this, [nsEvents, ...rest]);
            if (res && res.jquery) Object.setPrototypeOf(res, customJQuery.fn);
            return res;
          };
        }
        // Dedicated per-target WeakMaps avoid colliding shared EventTarget.prototype methods
        // (e.g. window.addEventListener === document.addEventListener).
        const parentWinFnCache = new WeakMap();
        const parentDocFnCache = new WeakMap();
        const wrapTargetFunction = (fn, targetObj, proxyObj, cache) => {
          let cached = cache.get(fn);
          if (cached) return cached;
          // Transparent function Proxy preserves constructors (new Popup(...)) and static properties (Popup.show, URL.createObjectURL)
          // while binding this to the real target for ordinary method calls invoked via the proxy.
          cached = new Proxy(fn, {
            apply(f, thisArg, argArray){
              const receiver = (thisArg === proxyObj || thisArg === undefined) ? targetObj : thisArg;
              return Reflect.apply(f, receiver, argArray);
            },
          });
          cache.set(fn, cached);
          return cached;
        };
        const makeTrackedAddEventListener = (targetObj) => function(type, listener, options){
          if (typeof targetObj.addEventListener === 'function') {
            targetObj.addEventListener(type, listener, options);
            trackedHostListeners.push({ target: targetObj, type, listener, options });
          }
        };
        const makeTrackedRemoveEventListener = (targetObj) => function(type, listener, options){
          if (typeof targetObj.removeEventListener === 'function') {
            targetObj.removeEventListener(type, listener, options);
            const capture = typeof options === 'boolean' ? options : Boolean(options && options.capture);
            for (let i = trackedHostListeners.length - 1; i >= 0; i--){
              const item = trackedHostListeners[i];
              const itemCapture = typeof item.options === 'boolean' ? item.options : Boolean(item.options && item.options.capture);
              if (item.target === targetObj && item.type === type && item.listener === listener && itemCapture === capture) {
                trackedHostListeners.splice(i, 1);
              }
            }
          }
        };
        const parentDocAddEL = makeTrackedAddEventListener(parentDoc);
        const parentDocRemoveEL = makeTrackedRemoveEventListener(parentDoc);
        const parentWinAddEL = makeTrackedAddEventListener(HOST_PARENT);
        const parentWinRemoveEL = makeTrackedRemoveEventListener(HOST_PARENT);
        const recordParentWrite = (target, prop) => {
          if (!recordedParentWrites.has(prop)) {
            const exists = prop in target;
            let originalDesc;
            try { originalDesc = Object.getOwnPropertyDescriptor(target, prop); } catch {}
            recordedParentWrites.set(prop, {
              exists,
              originalDesc,
              originalValue: exists ? target[prop] : undefined,
            });
          }
          writeOwners.set(prop, WID);
        };
        parentDocumentProxy = new Proxy(parentDoc, {
          get(target, prop){
            if (prop === 'addEventListener') return parentDocAddEL;
            if (prop === 'removeEventListener') return parentDocRemoveEL;
            if (prop === 'createElement') {
              return function(tagName, options){
                const el = target.createElement(tagName, options);
                if (el && el.nodeType === 1) el.setAttribute('data-th-iframe-id', WID);
                return el;
              };
            }
            if (prop === 'createElementNS') {
              return function(ns, qualifiedName, options){
                const el = target.createElementNS(ns, qualifiedName, options);
                if (el && el.nodeType === 1) el.setAttribute('data-th-iframe-id', WID);
                return el;
              };
            }
            const val = Reflect.get(target, prop);
            if (typeof val === 'function') {
              const desc = Object.getOwnPropertyDescriptor(target, prop);
              if (desc && !desc.writable && !desc.configurable) return val;
              return wrapTargetFunction(val, target, parentDocumentProxy, parentDocFnCache);
            }
            return val;
          },
          set(target, prop, value){
            return Reflect.set(target, prop, value);
          },
          has(target, prop){
            return Reflect.has(target, prop);
          },
          defineProperty(target, prop, descriptor){
            return Reflect.defineProperty(target, prop, descriptor);
          },
          deleteProperty(target, prop){
            return Reflect.deleteProperty(target, prop);
          },
        });
        parentProxy = new Proxy(HOST_PARENT, {
          get(target, prop){
            if (prop === 'parent' || prop === 'window' || prop === 'self' || prop === 'top' || prop === 'globalThis') {
              return parentProxy;
            }
            if (prop === '$' || prop === 'jQuery') return customJQuery;
            if (prop === 'document') return parentDocumentProxy;
            if (prop === 'addEventListener') return parentWinAddEL;
            if (prop === 'removeEventListener') return parentWinRemoveEL;
            const val = Reflect.get(target, prop);
            if (typeof val === 'function') {
              const desc = Object.getOwnPropertyDescriptor(target, prop);
              if (desc && !desc.writable && !desc.configurable) return val;
              return wrapTargetFunction(val, target, parentProxy, parentWinFnCache);
            }
            return val;
          },
          set(target, prop, value){
            recordParentWrite(target, prop);
            return Reflect.set(target, prop, value);
          },
          defineProperty(target, prop, descriptor){
            recordParentWrite(target, prop);
            return Reflect.defineProperty(target, prop, descriptor);
          },
          deleteProperty(target, prop){
            recordParentWrite(target, prop);
            return Reflect.deleteProperty(target, prop);
          },
          has(target, prop){ return Reflect.has(target, prop); },
        });
        try {
          Object.defineProperty(window, 'parent', { get: () => parentProxy, set: () => {}, configurable: true, enumerable: true });
        } catch {}
        try {
          const topDesc = Object.getOwnPropertyDescriptor(window, 'top');
          if (!topDesc || topDesc.configurable) {
            Object.defineProperty(window, 'top', { get: () => parentProxy, set: () => {}, configurable: true, enumerable: true });
          }
        } catch {}
        try {
          const origCE = document.createElement.bind(document);
          document.createElement = function(tagName, options){
            const el = origCE(tagName, options);
            if (el && el.nodeType === 1) el.setAttribute('data-th-iframe-id', WID);
            return el;
          };
          const origCENS = document.createElementNS.bind(document);
          document.createElementNS = function(ns, qualifiedName, options){
            const el = origCENS(ns, qualifiedName, options);
            if (el && el.nodeType === 1) el.setAttribute('data-th-iframe-id', WID);
            return el;
          };
          if (typeof Node !== 'undefined' && Node.prototype && typeof Node.prototype.cloneNode === 'function') {
            const origClone = Node.prototype.cloneNode;
            Node.prototype.cloneNode = function(deep){
              const cloned = origClone.call(this, deep);
              try {
                const esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(WID) : WID;
                if (this.nodeType === 1 && typeof this.closest === 'function' && this.closest('[data-th-iframe-id="' + esc + '"]')) {
                  if (deep) markElementTree(cloned);
                  else if (cloned && cloned.nodeType === 1) cloned.setAttribute('data-th-iframe-id', WID);
                }
              } catch {}
              return cloned;
            };
          }
        } catch {}
        const cleanupParentDom = () => {
          for (let i = 0; i < trackedHostListeners.length; i++){
            const item = trackedHostListeners[i];
            try { item.target.removeEventListener(item.type, item.listener, item.options); } catch {}
          }
          trackedHostListeners.length = 0;
          if (typeof parentJQuery.fn.off === 'function') {
            try { parentJQuery(parentDoc).off(jqNs); } catch {}
            try { parentJQuery(HOST_PARENT).off(jqNs); } catch {}
            trackedJqEventTargets.forEach((targetEl) => {
              try { parentJQuery(targetEl).off(jqNs); } catch {}
            });
          }
          trackedJqEventTargets.clear();
          recordedParentWrites.forEach((state, prop) => {
            try {
              if (writeOwners.get(prop) !== WID) return;
              writeOwners.delete(prop);
              if (state.exists) {
                if (state.originalDesc) {
                  try { Object.defineProperty(HOST_PARENT, prop, state.originalDesc); return; } catch {}
                }
                HOST_PARENT[prop] = state.originalValue;
              } else {
                delete HOST_PARENT[prop];
              }
            } catch {}
          });
          recordedParentWrites.clear();
          try {
            const esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(WID) : WID;
            const tagged = Array.from(parentDoc.querySelectorAll('[data-th-iframe-id="' + esc + '"]'));
            for (let i = 0; i < tagged.length; i++) {
              const el = tagged[i];
              if (!el.parentElement || !el.parentElement.closest('[data-th-iframe-id="' + esc + '"]')) {
                el.remove();
              }
            }
          } catch {}
        };
        window.addEventListener('pagehide', cleanupParentDom, { once: true });
        jQueryShim = customJQuery;
      }
    } catch {}
  }

  if (jQueryShim.fn?.jquery) {
    const nativeReady = jQueryShim.fn.ready;
    jQueryShim.fn.ready = function(fn){
      const targetDocument = this[0];
      if (typeof fn !== 'function' || targetDocument?.nodeType !== 9 || targetDocument === document) {
        return nativeReady.apply(this, arguments);
      }
      // Card-created inner frames often use base$(theirDocument).ready(...).
      // jQuery's native ready queue belongs to the outer library instance.
      const notify = () => fn.call(targetDocument, jQueryShim);
      if (targetDocument.readyState === 'loading') targetDocument.addEventListener('DOMContentLoaded', notify, { once: true });
      else setTimeout(notify, 0);
      return this;
    };
  }
  window.__tavernScriptCallbacks = function(owner, id){
    // Lexical entry points also retain the registering script after a top-level await.
    const scopedJQ = new Proxy(jQueryShim, {
      apply(target, receiver, args){
        if (typeof args[0] === 'function') args[0] = ownedCallback(args[0], owner, id);
        const result = Reflect.apply(target, receiver, args);
        if (target.fn?.jquery && args[0]?.nodeType === 9) {
          const ready = result.ready;
          result.ready = function(fn){
            return ready.call(this, typeof fn === 'function' ? ownedCallback(fn, owner, id) : fn);
          };
        }
        return result;
      },
    });
    return {
      $: scopedJQ, jQuery: scopedJQ,
      eventOn: (evt, fn) => registerListener(evt, fn, 'on', owner, id),
      eventOnButton: (name, fn) => registerListener(buttonEvent(id, name), fn, 'on', owner, id),
      eventOnce: (evt, fn) => registerListener(evt, fn, 'once', owner, id),
      eventMakeFirst: (evt, fn) => registerListener(evt, fn, 'first', owner, id),
      eventMakeLast: (evt, fn) => registerListener(evt, fn, 'last', owner, id),
      eventClearEvent: (evt) => eventClearEvent(evt, id),
      eventClearAll: () => eventClearAll(id),
    };
  };

  // Safe in-memory localStorage & sessionStorage fallback inside opaque-origin sandbox="allow-scripts" iframes
  ['localStorage', 'sessionStorage'].forEach(function(storageKey){
    try {
      window[storageKey].getItem('__tavern_storage_probe__');
    } catch {
      const memStore = new Map();
      const fakeStorage = {
        getItem: function(k){ return memStore.has(String(k)) ? memStore.get(String(k)) : null; },
        setItem: function(k, v){ memStore.set(String(k), String(v)); },
        removeItem: function(k){ memStore.delete(String(k)); },
        clear: function(){ memStore.clear(); },
        key: function(i){ return Array.from(memStore.keys())[i] ?? null; },
        get length(){ return memStore.size; },
      };
      try { Object.defineProperty(window, storageKey, { value: fakeStorage, configurable: true }); } catch {}
    }
  });

  const tavern_events = eventTypes;
  const iframe_events = ${safeJsonForInlineScript(IFRAME_EVENT_TYPES)};
  TavernHelper.tavern_events = tavern_events;
  TavernHelper.iframe_events = iframe_events;

  window.triggerSlash = triggerSlash;
  window.getVariables = getVariables;
  window.getAllVariables = getAllVariables;
  window.getVariable = getVariable;
  window.replaceVariables = replaceVariables;
  window.insertVariables = insertVariables;
  window.insertOrAssignVariables = insertOrAssignVariables;
  window.deleteVariable = deleteVariable;
  window.updateVariablesWith = updateVariablesWith;
  window.getChatMessages = getChatMessages;
  window.setChatMessages = setChatMessages;
  window.createChatMessages = createChatMessages;
  window.deleteChatMessages = deleteChatMessages;
  window.rotateChatMessages = rotateChatMessages;
  window.getCurrentMessageId = getCurrentMessageId;
  window.getLastMessageId = getLastMessageId;
  window.substitudeMacros = substitudeMacros;
  window.substituteMacros = substituteMacros;
  window.eventOn = eventOn;
  window.eventOnButton = eventOnButton;
  window.eventOnce = eventOnce;
  window.eventEmit = eventEmit;
  window.eventEmitAndWait = eventEmitAndWait;
  window.eventMakeLast = eventMakeLast;
  window.eventMakeFirst = eventMakeFirst;
  window.eventRemoveListener = eventRemoveListener;
  window.eventClearEvent = eventClearEvent;
  window.eventClearListener = eventClearListener;
  window.eventClearAll = eventClearAll;
  window.injectPrompts = injectPrompts;
  window.uninjectPrompts = uninjectPrompts;
  window.generate = generate;
  window.generateRaw = generateRaw;
  window.getWorldbookNames = getWorldbookNames;
  window.getCharWorldbookNames = getCharWorldbookNames;
  window.getCharLorebooks = getCharLorebooks;
  window.getLorebookSettings = getLorebookSettings;
  window.getTavernHelperVersion = getTavernHelperVersion;
  window.getTavernVersion = getTavernVersion;
  window.getWorldbook = getWorldbook;
  window.replaceWorldbook = replaceWorldbook;
  window.updateWorldbookWith = updateWorldbookWith;
  window.createWorldbookEntries = createWorldbookEntries;
  window.deleteWorldbookEntries = deleteWorldbookEntries;
  window.getLorebookEntries = getWorldbook;
  window.setLorebookEntries = replaceWorldbook;
  window.createLorebookEntries = createWorldbookEntries;
  window.deleteLorebookEntries = deleteWorldbookEntries;
  window.getScriptId = getScriptId;
  window.getScriptName = getScriptName;
  Object.assign(window, { getButtonEvent, getScriptButtons, replaceScriptButtons, appendInexistentScriptButtons, getRequestHeaders });
  window.getIframeName = getIframeName;
  window.getCurrentCharacterName = getCurrentCharacterName;
  window.getCharData = getCharData;
  Object.assign(window, {
    isPresetNormalPrompt,
    isPresetSystemPrompt,
    isPresetPlaceholderPrompt,
    getPresetNames,
    getLoadedPresetName,
    getPreset,
    replacePreset,
    setPreset,
    updatePresetWith,
    createPreset,
    createOrReplacePreset,
    deletePreset,
    renamePreset,
    loadPreset,
    isCharacterTavernRegexesEnabled,
    getTavernRegexes,
    replaceTavernRegexes,
    updateTavernRegexesWith,
    callGenericPopup,
    Popup: PopupCompat,
    POPUP_TYPE: POPUP_TYPE_FALLBACK,
    POPUP_RESULT: POPUP_RESULT_FALLBACK,
  });
  window.TavernHelper = TavernHelper;
  window.SillyTavern = SillyTavern;
  window.default_preset = DEFAULT_PRESET;
  window.getScriptInfo = getScriptInfo;
  window.replaceScriptInfo = replaceScriptInfo;
  window.updateScriptButtonsWith = updateScriptButtonsWith;
  window.getAllEnabledScriptButtons = getAllEnabledScriptButtons;
  if (ALLOW_HOST_DOM_MOUNT) {
    try {
      if (HOST_PARENT && HOST_PARENT !== window) {
        const stack = Array.isArray(HOST_PARENT.__tavernRuntimeStack)
          ? HOST_PARENT.__tavernRuntimeStack
          : (HOST_PARENT.__tavernRuntimeStack = []);
        const entry = {
          wid: WID,
          scope: RUNTIME_SCOPE,
          th: TavernHelper,
          pm: presetManagerShim,
          getLocalButtons: getLocalEnabledScriptButtons,
        };
        stack.push(entry);
        const pickPrimary = () => {
          const globalEntry = stack.find((item) => item && item.scope === 'global');
          return globalEntry || (stack.length > 0 ? stack[stack.length - 1] : null);
        };
        const syncPrimary = () => {
          const primary = pickPrimary();
          if (primary) {
            HOST_PARENT.TavernHelper = primary.th;
            HOST_PARENT.__tavernPresetManager = primary.pm;
          } else {
            delete HOST_PARENT.TavernHelper;
            delete HOST_PARENT.__tavernPresetManager;
          }
        };
        syncPrimary();
        window.addEventListener('pagehide', () => {
          try {
            const idx = stack.indexOf(entry);
            if (idx >= 0) stack.splice(idx, 1);
            syncPrimary();
          } catch {}
        }, { once: true });
      }
    } catch {}
  }
  window.Mvu = Mvu;
  window.registerMvuSchema = registerMvuSchema;
  window.registerVariableSchema = registerVariableSchemaUiOnly;
  window.initializeGlobal = initializeGlobal;
  window.waitGlobalInitialized = waitGlobalInitialized;
  window.errorCatched = errorCatched;
  window.tavern_events = tavern_events;
  window.iframe_events = iframe_events;
  window.regex_placement = regex_placement;
  TavernHelper.regex_placement = regex_placement;
  window.jQuery = jQueryShim;
  window.$ = jQueryShim;

  try {
    const parentEvents = HOST_PARENT.SillyTavern?.getContext().eventSource;
    if (parentEvents && HOST_PARENT !== window) {
      const updated = (name, entries) => {
        WORLDBOOK_CACHE.set(name, cloneDeep(entries));
        emitLocal(eventTypes.WORLDINFO_UPDATED, [name, entries]);
      };
      parentEvents.on(eventTypes.WORLDINFO_UPDATED, updated);
      window.addEventListener('pagehide', () => parentEvents.removeListener(eventTypes.WORLDINFO_UPDATED, updated), { once: true });
    }
  } catch { /* Opaque floor frames use their own worldbook bridge. */ }

  let activeGenAbort = null;
  window.addEventListener('message', function(evt){
    const msg = evt && evt.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'tavern:previewSettlement') {
      if (!${Boolean(opts.helperRuntime && opts.previewSettlement)} || evt.source !== HOST_PARENT ||
          !writeTurnId || msg.turnId !== writeTurnId) return;
      const scope = statWriteScope();
      const snapshot = makeMvuSnapshot(STAT);
      const previous = helperHostChat()?.slice(0, -1).findLast(row => !row.is_user && !row.is_system);
      const before = previous?.variables?.[previous.swipe_id ?? 0]?.stat_data ?? STAT;
      void emitLocalAsync(MVU_EVENTS.VARIABLE_UPDATE_ENDED, [snapshot, makeMvuSnapshot(before)]).then(() => {
        if (JSON.stringify(scope) !== JSON.stringify(statWriteScope())) return;
        HOST_PARENT.postMessage({ widgetId: WID, type: 'tavern:settlementPreview', scope, statData: snapshot.stat_data }, '*');
      });
      return;
    }
    if (msg.type === 'tavern:hostEvent' && typeof msg.event === 'string' && msg.event) {
      if (evt.source !== HOST_PARENT && evt.source !== window) return;
      if (typeof msg.originWidgetId === 'string' && msg.originWidgetId && msg.originWidgetId === WID) return;
      // Once any floor is sent (by a script or by the user typing), the staged /trigger text is
      // consumed; keeping it would let a later bare /trigger resend an old line.
      if (msg.event === tavern_events.MESSAGE_SENT) STAGED_INPUT = '';
      const done = emitLocal(msg.event, Array.isArray(msg.args) ? msg.args : []);
      postH();
      if (done && typeof done.then === 'function') done.then(postH, postH);
      return;
    }
    if (msg.type === 'tavern:apiProxyResponse' || msg.type === 'tavern:scriptButtonClick' || msg.type === 'tavern:prepareGeneration') {
      if (evt.source !== HOST_PARENT && evt.source !== window) return;
      if (msg.type === 'tavern:apiProxyResponse') {
        if (msg.widgetId === WID) apiRequests.get(msg.requestId)?.(msg);
      } else if (msg.type === 'tavern:scriptButtonClick') {
        if (typeof msg.scriptId === 'string' && typeof msg.buttonName === 'string') {
          emitLocal(buttonEvent(msg.scriptId, msg.buttonName), []);
        }
      } else if (typeof msg.requestId === 'string') {
        const reqId = msg.requestId;
        const userText = typeof msg.userText === 'string' ? msg.userText : '';
        const genType = typeof msg.generationType === 'string' && msg.generationType ? msg.generationType : 'normal';
        const shouldEmitHost = msg.emitHostEvents !== false;
        if (activeGenAbort) {
          try { activeGenAbort.abort(); } catch {}
        }
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        activeGenAbort = controller;
        (async function(){
          try {
            // Strip any stale pending user placeholder from an earlier cancelled send
            for (let i = CHAT.length - 1; i >= 0; i--){
              if (CHAT[i] && CHAT[i].__pendingUser) CHAT.splice(i, 1);
            }
            const nextId = CHAT.length > 0 ? (Number(CHAT[CHAT.length - 1].message_id) || 0) + 1 : 0;
            CHAT.push({
              message_id: nextId,
              name: USER,
              role: 'user',
              is_user: true,
              is_system: false,
              is_hidden: false,
              mes: userText,
              message: userText,
              __pendingUser: true,
            });
            LAST_MESSAGE_ID = nextId;
            const userChatIndex = getLastMessageId();
            const options = {
              automatic_trigger: false,
              quiet_prompt: false,
              quietToLoud: false,
              signal: controller ? controller.signal : undefined,
            };
            await emitPairAndWaitOpts(shouldEmitHost, tavern_events.MESSAGE_SENT, eventTypes.MESSAGE_SENT, userChatIndex);
            await emitPairAndWaitOpts(shouldEmitHost, tavern_events.USER_MESSAGE_RENDERED, eventTypes.USER_MESSAGE_RENDERED, userChatIndex);
            await emitPairAndWaitOpts(shouldEmitHost, tavern_events.GENERATION_STARTED, eventTypes.GENERATION_STARTED, genType, options, false);
            await emitPairAndWaitOpts(shouldEmitHost, tavern_events.GENERATION_AFTER_COMMANDS, eventTypes.GENERATION_AFTER_COMMANDS, genType, options, false);
            const prompts = await resolveActiveInjectedPrompts();
            if (parentContext()?.eventSource || LISTENERS.has(tavern_events.CHAT_COMPLETION_PROMPT_READY) || LISTENERS.has(tavern_events.CHAT_COMPLETION_SETTINGS_READY)) {
              const source = parentContext()?.chat ?? CHAT;
              const chat = source.map(m => ({ role: m.is_user ? 'user' : m.is_system ? 'system' : 'assistant', content: m.mes ?? m.message ?? '' }));
              if (!chat.length || chat.at(-1).role !== 'user' || chat.at(-1).content !== userText) chat.push({ role: 'user', content: userText });
              if (Array.isArray(msg.priorPrompts)) {
                for (let pi = 0; pi < msg.priorPrompts.length; pi++){
                  const pp = msg.priorPrompts[pi];
                  if (pp && typeof pp.content === 'string' && pp.content.trim()) {
                    chat.push({
                      role: pp.role === 'user' || pp.role === 'assistant' ? pp.role : 'system',
                      content: pp.content,
                    });
                  }
                }
              }
              const originals = new Map(chat.map(message => [message, { ...message }]));
              const priorMessages = Array.from(originals.values());
              const payload = { chat, dryRun: false };
              await emitPairAndWaitOpts(shouldEmitHost, tavern_events.CHAT_COMPLETION_PROMPT_READY, eventTypes.CHAT_COMPLETION_PROMPT_READY, payload);
              const request = { type: genType, messages: payload.chat };
              await emitPairAndWaitOpts(shouldEmitHost, tavern_events.CHAT_COMPLETION_SETTINGS_READY, eventTypes.CHAT_COMPLETION_SETTINGS_READY, request);
              const idPrefix = typeof msg.idPrefix === 'string' && msg.idPrefix ? msg.idPrefix : 'request-';
              if (!controller?.signal.aborted) {
                for (const [index, message] of request.messages.entries()) {
                  const text = typeof message.content === 'string' ? message.content : (Array.isArray(message.content)
                    ? message.content.filter(part => part.type === 'text').map(part => part.text).join('\\n') : '');
                  // Another listener may insert a message ahead of this one, or copy the request.
                  const original = originals.get(message) ?? priorMessages.filter(row => row.role === message.role && row.content && text.startsWith(row.content))
                    .sort((a, b) => b.content.length - a.content.length)[0];
                  const addition = !original ? text : text.startsWith(original.content) ? text.slice(original.content.length) : '';
                  if (addition.trim()) {
                    prompts.push({ id: idPrefix + index, content: addition.trim(), role: message.role, position: 'in_chat', depth: 0 });
                  }
                }
              }
            }
            HOST_PARENT.postMessage({ widgetId: WID, type: 'tavern:prepareGenerationResult', requestId: reqId, prompts }, '*');
          } catch (e) {
            reportScriptError('prepareGeneration', e);
            HOST_PARENT.postMessage({ widgetId: WID, type: 'tavern:prepareGenerationResult', requestId: reqId, prompts: [] }, '*');
          } finally {
            if (activeGenAbort === controller) activeGenAbort = null;
          }
        })();
      }
      return;
    }
    // All remaining inbound host responses & sync messages MUST originate from HOST_PARENT.
    if (evt.source !== HOST_PARENT) return;
    if (msg.type === 'tavern:worldbookResponse' && typeof msg.requestId === 'string') {
      const pending = PENDING_WB_REQS.get(msg.requestId);
      if (pending) {
        PENDING_WB_REQS.delete(msg.requestId);
        pending.resolve(Array.isArray(msg.entries) ? msg.entries : [], Boolean(msg.found));
      }
      return;
    }
    if (msg.type === 'tavern:mutateMessagesResult' && typeof msg.requestId === 'string') {
      const pending = PENDING_MSG_REQS.get(msg.requestId);
      if (pending) pending.resolve(Array.isArray(msg.results) ? msg.results : []);
      return;
    }
    if (msg.type === 'tavern:presetMutationResult' && typeof msg.requestId === 'string') {
      const resolve = PENDING_PRESET_MUTATIONS.get(msg.requestId);
      if (resolve) resolve({ ok: Boolean(msg.ok), preset: msg.preset || null, regexes: Array.isArray(msg.regexes) ? msg.regexes : null });
      return;
    }
    if (msg.type === 'tavern:presetGetResponse' && typeof msg.requestId === 'string') {
      const resolve = PENDING_PRESET_GETS.get(msg.requestId);
      if (resolve) resolve(Boolean(msg.found), msg.preset || null);
      return;
    }
    if (msg.type === 'tavern:regexGetResponse' && typeof msg.requestId === 'string') {
      const resolve = PENDING_REGEX_GETS.get(msg.requestId);
      if (resolve) resolve(Boolean(msg.found), Array.isArray(msg.regexes) ? msg.regexes : []);
      return;
    }
    if (msg.type === 'tavern:cardSync') {
      if (typeof msg.cardId === 'string') CARD_ID = msg.cardId;
      if (typeof msg.charName === 'string' && msg.charName) CHAR = msg.charName;
      if (msg.charData && typeof msg.charData === 'object') CHAR_DATA = cloneDeep(msg.charData);
      if (msg.customExtensions && typeof msg.customExtensions === 'object') EXT = cloneDeep(msg.customExtensions);
      if ('charWorldbookName' in msg) CHAR_WORLDBOOK_NAME = msg.charWorldbookName ?? null;
      if (Array.isArray(msg.worldbookNames)) WORLDBOOK_NAMES = msg.worldbookNames.slice();
      if (Array.isArray(msg.charRegexes)) {
        REGEX_BUCKETS.character = cloneDeep(msg.charRegexes);
        if (CHAR) CHAR_REGEX_CACHE.set(CHAR, cloneDeep(msg.charRegexes));
        syncLiveRegexScriptsFromBuckets();
      }
      return;
    }
    if (msg.type === 'tavern:presetSync') {
      const prevConfirmed = LAST_CONFIRMED_PRESET_NAME;
      if (Array.isArray(msg.presetNames)) PRESET_NAMES = msg.presetNames.slice();
      if (typeof msg.activePresetName === 'string') ACTIVE_PRESET_NAME = msg.activePresetName;
      if (msg.activePresetData && typeof msg.activePresetData === 'object') {
        PRESET_CACHE.set('in_use', cloneDeep(msg.activePresetData));
        if (ACTIVE_PRESET_NAME) PRESET_CACHE.set(ACTIVE_PRESET_NAME, cloneDeep(msg.activePresetData));
      } else if ('activePresetData' in msg && msg.activePresetData === null) {
        PRESET_CACHE.delete('in_use');
        if (!msg.activePresetName) ACTIVE_PRESET_NAME = '';
      }
      if (Array.isArray(msg.globalRegexes)) REGEX_BUCKETS.global = cloneDeep(msg.globalRegexes);
      if (Array.isArray(msg.presetRegexes)) REGEX_BUCKETS.preset = cloneDeep(msg.presetRegexes);
      if (Array.isArray(msg.charRegexes)) {
        REGEX_BUCKETS.character = cloneDeep(msg.charRegexes);
        if (CHAR) CHAR_REGEX_CACHE.set(CHAR, cloneDeep(msg.charRegexes));
      }
      syncLiveRegexScriptsFromBuckets();
      if (ACTIVE_PRESET_NAME !== prevConfirmed) {
        LAST_CONFIRMED_PRESET_NAME = ACTIVE_PRESET_NAME;
        if (ACTIVE_PRESET_NAME) {
          emitLocal(eventTypes.PRESET_CHANGED, [{ apiId: 'openai', name: ACTIVE_PRESET_NAME }]);
          emitLocal(eventTypes.OAI_PRESET_CHANGED_AFTER, [{ name: ACTIVE_PRESET_NAME }]);
        }
      }
      return;
    }
    if (msg.type === 'tavern:worldbookSync') {
      if (Array.isArray(msg.worldbookNames)) {
        WORLDBOOK_NAMES = msg.worldbookNames.slice();
      }
      if (Array.isArray(msg.worldbooks)) {
        WORLDBOOKS = cloneDeep(msg.worldbooks);
        for (let i = 0; i < WORLDBOOKS.length; i++) {
          const b = WORLDBOOKS[i];
          if (b && b.name) WORLDBOOK_CACHE.set(b.name, cloneDeep(b.entries || []));
        }
      } else if (typeof msg.bookName === 'string' && Array.isArray(msg.entries)) {
        WORLDBOOK_CACHE.set(msg.bookName, cloneDeep(msg.entries));
      }
      return;
    }
    if (msg.type === 'tavern:chatChanged') {
      SCOPED_VARS.chat = {};
      chatId = msg.chatId || 'default';
      emitLocal(tavern_events.CHAT_CHANGED, [chatId]);
      return;
    }
    if (msg.type === 'tavern:scopedVarsSync') {
      if (typeof msg.rev === 'number') {
        if (msg.rev <= LAST_SCOPED_REV) return;
        LAST_SCOPED_REV = msg.rev;
      }
      const isSelfOrigin = typeof msg.originWidgetId === 'string' && msg.originWidgetId === WID;
      if (msg.scopedVariables && typeof msg.scopedVariables === 'object') {
        if (msg.scopedVariables.global && typeof msg.scopedVariables.global === 'object') SCOPED_VARS.global = cloneDeep(msg.scopedVariables.global);
        if (msg.scopedVariables.preset && typeof msg.scopedVariables.preset === 'object') SCOPED_VARS.preset = cloneDeep(msg.scopedVariables.preset);
        if (msg.scopedVariables.character && typeof msg.scopedVariables.character === 'object') SCOPED_VARS.character = cloneDeep(msg.scopedVariables.character);
        if (msg.scopedVariables.chat && typeof msg.scopedVariables.chat === 'object') SCOPED_VARS.chat = cloneDeep(msg.scopedVariables.chat);
        if (msg.scopedVariables.script && typeof msg.scopedVariables.script === 'object') {
          SCOPED_VARS.script = Object.assign(Object.create(null), cloneDeep(msg.scopedVariables.script));
        }
        if (!isSelfOrigin) eventEmit('VARIABLES_UPDATED', STAT);
      } else if (typeof msg.scope === 'string' && msg.data && typeof msg.data === 'object') {
        if (msg.scope === 'script') {
          const key = String(msg.scriptId || '__default__');
          SCOPED_VARS.script[key] = cloneDeep(msg.data);
        } else if (msg.scope === 'chat' || msg.scope === 'global' || msg.scope === 'character' || msg.scope === 'preset') {
          SCOPED_VARS[msg.scope] = cloneDeep(msg.data);
        }
        if (!isSelfOrigin) eventEmit('VARIABLES_UPDATED', STAT);
      }
      return;
    }
    if (msg.type === 'tavern:statSync' && msg.statData && typeof msg.statData === 'object') {
      if (typeof msg.chatSlot === 'string') chatId = msg.chatSlot;
      if (typeof msg.activeGreetingIndex === 'number') writeGreetingIndex = msg.activeGreetingIndex;
      // P1-1: Sync latest turn into mutable CHAT & LAST_MESSAGE_ID before firing turn events
      const hadPendingUser = CHAT.some(function(m){ return Boolean(m && m.__pendingUser); });
      if (hadPendingUser && (msg.turnCountChanged || msg.latestTurn)) {
        for (let i = CHAT.length - 1; i >= 0; i--){
          if (CHAT[i] && CHAT[i].__pendingUser) CHAT.splice(i, 1);
        }
        LAST_MESSAGE_ID = CHAT.length > 0 ? (Number(CHAT[CHAT.length - 1].message_id) || 0) : 0;
      }
      const prevLastId = LAST_MESSAGE_ID;
      let rolledBack = false;
      if (msg.latestTurn && typeof msg.latestTurn === 'object' && typeof msg.latestTurn.index === 'number') {
        const lt = msg.latestTurn;
        writeTurnId = lt.turnId ?? null;
        const turnObj = {
          message_id: lt.index,
          name: CHAR,
          role: 'assistant',
          is_user: false,
          is_system: false,
          is_hidden: false,
          mes: typeof lt.narrative === 'string' ? lt.narrative : '',
          message: typeof lt.narrative === 'string' ? lt.narrative : '',
          data: { stat_data: cloneDeep(msg.statData) },
          extra: {},
        };
        const existingIdx = CHAT.findIndex(function(m){ return m.message_id === lt.index; });
        if (existingIdx >= 0) CHAT[existingIdx] = turnObj;
        else {
          CHAT.push(turnObj);
          CHAT.sort(function(a, b){ return a.message_id - b.message_id; });
        }
        if (lt.index > LAST_MESSAGE_ID) LAST_MESSAGE_ID = lt.index;
        else if (lt.index < LAST_MESSAGE_ID) {
          for (let i = CHAT.length - 1; i >= 0; i--){
            if (CHAT[i].message_id > lt.index) CHAT.splice(i, 1);
          }
          LAST_MESSAGE_ID = lt.index;
          rolledBack = true;
        }
      } else if (typeof msg.lastMessageId === 'number') {
        if (msg.lastMessageId === 0) writeTurnId = null;
        if (msg.lastMessageId > LAST_MESSAGE_ID) {
          LAST_MESSAGE_ID = msg.lastMessageId;
        } else if (msg.lastMessageId < LAST_MESSAGE_ID) {
          for (let i = CHAT.length - 1; i >= 0; i--){
            if (CHAT[i].message_id > msg.lastMessageId) CHAT.splice(i, 1);
          }
          LAST_MESSAGE_ID = msg.lastMessageId;
          rolledBack = true;
        }
      }
      const publicLastId = getLastMessageId();
      if (rolledBack) {
        emitLocal(tavern_events.MESSAGE_DELETED, [publicLastId]);
      }

      const incomingLastId = typeof msg.lastMessageId === 'number' ? msg.lastMessageId : LAST_MESSAGE_ID;
      const isNewTurn = Boolean(msg.turnCountChanged) && incomingLastId > prevLastId;

      // P1-2: Skip duplicate variable events when incoming statData matches current state or local echo
      const curStatJson = canonicalJson(STAT);
      const incomingStatJson = canonicalJson(msg.statData);
      pendingHostWrite = null;
      const isLocalEcho = incomingStatJson === LAST_PUSHED_STAT_JSON;
      if (isLocalEcho) LAST_PUSHED_STAT_JSON = '';
      const statChanged = incomingStatJson !== curStatJson && !isLocalEcho;

      // The server parsed these commands before it stripped the update block from the narrative.
      const commands = isNewTurn ? msg.latestTurn?.mvuCommands : undefined;
      if (statChanged || commands?.length || isNewTurn) {
        const prevSnap = makeMvuSnapshot(STAT);
        STAT = cloneDeep(msg.statData);
        syncFloorVariables();
        const incomingSnap = makeMvuSnapshot(STAT);
        const initializing = !mvuInitEmitted && Object.keys(STAT).length > 0;
        if (initializing) {
          mvuInitEmitted = true;
          runRegisteredSchemas(STAT, true);
          emitMvuEvent(MVU_EVENTS.VARIABLE_INITIALIZED, makeMvuSnapshot(STAT), CURRENT_ID);
        }
        if (!initializing || isNewTurn) {
          emitMvuEvent(MVU_EVENTS.VARIABLE_UPDATE_STARTED, prevSnap, incomingSnap);
          if (commands?.length) emitMvuEvent(MVU_EVENTS.COMMAND_PARSED, prevSnap, commands, msg.latestTurn.narrative);
          emitMvuEvent(MVU_EVENTS.BEFORE_MESSAGE_UPDATE, { variables: incomingSnap, message_id: publicLastId, message_content: msg.latestTurn?.narrative || '' });
          if (!initializing) runRegisteredSchemas(STAT, true);
          const finalSnap = makeMvuSnapshot(STAT);
          const beforeHandlers = canonicalJson(STAT);
          emitMvuEvent(MVU_EVENTS.VARIABLE_UPDATE_ENDED, finalSnap, prevSnap);
          if (${Boolean(opts.helperRuntime)} && isNewTurn && beforeHandlers === canonicalJson(STAT) &&
              beforeHandlers !== canonicalJson(finalSnap.stat_data)) {
            pushStatUpdate(finalSnap.stat_data, prevSnap, { type: 'message' }, false);
          }
        }
        if (statChanged) emitLocal('VARIABLES_UPDATED', [STAT]);
      }

      if (isNewTurn) {
        emitLocal(tavern_events.MESSAGE_RECEIVED, [publicLastId, 'normal']);
        emitLocal(tavern_events.GENERATION_ENDED, [publicLastId]);
        emitLocal(tavern_events.CHARACTER_MESSAGE_RENDERED, [publicLastId, 'normal']);
      }
      if (statChanged || isNewTurn) postH();
    }
  });

  let lastSentH = -1;
  function measureContentHeight(){
    const body = document.body;
    if (!body) return 0;
    const cs = window.getComputedStyle(body);
    const padBottom = parseFloat(cs.paddingBottom) || 0;
    const scrollY = window.scrollY || window.pageYOffset || 0;
    const vh = window.innerHeight || 0;
    let maxBottom = 0;
    let hasViewportElement = false;
    for (let i = 0; i < body.children.length; i++){
      const el = body.children[i];
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'LINK') continue;
      const ecs = window.getComputedStyle(el);
      // Skip fixed overlays so they never cause viewport-height growth feedback loops
      if (ecs.position === 'fixed') {
        hasViewportElement = true;
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.height > 0 || rect.width > 0) {
        // Avoid feedback loop when an element stretches to 100vh of the iframe viewport
        if (vh > 0 && Math.abs(rect.height - vh) <= 2 && /100vh|100dvh/i.test(el.getAttribute('style') || '')) {
          hasViewportElement = true;
          continue;
        }
        const mb = parseFloat(ecs.marginBottom) || 0;
        maxBottom = Math.max(maxBottom, rect.bottom + scrollY + mb);
      }
    }
    if (maxBottom > 0) return Math.ceil(maxBottom + padBottom);
    const fallback = Math.ceil(body.offsetHeight || 0);
    // Full-viewport (position: fixed or 100vh) frontends have no flow height; return a
    // constant non-viewport-dependent height so they remain visible without causing feedback loops.
    if (hasViewportElement && fallback < 120) return 520;
    return fallback;
  }
  function postH(){
    try {
      const h = measureContentHeight();
      if (h > 0 && h !== lastSentH) {
        lastSentH = h;
        HOST_PARENT.postMessage({ widgetId: WID, type: 'tavern:resize', height: h }, '*');
      }
    } catch(e){}
  }
  let measurementPending = false;
  function schedulePostH(){
    if (measurementPending) return;
    measurementPending = true;
    const measure = () => { measurementPending = false; postH(); };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(measure);
    else setTimeout(measure, 0);
  }
  window.addEventListener('load', function(){
    if (!${Boolean(opts.helperRuntime)}) {
      emitLocal(iframe_events.MESSAGE_IFRAME_RENDER_ENDED, [WID]);
      relayEventToHost(iframe_events.MESSAGE_IFRAME_RENDER_ENDED, [WID]);
    }
    schedulePostH();
  });
  window.addEventListener('resize', schedulePostH);
  document.addEventListener('load', schedulePostH, true);
  document.addEventListener('click', schedulePostH, true);
  document.addEventListener('transitionend', schedulePostH, true);
  document.addEventListener('animationend', schedulePostH, true);
  window.addEventListener('DOMContentLoaded', function(){
    if (!${Boolean(opts.helperRuntime)}) {
      emitLocal(iframe_events.MESSAGE_IFRAME_RENDER_STARTED, [WID]);
      relayEventToHost(iframe_events.MESSAGE_IFRAME_RENDER_STARTED, [WID]);
    }
    if (document.body) {
      const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(schedulePostH) : null;
      let observing = false;
      function updateSizeObserver(){
        if (!ro) return;
        // Nested card frames can set their own height inside a ResizeObserver. Observing
        // their ancestors in the same delivery makes Chromium defer those notifications.
        // Their height/style mutations already reach our outer MutationObserver.
        const enabled = !document.body.querySelector('iframe');
        if (enabled === observing) return;
        observing = enabled;
        if (!enabled) { ro.disconnect(); return; }
        ro.observe(document.body);
        for (let i = 0; i < document.body.children.length; i++){
          const el = document.body.children[i];
          if (el.tagName !== 'SCRIPT' && el.tagName !== 'STYLE') ro.observe(el);
        }
      }
      updateSizeObserver();
      if (typeof MutationObserver !== 'undefined') {
        new MutationObserver(records => {
          if (records.some(record => record.type === 'childList')) updateSizeObserver();
          schedulePostH();
        }).observe(document.body, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['class', 'style', 'height', 'width', 'open', 'hidden', 'aria-expanded'],
        });
      }
      document.fonts?.addEventListener('loadingdone', schedulePostH);
    }
    schedulePostH();
    if (IS_HELPER_RUNTIME) {
      setTimeout(function(){
        emitLocal(eventTypes.SETTINGS_LOADED, []);
        emitLocal(eventTypes.APP_READY, []);
      }, 0);
    }
  });
})();
</script>`;

  const baseStyle = `<meta name="referrer" content="no-referrer" /><style>
html,body{margin:0;padding:4px;height:auto!important;min-height:0!important;background:transparent;color:#e5d9c3;font-family:"Noto Serif SC","Source Han Serif SC",system-ui,sans-serif;box-sizing:border-box;}
*,*::before,*::after{box-sizing:inherit;}
</style>`;

  // Only inspect the document prolog. Card scripts and templates can contain literal HTML tags.
  const prolog = /\s+|<!--[\s\S]*?-->|<!doctype\b[^>]*>|<(html|head)(?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*>/iy;
  let htmlEnd = 0;
  for (let token = prolog.exec(rawHtml); token; token = prolog.exec(rawHtml)) {
    const tag = token[1]?.toLowerCase();
    if (tag === 'head') {
      return rawHtml.slice(0, prolog.lastIndex) + baseStyle + bridgeScript + rawHtml.slice(prolog.lastIndex);
    }
    if (tag === 'html') htmlEnd = prolog.lastIndex;
  }
  const head = `<head><meta charset="utf-8" />${baseStyle}${bridgeScript}</head>`;
  if (htmlEnd) return rawHtml.slice(0, htmlEnd) + head + rawHtml.slice(htmlEnd);
  return `<!doctype html><html>${head}<body>${rawHtml}</body></html>`;
}
