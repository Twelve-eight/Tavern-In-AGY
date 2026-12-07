import { describe, expect, it } from 'vitest';
import vm from 'node:vm';
import {
  DEFAULT_TAVERN_PRESET,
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
import { isCrossRealmNode, Popup, POPUP_RESULT, POPUP_TYPE } from '../src/ui/st-popup.js';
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
        extra: { category: 'style', locked: true },
      },
      {
        identifier: 'archived_prompt',
        name: 'Archived Library Prompt',
        role: 'system',
        content: 'Dormant template',
        enabled: false,
        marker: false,
        injectionPosition: 0,
        injectionDepth: 4,
        injectionOrder: 100,
        isSectionHeader: false,
        unused: true,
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
    extensions: {
      my_panel_config: { theme: 'neon', collapsed: false },
      tavern_helper: { variables: { presetVersion: '2.0' } },
    },
    tavernHelperScripts: [
      {
        id: 'helper-1',
        name: 'Panel Script',
        content: 'console.log("hi");',
        enabled: true,
        info: 'Preset control panel',
      },
    ],
    samplingMeta: {
      temperature: 0.85,
      top_p: 0.95,
      openai_max_context: 128000,
      openai_max_tokens: 4096,
      n: 2,
      stream_openai: false,
      squash_system_messages: true,
      reasoning_effort: 'high',
      show_thoughts: true,
      request_images: true,
      function_calling: true,
      enable_web_search: true,
      image_inlining: true,
      inline_image_quality: 'high',
      video_inlining: true,
      names_behavior: 2,
      wrap_in_quotes: true,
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
      data: { foo: 1 },
    };
    expect(isHelperScriptImportJson(standalone)).toBe(true);
    expect(isHelperScriptImportJson({ prompts: [], prompt_order: [] })).toBe(false);
    expect(isHelperScriptImportJson({ findRegex: 'a', replaceString: 'b' })).toBe(false);

    const parsed = parseHelperScriptImportJson(standalone);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].name).toBe('Sample Helper Script');
    expect(parsed[0].enabled).toBe(true);
    expect(parsed[0].info).toBe('desc');
    expect(parsed[0].data).toEqual({ foo: 1 });
    expect(parsed[0].button?.buttons).toEqual([{ name: 'Open Panel', visible: true }]);

    expect(() => parsePresetJson(standalone)).toThrow('独立酒馆助手脚本');
  });

  it('round-trips full TavernPreset losslessly (prompts_unused, all 23 settings, extra, extensions, runOnEdit)', () => {
    const tp = toTavernPreset(samplePreset);
    expect(tp.settings.temperature).toBe(0.85);
    expect(tp.settings.max_context).toBe(128000);
    expect(tp.settings.reply_count).toBe(2);
    expect(tp.settings.should_stream).toBe(false);
    expect(tp.settings.squash_system_messages).toBe(true);
    expect(tp.settings.reasoning_effort).toBe('high');
    expect(tp.settings.request_thoughts).toBe(true);
    expect(tp.settings.request_images).toBe(true);
    expect(tp.settings.enable_function_calling).toBe(true);
    expect(tp.settings.enable_web_search).toBe(true);
    expect(tp.settings.allow_sending_images).toBe('high');
    expect(tp.settings.allow_sending_videos).toBe(true);
    expect(tp.settings.character_name_prefix).toBe('content');
    expect(tp.settings.wrap_user_messages_in_quotes).toBe(true);

    expect(tp.prompts).toHaveLength(3);
    expect(tp.prompts_unused).toHaveLength(1);
    expect(tp.prompts_unused[0].id).toBe('archived_prompt');
    expect(tp.prompts[2].extra).toEqual({ category: 'style', locked: true });
    expect(tp.extensions.my_panel_config).toEqual({ theme: 'neon', collapsed: false });
    expect(tp.extensions.tavern_helper?.variables).toEqual({ presetVersion: '2.0' });

    expect(isPresetSystemPrompt(tp.prompts[0])).toBe(true);
    expect(isPresetPlaceholderPrompt(tp.prompts[1])).toBe(true);
    expect(isPresetNormalPrompt(tp.prompts[2])).toBe(true);
    expect(tp.prompts[2].position).toEqual({ type: 'in_chat', depth: 2, order: 50 });

    // Mutate preset just like a TavernHelper preset panel script does
    tp.prompts[2].enabled = true;
    tp.prompts[2].content = 'Updated vivid style.';
    tp.settings.temperature = 0.7;
    tp.settings.reasoning_effort = 'medium';
    tp.settings.character_name_prefix = 'completion';
    tp.extensions.my_panel_config = { theme: 'dark', collapsed: true };
    if (tp.extensions.regex_scripts?.[0]) {
      tp.extensions.regex_scripts[0].enabled = false;
    }

    const restored = fromTavernPreset(tp as unknown as Record<string, unknown>, samplePreset);
    expect(restored.id).toBe(samplePreset.id);
    expect(restored.name).toBe(samplePreset.name);
    expect(restored.prompts).toHaveLength(4);
    expect(restored.prompts[2].enabled).toBe(true);
    expect(restored.prompts[2].content).toBe('Updated vivid style.');
    expect(restored.prompts[2].extra).toEqual({ category: 'style', locked: true });
    expect(restored.prompts[3].identifier).toBe('archived_prompt');
    expect(restored.prompts[3].unused).toBe(true);
    expect(restored.samplingMeta.temperature).toBe(0.7);
    expect(restored.samplingMeta.reasoning_effort).toBe('medium');
    expect(restored.samplingMeta.names_behavior).toBe(1);
    expect(restored.samplingMeta.character_name_prefix).toBe('completion');
    expect(restored.samplingMeta.squash_system_messages).toBe(true);
    expect(restored.samplingMeta.wrap_in_quotes).toBe(true);
    expect(restored.extensions?.my_panel_config).toEqual({ theme: 'dark', collapsed: true });
    expect(restored.regexScripts[0].disabled).toBe(true);
    expect(restored.regexScripts[0].runOnEdit).toBe(true);
    expect(restored.regexScripts[0].substituteRegex).toBe(1);
    expect(restored.tavernHelperScripts).toEqual(samplePreset.tavernHelperScripts);
  });

  it('converts TavernRegex both ways accurately and preserves runOnEdit in parsePresetJson', () => {
    const rx: RegexScript = samplePreset.regexScripts[0];
    const tr = toTavernRegex(rx);
    expect(tr.script_name).toBe('Hide Thinking');
    expect(tr.enabled).toBe(true);
    expect(tr.run_on_edit).toBe(true);
    expect(tr.destination).toEqual({ display: true, prompt: false });
    const back = fromTavernRegex(tr as unknown as Record<string, unknown>, rx);
    expect(back.scriptName).toBe(rx.scriptName);
    expect(back.placement).toEqual([2, 6]);
    expect(back.disabled).toBe(false);
    expect(back.runOnEdit).toBe(true);
    expect(back.substituteRegex).toBe(1);

    const parsedPreset = parsePresetJson({
      prompts: [
        { identifier: 'main', name: 'Main', role: 'system', content: 'hi' },
        { identifier: 'unused_one', name: 'Unused', role: 'system', content: 'u', extra: { tag: 'x' } },
      ],
      prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
      extensions: {
        custom_ext: { enabled: true },
        regex_scripts: [{ id: 'r1', scriptName: 'R1', findRegex: 'a', replaceString: 'b', placement: [2], runOnEdit: true }],
      },
    });
    expect(parsedPreset.prompts[0].unused).toBeUndefined();
    expect(parsedPreset.prompts[1].unused).toBe(true);
    expect(parsedPreset.prompts[1].extra).toEqual({ tag: 'x' });
    expect(parsedPreset.regexScripts[0].runOnEdit).toBe(true);
    expect(parsedPreset.extensions?.custom_ext).toEqual({ enabled: true });
  });

  it('handles cross-realm DOM nodes and Popup helpers safely', async () => {
    // Plain object mimicking a DOM node created inside a child iframe realm (fails `instanceof Node`)
    const fakeIframeDiv = { nodeType: 1, nodeName: 'DIV', cloneNode: () => ({}) };
    expect(isCrossRealmNode(fakeIframeDiv)).toBe(true);
    expect(isCrossRealmNode({ nodeType: 1, nodeName: 'DIV' })).toBe(false);
    expect(isCrossRealmNode({ foo: 'bar' })).toBe(false);
    expect(POPUP_RESULT.CUSTOM1).toBe(1001);
    expect(POPUP_RESULT.CUSTOM9).toBe(1009);
    expect(typeof Popup.show.confirm).toBe('function');
    expect(typeof Popup.show.input).toBe('function');
    expect(typeof Popup.show.text).toBe('function');
    expect(typeof Popup.show.display).toBe('function');
    expect(Popup.util.isPopupOpen()).toBe(false);
    const inputRes = await Popup.show.input('Title', 'Body', 'defaultVal');
    expect(inputRes).toBe('defaultVal');
    const confirmRes = await new Popup('msg', POPUP_TYPE.CONFIRM).show();
    expect(confirmRes).toBe(POPUP_RESULT.AFFIRMATIVE);
  });

  it('exposes faithful TavernHelper preset, regex, PresetManager, toastr, event isolation, and sync APIs in sandbox-shim', async () => {
    const tp = toTavernPreset(samplePreset);
    const otherPreset = structuredClone(DEFAULT_TAVERN_PRESET);
    otherPreset.prompts.push({
      id: 'other_prompt',
      name: 'Other Module',
      enabled: false,
      role: 'system',
      position: { type: 'relative' },
      content: 'From Other Preset',
    });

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
      globalRegexes: [
        {
          id: 'g-1',
          script_name: 'Global Depth Rule',
          enabled: true,
          find_regex: '/secret/g',
          replace_string: 'REDACTED',
          trim_strings: [],
          source: { user_input: false, ai_output: true, slash_command: false, world_info: false, reasoning: false },
          destination: { display: true, prompt: false },
          run_on_edit: false,
          min_depth: 5,
          max_depth: 10,
        },
      ],
      presetRegexes: (tp.extensions.regex_scripts ?? []) as unknown as Record<string, unknown>[],
      charRegexes: [],
      regexScripts: [
        {
          findRegex: '/secret/g',
          replaceString: 'REDACTED',
          disabled: false,
          placement: [2],
          markdownOnly: true,
          promptOnly: false,
          minDepth: 5,
          maxDepth: 10,
        },
      ],
    });

    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    const shimCode = scriptMatches.map((m) => m[1]).find((s) => s.includes('getPresetNames'));
    expect(shimCode).toBeTruthy();

    const posted: Array<Record<string, unknown>> = [];
    const listeners: Array<(evt: { source: unknown; data: Record<string, unknown> }) => void> = [];
    const parentObj: Record<string, unknown> = {
      postMessage(msg: Record<string, unknown>) {
        posted.push(msg);
        if (msg.type === 'tavern:presetGet') {
          queueMicrotask(() => {
            const found = msg.name === 'Other Preset';
            for (const fn of listeners) {
              fn({
                source: parentObj,
                data: {
                  type: 'tavern:presetGetResponse',
                  requestId: msg.requestId,
                  name: msg.name,
                  found,
                  preset: found ? structuredClone(otherPreset) : null,
                },
              });
            }
          });
        } else if (msg.type === 'tavern:regexGet') {
          queueMicrotask(() => {
            const found = msg.scope === 'character' && msg.targetName === 'OtherChar';
            for (const fn of listeners) {
              fn({
                source: parentObj,
                data: {
                  type: 'tavern:regexGetResponse',
                  requestId: msg.requestId,
                  found,
                  regexes: found
                    ? [
                        {
                          id: 'other-rx',
                          script_name: 'Other Char Regex',
                          enabled: true,
                          find_regex: '/foo/g',
                          replace_string: 'bar',
                          trim_strings: [],
                          source: { user_input: false, ai_output: true, slash_command: false, world_info: false, reasoning: false },
                          destination: { display: true, prompt: false },
                          run_on_edit: false,
                          min_depth: null,
                          max_depth: null,
                        },
                      ]
                    : [],
                },
              });
            }
          });
        } else if (
          msg.type === 'tavern:presetReplace' ||
          msg.type === 'tavern:regexReplace' ||
          msg.type === 'tavern:presetLoad' ||
          msg.type === 'tavern:presetRename' ||
          msg.type === 'tavern:presetDelete'
        ) {
          queueMicrotask(() => {
            for (const fn of listeners) {
              fn({
                source: parentObj,
                data: {
                  type: 'tavern:presetMutationResult',
                  requestId: msg.requestId,
                  ok: true,
                  preset: msg.preset ?? null,
                  regexes: msg.regexes ?? null,
                },
              });
            }
          });
        }
      },
    };
    const sandboxWindow: Record<string, unknown> = {
      parent: parentObj,
      addEventListener(type: string, fn: (evt: { source: unknown; data: Record<string, unknown> }) => void) {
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
      sessionStorage: {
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
    const st = sandboxWindow.SillyTavern as { getContext: () => Record<string, unknown> };
    const toastr = sandboxWindow.toastr as {
      options: Record<string, unknown>;
      info: (msg: string, title?: string) => unknown;
      clear: () => void;
    };

    // 1. Preset names include 'in_use' first; PresetManager omits 'in_use'
    expect(th.getPresetNames()).toEqual(['in_use', 'Test Preset', 'Other Preset']);
    expect(th.getLoadedPresetName()).toBe('Test Preset');
    expect(parentObj.TavernHelper).toBe(th);
    expect((th as unknown as { default_preset: { prompts: unknown[] } }).default_preset.prompts.length).toBeGreaterThanOrEqual(12);

    // 2. Sync getPreset on uncached non-active preset throws instead of returning empty shell;
    //    async updatePresetWith fetches real preset first and never wipes it
    expect(() => th.getPreset('Other Preset')).toThrow(/not yet cached/i);
    const updatedOther = (await th.updatePresetWith('Other Preset', (cur: { prompts: Array<{ id: string; enabled: boolean }> }) => {
      const target = cur.prompts.find((x) => x.id === 'other_prompt');
      if (target) target.enabled = true;
      return cur;
    })) as { prompts: Array<{ id: string; enabled: boolean }> };
    expect(updatedOther.prompts.find((x) => x.id === 'other_prompt')?.enabled).toBe(true);
    expect(updatedOther.prompts.length).toBeGreaterThanOrEqual(13);

    // 3. Cross-character updateTavernRegexesWith fetches target character regexes instead of overwriting with current char
    const otherCharRx = (await th.updateTavernRegexesWith(
      (list: Array<{ script_name: string; enabled: boolean }>) => list.map((r) => ({ ...r, enabled: false })),
      { type: 'character', name: 'OtherChar' },
    )) as Array<{ script_name: string; enabled: boolean }>;
    expect(otherCharRx).toHaveLength(1);
    expect(otherCharRx[0].script_name).toBe('Other Char Regex');
    expect(otherCharRx[0].enabled).toBe(false);

    // 4. Legacy replaceTavernRegexes with scope:'global' preserves items without deprecated scope field
    await th.replaceTavernRegexes(
      [
        {
          id: 'g-new',
          script_name: 'NoScopeField',
          enabled: true,
          find_regex: '/hello/g',
          replace_string: 'world',
          trim_strings: [],
          source: { user_input: false, ai_output: true, slash_command: false, world_info: false, reasoning: false },
          destination: { display: true, prompt: false },
          run_on_edit: false,
          min_depth: null,
          max_depth: null,
        },
      ],
      { scope: 'global' },
    );
    expect((th.getTavernRegexes({ type: 'global' }) as Array<{ script_name: string }>)[0].script_name).toBe('NoScopeField');

    // 5. formatAsTavernRegexedString dynamically uses updated regexes and respects omitted depth
    expect(th.formatAsTavernRegexedString('hello {{user}}', 'ai_output', 'display')).toBe('world {{user}}');

    // 6. PresetManager parity & SillyTavern.getContext() fields
    const stCtx = st.getContext();
    expect(stCtx.mainApi).toBe('openai');
    expect(typeof stCtx.saveSettingsDebounced).toBe('function');
    expect(typeof stCtx.substituteParams).toBe('function');
    const mgr = (stCtx.getPresetManager as (api: string) => Record<string, (...a: unknown[]) => unknown>)('openai');
    expect(mgr.getAllPresets()).toEqual(['Test Preset', 'Other Preset']);
    expect(mgr.findPreset('Other Preset')).toBe(1);
    expect(mgr.getSelectedPreset()).toBe(0);
    expect(mgr.getCompletionPresetByName('NonExistent')).toBeUndefined();
    expect(mgr.readPresetExtensionField({ path: 'my_panel_config.theme' })).toBe('neon');

    // 7. Scoped eventClearAll isolates sibling scripts
    const cbA = (sandboxWindow.__tavernScriptCallbacks as (o: string, id: string) => Record<string, (...a: unknown[]) => unknown>)('A', 'script-a');
    const cbB = (sandboxWindow.__tavernScriptCallbacks as (o: string, id: string) => Record<string, (...a: unknown[]) => unknown>)('B', 'script-b');
    let hitsA = 0;
    let hitsB = 0;
    cbA.eventOn('CUSTOM_PING', () => { hitsA++; });
    cbB.eventOn('CUSTOM_PING', () => { hitsB++; });
    cbA.eventClearAll();
    await th.eventEmit('CUSTOM_PING');
    expect(hitsA).toBe(0);
    expect(hitsB).toBe(1);

    // 8. toastr.options & 2-arg call emit tavern:toast
    toastr.options.timeOut = 2000;
    toastr.info('Saved!', 'Preset');
    expect(posted.some((m) => m.type === 'tavern:toast' && m.level === 'info' && m.title === 'Preset' && m.text === 'Saved!')).toBe(true);

    // 9. Script buttons 2-arg overload + getScriptInfo/replaceScriptInfo + getAllEnabledScriptButtons shape
    const btns = th.replaceScriptButtons('script-a', [{ name: 'Open', visible: true }]) as Array<{ name: string }>;
    expect(btns).toEqual([{ name: 'Open', visible: true }]);
    const allBtns = th.getAllEnabledScriptButtons() as Record<string, Array<{ button_id: string; button_name: string }>>;
    expect(allBtns['script-a']).toEqual([{ button_id: 'script_button::script-a::Open', button_name: 'Open' }]);
    th.replaceScriptInfo('info-v2', 'script-a');
    expect(th.getScriptInfo('script-a')).toBe('info-v2');
  });

  it('guards P0-2/P1-1/P1-2/P1-4/P1-6/P1-8 when parentProxy + parent jQuery is active', async () => {
    const tp = toTavernPreset(samplePreset);
    const html = buildSandboxedSrcDoc('<div></div>', {
      widgetId: 'w-proxy-test',
      cardId: 'card-a',
      charName: 'CharA',
      userName: 'UserA',
      statData: {},
      helperRuntime: true,
      presetNames: ['Test Preset'],
      activePresetName: 'Test Preset',
      activePresetData: tp as unknown as Record<string, unknown>,
      globalRegexes: [],
      presetRegexes: [],
      charRegexes: [],
    });
    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    const shimCode = scriptMatches.map((m) => m[1]).find((s) => s.includes('getPresetNames'));
    expect(shimCode).toBeTruthy();

    const posted: Array<Record<string, unknown>> = [];
    const listeners: Array<(evt: { source: unknown; data: Record<string, unknown> }) => void> = [];
    const pagehideListeners: Array<() => void> = [];
    const rootJQuerySingleton = { isRootSingleton: true };
    const parentJQueryFn = Object.assign(
      function (sel: unknown) {
        if (typeof sel === 'function') return rootJQuerySingleton;
        return {
          jquery: '3.7.1',
          each(cb: (this: unknown) => void) {
            cb.call({ nodeType: 1, setAttribute() {} });
            return this;
          },
        };
      },
      { fn: { jquery: '3.7.1', append() { return this; }, ready(fn: () => void) { fn(); return this; } } },
    );
    class FakePopup {
      static show = { confirm: () => 'confirmed' };
      static util = { isPopupOpen: () => false };
      arg: unknown;
      constructor(arg: unknown) { this.arg = arg; }
    }
    const parentObj: Record<string, unknown> = {
      $: parentJQueryFn,
      jQuery: parentJQueryFn,
      Popup: FakePopup,
      document: {
        createElement: () => ({ nodeType: 1, setAttribute() {} }),
        createElementNS: () => ({ nodeType: 1, setAttribute() {} }),
        querySelectorAll: () => [],
      },
      postMessage(msg: Record<string, unknown>) {
        posted.push(msg);
      },
    };
    const sandboxWindow: Record<string, unknown> = {
      parent: parentObj,
      addEventListener(type: string, fn: (...args: unknown[]) => void) {
        if (type === 'message') listeners.push(fn as (evt: { source: unknown; data: Record<string, unknown> }) => void);
        if (type === 'pagehide') pagehideListeners.push(fn as () => void);
      },
      removeEventListener() {},
      dispatchEvent() {},
      setTimeout,
      clearTimeout,
      console,
      URL,
      Map,
      WeakMap,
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
      localStorage: { getItem: () => null, setItem() {}, removeItem() {}, clear() {}, key: () => null, length: 0 },
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {}, clear() {}, key: () => null, length: 0 },
      document: {
        readyState: 'complete',
        addEventListener() {},
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementById: () => null,
        createElement: () => ({ nodeType: 1, style: {}, setAttribute() {}, appendChild() {} }),
        createElementNS: () => ({ nodeType: 1, style: {}, setAttribute() {}, appendChild() {} }),
        body: { appendChild() {} },
        head: { appendChild() {} },
      },
      MutationObserver: class { observe() {} disconnect() {} },
    };
    sandboxWindow.window = sandboxWindow;
    sandboxWindow.globalThis = sandboxWindow;
    sandboxWindow.self = sandboxWindow;

    const ctx = vm.createContext(sandboxWindow);
    vm.runInContext(shimCode!, ctx);

    // P0-2: window.parent is proxied, yet evt.source === parentObj (real HOST_PARENT) MUST still be accepted
    expect(sandboxWindow.parent).not.toBe(parentObj);
    const th = sandboxWindow.TavernHelper as Record<string, (...args: unknown[]) => unknown>;
    let buttonClicked = 0;
    th.eventOn('script_button::s1::Go', () => { buttonClicked++; });
    for (const fn of listeners) {
      fn({ source: parentObj, data: { type: 'tavern:scriptButtonClick', scriptId: 's1', buttonName: 'Go' } });
    }
    expect(buttonClicked).toBe(1);

    // P0-2: prepareGeneration must reply instead of hanging 195s
    for (const fn of listeners) {
      fn({ source: parentObj, data: { type: 'tavern:prepareGeneration', requestId: 'prep-1', userText: 'hi', emitHostEvents: false } });
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(posted.some((m) => m.type === 'tavern:prepareGenerationResult' && m.requestId === 'prep-1')).toBe(true);

    // P1-1: parentProxy preserves constructor + static properties on window.parent.Popup
    const proxiedParent = sandboxWindow.parent as { Popup: typeof FakePopup };
    expect(proxiedParent.Popup.show.confirm()).toBe('confirmed');
    expect(new proxiedParent.Popup('ok').arg).toBe('ok');

    // P1-8: $(readyFn) does not mutate rootjQuerySingleton prototype
    const jq = sandboxWindow.$ as (sel: unknown) => unknown;
    const origProto = Object.getPrototypeOf(rootJQuerySingleton);
    jq(() => {});
    expect(Object.getPrototypeOf(rootJQuerySingleton)).toBe(origProto);

    // P1-2: tavern:cardSync updates CHAR and statWriteScope().cardId
    for (const fn of listeners) {
      fn({ source: parentObj, data: { type: 'tavern:cardSync', cardId: 'card-b', charName: 'CharB', charData: { name: 'CharB' } } });
    }
    expect(th.getCurrentCharacterName()).toBe('CharB');

    // P1-6: tavern:presetSync with activePresetData: null clears 'in_use'
    for (const fn of listeners) {
      fn({ source: parentObj, data: { type: 'tavern:presetSync', activePresetName: '', activePresetData: null } });
    }
    expect(() => th.getPreset('in_use')).toThrow(/No active preset loaded/);

    // P1-4: pagehide cleans HOST_PARENT.TavernHelper when last runtime unloads
    expect(parentObj.TavernHelper).toBe(th);
    for (const fn of pagehideListeners) fn();
    expect(parentObj.TavernHelper).toBeUndefined();
  });

  it('guards P1-7 in fromTavernPreset (canonical temperature priority, extension key deletion, script content backfill)', () => {
    // 1. Canonical temperature wins over stale temp_openai
    const updatedTemp = fromTavernPreset(
      { temperature: 0.42, temp_openai: 0.85 } as unknown as Record<string, unknown>,
      samplePreset,
    );
    expect(updatedTemp.samplingMeta.temperature).toBe(0.42);

    // 2. Explicitly deleting a key from extensions removes it instead of resurrecting from base
    const tp = toTavernPreset(samplePreset);
    delete tp.extensions.my_panel_config;
    const afterDelete = fromTavernPreset(tp as unknown as Record<string, unknown>, samplePreset);
    expect(afterDelete.extensions?.my_panel_config).toBeUndefined();

    // 3. Appending a new helper script with content while existing script has content: '' stub preserves base content
    const tp2 = toTavernPreset(samplePreset);
    tp2.extensions.tavern_helper?.scripts.push({
      id: 'helper-2',
      type: 'script',
      name: 'New Helper',
      enabled: true,
      content: 'console.log("new");',
    });
    const afterAddScript = fromTavernPreset(tp2 as unknown as Record<string, unknown>, samplePreset);
    expect(afterAddScript.tavernHelperScripts).toHaveLength(2);
    expect(afterAddScript.tavernHelperScripts?.[0].content).toBe('console.log("hi");');
    expect(afterAddScript.tavernHelperScripts?.[1].content).toBe('console.log("new");');
  });

  it('guards B2/B4/M1/M2/M3/M5/M6/m1/m2/m3 regressions in Core parsers and compat converters', async () => {
    const { compilePreset } = await import('../src/core/preset-parser.js');
    const { applyRegexScripts } = await import('../src/core/regex-engine.js');
    const { defaultTavernPresetSettings, convertTavernRegexList } = await import('../src/core/tavern-helper-compat.js');

    // B2: toggle enabled=false, clear scripts=[], and clone via fallbackHelperScripts
    const tpToggle = toTavernPreset(samplePreset);
    tpToggle.extensions.tavern_helper!.scripts[0].enabled = false;
    const toggled = fromTavernPreset(tpToggle as unknown as Record<string, unknown>, samplePreset);
    expect(toggled.tavernHelperScripts).toHaveLength(1);
    expect(toggled.tavernHelperScripts?.[0].enabled).toBe(false);
    expect(toggled.tavernHelperScripts?.[0].content).toBe('console.log("hi");');

    const tpClear = toTavernPreset(samplePreset);
    tpClear.extensions.tavern_helper!.scripts = [];
    const cleared = fromTavernPreset(tpClear as unknown as Record<string, unknown>, samplePreset);
    expect(cleared.tavernHelperScripts).toEqual([]);

    const tpClone = toTavernPreset(samplePreset);
    const cloned = fromTavernPreset(tpClone as unknown as Record<string, unknown>, undefined, {
      name: 'Cloned Preset',
      fallbackHelperScripts: samplePreset.tavernHelperScripts,
    });
    expect(cloned.tavernHelperScripts?.[0].content).toBe('console.log("hi");');

    // External direct script import still rejects empty content
    expect(() =>
      parseHelperScriptImportJson({ type: 'script', name: 'Empty', content: '', enabled: true }),
    ).toThrow('没有有效的酒馆助手脚本');

    // B4: legacy regex without id and placement: [] wildcard round-trips losslessly
    const legacyRx: RegexScript = {
      scriptName: 'Legacy Wildcard',
      findRegex: '/foo/g',
      replaceString: 'bar',
      disabled: false,
      placement: [],
      markdownOnly: true,
      promptOnly: false,
      minDepth: null,
      maxDepth: null,
      substituteRegex: 1,
    };
    const tr = toTavernRegex(legacyRx, 0);
    expect(tr.id).toBe('regex-0');
    const [restoredLegacy] = convertTavernRegexList([tr], [legacyRx]);
    expect(restoredLegacy.id).toBeUndefined();
    expect(restoredLegacy.substituteRegex).toBe(1);
    expect(restoredLegacy.strictPlacement).toBeUndefined();
    expect(applyRegexScripts('foo', [restoredLegacy], { placement: 2, target: 'display', depth: 0 })).toBe('bar');

    // Partial TavernRegex update without `source` inherits fallback.placement
    const partialRestored = fromTavernRegex(
      { id: 'rx-1', enabled: false } as unknown as Record<string, unknown>,
      samplePreset.regexScripts[0],
    );
    expect(partialRestored.placement).toEqual([2, 6]);
    expect(partialRestored.strictPlacement).toBeUndefined();

    // M1: same-ms preset creation produces unique IDs
    const createdA = fromTavernPreset({ settings: {} } as Record<string, unknown>, undefined, { name: 'A' });
    const createdB = fromTavernPreset({ settings: {} } as Record<string, unknown>, undefined, { name: 'B' });
    expect(createdA.id).not.toBe(createdB.id);

    // M2: compilePreset skips unused prompts even if enabled is true
    const splitBrainPreset: Preset = {
      ...samplePreset,
      prompts: [
        ...samplePreset.prompts.slice(0, 2),
        { ...samplePreset.prompts[3], enabled: true, unused: true },
      ],
    };
    const compiled = compilePreset(splitBrainPreset, { userName: 'U', charName: 'C', vars: {} });
    expect(compiled.staticText).not.toContain('Dormant template');
    expect(compiled.postHistoryText).not.toContain('Dormant template');

    // M3: numOr and namesBehaviorToPrefix reject null / "" / whitespace / boolean
    const coerced = defaultTavernPresetSettings({
      seed: null,
      temperature: '',
      openai_max_context: '   ',
      top_p: false,
      names_behavior: null,
    });
    expect(coerced.seed).toBe(-1);
    expect(coerced.temperature).toBe(1);
    expect(coerced.max_context).toBe(200000);
    expect(coerced.top_p).toBe(1);
    expect(coerced.character_name_prefix).toBe('none');

    // M5: null array items do not throw TypeError
    expect(() =>
      parsePresetJson({
        prompts: [null, { identifier: 'main', name: 'Main', role: 'system', content: 'ok' }],
        prompt_order: [null, { character_id: 100001, order: [null, { identifier: 'main', enabled: true }] }],
        extensions: { regex_scripts: [null] },
      }),
    ).not.toThrow();
    expect(() =>
      fromTavernPreset({
        prompts: [null] as unknown as [],
        prompts_unused: [null] as unknown as [],
        extensions: { regex_scripts: [null] as unknown as [] },
      } as Record<string, unknown>),
    ).not.toThrow();

    // M6: parsePresetJson preserves info/data on helper scripts and tuple tavern_helper variables
    const importedTuplePreset = parsePresetJson({
      prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'hi' }],
      extensions: {
        tavern_helper: [
          ['scripts', [{ id: 's1', name: 'S1', content: 'x()', info: 'script-info', data: { k: 42 }, button: { buttons: [{ name: 'Run' }] } }]],
          ['variables', { mode: 'turbo' }],
        ],
      },
    });
    expect(importedTuplePreset.tavernHelperScripts?.[0].info).toBe('script-info');
    expect(importedTuplePreset.tavernHelperScripts?.[0].data).toEqual({ k: 42 });
    expect(importedTuplePreset.tavernHelperScripts?.[0].button?.enabled).toBe(true);
    expect((importedTuplePreset.extensions?.tavern_helper as Record<string, unknown>)?.variables).toEqual({ mode: 'turbo' });

    // m1: custom marker: true survives round-trip
    const markerPreset: Preset = {
      ...samplePreset,
      prompts: [
        {
          identifier: 'custom_marker',
          name: 'Custom Marker',
          role: 'system',
          content: '',
          enabled: true,
          marker: true,
          injectionPosition: 0,
          injectionDepth: 4,
          injectionOrder: 100,
          isSectionHeader: false,
        },
      ],
    };
    const roundTrippedMarker = fromTavernPreset(
      toTavernPreset(markerPreset) as unknown as Record<string, unknown>,
      markerPreset,
    );
    expect(roundTrippedMarker.prompts[0].marker).toBe(true);

    // m2: isHelperScriptImportJson rejects standalone prompt / lorebook entries
    expect(
      isHelperScriptImportJson({ identifier: 'main', role: 'system', name: 'Main', content: 'hi', enabled: true }),
    ).toBe(false);
    expect(
      isHelperScriptImportJson({ uid: 1, keys: ['dragon'], name: 'Dragon', content: 'lore', enabled: true }),
    ).toBe(false);

    // m3: updating canonical keys cleans stale legacy aliases in samplingMeta
    const withStaleMeta: Preset = {
      ...samplePreset,
      samplingMeta: {
        ...samplePreset.samplingMeta,
        temp_openai: 0.99,
        allow_sending_images: 'high',
      },
    };
    const cleaned = fromTavernPreset(
      { temperature: 0.5, image_inlining: false } as unknown as Record<string, unknown>,
      withStaleMeta,
    );
    expect(cleaned.samplingMeta.temperature).toBe(0.5);
    expect(cleaned.samplingMeta.temp_openai).toBeUndefined();
    expect(cleaned.samplingMeta.image_inlining).toBe(false);
    expect(cleaned.samplingMeta.allow_sending_images).toBeUndefined();
    expect(defaultTavernPresetSettings(cleaned.samplingMeta).allow_sending_images).toBe('disabled');
  });
});
