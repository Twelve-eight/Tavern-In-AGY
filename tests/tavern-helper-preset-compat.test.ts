import { describe, expect, it } from 'vitest';
import {
  convertTavernRegexList,
  defaultTavernPresetSettings,
  fromTavernPreset,
  fromTavernRegex,
  isHelperScriptImportJson,
  isPresetNormalPrompt,
  isPresetPlaceholderPrompt,
  isPresetSystemPrompt,
  parseHelperScriptImportJson,
  parseRegexPlacement,
  toTavernPreset,
  toTavernRegex,
} from '../src/core/tavern-helper-compat.js';
import { parseCharacterCardJson } from '../src/core/card-parser.js';
import { compilePreset, parsePresetJson } from '../src/core/preset-parser.js';
import { applyRegexScripts } from '../src/core/regex-engine.js';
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

  it('guards B2/B4/M1/M2/M3/M5/M6/m1/m2/m3 regressions in Core parsers and compat converters', () => {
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

  it('guards R2 Core regressions (Blocker-1, Major-1, Major-2, Minor-1, Minor-3)', () => {
    // Blocker-1 (CE-1A): synthetic positional `script-0` must NOT hijack another preset's script during backfill
    const presetAScript = { id: 'script-0', name: 'Alpha Panel', enabled: true, content: '/*ALPHA_CODE*/' };
    const presetBScript = { id: 'script-0', name: 'Beta Panel', enabled: true, content: '/*BETA_CODE*/' };
    const explicitScript = { id: 'explicit-uuid-1', name: 'Old Explicit', enabled: true, content: '/*EXPLICIT*/' };

    const clonedBeta = fromTavernPreset(
      {
        settings: {},
        prompts: [],
        extensions: {
          tavern_helper: {
            scripts: [
              // Same synthetic id `script-0`, matches Beta Panel by exact (id && name) pair despite Alpha being first
              { id: 'script-0', type: 'script', name: 'Beta Panel', enabled: true, content: '' },
              // Renamed synthetic id `script-0#2` must NOT fall back by synthetic id to Alpha or Beta
              { id: 'script-0#2', type: 'script', name: 'Unrelated Renamed', enabled: true, content: '' },
              // Non-synthetic explicit id still backfills even when display name changes
              { id: 'explicit-uuid-1', type: 'script', name: 'New Explicit Name', enabled: true, content: '' },
            ],
            variables: {},
          },
        },
      } as Record<string, unknown>,
      undefined,
      {
        name: 'BetaClone',
        fallbackHelperScripts: [presetAScript, presetBScript, explicitScript],
      },
    );
    expect(clonedBeta.tavernHelperScripts?.[0].content).toBe('/*BETA_CODE*/');
    expect(clonedBeta.tavernHelperScripts?.[1].content).toBe('');
    expect(clonedBeta.tavernHelperScripts?.[2].content).toBe('/*EXPLICIT*/');

    // Ambiguous duplicate names with different contents must NOT guess wrong content
    const ambiguousBackfill = fromTavernPreset(
      {
        settings: {},
        prompts: [],
        extensions: {
          tavern_helper: {
            scripts: [{ type: 'script', name: 'SharedName', enabled: true, content: '' }],
            variables: {},
          },
        },
      } as Record<string, unknown>,
      undefined,
      {
        name: 'AmbiguousClone',
        fallbackHelperScripts: [
          { name: 'SharedName', enabled: true, content: '/*ONE*/' },
          { name: 'SharedName', enabled: true, content: '/*TWO*/' },
        ],
      },
    );
    expect(ambiguousBackfill.tavernHelperScripts?.[0].content).toBe('');

    // toTavernPreset includeHelperScriptContents option
    expect(toTavernPreset(samplePreset).extensions.tavern_helper?.scripts[0].content).toBe('');
    expect(
      toTavernPreset(samplePreset, { includeHelperScriptContents: true }).extensions.tavern_helper?.scripts[0].content,
    ).toBe('console.log("hi");');

    // Major-1 (CE-2): newly inserted un-ID'd regex with all source.* = false must NOT inherit legacy wildcard from displaced slot 0
    const legacySlot0: RegexScript = {
      scriptName: 'LegacyNoId',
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
    const newUnIddRule = {
      script_name: 'NewDisabledSource',
      enabled: true,
      find_regex: '/foo/g',
      replace_string: 'HIJACKED',
      trim_strings: [],
      source: { user_input: false, ai_output: false, slash_command: false, world_info: false, reasoning: false },
      destination: { display: true, prompt: false },
      run_on_edit: false,
      min_depth: null,
      max_depth: null,
    };
    const shiftedLegacy = toTavernRegex(legacySlot0, 0);
    const convertedList = convertTavernRegexList([newUnIddRule, shiftedLegacy], [legacySlot0]);
    expect(convertedList[0].strictPlacement).toBe(true);
    expect(convertedList[0].substituteRegex).toBe(0);
    expect(applyRegexScripts('foo', [convertedList[0]], { placement: 2, target: 'display', depth: 0 })).toBe('foo');
    // Displaced legacy rule with explicit round-tripped synthetic id `regex-0` still preserves legacy wildcard & substituteRegex
    expect(convertedList[1].id).toBeUndefined();
    expect(convertedList[1].strictPlacement).toBeUndefined();
    expect(convertedList[1].substituteRegex).toBe(1);
    expect(applyRegexScripts('foo', [convertedList[1]], { placement: 2, target: 'display', depth: 0 })).toBe('bar');

    // Un-ID'd in-place match only succeeds when BOTH findRegex and scriptName match
    const [sameRuleMatch] = convertTavernRegexList(
      [{ script_name: 'LegacyNoId', find_regex: '/foo/g', replace_string: 'baz', enabled: true, source: { user_input: false, ai_output: false, slash_command: false, world_info: false, reasoning: false }, destination: { display: true, prompt: false } }],
      [legacySlot0],
    );
    expect(sameRuleMatch.strictPlacement).toBeUndefined();
    expect(sameRuleMatch.substituteRegex).toBe(1);

    // Major-2 (CE-4A): fromTavernPreset supports tuple-format tavern_helper AND TavernHelper alias
    const tupleParsed = fromTavernPreset({
      prompts: [],
      extensions: {
        tavern_helper: [
          ['scripts', [{ id: 's1', name: 'S1', content: 'x()' }]],
          ['variables', { k: 1 }],
        ],
      },
    } as Record<string, unknown>);
    expect(tupleParsed.tavernHelperScripts).toHaveLength(1);
    expect(tupleParsed.tavernHelperScripts?.[0]).toMatchObject({ id: 's1', name: 'S1', content: 'x()', enabled: true });
    expect(tupleParsed.extensions?.tavern_helper).toEqual({ variables: { k: 1 } });
    const tupleRoundTripped = toTavernPreset(tupleParsed, { includeHelperScriptContents: true });
    expect(tupleRoundTripped.extensions.tavern_helper?.variables).toEqual({ k: 1 });
    expect(tupleRoundTripped.extensions.tavern_helper?.scripts[0].content).toBe('x()');

    const aliasParsed = fromTavernPreset({
      prompts: [],
      extensions: {
        TavernHelper: [
          ['scripts', [{ id: 's2', name: 'S2', content: 'y()' }]],
          ['variables', { aliasVar: true }],
        ],
      },
    } as Record<string, unknown>);
    expect(aliasParsed.tavernHelperScripts?.[0].id).toBe('s2');
    expect(aliasParsed.extensions?.tavern_helper).toEqual({ variables: { aliasVar: true } });
    expect(aliasParsed.extensions?.TavernHelper).toBeUndefined();

    // Major-2 (CE-4B): un-ID'd preset script stays `id: undefined` across round-trip (no Date.now() ID)
    const unIdPreset: Preset = {
      ...samplePreset,
      tavernHelperScripts: [{ name: 'NoIdScript', content: 'console.log(1);', enabled: true }],
    };
    const unIdRoundTrip = fromTavernPreset(
      toTavernPreset(unIdPreset) as unknown as Record<string, unknown>,
      unIdPreset,
    );
    expect(unIdRoundTrip.tavernHelperScripts).toEqual([{ name: 'NoIdScript', content: 'console.log(1);', enabled: true }]);
    expect(unIdRoundTrip.tavernHelperScripts?.[0].id).toBeUndefined();

    // Minor-1 (CE-5): parseCharacterCardJson preserves runOnEdit
    const card = parseCharacterCardJson({
      data: {
        name: 'Alice',
        extensions: {
          regex_scripts: [
            { id: 'c1', scriptName: 'CardRxOn', findRegex: 'a', replaceString: 'b', placement: [2, 'bad', null, false, '', 1.5, '3'], runOnEdit: true },
            { id: 'c2', scriptName: 'CardRxOff', findRegex: 'a', replaceString: 'b', placement: [2], runOnEdit: false },
            { id: 'c3', scriptName: 'CardRxUndef', findRegex: 'a', replaceString: 'b', placement: [2] },
          ],
        },
      },
    });
    expect(card.regexScripts?.[0].runOnEdit).toBe(true);
    expect(card.regexScripts?.[0].placement).toEqual([2, 3]);
    expect(card.regexScripts?.[1].runOnEdit).toBe(false);
    expect(card.regexScripts?.[2].runOnEdit).toBeUndefined();

    // Minor-3: placement filters non-finite / non-integer values across all parsers
    expect(parseRegexPlacement([1, '2', null, undefined, false, true, '', '   ', 'bad', 1.5, NaN, Infinity])).toEqual([1, 2]);
    const presetCleanPlacement = parsePresetJson({
      prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'hi' }],
      extensions: {
        regex_scripts: [{ scriptName: 'P', findRegex: 'a', replaceString: 'b', placement: [2, 'bad', null, 3.7, '6'] }],
      },
    });
    expect(presetCleanPlacement.regexScripts[0].placement).toEqual([2, 6]);
    const nativeCleanPlacement = fromTavernRegex({
      scriptName: 'Native',
      findRegex: 'a',
      replaceString: 'b',
      placement: [1, 'bad', null, false, 5.2, '5'],
    });
    expect(nativeCleanPlacement.placement).toEqual([1, 5]);

    // Minor-3: fromTavernRegex empty script_name falls back to fallback?.scriptName || `未命名-${id}` || 'Unnamed Regex'
    expect(fromTavernRegex({ id: 'abc', script_name: '', find_regex: 'a', replace_string: 'b' }).scriptName).toBe('未命名-abc');
    expect(fromTavernRegex({ script_name: '', find_regex: 'a', replace_string: 'b' }).scriptName).toBe('Unnamed Regex');
    expect(
      fromTavernRegex({ id: 'rx-1', script_name: '', find_regex: 'a', replace_string: 'b' }, samplePreset.regexScripts[0]).scriptName,
    ).toBe('Hide Thinking');

    // Minor-3: fromTavernPreset skips empty character_id 100001 prompt_order (parity with parsePresetJson)
    const emptyDefaultOrder = fromTavernPreset({
      prompts: [
        { identifier: 'main', name: 'Main', role: 'system', content: 'hi' },
        { identifier: 'extra', name: 'Extra', role: 'system', content: 'ok' },
      ],
      prompt_order: [
        { character_id: 100001, order: [] },
        { character_id: 100000, order: [{ identifier: 'main', enabled: true }] },
      ],
    } as Record<string, unknown>);
    expect(emptyDefaultOrder.prompts[0].identifier).toBe('main');
    expect(emptyDefaultOrder.prompts[0].unused).toBeUndefined();
    expect(emptyDefaultOrder.prompts[1].identifier).toBe('extra');
    expect(emptyDefaultOrder.prompts[1].unused).toBe(true);
  });
});
