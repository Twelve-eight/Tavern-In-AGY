import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { TavernHelperScript } from '../core/types';
import { replyToApiProxy, type SandboxApiProxy } from './sandbox-api-proxy';
import type { SandboxExportHandler } from './export-bridge';
import {
  buildSandboxedSrcDoc,
  normalizeSandboxMessageOps,
  parseSlashCommandToMessage,
  type SandboxCharData,
  type SandboxMessageMutator,
  type SandboxRegexScript,
  type SandboxScopedVariables,
  type SandboxStatUpdate,
  type SandboxWorldbookEntry,
  type SandboxWorldbookSnapshot,
} from './sandbox-shim';

export interface FrontendHtmlTemplate {
  name: string;
  findRegex: string;
  html: string;
}

export type HelperScriptItem = TavernHelperScript & { omittedContent?: boolean };

export interface CardFrontendPayload {
  cardId: string;
  presetId?: string | null;
  cardName: string;
  htmlTemplates: FrontendHtmlTemplate[];
  helperScripts: HelperScriptItem[];
  customExtensions: Record<string, unknown>;
  worldbooks?: SandboxWorldbookSnapshot[];
  worldbookNames?: string[];
  charWorldbookName?: string | null;
  charData?: SandboxCharData;
  presetNames?: string[];
  activePresetName?: string | null;
  activePresetData?: Record<string, unknown> | null;
  globalRegexes?: Record<string, unknown>[];
  presetRegexes?: Record<string, unknown>[];
  charRegexes?: Record<string, unknown>[];
}

interface TavernFrontendHostProps {
  frontend: CardFrontendPayload;
  statData: Record<string, unknown>;
  scopedVariables?: SandboxScopedVariables;
  userName: string;
  chatSlot?: string;
  activeGreetingIndex?: number;
  helperRuntimeReady?: boolean;
  onRestartHelperRuntime?: () => void;
  onApiProxy?: SandboxApiProxy;
  onExportFile?: SandboxExportHandler;
  storyTurns: Array<{ index: number; userMessage?: string; narrative: string; statData?: Record<string, unknown> }>;
  regexScripts?: SandboxRegexScript[];
  onSendSlashOrMessage: (text: string) => void;
  onUpdateStatData: SandboxStatUpdate;
  onGetWorldbook?: (bookName: string) => Promise<{ found: boolean; entries: SandboxWorldbookEntry[] }>;
  onReplaceWorldbook?: (bookName: string, entries: SandboxWorldbookEntry[], allowEmpty?: boolean) => void;
  onMutateMessages?: SandboxMessageMutator;
  onScriptError?: (scriptName: string, message: string) => void;
}

/** Manual template preview in Settings. Card helper scripts run in the shared runtime. */
export function TavernFrontendHost({
  frontend,
  statData,
  scopedVariables,
  userName,
  chatSlot,
  activeGreetingIndex,
  helperRuntimeReady = false,
  onRestartHelperRuntime,
  onApiProxy,
  onExportFile,
  storyTurns,
  regexScripts,
  onSendSlashOrMessage,
  onUpdateStatData,
  onGetWorldbook,
  onReplaceWorldbook,
  onMutateMessages,
  onScriptError,
}: TavernFrontendHostProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const prevTurnCountRef = useRef<number>(storyTurns.length);
  const [selectedTemplateIdx, setSelectedTemplateIdx] = useState(0);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewRevision, setPreviewRevision] = useState(0);
  const [sampleTemplate, setSampleTemplate] = useState<number | null>(null);
  const sampleFloor = storyTurns.length === 0 && sampleTemplate === selectedTemplateIdx;
  const previewFloor = storyTurns.at(-1)?.index ?? (sampleFloor ? 1 : 0);
  const templateHtml = frontend.htmlTemplates[selectedTemplateIdx]?.html;
  const [frameHeight, setFrameHeight] = useState<number>(320);
  const [hostLog, setHostLog] = useState<string>('');
  const widgetId = useMemo(() => `stage-${Math.random().toString(36).slice(2, 9)}`, []);

  useEffect(() => {
    const onMessage = (evt: MessageEvent) => {
      if (evt.source !== iframeRef.current?.contentWindow) return;
      const msg = evt.data;
      if (!msg || typeof msg !== 'object' || msg.widgetId !== widgetId) return;
      if (msg.type === 'tavern:apiProxy') {
        void replyToApiProxy(evt.source as Window, msg, onApiProxy);
      } else if (msg.type === 'tavern:exportFile' && typeof msg.filename === 'string' && typeof msg.content === 'string') {
        void onExportFile?.({
          filename: msg.filename,
          content: msg.content,
          encoding: msg.encoding === 'base64' ? 'base64' : 'utf8',
          mimeType: typeof msg.mimeType === 'string' ? msg.mimeType : undefined,
        });
      } else if (msg.type === 'tavern:resize' && typeof msg.height === 'number') {
        setFrameHeight(Math.max(220, Math.min(900, Math.ceil(msg.height) + 16)));
      } else if (msg.type === 'tavern:slash' && typeof msg.cmd === 'string') {
        const parsed = parseSlashCommandToMessage(msg.cmd);
        if (parsed) onSendSlashOrMessage(parsed);
        else {
          console.warn('[TavernFrontendHost] Unsupported slash command:', msg.cmd);
          setHostLog(`未支持的斜杠命令：${msg.cmd}`);
        }
      } else if (msg.type === 'tavern:updateStat' && msg.statData && typeof msg.statData === 'object') {
        onUpdateStatData(msg.statData as Record<string, unknown>, msg.scope);
      } else if (msg.type === 'tavern:worldbookGet' && typeof msg.requestId === 'string' && typeof msg.bookName === 'string') {
        const reqId = msg.requestId;
        const bName = msg.bookName;
        if (onGetWorldbook) {
          onGetWorldbook(bName).then((res) => {
            try {
              iframeRef.current?.contentWindow?.postMessage(
                { type: 'tavern:worldbookResponse', requestId: reqId, bookName: bName, found: res.found, entries: res.entries },
                '*',
              );
            } catch {
              // ignore
            }
          });
        } else {
          try {
            iframeRef.current?.contentWindow?.postMessage(
              { type: 'tavern:worldbookResponse', requestId: reqId, bookName: bName, found: false, entries: [] },
              '*',
            );
          } catch {
            // ignore
          }
        }
      } else if (msg.type === 'tavern:worldbookReplace' && typeof msg.bookName === 'string' && Array.isArray(msg.entries)) {
        onReplaceWorldbook?.(msg.bookName, msg.entries as SandboxWorldbookEntry[], Boolean(msg.allowEmpty));
      } else if (msg.type === 'tavern:mutateMessages' && typeof msg.requestId === 'string') {
        const requestId = msg.requestId;
        const ops = normalizeSandboxMessageOps(msg.ops);
        const reply = (results: Array<{ ok: boolean; reason?: string }>) => {
          try {
            iframeRef.current?.contentWindow?.postMessage(
              { type: 'tavern:mutateMessagesResult', requestId, results },
              '*',
            );
          } catch {
            // ignore
          }
        };
        if (!onMutateMessages) {
          reply(ops.map(() => ({ ok: false, reason: '宿主暂不支持楼层写回' })));
        } else if (ops.length === 0) {
          reply([]);
        } else {
          void onMutateMessages(ops).then(reply, (error) => {
            reply(ops.map(() => ({ ok: false, reason: String(error) })));
          });
        }
      } else if (msg.type === 'tavern:scriptError' && typeof msg.message === 'string') {
        const name = typeof msg.scriptName === 'string' ? msg.scriptName : 'script';
        setHostLog(`脚本异常 [${name}]：${msg.message}`);
        onScriptError?.(name, msg.message);
      } else if (msg.type === 'tavern:toast' && typeof msg.text === 'string' && msg.text.trim()) {
        setHostLog(`卡片提示：${msg.text.trim()}`);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [widgetId, onSendSlashOrMessage, onUpdateStatData, onGetWorldbook, onReplaceWorldbook, onMutateMessages, onScriptError, onApiProxy, onExportFile]);

  // Push live stat updates to mounted iframe without remounting
  useEffect(() => {
    if (!previewOpen) return;
    const turnCountChanged = storyTurns.length !== prevTurnCountRef.current;
    prevTurnCountRef.current = storyTurns.length;
    const latestTurn = storyTurns.length > 0 ? storyTurns[storyTurns.length - 1] : null;
    try {
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'tavern:statSync', statData, turnCountChanged, lastMessageId: previewFloor, latestTurn },
        '*',
      );
    } catch {
      // ignore
    }
  }, [statData, storyTurns, previewOpen, previewFloor]);

  useEffect(() => {
    if (!previewOpen || !frontend.worldbooks) return;
    try {
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'tavern:worldbookSync', worldbooks: frontend.worldbooks },
        '*',
      );
    } catch {
      // ignore
    }
  }, [frontend.worldbooks, previewOpen]);

  const srcDoc = useMemo(() => {
    if (!previewOpen || !templateHtml) return '';
    return buildSandboxedSrcDoc(templateHtml, {
      widgetId,
      currentMessageId: previewFloor,
      currentNarrative: sampleFloor ? '' : undefined,
      cardId: frontend.cardId,
      charName: frontend.cardName,
      userName,
      chatSlot,
      activeGreetingIndex,
      statData,
      scopedVariables,
      storyTurns,
      customExtensions: frontend.customExtensions,
      worldbooks: frontend.worldbooks,
      worldbookNames: frontend.worldbookNames,
      charWorldbookName: frontend.charWorldbookName,
      charData: frontend.charData,
      regexScripts,
      presetNames: frontend.presetNames,
      activePresetName: frontend.activePresetName,
      activePresetData: frontend.activePresetData,
      globalRegexes: frontend.globalRegexes,
      presetRegexes: frontend.presetRegexes,
      charRegexes: frontend.charRegexes,
    });
    // Intentionally depend on primitive cardId/cardName rather than the whole frontend object so
    // live worldbook updates flow via postMessage('tavern:worldbookSync') without reloading the iframe.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewOpen, previewRevision, templateHtml, frontend.cardId, frontend.cardName, frontend.presetId, widgetId, userName, chatSlot, activeGreetingIndex, previewFloor, sampleFloor]);

  return (
    <div className="card-box">
      <div className="row">
        <strong>角色卡调试</strong>
      </div>

      {frontend.htmlTemplates.length > 0 && (
        <>
          <div className="muted">状态栏随正文楼层显示。这里可以单独预览卡片模板。</div>
          <div className="row">
            <select
              className="input"
              aria-label="预览模板"
              value={selectedTemplateIdx}
              onChange={(e) => {
                setSelectedTemplateIdx(Number(e.target.value));
                setSampleTemplate(null);
                setHostLog('');
              }}
            >
              {frontend.htmlTemplates.map((t, i) => (
                <option key={i} value={i}>
                  {t.name}
                </option>
              ))}
            </select>
            <button
              className="btn btn-primary"
              onClick={() => {
                setSampleTemplate(null);
                setPreviewOpen(true);
                setPreviewRevision((r) => r + 1);
                setHostLog('');
              }}
            >
              {previewOpen ? '刷新预览' : '打开预览'}
            </button>
            {previewOpen && (
              <button
                className="btn"
                onClick={() => {
                  setPreviewOpen(false);
                  setHostLog('');
                }}
              >
                关闭预览
              </button>
            )}
          </div>
        </>
      )}

      {frontend.helperScripts.length > 0 && (
        <div className="row">
          <details className="muted">
            <summary>{helperRuntimeReady ? '后台常驻沙箱运行中' : '后台常驻沙箱初始化中'}（{frontend.helperScripts.length} 个脚本）</summary>
            {frontend.helperScripts.map((s) => s.name).join('、')}
          </details>
          {onRestartHelperRuntime && (
            <button
              className="btn"
              onClick={() => {
                onRestartHelperRuntime();
                setHostLog('已请求重启后台脚本');
              }}
            >
              重启后台脚本
            </button>
          )}
        </div>
      )}

      {hostLog && <div className="muted">{hostLog}</div>}
      {previewOpen && sampleFloor && (
        <div className="muted">此模板在开场白隐藏。这里用当前变量预览第 1 楼。</div>
      )}

      {previewOpen && srcDoc && (
        <iframe
          key={`${previewRevision}-${selectedTemplateIdx}`}
          ref={iframeRef}
          title="Tavern Card Frontend Sandbox"
          sandbox="allow-scripts allow-same-origin allow-downloads"
          onLoad={event => {
            if (previewFloor === 0 && event.currentTarget.contentDocument?.body?.hidden) {
              setSampleTemplate(selectedTemplateIdx);
            }
          }}
          className="inline-widget-frame"
          srcDoc={srcDoc}
          style={{
            width: '100%',
            height: frameHeight,
            border: '1px solid var(--ink-border)',
            borderRadius: 2,
            background: 'transparent',
          }}
        />
      )}
    </div>
  );
}
