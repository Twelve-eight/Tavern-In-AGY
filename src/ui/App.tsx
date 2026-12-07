import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { App } from '@modelcontextprotocol/ext-apps';
import { z as zod4 } from 'zod4';
import * as lodash from 'lodash-es';
import * as jsYaml from 'js-yaml';
import type { MemoryPluginConfig, RegexScript, ScriptInjectedPrompt, TavernHelperScript, TavernHelperScriptButton } from '../core/types';
import { createChatApiFetch, type SandboxApiProxy, type SandboxProxyResult } from './sandbox-api-proxy';
import { installWindowExportBridge, type SandboxExportHandler } from './export-bridge';
import { createWorldInfoFetch, readWorldbook, type NativeWorldInfo, type WorldbookTarget } from './world-info';
import { createWorldbookWriteQueue } from './worldbook-write-queue';
import { stableStringify } from './stable-json';
import { callAppTool } from './app-rpc';
import { createContextEventSource, createFunctionToolRegistry, ST_EVENT_TYPES, type FunctionToolDefinition } from './st-context';
import { callGenericPopup, closeAllPopups, Popup, POPUP_RESULT, POPUP_TYPE } from './st-popup';
import { createHostToastr, type HostToastrOptions, type ToastLevel } from './st-host-toast';
import { isHelperScriptImportJson } from '../core/tavern-helper-compat';
import { countStoryFloors, resolveMemoryPluginConfig, splitTurnsByRecentFloors } from '../core/memory-engine';
import { MvuTreeView } from './MvuTreeView';
import { TavernFrontendHost, type CardFrontendPayload } from './TavernFrontendHost';
import { MvuZodRuntimeHost, type MvuZodRuntimeHandle } from './MvuZodRuntimeHost';
import { FloorRenderer } from './FloorRenderer';
import { RegexManager, type RegexImportMode, type RegexMutation, type RegexSummary } from './RegexManager';
import { ExternalWorldbookEditor } from './ExternalWorldbookEditor';
import { EmbeddedWorldbookEntryEditor } from './WorldbookEntryEditor';
import { isRegexImportJson, parseRegexImportJson } from '../core/regex-parser';
import { StoryFloor } from './StoryFloor';
import { preferredPanelHeight } from './panel-height';
import { buildChatRows, type ChatRowTarget } from './chat-rows';
import {
  ensureHostJQuery,
  isProseBeautifierScript,
  type SandboxMessageMutator,
  type SandboxMessageOp,
  type SandboxMessageResult,
  type SandboxScopedVariables,
  type SandboxStatUpdate,
  type SandboxWorldbookEntry,
} from './sandbox-shim';
import { unpackCharacterCardPng } from './png-unpack';

const hostToastr = createHostToastr();
const utf8Encoder = new TextEncoder();
const utf8ByteLength = (str: string): number => utf8Encoder.encode(str).length;

/**
 * Verifies that an incoming `postMessage` event comes from either the host window itself
 * or a managed `<iframe>` currently mounted inside the host document.
 * Opaque prose sandboxes (missing `allow-same-origin` or tagged `data-tavern-opaque-prose`)
 * are rejected whenever `allowOpaqueProse` is `false`.
 */
export function isManagedIframeSource(
  source: MessageEventSource | null,
  options: { allowOpaqueProse: boolean },
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
  hostWin: Window | undefined = typeof window !== 'undefined' ? window : undefined,
): boolean {
  if (!source) return false;
  if (hostWin && source === hostWin) return true;
  if (!doc || typeof doc.querySelectorAll !== 'function') return false;
  const frames = doc.querySelectorAll('iframe');
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i];
    if (frame.contentWindow === source) {
      const sandboxAttr = frame.getAttribute('sandbox');
      const isOpaqueProse =
        frame.hasAttribute('data-tavern-opaque-prose') ||
        (sandboxAttr !== null && !sandboxAttr.split(/\s+/).includes('allow-same-origin'));
      if (isOpaqueProse && !options.allowOpaqueProse) {
        return false;
      }
      return true;
    }
  }
  return false;
}

if (typeof window !== 'undefined') {
  const w = window as unknown as Record<string, unknown>;
  // Internal library handles read by same-origin sandbox iframes; never pollute public host globals unconditionally.
  w.__TAVERN_ZOD4__ = zod4;
  w.__TAVERN_LODASH__ = lodash;
  w.__TAVERN_YAML__ = {
    ...jsYaml,
    parse: jsYaml.load,
    stringify: jsYaml.dump,
  };
}

interface EmbeddedLoreEntrySummary {
  entryKey?: string;
  uid: string;
  comment: string;
  keys: string[];
  constant: boolean;
  enabled: boolean;
  order: number;
}

interface HelperScriptSummary extends Pick<TavernHelperScript, 'id' | 'button'> {
  index: number;
  name: string;
  enabled: boolean;
  charLength: number;
  contentHash?: string;
}

interface CardSummary {
  id: string;
  name: string;
  description: string;
  personality: string;
  scenario: string;
  firstMessage: string;
  allGreetings?: string[];
  activeGreetingIndex?: number;
  tags: string[];
  /** Full card fields for the ACTIVE card only, consumed by in-floor sandbox widgets. */
  charData?: CardFrontendPayload['charData'];
  avatarDataUrl?: string;
  avatar?: string;
  hasEmbeddedLorebook: boolean;
  embeddedLorebookName?: string;
  charWorldbookName?: string;
  embeddedLorebookCount: number;
  embeddedLorebookEntries?: EmbeddedLoreEntrySummary[];
  hasFrontendHtml?: boolean;
  hasHelperScripts?: boolean;
  regexScripts?: RegexSummary[];
  regexRevision?: string;
  helperScripts?: HelperScriptSummary[];
}

interface PresetPromptSummary {
  identifier: string;
  name: string;
  role: string;
  enabled: boolean;
  marker: boolean;
  isSectionHeader: boolean;
  charLength: number;
}

interface PresetSummary {
  id: string;
  name: string;
  regexCount: number;
  samplingMeta: Record<string, unknown>;
  prompts: PresetPromptSummary[];
  regexScripts?: RegexSummary[];
  regexRevision?: string;
  helperScripts?: HelperScriptSummary[];
}

interface LorebookSummary {
  id: string;
  name: string;
  entryCount: number;
  constantCount: number;
  scanDepth: number;
  tokenBudget: number;
}

interface LiveState {
  location: string;
  timeOfDay: string;
  mood: string;
  outfit: string;
  affection: number;
  inventory: string[];
  activeGoals: string[];
  summary: string;
}

interface WaveOption {
  label: string;
  category: string;
  text: string;
}

interface StoryTurnItem {
  turnId: string;
  index: number;
  userMessage?: string;
  narrative: string;
  displayNarrative?: string;
  memorySummary?: string;
  statsSnapshot?: {
    location?: string;
    mood?: string;
    outfit?: string;
    affection?: number;
  };
  createdAt: string;
}

interface ChatSlotSummary {
  slotId: string;
  storyKey: string;
  label: string;
  turnCount: number;
  updatedAt: string;
}

interface HistoryPage {
  turns: StoryTurnItem[];
  earlierFloorCount: number;
}

interface TavernConfig {
  enabled: boolean;
  allowExternalApiProxy?: boolean;
  allowHostDomHelperMount?: boolean;
  userName: string;
  userPersona: string;
  activeCardId: string | null;
  activePresetId: string | null;
  activeLorebookIds: string[];
  cooldownTurns: number;
  postHistoryRefreshInterval: number;
  enablePostHistoryInjection: boolean;
  statelessPerTurn?: boolean;
  directorMode?: boolean;
  directorSubagentType?: 'self' | 'story-writer';
  uiScale?: number;
  proseFontSize?: number;
  proseLineHeight?: number;
  maxReadingWidth?: number;
  enableRegexBeautify?: boolean;
  unknownTagMode?: 'fold' | 'keep' | 'hide';
  authorsNote?: string;
  authorsNoteEnabled?: boolean;
  visibleFloorLimit?: number;
  memoryPlugin?: MemoryPluginConfig;
}

interface BootstrapData {
  earlierFloorCount?: number;
  chatVariables?: Record<string, unknown>;
  statBeforePreview?: Record<string, unknown>;
  panelPreview?: true;
  addedResourceOrigins?: string[];
  config: TavernConfig;
  cards: CardSummary[];
  presets: PresetSummary[];
  lorebooks: LorebookSummary[];
  sessionState: LiveState;
  statData?: Record<string, unknown>;
  scopedVariables?: SandboxScopedVariables;
  latestOptions: WaveOption[];
  storyTurns: StoryTurnItem[];
  chatSlots?: ChatSlotSummary[];
  activeChatSlot?: string;
  globalRegexScripts?: RegexSummary[];
  globalRegexRevision?: string;
  globalHelperScripts?: HelperScriptSummary[];
  activeDisplayRegexScripts?: RegexScript[];
  dataDir: string;
}

type TabKey = 'chat' | 'cards' | 'presets' | 'lorebooks' | 'memory' | 'state';
type RegexScope = 'global' | 'preset' | 'card';

interface RegexTarget {
  scope: RegexScope;
  targetId?: string;
}

interface PendingRegexImport extends RegexTarget {
  fileName: string;
  jsonText: string;
  count: number;
}

/**
 * Hard cap for a single persisted scoped-variable bucket. Protects `sessions/default.json`
 * from being inflated by base64 blobs, battle logs, or runaway tick state. 256 KB is far above
 * anything a normal card stores in chat/script scope, and far below anything that would make the
 * full-file `saveSession` rewrite hurt.
 */
const MAX_SCOPED_VARS_JSON_CHARS = 256_000;
/** Warn once per bucket so a per-tick writer cannot flood the console. */
const scopedOversizeWarned = new Set<string>();

export function AppView() {
  const appRef = useRef<App | null>(null);
  const floorStatCacheRef = useRef<Map<string, Map<string, Record<string, unknown>>>>(new Map());
  const scopedVarsRef = useRef<SandboxScopedVariables>({
    chat: {},
    character: {},
    preset: {},
    global: {},
    script: {},
  });
  const scopedVarsRevRef = useRef<number>(0);
  const scopedContextKeyRef = useRef<string>('');
  const scopedTargetRef = useRef<{ cardId: string; chatSlot: string; presetId: string }>({
    cardId: 'default',
    chatSlot: 'default',
    presetId: 'default',
  });
  const scopedPersistedJsonRef = useRef<Map<string, string>>(new Map());
  const scopedPendingRef = useRef<
    Map<
      string,
      {
        scope: 'chat' | 'character' | 'preset' | 'global' | 'script';
        scriptId?: string;
        data: Record<string, unknown>;
        json: string;
        target: { cardId: string; chatSlot: string; presetId: string };
      }
    >
  >(new Map());
  const scopedPersistTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const composerTextRef = useRef<string>('');
  const [data, setData] = useState<BootstrapData | null>(null);
  const [tab, setTab] = useState<TabKey>('chat');
  const [statusMsg, setStatusMsg] = useState<string>('正在连接 TavernInAGY 本地引擎...');
  const [helperNotice, setHelperNotice] = useState('');
  const noticeDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (helperNotice && noticeDialog.current && !noticeDialog.current.open) noticeDialog.current.showModal();
  }, [helperNotice]);
  const [presetSearch, setPresetSearch] = useState('');
  const [showGlobalHelperList, setShowGlobalHelperList] = useState(true);
  const [confirmDeleteGlobalKey, setConfirmDeleteGlobalKey] = useState<string | null>(null);
  const [showExtMenu, setShowExtMenu] = useState(false);
  const [extMenuHasChildren, setExtMenuHasChildren] = useState(false);
  const extMenuRef = useRef<HTMLDivElement | null>(null);
  const extMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const presetCacheRef = useRef<Map<string, Record<string, unknown>>>(new Map());
  const presetWriteQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const presetRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const readOnly = false;
  const [hostCanMessage, setHostCanMessage] = useState(false);
  const canMessage = hostCanMessage;
  const [editingTurnId, setEditingTurnId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState<string>('');
  const [editingOpening, setEditingOpening] = useState<boolean>(false);
  const [editingOpeningDraft, setEditingOpeningDraft] = useState<string>('');
  const [extraFloors, setExtraFloors] = useState(0);
  const [earlierPage, setEarlierPage] = useState<HistoryPage | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const historyRequest = useRef<symbol | null>(null);
  const [showSavedOpening, setShowSavedOpening] = useState(false);
  const [composerText, setComposerText] = useState<string>('');
  const [pendingSend, setPendingSend] = useState<string | null>(null);
  const sendingRef = useRef<boolean>(false);
  const pendingBaseLastTurnIdRef = useRef<string | null>(null);
  const [cardFrontend, setCardFrontend] = useState<CardFrontendPayload | null>(null);
  const [globalFrontend, setGlobalFrontend] = useState<CardFrontendPayload | null>(null);
  const scriptContentCacheRef = useRef(new Map<string, { content: string; charLength: number; contentHash?: string }>());
  const runtimeRef = useRef<MvuZodRuntimeHandle>(null);
  const globalRuntimeRef = useRef<MvuZodRuntimeHandle>(null);
  const [runtimeRevision, setRuntimeRevision] = useState(0);
  const [runtimeReady, setRuntimeReady] = useState(false);
  const [globalRuntimeReady, setGlobalRuntimeReady] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const pendingUserTextRef = useRef<string | null>(null);
  const [buttonOverrides, setButtonOverrides] = useState(() => new Map<string, TavernHelperScriptButton[]>());
  const [newOrigins, setNewOrigins] = useState<string[]>([]);
  const [pendingProxySetting, setPendingProxySetting] = useState<boolean | null>(null);
  const [pendingHostDomSetting, setPendingHostDomSetting] = useState<boolean | null>(null);
  const proxyScope = JSON.stringify([data?.config.activeCardId, data?.activeChatSlot]);
  const generationSequence = useRef(0);
  const [generationReceipt, setGenerationReceipt] = useState<{
    scope: string; time: string; status?: number; excerpt: string;
  } | null>(null);
  const eventSource = useMemo(createContextEventSource, []);
  const broadcastScopedVars = useCallback(
    (payload: Record<string, unknown>) => {
      const frames = document.querySelectorAll('iframe');
      frames.forEach((frame) => {
        try {
          frame.contentWindow?.postMessage(payload, '*');
        } catch {
          // ignore cross-origin or detached frames
        }
      });
    },
    [],
  );
  const emitHostEvent = useCallback(
    (event: string, args: unknown[] = [], originWidgetId = '') => {
      if (!event) return;
      broadcastScopedVars({
        type: 'tavern:hostEvent',
        originWidgetId,
        event,
        args,
      });
      void eventSource.emit(event, ...args).catch(() => {});
    },
    [broadcastScopedVars, eventSource],
  );
  const completionSettingsRef = useRef<Record<string, unknown>>({});
  const toolRegistry = useMemo(() => createFunctionToolRegistry(() => completionSettingsRef.current), []);
  const toolOwnersRef = useRef(new Map<string, 'global' | 'scoped'>());
  const clearToolPartition = useCallback((partition: 'global' | 'scoped') => {
    for (const [name, owner] of Array.from(toolOwnersRef.current.entries())) {
      if (owner === partition) {
        toolRegistry.unregisterFunctionTool(name);
        toolOwnersRef.current.delete(name);
      }
    }
  }, [toolRegistry]);
  const makeScopedToolApi = useCallback((partition: 'global' | 'scoped') => ({
    registerFunctionTool: (definition: FunctionToolDefinition) => {
      const registered = toolRegistry.registerFunctionTool(definition);
      toolOwnersRef.current.set(registered.name, partition);
      return registered;
    },
    unregisterFunctionTool: (name: string) => {
      const owner = toolOwnersRef.current.get(name);
      if (owner && owner !== partition) return;
      toolOwnersRef.current.delete(name);
      toolRegistry.unregisterFunctionTool(name);
    },
  }), [toolRegistry]);
  const worldbookCacheRef = useRef(new Map<string, Promise<unknown>>());
  const handleButtonsSync = useCallback(
    (id: string, buttons: TavernHelperScriptButton[], scopeMode: 'scoped' | 'global' = 'scoped') => {
      setButtonOverrides(previous => new Map(previous).set(`${scopeMode}:${id}`, buttons));
    },
    [],
  );
  const handleApiProxy = useCallback<SandboxApiProxy>(async (mode, payload, signal) => {
    const sequence = mode === 'generate' ? ++generationSequence.current : undefined;
    if (sequence !== undefined) setGenerationReceipt(null);
    let response: SandboxProxyResult | undefined;
    try {
      const result = appRef.current
        ? await callAppTool(
            appRef.current,
            'story_app_proxy_chat_api',
            { mode, payload },
            { timeout: mode === 'generate' ? 185_000 : 35_000, signal },
          )
        : undefined;
      const value = result?.structuredContent as SandboxProxyResult | undefined;
      if (!result?.isError && value && Number.isInteger(value.status)) response = value;
    } finally {
      if (sequence === generationSequence.current) {
        const body = response?.body as { choices?: Array<{ message?: { content?: unknown }; text?: string }> } | null;
        const choice = body?.choices?.[0];
        const content = choice?.message?.content ?? choice?.text;
        const reply = typeof content === 'string' ? content :
          Array.isArray(content) ? content.map(part => typeof part?.text === 'string' ? part.text : '').join('') : '';
        setGenerationReceipt({ scope: proxyScope, time: new Date().toLocaleTimeString(), status: response?.status,
          excerpt: reply.length > 300 ? reply.slice(0, 300) + '…' : reply });
      }
    }
    if (!response) {
      return { status: 502, body: { error: { message: '侧栏无法连接模型转发工具' } } };
    }
    return response;
  }, [proxyScope]);
  const handleExportFile = useCallback<SandboxExportHandler>(async (payload) => {
    const app = appRef.current;
    if (!app) return;
    try {
      const res = await callAppTool(app, 'story_app_save_export', {
        filename: payload.filename,
        content: payload.content,
        encoding: payload.encoding ?? 'utf8',
        mimeType: payload.mimeType,
      });
      const sc = res?.structuredContent as { ok?: boolean; savedPath?: string; filename?: string; bytes?: number } | undefined;
      if (!res?.isError && sc?.savedPath) {
        const kb = Math.max(0.1, (sc.bytes ?? payload.content.length) / 1024).toFixed(1);
        setStatusMsg(`已导出文件至本地：${sc.savedPath} (${kb} KB)`);
      } else {
        setStatusMsg(`导出文件失败：请检查侧栏连接或稍后重试`);
      }
    } catch (err) {
      setStatusMsg(`导出文件失败：${String(err)}`);
    }
  }, []);
  const [mvuSchemaCount, setMvuSchemaCount] = useState<number>(0);
  const [scriptErrors, setScriptErrors] = useState<Array<{ scriptName: string; message: string; at: string }>>([]);
  const [jumpingGreeting, setJumpingGreeting] = useState<boolean>(false);
  const [jumpGreetingInput, setJumpGreetingInput] = useState<string>('');
  const [pendingRegexImport, setPendingRegexImport] = useState<PendingRegexImport | null>(null);
  const [regexBusy, setRegexBusy] = useState(false);
  const regexBusyRef = useRef(false);
  const regexFileRequestRef = useRef(0);
  const [showPresetHelperList, setShowPresetHelperList] = useState<boolean>(false);
  const [showCardHelperList, setShowCardHelperList] = useState<boolean>(false);
  const [showEmbeddedLore, setShowEmbeddedLore] = useState<boolean>(true);
  const embeddedEditorId = useId();
  const [editingEmbeddedLore, setEditingEmbeddedLore] = useState<{ cardId: string; entryKey: string; locked: boolean } | null>(null);
  const [openExternalBookId, setOpenExternalBookId] = useState<string | null>(null);
  const [editingPromptId, setEditingPromptId] = useState<string | null>(null);
  const [editingPromptContent, setEditingPromptContent] = useState<string>('');
  const [editingPromptRole, setEditingPromptRole] = useState<'system' | 'user' | 'assistant'>('system');
  const [draftUiScale, setDraftUiScale] = useState<number | null>(null);
  const [draftFontSize, setDraftFontSize] = useState<number | null>(null);
  const [draftLineHeight, setDraftLineHeight] = useState<number | null>(null);
  const [authorsNoteDraft, setAuthorsNoteDraft] = useState<string>('');
  const [userNameDraft, setUserNameDraft] = useState<string>('');
  const [userPersonaDraft, setUserPersonaDraft] = useState<string>('');
  const [memoryPromptDraft, setMemoryPromptDraft] = useState<string>('');
  const [recentFloorsDraft, setRecentFloorsDraft] = useState<string>('10');
  const [summaryLengthDraft, setSummaryLengthDraft] = useState<string>('200');
  const [visibleFloorLimitDraft, setVisibleFloorLimitDraft] = useState<string>('10');
  const [editingSummaryTurnId, setEditingSummaryTurnId] = useState<string | null>(null);
  const [editingSummaryDraft, setEditingSummaryDraft] = useState<string>('');

  useEffect(() => {
    const app = new App({ name: 'TavernInAGY', version: '0.8.7' }, {}, { autoResize: false });
    appRef.current = app;
    let lastRequestedHeight: number | undefined;
    const syncHost = () => {
      if (appRef.current !== app) return;
      const caps = app.getHostCapabilities();
      setHostCanMessage(Boolean(caps?.message));
      const height = preferredPanelHeight(app.getHostContext());
      if (height === lastRequestedHeight) return;
      lastRequestedHeight = height;
      if (height !== undefined) void app.sendSizeChanged({ height }).catch(() => {
        if (lastRequestedHeight === height) lastRequestedHeight = undefined;
      });
    };

    app.ontoolresult = async (result) => {
      const sc = result?.structuredContent as
        | (BootstrapData & { delta?: false })
        | {
            delta: true;
            committedTurn?: StoryTurnItem;
            sessionState?: LiveState;
            statData?: Record<string, unknown>;
            latestOptions?: WaveOption[];
          }
        | undefined;
      if (!sc) return;

      if ('delta' in sc && sc.delta) {
        setData((prev) => {
          if (!prev) return prev;
          const nextTurns = sc.committedTurn
            ? [
                ...prev.storyTurns.filter((t) => t.turnId !== sc.committedTurn!.turnId),
                sc.committedTurn,
              ]
            : prev.storyTurns;
          return {
            ...prev,
            storyTurns: nextTurns.length > 200 ? nextTurns.slice(-200) : nextTurns,
            earlierFloorCount: prev.earlierFloorCount === undefined ? undefined : prev.earlierFloorCount + countStoryFloors(nextTurns.slice(0, -200)),
            statBeforePreview: undefined,
            sessionState: sc.sessionState ?? prev.sessionState,
            statData: sc.statData ?? prev.statBeforePreview ?? prev.statData,
            latestOptions: sc.latestOptions ?? prev.latestOptions,
          };
        });
        setPendingSend(null);
        setStatusMsg(
          sc.committedTurn
            ? `已同步第 #${sc.committedTurn.index} 楼与最新状态`
            : '正文与 MVU 状态已同步',
        );
        return;
      }

      if ('config' in sc && sc.config) {
        // Older story_open_panel results omit display regexes as well as the transcript.
        // A launch notification may be delivered again after the full bootstrap.
        if (sc.panelPreview || (sc.activeDisplayRegexScripts === undefined && sc.storyTurns?.length === 0)) {
          setData(prev => prev ?? { ...sc, panelPreview: true });
          return;
        }
        setData((prev) => ({
          ...sc,
          activeDisplayRegexScripts: sc.activeDisplayRegexScripts ?? prev?.activeDisplayRegexScripts,
          cards: sc.cards.map((c) => {
            const old = prev?.cards.find((x) => x.id === c.id);
            return {
              ...c,
              avatarDataUrl: c.avatarDataUrl ?? old?.avatarDataUrl,
              embeddedLorebookEntries: c.embeddedLorebookEntries ?? old?.embeddedLorebookEntries,
            };
          }),
        }));
        setPendingSend(null);
        setStatusMsg('正文与 MVU 状态已同步');
      }
    };

    app.onhostcontextchanged = syncHost;

    app
      .connect()
      .then(async () => {
        if (appRef.current !== app) return;
        syncHost();
        await callTool('story_app_bootstrap', {});
      })
      .catch((err) => {
        if (appRef.current === app) setStatusMsg(`连接失败: ${String(err)}`);
      });
    return () => {
      if (appRef.current === app) appRef.current = null;
      void app.close().catch(() => {});
    };
  }, []);

  // Sync controlled text & numeric drafts whenever persisted config updates
  useEffect(() => {
    if (!data?.config) return;
    setAuthorsNoteDraft(data.config.authorsNote ?? '');
    setUserNameDraft(data.config.userName ?? '');
    setUserPersonaDraft(data.config.userPersona ?? '');
    setMemoryPromptDraft(data.config.memoryPlugin?.customPrompt ?? '');
    setRecentFloorsDraft(String(data.config.memoryPlugin?.recentFullFloors ?? 10));
    setSummaryLengthDraft(String(data.config.memoryPlugin?.summaryLengthHint ?? 200));
    setVisibleFloorLimitDraft(String(data.config.visibleFloorLimit ?? 10));
  }, [
    data?.config.authorsNote,
    data?.config.userName,
    data?.config.userPersona,
    data?.config.memoryPlugin?.customPrompt,
    data?.config.memoryPlugin?.recentFullFloors,
    data?.config.memoryPlugin?.summaryLengthHint,
    data?.config.visibleFloorLimit,
  ]);

  // Reset transient editing & pagination state whenever active card or playthrough slot switches
  useEffect(() => {
    setEditingTurnId(null);
    setEditingOpening(false);
    setEditingSummaryTurnId(null);
    setJumpingGreeting(false);
    setShowSavedOpening(false);
  }, [data?.config.activeCardId, data?.activeChatSlot]);

  // Keep composerTextRef synced and bridge native `input` events dispatched by preset option widgets
  useEffect(() => {
    composerTextRef.current = composerText;
  }, [composerText]);

  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    const onNativeInput = () => {
      composerTextRef.current = el.value;
      setComposerText(el.value);
    };
    el.addEventListener('input', onNativeInput);
    return () => el.removeEventListener('input', onNativeInput);
  }, [tab, Boolean(data)]);

  // Reset pagination when switching active card or chat slot
  useEffect(() => {
    setEditingOpening(false);
    setEditingTurnId(null);
  }, [data?.config.activeCardId, data?.activeChatSlot, data?.config.visibleFloorLimit]);

  useLayoutEffect(() => {
    historyRequest.current = null;
    setExtraFloors(0);
    setEarlierPage(null);
    setLoadingEarlier(false);
    return () => { historyRequest.current = null; };
  }, [data?.storyTurns, data?.config.activeCardId, data?.activeChatSlot, data?.config.visibleFloorLimit]);

  // Auto-scroll to bottom when new turns arrive or user sends a message
  useEffect(() => {
    if (tab === 'chat') {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [data?.storyTurns?.[data.storyTurns.length - 1]?.turnId, pendingSend, tab]);

  // Adaptive auto-poll while waiting for a reply (2.5s for first 3 min, then 5s up to 20 min)
  useEffect(() => {
    if (!pendingSend) return;
    let cancelled = false;
    const startedAt = Date.now();
    const MAX_POLL_MS = 20 * 60 * 1000;
    let timer = 0;

    const pollOnce = async () => {
      if (cancelled) return;
      if (Date.now() - startedAt > MAX_POLL_MS) {
        setPendingSend(null);
        setStatusMsg('等待同步超时，如左侧已完成回复，请点击右上角「刷新」同步。');
        return;
      }
      const app = appRef.current;
      if (app) {
        try {
          const res = await callAppTool(app, 'story_app_bootstrap', {});
          const sc = res?.structuredContent as BootstrapData | undefined;
          if (!cancelled && sc && sc.config) {
            const turns = sc.storyTurns ?? [];
            const latestTurn = turns[turns.length - 1];
            const latestId = latestTurn?.turnId ?? null;
            if (latestId && latestId !== pendingBaseLastTurnIdRef.current) {
              setData(sc);
              setPendingSend(null);
              setStatusMsg(`已自动同步第 #${latestTurn.index} 楼正文`);
              return;
            }
          }
        } catch {
          // ignore transient poll errors
        }
      }
      if (!cancelled) {
        const delay = Date.now() - startedAt < 180_000 ? 2500 : 5000;
        timer = window.setTimeout(pollOnce, delay);
      }
    };

    timer = window.setTimeout(pollOnce, 2500);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [pendingSend]);

  async function callTool(
    name: string, args: Record<string, unknown>, options?: { throwOnError?: boolean },
  ): Promise<BootstrapData | undefined> {
    const app = appRef.current;
    if (!app) {
      if (options?.throwOnError) throw new Error('酒馆面板尚未连接');
      return undefined;
    }
    const caps = app.getHostCapabilities();
    if (caps) {
      setHostCanMessage(Boolean(caps.message));
    }
    try {
      const res = await callAppTool(app, name, args);
      if (res?.isError) {
        const errText =
          (res.content ?? [])
            .map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
            .filter(Boolean)
            .join(' ') || '未知工具错误';
        if (options?.throwOnError) throw new Error(errText);
        setStatusMsg(`操作失败: ${errText}`);
        return undefined;
      }
      const sc = res?.structuredContent as BootstrapData | undefined;
      if (sc && sc.config) {
        if (name === 'story_app_bootstrap' || name === 'story_app_replace_worldbook' || name === 'story_app_save_worldinfo' || name.includes('lorebook') || name.startsWith('story_app_import_') || name.startsWith('story_app_delete_')) {
          worldbookCacheRef.current.clear();
        }
        setData(sc);
        if (name === 'story_app_bootstrap') {
          setStatusMsg((prev) => (prev === '正在连接 TavernInAGY 本地引擎...' ? '正文与 MVU 状态已同步' : prev));
        }
        if (sc.addedResourceOrigins?.length) {
          const added = sc.addedResourceOrigins;
          setNewOrigins(previous => [...new Set([...previous, ...added])]);
        }
        const latestId = sc.storyTurns?.[sc.storyTurns.length - 1]?.turnId ?? null;
        if (
          name === 'story_app_bootstrap' ||
          name === 'story_app_rollback_turn' ||
          (latestId && latestId !== pendingBaseLastTurnIdRef.current)
        ) {
          setPendingSend(null);
        }
      }
      return sc;
    } catch (err) {
      if (options?.throwOnError) throw err;
      setStatusMsg(`操作失败: ${String(err)}`);
      return undefined;
    }
  }

  async function stageUploadText(
    text: string,
    label: string,
    options?: { silent?: boolean },
  ): Promise<{ jsonText?: string; uploadId?: string } | null> {
    const CHUNK_BYTES = 384 * 1024;
    if (utf8ByteLength(text) < CHUNK_BYTES) {
      return { jsonText: text };
    }
    const app = appRef.current;
    if (!app) return null;
    // Slice at 128k UTF-16 code units so each chunk stays <= 384 KiB even for 3-byte CJK UTF-8.
    const CHUNK_CHARS = 128 * 1024;
    const uploadId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const totalChunks = Math.ceil(text.length / CHUNK_CHARS);
    for (let i = 0; i < totalChunks; i += 1) {
      if (!options?.silent) {
        setStatusMsg(`正在分片上传${label} (${i + 1}/${totalChunks})...`);
      }
      const slice = text.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS);
      try {
        const res = await callAppTool(app, 'story_app_upload_chunk', {
          uploadId,
          chunkIndex: i,
          totalChunks,
          data: slice,
        });
        if (res?.isError) {
          if (!options?.silent) {
            const errText =
              (res.content ?? [])
                .map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
                .filter(Boolean)
                .join(' ') || '分片上传失败';
            setStatusMsg(`上传失败: ${errText}`);
          }
          return null;
        }
      } catch (err) {
        if (!options?.silent) {
          setStatusMsg(`分片上传失败 (${i + 1}/${totalChunks}): ${String(err)}`);
        }
        return null;
      }
    }
    return { uploadId };
  }

  async function sendTextToChat(rawText: string) {
    const text = rawText.trim();
    if (!text || sendingRef.current) return;
    const app = appRef.current;
    if (!app || !canMessage) {
      setStatusMsg('左侧尚未建立对话：请先在左侧发送第一句，再重开或刷新此面板以启用直聊。');
      return;
    }
    sendingRef.current = true;
    const useDirector = Boolean(data?.config.directorMode);
    const useStateless = !useDirector && Boolean(data?.config.statelessPerTurn);
    composerTextRef.current = '';
    setComposerText('');
    if (composerRef.current) {
      composerRef.current.value = '';
    }
    const currentTurns = data?.storyTurns ?? [];
    pendingBaseLastTurnIdRef.current = currentTurns[currentTurns.length - 1]?.turnId ?? null;
    pendingUserTextRef.current = text;
    setPendingSend(text);
    try {
      let injectedPrompts: ScriptInjectedPrompt[] = [];
      const runScopedPrep = Boolean(scopedFrontend && scopedFrontend.helperScripts.length > 0 && runtimeReady && runtimeRef.current);
      const runGlobalPrep = Boolean(globalFrontend && globalFrontend.helperScripts.length > 0 && globalRuntimeReady && globalRuntimeRef.current);
      if (runScopedPrep || runGlobalPrep) {
        setStatusMsg('正在运行卡片战前脚本与副模型解析...');
        try {
          // Run global runtime first, then forward its injected prompts serially into scoped runtime
          // with non-colliding ID prefixes (`global-request-` vs `scoped-request-`).
          const globalPrompts =
            runGlobalPrep && globalRuntimeRef.current
              ? await globalRuntimeRef.current
                  .prepareGeneration(text, 'normal', true, { idPrefix: 'global-request-' })
                  .catch(() => [])
              : [];
          const scopedPrompts =
            runScopedPrep && runtimeRef.current
              ? await runtimeRef.current
                  .prepareGeneration(text, 'normal', !runGlobalPrep, {
                    priorPrompts: globalPrompts,
                    idPrefix: 'scoped-request-',
                  })
                  .catch(() => [])
              : [];
          injectedPrompts = [...globalPrompts, ...scopedPrompts];
        } catch {
          injectedPrompts = [];
        }
      }
      setStatusMsg(
        useDirector
          ? '已交由导演派发全新 story-writer 子智能体落笔（写完自动销毁并同步）...'
          : useStateless
            ? '已按无状态单轮模式拉起全新上下文，等待角色落笔（完成后自动同步）...'
            : '已发送，等待角色落笔回应（完成后将自动同步）...',
      );
      let outboundText = text;
      if (useDirector) {
        try {
          const stageRes = await callAppTool(app, 'story_app_stage_director_input', { text, injectedPrompts });
          if (!stageRes?.isError) {
            const nextFloor = currentTurns.length + 1;
            outboundText = `第 #${nextFloor} 楼 · 开始演绎`;
          }
        } catch {
          // Fallback to sending raw text if staging fails
        }
      } else if (injectedPrompts.length > 0) {
        try {
          await callAppTool(app, 'story_app_stage_director_input', { promptsOnly: true, injectedPrompts });
        } catch {
          // Ignore non-fatal prompt staging failure
        }
      }
      const payload = useStateless
        ? ({
            role: 'user',
            content: [{ type: 'text', text: outboundText }],
            _meta: { 'com.google.antigravity/message': { target: 'new' } },
          } as Parameters<App['sendMessage']>[0])
        : {
            role: 'user' as const,
            content: [{ type: 'text' as const, text: outboundText }],
          };
      const delivery = await app.sendMessage(payload);
      if (delivery.isError) throw new Error('宿主未接收消息，原指令已放回输入框');
    } catch (err) {
      setPendingSend(null);
      composerTextRef.current = text;
      setComposerText(text);
      setStatusMsg(`发送失败: ${String(err)}`);
      emitHostEvent(ST_EVENT_TYPES.GENERATION_STOPPED, []);
    } finally {
      pendingUserTextRef.current = null;
      sendingRef.current = false;
    }
  }

  async function prepareReplay(turn: StoryTurnItem | undefined) {
    if (!turn || !canMessage || rollingBack || pendingSend || sendingRef.current) return;
    setRollingBack(true);
    try {
      const ok = await callTool('story_app_rollback_turn', { turnId: turn.turnId, inclusive: false });
      if (!ok) return;
      const prompt = turn.userMessage ?? '';
      composerTextRef.current = prompt;
      setComposerText(prompt);
      composerRef.current?.focus();
      setStatusMsg(prompt.trim()
        ? `已撤回第 #${turn.index} 楼并将原指令填回输入框，按 Enter 即可重发`
        : `已撤回第 #${turn.index} 楼，请输入新指令`);
    } finally {
      setRollingBack(false);
    }
  }

  async function handleCardUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setStatusMsg(`正在解析角色卡 ${file.name}...`);
    try {
      const isPng = file.name.toLowerCase().endsWith('.png');
      let jsonText: string;
      let avatarDataUrl: string | undefined;
      if (isPng) {
        const unpacked = await unpackCharacterCardPng(file);
        jsonText = unpacked.jsonText;
        avatarDataUrl = unpacked.avatarDataUrl;
      } else {
        jsonText = await file.text();
        JSON.parse(jsonText);
      }
      const staged = await stageUploadText(jsonText, `角色卡 ${file.name}`);
      if (!staged) return;
      setStatusMsg(`正在保存角色卡 ${file.name}...`);
      const ok = await callTool('story_app_import_card', {
        filename: file.name,
        ...staged,
        avatarDataUrl,
        isPng: false,
        setActive: true,
      });
      if (ok) {
        setStatusMsg(`已导入并启用角色卡: ${file.name}`);
      }
    } catch (err) {
      setStatusMsg(`导入角色卡失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      e.target.value = '';
    }
  }

  async function handlePresetUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.currentTarget.files?.[0];
    if (!file) return;
    e.currentTarget.value = '';
    const targetId = activePreset?.id;
    const request = ++regexFileRequestRef.current;
    setStatusMsg(`正在解析社区预设 ${file.name}...`);
    try {
      const jsonText = await file.text();
      if (request !== regexFileRequestRef.current) return;
      const raw: unknown = JSON.parse(jsonText);
      if (isRegexImportJson(raw)) {
        stageRegexImport({ scope: 'preset', targetId }, file.name, jsonText, raw);
        return;
      }
      if (isHelperScriptImportJson(raw)) {
        const staged = await stageUploadText(jsonText, `酒馆助手脚本 ${file.name}`);
        if (!staged) return;
        const ok = await callTool('story_app_import_helper_script', {
          filename: file.name,
          ...staged,
          mode: 'append',
        });
        if (ok) {
          setStatusMsg(`已识别独立酒馆助手脚本，自动导入到「全局酒馆助手脚本」: ${file.name}`);
        }
        return;
      }
      const staged = await stageUploadText(jsonText, `预设 ${file.name}`);
      if (!staged) return;
      const ok = await callTool('story_app_import_preset', {
        filename: file.name,
        ...staged,
        setActive: true,
      });
      if (ok) {
        setStatusMsg(`已导入并启用预设: ${file.name}`);
      }
    } catch (err) {
      if (request === regexFileRequestRef.current) {
        setStatusMsg(`导入预设失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  async function handleGlobalHelperUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setStatusMsg(`正在导入全局酒馆助手脚本 ${file.name}...`);
    try {
      const jsonText = await file.text();
      JSON.parse(jsonText);
      const staged = await stageUploadText(jsonText, `酒馆助手脚本 ${file.name}`);
      if (!staged) return;
      const ok = await callTool('story_app_import_helper_script', {
        filename: file.name,
        ...staged,
        mode: 'append',
      });
      if (ok) {
        setStatusMsg(`已导入全局酒馆助手脚本: ${file.name}`);
      }
    } catch (err) {
      setStatusMsg(`导入助手脚本失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function stageRegexImport(target: RegexTarget, fileName: string, jsonText: string, raw: unknown) {
    const count = parseRegexImportJson(raw).length;
    setPendingRegexImport({ ...target, fileName, jsonText, count });
    setStatusMsg(target.scope === 'preset' && !target.targetId
      ? '已识别正则 JSON。请先激活要导入的预设。'
      : '已识别正则 JSON。请选择追加合并或覆盖替换。');
  }

  async function handleRegexFile(target: RegexTarget, file: File) {
    const request = ++regexFileRequestRef.current;
    try {
      const jsonText = await file.text();
      if (request !== regexFileRequestRef.current) return;
      stageRegexImport(target, file.name, jsonText, JSON.parse(jsonText));
    } catch (error) {
      if (request === regexFileRequestRef.current) {
        setStatusMsg(`读取正则失败: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  async function runRegexMutation(operation: () => Promise<void>) {
    if (regexBusyRef.current) return;
    regexBusyRef.current = true;
    setRegexBusy(true);
    try {
      await operation();
    } finally {
      regexBusyRef.current = false;
      setRegexBusy(false);
    }
  }

  async function loadRegexRule(target: RegexTarget, index: number, revision: string): Promise<RegexScript> {
    const app = appRef.current;
    if (!app) throw new Error('酒馆面板尚未连接');
    let offset = 0;
    const parts: string[] = [];
    for (;;) {
      const result = await callAppTool(app, 'story_app_get_regex', { ...target, revision, index, offset });
      if (result.isError) {
        throw new Error(result.content?.flatMap(item => item.type === 'text' ? [item.text] : []).join(' ') || '读取正则失败');
      }
      const page = result.structuredContent as { chunk?: string; next?: number | null } | undefined;
      if (!page || typeof page.chunk !== 'string' || !page.chunk.length) throw new Error('正则内容读取不完整');
      parts.push(page.chunk);
      if (page.next === null) break;
      if (page.next !== offset + page.chunk.length) throw new Error('正则分页位置无效');
      offset = page.next;
    }
    return JSON.parse(parts.join('')) as RegexScript;
  }

  function renderRegexManager(
    title: string, target: RegexTarget, revision: string | undefined, rules: RegexSummary[] = [],
  ) {
    const pending = pendingRegexImport?.scope === target.scope &&
      (pendingRegexImport.targetId === target.targetId ||
        (target.scope === 'preset' && pendingRegexImport.targetId === undefined))
      ? pendingRegexImport : undefined;
    return (
      <RegexManager
        key={`${target.scope}:${target.targetId ?? ''}`}
        title={title}
        rules={rules}
        revision={revision}
        disabled={regexBusy || !revision}
        pendingImport={pending}
        loadRule={(index, loadedRevision) => loadRegexRule(target, index, loadedRevision)}
        saveRule={async (index, loadedRevision, patch) => {
          if (regexBusyRef.current) throw new Error('另一项正则操作正在执行，请稍后重试');
          await runRegexMutation(async () => {
            const staged = await stageUploadText(JSON.stringify(patch), '正则修改');
            if (!staged) throw new Error('正则修改上传未完成');
            const result = await callTool('story_app_edit_regex', {
              ...target, revision: loadedRevision, index, ...staged,
            }, { throwOnError: true });
            if (!result?.config) throw new Error('未收到正则保存确认，请刷新列表后重试');
            void syncLivePresetAndRegexToIframes();
            setStatusMsg('正则脚本已保存。');
          });
        }}
        onPickFile={file => handleRegexFile(target, file)}
        onCancelImport={() => setPendingRegexImport(null)}
        onImport={(mode: RegexImportMode) => {
          if (!pending || !revision) return;
          void runRegexMutation(async () => {
            const staged = await stageUploadText(pending.jsonText, `正则 ${pending.fileName}`);
            if (!staged) return;
            setStatusMsg(`正在导入正则 ${pending.fileName}...`);
            const ok = await callTool('story_app_import_regex', { ...target, revision, mode, ...staged });
            if (!ok) return;
            setPendingRegexImport(current => current === pending ? null : current);
            void syncLivePresetAndRegexToIframes();
            setStatusMsg(`已${mode === 'replace' ? '覆盖导入' : '追加导入'} ${pending.count} 条正则到${title}。`);
          });
        }}
        onManage={(mutation: RegexMutation) => {
          if (!revision) return;
          void runRegexMutation(async () => {
            const ok = await callTool('story_app_manage_regex', { ...target, revision, ...mutation });
            if (!ok) return;
            void syncLivePresetAndRegexToIframes();
            const action = mutation.action === 'clear' ? '清空'
              : mutation.action === 'delete' ? '删除' : mutation.disabled ? '停用' : '启用';
            setStatusMsg(`已${action}${title}${mutation.action === 'clear' ? '' : '中的一条规则'}。`);
          });
        }}
      />
    );
  }

  async function handleLorebookUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setStatusMsg(`正在导入世界书 ${file.name}...`);
    try {
      const jsonText = await file.text();
      JSON.parse(jsonText);
      const staged = await stageUploadText(jsonText, `世界书 ${file.name}`);
      if (!staged) return;
      const ok = await callTool('story_app_import_lorebook', {
        filename: file.name,
        ...staged,
        activate: true,
      });
      if (ok) {
        setStatusMsg(`已导入世界书: ${file.name}`);
      }
    } catch (err) {
      setStatusMsg(`导入世界书失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      e.target.value = '';
    }
  }

  async function handleImportChatHistory(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      setStatusMsg(`正在解析并上传聊天记录 ${file.name}...`);
      const text = await file.text();
      const staged = await stageUploadText(text, `聊天记录 ${file.name}`);
      if (!staged) return;
      const ok = await callTool('story_app_import_chat_history', {
        filename: file.name,
        ...staged,
      });
      if (ok) {
        setStatusMsg(`已导入聊天记录: ${file.name}（共 ${ok.storyTurns?.length ?? 0} 轮）`);
      }
    } catch (err) {
      setStatusMsg(`导入聊天记录失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      e.target.value = '';
    }
  }

  async function handleForkBranch() {
    await callTool('story_app_prepare_fork', {});
    const app = appRef.current;
    if (app && canMessage) {
      try {
        await app.sendMessage({
          role: 'user',
          content: [{ type: 'text', text: '请从当前分支点无缝续写下一轮剧情。' }],
          _meta: { 'com.google.antigravity/message': { target: 'new' } },
        } as Parameters<App['sendMessage']>[0]);
        setStatusMsg('已拉起全新分支会话，SessionStart 将自动接力修剪后的楼层！');
        return;
      } catch {
        // Fallback to manual new chat
      }
    }
    setStatusMsg('分支状态已就绪！请新建对话，SessionStart 将自动接力修剪后的楼层。');
  }

  const activeCard = useMemo(() => {
    if (!data?.config.activeCardId) return null;
    return data.cards.find((c) => c.id === data.config.activeCardId) ?? null;
  }, [data]);
  const activeEmbeddedEdit = editingEmbeddedLore?.cardId === activeCard?.id ? editingEmbeddedLore : null;

  const activePreset = useMemo(() => {
    if (!data?.config.activePresetId) return null;
    return data.presets.find((p) => p.id === data.config.activePresetId) ?? null;
  }, [data]);
  completionSettingsRef.current = activePreset?.samplingMeta ?? {};

  const loadedFrontend = cardFrontend?.cardId === (activeCard?.id ?? '') &&
    (!('presetId' in cardFrontend) || (cardFrontend.presetId ?? null) === (activePreset?.id ?? null))
    ? cardFrontend : null;
  const frontend = loadedFrontend;
  const scopedFrontend = useMemo<CardFrontendPayload | null>(() => {
    if (!frontend) return null;
    const scripts = frontend.helperScripts.filter((s) => s.source !== 'global');
    return { ...frontend, helperScripts: scripts };
  }, [frontend]);
  const cardKey = data?.config.activeCardId ?? '';
  const slotKey = data?.activeChatSlot ?? 'default';
  const savedSnapshots = useMemo(() => new Map<string, Record<string, unknown> | null>(), [cardKey, slotKey]);
  // A new turn can notify scripts before the saved snapshots arrive. Keep the last two
  // observed assistant states available until their persisted versions have been read.
  const recentSnapshots = useMemo(() => new Map<string, Record<string, unknown>>(), [cardKey, slotKey]);
  const newestTurnId = data?.storyTurns?.at(-1)?.turnId;
  useLayoutEffect(() => {
    if (!newestTurnId || !data?.statData) return;
    recentSnapshots.delete(newestTurnId);
    recentSnapshots.set(newestTurnId, data.statData);
    if (recentSnapshots.size > 2) recentSnapshots.delete(recentSnapshots.keys().next().value!);
  }, [newestTurnId, data?.statData, recentSnapshots]);
  const [hydratedSnapshots, setHydratedSnapshots] = useState<typeof savedSnapshots | null>(null);
  const historicalIds = JSON.stringify((data?.storyTurns ?? []).slice(0, -1).map(turn => turn.turnId));
  const needsScriptHistory = Boolean(frontend?.helperScripts.length);
  useEffect(() => {
    if (!needsScriptHistory || !appRef.current) return;
    const app = appRef.current;
    const ids: string[] = JSON.parse(historicalIds);
    const currentIds = new Set(ids);
    for (const id of savedSnapshots.keys()) if (!currentIds.has(id)) savedSnapshots.delete(id);
    const missing = ids.filter(id => !savedSnapshots.has(id));
    let cancelled = false;
    async function preload() {
      for (let start = 0; start < missing.length && !cancelled;) {
        const turnIds = missing.slice(start, start + 16);
        const result = await callAppTool(app, 'story_app_get_turn_stat_data', { cardId: cardKey, chatSlot: slotKey, turnIds });
        const snapshots = result.structuredContent?.snapshots as Record<string, Record<string, unknown> | null> | undefined;
        if (result.isError || !snapshots) throw new Error('读取历史楼层变量失败');
        const received = turnIds.filter(id => Object.hasOwn(snapshots, id));
        if (!received.length) throw new Error('历史楼层变量响应缺失');
        if (!cancelled) for (const id of received) {
          if (!savedSnapshots.has(id)) savedSnapshots.set(id, snapshots[id]);
        }
        start += received.length;
      }
    }
    void preload().catch(() => {
      if (!cancelled) setStatusMsg('部分历史楼层变量未能读取');
    }).finally(() => {
      if (!cancelled) setHydratedSnapshots(savedSnapshots);
    });
    return () => { cancelled = true; };
  }, [cardKey, slotKey, historicalIds, needsScriptHistory, savedSnapshots, runtimeRevision]);
  const floorCharacter = activeCard?.charData ?? frontend?.charData;
  const floorAvatar = activeCard?.avatar ?? frontend?.charData?.avatar;
  const floorExtensions = frontend?.customExtensions;
  // Bootstrap polling returns fresh objects for unchanged character data. Preserve the
  // frame when only object identity changes, including for cards without helper scripts.
  const floorCardContext = useMemo(() => ({
    cardId: cardKey,
    chatSlot: slotKey,
    charData: floorCharacter && { ...floorCharacter, avatar: floorAvatar },
    customExtensions: floorExtensions,
  }), [cardKey, slotKey, floorExtensions, floorCharacter?.name, floorAvatar,
    floorCharacter?.description, floorCharacter?.personality, floorCharacter?.scenario,
    floorCharacter?.first_mes, JSON.stringify(floorCharacter?.tags)]);
  const loadFloorSnapshot = useCallback(async (turnId: string) => {
    if (savedSnapshots.has(turnId)) return savedSnapshots.get(turnId) ?? null;
    const result = appRef.current
      ? await callAppTool(appRef.current, 'story_app_get_turn_stat_data', { cardId: cardKey, chatSlot: slotKey, turnId })
      : undefined;
    const snapshot = result?.structuredContent as { found: boolean; statData?: Record<string, unknown> } | undefined;
    if (result?.isError || !snapshot) throw new Error('读取楼层变量失败');
    const value = snapshot.found ? snapshot.statData ?? {} : null;
    if (!savedSnapshots.has(turnId)) savedSnapshots.set(turnId, value);
    return savedSnapshots.get(turnId) ?? null;
  }, [cardKey, slotKey, savedSnapshots]);
  const revisions = useMemo(() => new Map<string, string>(), [cardKey, slotKey]);
  const opening = activeCard?.allGreetings?.[activeCard.activeGreetingIndex ?? 0] ?? activeCard?.firstMessage;
  const chatBuffer = useMemo(() => [] as Array<{ name: string; is_user: boolean; is_system: boolean; mes: string; message: string }>, [cardKey, slotKey]);
  const chatView = useMemo(() => buildChatRows({
    opening,
    characterName: activeCard?.name || 'Character',
    userName: data?.config.userName || 'User',
    activeGreetingIndex: activeCard?.activeGreetingIndex ?? 0,
    greetings: activeCard?.allGreetings?.length ? activeCard.allGreetings : [opening ?? ''],
    turns: data?.storyTurns ?? [],
    statData: data?.statData,
    savedSnapshots,
    recentSnapshots,
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [opening, activeCard?.name, activeCard?.activeGreetingIndex, activeCard?.allGreetings,
    data?.config.userName, data?.storyTurns, data?.statData, savedSnapshots, recentSnapshots]);
  const storedChat = chatView.rows as unknown as Array<{ name: string; is_user: boolean; is_system: boolean; mes: string; message: string }>;
  const chatViewRef = useRef(chatView);
  chatViewRef.current = chatView;
  function readWorldbookCached(name: string, format: 'native' | 'helper') {
    const app = appRef.current;
    if (!app) return Promise.reject(new Error('酒馆面板尚未连接'));
    const cacheKey = `${cardKey}\0${format}\0${name}`;
    const existing = worldbookCacheRef.current.get(cacheKey);
    if (existing) {
      return existing as Promise<Awaited<ReturnType<typeof readWorldbook>>>;
    }
    const pending = readWorldbook(app, { bookName: name, cardId: cardKey }, format).then(
      (result) => {
        if (!result) worldbookCacheRef.current.delete(cacheKey);
        return result;
      },
      (err) => {
        worldbookCacheRef.current.delete(cacheKey);
        throw err;
      },
    );
    worldbookCacheRef.current.set(cacheKey, pending);
    return pending;
  }
  function invalidateWorldbookCache(name?: string) {
    if (!name) {
      worldbookCacheRef.current.clear();
      return;
    }
    worldbookCacheRef.current.delete(`${cardKey}\0native\0${name}`);
    worldbookCacheRef.current.delete(`${cardKey}\0helper\0${name}`);
  }
  async function loadWorldInfo(name: string) {
    const result = await readWorldbookCached(name, 'native');
    if (!result) return null;
    revisions.set(name, result.revision);
    return result.value as NativeWorldInfo;
  }
  async function persistWorldbook(target: WorldbookTarget, name: string, document: NativeWorldInfo, revision: string) {
    const app = appRef.current;
    if (!app) throw new Error('酒馆面板尚未连接');
    const payload = await stageUploadText(JSON.stringify(document), '世界书 ' + name);
    if (!payload) throw new Error('世界书上传未完成');
    const result = await callAppTool(app, 'story_app_save_worldinfo', { ...target, revision, ...payload });
    const receipt = result.structuredContent as { saved?: boolean; revision?: string } | undefined;
    if (result.isError || !receipt?.saved || !receipt.revision) throw new Error(result.content?.flatMap(x => x.type === 'text' ? [x.text] : []).join(' ') || '世界书保存失败');
    return receipt.revision;
  }
  async function saveWorldInfo(name: string, document: NativeWorldInfo, _immediately = false) {
    if (!revisions.has(name)) await loadWorldInfo(name);
    const revision = revisions.get(name);
    if (!revision) throw new Error('找不到要保存的世界书');
    const savedRevision = await persistWorldbook({ bookName: name, cardId: cardKey }, name, document, revision);
    revisions.set(name, savedRevision);
    invalidateWorldbookCache(name);
    await reloadWorldInfoEditor(name);
  }
  async function loadEditableWorldbook(target: WorldbookTarget) {
    const app = appRef.current;
    if (!app) throw new Error('酒馆面板尚未连接');
    const result = await readWorldbook(app, target, 'native');
    if (!result || Array.isArray(result.value)) throw new Error('找不到这本世界书');
    return { document: result.value, revision: result.revision };
  }
  async function saveExternalWorldbook(book: LorebookSummary, document: NativeWorldInfo, revision: string) {
    const savedRevision = await persistWorldbook({ bookId: book.id }, book.name, document, revision);
    invalidateWorldbookCache();
    const entries = Object.values(document.entries);
    setData(current => current && {
      ...current,
      lorebooks: current.lorebooks.map(item => item.id === book.id ? {
        ...item, entryCount: entries.length,
        constantCount: entries.filter(entry => entry.constant === true && entry.disable !== true).length,
      } : item),
    });
    return savedRevision;
  }
  async function saveEmbeddedWorldbookEntry(card: CardSummary, entryKey: string, document: NativeWorldInfo, revision: string) {
    const edited = document.entries[entryKey];
    if (!edited) throw new Error('找不到要保存的词条');
    const savedRevision = await persistWorldbook({ embeddedCardId: card.id, entryKey }, card.embeddedLorebookName || card.name, document, revision);
    invalidateWorldbookCache();
    setData(current => current && {
      ...current,
      cards: current.cards.map(item => item.id === card.id && item.embeddedLorebookEntries ? {
        ...item,
        embeddedLorebookEntries: item.embeddedLorebookEntries.map(entry => (entry.entryKey ?? entry.uid) === entryKey ? {
          ...entry,
          comment: typeof edited.comment === 'string' ? edited.comment : entry.comment,
          keys: Array.isArray(edited.key) ? edited.key.filter(value => typeof value === 'string') : entry.keys,
          constant: typeof edited.constant === 'boolean' ? edited.constant : entry.constant,
          enabled: typeof edited.disable === 'boolean' ? !edited.disable : entry.enabled,
        } : entry),
      } : item),
    });
    return savedRevision;
  }
  async function reloadWorldInfoEditor(name: string) {
    const fresh = await handleGetWorldbook(name);
    if (!fresh.found) throw new Error('刷新世界书失败');
    setData(current => current && current.config.activeCardId === cardKey ? {
      ...current,
      cards: current.cards.map(card => card.id === cardKey && [card.embeddedLorebookName, card.charWorldbookName].includes(name)
        ? { ...card, embeddedLorebookCount: fresh.entries.length, embeddedLorebookEntries: fresh.entries.map(entry => ({
          entryKey: entry.entryKey, uid: String(entry.uid), comment: entry.comment ?? entry.name ?? '', keys: entry.keys ?? [],
          constant: entry.constant ?? false, enabled: entry.enabled ?? !entry.disable, order: entry.order ?? 100,
        })) } : card),
      lorebooks: current.lorebooks.map(book => book.id === name || book.name === name ? { ...book, entryCount: fresh.entries.length } : book),
    } : current);
    await eventSource.emit(ST_EVENT_TYPES.WORLDINFO_UPDATED, name, fresh.entries);
  }
  const allowHostDomHelperMount = Boolean(data?.config.allowHostDomHelperMount);
  const readContext = (scopeMode: 'global' | 'scoped' = 'scoped') => {
    const chatId = data?.activeChatSlot || 'default';
    const name1 = data?.config.userName || 'User';
    const name2 = activeCard?.name || 'Character';
    const charData = {
      name: name2, description: activeCard?.description, personality: activeCard?.personality,
      scenario: activeCard?.scenario, first_mes: activeCard?.firstMessage, tags: activeCard?.tags,
      ...frontend?.charData,
      extensions: {
        ...frontend?.customExtensions,
        world: frontend?.customExtensions.world || activeCard?.charWorldbookName || frontend?.charWorldbookName || activeCard?.embeddedLorebookName || '',
      },
    };
    const draft = pendingUserTextRef.current;
    // ST keeps the chat array identity until the user switches character or slot.
    if (chatBuffer[0] !== storedChat[0] || chatBuffer.length !== storedChat.length + (draft ? 1 : 0) ||
        (draft && chatBuffer.at(-1)?.mes !== draft)) {
      chatBuffer.splice(0, chatBuffer.length, ...storedChat);
      if (draft) chatBuffer.push({ name: name1, is_user: true, is_system: false, mes: draft, message: draft });
    }
    const scopedTools = makeScopedToolApi(scopeMode);
    return {
      name1, name2, chatId, getCurrentChatId: () => chatId, characterId: activeCard ? 0 : undefined, groupId: null,
      characters: activeCard ? [{ ...charData, avatar: frontend?.charData?.avatar || activeCard.avatar || name2 + '.png', data: charData }] : [],
      chat: chatBuffer, loadWorldInfo, saveWorldInfo, reloadWorldInfoEditor,
      chatCompletionSettings: activePreset?.samplingMeta ?? {},
      // The AGY model's tokenizer is not exposed here. UTF-8 bytes give card budget checks a conservative estimate.
      getTokenCountAsync: async (value: string) => new TextEncoder().encode(String(value)).length,
      chatMetadata: { variables: scopedVarsRef.current.chat ?? {} },
      replaceChatVariables: (value: Record<string, unknown>, scope: { cardId?: string; chatSlot: string }) => {
        if (scope.cardId !== cardKey || scope.chatSlot !== slotKey) throw new Error('聊天存档已切换');
        const nextData = value && typeof value === 'object' && !Array.isArray(value) ? structuredClone(value) : {};
        scopedVarsRef.current.chat = nextData;
        window.postMessage({ type: 'tavern:updateScopedVars', widgetId: '', scope: 'chat', data: nextData }, '*');
      },
      eventSource, eventTypes: ST_EVENT_TYPES, getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
      mainApi: 'openai',
      ...(allowHostDomHelperMount ? { POPUP_TYPE, POPUP_RESULT, Popup, callGenericPopup } : {}),
      getPresetManager: () =>
        (window as unknown as { __tavernPresetManager?: unknown }).__tavernPresetManager ?? {
          apiId: 'openai',
          getAllPresets: () => (data?.presets ?? []).map((p) => p.name),
          getSelectedPresetName: () => activePreset?.name ?? '',
          getSelectedPreset: () => {
            const idx = (data?.presets ?? []).findIndex((p) => p.id === activePreset?.id);
            return idx >= 0 ? idx : undefined;
          },
          findPreset: (name: string) => {
            const idx = (data?.presets ?? []).findIndex((p) => p.name === name);
            return idx >= 0 ? String(idx) : undefined;
          },
          selectPreset: (nameOrIdx: string | number) => {
            const list = data?.presets ?? [];
            if (typeof nameOrIdx === 'number') {
              const target = list[nameOrIdx];
              if (!target) return false;
              void handleLoadPreset(target.name);
              return true;
            }
            const trimmed = String(nameOrIdx ?? '').trim();
            if (list.some((p) => p.name === trimmed)) {
              void handleLoadPreset(trimmed);
              return true;
            }
            if (/^\d+$/.test(trimmed)) {
              const target = list[Number(trimmed)];
              if (!target) return false;
              void handleLoadPreset(target.name);
              return true;
            }
            void handleLoadPreset(trimmed);
            return true;
          },
        },
      ToolManager: toolRegistry.ToolManager,
      registerFunctionTool: scopedTools.registerFunctionTool,
      unregisterFunctionTool: scopedTools.unregisterFunctionTool,
      canPerformToolCalls: toolRegistry.canPerformToolCalls,
    };
  };
  const contextReader = useRef(readContext);
  useLayoutEffect(() => { contextReader.current = readContext; });
  useLayoutEffect(() => {
    const host = window as Window & {
      SillyTavern?: Record<string, unknown>;
      Popup?: typeof Popup;
      callGenericPopup?: typeof callGenericPopup;
      POPUP_TYPE?: typeof POPUP_TYPE;
      POPUP_RESULT?: typeof POPUP_RESULT;
      __tavernPresetCache?: Map<string, Record<string, unknown>>;
      toastr?: ReturnType<typeof createHostToastr>;
      $?: unknown;
      jQuery?: unknown;
      _?: unknown;
      z?: unknown;
      YAML?: unknown;
    };
    const previousSt = host.SillyTavern;
    const previousPopup = host.Popup;
    const previousCallGenericPopup = host.callGenericPopup;
    const previousPopupType = host.POPUP_TYPE;
    const previousPopupResult = host.POPUP_RESULT;
    const previousPresetCache = host.__tavernPresetCache;
    const previousToastr = host.toastr;
    const previousDollar = host.$;
    const previousJQuery = host.jQuery;
    const previousLodash = host._;
    const previousZod = host.z;
    const previousYaml = host.YAML;
    const originalFetch = window.fetch;

    let installedHostDomGlobals = false;
    if (allowHostDomHelperMount) {
      installedHostDomGlobals = true;
      ensureHostJQuery();
      host.SillyTavern = {
        getContext: (scopeMode?: 'global' | 'scoped') => contextReader.current(scopeMode),
        POPUP_TYPE,
        POPUP_RESULT,
        Popup,
        callGenericPopup,
        getPresetManager: () => contextReader.current().getPresetManager(),
      };
      host.Popup = Popup;
      host.callGenericPopup = callGenericPopup;
      host.POPUP_TYPE = POPUP_TYPE;
      host.POPUP_RESULT = POPUP_RESULT;
      host.toastr = hostToastr;
      if (!host._) host._ = lodash;
      if (!host.z) host.z = zod4;
      if (!host.YAML) host.YAML = (host as unknown as Record<string, unknown>).__TAVERN_YAML__;
    } else {
      host.SillyTavern = {
        getContext: (scopeMode?: 'global' | 'scoped') => contextReader.current(scopeMode),
        getPresetManager: () => contextReader.current().getPresetManager(),
      };
    }
    host.__tavernPresetCache = presetCacheRef.current;
    const worldFetch = createWorldInfoFetch(originalFetch.bind(window), name => contextReader.current().loadWorldInfo(name), document.baseURI);
    window.fetch = createChatApiFetch(worldFetch, handleApiProxy, document.baseURI);
    const uninstallExportBridge = installWindowExportBridge(window, handleExportFile);
    return () => {
      uninstallExportBridge();
      if (previousSt !== undefined) host.SillyTavern = previousSt; else delete host.SillyTavern;
      if (previousPresetCache !== undefined) host.__tavernPresetCache = previousPresetCache; else delete host.__tavernPresetCache;
      if (installedHostDomGlobals) {
        if (previousPopup !== undefined) host.Popup = previousPopup; else delete host.Popup;
        if (previousCallGenericPopup !== undefined) host.callGenericPopup = previousCallGenericPopup; else delete host.callGenericPopup;
        if (previousPopupType !== undefined) host.POPUP_TYPE = previousPopupType; else delete host.POPUP_TYPE;
        if (previousPopupResult !== undefined) host.POPUP_RESULT = previousPopupResult; else delete host.POPUP_RESULT;
        if (previousToastr !== undefined) host.toastr = previousToastr; else delete host.toastr;
        if (previousDollar !== undefined) host.$ = previousDollar; else delete host.$;
        if (previousJQuery !== undefined) host.jQuery = previousJQuery; else delete host.jQuery;
        if (previousLodash !== undefined) host._ = previousLodash; else delete host._;
        if (previousZod !== undefined) host.z = previousZod; else delete host.z;
        if (previousYaml !== undefined) host.YAML = previousYaml; else delete host.YAML;
      }
      window.fetch = originalFetch;
    };
  }, [handleApiProxy, handleExportFile, allowHostDomHelperMount]);
  const prevAllowHostDomRef = useRef(allowHostDomHelperMount);
  useEffect(() => {
    const wasEnabled = prevAllowHostDomRef.current;
    prevAllowHostDomRef.current = allowHostDomHelperMount;
    if (wasEnabled && !allowHostDomHelperMount) {
      closeAllPopups();
      const hostRec = window as unknown as Record<string, unknown>;
      delete hostRec.__tavernRuntimeStack;
      delete hostRec.__tavernParentWriteOwners;
      delete hostRec.__TAVERN_SHARED_GLOBALS__;
      delete hostRec.__TAVERN_PENDING_GLOBALS__;
      delete hostRec.__tavernPresetManager;
      delete hostRec.TavernHelper;
    }
  }, [allowHostDomHelperMount]);

  const globalHelperSig = useMemo(() => JSON.stringify(data?.globalHelperScripts), [data?.globalHelperScripts]);
  const scopedHelperSig = useMemo(() => {
    return JSON.stringify([activeCard?.id, activePreset?.id, activeCard?.helperScripts, activePreset?.helperScripts]);
  }, [activeCard, activePreset]);
  const enabledHelperSig = useMemo(() => {
    return JSON.stringify([scopedHelperSig, globalHelperSig]);
  }, [scopedHelperSig, globalHelperSig]);
  const cardRegexRevision = activeCard?.regexRevision;

  useEffect(() => {
    setCardFrontend(null);
    setMvuSchemaCount(0);
    setScriptErrors([]);
    clearToolPartition('scoped');
  }, [scopedHelperSig, clearToolPartition]);
  useEffect(() => {
    return () => {
      clearToolPartition('scoped');
    };
  }, [scopedHelperSig, runtimeRevision, clearToolPartition]);
  useEffect(() => {
    return () => {
      clearToolPartition('global');
    };
  }, [globalHelperSig, runtimeRevision, clearToolPartition]);
  useEffect(() => {
    worldbookCacheRef.current.clear();
  }, [cardKey]);
  // Partition buttonOverrides by `${scopeMode}:${scriptId}` so UUID global scripts clean accurately.
  useEffect(() => {
    setButtonOverrides((prev) => {
      const next = new Map<string, TavernHelperScriptButton[]>();
      prev.forEach((v, k) => {
        if (k.startsWith('global:')) next.set(k, v);
      });
      return next;
    });
  }, [scopedHelperSig]);
  useEffect(() => {
    setButtonOverrides(new Map());
  }, [data?.config.userName]);
  useEffect(() => {
    const validGlobalIds = new Set(
      (data?.globalHelperScripts ?? []).filter((s) => s.enabled && s.id).map((s) => s.id as string),
    );
    setButtonOverrides((prev) => {
      const next = new Map<string, TavernHelperScriptButton[]>();
      prev.forEach((v, k) => {
        if (!k.startsWith('global:')) {
          next.set(k, v);
        } else {
          const scriptId = k.slice('global:'.length);
          if (validGlobalIds.has(scriptId)) next.set(k, v);
        }
      });
      return next;
    });
  }, [globalHelperSig, data?.globalHelperScripts]);

  // Extract enabled SillyTavern `#chat .mes .mes_text` prose-beautifier scripts for FloorRenderer (card scripts only)
  const activeProseBeautifierScripts = useMemo(() => {
    return (frontend?.helperScripts ?? []).filter(
      (s) => s.enabled && s.source !== 'global' && s.source !== 'preset' && isProseBeautifierScript(s.content),
    );
  }, [frontend]);

  // Auto-load card/preset/global helper scripts in the background so MVU Zod schemas and preset panels activate automatically.
  // Sends `skipScriptHashes: Record<string, string>` so the server verifies real-time SHA-1 match before omitting content.
  useEffect(() => {
    const needsFrontend =
      Boolean(activeCard?.hasHelperScripts) ||
      Boolean(activeCard?.hasFrontendHtml) ||
      Boolean(activePreset?.helperScripts?.some((s) => s.enabled)) ||
      Boolean(data?.globalHelperScripts?.some((s) => s.enabled));
    if (!needsFrontend || data?.panelPreview) {
      if (!needsFrontend) {
        setCardFrontend(current => current?.htmlTemplates.length ? null : current);
        setGlobalFrontend(null);
      }
      setMvuSchemaCount(0);
      return;
    }
    let cancelled = false;
    const app = appRef.current;
    if (!app) return;

    const scriptCacheKey = (source: string | undefined, id: string) => `${source || 'card'}:${id}`;
    const expectedMeta = new Map<string, { id: string; charLength: number; contentHash?: string }>();
    const idCounts = new Map<string, number>();
    const scopedSummaries: Array<{ source: 'global' | 'preset' | 'card'; summary: HelperScriptSummary }> = [
      ...(data?.globalHelperScripts ?? []).map((summary) => ({ source: 'global' as const, summary })),
      ...(activePreset?.helperScripts ?? []).map((summary) => ({ source: 'preset' as const, summary })),
      ...(activeCard?.helperScripts ?? []).map((summary) => ({ source: 'card' as const, summary })),
    ];
    for (const { source, summary } of scopedSummaries) {
      if (summary.id) {
        expectedMeta.set(scriptCacheKey(source, summary.id), {
          id: summary.id,
          charLength: summary.charLength,
          contentHash: summary.contentHash,
        });
        idCounts.set(summary.id, (idCounts.get(summary.id) ?? 0) + 1);
      }
    }
    const skipScriptHashes: Record<string, string> = {};
    for (const [cacheKey, entry] of scriptContentCacheRef.current.entries()) {
      const expected = expectedMeta.get(cacheKey);
      if (
        expected &&
        idCounts.get(expected.id) === 1 &&
        expected.charLength === entry.charLength &&
        expected.contentHash &&
        expected.contentHash === entry.contentHash
      ) {
        skipScriptHashes[expected.id] = entry.contentHash;
      }
    }

    const fetchFrontend = async (allowSkip: boolean) => {
      const res = await callAppTool(app, 'story_app_get_card_frontend', {
        cardId: activeCard?.id,
        ...(allowSkip && Object.keys(skipScriptHashes).length > 0 ? { skipScriptHashes } : {}),
      });
      if (cancelled || res?.isError) return;
      const sc = res?.structuredContent as CardFrontendPayload | undefined;
      if (!sc) return;
      let cacheMissed = false;
      const hydratedScripts = (sc.helperScripts ?? []).map((script) => {
        const cacheKey = script.id ? scriptCacheKey(script.source, script.id) : '';
        const meta = cacheKey ? expectedMeta.get(cacheKey) : undefined;
        if (script.omittedContent && cacheKey) {
          const cached = scriptContentCacheRef.current.get(cacheKey);
          const hashMatches = !script.contentHash || !cached?.contentHash || script.contentHash === cached.contentHash;
          if (cached && hashMatches) {
            return { ...script, content: cached.content, contentHash: cached.contentHash, omittedContent: false };
          }
          cacheMissed = true;
          return script;
        }
        if (cacheKey && typeof script.content === 'string') {
          const contentHash = script.contentHash ?? meta?.contentHash;
          scriptContentCacheRef.current.set(cacheKey, {
            content: script.content,
            charLength: script.content.length,
            contentHash,
          });
          return { ...script, contentHash };
        }
        return script;
      });
      if (cacheMissed && allowSkip) {
        await fetchFrontend(false);
        return;
      }
      const hydratedPayload: CardFrontendPayload = { ...sc, helperScripts: hydratedScripts };
      if (sc.activePresetName && sc.activePresetData) {
        presetCacheRef.current.set(sc.activePresetName, sc.activePresetData);
      }
      setCardFrontend(hydratedPayload);
      const globalScripts = hydratedScripts.filter((s) => s.source === 'global');
      setGlobalFrontend(globalScripts.length > 0 ? { ...hydratedPayload, helperScripts: globalScripts } : null);
    };

    void fetchFrontend(true).catch(() => {
      // ignore transient errors
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabledHelperSig, cardRegexRevision, activeCard?.hasFrontendHtml, data?.panelPreview]);

  const schedulePresetBootstrapRefresh = useCallback(() => {
    if (presetRefreshTimerRef.current) clearTimeout(presetRefreshTimerRef.current);
    presetRefreshTimerRef.current = setTimeout(() => {
      presetRefreshTimerRef.current = null;
      const app = appRef.current;
      if (!app) return;
      void presetWriteQueueRef.current
        .then(() => callAppTool(app, 'story_app_bootstrap', {}))
        .then((res) => {
          if (res?.isError) return;
          const sc = res?.structuredContent as BootstrapData | undefined;
          if (sc && sc.config) setData(sc);
        })
        .catch(() => {
          // ignore transient refresh failure
        });
    }, 350);
  }, []);

  useEffect(() => {
    return () => {
      if (presetRefreshTimerRef.current) clearTimeout(presetRefreshTimerRef.current);
    };
  }, []);

  const broadcastPresetSync = useCallback((patch: {
    presetNames?: string[];
    activePresetName?: string;
    activePresetData?: Record<string, unknown> | null;
    globalRegexes?: Record<string, unknown>[];
    presetRegexes?: Record<string, unknown>[];
    charRegexes?: Record<string, unknown>[];
  }) => {
    broadcastScopedVars({ type: 'tavern:presetSync', ...patch });
  }, [broadcastScopedVars]);

  const syncLivePresetAndRegexToIframes = useCallback(async (presetNamesOverride?: string[]) => {
    const app = appRef.current;
    if (!app) return;
    presetCacheRef.current.clear();
    try {
      await presetWriteQueueRef.current;
      const [presetRes, globalRxRes, charRxRes] = await Promise.all([
        callAppTool(app, 'story_app_get_preset_full', { name: 'in_use' }),
        callAppTool(app, 'story_app_get_regexes', { scope: 'global' }),
        callAppTool(app, 'story_app_get_regexes', { scope: 'character', targetName: 'current' }),
      ]);
      const pSc = presetRes?.structuredContent as { found?: boolean; name?: string; preset?: Record<string, unknown> | null } | undefined;
      const gSc = globalRxRes?.structuredContent as { regexes?: Record<string, unknown>[] } | undefined;
      const cSc = charRxRes?.structuredContent as { regexes?: Record<string, unknown>[] } | undefined;
      const activeData = pSc?.found && pSc.preset ? pSc.preset : null;
      const activeName = pSc?.found && pSc.name ? pSc.name : '';
      if (activeName && activeData) {
        presetCacheRef.current.set(activeName, activeData);
      }
      const ext = activeData?.extensions as Record<string, unknown> | undefined;
      broadcastPresetSync({
        ...(presetNamesOverride ? { presetNames: presetNamesOverride } : {}),
        activePresetName: activeName,
        activePresetData: activeData,
        presetRegexes: Array.isArray(ext?.regex_scripts) ? (ext.regex_scripts as Record<string, unknown>[]) : [],
        ...(Array.isArray(gSc?.regexes) ? { globalRegexes: gSc.regexes } : {}),
        ...(Array.isArray(cSc?.regexes) ? { charRegexes: cSc.regexes } : {}),
      });
    } catch {
      // ignore transient sync failure
    }
  }, [broadcastPresetSync]);

  const handleGetPreset = useCallback(async (name: string) => {
    const app = appRef.current;
    if (!app) return { found: false, preset: null };
    try {
      await presetWriteQueueRef.current;
      const res = await callAppTool(app, 'story_app_get_preset_full', { name });
      if (res?.isError) return { found: false, preset: null };
      const sc = res?.structuredContent as { found?: boolean; name?: string; preset?: Record<string, unknown> | null } | undefined;
      if (sc?.found && sc.preset) {
        if (sc.name) presetCacheRef.current.set(sc.name, sc.preset);
        return { found: true, preset: sc.preset };
      }
      return { found: false, preset: null };
    } catch {
      return { found: false, preset: null };
    }
  }, []);

  const handleReplacePreset = useCallback((name: string, preset: Record<string, unknown>, createIfMissing?: boolean) => {
    const app = appRef.current;
    if (!app || readOnly) return Promise.resolve({ ok: false, preset: null as Record<string, unknown> | null });
    const task = presetWriteQueueRef.current.then(async () => {
      const serialized = JSON.stringify(preset);
      let args: Record<string, unknown>;
      if (utf8ByteLength(serialized) >= 384 * 1024) {
        const staged = await stageUploadText(serialized, `预设 ${name}`, { silent: true });
        if (!staged) return { ok: false, preset: null };
        args = staged.uploadId
          ? { name, uploadId: staged.uploadId, createIfMissing: Boolean(createIfMissing), receiptOnly: true }
          : { name, preset, createIfMissing: Boolean(createIfMissing), receiptOnly: true };
      } else {
        args = { name, preset, createIfMissing: Boolean(createIfMissing), receiptOnly: true };
      }
      const res = await callAppTool(app, 'story_app_replace_preset', args);
      if (res?.isError) return { ok: false, preset: null };
      const sc = res?.structuredContent as {
        ok?: boolean;
        changed?: boolean;
        name?: string;
        preset?: Record<string, unknown> | null;
        presetNames?: string[];
      } | undefined;
      const canonical = sc?.preset ?? null;
      const authoritativeNames = Array.isArray(sc?.presetNames) ? sc.presetNames : undefined;
      if (sc?.name && canonical) {
        presetCacheRef.current.set(sc.name, canonical);
        const isActive = name === 'in_use' || sc.name === activePreset?.name;
        if (isActive) {
          const ext = canonical.extensions as Record<string, unknown> | undefined;
          broadcastPresetSync({
            ...(authoritativeNames ? { presetNames: authoritativeNames } : {}),
            activePresetName: sc.name,
            activePresetData: canonical,
            ...(Array.isArray(ext?.regex_scripts) ? { presetRegexes: ext.regex_scripts as Record<string, unknown>[] } : {}),
          });
        } else if (authoritativeNames) {
          broadcastPresetSync({ presetNames: authoritativeNames });
        }
      } else if (authoritativeNames) {
        broadcastPresetSync({ presetNames: authoritativeNames });
      }
      if (sc?.changed) schedulePresetBootstrapRefresh();
      return { ok: Boolean(sc?.ok), preset: canonical };
    }, () => ({ ok: false, preset: null }));
    presetWriteQueueRef.current = task.catch(() => ({ ok: false, preset: null }));
    return task;
  }, [readOnly, activePreset?.name, broadcastPresetSync, schedulePresetBootstrapRefresh]);

  const handleLoadPreset = useCallback((name: string) => {
    const app = appRef.current;
    if (!app || readOnly) return Promise.resolve(false);
    const task = presetWriteQueueRef.current.then(async () => {
      const res = await callAppTool(app, 'story_app_load_preset_by_name', { name });
      if (res?.isError) return false;
      const sc = res?.structuredContent as (BootstrapData & { presetNames?: string[] }) | { ok?: boolean; presetNames?: string[] } | undefined;
      if (sc && 'config' in sc && sc.config) {
        setData(sc);
        const fullRes = await callAppTool(app, 'story_app_get_preset_full', { name: 'in_use' });
        const fullSc = fullRes?.structuredContent as { found?: boolean; name?: string; preset?: Record<string, unknown> | null } | undefined;
        if (fullSc?.found && fullSc.preset) {
          if (fullSc.name) presetCacheRef.current.set(fullSc.name, fullSc.preset);
          const ext = fullSc.preset.extensions as Record<string, unknown> | undefined;
          broadcastPresetSync({
            presetNames: Array.isArray(sc.presetNames) ? sc.presetNames : sc.presets.map((p) => p.name),
            activePresetName: fullSc.name ?? name,
            activePresetData: fullSc.preset,
            ...(Array.isArray(ext?.regex_scripts) ? { presetRegexes: ext.regex_scripts as Record<string, unknown>[] } : {}),
          });
        }
        return true;
      }
      return Boolean((sc as { ok?: boolean } | undefined)?.ok);
    }, () => false);
    presetWriteQueueRef.current = task.catch(() => false);
    return task;
  }, [readOnly, broadcastPresetSync]);

  const handleDeletePreset = useCallback((name: string) => {
    const app = appRef.current;
    if (!app || readOnly) return Promise.resolve(false);
    const task = presetWriteQueueRef.current.then(async () => {
      const res = await callAppTool(app, 'story_app_delete_preset_by_name', { name });
      if (res?.isError) return false;
      const sc = res?.structuredContent as { ok?: boolean; deleted?: boolean; presetNames?: string[] } | undefined;
      if (sc?.deleted) {
        presetCacheRef.current.delete(name);
        broadcastPresetSync({
          presetNames: Array.isArray(sc.presetNames)
            ? sc.presetNames
            : (data?.presets ?? []).map((p) => p.name).filter((n) => n !== name),
        });
        schedulePresetBootstrapRefresh();
      }
      return Boolean(sc?.deleted);
    }, () => false);
    presetWriteQueueRef.current = task.catch(() => false);
    return task;
  }, [readOnly, data?.presets, broadcastPresetSync, schedulePresetBootstrapRefresh]);

  const handleRenamePreset = useCallback((name: string, newName: string) => {
    const app = appRef.current;
    if (!app || readOnly) return Promise.resolve(false);
    const task = presetWriteQueueRef.current.then(async () => {
      const res = await callAppTool(app, 'story_app_rename_preset', { name, newName });
      if (res?.isError) return false;
      const sc = res?.structuredContent as { ok?: boolean; presetNames?: string[] } | undefined;
      if (sc?.ok) {
        const cached = presetCacheRef.current.get(name);
        if (cached) {
          presetCacheRef.current.delete(name);
          presetCacheRef.current.set(newName, cached);
        }
        broadcastPresetSync({
          presetNames: Array.isArray(sc.presetNames)
            ? sc.presetNames
            : (data?.presets ?? []).map((p) => (p.name === name ? newName : p.name)),
          ...(activePreset?.name === name ? { activePresetName: newName } : {}),
        });
        schedulePresetBootstrapRefresh();
      }
      return Boolean(sc?.ok);
    }, () => false);
    presetWriteQueueRef.current = task.catch(() => false);
    return task;
  }, [readOnly, data?.presets, activePreset?.name, broadcastPresetSync, schedulePresetBootstrapRefresh]);

  const handleGetRegexes = useCallback(async (scope: 'global' | 'preset' | 'character', targetName?: string) => {
    const app = appRef.current;
    if (!app) return { found: false, regexes: [] as Record<string, unknown>[] };
    try {
      await presetWriteQueueRef.current;
      const res = await callAppTool(app, 'story_app_get_regexes', { scope, targetName });
      if (res?.isError) return { found: false, regexes: [] };
      const sc = res?.structuredContent as { found?: boolean; regexes?: Record<string, unknown>[] } | undefined;
      return { found: Boolean(sc?.found), regexes: Array.isArray(sc?.regexes) ? sc.regexes : [] };
    } catch {
      return { found: false, regexes: [] };
    }
  }, []);

  const handleReplaceRegexes = useCallback(
    (scope: 'global' | 'preset' | 'character', regexes: Record<string, unknown>[], targetName?: string) => {
      const app = appRef.current;
      if (!app || readOnly) return Promise.resolve({ ok: false, regexes: undefined as Record<string, unknown>[] | undefined });
      const task = presetWriteQueueRef.current.then(async () => {
        const serialized = JSON.stringify(regexes);
        let args: Record<string, unknown>;
        if (utf8ByteLength(serialized) >= 384 * 1024) {
          const staged = await stageUploadText(serialized, `正则 ${scope}`, { silent: true });
          if (!staged) return { ok: false, regexes: undefined };
          args = staged.uploadId
            ? { scope, targetName, uploadId: staged.uploadId, receiptOnly: true }
            : { scope, targetName, regexes, receiptOnly: true };
        } else {
          args = { scope, targetName, regexes, receiptOnly: true };
        }
        const res = await callAppTool(app, 'story_app_replace_regexes', args);
        if (res?.isError) return { ok: false, regexes: undefined };
        const sc = res?.structuredContent as { ok?: boolean; changed?: boolean; regexes?: Record<string, unknown>[] } | undefined;
        const normalized = Array.isArray(sc?.regexes) ? sc.regexes : regexes;
        if (sc?.ok) {
          if (scope === 'global') broadcastPresetSync({ globalRegexes: normalized });
          else if (scope === 'preset' && (!targetName || targetName === 'in_use' || targetName === activePreset?.name)) {
            broadcastPresetSync({ presetRegexes: normalized });
          } else if (scope === 'character' && (!targetName || targetName === 'current' || targetName === activeCard?.name)) {
            broadcastPresetSync({ charRegexes: normalized });
          }
        }
        if (sc?.changed) schedulePresetBootstrapRefresh();
        return { ok: Boolean(sc?.ok), regexes: normalized };
      }, () => ({ ok: false, regexes: undefined }));
      presetWriteQueueRef.current = task.catch(() => ({ ok: false, regexes: undefined }));
      return task;
    },
    [readOnly, activePreset?.name, activeCard?.name, broadcastPresetSync, schedulePresetBootstrapRefresh],
  );

  const handleHostToast = useCallback((level: ToastLevel, text: string, title?: string, options?: HostToastrOptions) => {
    hostToastr[level](text, title, options);
  }, []);
  const handleHostToastClear = useCallback(() => {
    hostToastr.clear();
  }, []);
  const handleRuntimeSelectGreeting = useCallback((targetIdx: number) => {
    void callTool('story_app_select_greeting', { index: targetIdx });
  }, [callTool]);

  const statWriteQueue = useRef(Promise.resolve());
  const statWriteVersion = useRef(0);
  const greetingIndex = activeCard?.activeGreetingIndex ?? 0;
  const showSettlementPreview = useCallback<SandboxStatUpdate>((statData, origin) => {
    setData(prev => {
      if (!prev || !origin || prev.config.activeCardId !== origin.cardId ||
          prev.activeChatSlot !== origin.chatSlot || prev.storyTurns.at(-1)?.turnId !== origin.turnId) return prev;
      return { ...prev, statData, statBeforePreview: prev.statBeforePreview ?? prev.statData ?? {} };
    });
  }, []);
  const handleSilentStatUpdate = useCallback<SandboxStatUpdate>((statData, origin) => {
    const app = appRef.current;
    if (!app || readOnly) return;
    const expected = { cardId: cardKey || 'default', chatSlot: slotKey, turnId: newestTurnId ?? null, greetingIndex };
    if (origin && ((origin.cardId !== undefined && origin.cardId !== expected.cardId) ||
        (origin.chatSlot !== undefined && origin.chatSlot !== expected.chatSlot) ||
        (origin.turnId !== undefined && origin.turnId !== expected.turnId) ||
        (origin.greetingIndex !== undefined && origin.greetingIndex !== expected.greetingIndex))) {
      setStatusMsg('楼层或存档已切换，已取消过期的变量写入');
      return;
    }
    const version = ++statWriteVersion.current;
    statWriteQueue.current = statWriteQueue.current.then(async () => {
      const result = await callAppTool(app, 'story_app_set_stat_data', {
        statData,
        expected,
        messageVariables: origin?.messageVariables,
        receiptOnly: true,
      });
      if (result.isError) throw new Error(result.content?.find(item => item.type === 'text')?.text || '变量保存失败');
      const currentStat = result.structuredContent?.statData as Record<string, unknown> | undefined;
      if (origin?.messageVariables && newestTurnId && currentStat) savedSnapshots.set(newestTurnId, currentStat);
      if (!currentStat || version !== statWriteVersion.current) return;
      setData(prev => {
        const card = prev?.cards.find(item => item.id === prev.config.activeCardId);
        if (!prev || (prev.config.activeCardId || 'default') !== expected.cardId ||
            (prev.activeChatSlot || 'default') !== expected.chatSlot ||
            (prev.storyTurns.at(-1)?.turnId ?? null) !== expected.turnId ||
            (card?.activeGreetingIndex ?? 0) !== expected.greetingIndex) return prev;
        if (stableStringify(prev.statData ?? {}) === stableStringify(currentStat)) return prev;
        return { ...prev, statData: currentStat };
      });
    }).catch(error => setStatusMsg(error instanceof Error ? error.message : '变量保存失败'));
  }, [cardKey, slotKey, newestTurnId, greetingIndex, savedSnapshots, readOnly]);

  // broadcastScopedVars and emitHostEvent are declared near top of App to avoid TDZ before preset sync hooks.

  // Global cross-iframe event relay: forward eventEmit() from trusted managed sandbox iframes only
  useEffect(() => {
    const onBroadcast = (evt: MessageEvent) => {
      const msg = evt.data;
      if (!msg || typeof msg !== 'object' || msg.type !== 'tavern:eventBroadcast') return;
      if (!isManagedIframeSource(evt.source, { allowOpaqueProse: false })) return;
      if (typeof msg.event !== 'string' || !msg.event) return;
      const originWidgetId = typeof msg.widgetId === 'string' ? msg.widgetId : '';
      const args = Array.isArray(msg.args) ? msg.args : [];
      emitHostEvent(msg.event, args, originWidgetId);
    };
    window.addEventListener('message', onBroadcast);
    return () => window.removeEventListener('message', onBroadcast);
  }, [emitHostEvent]);

  // Broadcast CHAT_CHANGED ('chat_id_changed') to all mounted iframes when active card or chat slot switches
  const prevBroadcastScopeRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const slot = data?.activeChatSlot;
    if (!slot) return;
    const scopeKey = `${data?.config.activeCardId || ''}:${slot}`;
    if (prevBroadcastScopeRef.current !== undefined && prevBroadcastScopeRef.current !== scopeKey) {
      broadcastScopedVars({ type: 'tavern:chatChanged', chatId: slot });
      void eventSource.emit(ST_EVENT_TYPES.CHAT_CHANGED, slot).catch(() => {});
    }
    prevBroadcastScopeRef.current = scopeKey;
  }, [data?.config.activeCardId, data?.activeChatSlot, broadcastScopedVars, eventSource]);

  const persistScopedBucket = useCallback(
    (
      bucketKey: string,
      entry: {
        scope: 'chat' | 'character' | 'preset' | 'global' | 'script';
        scriptId?: string;
        data: Record<string, unknown>;
        json: string;
        target: { cardId: string; chatSlot: string; presetId: string };
      },
    ) => {
      const app = appRef.current;
      if (!app) return;
      // Oversized payloads are dropped BEFORE they reach the MCP tool: the tool call would be
      // rejected server-side anyway, but marking it persisted here stops the 1500ms debounce from
      // retrying (and re-warning) forever while a card keeps ticking.
      if (entry.json.length > MAX_SCOPED_VARS_JSON_CHARS) {
        scopedPersistedJsonRef.current.set(bucketKey, entry.json);
        if (!scopedOversizeWarned.has(bucketKey)) {
          scopedOversizeWarned.add(bucketKey);
          console.warn(
            `[TavernInAGY] scoped variables "${bucketKey}" are ${entry.json.length} chars (limit ${MAX_SCOPED_VARS_JSON_CHARS}); kept in memory only, not persisted.`,
          );
        }
        return;
      }
      scopedPersistedJsonRef.current.set(bucketKey, entry.json);
      callAppTool(app, 'story_app_set_scoped_vars', {
        scope: entry.scope,
        ...(entry.scriptId ? { scriptId: entry.scriptId } : {}),
        cardId: entry.target.cardId,
        chatSlot: entry.target.chatSlot,
        presetId: entry.target.presetId,
        data: entry.data,
      })
        .catch(() => {
          // Allow retry on next mutation if transient IPC failure occurred
          if (scopedPersistedJsonRef.current.get(bucketKey) === entry.json) {
            scopedPersistedJsonRef.current.delete(bucketKey);
          }
        });
    },
    [],
  );

  const flushPendingScopedVars = useCallback(() => {
    scopedPersistTimersRef.current.forEach((timer) => clearTimeout(timer));
    scopedPersistTimersRef.current.clear();
    const pendingEntries = Array.from(scopedPendingRef.current.entries());
    scopedPendingRef.current.clear();
    for (const [bucketKey, entry] of pendingEntries) {
      if (scopedPersistedJsonRef.current.get(bucketKey) === entry.json) continue;
      persistScopedBucket(bucketKey, entry);
    }
  }, [persistScopedBucket]);

  // Sync initial / slot-switched scopedVariables from backend into memory & live iframes
  const activeScopedContextKey = data
    ? `${data.config.activeCardId || 'default'}|${data.activeChatSlot || 'default'}|${data.config.activePresetId || 'default'}`
    : '';
  useEffect(() => {
    if (!data || !data.scopedVariables) return;
    const contextChanged = scopedContextKeyRef.current !== activeScopedContextKey;
    if (contextChanged) {
      if (scopedContextKeyRef.current) {
        flushPendingScopedVars();
      }
      scopedContextKeyRef.current = activeScopedContextKey;
      scopedTargetRef.current = {
        cardId: data.config.activeCardId || 'default',
        chatSlot: data.activeChatSlot || 'default',
        presetId: data.config.activePresetId || 'default',
      };
      scopedPersistedJsonRef.current.clear();
      const nextScoped: SandboxScopedVariables = {
        chat: data.scopedVariables.chat ?? {},
        character: data.scopedVariables.character ?? {},
        preset: data.scopedVariables.preset ?? {},
        global: data.scopedVariables.global ?? {},
        script: data.scopedVariables.script ?? {},
      };
      scopedVarsRef.current = nextScoped;
      const rev = ++scopedVarsRevRef.current;
      broadcastScopedVars({
        type: 'tavern:scopedVarsSync',
        rev,
        scopedVariables: nextScoped,
      });
    }
  }, [activeScopedContextKey, data, broadcastScopedVars, flushPendingScopedVars]);

  // Global hub: listen to sandbox scoped variable writes, hot-broadcast with origin+rev, and debounce persist
  useEffect(() => {
    const validScopes = new Set(['chat', 'character', 'preset', 'global', 'script']);
    const onMessage = (evt: MessageEvent) => {
      const msg = evt.data;
      if (!msg || typeof msg !== 'object' || msg.type !== 'tavern:updateScopedVars') return;
      if (typeof msg.scope !== 'string' || !validScopes.has(msg.scope)) return;
      const isPrivilegedScope = msg.scope === 'global' || msg.scope === 'preset' || msg.scope === 'character';
      if (!isManagedIframeSource(evt.source, { allowOpaqueProse: !isPrivilegedScope })) return;
      if (!msg.data || typeof msg.data !== 'object' || Array.isArray(msg.data)) return;

      const scope = msg.scope as 'chat' | 'character' | 'preset' | 'global' | 'script';
      const scriptId = scope === 'script' ? String(msg.scriptId || '__default__') : undefined;
      const nextData = msg.data as Record<string, unknown>;
      const originWidgetId = typeof msg.widgetId === 'string' ? msg.widgetId : '';

      // 1. Update in-memory truth immediately
      const cur = scopedVarsRef.current;
      if (scope === 'script') {
        cur.script = { ...(cur.script ?? {}), [scriptId!]: nextData };
      } else {
        cur[scope] = nextData;
      }

      // 2. Hot-broadcast to all mounted iframes with monotonic rev & originWidgetId to prevent loops
      const rev = ++scopedVarsRevRef.current;
      broadcastScopedVars({
        type: 'tavern:scopedVarsSync',
        originWidgetId,
        rev,
        scope,
        scriptId,
        data: nextData,
      });

      // 3. Content deduplication + 1500ms trailing debounce before disk persistence
      let serialized = '';
      try {
        serialized = stableStringify(nextData);
      } catch {
        return;
      }
      const bucketKey = scope === 'script' ? `script:${scriptId}` : scope;
      if (scopedPersistedJsonRef.current.get(bucketKey) === serialized) {
        const existingTimer = scopedPersistTimersRef.current.get(bucketKey);
        if (existingTimer) {
          clearTimeout(existingTimer);
          scopedPersistTimersRef.current.delete(bucketKey);
        }
        scopedPendingRef.current.delete(bucketKey);
        return;
      }

      scopedPendingRef.current.set(bucketKey, {
        scope,
        scriptId,
        data: nextData,
        json: serialized,
        target: { ...scopedTargetRef.current },
      });
      const prevTimer = scopedPersistTimersRef.current.get(bucketKey);
      if (prevTimer) clearTimeout(prevTimer);
      const timer = setTimeout(() => {
        scopedPersistTimersRef.current.delete(bucketKey);
        const pending = scopedPendingRef.current.get(bucketKey);
        if (!pending) return;
        scopedPendingRef.current.delete(bucketKey);
        if (scopedPersistedJsonRef.current.get(bucketKey) === pending.json) return;
        persistScopedBucket(bucketKey, pending);
      }, 1500);
      scopedPersistTimersRef.current.set(bucketKey, timer);
    };

    const onPageHide = () => flushPendingScopedVars();
    window.addEventListener('message', onMessage);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('message', onMessage);
      window.removeEventListener('pagehide', onPageHide);
      flushPendingScopedVars();
    };
  }, [broadcastScopedVars, flushPendingScopedVars, persistScopedBucket]);

  const handleGetWorldbook = useCallback(
    async (bookName: string): Promise<{ found: boolean; entries: SandboxWorldbookEntry[] }> => {
      if (!appRef.current) return { found: false, entries: [] };
      try {
        const book = await readWorldbookCached(bookName, 'helper');
        return { found: Boolean(book), entries: book?.value as SandboxWorldbookEntry[] ?? [] };
      } catch {
        return { found: false, entries: [] };
      }
    },
    [cardKey],
  );

  const persistWorldbookBatchRef = useRef<
    (batch: { bookName: string; entries: SandboxWorldbookEntry[]; allowEmpty: boolean; cardId: string }) => Promise<void>
  >(async () => {});

  persistWorldbookBatchRef.current = async ({ bookName, entries, allowEmpty, cardId }) => {
    const app = appRef.current;
    if (!app) return;
    invalidateWorldbookCache(bookName);
    try {
      const res = await callAppTool(app, 'story_app_replace_worldbook', {
        bookName,
        entries,
        allowEmpty,
        cardId,
        receiptOnly: true,
      });
      if (res?.isError) {
        const errText =
          (res.content ?? [])
            .map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
            .filter(Boolean)
            .join(' ') || '未知工具错误';
        setStatusMsg(`操作失败: ${errText}`);
        return;
      }
      const receipt = res?.structuredContent as
        | {
            saved?: boolean;
            changed?: boolean;
            bookName?: string;
            bookId?: string;
            embeddedCardId?: string;
            entryCount?: number;
            constantCount?: number;
            embeddedEntries?: EmbeddedLoreEntrySummary[];
          }
        | undefined;
      if (receipt?.changed === false) return;
      if (receipt?.saved) {
        setData((current) => {
          if (!current) return current;
          if (receipt.embeddedCardId) {
            return {
              ...current,
              cards: current.cards.map((card) =>
                card.id === receipt.embeddedCardId
                  ? {
                      ...card,
                      embeddedLorebookCount: receipt.entryCount ?? card.embeddedLorebookCount,
                      embeddedLorebookEntries: receipt.embeddedEntries ?? card.embeddedLorebookEntries,
                    }
                  : card,
              ),
            };
          }
          if (receipt.bookId) {
            return {
              ...current,
              lorebooks: current.lorebooks.map((book) =>
                book.id === receipt.bookId
                  ? {
                      ...book,
                      entryCount: receipt.entryCount ?? book.entryCount,
                      constantCount: receipt.constantCount ?? book.constantCount,
                    }
                  : book,
              ),
            };
          }
          return current;
        });
      }
      try {
        await eventSource.emit(ST_EVENT_TYPES.WORLDINFO_UPDATED, bookName, entries);
      } catch (err) {
        handleScriptError('runtime', String(err));
      }
    } catch (err) {
      setStatusMsg(`操作失败: ${String(err)}`);
    }
  };

  const worldbookWriteQueue = useMemo(
    () =>
      createWorldbookWriteQueue<SandboxWorldbookEntry>(
        (batch) => persistWorldbookBatchRef.current(batch),
        64,
      ),
    [],
  );

  useEffect(() => {
    const onPageHide = () => worldbookWriteQueue.flush();
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      worldbookWriteQueue.dispose();
    };
  }, [worldbookWriteQueue]);

  useEffect(() => {
    return () => {
      worldbookWriteQueue.flush();
    };
  }, [cardKey, worldbookWriteQueue]);

  const handleReplaceWorldbook = useCallback(
    (bookName: string, entries: SandboxWorldbookEntry[], allowEmpty?: boolean) => {
      worldbookWriteQueue.enqueue({
        bookName,
        entries,
        allowEmpty: Boolean(allowEmpty),
        cardId: cardKey,
      });
    },
    [cardKey, worldbookWriteQueue],
  );

  /**
   * Applies floor mutations requested by card scripts (TavernHelper.setChatMessages /
   * createChatMessages / deleteChatMessages). The real chat is derived from the JSONL story log,
   * so every write goes through an MCP tool and then a bootstrap refresh.
   */
  const handleMutateMessages = useCallback<SandboxMessageMutator>(async (ops: SandboxMessageOp[]) => {
    const results: SandboxMessageResult[] = [];
    for (const op of ops) {
      results.push(await applySandboxMessageOp(op));
    }
    return results;

    async function applySandboxMessageOp(op: SandboxMessageOp): Promise<SandboxMessageResult> {
      const currentChatView = chatViewRef.current;
      const targets = currentChatView.targets;
      try {
        if (op.kind === 'edit') {
          const messageId = op.message_id;
          const target = typeof messageId === 'number' ? targets[messageId] : null;
          if (!target) return { ok: false, reason: '楼层不存在或尚未加载' };
          const text = op.message ?? '';
          if (target.kind === 'greeting') {
            const res = await callTool('story_app_edit_greeting', { index: target.greetingIndex, content: text });
            if (!res) return { ok: false, reason: '开场白写入失败' };
          } else if (target.kind === 'assistant') {
            const res = await callTool('story_app_edit_turn', { turnId: target.turnId, narrative: text });
            if (!res) return { ok: false, reason: '正文写入失败' };
          } else {
            const res = await callTool('story_app_edit_turn', { turnId: target.turnId, userMessage: text });
            if (!res) return { ok: false, reason: '用户消息写入失败' };
          }
          if (typeof messageId === 'number') emitHostEvent(ST_EVENT_TYPES.MESSAGE_EDITED, [messageId]);
          return { ok: true };
        }
        if (op.kind === 'create') {
          const text = op.message ?? '';
          if (op.role === 'user') {
            // Matches SillyTavern: the text only lands in the input box, no generation is started.
            composerTextRef.current = text;
            setComposerText(text);
            return { ok: true };
          }
          if (op.role === 'assistant') {
            const res = await callTool('story_app_append_turn', { narrative: text });
            return res ? { ok: true } : { ok: false, reason: '追加楼层失败' };
          }
          return { ok: false, reason: '暂不支持插入 system 楼层' };
        }
        if (op.kind === 'delete') {
          const ids = op.message_ids ?? [];
          const lastIndex = currentChatView.lastTurnIndex;
          const assistantTurnIds = new Set<string>();
          const userTurnIds = new Set<string>();
          for (const id of ids) {
            const target = targets[id];
            if (!target) return { ok: false, reason: '楼层不存在或尚未加载' };
            if (target.kind === 'greeting') return { ok: false, reason: '开场白楼层不可删除' };
            if (lastIndex === null || target.index !== lastIndex) {
              return { ok: false, reason: '仅支持删除最新楼层，历史楼层请用回滚' };
            }
            if (target.kind === 'assistant') assistantTurnIds.add(target.turnId);
            else userTurnIds.add(target.turnId);
          }
          for (const turnId of assistantTurnIds) {
            const res = await callTool('story_app_rollback_turn', { turnId, inclusive: false });
            if (!res) return { ok: false, reason: '删除楼层失败' };
            userTurnIds.delete(turnId);
          }
          for (const turnId of userTurnIds) {
            const res = await callTool('story_app_edit_turn', { turnId, userMessage: '' });
            if (!res) return { ok: false, reason: '删除用户楼层失败' };
          }
          return { ok: true };
        }
        return { ok: false, reason: '未知操作' };
      } catch (err) {
        return { ok: false, reason: String(err) };
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardKey]);

  const handleScriptError = useCallback((scriptName: string, message: string) => {
    setScriptErrors((prev) => {
      const exists = prev.some((e) => e.scriptName === scriptName && e.message === message);
      if (exists) return prev;
      return [
        { scriptName, message, at: new Date().toLocaleTimeString() },
        ...prev,
      ].slice(0, 10);
    });
  }, []);

  const groupedPresetSections = useMemo(() => {
    if (!activePreset) return [];
    const query = presetSearch.trim().toLowerCase();
    const groups: Array<{ title: string; id: string; items: PresetPromptSummary[] }> = [];
    let current = { title: '通用模块', id: '__default__', items: [] as PresetPromptSummary[] };

    for (const item of activePreset.prompts) {
      if (item.isSectionHeader) {
        if (current.items.length > 0) groups.push(current);
        current = { title: item.name, id: item.identifier, items: [] };
        continue;
      }
      if (
        query &&
        !item.name.toLowerCase().includes(query) &&
        !item.identifier.toLowerCase().includes(query)
      ) {
        continue;
      }
      current.items.push(item);
    }
    if (current.items.length > 0) groups.push(current);
    return groups;
  }, [activePreset, presetSearch]);

  const hasFullBootstrap = Boolean(data && !data.panelPreview);

  useEffect(() => {
    if (!allowHostDomHelperMount) {
      setShowExtMenu(false);
      setExtMenuHasChildren(false);
      return;
    }
    if (!hasFullBootstrap) return;
    const el = extMenuRef.current;
    if (!el) return;
    const syncExtMenuState = () => {
      setExtMenuHasChildren(el.childElementCount > 0);
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        const visible = window.getComputedStyle(el).display !== 'none';
        setShowExtMenu((prev) => (prev === visible ? prev : visible));
      }
    };
    syncExtMenuState();
    if (typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(syncExtMenuState);
    observer.observe(el, { childList: true, attributes: true, attributeFilter: ['style', 'class'] });
    return () => observer.disconnect();
  }, [allowHostDomHelperMount, hasFullBootstrap]);

  useEffect(() => {
    if (!showExtMenu || !allowHostDomHelperMount || !hasFullBootstrap) return;
    const onPointerDown = (e: Event) => {
      const target = e.target as Node | null;
      if (extMenuWrapRef.current && target && extMenuWrapRef.current.contains(target)) return;
      if (extMenuRef.current) extMenuRef.current.style.display = 'none';
      setShowExtMenu(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (extMenuRef.current) extMenuRef.current.style.display = 'none';
        setShowExtMenu(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [showExtMenu, allowHostDomHelperMount, hasFullBootstrap]);

  if (!data || data.panelPreview) {
    return (
      <div className="app-shell">
        <div className="card-box">
          <strong>{activeCard?.name || 'TavernInAGY'}</strong>
          <div className="muted">{statusMsg}</div>
          {data?.panelPreview && <button className="btn" onClick={() => void callTool('story_app_bootstrap', {})}>刷新</button>}
        </div>
      </div>
    );
  }

  const hasMvuInfo = Boolean(
    data.sessionState.timeOfDay ||
      data.sessionState.location ||
      data.sessionState.mood ||
      data.sessionState.outfit ||
      data.sessionState.affection !== 0,
  );

  const enableRegexBeautify = data.config.enableRegexBeautify !== false;
  const unknownTagMode = data.config.unknownTagMode ?? 'fold';
  const visibleFloorLimit = Math.max(2, Math.min(200, data.config.visibleFloorLimit ?? 10));
  const currentTurns = data.storyTurns ?? [];
  const allStoryTurns = earlierPage ? [...earlierPage.turns, ...currentTurns] : currentTurns;
  const floorScopeKey = `${data.config.activeCardId ?? ''}:${data.activeChatSlot ?? 'default'}`;
  const floorStatMap = (() => {
    let bucket = floorStatCacheRef.current.get(floorScopeKey);
    if (!bucket) {
      bucket = new Map<string, Record<string, unknown>>();
      floorStatCacheRef.current.set(floorScopeKey, bucket);
    }
    // Prune stale turnIds from rolled-back or re-rolled branches so old timeline state never resurrects.
    const validKeys = new Set<string>(['__opening__']);
    for (const t of allStoryTurns) validKeys.add(t.turnId);
    for (const key of Array.from(bucket.keys())) {
      if (!validKeys.has(key)) bucket.delete(key);
    }
    const latestFloorKey = allStoryTurns.length > 0 ? allStoryTurns[allStoryTurns.length - 1].turnId : '__opening__';
    if (data.statData && Object.keys(data.statData).length > 0) {
      bucket.set(latestFloorKey, data.statData);
    }
    return bucket;
  })();
  const turnsWithCachedStat = allStoryTurns.map((t) => {
    const cached = floorStatMap.get(t.turnId);
    return cached ? { ...t, statData: cached } : t;
  });
  const remainingOnServer = earlierPage?.earlierFloorCount ?? data.earlierFloorCount ?? 0;
  const recent = splitTurnsByRecentFloors(allStoryTurns, visibleFloorLimit);
  const budget = visibleFloorLimit + extraFloors;
  const visible = extraFloors ? splitTurnsByRecentFloors(allStoryTurns, budget) : recent;
  const hiddenFloors = Math.max(0, remainingOnServer + visible.totalFloors + (opening ? 1 : 0) - budget);
  async function loadEarlierFloors() {
    if (historyRequest.current) return;
    const needed = budget + visibleFloorLimit - visible.totalFloors;
    if (needed <= 0 || remainingOnServer === 0) {
      setExtraFloors(n => n + visibleFloorLimit);
      return;
    }
    const request = Symbol();
    historyRequest.current = request;
    setLoadingEarlier(true);
    try {
      const result = appRef.current
        ? await callAppTool(appRef.current, 'story_app_get_earlier_turns', {
            cardId: cardKey,
            chatSlot: slotKey,
            beforeTurnId: allStoryTurns[0].turnId,
            floorCount: Math.min(needed, 200),
          })
        : undefined;
      if (historyRequest.current !== request) return;
      const page = result?.structuredContent as unknown as HistoryPage | undefined;
      if (!page?.turns?.length) throw new Error('未能读取更早的楼层，请刷新后重试');
      setEarlierPage({ turns: [...page.turns, ...(earlierPage?.turns ?? [])], earlierFloorCount: page.earlierFloorCount });
      setExtraFloors(n => n + visibleFloorLimit);
    } catch (error) {
      if (historyRequest.current === request) setStatusMsg(String(error));
    } finally {
      if (historyRequest.current === request) {
        historyRequest.current = null;
        setLoadingEarlier(false);
      }
    }
  }
  const uiScale = Math.max(80, Math.min(130, draftUiScale ?? data.config.uiScale ?? 100));
  const proseFontSize = Math.max(12, Math.min(22, draftFontSize ?? data.config.proseFontSize ?? 14));
  const proseLineHeight = Math.max(1.4, Math.min(2.2, draftLineHeight ?? data.config.proseLineHeight ?? 1.7));
  const maxReadingWidth = data.config.maxReadingWidth ?? 0;

  const shellStyle = {
    zoom: uiScale / 100,
    height: `${(10000 / uiScale).toFixed(2)}vh`,
    '--prose-font-size': `${proseFontSize}px`,
    '--prose-line-height': String(proseLineHeight),
    '--reading-max-width': maxReadingWidth > 0 ? `${maxReadingWidth}px` : '100%',
  } as React.CSSProperties;

  const hasEnabledHelperScripts = Boolean(
    globalFrontend?.helperScripts?.some((s) => s.enabled) ||
      scopedFrontend?.helperScripts?.some((s) => s.enabled),
  );
  const showExtMenuButton = allowHostDomHelperMount && (extMenuHasChildren || hasEnabledHelperScripts);

  const activeScopedVars: SandboxScopedVariables =
    scopedContextKeyRef.current === activeScopedContextKey
      ? scopedVarsRef.current
      : (data.scopedVariables ?? scopedVarsRef.current);

  return (
    <div className="app-shell" style={shellStyle}>
      {helperNotice && (
        <dialog ref={noticeDialog} aria-label="卡片提示" className="card-box helper-notice" onClose={() => setHelperNotice('')}>
          <p>{helperNotice}</p>
          <button className="btn" onClick={() => noticeDialog.current?.close()}>关闭</button>
        </dialog>
      )}
      {allowHostDomHelperMount && <div id="extensions_settings" style={{ display: 'none' }} />}
      {allowHostDomHelperMount && <div id="extensions_settings2" style={{ display: 'none' }} />}
      <MvuZodRuntimeHost
        ref={globalRuntimeRef}
        scopeMode="global"
        allowHostDomMount={allowHostDomHelperMount}
        onNotice={setHelperNotice}
        onToast={handleHostToast}
        onToastClear={handleHostToastClear}
        onSendSlashOrMessage={(txt) => void sendTextToChat(txt)}
        onSelectGreeting={handleRuntimeSelectGreeting}
        runtimeRevision={runtimeRevision}
        onReadyChange={setGlobalRuntimeReady}
        frontend={globalFrontend}
        onScriptButtonsSync={handleButtonsSync}
        onApiProxy={handleApiProxy}
        onExportFile={handleExportFile}
        statData={data.statData ?? {}}
        scopedVariables={activeScopedVars}
        userName={data.config.userName || 'User'}
        chatSlot={data.activeChatSlot}
        activeGreetingIndex={greetingIndex}
        storyTurns={turnsWithCachedStat}
        regexScripts={data.activeDisplayRegexScripts ?? []}
        onUpdateStatData={handleSilentStatUpdate}
        onGetWorldbook={handleGetWorldbook}
        onReplaceWorldbook={handleReplaceWorldbook}
        onGetPreset={handleGetPreset}
        onReplacePreset={handleReplacePreset}
        onLoadPreset={handleLoadPreset}
        onDeletePreset={handleDeletePreset}
        onRenamePreset={handleRenamePreset}
        onGetRegexes={handleGetRegexes}
        onReplaceRegexes={handleReplaceRegexes}
        onMutateMessages={readOnly ? undefined : handleMutateMessages}
        onScriptError={handleScriptError}
      />
      <MvuZodRuntimeHost
        ref={runtimeRef}
        scopeMode="scoped"
        allowHostDomMount={allowHostDomHelperMount}
        onNotice={setHelperNotice}
        onToast={handleHostToast}
        onToastClear={handleHostToastClear}
        onSendSlashOrMessage={(txt) => void sendTextToChat(txt)}
        onSelectGreeting={handleRuntimeSelectGreeting}
        runtimeRevision={runtimeRevision}
        onReadyChange={setRuntimeReady}
        frontend={needsScriptHistory && historicalIds !== '[]' && hydratedSnapshots !== savedSnapshots ? null : scopedFrontend}
        onScriptButtonsSync={handleButtonsSync}
        onApiProxy={handleApiProxy}
        onExportFile={handleExportFile}
        statData={data.statData ?? {}}
        scopedVariables={activeScopedVars}
        userName={data.config.userName || 'User'}
        chatSlot={data.activeChatSlot}
        activeGreetingIndex={greetingIndex}
        storyTurns={turnsWithCachedStat}
        regexScripts={data.activeDisplayRegexScripts ?? []}
        onUpdateStatData={handleSilentStatUpdate}
        onSettlementPreview={readOnly ? showSettlementPreview : undefined}
        onGetWorldbook={handleGetWorldbook}
        onReplaceWorldbook={handleReplaceWorldbook}
        onGetPreset={handleGetPreset}
        onReplacePreset={handleReplacePreset}
        onLoadPreset={handleLoadPreset}
        onDeletePreset={handleDeletePreset}
        onRenamePreset={handleRenamePreset}
        onGetRegexes={handleGetRegexes}
        onReplaceRegexes={handleReplaceRegexes}
        onMutateMessages={readOnly ? undefined : handleMutateMessages}
        onSchemaCountChange={setMvuSchemaCount}
        onScriptError={handleScriptError}
      />
      <div className="header">
        <div className="header-title">
          {activeCard?.avatarDataUrl ? (
            <img
              src={activeCard.avatarDataUrl}
              alt={activeCard.name}
              style={{ width: 22, height: 22, borderRadius: 2, objectFit: 'cover' }}
            />
          ) : (
            <span>🕯️</span>
          )}
          <span>{activeCard ? activeCard.name : 'TavernInAGY'}</span>
          <span className="badge">{data.config.enabled ? 'RP 运行中' : '已暂停'}</span>
        </div>
        <div className="row" style={{ gap: 4 }}>
          {allowHostDomHelperMount && (
            <div ref={extMenuWrapRef} style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
              <button
                id="extensionsMenuButton"
                type="button"
                className="btn btn-xs"
                title="扩展菜单（SillyTavern #extensionsMenu 常驻挂载点）"
                style={{ display: showExtMenuButton ? undefined : 'none' }}
                onClick={() => {
                  const el = extMenuRef.current;
                  const currentlyVisible = el ? window.getComputedStyle(el).display !== 'none' : showExtMenu;
                  const next = !currentlyVisible;
                  if (el) el.style.display = next ? 'flex' : 'none';
                  setShowExtMenu(next);
                }}
              >
                🪄 扩展
              </button>
              <div
                id="extensionsMenu"
                ref={extMenuRef}
                style={{
                  display: showExtMenu ? 'flex' : 'none',
                  flexDirection: 'column',
                  gap: 4,
                  position: 'absolute',
                  top: '100%',
                  right: 0,
                  marginTop: 6,
                  minWidth: 200,
                  maxHeight: 320,
                  overflowY: 'auto',
                  padding: 6,
                  zIndex: 9500,
                  background: 'var(--ink-surface, #211e1a)',
                  color: 'var(--ink-text, #ccc3b4)',
                  border: '1px solid var(--ink-border, #332f28)',
                  borderRadius: 6,
                  boxShadow: '0 8px 24px rgba(0,0,0,0.45)',
                }}
              />
            </div>
          )}
          {readOnly && newestTurnId && frontend?.helperScripts.some(script => script.enabled) && (
            <button className="btn btn-xs" disabled={!runtimeReady || Boolean(data.statBeforePreview)}
              title="让当前助手用本楼数据结算一次，仅在此阅读器预览"
              onClick={() => runtimeRef.current?.previewSettlement(newestTurnId)}>
              {data.statBeforePreview ? '已预览本楼结算' : '预览本楼结算'}
            </button>
          )}
          <button
            className="btn btn-xs"
            onClick={() => callTool('story_app_bootstrap', {})}
            title="手动同步最新楼层与状态"
          >
            刷新
          </button>
          <button
            className={`btn btn-xs ${data.config.enabled ? '' : 'btn-primary'}`}
            onClick={() =>
              callTool('story_app_update_config', { enabled: !data.config.enabled })
            }
          >
            {data.config.enabled ? '暂停' : '启用'}
          </button>
        </div>
      </div>

      {newOrigins.length > 0 && (
        <aside className="resource-notice" role="status">
          <div>
            <strong>检测到新的第三方资源域名</strong>
            <div className="resource-domains">{newOrigins.join('、')}</div>
            图片或媒体加载失败时，请关闭并重新打开 TavernInAGY 侧栏以更新浏览器 CSP。右上角「刷新」仅同步数据。
          </div>
          <button className="btn btn-xs" onClick={() => setNewOrigins([])} aria-label="关闭资源域名提示">关闭</button>
        </aside>
      )}
      <div className="tabs">
        <button className={`tab-btn ${tab === 'chat' ? 'active' : ''}`} onClick={() => setTab('chat')}>
          正文 ({data.storyTurns?.length ?? 0})
        </button>
        <button className={`tab-btn ${tab === 'cards' ? 'active' : ''}`} onClick={() => setTab('cards')}>
          角色 ({data.cards.length})
        </button>
        <button className={`tab-btn ${tab === 'presets' ? 'active' : ''}`} onClick={() => setTab('presets')}>
          预设 ({data.presets.length})
        </button>
        <button className={`tab-btn ${tab === 'lorebooks' ? 'active' : ''}`} onClick={() => setTab('lorebooks')}>
          世界书 ({data.lorebooks.length + (activeCard?.hasEmbeddedLorebook ? 1 : 0)})
        </button>
        <button className={`tab-btn ${tab === 'memory' ? 'active' : ''}`} onClick={() => setTab('memory')}>
          记忆{data.config.memoryPlugin?.enabled ? ' ●' : ''}
        </button>
        <button className={`tab-btn ${tab === 'state' ? 'active' : ''}`} onClick={() => setTab('state')}>
          状态与设置
        </button>
      </div>

      {tab === 'chat' && (
        <>
          {hasMvuInfo && (
            <div className="mvu-strip">
              {data.sessionState.timeOfDay && (
                <span>时辰：<strong>{data.sessionState.timeOfDay}</strong></span>
              )}
              {data.sessionState.location && (
                <span>地点：<strong>{data.sessionState.location}</strong></span>
              )}
              {data.sessionState.mood && (
                <span>情绪：<strong>{data.sessionState.mood}</strong></span>
              )}
              {data.sessionState.outfit && (
                <span>衣着：<strong>{data.sessionState.outfit}</strong></span>
              )}
              {data.sessionState.affection !== 0 && (
                <span>好感：<strong>{data.sessionState.affection}</strong></span>
              )}
            </div>
          )}

          <div className="chat-stream">
            {!activeCard && (
              <div className="story-paper">
                <div className="story-prose">
                  <p>欢迎来到暖墨书房。请先前往顶部「角色」与「预设」页导入角色卡与社区预设，即可在此直接落笔开演。</p>
                </div>
                <div className="row" style={{ justifyContent: 'flex-start' }}>
                  <button className="btn btn-primary" onClick={() => setTab('cards')}>
                    去导入角色卡
                  </button>
                  <button className="btn" onClick={() => setTab('presets')}>
                    去导入社区预设
                  </button>
                </div>
              </div>
            )}

            {hiddenFloors > 0 && (
              <button
                className="load-more-floors-btn"
                disabled={loadingEarlier}
                onClick={loadEarlierFloors}
              >
                ↑ 点击加载更早的 {Math.min(visibleFloorLimit, hiddenFloors)} 楼（还有 {hiddenFloors} 楼未显示）
              </button>
            )}

            {hiddenFloors === 0 && activeCard && opening && (() => {
              const allGreetings = activeCard.allGreetings && activeCard.allGreetings.length > 0
                ? activeCard.allGreetings
                : [activeCard.firstMessage];
              const gIdx = Math.max(0, Math.min(allGreetings.length - 1, activeCard.activeGreetingIndex ?? 0));
              const currentOpening = allGreetings[gIdx] || activeCard.firstMessage;
              const selectGreeting = async (targetIdx: number) => {
                const wrapped = ((targetIdx % allGreetings.length) + allGreetings.length) % allGreetings.length;
                setJumpingGreeting(false);
                setEditingOpening(false);
                const ok = await callTool('story_app_select_greeting', { index: wrapped });
                if (ok) {
                  emitHostEvent(ST_EVENT_TYPES.MESSAGE_SWIPED, [0]);
                  emitHostEvent(ST_EVENT_TYPES.MESSAGE_UPDATED, [0]);
                  emitHostEvent(ST_EVENT_TYPES.CHARACTER_FIRST_MESSAGE_SELECTED, [{
                    input: currentOpening,
                    output: allGreetings[wrapped] || '',
                    character: activeCard,
                  }]);
                }
                setStatusMsg(`已切换至第 ${wrapped + 1}/${allGreetings.length} 个开场白`);
              };
              return (
                <div className="story-paper">
                  <div className="row">
                    <span className="muted">#0 · 开场白 · {activeCard.name}</span>
                    <div className="floor-actions floor-actions-visible">
                      <span className="badge">
                        {allGreetings.length > 1 ? `Opening ${gIdx + 1}/${allGreetings.length}` : 'Opening'}
                      </span>
                      {!editingOpening ? (
                        <button
                          className="pencil-btn"
                          title="编辑本层开场白正文"
                          onClick={() => {
                            setEditingOpening(true);
                            setEditingOpeningDraft(currentOpening);
                          }}
                        >
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                            <path d="m15 5 4 4" />
                          </svg>
                        </button>
                      ) : (
                        <>
                          <button
                            className="btn btn-xs btn-primary"
                            onClick={async () => {
                              const ok = await callTool('story_app_edit_greeting', {
                                index: gIdx,
                                content: editingOpeningDraft,
                              });
                              if (ok) {
                                setEditingOpening(false);
                                setStatusMsg('已保存开场白修改');
                                emitHostEvent(ST_EVENT_TYPES.MESSAGE_EDITED, [0]);
                                emitHostEvent(ST_EVENT_TYPES.MESSAGE_UPDATED, [0]);
                              }
                            }}
                          >
                            保存
                          </button>
                          <button
                            className="btn btn-xs"
                            onClick={() => setEditingOpening(false)}
                          >
                            取消
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  {editingOpening ? (
                    <textarea
                      className="textarea"
                      style={{ minHeight: 140 }}
                      value={editingOpeningDraft}
                      onChange={(e) => setEditingOpeningDraft(e.target.value)}
                    />
                  ) : allStoryTurns.length > 0 && !showSavedOpening ? (
                    <button className="btn btn-xs" onClick={() => setShowSavedOpening(true)}>展开开场白</button>
                  ) : (
                    <FloorRenderer
                      cardContext={floorCardContext}
                      onApiProxy={handleApiProxy}
                      onExportFile={handleExportFile}
                      key={`opening-${activeCard.id}-${gIdx}`}
                      narrative={currentOpening
                        .replace(/\{\{char\}\}|<char>/gi, activeCard.name)
                        .replace(/\{\{user\}\}|<user>/gi, data.config.userName || 'User')}
                      messageId={0}
                      depth={allStoryTurns.length}
                      regexScripts={data.activeDisplayRegexScripts ?? []}
                      enableRegex={enableRegexBeautify}
                      proseBeautifierScripts={activeProseBeautifierScripts}
                      unknownTagMode={unknownTagMode}
                      charName={activeCard.name}
                      userName={data.config.userName || 'User'}
                      statData={data.statData ?? {}}
                      scopedVariables={activeScopedVars}
                      storyTurns={turnsWithCachedStat}
                      greetings={allGreetings}
                      activeGreetingIndex={gIdx}
                      worldbookNames={frontend?.worldbookNames}
                      charWorldbookName={activeCard.charWorldbookName || frontend?.charWorldbookName}
                      onSendMessage={sendTextToChat}
                      onSetInput={(txt) => {
                        composerTextRef.current = txt;
                        setComposerText(txt);
                        setStatusMsg('已将选项填入下方输入框');
                      }}
                      onUpdateStatData={handleSilentStatUpdate}
                      onGetWorldbook={handleGetWorldbook}
                      onReplaceWorldbook={handleReplaceWorldbook}
                      onMutateMessages={handleMutateMessages}
                      onSelectGreeting={selectGreeting}
                    />
                  )}
                  {allGreetings.length > 1 && (
                    <div className="greeting-swipe-bar">
                      <button
                        className="btn btn-xs"
                        title="上一个开场白"
                        onClick={() => selectGreeting(gIdx - 1)}
                      >
                        ‹
                      </button>
                      {jumpingGreeting ? (
                        <form
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                          onSubmit={(e) => {
                            e.preventDefault();
                            const n = parseInt(jumpGreetingInput, 10);
                            if (Number.isFinite(n) && n >= 1 && n <= allGreetings.length) {
                              selectGreeting(n - 1);
                            } else {
                              setJumpingGreeting(false);
                            }
                          }}
                        >
                          <input
                            type="number"
                            className="input"
                            style={{ width: 54, height: 22, padding: '1px 5px', fontSize: 11, textAlign: 'center' }}
                            min={1}
                            max={allGreetings.length}
                            autoFocus
                            value={jumpGreetingInput}
                            onChange={(e) => setJumpGreetingInput(e.target.value)}
                            onBlur={() => setJumpingGreeting(false)}
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') setJumpingGreeting(false);
                            }}
                          />
                          <span className="muted">/ {allGreetings.length}</span>
                        </form>
                      ) : (
                        <button
                          className="greeting-counter-btn"
                          title="点击输入序号直接跳转到指定开场白"
                          onClick={() => {
                            setJumpGreetingInput(String(gIdx + 1));
                            setJumpingGreeting(true);
                          }}
                        >
                          {gIdx + 1}/{allGreetings.length}
                        </button>
                      )}
                      <button
                        className="btn btn-xs"
                        title="下一个开场白"
                        onClick={() => selectGreeting(gIdx + 1)}
                      >
                        ›
                      </button>
                    </div>
                  )}
                </div>
              );
            })()}

            {visible.fullEntries.map(({ turn: t, includeUserFull }, idx, arr) => {
              const isEditing = editingTurnId === t.turnId;
              const depth = arr.length - 1 - idx;
              return (
                <React.Fragment key={t.turnId}>
                  {includeUserFull && (
                    <div className="user-bubble">
                      <span className="muted">{data.config.userName || 'User'}：</span>
                      {t.userMessage}
                    </div>
                  )}
                  <div className="story-paper">
                    <div className="row">
                      <span className="muted">
                        #{t.index} · {activeCard?.name ?? '角色'}
                        {t.statsSnapshot?.location ? ` · ${t.statsSnapshot.location}` : ''}
                      </span>
                      <div className="floor-actions floor-actions-visible">
                        {!isEditing ? (
                          <button
                            className="pencil-btn"
                            title="编辑本层正文"
                            onClick={() => {
                              setEditingTurnId(t.turnId);
                              setEditingDraft(t.displayNarrative ?? t.narrative);
                            }}
                          >
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                              <path d="m15 5 4 4" />
                            </svg>
                          </button>
                        ) : (
                          <>
                            <button
                              className="btn btn-xs btn-primary"
                              onClick={async () => {
                                const ok = await callTool('story_app_edit_turn', {
                                  turnId: t.turnId,
                                  narrative: editingDraft,
                                });
                                if (ok) {
                                  setEditingTurnId(null);
                                  setStatusMsg(`已保存第 #${t.index} 楼修改`);
                                  const msgIdx = storedChat.findIndex(
                                    (row) => !row.is_user && (row as { tavernTurnIndex?: number }).tavernTurnIndex === t.index,
                                  );
                                  const messageId = msgIdx >= 0 ? msgIdx : Math.max(0, storedChat.length - 1);
                                  emitHostEvent(ST_EVENT_TYPES.MESSAGE_EDITED, [messageId]);
                                  emitHostEvent(ST_EVENT_TYPES.MESSAGE_UPDATED, [messageId]);
                                }
                              }}
                            >
                              保存
                            </button>
                            <button
                              className="btn btn-xs"
                              onClick={() => setEditingTurnId(null)}
                            >
                              取消
                            </button>
                          </>
                        )}
                        <button
                          className="btn btn-xs"
                          onClick={async () => {
                            const ok = await callTool('story_app_rollback_turn', {
                              turnId: t.turnId,
                              inclusive: true,
                            });
                            if (ok) setStatusMsg(`已保留至第 #${t.index} 楼（可点分支续写）`);
                          }}
                        >
                          保留至此
                        </button>
                        <button
                          className="btn btn-xs btn-danger"
                          disabled={!canMessage || rollingBack || Boolean(pendingSend)}
                          title={canMessage ? '撤回本楼及后续楼层，把本楼原指令填回输入框' : '在已绑定对话的可写酒馆中重发'}
                          onClick={() => prepareReplay(t)}
                        >
                          重Roll
                        </button>
                      </div>
                    </div>
                    {isEditing ? (
                      <textarea
                        className="textarea"
                        style={{ minHeight: 110 }}
                        value={editingDraft}
                        onChange={(e) => setEditingDraft(e.target.value)}
                      />
                    ) : (
                      <StoryFloor
                        cardContext={floorCardContext}
                        turnId={t.turnId}
                        loadSnapshot={loadFloorSnapshot}
                        onApiProxy={handleApiProxy}
                        onExportFile={handleExportFile}
                        narrative={t.narrative}
                        displayNarrative={t.displayNarrative}
                        messageId={t.index}
                        depth={depth}
                        regexScripts={data.activeDisplayRegexScripts ?? []}
                        enableRegex={enableRegexBeautify}
                        proseBeautifierScripts={activeProseBeautifierScripts}
                        allowSandboxIframe={depth < Math.min(10, recent.fullEntries.length)}
                        unknownTagMode={unknownTagMode}
                        memorySummary={t.memorySummary}
                        memorySummaryDisplayMode={data.config.memoryPlugin?.summaryDisplayMode ?? 'fold'}
                        charName={activeCard?.name ?? '角色'}
                        userName={data.config.userName || 'User'}
                        statData={floorStatMap.get(t.turnId) ?? data.statData ?? {}}
                        scopedVariables={activeScopedVars}
                        storyTurns={turnsWithCachedStat}
                        worldbookNames={frontend?.worldbookNames}
                        charWorldbookName={activeCard?.charWorldbookName || frontend?.charWorldbookName}
                        onSendMessage={sendTextToChat}
                        onSetInput={(txt) => {
                          composerTextRef.current = txt;
                          setComposerText(txt);
                          setStatusMsg('已将选项填入下方输入框');
                        }}
                        onUpdateStatData={handleSilentStatUpdate}
                        onGetWorldbook={handleGetWorldbook}
                        onReplaceWorldbook={handleReplaceWorldbook}
                        onMutateMessages={handleMutateMessages}
                      />
                    )}
                  </div>
                </React.Fragment>
              );
            })}

            {pendingSend && (
              <>
                <div className="user-bubble">
                  <span className="muted">{data.config.userName || 'User'}：</span>
                  {pendingSend}
                </div>
                <div className="story-paper">
                  <div className="muted">🕯️ {activeCard?.name ?? '角色'} 正在落笔构思中……（若主界面已回复完，可点右上角「刷新」）</div>
                </div>
              </>
            )}

            <div ref={chatEndRef} />
          </div>

          <div className="composer-dock">
            <div className="script-shortcuts">
              {[...(globalFrontend?.helperScripts ?? []), ...(scopedFrontend?.helperScripts ?? [])].flatMap(script => {
                if (!script.enabled || !script.id) return [];
                const id = script.id;
                const isGlobal = script.source === 'global';
                const overridden = buttonOverrides.get(`${isGlobal ? 'global' : 'scoped'}:${id}`);
                if (!overridden && script.button?.enabled === false) return [];
                const ready = isGlobal ? globalRuntimeReady : runtimeReady;
                return (overridden ?? script.button?.buttons ?? []).filter(button => button.visible).map((button, index) => (
                  <button key={JSON.stringify([isGlobal ? 'global' : 'scoped', id, button.name, index])} className="btn btn-xs" title={script.name} disabled={!ready}
                    onClick={() => (isGlobal ? globalRuntimeRef : runtimeRef).current?.clickButton(id, button.name)}>
                    {button.name}
                  </button>
                ));
              })}
            </div>
            {generationReceipt?.scope === proxyScope && (
              <details className="muted">
                <summary>最近一次副模型返回 · {generationReceipt.status ? `HTTP ${generationReceipt.status}` : '转发工具未返回'} · {generationReceipt.time}</summary>
                <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{generationReceipt.excerpt || '没有可显示的模型回复正文。'}</div>
              </details>
            )}
            <div className="composer-row">
              <textarea
                id="send_textarea"
                ref={composerRef}
                className="composer-input"
                placeholder={
                  canMessage
                    ? data.config.directorMode
                      ? data.config.directorSubagentType === 'self'
                        ? '导演模式（内置 self）：每轮自动派发干净子体落笔…（Enter 发送）'
                        : '导演模式（story-writer）：每轮自动派发纯净子体落笔…（Enter 发送）'
                      : data.config.statelessPerTurn
                        ? '无状态单轮模式：每句自动新开干净上下文全量重拼…（Enter 发送）'
                        : '在此直接输入你的行动或对话…（Enter 发送，Shift+Enter 换行）'
                    : readOnly ? '只读预览中，重开面板并点「载入酒馆」即可编辑'
                    : '请从已有对话打开酒馆侧栏以发送消息'
                }
                value={composerText}
                disabled={!canMessage}
                onChange={(e) => {
                  composerTextRef.current = e.target.value;
                  setComposerText(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    sendTextToChat(composerTextRef.current);
                  }
                }}
              />
              <button
                id="send_but"
                className="btn btn-primary composer-send"
                disabled={!canMessage}
                style={{ opacity: composerText.trim() ? 1 : 0.65 }}
                onClick={() => sendTextToChat(composerRef.current?.value ?? composerTextRef.current)}
              >
                发送
              </button>
            </div>

            <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, alignItems: 'center' }}>
                {activeCard && (data.chatSlots?.length ?? 0) > 0 && (
                  <select
                    className="input"
                    style={{ padding: '2px 6px', fontSize: 11, height: 24, width: 'auto', minWidth: 96 }}
                    value={data.activeChatSlot || 'default'}
                    onChange={(e) =>
                      callTool('story_app_switch_chat_slot', { slotId: e.target.value }).then(() =>
                        setStatusMsg('已切换至选定存档'),
                      )
                    }
                    title="切换该角色卡的历史聊天存档（旧记录全部保留）"
                  >
                    {(data.chatSlots ?? []).map((slot) => (
                      <option key={slot.slotId} value={slot.slotId}>
                        {slot.label}
                      </option>
                    ))}
                  </select>
                )}
                {activeCard && (
                  <button
                    className="btn btn-xs"
                    style={{ whiteSpace: 'nowrap' }}
                    onClick={async () => {
                      await callTool('story_app_new_chat_slot', {});
                      setStatusMsg('已开启新存档（旧记录完好保留，随时可在下拉栏切回）');
                    }}
                    title="保留旧聊天记录，新建一个干净存档并重置初始状态"
                  >
                    + 新存档
                  </button>
                )}
                {activeCard && (
                  <label
                    className="btn btn-xs"
                    style={{ whiteSpace: 'nowrap', cursor: 'pointer' }}
                    title="导入 SillyTavern 导出的 .jsonl 聊天记录（当前存档非空时自动创建新存档，绝不覆盖旧记录）"
                  >
                    导入ST记录
                    <input
                      type="file"
                      accept=".jsonl,application/x-ndjson,text/plain"
                      style={{ display: 'none' }}
                      onChange={handleImportChatHistory}
                    />
                  </label>
                )}
                <button
                  className="btn btn-xs"
                  style={{ whiteSpace: 'nowrap' }}
                  disabled={!canMessage || rollingBack || Boolean(pendingSend) || (data.storyTurns?.length ?? 0) === 0}
                  onClick={() => prepareReplay(data.storyTurns.at(-1))}
                  title={canMessage ? '撤回最新一楼并将原指令填回输入框，按 Enter 重发' : '在已绑定对话的可写酒馆中重发'}
                >
                  {rollingBack ? '撤回中...' : '↻ 重Roll本楼'}
                </button>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, alignItems: 'center' }}>
                <button
                  className="btn btn-xs"
                  style={{ whiteSpace: 'nowrap' }}
                  onClick={() =>
                    callTool('story_app_update_config', {
                      enableRegexBeautify: !enableRegexBeautify,
                    })
                  }
                  title="切换全局、预设和角色卡的正则美化（已持久化）"
                >
                  {enableRegexBeautify ? '正则：开' : '正则：关'}
                </button>
              </div>
            </div>

            <div className="muted" style={{ fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {statusMsg}
            </div>
          </div>
        </>
      )}

      {tab !== 'chat' && (
        <div className="main-scroll">
          {tab === 'cards' && (
            <div className="card-box">
              <div className="row">
                <strong>角色卡库（PNG V2/V3 & JSON）</strong>
                <label className="btn btn-primary">
                  + 导入
                  <input type="file" accept=".png,.json" hidden onChange={handleCardUpload} />
                </label>
              </div>
              <div className="muted">
                💡 新建对话时在输入框下方的 Agent 选择器中切换至{' '}
                <strong>story-director</strong>
                ，在此一键切卡即刻生效。
              </div>
              {data.cards.length === 0 && (
                <div className="muted">暂未导入角色卡，点击右上角导入标准 PNG/JSON 角色卡。</div>
              )}
              {data.cards.map((card) => {
                const isActive = data.config.activeCardId === card.id;
                return (
                  <div key={card.id} className="card-box" style={{ background: 'var(--ink-header)' }}>
                    <div className="row">
                      <div className="row" style={{ justifyContent: 'flex-start' }}>
                        {card.avatarDataUrl && <img className="avatar" src={card.avatarDataUrl} alt={card.name} />}
                        <div>
                          <strong>{card.name}</strong>
                          <div className="muted">
                            {card.hasEmbeddedLorebook ? `内嵌世界书 ${card.embeddedLorebookCount} 条` : '无内嵌世界书'}
                          </div>
                        </div>
                      </div>
                      <div className="row">
                        <button
                          className={`btn ${isActive ? 'btn-primary' : ''}`}
                          disabled={regexBusy}
                          onClick={() =>
                            callTool('story_app_update_config', {
                              activeCardId: isActive ? null : card.id,
                            })
                          }
                        >
                          {isActive ? '已激活' : '启用'}
                        </button>
                        <button
                          className="btn btn-danger"
                          disabled={regexBusy}
                          onClick={() => callTool('story_app_delete_asset', { kind: 'card', id: card.id })}
                        >
                          删
                        </button>
                      </div>
                    </div>
                    {card.scenario && <div className="muted">场景：{card.scenario.slice(0, 100)}</div>}
                  </div>
                );
              })}

              {activeCard && renderRegexManager(
                `角色卡正则脚本（${activeCard.name}）`,
                { scope: 'card', targetId: activeCard.id },
                activeCard.regexRevision,
                activeCard.regexScripts,
              )}

              {activeCard && activeCard.helperScripts && activeCard.helperScripts.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div
                    className="section-header"
                    onClick={() => setShowCardHelperList((v) => !v)}
                  >
                    <span>
                      {showCardHelperList ? '▾' : '▸'} 角色卡助手脚本（{activeCard.name}）
                    </span>
                    <span className="muted">
                      {activeCard.helperScripts.filter((s) => s.enabled).length}/{activeCard.helperScripts.length}
                    </span>
                  </div>
                  {showCardHelperList && (
                    <div className="st-prompt-list">
                      {activeCard.helperScripts.map((s) => (
                        <div
                          key={s.index}
                          className={`st-prompt-row ${s.enabled ? '' : 'disabled'}`}
                        >
                          <div className="st-prompt-left">
                            <span className="st-star">⚙</span>
                            <span className="st-prompt-name" title={s.name}>
                              {s.name}
                            </span>
                            <span className="badge">{Math.max(1, Math.round(s.charLength / 1024))} KB</span>
                          </div>
                          <div className="st-prompt-right">
                            <label className="st-switch">
                              <input
                                type="checkbox"
                                checked={s.enabled}
                                onChange={(e) =>
                                  callTool('story_app_toggle_card_helper', {
                                    cardId: activeCard.id,
                                    index: s.index,
                                    enabled: e.target.checked,
                                  })
                                }
                              />
                              <span className="st-slider" />
                            </label>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {tab === 'presets' && (
            <div className="card-box">
              <div className="row">
                <strong>社区预设（Prompt Manager）</strong>
                <label className="btn btn-primary">
                  + 导入 JSON
                  <input type="file" accept=".json" hidden disabled={regexBusy} onChange={handlePresetUpload} />
                </label>
              </div>
              {data.presets.length > 0 && (
                <div className="row">
                  <select
                    className="input"
                    value={data.config.activePresetId ?? ''}
                    disabled={regexBusy}
                    onChange={async (e) => {
                      const nextId = e.target.value || null;
                      const ok = await callTool('story_app_update_config', {
                        activePresetId: nextId,
                      });
                      if (ok) void syncLivePresetAndRegexToIframes();
                    }}
                  >
                    <option value="">（不使用预设，仅角色卡默认拼装）</option>
                    {data.presets.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}（{p.prompts.length} 条 / 正则 {p.regexCount}）
                      </option>
                    ))}
                  </select>
                  {activePreset && (
                    <button
                      className="btn btn-danger"
                      disabled={regexBusy}
                      onClick={() => callTool('story_app_delete_asset', { kind: 'preset', id: activePreset.id })}
                    >
                      删
                    </button>
                  )}
                </div>
              )}

              {pendingRegexImport?.scope === 'preset' && !pendingRegexImport.targetId && !activePreset && (
                <div className="regex-import-choice">
                  <div>已识别 <strong>{pendingRegexImport.fileName}</strong> 中的 {pendingRegexImport.count} 条正则。请先导入或激活一个预设，再选择导入方式。</div>
                  <div className="regex-manager-actions">
                    <button type="button" className="btn btn-xs" onClick={() => setPendingRegexImport(null)}>取消</button>
                  </div>
                </div>
              )}

              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div
                  className="section-header"
                  onClick={() => setShowGlobalHelperList((v) => !v)}
                >
                  <span>
                    {showGlobalHelperList ? '▾' : '▸'} 全局酒馆助手脚本（TavernHelper）
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }} onClick={(e) => e.stopPropagation()}>
                    <span className="muted">
                      {(data.globalHelperScripts ?? []).filter((s) => s.enabled).length}/{(data.globalHelperScripts ?? []).length}
                    </span>
                    <label className="btn btn-xs">
                      + 导入助手脚本 JSON
                      <input type="file" accept=".json" hidden onChange={handleGlobalHelperUpload} />
                    </label>
                  </div>
                </div>
                {showGlobalHelperList && (data.globalHelperScripts ?? []).length > 0 && (
                  <div className="st-prompt-list">
                    {(data.globalHelperScripts ?? []).map((s) => {
                      const rowKey = s.id || String(s.index);
                      const isConfirmingDelete = confirmDeleteGlobalKey === rowKey;
                      return (
                        <div
                          key={rowKey}
                          className={`st-prompt-row ${s.enabled ? '' : 'disabled'}`}
                        >
                          <div className="st-prompt-left">
                            <span className="st-star">⚙</span>
                            <span className="st-prompt-name" title={s.name}>
                              {s.name}
                            </span>
                            <span className="badge">{Math.max(1, Math.round(s.charLength / 1024))} KB</span>
                          </div>
                          <div className="st-prompt-right" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <label className="st-switch">
                              <input
                                type="checkbox"
                                checked={s.enabled}
                                onChange={(e) =>
                                  callTool('story_app_toggle_global_helper', {
                                    index: s.index,
                                    ...(s.id ? { id: s.id } : {}),
                                    enabled: e.target.checked,
                                  })
                                }
                              />
                              <span className="st-slider" />
                            </label>
                            {isConfirmingDelete ? (
                              <>
                                <button
                                  type="button"
                                  className="btn btn-xs btn-danger"
                                  onClick={() => {
                                    setConfirmDeleteGlobalKey(null);
                                    void callTool('story_app_delete_global_helper', {
                                      index: s.index,
                                      ...(s.id ? { id: s.id } : {}),
                                    });
                                  }}
                                >
                                  确认删除
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-xs"
                                  onClick={() => setConfirmDeleteGlobalKey(null)}
                                >
                                  取消
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                className="btn btn-xs"
                                title="删除该全局脚本"
                                onClick={() => setConfirmDeleteGlobalKey(rowKey)}
                              >
                                删
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {renderRegexManager('全局正则脚本', { scope: 'global' }, data.globalRegexRevision, data.globalRegexScripts)}

              {activePreset && (
                <>
                  <div className="muted">采样参数由 AGY 宿主托管。点击提示词名称可编辑正文。</div>

                  {renderRegexManager(
                    `预设正则脚本（${activePreset.name}）`,
                    { scope: 'preset', targetId: activePreset.id },
                    activePreset.regexRevision,
                    activePreset.regexScripts,
                  )}

                  {activePreset.helperScripts && activePreset.helperScripts.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <div
                        className="section-header"
                        onClick={() => setShowPresetHelperList((v) => !v)}
                      >
                        <span>
                          {showPresetHelperList ? '▾' : '▸'} 预设助手脚本（Helper Scripts）
                        </span>
                        <span className="muted">
                          {activePreset.helperScripts.filter((s) => s.enabled).length}/{activePreset.helperScripts.length}
                        </span>
                      </div>
                      {showPresetHelperList && (
                        <div className="st-prompt-list">
                          {activePreset.helperScripts.map((s) => (
                            <div
                              key={s.index}
                              className={`st-prompt-row ${s.enabled ? '' : 'disabled'}`}
                            >
                              <div className="st-prompt-left">
                                <span className="st-star">⚙</span>
                                <span className="st-prompt-name" title={s.name}>
                                  {s.name}
                                </span>
                                <span className="badge">{Math.max(1, Math.round(s.charLength / 1024))} KB</span>
                              </div>
                              <div className="st-prompt-right">
                                <label className="st-switch">
                                  <input
                                    type="checkbox"
                                    checked={s.enabled}
                                    onChange={(e) =>
                                      callTool('story_app_toggle_preset_helper', {
                                        presetId: activePreset.id,
                                        index: s.index,
                                        enabled: e.target.checked,
                                      })
                                    }
                                  />
                                  <span className="st-slider" />
                                </label>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  <input
                    className="input"
                    placeholder="搜索预设条目名称或 ID..."
                    value={presetSearch}
                    onChange={(e) => setPresetSearch(e.target.value)}
                  />
                  {groupedPresetSections.map((sec) => {
                    const collapsed = Boolean(collapsedSections[sec.id]);
                    const enabledInSec = sec.items.filter((i) => i.enabled).length;
                    return (
                      <div key={sec.id} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div
                          className="section-header"
                          onClick={() =>
                            setCollapsedSections((prev) => ({ ...prev, [sec.id]: !prev[sec.id] }))
                          }
                        >
                          <span>
                            {collapsed ? '▸' : '▾'} {sec.title}
                          </span>
                          <span className="muted">
                            {enabledInSec}/{sec.items.length}
                          </span>
                        </div>
                        {!collapsed && (
                          <div className="st-prompt-list">
                            {sec.items.map((item) => {
                              const estTokens =
                                item.charLength > 0 ? Math.max(1, Math.round(item.charLength / 2.5)) : 0;
                              const isEditingPrompt = editingPromptId === item.identifier;
                              return (
                                <div key={item.identifier}>
                                  <div className={`st-prompt-row ${item.enabled ? '' : 'disabled'}`}>
                                    <div
                                      className="st-prompt-left"
                                      style={{ cursor: item.marker ? 'default' : 'pointer' }}
                                      onClick={async () => {
                                        if (item.marker) return;
                                        if (isEditingPrompt) {
                                          setEditingPromptId(null);
                                          return;
                                        }
                                        const app = appRef.current;
                                        if (!app) return;
                                        const res = await callAppTool(app, 'story_app_get_preset_prompt', {
                                          presetId: activePreset.id,
                                          identifier: item.identifier,
                                        });
                                        const sc = res?.structuredContent as
                                          | { item?: { content: string; role: 'system' | 'user' | 'assistant' } }
                                          | undefined;
                                        if (sc?.item) {
                                          setEditingPromptId(item.identifier);
                                          setEditingPromptContent(sc.item.content);
                                          setEditingPromptRole(sc.item.role);
                                        }
                                      }}
                                    >
                                      <span className="st-star">{item.marker ? '▤' : '✳'}</span>
                                      <span className="st-prompt-name" title={item.identifier}>
                                        {item.name}
                                      </span>
                                      {item.marker ? <span className="badge">插槽</span> : null}
                                      {item.role !== 'system' ? <span className="badge">{item.role}</span> : null}
                                    </div>
                                    <div className="st-prompt-right">
                                      <label className="st-switch">
                                        <input
                                          type="checkbox"
                                          checked={item.enabled}
                                          onChange={async (e) => {
                                            const ok = await callTool('story_app_toggle_preset_prompt', {
                                              presetId: activePreset.id,
                                              identifier: item.identifier,
                                              enabled: e.target.checked,
                                            });
                                            if (ok) void syncLivePresetAndRegexToIframes();
                                          }}
                                        />
                                        <span className="st-slider" />
                                      </label>
                                      <span className="st-token-num">{estTokens > 0 ? estTokens : '-'}</span>
                                    </div>
                                  </div>
                                  {isEditingPrompt && (
                                    <div className="prompt-inline-editor">
                                      <div className="row">
                                        <span className="muted">角色（Role）</span>
                                        <select
                                          className="input"
                                          style={{ width: 120 }}
                                          value={editingPromptRole}
                                          onChange={(e) =>
                                            setEditingPromptRole(
                                              e.target.value as 'system' | 'user' | 'assistant',
                                            )
                                          }
                                        >
                                          <option value="system">system</option>
                                          <option value="user">user</option>
                                          <option value="assistant">assistant</option>
                                        </select>
                                      </div>
                                      <textarea
                                        className="textarea"
                                        style={{ minHeight: 120 }}
                                        value={editingPromptContent}
                                        onChange={(e) => setEditingPromptContent(e.target.value)}
                                      />
                                      <div className="row" style={{ justifyContent: 'flex-end' }}>
                                        <button
                                          className="btn btn-xs"
                                          onClick={() => setEditingPromptId(null)}
                                        >
                                          取消
                                        </button>
                                        <button
                                          className="btn btn-xs btn-primary"
                                          onClick={async () => {
                                            const ok = await callTool('story_app_edit_preset_prompt', {
                                              presetId: activePreset.id,
                                              identifier: item.identifier,
                                              content: editingPromptContent,
                                              role: editingPromptRole,
                                            });
                                            if (ok) {
                                              setEditingPromptId(null);
                                              void syncLivePresetAndRegexToIframes();
                                              setStatusMsg(`已保存预设条目「${item.name}」`);
                                            }
                                          }}
                                        >
                                          保存条目
                                        </button>
                                      </div>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </>
              )}
            </div>
          )}

          {tab === 'lorebooks' && (
            <div className="card-box">
              <div className="row">
                <strong>世界书（World Info）</strong>
                <label className="btn btn-primary">
                  + 导入 JSON
                  <input type="file" accept=".json" hidden onChange={handleLorebookUpload} />
                </label>
              </div>
              <div className="row">
                <span className="muted">AGY 冷却去重窗口（轮）</span>
                <input
                  type="number"
                  className="input"
                  style={{ width: 80 }}
                  min={0}
                  max={100}
                  value={data.config.cooldownTurns}
                  onChange={(e) =>
                    callTool('story_app_update_config', {
                      cooldownTurns: Math.max(0, Number(e.target.value) || 0),
                    })
                  }
                />
              </div>
              {activeCard && activeCard.hasEmbeddedLorebook && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <button
                    type="button"
                    className="section-header"
                    aria-expanded={showEmbeddedLore}
                    disabled={activeEmbeddedEdit?.locked}
                    onClick={() => {
                      setShowEmbeddedLore(value => !value);
                      setEditingEmbeddedLore(null);
                    }}
                  >
                    <span>
                      {showEmbeddedLore ? '▾' : '▸'} 角色卡自带世界书：{activeCard.embeddedLorebookName || activeCard.name}
                    </span>
                    <span className="muted">
                      {(activeCard.embeddedLorebookEntries ?? []).filter((e) => e.enabled).length}/{activeCard.embeddedLorebookCount}
                    </span>
                  </button>
                  {showEmbeddedLore && (
                    <div className="st-prompt-list">
                      {(activeCard.embeddedLorebookEntries ?? []).map(entry => {
                        const entryKey = entry.entryKey ?? entry.uid;
                        const entryName = entry.comment || `词条 #${entry.uid}`;
                        const selected = activeEmbeddedEdit?.entryKey === entryKey;
                        const target = { embeddedCardId: activeCard.id, entryKey };
                        return (
                          <div key={entryKey}>
                            <div className={`st-prompt-row${entry.enabled ? '' : ' disabled'}`}>
                              <button
                                type="button"
                                className="st-prompt-left worldbook-disclosure"
                                aria-label={`${selected ? '收起' : '编辑'} ${entryName}`}
                                aria-expanded={selected}
                                aria-controls={selected ? embeddedEditorId : undefined}
                                disabled={activeEmbeddedEdit?.locked}
                                onClick={() => setEditingEmbeddedLore(current => {
                                  if (current?.cardId === activeCard.id && current.locked) return current;
                                  return selected ? null : { cardId: activeCard.id, entryKey, locked: false };
                                })}
                              >
                                <span className="st-star" aria-hidden="true">{entry.constant ? '📌' : '🔑'}</span>
                                <span className="worldbook-disclosure-text">
                                  <span className="st-prompt-name" title={entryName}>{entryName}</span>
                                  <span className="muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                    {entry.constant ? '常驻词条（开局自动注入）' : `关键词：${entry.keys.slice(0, 4).join('、') || '无'}`}
                                  </span>
                                </span>
                                <span className="muted" aria-hidden="true" style={{ marginInlineStart: 'auto', flexShrink: 0 }}>{selected ? '收起' : '编辑'}</span>
                              </button>
                              <div className="st-prompt-right">
                                <label className="st-switch">
                                  <input
                                    type="checkbox"
                                    aria-label={`启用词条 ${entryName}`}
                                    checked={entry.enabled}
                                    disabled={selected}
                                    onChange={event => callTool('story_app_toggle_card_lore_entry', {
                                      cardId: activeCard.id, uid: entry.uid, entryKey, enabled: event.currentTarget.checked,
                                    })}
                                  />
                                  <span className="st-slider" />
                                </label>
                              </div>
                            </div>
                            {selected && (
                              <EmbeddedWorldbookEntryEditor
                                key={`${activeCard.id}:${entryKey}`}
                                id={embeddedEditorId}
                                entryKey={entryKey}
                                load={() => loadEditableWorldbook(target)}
                                save={(document, revision) => saveEmbeddedWorldbookEntry(activeCard, entryKey, document, revision)}
                                onClose={() => setEditingEmbeddedLore(null)}
                                onDraftStateChange={locked => setEditingEmbeddedLore(current => current?.cardId === activeCard.id &&
                                  current.entryKey === entryKey && current.locked !== locked ? { ...current, locked } : current)}
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {data.lorebooks.length === 0 && !activeCard?.hasEmbeddedLorebook && (
                <div className="muted">暂未导入外部世界书（角色卡内嵌的 character_book 会自动生效）。</div>
              )}
              {data.lorebooks.map((book) => {
                const active = data.config.activeLorebookIds.includes(book.id);
                return (
                  <ExternalWorldbookEditor
                    key={book.id}
                    bookName={book.name}
                    summary={`共 ${book.entryCount} 条 · 常驻 ${book.constantCount} 条 · 深度 ${book.scanDepth}`}
                    active={active}
                    open={openExternalBookId === book.id}
                    onToggle={() => setOpenExternalBookId(id => id === book.id ? null : book.id)}
                    load={() => loadEditableWorldbook({ bookId: book.id })}
                    save={(document, revision) => saveExternalWorldbook(book, document, revision)}
                  >
                    <label className="st-switch">
                      <input
                        type="checkbox"
                        aria-label={`启用世界书 ${book.name}`}
                        checked={active}
                        onChange={(e) => {
                          const next = e.target.checked
                            ? [...data.config.activeLorebookIds, book.id]
                            : data.config.activeLorebookIds.filter((x) => x !== book.id);
                          callTool('story_app_update_config', { activeLorebookIds: next });
                        }}
                      />
                      <span className="st-slider" />
                    </label>
                    <button
                      className="btn btn-danger"
                      onClick={() => callTool('story_app_delete_asset', { kind: 'lorebook', id: book.id })}
                    >
                      删
                    </button>
                  </ExternalWorldbookEditor>
                );
              })}
            </div>
          )}

          {tab === 'memory' && (() => {
            const memCfg = resolveMemoryPluginConfig(data.config.memoryPlugin);
            const turns = data.storyTurns ?? [];
            const split = splitTurnsByRecentFloors(turns, memCfg.recentFullFloors);
            const summarizedIds = new Set(split.summarizedTurns.map((t) => t.turnId));
            const summarizedWithText = turns.filter((t) => Boolean(t.memorySummary?.trim())).length;

            const patchMemory = (patch: Partial<MemoryPluginConfig>, msg?: string) =>
              callTool('story_app_update_config', { memoryPlugin: patch }).then(() => {
                if (msg) setStatusMsg(msg);
              });

            return (
              <>
                <div className="card-box">
                  <div className="row" style={{ alignItems: 'center' }}>
                    <div>
                      <strong>🧠 记忆插件（滑动窗口 + 逐楼小总结）</strong>
                      <div className="muted" style={{ marginTop: 2 }}>
                        开启后，每轮正文末尾要求模型附带约 {memCfg.summaryLengthHint} 字 <code>&lt;memory_summary&gt;</code>；发送上下文时仅最新 {memCfg.recentFullFloors} 楼喂完整正文，更早楼层全部只喂小总结。
                      </div>
                    </div>
                    <button
                      className={`btn ${memCfg.enabled ? 'btn-primary' : ''}`}
                      onClick={() =>
                        patchMemory(
                          { enabled: !memCfg.enabled },
                          !memCfg.enabled ? '记忆插件已开启' : '记忆插件已关闭（恢复全量历史）',
                        )
                      }
                    >
                      {memCfg.enabled ? '● 总开关：已开启' : '○ 总开关：已关闭'}
                    </button>
                  </div>

                  <div className="mem-stats-bar">
                    <span>
                      当前存档：<strong>{split.totalFloors}</strong> 楼（{turns.length} 轮）
                    </span>
                    <span>
                      全量正文窗口：<strong>{memCfg.enabled ? split.fullFloorCount : split.totalFloors}</strong> 楼
                    </span>
                    <span>
                      摘要压缩：<strong>{memCfg.enabled ? split.summarizedFloorCount : 0}</strong> 楼
                    </span>
                    <span>
                      已有小总结：<strong>{summarizedWithText}/{turns.length}</strong> 轮
                    </span>
                  </div>
                </div>

                <div className="card-box">
                  <div className="row" style={{ alignItems: 'center', marginBottom: 8 }}>
                    <div>
                      <strong>完整正文保留楼层数</strong>
                      <div className="muted">
                        玩家输入与 AI 正文各算 1 楼（例如 10 楼 = 最近 5 轮完整对话）
                      </div>
                    </div>
                    <div className="row-actions" style={{ alignItems: 'center', gap: 6 }}>
                      <input
                        type="number"
                        min={1}
                        max={200}
                        className="input"
                        style={{ width: 72, textAlign: 'center', padding: '4px 6px' }}
                        value={recentFloorsDraft}
                        onChange={(e) => setRecentFloorsDraft(e.target.value)}
                        onBlur={() => {
                          const v = parseInt(recentFloorsDraft, 10);
                          if (Number.isFinite(v)) {
                            const clamped = Math.max(1, Math.min(200, v));
                            setRecentFloorsDraft(String(clamped));
                            if (clamped !== memCfg.recentFullFloors) {
                              patchMemory({ recentFullFloors: clamped }, `完整正文窗口已设为最新 ${clamped} 楼`);
                            }
                          } else {
                            setRecentFloorsDraft(String(memCfg.recentFullFloors));
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                        }}
                      />
                      <span className="muted">楼</span>
                    </div>
                  </div>
                  <div className="row-actions" style={{ flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
                    {[6, 7, 8, 10, 12, 16, 20].map((n) => (
                      <button
                        key={n}
                        className={`btn btn-xs ${memCfg.recentFullFloors === n ? 'btn-primary' : ''}`}
                        onClick={() => patchMemory({ recentFullFloors: n }, `完整正文窗口已设为最新 ${n} 楼`)}
                      >
                        {n} 楼
                      </button>
                    ))}
                  </div>

                  <div className="row" style={{ alignItems: 'center', marginBottom: 8, paddingTop: 8, borderTop: '1px solid var(--border)' }}>
                    <div>
                      <strong>小总结目标字数</strong>
                      <div className="muted">提示词中建议模型每轮总结的字数（默认 200 字）</div>
                    </div>
                    <div className="row-actions" style={{ alignItems: 'center', gap: 6 }}>
                      {[120, 200, 300].map((len) => (
                        <button
                          key={len}
                          className={`btn btn-xs ${memCfg.summaryLengthHint === len ? 'btn-primary' : ''}`}
                          onClick={() => patchMemory({ summaryLengthHint: len })}
                        >
                          {len}字
                        </button>
                      ))}
                      <input
                        type="number"
                        min={50}
                        max={800}
                        step={20}
                        className="input"
                        style={{ width: 68, textAlign: 'center', padding: '4px 6px' }}
                        value={summaryLengthDraft}
                        onChange={(e) => setSummaryLengthDraft(e.target.value)}
                        onBlur={() => {
                          const v = parseInt(summaryLengthDraft, 10);
                          if (Number.isFinite(v)) {
                            const clamped = Math.max(50, Math.min(800, v));
                            setSummaryLengthDraft(String(clamped));
                            if (clamped !== memCfg.summaryLengthHint) {
                              patchMemory({ summaryLengthHint: clamped });
                            }
                          } else {
                            setSummaryLengthDraft(String(memCfg.summaryLengthHint));
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                        }}
                      />
                    </div>
                  </div>

                  <div className="row" style={{ alignItems: 'center', paddingTop: 8, borderTop: '1px solid var(--border)' }}>
                    <div>
                      <strong>正文阅读器内显示方式</strong>
                      <div className="muted">控制每楼末尾 <code>&lt;memory_summary&gt;</code> 在正文区的展示</div>
                    </div>
                    <div className="row-actions" style={{ gap: 6 }}>
                      <button
                        className={`btn btn-xs ${memCfg.summaryDisplayMode !== 'hide' ? 'btn-primary' : ''}`}
                        onClick={() => patchMemory({ summaryDisplayMode: 'fold' })}
                      >
                        折叠小条
                      </button>
                      <button
                        className={`btn btn-xs ${memCfg.summaryDisplayMode === 'hide' ? 'btn-primary' : ''}`}
                        onClick={() => patchMemory({ summaryDisplayMode: 'hide' })}
                      >
                        正文内隐藏
                      </button>
                    </div>
                  </div>

                  <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
                    <div className="row" style={{ alignItems: 'center', marginBottom: 4 }}>
                      <strong>自定义摘要提示词（可选）</strong>
                      <button
                        className="btn btn-xs btn-primary"
                        onClick={() =>
                          patchMemory({ customPrompt: memoryPromptDraft }, '记忆摘要提示词已保存')
                        }
                      >
                        保存提示词
                      </button>
                    </div>
                    <div className="muted" style={{ marginBottom: 6 }}>
                      留空将使用内置标准中文约束（支持 <code>{'{{length}}'}</code> 占位符引用目标字数）。
                    </div>
                    <textarea
                      className="textarea"
                      style={{ minHeight: 68 }}
                      placeholder="留空则使用内置标准约束：要求模型在每轮末尾输出约 {{length}} 字的 <memory_summary>...</memory_summary> 客观剧情小总结。"
                      value={memoryPromptDraft}
                      onChange={(e) => setMemoryPromptDraft(e.target.value)}
                    />
                  </div>
                </div>

                <div className="card-box">
                  <div className="row" style={{ alignItems: 'center', marginBottom: 8 }}>
                    <strong>📜 逐楼记忆时间线（{turns.length} 轮）</strong>
                    <span className="muted">可手动修改或为历史旧楼补写小总结</span>
                  </div>
                  {turns.length === 0 ? (
                    <div className="muted">当前存档还没有楼层记录，开始演绎后每轮摘要会自动汇总在这里。</div>
                  ) : (
                    <div className="mem-timeline">
                      {turns.map((t) => {
                        const isCompressed = memCfg.enabled && summarizedIds.has(t.turnId);
                        const isEditingMem = editingSummaryTurnId === t.turnId;
                        return (
                          <div key={t.turnId} className="mem-turn-item">
                            <div className="row" style={{ alignItems: 'center', marginBottom: 4 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <strong>#{t.index}</strong>
                                <span className={`mem-badge ${isCompressed ? 'compressed' : 'full'}`}>
                                  {isCompressed ? '已摘要压缩' : '全量正文窗口'}
                                </span>
                                {!t.memorySummary?.trim() && (
                                  <span className="mem-badge missing">待补写（自动摘录降级）</span>
                                )}
                              </div>
                              <div className="row-actions" style={{ gap: 4 }}>
                                {isEditingMem ? (
                                  <>
                                    <button
                                      className="btn btn-xs btn-primary"
                                      onClick={async () => {
                                        const ok = await callTool('story_app_edit_turn_summary', {
                                          turnId: t.turnId,
                                          memorySummary: editingSummaryDraft,
                                        });
                                        if (ok) {
                                          setEditingSummaryTurnId(null);
                                          setStatusMsg(`已保存第 #${t.index} 楼记忆摘要`);
                                        }
                                      }}
                                    >
                                      保存
                                    </button>
                                    <button
                                      className="btn btn-xs"
                                      onClick={() => setEditingSummaryTurnId(null)}
                                    >
                                      取消
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    className="btn btn-xs"
                                    onClick={() => {
                                      setEditingSummaryTurnId(t.turnId);
                                      setEditingSummaryDraft(t.memorySummary ?? '');
                                    }}
                                  >
                                    {t.memorySummary?.trim() ? '编辑' : '补写'}
                                  </button>
                                )}
                              </div>
                            </div>
                            {isEditingMem ? (
                              <textarea
                                className="textarea"
                                style={{ minHeight: 72 }}
                                placeholder="输入本楼约 200 字客观剧情小总结..."
                                value={editingSummaryDraft}
                                onChange={(e) => setEditingSummaryDraft(e.target.value)}
                              />
                            ) : (
                              <div className="mem-turn-text">
                                {t.memorySummary?.trim() || (
                                  <span className="muted">
                                    暂无独立摘要；超出全量窗口时将自动截取本楼精简要点喂给模型。
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </>
            );
          })()}

          {tab === 'state' && (
            <>
              {activeCard &&
                (activeCard.hasFrontendHtml ||
                  activeCard.hasHelperScripts ||
                  Boolean(activePreset?.helperScripts?.some((s) => s.enabled))) && (
                frontend ? (
                  <TavernFrontendHost
                    onApiProxy={handleApiProxy}
                    onExportFile={handleExportFile}
                    chatSlot={data.activeChatSlot}
                    activeGreetingIndex={greetingIndex}
                    frontend={frontend}
                    helperRuntimeReady={runtimeReady}
                    onRestartHelperRuntime={() => {
                      setRuntimeRevision((r) => r + 1);
                      setStatusMsg('已重启后台脚本运行环境');
                    }}
                    statData={data.statData ?? {}}
                    scopedVariables={activeScopedVars}
                    userName={data.config.userName || 'User'}
                    storyTurns={turnsWithCachedStat}
                    regexScripts={data.activeDisplayRegexScripts ?? []}
                    onSendSlashOrMessage={(txt) => sendTextToChat(txt)}
                    onUpdateStatData={handleSilentStatUpdate}
                    onGetWorldbook={handleGetWorldbook}
                    onReplaceWorldbook={handleReplaceWorldbook}
                    onGetPreset={handleGetPreset}
                    onReplacePreset={handleReplacePreset}
                    onLoadPreset={handleLoadPreset}
                    onDeletePreset={handleDeletePreset}
                    onRenamePreset={handleRenamePreset}
                    onGetRegexes={handleGetRegexes}
                    onReplaceRegexes={handleReplaceRegexes}
                    onToast={handleHostToast}
                    onToastClear={handleHostToastClear}
                    onMutateMessages={handleMutateMessages}
                    onScriptError={handleScriptError}
                  />
                ) : (
                  <div className="card-box">
                    <div className="row">
                      <div>
                        <strong>✨ 检测到角色卡自带前端美化 / 助手脚本</strong>
                        <div className="muted">
                          可在侧边栏通过 卡片脚本垫片加载，完全不碰 AGY 主窗口。
                        </div>
                      </div>
                      <button
                        className="btn btn-primary"
                        onClick={async () => {
                          const app = appRef.current;
                          if (!app) return;
                          const requestedCardId = activeCard.id;
                          setStatusMsg('正在加载角色卡前端资源...');
                          try {
                            const res = await callAppTool(app, 'story_app_get_card_frontend', { cardId: requestedCardId });
                            if (res?.isError) {
                              setStatusMsg('加载角色卡前端资源失败');
                              return;
                            }
                            const sc = res?.structuredContent as CardFrontendPayload | undefined;
                            if (sc && sc.cardId === requestedCardId) {
                              setCardFrontend(sc);
                              setStatusMsg('角色卡前端资源已就绪');
                            }
                          } catch (err) {
                            setStatusMsg(`加载前端资源失败: ${String(err)}`);
                          }
                        }}
                      >
                        加载美化舞台
                      </button>
                    </div>
                  </div>
                )
              )}

              {scriptErrors.length > 0 && (
                <div className="card-box">
                  <details>
                    <summary className="row" style={{ cursor: 'pointer' }}>
                      <strong>⚠️ 助手脚本运行异常 ({scriptErrors.length})</strong>
                      <button
                        className="btn btn-xs"
                        onClick={(e) => {
                          e.preventDefault();
                          setScriptErrors([]);
                        }}
                      >
                        清空
                      </button>
                    </summary>
                    <div className="muted" style={{ marginTop: 6, fontSize: 12, lineHeight: 1.5 }}>
                      {scriptErrors.map((err, idx) => (
                        <div key={idx} style={{ marginBottom: 4, wordBreak: 'break-word' }}>
                          <code>[{err.at}] {err.scriptName}</code>：{err.message}
                        </div>
                      ))}
                    </div>
                  </details>
                </div>
              )}

              <div className="card-box">
                <div className="row">
                  <strong>MVU 变量树（stat_data）</strong>
                  {mvuSchemaCount > 0 && (
                    <span className="badge">MVU Zod Schema 已就绪 ({mvuSchemaCount})</span>
                  )}
                </div>
                <MvuTreeView data={data.statData ?? {}} />
              </div>

              <div className="card-box">
                <strong>基础状态栏</strong>
                <div className="muted">时辰：{data.sessionState.timeOfDay || '未记录'} · 地点：{data.sessionState.location || '未记录'}</div>
                <div className="muted">情绪：{data.sessionState.mood || '未记录'} · 好感：{data.sessionState.affection}</div>
                <div className="muted">衣着：{data.sessionState.outfit || '未记录'}</div>
                {data.sessionState.inventory.length > 0 && (
                  <div className="muted">背包：{data.sessionState.inventory.join('、')}</div>
                )}
                {data.sessionState.summary && (
                  <div className="muted">摘要：{data.sessionState.summary}</div>
                )}
              </div>

              <div className="card-box">
                <strong>玩家设定（User Persona）</strong>
                <input
                  className="input"
                  placeholder="玩家称呼 ({{user}})"
                  value={userNameDraft}
                  onChange={(e) => setUserNameDraft(e.target.value)}
                  onBlur={() => callTool('story_app_update_config', { userName: userNameDraft })}
                />
                <textarea
                  className="textarea"
                  placeholder="玩家人设描述 ({{persona}})"
                  value={userPersonaDraft}
                  onChange={(e) => setUserPersonaDraft(e.target.value)}
                  onBlur={() =>
                    callTool('story_app_update_config', { userPersona: userPersonaDraft })
                  }
                />
              </div>

              <label className="card-box proxy-setting">
                <input type="checkbox" checked={pendingProxySetting ?? Boolean(data.config.allowExternalApiProxy)}
                  disabled={pendingProxySetting !== null}
                  onChange={async e => {
                    const enabled = e.currentTarget.checked;
                    setPendingProxySetting(enabled);
                    try { await callTool('story_app_update_config', { allowExternalApiProxy: enabled }); }
                    finally { setPendingProxySetting(null); }
                  }} />
                允许卡片脚本转发自定义外部模型 API（仅使用你在卡片中自填的第三方接口，不消耗 AGY 额度）
              </label>

              <label className="card-box proxy-setting">
                <input
                  type="checkbox"
                  checked={pendingHostDomSetting ?? Boolean(data.config.allowHostDomHelperMount)}
                  disabled={pendingHostDomSetting !== null}
                  onChange={async (e) => {
                    const enabled = e.currentTarget.checked;
                    setPendingHostDomSetting(enabled);
                    try {
                      await callTool('story_app_update_config', { allowHostDomHelperMount: enabled });
                    } finally {
                      setPendingHostDomSetting(null);
                    }
                  }}
                />
                <span>
                  允许助手脚本挂载宿主界面（弹窗 / 悬浮窗 / 扩展菜单）
                  <span className="muted" style={{ display: 'block', marginTop: 2 }}>
                    宿主界面兼容与全局命名空间挂载开关：默认关闭以保持界面整洁、避免宿主 DOM/全局污染（仍完整保留预设、正则、世界书与变量等沙箱能力）；同源助手脚本仍须仅在信任所导入的角色卡/预设/脚本时使用。
                  </span>
                </span>
              </label>

              <div className="card-box">
                <div className="row">
                  <strong>外观与页面尺寸</strong>
                  <button
                    className="btn btn-xs"
                    onClick={() => {
                      setDraftUiScale(null);
                      setDraftFontSize(null);
                      setDraftLineHeight(null);
                      callTool('story_app_update_config', {
                        uiScale: 100,
                        proseFontSize: 14,
                        proseLineHeight: 1.7,
                        maxReadingWidth: 0,
                      });
                    }}
                  >
                    恢复默认
                  </button>
                </div>
                <div className="row">
                  <span className="muted">页面整体缩放：{uiScale}%</span>
                  <input
                    type="range"
                    min={80}
                    max={130}
                    step={5}
                    value={uiScale}
                    onChange={(e) => setDraftUiScale(Number(e.target.value))}
                    onPointerUp={() => {
                      if (draftUiScale !== null) {
                        const val = draftUiScale;
                        setDraftUiScale(null);
                        callTool('story_app_update_config', { uiScale: val });
                      }
                    }}
                    onKeyUp={() => {
                      if (draftUiScale !== null) {
                        const val = draftUiScale;
                        setDraftUiScale(null);
                        callTool('story_app_update_config', { uiScale: val });
                      }
                    }}
                  />
                </div>
                <div className="row">
                  <span className="muted">正文字号：{proseFontSize}px</span>
                  <input
                    type="range"
                    min={12}
                    max={22}
                    step={1}
                    value={proseFontSize}
                    onChange={(e) => setDraftFontSize(Number(e.target.value))}
                    onPointerUp={() => {
                      if (draftFontSize !== null) {
                        const val = draftFontSize;
                        setDraftFontSize(null);
                        callTool('story_app_update_config', { proseFontSize: val });
                      }
                    }}
                    onKeyUp={() => {
                      if (draftFontSize !== null) {
                        const val = draftFontSize;
                        setDraftFontSize(null);
                        callTool('story_app_update_config', { proseFontSize: val });
                      }
                    }}
                  />
                </div>
                <div className="row">
                  <span className="muted">正文行距：{proseLineHeight.toFixed(1)}</span>
                  <input
                    type="range"
                    min={1.4}
                    max={2.2}
                    step={0.1}
                    value={proseLineHeight}
                    onChange={(e) => setDraftLineHeight(Number(Number(e.target.value).toFixed(1)))}
                    onPointerUp={() => {
                      if (draftLineHeight !== null) {
                        const val = draftLineHeight;
                        setDraftLineHeight(null);
                        callTool('story_app_update_config', { proseLineHeight: val });
                      }
                    }}
                    onKeyUp={() => {
                      if (draftLineHeight !== null) {
                        const val = draftLineHeight;
                        setDraftLineHeight(null);
                        callTool('story_app_update_config', { proseLineHeight: val });
                      }
                    }}
                  />
                </div>
                <div className="row">
                  <span className="muted">阅读版心宽度</span>
                  <select
                    className="input"
                    style={{ width: 150 }}
                    value={maxReadingWidth}
                    onChange={(e) =>
                      callTool('story_app_update_config', {
                        maxReadingWidth: Number(e.target.value),
                      })
                    }
                  >
                    <option value={0}>自适应全宽</option>
                    <option value={720}>书卷窄版 (720px)</option>
                    <option value={860}>书卷标准 (860px)</option>
                    <option value={1000}>书卷宽版 (1000px)</option>
                  </select>
                </div>
              </div>

              <div className="card-box">
                <div className="row">
                  <strong>作者注释（Author&apos;s Note）</strong>
                  <label className="st-switch">
                    <input
                      type="checkbox"
                      checked={Boolean(data.config.authorsNoteEnabled)}
                      onChange={(e) =>
                        callTool('story_app_update_config', {
                          authorsNoteEnabled: e.target.checked,
                        })
                      }
                    />
                    <span className="st-slider" />
                  </label>
                </div>
                <div className="muted">
                  不改角色卡或预设原文，随时注入短期导演提醒/文风微调（自动置于历史楼层末尾，支持宏与 EJS）。
                </div>
                <textarea
                  className="textarea"
                  placeholder="例如：接下来几轮保持舒缓温馨的日常互动节奏，重点刻画细节与眼神交流..."
                  value={authorsNoteDraft}
                  onChange={(e) => setAuthorsNoteDraft(e.target.value)}
                  onBlur={() =>
                    callTool('story_app_update_config', { authorsNote: authorsNoteDraft })
                  }
                />
              </div>

              <div className="card-box">
                <strong>剧情渲染与世界书设置</strong>
                <div className="row">
                  <span className="muted">启用预设/角色卡正则美化（持久化）</span>
                  <label className="st-switch">
                    <input
                      type="checkbox"
                      checked={enableRegexBeautify}
                      onChange={(e) =>
                        callTool('story_app_update_config', {
                          enableRegexBeautify: e.target.checked,
                        })
                      }
                    />
                    <span className="st-slider" />
                  </label>
                </div>
                <div className="row">
                  <div>
                    <div>漏网未知标签兜底</div>
                    <div className="muted">
                      作者正则始终最先执行；仅当某自定义标签未被任何正则匹配时，按此策略兜底。
                    </div>
                  </div>
                  <select
                    className="input"
                    style={{ width: 130, flexShrink: 0 }}
                    value={unknownTagMode}
                    onChange={(e) =>
                      callTool('story_app_update_config', {
                        unknownTagMode: e.target.value as 'fold' | 'keep' | 'hide',
                      })
                    }
                  >
                    <option value="fold">自动折叠（推荐）</option>
                    <option value="keep">原样保留</option>
                    <option value="hide">静默隐藏</option>
                  </select>
                </div>
                <div className="row">
                  <span className="muted">默认渲染最近楼层数（点击顶部按此步长加载更早楼层）</span>
                  <input
                    type="number"
                    className="input"
                    style={{ width: 72 }}
                    min={2}
                    max={200}
                    step={1}
                    value={visibleFloorLimitDraft}
                    onChange={(e) => setVisibleFloorLimitDraft(e.target.value)}
                    onBlur={() => {
                      const v = parseInt(visibleFloorLimitDraft, 10);
                      if (Number.isFinite(v)) {
                        const clamped = Math.max(2, Math.min(200, v));
                        setVisibleFloorLimitDraft(String(clamped));
                        if (clamped !== visibleFloorLimit) {
                          callTool('story_app_update_config', { visibleFloorLimit: clamped });
                        }
                      } else {
                        setVisibleFloorLimitDraft(String(visibleFloorLimit));
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                    }}
                  />
                </div>
                <div className="row">
                  <span className="muted">世界书触发冷却回合（0 = 每次命中均触发）</span>
                  <input
                    type="number"
                    className="input"
                    style={{ width: 72 }}
                    min={0}
                    max={50}
                    value={data.config.cooldownTurns}
                    onChange={(e) =>
                      callTool('story_app_update_config', {
                        cooldownTurns: Math.max(0, Number(e.target.value) || 0),
                      })
                    }
                  />
                </div>
              </div>

              {activeCard && (data.chatSlots?.length ?? 0) > 0 && (
                <div className="card-box">
                  <div className="row">
                    <strong>多周目存档管理（{activeCard.name}）</strong>
                    <button
                      className="btn btn-xs btn-primary"
                      onClick={async () => {
                        await callTool('story_app_new_chat_slot', {});
                        setStatusMsg('已开启新周目（旧周目记录完好保留）');
                      }}
                    >
                      + 开启新周目
                    </button>
                  </div>
                  {(data.chatSlots ?? []).map((slot) => {
                    const isCurrent = (data.activeChatSlot || 'default') === slot.slotId;
                    return (
                      <div key={slot.slotId} className="row">
                        <span className={isCurrent ? '' : 'muted'}>
                          {isCurrent ? '● ' : ''}
                          {slot.label}
                        </span>
                        <div style={{ display: 'flex', gap: 4 }}>
                          {!isCurrent && (
                            <button
                              className="btn btn-xs"
                              onClick={() =>
                                callTool('story_app_switch_chat_slot', { slotId: slot.slotId })
                              }
                            >
                              切换
                            </button>
                          )}
                          {slot.slotId !== 'default' && (
                            <button
                              className="btn btn-xs btn-danger"
                              onClick={() =>
                                callTool('story_app_delete_chat_slot', { slotId: slot.slotId })
                              }
                            >
                              删档
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="card-box">
                <strong>运行架构（单窗口导演模式）</strong>
                <div className="row">
                  <div>
                    <div>单窗口导演模式（已启用 · 推荐默认 Agent + <code>/rp</code>）</div>
                    <div className="muted">
                      主窗口零注入、不刷屏左侧列表；每轮自动派发全新子智能体全量重拼上下文落笔，写完立即销毁。
                    </div>
                  </div>
                  <span className="mem-badge full" style={{ flexShrink: 0 }}>
                    {data.config.directorSubagentType === 'self' ? '内置 self' : 'story-writer'}
                  </span>
                </div>
                <div className="row" style={{ marginTop: 8 }}>
                  <div>
                    <div>写作子智能体类型</div>
                    <div className="muted">
                      默认使用插件纯净子智能体 <code>story-writer</code>（无编程助手系统提示干扰），同时保留内置 <code>self</code> 供按需随时切换。
                    </div>
                  </div>
                  <select
                    className="input"
                    style={{ width: 'auto', minWidth: 180, flexShrink: 0 }}
                    value={data.config.directorSubagentType ?? 'story-writer'}
                    onChange={async (e) => {
                      const nextType = e.target.value === 'self' ? 'self' : 'story-writer';
                      const ok = await callTool('story_app_update_config', {
                        directorSubagentType: nextType,
                      });
                      setStatusMsg(
                        ok
                          ? nextType === 'self'
                            ? '已切换为内置 self 子智能体'
                            : '已切换为插件 story-writer 纯净子智能体（默认）'
                          : '切换写作子智能体类型失败，请查看下方错误提示',
                      );
                    }}
                  >
                    <option value="story-writer">插件 story-writer（默认 · 纯净隔离）</option>
                    <option value="self">内置 self（可选备选）</option>
                  </select>
                </div>
              </div>
            </>
          )}

          <div className="status-banner">{statusMsg}</div>
        </div>
      )}
    </div>
  );
}
