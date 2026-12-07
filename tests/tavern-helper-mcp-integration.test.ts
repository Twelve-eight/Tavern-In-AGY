import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { routeAppToolCalls } from './helpers/mcp-client.js';
import { applyRegexScripts } from '../src/core/regex-engine.js';
import { TavernStorage } from '../src/core/storage.js';

describe('TavernHelper MCP actions end-to-end integration', () => {
  const client = new Client({ name: 'tavern-helper-mcp-integration', version: '1' });
  const uri = 'ui://story-studio/app.html';
  let serverModule: typeof import('../src/agy/mcp-server.js');
  let dataDir: string;

  beforeAll(async () => {
    const tmpRoot = fs.existsSync('G:\\tmp') ? 'G:\\tmp' : os.tmpdir();
    dataDir = fs.mkdtempSync(path.join(tmpRoot, 'tavern-helper-mcp-'));
    vi.stubEnv('TAVERN_DATA_DIR', dataDir);
    vi.stubEnv('TAVERN_APP_HTML', fileURLToPath(new URL('../src/ui/index.html', import.meta.url)));
    serverModule = await import('../src/agy/mcp-server.js');
    const [host, app] = InMemoryTransport.createLinkedPair();
    await serverModule.server.connect(host);
    await client.connect(app);
    routeAppToolCalls(client);
  });

  afterAll(async () => {
    await client.close();
    await serverModule?.server.close();
    vi.unstubAllEnvs();
    fs.rmSync(dataDir, { recursive: true, force: true });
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

  it('imports, toggles, and deletes global helper scripts with BOM, dedupe count, id/int guards, and SHA-256 CSP refresh', async () => {
    // UTF-8 BOM + duplicate ID in same batch -> net imported count is 1, not 2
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

    // Empty-content standalone script import must be rejected
    const emptyErr = await callRaw('story_app_import_helper_script', {
      filename: 'empty.json',
      jsonText: JSON.stringify({ type: 'script', name: 'Empty', content: '', enabled: true }),
    });
    expect(emptyErr.isError).toBe(true);

    // M7: same id, same length, same 64-char prefix & suffix, different middle origin -> SHA-256 detects change & updates CSP
    const pad = 'x'.repeat(70);
    const sameLenA = `/*${pad}*/ const u = "https://cdn-aaa.example/lib.js"; /*${pad}*/`;
    const sameLenB = `/*${pad}*/ const u = "https://cdn-bbb.example/lib.js"; /*${pad}*/`;
    expect(sameLenA.length).toBe(sameLenB.length);
    await call('story_app_import_helper_script', {
      filename: 'cdn-a.json',
      jsonText: JSON.stringify({ id: 'gh-cdn', type: 'script', name: 'CDN', enabled: true, content: sameLenA }),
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
    const toggled = await call('story_app_toggle_global_helper', { id: 'gh-2', index: 0, enabled: false });
    expect(toggled.globalHelperScripts.find((s: any) => s.id === 'gh-2').enabled).toBe(false);
    expect(toggled.globalHelperScripts.find((s: any) => s.id === 'gh-1').enabled).toBe(true);

    const deleted = await call('story_app_delete_global_helper', { id: 'gh-cdn' });
    expect(deleted.globalHelperScripts.map((s: any) => s.id)).toEqual(['gh-1', 'gh-2']);
  });

  it('handles preset full lifecycle, B2 script preservation/toggle/clear/clone, M4 validation/presetNames/CSP, and m6 no-op changed:false', async () => {
    // Reject createIfMissing on in_use when no active preset exists
    const noInUseErr = await callRaw('story_app_replace_preset', {
      name: 'in_use',
      createIfMissing: true,
      preset: { settings: {}, prompts: [] },
    });
    expect(noInUseErr.isError).toBe(true);

    // Import an active preset with a helper script, unused prompt, and legacy regex
    const imported = await call('story_app_import_preset', {
      filename: 'MainPreset.json',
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
            scripts: [
              { id: 'ph-1', name: 'Preset Helper', enabled: true, content: 'window.__PRESET_OK__ = 1;', info: 'preset-info', data: { v: 1 } },
            ],
            variables: { theme: 'classic' },
          },
          regex_scripts: [
            { scriptName: 'LegacyNoId', findRegex: '/foo/g', replaceString: 'bar', disabled: false, placement: [], markdownOnly: true, substituteRegex: 1 },
          ],
        },
      }),
    });
    const presetId = imported.config.activePresetId as string;
    expect(presetId).toBeTruthy();

    // Blank/whitespace name must NOT resolve to in_use
    const blankGet = await call('story_app_get_preset_full', { name: '' });
    expect(blankGet.found).toBe(false);
    const spaceGet = await call('story_app_get_preset_full', { name: '   ' });
    expect(spaceGet.found).toBe(false);

    // Fetch full preset
    const full = await call('story_app_get_preset_full', { name: 'in_use' });
    expect(full.found).toBe(true);
    expect(full.name).toBe('MainPreset');
    expect(full.preset.extensions.tavern_helper.scripts[0].content).toBe(''); // omitted in transport

    // m6: first no-op replace_preset returns changed: false
    const noop = await call('story_app_replace_preset', {
      name: 'in_use',
      preset: full.preset,
      receiptOnly: true,
    });
    expect(noop.ok).toBe(true);
    expect(noop.changed).toBe(false);
    expect(noop.presetNames).toContain('MainPreset');

    // M4: reject array jsonText and blank names
    expect((await callRaw('story_app_replace_preset', { name: 'MainPreset', jsonText: '[]' })).isError).toBe(true);
    expect((await callRaw('story_app_replace_preset', { name: '   ', createIfMissing: true, preset: full.preset })).isError).toBe(true);

    // B2: Clone preset (`createIfMissing: true`) using `getPreset('in_use')` stub preserves script content on disk!
    const cloned = await call('story_app_replace_preset', {
      name: 'ClonedPreset',
      createIfMissing: true,
      jsonText: '\uFEFF' + JSON.stringify(full.preset),
      receiptOnly: true,
    });
    expect(cloned.ok).toBe(true);
    expect(cloned.changed).toBe(true);
    expect(cloned.presetNames).toEqual(expect.arrayContaining(['MainPreset', 'ClonedPreset']));

    const diskStorage = new TavernStorage(dataDir);
    const clonedOnDisk = diskStorage.getPreset(cloned.presetId);
    expect(clonedOnDisk?.tavernHelperScripts).toHaveLength(1);
    expect(clonedOnDisk?.tavernHelperScripts?.[0].content).toBe('window.__PRESET_OK__ = 1;');

    // B2: Toggle helper script enabled=false via replace_preset keeps original content
    const mutatedToggle = structuredClone(full.preset);
    mutatedToggle.extensions.tavern_helper.scripts[0].enabled = false;
    const toggleRes = await call('story_app_replace_preset', {
      name: 'in_use',
      preset: mutatedToggle,
      receiptOnly: true,
    });
    expect(toggleRes.changed).toBe(true);
    const activeAfterToggle = diskStorage.getPreset(presetId);
    expect(activeAfterToggle?.tavernHelperScripts?.[0].enabled).toBe(false);
    expect(activeAfterToggle?.tavernHelperScripts?.[0].content).toBe('window.__PRESET_OK__ = 1;');

    // B2: Clearing extensions.tavern_helper.scripts = [] actually clears scripts
    const mutatedClear = structuredClone(full.preset);
    mutatedClear.extensions.tavern_helper.scripts = [];
    const clearRes = await call('story_app_replace_preset', {
      name: 'in_use',
      preset: mutatedClear,
      receiptOnly: true,
    });
    expect(clearRes.changed).toBe(true);
    expect(diskStorage.getPreset(presetId)?.tavernHelperScripts).toEqual([]);

    // M4: Adding a new origin inside replace_preset updates CSP resourceDomains immediately
    const withNewCdn = structuredClone(full.preset);
    withNewCdn.extensions.regex_scripts.push({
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
    await call('story_app_replace_preset', { name: 'in_use', preset: withNewCdn, receiptOnly: true });
    expect(await readResourceDomains()).toContain('https://preset-new-cdn.example');

    // M2: toggling an unused prompt enabled=true clears unused and survives replace_preset round-trip
    await call('story_app_toggle_preset_prompt', { presetId, identifier: 'dormant', enabled: true });
    const afterPromptToggle = diskStorage.getPreset(presetId);
    const dormantPrompt = afterPromptToggle?.prompts.find((p) => p.identifier === 'dormant');
    expect(dormantPrompt?.enabled).toBe(true);
    expect(dormantPrompt?.unused).toBeUndefined();
    const afterRoundTrip = await call('story_app_get_preset_full', { name: 'in_use' });
    expect(afterRoundTrip.preset.prompts.some((p: any) => p.id === 'dormant' && p.enabled === true)).toBe(true);

    // load / rename / delete preset by name all return authoritative presetNames
    const loaded = await call('story_app_load_preset_by_name', { name: 'ClonedPreset' });
    expect(loaded.config.activePresetId).toBe(cloned.presetId);
    expect(loaded.presetNames).toEqual(expect.arrayContaining(['MainPreset', 'ClonedPreset']));

    const renamed = await call('story_app_rename_preset', { name: 'ClonedPreset', newName: 'RenamedPreset' });
    expect(renamed.ok).toBe(true);
    expect(renamed.presetNames).toContain('RenamedPreset');
    expect(renamed.presetNames).not.toContain('ClonedPreset');

    // Cannot delete in_use or blank
    expect((await call('story_app_delete_preset_by_name', { name: 'in_use' })).ok).toBe(false);
    expect((await call('story_app_delete_preset_by_name', { name: '   ' })).ok).toBe(false);

    const deleted = await call('story_app_delete_preset_by_name', { name: 'RenamedPreset' });
    expect(deleted.ok).toBe(true);
    expect(deleted.deleted).toBe(true);
    expect(deleted.presetNames).not.toContain('RenamedPreset');

    // Switch back to MainPreset for subsequent tests
    await call('story_app_load_preset_by_name', { name: 'MainPreset' });
  });

  it('round-trips legacy regexes without id or placement, supports uploadId chunking, and refreshes CSP', async () => {
    const initial = await call('story_app_get_regexes', { scope: 'preset', targetName: 'in_use' });
    expect(initial.found).toBe(true);
    const legacy = initial.regexes.find((r: any) => r.script_name === 'LegacyNoId');
    expect(legacy).toBeTruthy();

    // No-op round-trip via story_app_replace_regexes must NOT corrupt legacy regex
    const noopRx = await call('story_app_replace_regexes', {
      scope: 'preset',
      targetName: 'in_use',
      regexes: initial.regexes,
      receiptOnly: true,
    });
    expect(noopRx.ok).toBe(true);
    expect(noopRx.changed).toBe(false);

    const diskStorage = new TavernStorage(dataDir);
    const activeId = diskStorage.getConfig().activePresetId!;
    const storedLegacy = diskStorage.getPreset(activeId)!.regexScripts.find((r) => r.scriptName === 'LegacyNoId')!;
    expect(storedLegacy.id).toBeUndefined();
    expect(storedLegacy.substituteRegex).toBe(1);
    expect(storedLegacy.strictPlacement).toBeUndefined();
    expect(applyRegexScripts('foo', [storedLegacy], { placement: 2, target: 'display', depth: 0 })).toBe('bar');

    // Chunked uploadId + UTF-8 BOM + new CSP origin in global regex scope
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

    const replacedGlobal = await call('story_app_replace_regexes', {
      scope: 'global',
      uploadId: 'rx-up-1',
      receiptOnly: true,
    });
    expect(replacedGlobal.ok).toBe(true);
    expect(replacedGlobal.changed).toBe(true);
    expect(replacedGlobal.count).toBe(1);
    expect(await readResourceDomains()).toContain('https://regex-chunk-cdn.example');

    const fetchedGlobal = await call('story_app_get_regexes', { scope: 'global' });
    expect(fetchedGlobal.regexes).toHaveLength(1);
    expect(fetchedGlobal.regexes[0].script_name).toBe('Global Banner');

    // Reject non-array jsonText
    const badRx = await callRaw('story_app_replace_regexes', { scope: 'global', jsonText: '{}' });
    expect(badRx.isError).toBe(true);
  });

  it('enforces skipScriptHashes contentHash verification and explicit missing cardId semantics in story_app_get_card_frontend', async () => {
    // Explicit nonexistent cardId returns empty helperScripts instead of leaking active preset/global helpers
    const missingCard = await call('story_app_get_card_frontend', { cardId: 'nonexistent-card-id' });
    expect(missingCard.helperScripts).toEqual([]);

    // Omitted cardId with no active card still returns active global helpers
    const noCardFrontend = await call('story_app_get_card_frontend', {});
    const gh1 = noCardFrontend.helperScripts.find((s: any) => s.id === 'gh-1');
    expect(gh1).toBeTruthy();
    expect(gh1.content).toContain('alpha-cdn.example');

    const expectedHash = createHash('sha256').update(gh1.content).digest('hex');
    expect(gh1.contentHash).toBe(expectedHash);

    // Matching hash in skipScriptHashes omits content
    const skipped = await call('story_app_get_card_frontend', {
      skipScriptHashes: { 'gh-1': expectedHash },
    });
    const gh1Skipped = skipped.helperScripts.find((s: any) => s.id === 'gh-1');
    expect(gh1Skipped.omittedContent).toBe(true);
    expect(gh1Skipped.content).toBe('');

    // Mismatched hash MUST return full content even if also listed in legacy skipScriptIds
    const mismatched = await call('story_app_get_card_frontend', {
      skipScriptIds: ['gh-1'],
      skipScriptHashes: { 'gh-1': '0'.repeat(64) },
    });
    const gh1Full = mismatched.helperScripts.find((s: any) => s.id === 'gh-1');
    expect(gh1Full.omittedContent).toBeUndefined();
    expect(gh1Full.content).toContain('alpha-cdn.example');
  });

  it('enforces story_app_upload_chunk per-chunk size, total byte cap, and max active sessions', async () => {
    // 1. Single chunk > 512 KiB chars rejected
    const oversizedChunk = await callRaw('story_app_upload_chunk', {
      uploadId: 'oversize-1',
      chunkIndex: 0,
      totalChunks: 1,
      data: 'a'.repeat(512 * 1024 + 1),
    });
    expect(oversizedChunk.isError).toBe(true);

    // 2. Total bytes > 20 MiB rejected (41 chunks x 512 KiB = 20.5 MiB)
    const halfMiB = 'b'.repeat(512 * 1024);
    for (let i = 0; i < 40; i++) {
      await call('story_app_upload_chunk', {
        uploadId: 'big-session',
        chunkIndex: i,
        totalChunks: 41,
        data: halfMiB,
      });
    }
    const overTotal = await callRaw('story_app_upload_chunk', {
      uploadId: 'big-session',
      chunkIndex: 40,
      totalChunks: 41,
      data: halfMiB,
    });
    expect(overTotal.isError).toBe(true);

    // Reset big-session to 1 tiny chunk so it doesn't hold 20 MiB while testing session cap
    await call('story_app_upload_chunk', {
      uploadId: 'big-session',
      chunkIndex: 0,
      totalChunks: 1,
      data: '[]',
    });

    // 3. Max 16 concurrent active sessions (1 already exists: big-session, add 15 more, 17th fails)
    for (let i = 0; i < 15; i++) {
      await call('story_app_upload_chunk', {
        uploadId: `cap-session-${i}`,
        chunkIndex: 0,
        totalChunks: 1,
        data: '{}',
      });
    }
    const seventeenth = await callRaw('story_app_upload_chunk', {
      uploadId: 'cap-session-overflow',
      chunkIndex: 0,
      totalChunks: 1,
      data: '{}',
    });
    expect(seventeenth.isError).toBe(true);
  });
});
