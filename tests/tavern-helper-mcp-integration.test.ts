import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { routeAppToolCalls } from './helpers/mcp-client.js';
import { applyRegexScripts } from '../src/core/regex-engine.js';
import { TavernStorage } from '../src/core/storage.js';

describe('TavernHelper MCP actions end-to-end integration', () => {
  const uri = 'ui://story-studio/app.html';
  let client: Client;
  let serverModule: typeof import('../src/agy/mcp-server.js');
  let dataDir: string;

  beforeEach(async () => {
    vi.resetModules();
    const tmpRoot = fs.existsSync('G:\\tmp') ? 'G:\\tmp' : os.tmpdir();
    dataDir = fs.mkdtempSync(path.join(tmpRoot, 'tavern-helper-mcp-'));
    vi.stubEnv('TAVERN_DATA_DIR', dataDir);
    vi.stubEnv('TAVERN_APP_HTML', fileURLToPath(new URL('../src/ui/index.html', import.meta.url)));
    serverModule = await import('../src/agy/mcp-server.js');
    client = new Client({ name: 'tavern-helper-mcp-integration', version: '1' });
    const [host, app] = InMemoryTransport.createLinkedPair();
    await serverModule.server.connect(host);
    await client.connect(app);
    routeAppToolCalls(client);
  });

  afterEach(async () => {
    await client?.close();
    await serverModule?.server.close();
    vi.unstubAllEnvs();
    if (dataDir) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError, `Expected ${name} to succeed, got: ${JSON.stringify(result.content)}`).not.toBe(true);
    return result.structuredContent as Record<string, any>;
  }

  async function callRaw(name: string, args: Record<string, unknown> = {}) {
    return client.callTool({ name, arguments: args });
  }

  async function readResourceDomains(): Promise<string[]> {
    const listed = await client.listResources();
    const res = listed.resources.find((r) => r.uri === uri) as Record<string, any> | undefined;
    return (res?._meta?.ui?.csp?.resourceDomains as string[]) ?? [];
  }

  it('supports allowHostDomHelperMount config toggle with default false', async () => {
    const boot = await call('story_app_update_config', {});
    expect(boot.config.allowHostDomHelperMount).toBe(false);

    const enabled = await call('story_app_update_config', { allowHostDomHelperMount: true });
    expect(enabled.config.allowHostDomHelperMount).toBe(true);

    const disabled = await call('story_app_update_config', { allowHostDomHelperMount: false });
    expect(disabled.config.allowHostDomHelperMount).toBe(false);
  });

  it('imports, toggles, and deletes global helper scripts (BOM, dedupe, distinct explicit id, index-only, synthetic CE-6, uploadId, CSP)', async () => {
    // UTF-8 BOM + duplicate ID in same batch -> net imported count is 2, not 3
    const bomPayload = '\uFEFF' + JSON.stringify([
      { id: 'gh-1', type: 'script', name: 'Global One', enabled: true, content: 'console.log("https://alpha-cdn.example/a.js");' },
      { id: 'gh-1', type: 'script', name: 'Global One', enabled: true, content: 'console.log("https://alpha-cdn.example/b.js");' },
      { id: 'gh-2', type: 'script', name: 'Global Two', enabled: true, content: 'console.log("two");' },
    ]);
    const imp = await call('story_app_import_helper_script', {
      filename: 'global-pack.json',
      jsonText: bomPayload,
      mode: 'replace',
    });
    expect(imp.importedCount).toBe(2);
    expect(imp.addedCount).toBe(2);
    expect(imp.globalHelperScripts).toHaveLength(2);
    expect(await readResourceDomains()).toContain('https://alpha-cdn.example');

    // Minor-3: append mode with explicit distinct id sharing same display name must NOT overwrite existing script
    const sameNameDiffId = await call('story_app_import_helper_script', {
      filename: 'same-name.json',
      jsonText: JSON.stringify({
        id: 'gh-distinct',
        type: 'script',
        name: 'Global Two',
        enabled: true,
        content: 'console.log("distinct");',
      }),
      mode: 'append',
    });
    expect(sameNameDiffId.globalHelperScripts.map((s: any) => s.id)).toEqual(['gh-1', 'gh-2', 'gh-distinct']);

    // Empty-content standalone script import must be rejected
    const emptyErr = await callRaw('story_app_import_helper_script', {
      filename: 'empty.json',
      jsonText: JSON.stringify({ type: 'script', name: 'Empty', content: '', enabled: true }),
    });
    expect(emptyErr.isError).toBe(true);

    // M7: same id, same length, same 70-char prefix & suffix, different middle origin -> SHA-256 updates CSP
    const pad = 'x'.repeat(70);
    const sameLenA = `/*${pad}*/ const u = "https://cdn-aaa.example/lib.js"; /*${pad}*/`;
    const sameLenB = `/*${pad}*/ const u = "https://cdn-bbb.example/lib.js"; /*${pad}*/`;
    expect(sameLenA.length).toBe(sameLenB.length);

    // Also exercise uploadId path on story_app_import_helper_script
    const upPayload = JSON.stringify({ id: 'gh-cdn', type: 'script', name: 'CDN', enabled: true, content: sameLenA });
    await call('story_app_upload_chunk', { uploadId: 'gh-up-1', chunkIndex: 0, totalChunks: 1, data: upPayload });
    await call('story_app_import_helper_script', {
      filename: 'cdn-a.json',
      uploadId: 'gh-up-1',
      mode: 'append',
    });
    expect(await readResourceDomains()).toContain('https://cdn-aaa.example');

    await call('story_app_import_helper_script', {
      filename: 'cdn-b.json',
      jsonText: JSON.stringify({ id: 'gh-cdn', type: 'script', name: 'CDN', enabled: true, content: sameLenB }),
      mode: 'append',
    });
    expect(await readResourceDomains()).toContain('https://cdn-bbb.example');

    // Reject float / negative / out-of-range index and unknown id on toggle & delete
    expect((await callRaw('story_app_toggle_global_helper', { index: 0.5, enabled: false })).isError).toBe(true);
    expect((await callRaw('story_app_toggle_global_helper', { index: -1, enabled: false })).isError).toBe(true);
    expect((await callRaw('story_app_toggle_global_helper', { index: 99, enabled: false })).isError).toBe(true);
    expect((await callRaw('story_app_toggle_global_helper', { id: 'missing-id', index: 0, enabled: false })).isError).toBe(true);

    expect((await callRaw('story_app_delete_global_helper', { index: 0.5 })).isError).toBe(true);
    expect((await callRaw('story_app_delete_global_helper', { index: 99 })).isError).toBe(true);
    expect((await callRaw('story_app_delete_global_helper', { id: 'missing-id', index: 0 })).isError).toBe(true);

    // Toggle by id (ignores stale index) and delete by id
    const toggledById = await call('story_app_toggle_global_helper', { id: 'gh-2', index: 0, enabled: false });
    expect(toggledById.globalHelperScripts.find((s: any) => s.id === 'gh-2').enabled).toBe(false);
    expect(toggledById.globalHelperScripts.find((s: any) => s.id === 'gh-1').enabled).toBe(true);

    // Valid integer index-only toggle & delete (without id)
    const toggledByIndex = await call('story_app_toggle_global_helper', { index: 0, enabled: false });
    expect(toggledByIndex.globalHelperScripts[0].enabled).toBe(false);

    const deletedByIndex = await call('story_app_delete_global_helper', { index: 2 });
    expect(deletedByIndex.globalHelperScripts.map((s: any) => s.id)).toEqual(['gh-1', 'gh-2', 'gh-cdn']);

    const deletedById = await call('story_app_delete_global_helper', { id: 'gh-cdn' });
    expect(deletedById.globalHelperScripts.map((s: any) => s.id)).toEqual(['gh-1', 'gh-2']);

    // Major-3 (CE-6): un-ID'd global script colliding with active preset's `script-0` gets synthetic `script-0#2`
    await call('story_app_import_preset', {
      filename: 'PresetWithScript0.json',
      setActive: true,
      jsonText: JSON.stringify({
        prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'hi' }],
        extensions: {
          tavern_helper: {
            scripts: [{ id: 'script-0', name: 'Preset Zero', enabled: true, content: 'console.log("p0");' }],
          },
        },
      }),
    });
    const diskStorage = new TavernStorage(dataDir);
    diskStorage.saveGlobalHelperScripts([{ name: 'Legacy Global NoId', content: 'console.log("legacy");', enabled: true }]);
    // Trigger reload/bootstrap via config update to observe UI-emitted synthetic ID
    const boot = await call('story_app_update_config', {});
    expect(boot.globalHelperScripts).toHaveLength(1);
    const uiSyntheticId = boot.globalHelperScripts[0].id as string;
    expect(uiSyntheticId).toBe('script-0#2');

    // UI passes synthesized id + index -> must toggle and delete cleanly!
    const synthToggled = await call('story_app_toggle_global_helper', { id: uiSyntheticId, index: 0, enabled: false });
    expect(synthToggled.globalHelperScripts[0].enabled).toBe(false);

    const synthDeleted = await call('story_app_delete_global_helper', { id: uiSyntheticId, index: 0 });
    expect(synthDeleted.globalHelperScripts).toHaveLength(0);
  });

  it('handles preset full lifecycle, Blocker-1 (CE-1A/CE-1B), Blocker-2 (CE-3), Major-2 (CE-4B), uploadId, receiptOnly:false, active delete, rename errors, and toggle guards', async () => {
    // Reject createIfMissing on 'in_use' and ' in_use ' when no active preset exists
    expect(
      (await callRaw('story_app_replace_preset', { name: 'in_use', createIfMissing: true, preset: { settings: {}, prompts: [] } })).isError,
    ).toBe(true);
    expect(
      (await callRaw('story_app_replace_preset', { name: ' in_use ', createIfMissing: true, preset: { settings: {}, prompts: [] } })).isError,
    ).toBe(true);

    // Import PresetA (active, synthetic script-0), PresetB (inactive, synthetic script-0), PresetC (inactive, no scripts)
    const impA = await call('story_app_import_preset', {
      filename: 'PresetA.json',
      setActive: true,
      jsonText: '\uFEFF' + JSON.stringify({
        temperature: 0.8,
        prompts: [
          { identifier: 'main', name: 'Main', role: 'system', content: 'System prompt' },
          { identifier: 'dormant', name: 'Dormant', role: 'system', content: 'Hidden' },
        ],
        prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
        extensions: {
          tavern_helper: {
            scripts: [{ name: 'Alpha Panel', enabled: true, content: '/*ALPHA_CODE*/', info: 'alpha', data: { v: 1 } }],
            variables: { theme: 'classic' },
          },
          regex_scripts: [
            { scriptName: 'LegacyNoId', findRegex: '/foo/g', replaceString: 'bar', disabled: false, placement: [], markdownOnly: true, substituteRegex: 1 },
          ],
        },
      }),
    });
    const presetAId = impA.config.activePresetId as string;

    await call('story_app_import_preset', {
      filename: 'PresetB.json',
      setActive: false,
      jsonText: JSON.stringify({
        prompts: [{ identifier: 'main', name: 'MainB', role: 'system', content: 'B' }],
        extensions: {
          tavern_helper: {
            scripts: [{ name: 'Beta Panel', enabled: true, content: '/*BETA_CODE*/' }],
          },
        },
      }),
    });

    await call('story_app_import_preset', {
      filename: 'PresetC.json',
      setActive: false,
      jsonText: JSON.stringify({
        prompts: [{ identifier: 'main', name: 'MainC', role: 'system', content: 'C' }],
      }),
    });

    // Blank/whitespace name must NOT resolve to in_use
    expect((await call('story_app_get_preset_full', { name: '' })).found).toBe(false);
    expect((await call('story_app_get_preset_full', { name: '   ' })).found).toBe(false);

    // Blocker-1: story_app_get_preset_full returns real helper script content for both active & inactive presets
    const fullA = await call('story_app_get_preset_full', { name: 'in_use' });
    expect(fullA.found).toBe(true);
    expect(fullA.name).toBe('PresetA');
    expect(fullA.preset.extensions.tavern_helper.scripts[0].content).toBe('/*ALPHA_CODE*/');

    const fullB = await call('story_app_get_preset_full', { name: 'PresetB' });
    expect(fullB.found).toBe(true);
    expect(fullB.preset.extensions.tavern_helper.scripts[0].content).toBe('/*BETA_CODE*/');

    // First no-op replace_preset returns changed: false
    const noop = await call('story_app_replace_preset', { name: 'in_use', preset: fullA.preset, receiptOnly: true });
    expect(noop.ok).toBe(true);
    expect(noop.changed).toBe(false);

    // CE-1A: Clone inactive PresetB with content-stripped stub while PresetA is active -> must backfill /*BETA_CODE*/, NOT /*ALPHA_CODE*/
    const stubB = structuredClone(fullB.preset);
    stubB.extensions.tavern_helper.scripts[0].content = '';
    const betaClone = await call('story_app_replace_preset', {
      name: 'BetaClone',
      createIfMissing: true,
      jsonText: '\uFEFF' + JSON.stringify(stubB),
      receiptOnly: true,
    });
    const diskStorage = new TavernStorage(dataDir);
    expect(diskStorage.getPreset(betaClone.presetId)?.tavernHelperScripts?.[0]).toMatchObject({
      name: 'Beta Panel',
      id: 'script-0',
      content: '/*BETA_CODE*/',
    });

    // CE-1B: Overwrite EXISTING PresetC with content-stripped stub from PresetA -> must backfill /*ALPHA_CODE*/, NOT wipe to ''
    const stubA = structuredClone(fullA.preset);
    stubA.extensions.tavern_helper.scripts[0].content = '';
    const overwriteC = await call('story_app_replace_preset', {
      name: 'PresetC',
      preset: stubA,
      receiptOnly: true,
    });
    expect(overwriteC.changed).toBe(true);
    expect(diskStorage.getPreset(overwriteC.presetId)?.tavernHelperScripts?.[0]).toMatchObject({
      name: 'Alpha Panel',
      content: '/*ALPHA_CODE*/',
    });

    // Blocker-2 (CE-3): untrimmed ' in_use ' and ' PresetA ' must NOT create literal 'in_use' or duplicate 'PresetA'
    const paddedInUse = await call('story_app_replace_preset', {
      name: ' in_use ',
      createIfMissing: true,
      preset: fullA.preset,
      receiptOnly: true,
    });
    expect(paddedInUse.name).toBe('PresetA');
    expect(paddedInUse.presetNames).not.toContain('in_use');

    const paddedExisting = await call('story_app_replace_preset', {
      name: ' PresetA ',
      createIfMissing: true,
      preset: fullA.preset,
      receiptOnly: true,
    });
    expect(paddedExisting.presetId).toBe(presetAId);
    expect(paddedExisting.presetNames.filter((n: string) => n === 'PresetA')).toHaveLength(1);

    // Reject delete/rename on padded ' in_use '
    expect((await call('story_app_delete_preset_by_name', { name: ' in_use ' })).ok).toBe(false);
    expect((await call('story_app_rename_preset', { name: ' in_use ', newName: 'Other' })).ok).toBe(false);
    expect((await call('story_app_rename_preset', { name: 'PresetB', newName: ' in_use ' })).ok).toBe(false);

    // Major-2 (CE-4B): preset with un-ID'd helper script stays changed: false on no-op replace
    const rawPresetA = diskStorage.getPreset(presetAId)!;
    diskStorage.savePreset({
      ...rawPresetA,
      tavernHelperScripts: [{ name: 'NoIdScript', content: 'window.__NOID__ = 1;', enabled: true }],
    });
    const fullNoId = await call('story_app_get_preset_full', { name: 'in_use' });
    const noopNoId = await call('story_app_replace_preset', { name: 'in_use', preset: fullNoId.preset, receiptOnly: true });
    expect(noopNoId.changed).toBe(false);
    expect(diskStorage.getPreset(presetAId)?.tavernHelperScripts?.[0].id).toBeUndefined();

    // replace_preset via uploadId + receiptOnly: false (returns full bootstrap payload + presetNames)
    const uploadPresetPayload = structuredClone(fullNoId.preset);
    uploadPresetPayload.settings.temperature = 0.65;
    uploadPresetPayload.extensions.regex_scripts.push({
      id: 'rx-cdn',
      script_name: 'CDN Image',
      enabled: true,
      find_regex: '/img/g',
      replace_string: '<img src="https://preset-new-cdn.example/pic.png">',
      trim_strings: [],
      source: { user_input: false, ai_output: true, slash_command: false, world_info: false, reasoning: false },
      destination: { display: true, prompt: false },
      run_on_edit: false,
      min_depth: null,
      max_depth: null,
    });
    const serialized = JSON.stringify(uploadPresetPayload);
    const half = Math.ceil(serialized.length / 2);
    await call('story_app_upload_chunk', { uploadId: 'preset-up-1', chunkIndex: 0, totalChunks: 2, data: serialized.slice(0, half) });
    await call('story_app_upload_chunk', { uploadId: 'preset-up-1', chunkIndex: 1, totalChunks: 2, data: serialized.slice(half) });
    const replacedViaUpload = await call('story_app_replace_preset', {
      name: 'in_use',
      uploadId: 'preset-up-1',
      receiptOnly: false,
    });
    expect(replacedViaUpload.config.activePresetId).toBe(presetAId);
    expect(replacedViaUpload.presetNames).toContain('PresetA');
    expect(await readResourceDomains()).toContain('https://preset-new-cdn.example');

    // Reject array jsonText and blank names
    expect((await callRaw('story_app_replace_preset', { name: 'PresetA', jsonText: '[]' })).isError).toBe(true);
    expect((await callRaw('story_app_replace_preset', { name: '   ', createIfMissing: true, preset: fullA.preset })).isError).toBe(true);

    // Toggle helper script enabled=false & clear scripts=[]
    const toggleScript = structuredClone(fullNoId.preset);
    toggleScript.extensions.tavern_helper.scripts[0].content = '';
    toggleScript.extensions.tavern_helper.scripts[0].enabled = false;
    await call('story_app_replace_preset', { name: 'in_use', preset: toggleScript, receiptOnly: true });
    expect(diskStorage.getPreset(presetAId)?.tavernHelperScripts?.[0]).toMatchObject({
      name: 'NoIdScript',
      enabled: false,
      content: 'window.__NOID__ = 1;',
    });

    const clearScripts = structuredClone(fullNoId.preset);
    clearScripts.extensions.tavern_helper.scripts = [];
    await call('story_app_replace_preset', { name: 'in_use', preset: clearScripts, receiptOnly: true });
    expect(diskStorage.getPreset(presetAId)?.tavernHelperScripts).toEqual([]);

    // Minor-2: preset toggle actions enforce integer non-negative in-range index
    expect((await callRaw('story_app_toggle_preset_regex', { presetId: presetAId, index: 0.5, disabled: true })).isError).toBe(true);
    expect((await callRaw('story_app_toggle_preset_regex', { presetId: presetAId, index: -1, disabled: true })).isError).toBe(true);
    expect((await callRaw('story_app_toggle_preset_regex', { presetId: presetAId, index: 99, disabled: true })).isError).toBe(true);
    await call('story_app_toggle_preset_regex', { presetId: presetAId, index: 0, disabled: true });
    expect(diskStorage.getPreset(presetAId)?.regexScripts[0].disabled).toBe(true);

    expect((await callRaw('story_app_toggle_preset_helper', { presetId: presetAId, index: 0, enabled: false })).isError).toBe(true);
    expect((await callRaw('story_app_toggle_preset_helper', { presetId: betaClone.presetId, index: 0.5, enabled: false })).isError).toBe(true);
    expect((await callRaw('story_app_toggle_preset_helper', { presetId: betaClone.presetId, index: -1, enabled: false })).isError).toBe(true);
    await call('story_app_toggle_preset_helper', { presetId: betaClone.presetId, index: 0, enabled: false });
    expect(diskStorage.getPreset(betaClone.presetId)?.tavernHelperScripts?.[0].enabled).toBe(false);

    // M2: toggling unused prompt clears unused
    await call('story_app_toggle_preset_prompt', { presetId: presetAId, identifier: 'dormant', enabled: true });
    expect(diskStorage.getPreset(presetAId)?.prompts.find((p) => p.identifier === 'dormant')?.unused).toBeUndefined();

    // load_preset_by_name not-found branch & happy path
    const missingLoad = await call('story_app_load_preset_by_name', { name: 'DoesNotExist' });
    expect(missingLoad.ok).toBe(false);
    expect(missingLoad.found).toBe(false);
    const loadedB = await call('story_app_load_preset_by_name', { name: 'PresetB' });
    expect(loadedB.config.activePresetId).toBe(fullB.presetId);

    // rename_preset conflict, in_use, not-found, and happy path
    expect((await call('story_app_rename_preset', { name: 'PresetB', newName: 'PresetA' })).ok).toBe(false);
    expect((await call('story_app_rename_preset', { name: 'MissingPreset', newName: 'NewName' })).ok).toBe(false);
    const renamedB = await call('story_app_rename_preset', { name: 'PresetB', newName: 'PresetB_Renamed' });
    expect(renamedB.ok).toBe(true);
    expect(renamedB.presetNames).toContain('PresetB_Renamed');

    // delete_preset_by_name deleting the ACTIVE preset clears activePresetId and refreshes CSP
    const delActive = await call('story_app_delete_preset_by_name', { name: 'PresetB_Renamed' });
    expect(delActive.ok).toBe(true);
    expect(delActive.deleted).toBe(true);
    expect(diskStorage.getConfig().activePresetId).toBeNull();
  });

  it('handles regexes across preset, global, and character scopes (current, name, .png, missing), card toggle guards, and BOM worldinfo save', async () => {
    // Seed active preset with a legacy no-id regex
    await call('story_app_import_preset', {
      filename: 'RxPreset.json',
      setActive: true,
      jsonText: JSON.stringify({
        prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'hi' }],
        extensions: {
          regex_scripts: [
            { scriptName: 'LegacyNoId', findRegex: '/foo/g', replaceString: 'bar', disabled: false, placement: [], markdownOnly: true, substituteRegex: 1 },
          ],
        },
      }),
    });

    // Preset scope legacy round-trip
    const initialPresetRx = await call('story_app_get_regexes', { scope: 'preset', targetName: 'in_use' });
    expect(initialPresetRx.found).toBe(true);
    const noopRx = await call('story_app_replace_regexes', {
      scope: 'preset',
      targetName: 'in_use',
      regexes: initialPresetRx.regexes,
      receiptOnly: true,
    });
    expect(noopRx.changed).toBe(false);
    const diskStorage = new TavernStorage(dataDir);
    const storedLegacy = diskStorage.getPreset(diskStorage.getConfig().activePresetId!)!.regexScripts[0];
    expect(storedLegacy.id).toBeUndefined();
    expect(storedLegacy.substituteRegex).toBe(1);
    expect(storedLegacy.strictPlacement).toBeUndefined();
    expect(applyRegexScripts('foo', [storedLegacy], { placement: 2, target: 'display', depth: 0 })).toBe('bar');

    // Global scope via chunked uploadId + UTF-8 BOM + CSP refresh
    const globalRegexPayload = '\uFEFF' + JSON.stringify([
      {
        id: 'rx-global-1',
        script_name: 'Global Banner',
        enabled: true,
        find_regex: '/banner/g',
        replace_string: '<img src="https://regex-chunk-cdn.example/b.png">',
        trim_strings: [],
        source: { user_input: false, ai_output: true, slash_command: false, world_info: false, reasoning: false },
        destination: { display: true, prompt: false },
        run_on_edit: false,
        min_depth: null,
        max_depth: null,
      },
    ]);
    const mid = Math.ceil(globalRegexPayload.length / 2);
    await call('story_app_upload_chunk', { uploadId: 'rx-up-1', chunkIndex: 0, totalChunks: 2, data: globalRegexPayload.slice(0, mid) });
    await call('story_app_upload_chunk', { uploadId: 'rx-up-1', chunkIndex: 1, totalChunks: 2, data: globalRegexPayload.slice(mid) });

    const replacedGlobal = await call('story_app_replace_regexes', { scope: 'global', uploadId: 'rx-up-1', receiptOnly: true });
    expect(replacedGlobal.ok).toBe(true);
    expect(replacedGlobal.changed).toBe(true);
    expect(await readResourceDomains()).toContain('https://regex-chunk-cdn.example');
    expect((await call('story_app_get_regexes', { scope: 'global' })).regexes[0].script_name).toBe('Global Banner');
    expect((await callRaw('story_app_replace_regexes', { scope: 'global', jsonText: '{}' })).isError).toBe(true);

    // Character scope: import active card Alice and inactive card Bob
    const impAlice = await call('story_app_import_card', {
      filename: 'Alice.json',
      setActive: true,
      jsonText: JSON.stringify({
        data: {
          name: 'Alice',
          avatar: 'Alice.png',
          first_mes: 'Hello from Alice',
          character_book: {
            name: 'AliceBook',
            entries: [{ uid: 1, key: ['alice'], content: 'Old lore', enabled: true }],
          },
          extensions: {
            regex_scripts: [
              { id: 'c-rx-1', scriptName: 'AliceRx', findRegex: '/alice/g', replaceString: 'ALICE', placement: [2], markdownOnly: true, runOnEdit: true },
            ],
            tavern_helper: {
              scripts: [{ id: 'card-h1', name: 'Alice Helper', enabled: true, content: 'console.log("alice");' }],
            },
          },
        },
      }),
    });
    const aliceCardId = impAlice.config.activeCardId as string;

    await call('story_app_import_card', {
      filename: 'Bob.json',
      setActive: false,
      jsonText: JSON.stringify({
        data: {
          name: 'Bob',
          avatar: 'Bob.png',
          first_mes: 'Hello from Bob',
          extensions: {
            regex_scripts: [
              { id: 'bob-rx-1', scriptName: 'BobRx', findRegex: '/bob/g', replaceString: 'BOB', placement: [2], markdownOnly: true },
            ],
          },
        },
      }),
    });

    // get_regexes scope: 'character' via omitted targetName, 'current', explicit name, '.png', and missing
    const curDefault = await call('story_app_get_regexes', { scope: 'character' });
    expect(curDefault.found).toBe(true);
    expect(curDefault.name).toBe('Alice');
    expect(curDefault.regexes[0]).toMatchObject({ id: 'c-rx-1', script_name: 'AliceRx', run_on_edit: true });

    const curExplicit = await call('story_app_get_regexes', { scope: 'character', targetName: 'current' });
    expect(curExplicit.found).toBe(true);
    expect(curExplicit.name).toBe('Alice');

    const byName = await call('story_app_get_regexes', { scope: 'character', targetName: 'Bob' });
    expect(byName.found).toBe(true);
    expect(byName.regexes[0].script_name).toBe('BobRx');

    const byPng = await call('story_app_get_regexes', { scope: 'character', targetName: 'Bob.png' });
    expect(byPng.found).toBe(true);
    expect(byPng.name).toBe('Bob');

    const missingChar = await call('story_app_get_regexes', { scope: 'character', targetName: 'NonExistent.png' });
    expect(missingChar.found).toBe(false);
    expect(missingChar.regexes).toEqual([]);

    // replace_regexes scope: 'character' for 'current', '.png', and missing card error
    const updatedAliceRx = await call('story_app_replace_regexes', {
      scope: 'character',
      targetName: 'current',
      regexes: [
        {
          id: 'c-rx-2',
          script_name: 'AliceCDN',
          enabled: true,
          find_regex: '/card/g',
          replace_string: '<img src="https://char-rx-cdn.example/a.png">',
          trim_strings: [],
          source: { user_input: false, ai_output: true, slash_command: false, world_info: false, reasoning: false },
          destination: { display: true, prompt: false },
          run_on_edit: true,
          min_depth: null,
          max_depth: null,
        },
      ],
      receiptOnly: true,
    });
    expect(updatedAliceRx.changed).toBe(true);
    expect(await readResourceDomains()).toContain('https://char-rx-cdn.example');

    const updatedBobRx = await call('story_app_replace_regexes', {
      scope: 'character',
      targetName: 'Bob.png',
      regexes: [],
      receiptOnly: true,
    });
    expect(updatedBobRx.changed).toBe(true);
    expect((await call('story_app_get_regexes', { scope: 'character', targetName: 'Bob' })).regexes).toEqual([]);

    expect(
      (await callRaw('story_app_replace_regexes', { scope: 'character', targetName: 'Ghost.png', regexes: [] })).isError,
    ).toBe(true);

    // Minor-2: card regex & helper toggle reject float/negative/OOB and accept valid index
    expect((await callRaw('story_app_toggle_card_regex', { cardId: aliceCardId, index: 0.5, disabled: true })).isError).toBe(true);
    expect((await callRaw('story_app_toggle_card_regex', { cardId: aliceCardId, index: -1, disabled: true })).isError).toBe(true);
    expect((await callRaw('story_app_toggle_card_regex', { cardId: aliceCardId, index: 99, disabled: true })).isError).toBe(true);
    await call('story_app_toggle_card_regex', { cardId: aliceCardId, index: 0, disabled: true });
    expect(diskStorage.getCard(aliceCardId)?.regexScripts?.[0].disabled).toBe(true);

    expect((await callRaw('story_app_toggle_card_helper', { cardId: aliceCardId, index: 0.5, enabled: false })).isError).toBe(true);
    expect((await callRaw('story_app_toggle_card_helper', { cardId: aliceCardId, index: -1, enabled: false })).isError).toBe(true);
    expect((await callRaw('story_app_toggle_card_helper', { cardId: aliceCardId, index: 99, enabled: false })).isError).toBe(true);
    await call('story_app_toggle_card_helper', { cardId: aliceCardId, index: 0, enabled: false });
    expect(diskStorage.getCard(aliceCardId)?.tavernHelperScripts?.[0].enabled).toBe(false);

    // Minor-3: story_app_save_worldinfo strips UTF-8 BOM via parseJsonText
    const wiPage = await call('story_app_get_worldbook', { cardId: aliceCardId, bookName: 'AliceBook', format: 'native', offset: 0 });
    const parsedDoc = JSON.parse(wiPage.chunk);
    const firstEntryKey = Object.keys(parsedDoc.entries)[0];
    parsedDoc.entries[firstEntryKey].content = 'Updated with BOM';
    const savedWi = await call('story_app_save_worldinfo', {
      cardId: aliceCardId,
      bookName: 'AliceBook',
      revision: wiPage.revision,
      jsonText: '\uFEFF' + JSON.stringify(parsedDoc),
    });
    expect(savedWi.saved).toBe(true);
    expect(diskStorage.getCard(aliceCardId)?.embeddedLorebook?.entries[0].content).toBe('Updated with BOM');
  });

  it('verifies story_app_get_card_frontend with active imported card, global+preset+card ordering/dedup, skipScriptHashes, and missing cardId', async () => {
    // 1. Seed a global helper script (`script-0` collision test + explicit `gh-1`)
    await call('story_app_import_helper_script', {
      filename: 'g.json',
      jsonText: JSON.stringify([
        { id: 'script-0', type: 'script', name: 'GlobalZero', enabled: true, content: 'console.log("global-0");' },
        { id: 'gh-1', type: 'script', name: 'GlobalHash', enabled: true, content: 'console.log("https://alpha-cdn.example/h.js");' },
      ]),
      mode: 'replace',
    });

    // Explicit nonexistent cardId returns empty helperScripts without leaking active globals
    const missingCard = await call('story_app_get_card_frontend', { cardId: 'nonexistent-card-id' });
    expect(missingCard.helperScripts).toEqual([]);

    // Omitted cardId with no active card still returns active global helpers
    const noCardFrontend = await call('story_app_get_card_frontend', {});
    expect(noCardFrontend.helperScripts.map((s: any) => s.id)).toEqual(['script-0', 'gh-1']);

    // 2. Import active preset + active character card, each also defining `script-0` to test ordering & dedup
    await call('story_app_import_preset', {
      filename: 'FrontPreset.json',
      setActive: true,
      jsonText: JSON.stringify({
        prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'hi' }],
        extensions: {
          tavern_helper: {
            scripts: [{ id: 'script-0', name: 'PresetZero', enabled: true, content: 'console.log("preset-0");' }],
          },
        },
      }),
    });

    const impCard = await call('story_app_import_card', {
      filename: 'Heroine.json',
      setActive: true,
      jsonText: JSON.stringify({
        data: {
          name: 'Heroine',
          first_mes: 'Welcome',
          character_book: { name: 'HeroineBook', entries: [{ uid: 1, key: ['k'], content: 'v', enabled: true }] },
          extensions: {
            custom_panel: { badge: 'gold' },
            regex_scripts: [
              { id: 'hero-rx', scriptName: 'StatusBar', findRegex: '/status/g', replaceString: '<div>STATUS</div>', placement: [2], markdownOnly: true },
            ],
            tavern_helper: {
              scripts: [{ id: 'script-0', name: 'CardZero', enabled: true, content: 'console.log("card-0");' }],
            },
          },
        },
      }),
    });
    const heroineId = impCard.config.activeCardId as string;

    const fullFrontend = await call('story_app_get_card_frontend', {});
    expect(fullFrontend.cardId).toBe(heroineId);
    expect(fullFrontend.cardName).toBe('Heroine');
    expect(fullFrontend.charRegexes).toHaveLength(1);
    expect(fullFrontend.charRegexes[0].script_name).toBe('StatusBar');
    expect(fullFrontend.htmlTemplates).toHaveLength(1);
    expect(fullFrontend.customExtensions).toEqual({ custom_panel: { badge: 'gold' } });
    // Ordering: global -> preset -> card, with withHelperScriptIds deduplication (`script-0`, `script-0#2`, `script-0#3`)
    expect(fullFrontend.helperScripts.map((s: any) => [s.source, s.name, s.id])).toEqual([
      ['global', 'GlobalZero', 'script-0'],
      ['global', 'GlobalHash', 'gh-1'],
      ['preset', 'PresetZero', 'script-0#2'],
      ['card', 'CardZero', 'script-0#3'],
    ]);

    // skipScriptHashes SHA-256 verification
    const gh1 = fullFrontend.helperScripts.find((s: any) => s.id === 'gh-1');
    const expectedHash = createHash('sha256').update(gh1.content).digest('hex');
    expect(gh1.contentHash).toBe(expectedHash);

    const skipped = await call('story_app_get_card_frontend', { skipScriptHashes: { 'gh-1': expectedHash } });
    const gh1Skipped = skipped.helperScripts.find((s: any) => s.id === 'gh-1');
    expect(gh1Skipped.omittedContent).toBe(true);
    expect(gh1Skipped.content).toBe('');

    const mismatched = await call('story_app_get_card_frontend', {
      skipScriptIds: ['gh-1'],
      skipScriptHashes: { 'gh-1': '0'.repeat(64) },
    });
    const gh1Full = mismatched.helperScripts.find((s: any) => s.id === 'gh-1');
    expect(gh1Full.omittedContent).toBeUndefined();
    expect(gh1Full.content).toContain('alpha-cdn.example');
  });

  it('enforces upload chunk limits (blank id, OOB chunkIndex, incomplete consume, per-chunk, single & cross-session 20 MiB, 16 sessions) and direct jsonText 20 MiB cap', async () => {
    // 1. Blank uploadId & chunkIndex >= totalChunks rejected
    expect(
      (await callRaw('story_app_upload_chunk', { uploadId: '   ', chunkIndex: 0, totalChunks: 1, data: '{}' })).isError,
    ).toBe(true);
    expect(
      (await callRaw('story_app_upload_chunk', { uploadId: 'oob-idx', chunkIndex: 2, totalChunks: 2, data: '{}' })).isError,
    ).toBe(true);

    // 2. Single chunk > 512 KiB chars rejected
    expect(
      (await callRaw('story_app_upload_chunk', { uploadId: 'oversize-1', chunkIndex: 0, totalChunks: 1, data: 'a'.repeat(512 * 1024 + 1) })).isError,
    ).toBe(true);

    // 3. Single-session total bytes > 20 MiB rejected (41 chunks x 512 KiB = 20.5 MiB)
    const halfMiB = 'b'.repeat(512 * 1024);
    for (let i = 0; i < 40; i++) {
      await call('story_app_upload_chunk', { uploadId: 'big-session', chunkIndex: i, totalChunks: 41, data: halfMiB });
    }
    expect(
      (await callRaw('story_app_upload_chunk', { uploadId: 'big-session', chunkIndex: 40, totalChunks: 41, data: halfMiB })).isError,
    ).toBe(true);

    // 4. Cross-session global 20 MiB cap: Session A = 15 MiB (30 x 512 KiB) + Session B = 5 MiB (10 x 512 KiB) ok, +0.5 MiB fails
    for (let i = 0; i < 30; i++) {
      await call('story_app_upload_chunk', { uploadId: 'big-session', chunkIndex: i, totalChunks: 30, data: halfMiB });
    }
    for (let i = 0; i < 10; i++) {
      await call('story_app_upload_chunk', { uploadId: 'cross-session-b', chunkIndex: i, totalChunks: 12, data: halfMiB });
    }
    const crossOver = await callRaw('story_app_upload_chunk', {
      uploadId: 'cross-session-b',
      chunkIndex: 10,
      totalChunks: 12,
      data: halfMiB,
    });
    expect(crossOver.isError).toBe(true);

    // Shrink big-session & cross-session-b so they don't hold 20 MiB, then test incomplete chunk consumption
    await call('story_app_upload_chunk', { uploadId: 'big-session', chunkIndex: 0, totalChunks: 1, data: '[]' });
    await call('story_app_upload_chunk', { uploadId: 'cross-session-b', chunkIndex: 0, totalChunks: 1, data: '[]' });

    // 5. Incomplete chunk consumption rejected with missing chunk error
    await call('story_app_upload_chunk', { uploadId: 'incomplete-1', chunkIndex: 0, totalChunks: 2, data: '[' });
    const incompleteErr = await callRaw('story_app_replace_regexes', { scope: 'global', uploadId: 'incomplete-1' });
    expect(incompleteErr.isError).toBe(true);
    expect(JSON.stringify(incompleteErr.content)).toContain('missing chunk 2/2');

    // Currently 3 active sessions exist (`big-session`, `cross-session-b`, `incomplete-1`); add 13 more -> 16 total, 17th fails
    for (let i = 0; i < 13; i++) {
      await call('story_app_upload_chunk', { uploadId: `cap-session-${i}`, chunkIndex: 0, totalChunks: 1, data: '{}' });
    }
    expect(
      (await callRaw('story_app_upload_chunk', { uploadId: 'cap-session-overflow', chunkIndex: 0, totalChunks: 1, data: '{}' })).isError,
    ).toBe(true);

    // 6. Minor-4: Direct jsonText exceeding 20 MiB UTF-8 is rejected
    const oversizedJsonText = '"' + 'x'.repeat(20 * 1024 * 1024) + '"';
    const overDirect = await callRaw('story_app_replace_regexes', { scope: 'global', jsonText: oversizedJsonText });
    expect(overDirect.isError).toBe(true);
    expect(JSON.stringify(overDirect.content)).toContain('total byte limit');
  });
});
