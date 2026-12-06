import React, { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef } from 'react';
import { normalizeScriptButtons } from '../core/helper-scripts';
import type { ScriptInjectedPrompt, TavernHelperScriptButton } from '../core/types';
import { replyToApiProxy, type SandboxApiProxy } from './sandbox-api-proxy';
import { stableStringify } from './stable-json';
import type { SandboxExportHandler } from './export-bridge';
import {
  buildHelperScriptsStageHtml,
  buildSandboxedSrcDoc,
  normalizeSandboxMessageOps,
  parseSlashCommandToMessage,
  type SandboxMessageMutator,
  type SandboxRegexScript,
  type SandboxScopedVariables,
  type SandboxWorldbookEntry,
  type SandboxStatUpdate,
} from './sandbox-shim';
import type { HostToastrOptions, ToastLevel } from './st-host-toast';
import type { CardFrontendPayload } from './TavernFrontendHost';

export interface MvuZodRuntimeHandle {
  previewSettlement: (turnId: string) => void;
  clickButton: (scriptId: string, buttonName: string) => void;
  prepareGeneration: (userText: string, generationType?: string, emitHostEvents?: boolean) => Promise<ScriptInjectedPrompt[]>;
}

interface MvuZodRuntimeHostProps {
  ref?: React.Ref<MvuZodRuntimeHandle>;
  scopeMode?: 'scoped' | 'global';
  runtimeRevision?: number;
  onScriptButtonsSync?: (scriptId: string, buttons: TavernHelperScriptButton[]) => void;
  onApiProxy?: SandboxApiProxy;
  onExportFile?: SandboxExportHandler;
  onReadyChange?: (ready: boolean) => void;
  frontend: CardFrontendPayload | null;
  statData: Record<string, unknown>;
  scopedVariables?: SandboxScopedVariables;
  userName: string;
  chatSlot?: string;
  activeGreetingIndex?: number;
  storyTurns: Array<{ index: number; turnId?: string; userMessage?: string; narrative: string; statData?: Record<string, unknown> }>;
  regexScripts?: SandboxRegexScript[];
  onUpdateStatData: SandboxStatUpdate;
  onSettlementPreview?: SandboxStatUpdate;
  onGetWorldbook?: (bookName: string) => Promise<{ found: boolean; entries: SandboxWorldbookEntry[] }>;
  onReplaceWorldbook?: (bookName: string, entries: SandboxWorldbookEntry[], allowEmpty?: boolean) => void;
  onGetPreset?: (name: string) => Promise<{ found: boolean; preset: Record<string, unknown> | null }>;
  onReplacePreset?: (
    name: string,
    preset: Record<string, unknown>,
    createIfMissing?: boolean,
  ) => Promise<{ ok: boolean; preset?: Record<string, unknown> | null }>;
  onLoadPreset?: (name: string) => Promise<boolean>;
  onDeletePreset?: (name: string) => Promise<boolean>;
  onRenamePreset?: (name: string, newName: string) => Promise<boolean>;
  onGetRegexes?: (
    scope: 'global' | 'preset' | 'character',
    targetName?: string,
  ) => Promise<{ found: boolean; regexes: Record<string, unknown>[] }>;
  onReplaceRegexes?: (
    scope: 'global' | 'preset' | 'character',
    regexes: Record<string, unknown>[],
    targetName?: string,
  ) => Promise<{ ok: boolean; regexes?: Record<string, unknown>[] }>;
  onSendSlashOrMessage?: (text: string) => void;
  onSelectGreeting?: (index: number) => void;
  onToast?: (level: ToastLevel, text: string, title?: string, options?: HostToastrOptions) => void;
  onToastClear?: () => void;
  onMutateMessages?: SandboxMessageMutator;
  onSchemaCountChange?: (count: number) => void;
  onScriptError?: (scriptName: string, message: string) => void;
  onNotice?: (text: string) => void;
}

/**
 * Silent background sandbox iframe that auto-runs enabled card/preset helper scripts
 * (such as MVU Zod `registerMvuSchema` scripts) so Zod validation and derived fields
 * stay active automatically across turns without requiring manual stage mounting.
 */
export function MvuZodRuntimeHost({
  ref,
  scopeMode = 'scoped',
  runtimeRevision = 0,
  onScriptButtonsSync,
  onApiProxy,
  onExportFile,
  onReadyChange,
  frontend,
  statData,
  scopedVariables,
  userName,
  chatSlot,
  activeGreetingIndex,
  storyTurns,
  regexScripts,
  onUpdateStatData,
  onSettlementPreview,
  onGetWorldbook,
  onReplaceWorldbook,
  onGetPreset,
  onReplacePreset,
  onLoadPreset,
  onDeletePreset,
  onRenamePreset,
  onGetRegexes,
  onReplaceRegexes,
  onSendSlashOrMessage,
  onSelectGreeting,
  onToast,
  onToastClear,
  onMutateMessages,
  onSchemaCountChange,
  onScriptError,
  onNotice,
}: MvuZodRuntimeHostProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const iframeLoadedRef = useRef<boolean>(false);
  const pendingPreparesRef = useRef(new Map<string, { resolve: (prompts: ScriptInjectedPrompt[]) => void; timer: number }>());
  const prepareSeqRef = useRef(0);
  useImperativeHandle(ref, () => ({
    previewSettlement(turnId) {
      if (onSettlementPreview) iframeRef.current?.contentWindow?.postMessage({ type: 'tavern:previewSettlement', turnId }, '*');
    },
    clickButton(scriptId, buttonName) {
      iframeRef.current?.contentWindow?.postMessage({ type: 'tavern:scriptButtonClick', scriptId, buttonName }, '*');
    },
    prepareGeneration(userText, generationType = 'normal', emitHostEvents = true) {
      const target = iframeRef.current?.contentWindow;
      if (!target || !iframeLoadedRef.current) return Promise.resolve([]);
      const requestId = `prep-${++prepareSeqRef.current}-${Date.now()}`;
      return new Promise<ScriptInjectedPrompt[]>((resolve) => {
        const timer = window.setTimeout(() => {
          pendingPreparesRef.current.delete(requestId);
          resolve([]);
        }, 195_000);
        pendingPreparesRef.current.set(requestId, { resolve, timer });
        try {
          target.postMessage({ type: 'tavern:prepareGeneration', requestId, userText, generationType, emitHostEvents }, '*');
        } catch {
          window.clearTimeout(timer);
          pendingPreparesRef.current.delete(requestId);
          resolve([]);
        }
      });
    },
  }), [onSettlementPreview]);
  const lastPushedJsonRef = useRef<string>('');
  const bakedStatJsonRef = useRef<string>('');
  const latestStatDataRef = useRef<Record<string, unknown>>(statData ?? {});
  const lastTurnIndex = storyTurns.at(-1)?.index ?? 0;
  const scopeKey = JSON.stringify([chatSlot, activeGreetingIndex, storyTurns.at(-1)?.turnId]);
  const prevScopeRef = useRef(scopeKey);
  const prevTurnIndexRef = useRef(lastTurnIndex);
  const prevChatSlotRef = useRef<string | undefined>(chatSlot);
  const widgetId = useMemo(() => `mvuzod-${Math.random().toString(36).slice(2, 9)}`, []);

  latestStatDataRef.current = statData ?? {};

  const enabledScripts = frontend?.helperScripts ?? [];
  const scriptsSignature = useMemo(() => {
    if (!frontend || enabledScripts.length === 0) return '';
    const scriptKey = enabledScripts.map(s => [
      s.id,
      s.name,
      s.content.length,
      s.content.slice(0, 64),
      s.content.slice(-64),
      s.button,
    ]);
    // Global scripts stay alive across card/preset switches; scoped scripts track cardId & script list.
    if (scopeMode === 'global') {
      return JSON.stringify(['global', runtimeRevision, scriptKey]);
    }
    return JSON.stringify([frontend.cardId, runtimeRevision, scriptKey]);
  }, [frontend, enabledScripts, runtimeRevision, scopeMode]);

  const cleanupTaggedParentElements = (id: string) => {
    if (typeof document === 'undefined' || !id) return;
    try {
      const esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id;
      const tagged = Array.from(document.querySelectorAll(`[data-th-iframe-id="${esc}"]`));
      for (const el of tagged) {
        if (!el.parentElement || !el.parentElement.closest(`[data-th-iframe-id="${esc}"]`)) {
          el.remove();
        }
      }
    } catch {
      // ignore
    }
  };

  useLayoutEffect(() => {
    for (const pending of pendingPreparesRef.current.values()) {
      window.clearTimeout(pending.timer);
      pending.resolve([]);
    }
    pendingPreparesRef.current.clear();
    onReadyChange?.(false);
    onSchemaCountChange?.(0);
    iframeLoadedRef.current = false;
    lastPushedJsonRef.current = '';
    prevTurnIndexRef.current = lastTurnIndex;
    prevScopeRef.current = scopeKey;
    return () => {
      cleanupTaggedParentElements(widgetId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scriptsSignature, userName, onSchemaCountChange, onReadyChange, widgetId]);

  useEffect(() => {
    const onMessage = (evt: MessageEvent) => {
      if (evt.source !== iframeRef.current?.contentWindow) return;
      const msg = evt.data;
      if (!msg || typeof msg !== 'object' || msg.widgetId !== widgetId) return;
      if (msg.type === 'tavern:alert' && typeof msg.text === 'string') {
        onNotice?.(msg.text);
      } else if (msg.type === 'tavern:toast' && typeof msg.text === 'string') {
        const level: ToastLevel =
          msg.level === 'success' || msg.level === 'warning' || msg.level === 'error' ? msg.level : 'info';
        onToast?.(
          level,
          msg.text,
          typeof msg.title === 'string' ? msg.title : undefined,
          msg.options && typeof msg.options === 'object' ? (msg.options as HostToastrOptions) : undefined,
        );
      } else if (msg.type === 'tavern:toastClear') {
        onToastClear?.();
      } else if (msg.type === 'tavern:slash' && typeof msg.cmd === 'string') {
        const parsed = parseSlashCommandToMessage(msg.cmd);
        if (parsed && onSendSlashOrMessage) {
          onSendSlashOrMessage(parsed);
        }
      } else if (msg.type === 'tavern:selectGreeting' && typeof msg.index === 'number') {
        onSelectGreeting?.(msg.index);
      } else if (msg.type === 'tavern:apiProxy') {
        void replyToApiProxy(evt.source as Window, msg, onApiProxy);
      } else if (msg.type === 'tavern:exportFile' && typeof msg.filename === 'string' && typeof msg.content === 'string') {
        void onExportFile?.({
          filename: msg.filename,
          content: msg.content,
          encoding: msg.encoding === 'base64' ? 'base64' : 'utf8',
          mimeType: typeof msg.mimeType === 'string' ? msg.mimeType : undefined,
        });
      } else if (msg.type === 'tavern:prepareGenerationResult' && typeof msg.requestId === 'string') {
        const pending = pendingPreparesRef.current.get(msg.requestId);
        if (pending) {
          window.clearTimeout(pending.timer);
          pendingPreparesRef.current.delete(msg.requestId);
          const prompts = Array.isArray(msg.prompts) ? (msg.prompts as ScriptInjectedPrompt[]) : [];
          pending.resolve(prompts);
        }
      } else if (msg.type === 'tavern:scriptButtonsSync' && typeof msg.scriptId === 'string' && Array.isArray(msg.buttons)) {
        onScriptButtonsSync?.(msg.scriptId, normalizeScriptButtons(msg.buttons));
      } else if (msg.type === 'tavern:schemaRegistered' && typeof msg.count === 'number') {
        onSchemaCountChange?.(msg.count);
      } else if (msg.type === 'tavern:settlementPreview' && msg.statData && typeof msg.statData === 'object') {
        onSettlementPreview?.(msg.statData, msg.scope);
      } else if (msg.type === 'tavern:updateStat' && msg.statData && typeof msg.statData === 'object') {
        const nextJson = stableStringify(msg.statData);
        if (msg.scope?.messageVariables || nextJson !== lastPushedJsonRef.current) {
          lastPushedJsonRef.current = nextJson;
          onUpdateStatData(msg.statData as Record<string, unknown>, msg.scope);
        }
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
      } else if (msg.type === 'tavern:presetGet' && typeof msg.requestId === 'string' && typeof msg.name === 'string') {
        const reqId = msg.requestId;
        const pName = msg.name;
        const reply = (found: boolean, preset: Record<string, unknown> | null) => {
          try {
            iframeRef.current?.contentWindow?.postMessage(
              { widgetId, type: 'tavern:presetGetResponse', requestId: reqId, name: pName, found, preset },
              '*',
            );
          } catch {
            // ignore
          }
        };
        if (onGetPreset) {
          void onGetPreset(pName).then(
            (res) => reply(res.found, res.preset),
            () => reply(false, null),
          );
        } else {
          reply(false, null);
        }
      } else if (msg.type === 'tavern:presetReplace' && typeof msg.requestId === 'string' && typeof msg.name === 'string' && msg.preset && typeof msg.preset === 'object') {
        const reqId = msg.requestId;
        const reply = (res: { ok: boolean; preset?: Record<string, unknown> | null }) => {
          try {
            iframeRef.current?.contentWindow?.postMessage(
              { widgetId, type: 'tavern:presetMutationResult', requestId: reqId, ok: res.ok, preset: res.preset ?? null },
              '*',
            );
          } catch {
            // ignore
          }
        };
        if (onReplacePreset) {
          void onReplacePreset(msg.name, msg.preset as Record<string, unknown>, Boolean(msg.createIfMissing)).then(reply, () => reply({ ok: false }));
        } else {
          reply({ ok: false });
        }
      } else if (msg.type === 'tavern:presetLoad' && typeof msg.requestId === 'string' && typeof msg.name === 'string') {
        const reqId = msg.requestId;
        const reply = (ok: boolean) => {
          try {
            iframeRef.current?.contentWindow?.postMessage(
              { widgetId, type: 'tavern:presetMutationResult', requestId: reqId, ok },
              '*',
            );
          } catch {
            // ignore
          }
        };
        if (onLoadPreset) {
          void onLoadPreset(msg.name).then(reply, () => reply(false));
        } else {
          reply(false);
        }
      } else if (msg.type === 'tavern:presetDelete' && typeof msg.requestId === 'string' && typeof msg.name === 'string') {
        const reqId = msg.requestId;
        const reply = (ok: boolean) => {
          try {
            iframeRef.current?.contentWindow?.postMessage(
              { widgetId, type: 'tavern:presetMutationResult', requestId: reqId, ok },
              '*',
            );
          } catch {
            // ignore
          }
        };
        if (onDeletePreset) {
          void onDeletePreset(msg.name).then(reply, () => reply(false));
        } else {
          reply(false);
        }
      } else if (msg.type === 'tavern:presetRename' && typeof msg.requestId === 'string' && typeof msg.name === 'string' && typeof msg.newName === 'string') {
        const reqId = msg.requestId;
        const reply = (ok: boolean) => {
          try {
            iframeRef.current?.contentWindow?.postMessage(
              { widgetId, type: 'tavern:presetMutationResult', requestId: reqId, ok },
              '*',
            );
          } catch {
            // ignore
          }
        };
        if (onRenamePreset) {
          void onRenamePreset(msg.name, msg.newName).then(reply, () => reply(false));
        } else {
          reply(false);
        }
      } else if (msg.type === 'tavern:regexGet' && typeof msg.requestId === 'string' && typeof msg.scope === 'string') {
        const reqId = msg.requestId;
        const scope = msg.scope === 'global' || msg.scope === 'preset' || msg.scope === 'character' ? msg.scope : 'global';
        const reply = (found: boolean, regexes: Record<string, unknown>[]) => {
          try {
            iframeRef.current?.contentWindow?.postMessage(
              { widgetId, type: 'tavern:regexGetResponse', requestId: reqId, found, regexes },
              '*',
            );
          } catch {
            // ignore
          }
        };
        if (onGetRegexes) {
          void onGetRegexes(scope, typeof msg.targetName === 'string' ? msg.targetName : undefined).then(
            (res) => reply(res.found, res.regexes),
            () => reply(false, []),
          );
        } else {
          reply(false, []);
        }
      } else if (msg.type === 'tavern:regexReplace' && typeof msg.requestId === 'string' && typeof msg.scope === 'string' && Array.isArray(msg.regexes)) {
        const reqId = msg.requestId;
        const scope = msg.scope === 'global' || msg.scope === 'preset' || msg.scope === 'character' ? msg.scope : 'global';
        const reply = (res: { ok: boolean; regexes?: Record<string, unknown>[] }) => {
          try {
            iframeRef.current?.contentWindow?.postMessage(
              { widgetId, type: 'tavern:presetMutationResult', requestId: reqId, ok: res.ok, regexes: res.regexes ?? null },
              '*',
            );
          } catch {
            // ignore
          }
        };
        if (onReplaceRegexes) {
          void onReplaceRegexes(scope, msg.regexes as Record<string, unknown>[], typeof msg.targetName === 'string' ? msg.targetName : undefined).then(reply, () => reply({ ok: false }));
        } else {
          reply({ ok: false });
        }
      } else if (msg.type === 'tavern:mutateMessages' && typeof msg.requestId === 'string') {
        const requestId = msg.requestId;
        const ops = normalizeSandboxMessageOps(msg.ops);
        const reply = (results: Array<{ ok: boolean; reason?: string }>) => {
          try {
            iframeRef.current?.contentWindow?.postMessage(
              { widgetId, type: 'tavern:mutateMessagesResult', requestId, results },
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
        onScriptError?.(typeof msg.scriptName === 'string' ? msg.scriptName : 'script', msg.message);
      }
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
    };
  }, [widgetId, onUpdateStatData, onGetWorldbook, onReplaceWorldbook, onGetPreset, onReplacePreset, onLoadPreset, onDeletePreset, onRenamePreset, onGetRegexes, onReplaceRegexes, onSendSlashOrMessage, onSelectGreeting, onToast, onToastClear, onMutateMessages, onSchemaCountChange, onScriptError, onApiProxy, onExportFile, onScriptButtonsSync, onNotice, onSettlementPreview]);

  // Only abort in-flight prepareGeneration calls when the host actually unmounts,
  // never when callback props re-bind during a turn or stat update.
  useEffect(() => {
    return () => {
      for (const pending of pendingPreparesRef.current.values()) {
        window.clearTimeout(pending.timer);
        pending.resolve([]);
      }
      pendingPreparesRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (!scriptsSignature || !iframeLoadedRef.current) return;
    const curJson = stableStringify(statData ?? {});
    const turnCountChanged = lastTurnIndex !== prevTurnIndexRef.current;
    const scopeChanged = scopeKey !== prevScopeRef.current;
    prevTurnIndexRef.current = lastTurnIndex;
    prevScopeRef.current = scopeKey;
    if (curJson === lastPushedJsonRef.current && !turnCountChanged && !scopeChanged) return;
    lastPushedJsonRef.current = curJson;
    const latestTurn = storyTurns.length > 0 ? storyTurns[storyTurns.length - 1] : null;
    const lastMessageId = latestTurn ? latestTurn.index : 0;
    try {
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'tavern:statSync', statData, turnCountChanged, lastMessageId, latestTurn, chatSlot, activeGreetingIndex },
        '*',
      );
    } catch {
      // ignore if iframe not yet ready
    }
  }, [statData, storyTurns, lastTurnIndex, scriptsSignature, scopeKey, chatSlot, activeGreetingIndex]);

  useEffect(() => {
    if (!scriptsSignature || !iframeLoadedRef.current || !frontend?.worldbooks) return;
    try {
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'tavern:worldbookSync', worldbooks: frontend.worldbooks },
        '*',
      );
    } catch {
      // ignore
    }
  }, [frontend?.worldbooks, scriptsSignature]);

  useEffect(() => {
    if (!scriptsSignature || !iframeLoadedRef.current || !frontend) return;
    try {
      iframeRef.current?.contentWindow?.postMessage(
        {
          type: 'tavern:cardSync',
          cardId: frontend.cardId ?? '',
          charName: frontend.cardName ?? 'Character',
          charData: frontend.charData ?? null,
          customExtensions: frontend.customExtensions ?? {},
          charWorldbookName: frontend.charWorldbookName ?? null,
          worldbookNames: frontend.worldbookNames ?? [],
          charRegexes: frontend.charRegexes ?? [],
        },
        '*',
      );
    } catch {
      // ignore
    }
  }, [
    frontend?.cardId,
    frontend?.cardName,
    frontend?.charData,
    frontend?.customExtensions,
    frontend?.charWorldbookName,
    frontend?.worldbookNames,
    frontend?.charRegexes,
    scriptsSignature,
  ]);

  useEffect(() => {
    if (!scriptsSignature || !iframeLoadedRef.current || !frontend) return;
    try {
      iframeRef.current?.contentWindow?.postMessage(
        {
          type: 'tavern:presetSync',
          presetNames: frontend.presetNames,
          activePresetName: frontend.activePresetName ?? '',
          activePresetData: frontend.activePresetData ?? null,
          globalRegexes: frontend.globalRegexes,
          presetRegexes: frontend.presetRegexes,
          charRegexes: frontend.charRegexes,
        },
        '*',
      );
    } catch {
      // ignore
    }
  }, [
    frontend?.presetNames,
    frontend?.activePresetName,
    frontend?.activePresetData,
    frontend?.globalRegexes,
    frontend?.presetRegexes,
    frontend?.charRegexes,
    scriptsSignature,
  ]);

  // Note: `tavern:chatChanged` is broadcast uniformly to all mounted iframes by App.tsx.
  useEffect(() => {
    prevChatSlotRef.current = chatSlot;
  }, [chatSlot]);

  const srcDoc = useMemo(() => {
    if (!frontend || enabledScripts.length === 0) return '';
    bakedStatJsonRef.current = stableStringify(statData ?? {});
    const html = buildHelperScriptsStageHtml(enabledScripts);
    return buildSandboxedSrcDoc(html, {
      helperRuntime: true,
      previewSettlement: Boolean(onSettlementPreview),
      widgetId,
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scriptsSignature, widgetId, userName]);

  if (!srcDoc) return null;

  return (
    <iframe
      key={scriptsSignature}
      ref={iframeRef}
      title="MVU Zod Background Sandbox"
      sandbox="allow-scripts allow-same-origin allow-downloads"
      srcDoc={srcDoc}
      onLoad={() => {
        iframeLoadedRef.current = true;
        onReadyChange?.(true);
        const turnCountChanged = lastTurnIndex !== prevTurnIndexRef.current;
        const scopeChanged = scopeKey !== prevScopeRef.current;
        prevTurnIndexRef.current = lastTurnIndex;
        prevScopeRef.current = scopeKey;
        const latest = latestStatDataRef.current;
        const curJson = stableStringify(latest ?? {});
        // Only push statSync if state changed since srcDoc was baked; otherwise record baked baseline
        // so stale onLoad snapshots never rebound over newer state.
        if (turnCountChanged || scopeChanged || (curJson !== bakedStatJsonRef.current && curJson !== lastPushedJsonRef.current)) {
          lastPushedJsonRef.current = curJson;
          try {
            iframeRef.current?.contentWindow?.postMessage(
              { type: 'tavern:statSync', statData: latest, turnCountChanged, lastMessageId: lastTurnIndex, latestTurn: storyTurns.at(-1), chatSlot, activeGreetingIndex },
              '*',
            );
          } catch {
            // ignore
          }
        } else if (!lastPushedJsonRef.current) {
          lastPushedJsonRef.current = curJson;
        }
      }}
      style={{ display: 'none', width: 0, height: 0, border: 0 }}
    />
  );
}
