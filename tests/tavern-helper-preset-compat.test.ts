import { describe, expect, it } from 'vitest';
import vm from 'node:vm';
import {
  fromTavernPreset,
  fromTavernRegex,
  isHelperScriptImportJson,
  isPresetNormalPrompt,
  isPresetPlaceholderPrompt,
  isPresetSystemPrompt,
  parseHelperScriptImportJson,
  toTavernPreset,
  toTavernRegex,
} from '../src/core/tavern-helper-compat.js';
import { parsePresetJson } from '../src/core/preset-parser.js';
import { buildSandboxedSrcDoc } from '../src/ui/sandbox-shim.js';
import type { Preset, RegexScript } from '../src/core/types.js';

describe('TavernHelper preset, regex, and standalone script compatibility', () => {
  const samplePreset: Preset = {
    id: 'test-preset-1',
    name: 'Test Preset',
    prompts: [
      {
        identifier: 'main',
        name: 'Main Prompt',
        role: 'system',
        content: 'You are a narrator.',
        enabled: true,
        marker: false,
        injectionPosition: 0,
        injectionDepth: 4,
        injectionOrder: 100,
        isSectionHeader: false,
      },
      {
        identifier: 'chatHistory',
        name: 'Chat History',
        role: 'system',
        content: '',
        enabled: true,
        marker: true,
        injectionPosition: 0,
        injectionDepth: 4,
        injectionOrder: 100,
        isSectionHeader: false,
      },
      {
        identifier: 'custom_module',
        name: 'Style Module',
        role: 'user',
        content: 'Write vividly.',
        enabled: false,
        marker: false,
        injectionPosition: 1,
        injectionDepth: 2,
        injectionOrder: 50,
        isSectionHeader: false,
      },
    ],
    regexScripts: [
      {
        id: 'rx-1',
        scriptName: 'Hide Thinking',
        findRegex: '/<think>[\\s\\S]*?<\\/think>/g',
        replaceString: '',
        disabled: false,
        placement: [2, 6],
        trimStrings: ['foo'],
        markdownOnly: true,
        promptOnly: false,
        runOnEdit: true,
        minDepth: 0,
        maxDepth: 5,
        substituteRegex: 1,
      },
    ],
    tavernHelperScripts: [
      {
        id: 'helper-1',
        name: 'Panel Script',
        content: 'console.log("hi");',
        enabled: true,
      },
    ],
    samplingMeta: {
      temperature: 0.85,
      top_p: 0.95,
      openai_max_context: 128000,
      openai_max_tokens: 4096,
    },
    importedAt: '2026-01-01T00:00:00.000Z',
  };

  it('detects and parses standalone TavernHelper script JSON and rejects it in parsePresetJson', () => {
    const standalone = {
      type: 'script',
      enabled: true,
      name: 'Sample Helper Script',
      info: 'desc',
      content: 'console.log(getLoadedPresetName());',
      button: { enabled: true, buttons: [{ name: 'Open Panel', visible: true }] },
      data: {},
    };
    expect(isHelperScriptImportJson(standalone)).toBe(true);
    expect(isHelperScriptImportJson({ prompts: [], prompt_order: [] })).toBe(false);
    expect(isHelperScriptImportJson({ findRegex: 'a', replaceString: 'b' })).toBe(false);

    const parsed = parseHelperScriptImportJson(standalone);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].name).toBe('Sample Helper Script');
    expect(parsed[0].enabled).toBe(true);
    expect(parsed[0].button?.buttons).toEqual([{ name: 'Open Panel', visible: true }]);

    expect(() => parsePresetJson(standalone)).toThrow('独立酒馆助手脚本');
  });

  it('round-trips TavernPreset and preserves TIA helper scripts and regex substituteRegex', () => {
    const tp = toTavernPreset(samplePreset);
    expect(tp.settings.temperature).toBe(0.85);
    expect(tp.settings.max_context).toBe(128000);
    expect(tp.prompts).toHaveLength(3);
    expect(isPresetSystemPrompt(tp.prompts[0])).toBe(true);
    expect(isPresetPlaceholderPrompt(tp.prompts[1])).toBe(true);
    expect(isPresetNormalPrompt(tp.prompts[2])).toBe(true);
    expect(tp.prompts[2].position).toEqual({ type: 'in_chat', depth: 2, order: 50 });
    expect(tp.extensions.regex_scripts?.[0].source.ai_output).toBe(true);
    expect(tp.extensions.regex_scripts?.[0].source.reasoning).toBe(true);
    expect(tp.extensions.regex_scripts?.[0].source.user_input).toBe(false);

    // Mutate preset just like a TavernHelper preset panel script does
    tp.prompts[2].enabled = true;
    tp.prompts[2].content = 'Updated vivid style.';
    tp.settings.temperature = 0.7;
    if (tp.extensions.regex_scripts?.[0]) {
      tp.extensions.regex_scripts[0].enabled = false;
    }

    const restored = fromTavernPreset(tp as unknown as Record<string, unknown>, samplePreset);
    expect(restored.id).toBe(samplePreset.id);
    expect(restored.name).toBe(samplePreset.name);
    expect(restored.prompts[2].enabled).toBe(true);
    expect(restored.prompts[2].content).toBe('Updated vivid style.');
    expect(restored.prompts[2].injectionPosition).toBe(1);
    expect(restored.prompts[2].injectionDepth).toBe(2);
    expect(restored.samplingMeta.temperature).toBe(0.7);
    expect(restored.regexScripts[0].disabled).toBe(true);
    expect(restored.regexScripts[0].substituteRegex).toBe(1);
    expect(restored.tavernHelperScripts).toEqual(samplePreset.tavernHelperScripts);
  });

  it('converts TavernRegex both ways accurately', () => {
    const rx: RegexScript = samplePreset.regexScripts[0];
    const tr = toTavernRegex(rx);
    expect(tr.script_name).toBe('Hide Thinking');
    expect(tr.enabled).toBe(true);
    expect(tr.destination).toEqual({ display: true, prompt: false });
    const back = fromTavernRegex(tr as unknown as Record<string, unknown>, rx);
    expect(back.scriptName).toBe(rx.scriptName);
    expect(back.placement).toEqual([2, 6]);
    expect(back.disabled).toBe(false);
    expect(back.substituteRegex).toBe(1);
  });

  it('exposes working TavernHelper preset, regex, and PresetManager APIs inside sandbox-shim', async () => {
    const tp = toTavernPreset(samplePreset);
    const html = buildSandboxedSrcDoc('<div></div>', {
      widgetId: 'w-test',
      cardId: 'card-1',
      charName: 'Alice',
      userName: 'Bob',
      statData: {},
      helperRuntime: true,
      presetNames: ['Test Preset', 'Other Preset'],
      activePresetName: 'Test Preset',
      activePresetData: tp as unknown as Record<string, unknown>,
      globalRegexes: [],
      presetRegexes: (tp.extensions.regex_scripts ?? []) as unknown as Record<string, unknown>[],
      charRegexes: [],
    });

    // Extract the shim <script> block and execute it in a minimal DOM-like vm context
    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    const shimCode = scriptMatches.map((m) => m[1]).find((s) => s.includes('getPresetNames'));
    expect(shimCode).toBeTruthy();

    const posted: Array<Record<string, unknown>> = [];
    const listeners: Array<(evt: { data: Record<string, unknown> }) => void> = [];
    const parentObj: Record<string, unknown> = {
      postMessage(msg: Record<string, unknown>) {
        posted.push(msg);
        if (
          msg.type === 'tavern:presetReplace' ||
          msg.type === 'tavern:regexReplace' ||
          msg.type === 'tavern:presetLoad'
        ) {
          queueMicrotask(() => {
            for (const fn of listeners) {
              fn({ data: { type: 'tavern:presetMutationResult', requestId: msg.requestId, ok: true } });
            }
          });
        }
      },
    };
    const sandboxWindow: Record<string, unknown> = {
      parent: parentObj,
      addEventListener(type: string, fn: (evt: { data: Record<string, unknown> }) => void) {
        if (type === 'message') listeners.push(fn);
      },
      removeEventListener() {},
      dispatchEvent() {},
      setTimeout,
      clearTimeout,
      console,
      URL,
      Map,
      Set,
      Promise,
      Proxy,
      Reflect,
      Object,
      Array,
      JSON,
      Date,
      Math,
      RegExp,
      Error,
      TypeError,
      Number,
      String,
      Boolean,
      structuredClone,
      localStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
        clear: () => {},
        key: () => null,
        length: 0,
      },
      document: {
        readyState: 'complete',
        addEventListener() {},
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementById: () => null,
        createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
        body: { appendChild() {} },
        head: { appendChild() {} },
      },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
    };
    sandboxWindow.window = sandboxWindow;
    sandboxWindow.globalThis = sandboxWindow;
    sandboxWindow.self = sandboxWindow;

    const ctx = vm.createContext(sandboxWindow);
    vm.runInContext(shimCode!, ctx);

    const th = sandboxWindow.TavernHelper as Record<string, (...args: unknown[]) => unknown>;
    const st = sandboxWindow.SillyTavern as { getContext: () => Record<string, (...args: unknown[]) => unknown> };

    expect(th.getPresetNames()).toEqual(['Test Preset', 'Other Preset']);
    expect(th.getLoadedPresetName()).toBe('Test Preset');
    expect(parentObj.TavernHelper).toBe(th);

    const p = th.getPreset('in_use') as { prompts: Array<{ id: string; enabled: boolean }> };
    expect(p.prompts.find((x) => x.id === 'custom_module')?.enabled).toBe(false);

    await (th.updatePresetWith('in_use', (cur: { prompts: Array<{ id: string; enabled: boolean }> }) => {
      const target = cur.prompts.find((x) => x.id === 'custom_module');
      if (target) target.enabled = true;
      return cur;
    }) as Promise<unknown>);

    const pAfter = th.getPreset('in_use') as { prompts: Array<{ id: string; enabled: boolean }> };
    expect(pAfter.prompts.find((x) => x.id === 'custom_module')?.enabled).toBe(true);
    expect(posted.some((m) => m.type === 'tavern:presetReplace' && m.name === 'in_use')).toBe(true);

    const rxList = th.getTavernRegexes({ type: 'preset', name: 'in_use' }) as Array<{ script_name: string; enabled: boolean }>;
    expect(rxList).toHaveLength(1);
    expect(rxList[0].script_name).toBe('Hide Thinking');

    await (th.updateTavernRegexesWith(
      (list: Array<{ enabled: boolean }>) => list.map((r) => ({ ...r, enabled: false })),
      { type: 'preset', name: 'in_use' },
    ) as Promise<unknown>);
    expect((th.getTavernRegexes({ type: 'preset', name: 'in_use' }) as Array<{ enabled: boolean }>)[0].enabled).toBe(false);
    expect(posted.some((m) => m.type === 'tavern:regexReplace' && m.scope === 'preset')).toBe(true);

    const mgr = st.getContext().getPresetManager('openai') as {
      getSelectedPresetName: () => string;
      getPresetList: () => { settings: { prompts: unknown[]; prompt_order: unknown[] } };
    };
    expect(mgr.getSelectedPresetName()).toBe('Test Preset');
    expect(mgr.getPresetList().settings.prompts).toHaveLength(3);
  });
});
