import { normalizeScriptButtons } from './helper-scripts.js';
import type { Preset, PresetPromptItem, RegexScript, TavernHelperScript } from './types.js';

export const SYSTEM_PROMPT_IDS = new Set(['main', 'nsfw', 'jailbreak', 'enhanceDefinitions']);
export const PLACEHOLDER_PROMPT_IDS = new Set([
  'worldInfoBefore',
  'personaDescription',
  'charDescription',
  'charPersonality',
  'scenario',
  'worldInfoAfter',
  'dialogueExamples',
  'chatHistory',
]);

export interface TavernRegex {
  id: string;
  script_name: string;
  enabled: boolean;
  scope?: 'global' | 'character';
  find_regex: string;
  replace_string: string;
  trim_strings: string[];
  source: {
    user_input: boolean;
    ai_output: boolean;
    slash_command: boolean;
    world_info: boolean;
    reasoning: boolean;
  };
  destination: {
    display: boolean;
    prompt: boolean;
  };
  run_on_edit: boolean;
  min_depth: number | null;
  max_depth: number | null;
}

export interface TavernPresetPrompt {
  id: string;
  name: string;
  enabled: boolean;
  position?:
    | { type: 'relative'; depth?: never; order?: never }
    | { type: 'in_chat'; depth: number; order: number };
  role: 'system' | 'user' | 'assistant';
  content?: string;
  extra?: Record<string, unknown>;
}

export interface TavernPresetSettings {
  max_context: number;
  max_completion_tokens: number;
  reply_count: number;
  should_stream: boolean;
  temperature: number;
  frequency_penalty: number;
  presence_penalty: number;
  repetition_penalty: number;
  top_p: number;
  min_p: number;
  top_k: number;
  top_a: number;
  seed: number;
  squash_system_messages: boolean;
  reasoning_effort: string;
  request_thoughts: boolean;
  request_images: boolean;
  enable_function_calling: boolean;
  enable_web_search: boolean;
  allow_sending_images: string;
  allow_sending_videos: boolean;
  character_name_prefix: string;
  wrap_user_messages_in_quotes: boolean;
  [extra: string]: unknown;
}

export interface TavernPreset {
  settings: TavernPresetSettings;
  prompts: TavernPresetPrompt[];
  prompts_unused: TavernPresetPrompt[];
  extensions: {
    regex_scripts?: TavernRegex[];
    tavern_helper?: {
      scripts: Record<string, unknown>[];
      variables: Record<string, unknown>;
    };
    [other: string]: unknown;
  };
}

export function isPresetSystemPrompt(prompt: { id?: string }): boolean {
  return typeof prompt?.id === 'string' && SYSTEM_PROMPT_IDS.has(prompt.id);
}

export function isPresetPlaceholderPrompt(prompt: { id?: string }): boolean {
  return typeof prompt?.id === 'string' && PLACEHOLDER_PROMPT_IDS.has(prompt.id);
}

export function isPresetNormalPrompt(prompt: { id?: string }): boolean {
  return !isPresetSystemPrompt(prompt) && !isPresetPlaceholderPrompt(prompt);
}

export function toTavernRegex(script: RegexScript, index = 0): TavernRegex {
  const placement = Array.isArray(script.placement) ? script.placement : [];
  return {
    id: script.id || `regex-${index}`,
    script_name: script.scriptName ?? '',
    enabled: !script.disabled,
    find_regex: script.findRegex ?? '',
    replace_string: script.replaceString ?? '',
    trim_strings: Array.isArray(script.trimStrings) ? [...script.trimStrings] : [],
    source: {
      user_input: placement.includes(1),
      ai_output: placement.includes(2),
      slash_command: placement.includes(3),
      world_info: placement.includes(5),
      reasoning: placement.includes(6),
    },
    destination: {
      display: Boolean(script.markdownOnly),
      prompt: Boolean(script.promptOnly),
    },
    run_on_edit: Boolean(script.runOnEdit),
    min_depth: typeof script.minDepth === 'number' ? script.minDepth : null,
    max_depth: typeof script.maxDepth === 'number' ? script.maxDepth : null,
  };
}

export function fromTavernRegex(
  raw: Partial<TavernRegex> & Record<string, unknown>,
  fallback?: RegexScript,
): RegexScript {
  // Also tolerate native SillyTavern RegexScriptData shape (scriptName / findRegex)
  if ('findRegex' in raw || ('scriptName' in raw && !('script_name' in raw))) {
    const placement = Array.isArray(raw.placement) ? raw.placement.map(Number) : fallback?.placement ?? [];
    return {
      id: typeof raw.id === 'string' ? raw.id : fallback?.id,
      scriptName: String(raw.scriptName ?? fallback?.scriptName ?? 'Unnamed Regex'),
      findRegex: String(raw.findRegex ?? fallback?.findRegex ?? ''),
      replaceString: String(raw.replaceString ?? fallback?.replaceString ?? ''),
      disabled: raw.disabled !== undefined ? Boolean(raw.disabled) : Boolean(fallback?.disabled),
      placement,
      strictPlacement: placement.length === 0 ? true : undefined,
      trimStrings: Array.isArray(raw.trimStrings) ? raw.trimStrings.map(String) : fallback?.trimStrings,
      markdownOnly: raw.markdownOnly !== undefined ? Boolean(raw.markdownOnly) : Boolean(fallback?.markdownOnly),
      promptOnly: raw.promptOnly !== undefined ? Boolean(raw.promptOnly) : Boolean(fallback?.promptOnly),
      runOnEdit: raw.runOnEdit !== undefined ? Boolean(raw.runOnEdit) : fallback?.runOnEdit,
      minDepth: typeof raw.minDepth === 'number' ? raw.minDepth : raw.minDepth === null ? null : (fallback?.minDepth ?? null),
      maxDepth: typeof raw.maxDepth === 'number' ? raw.maxDepth : raw.maxDepth === null ? null : (fallback?.maxDepth ?? null),
      substituteRegex: typeof raw.substituteRegex === 'number' ? raw.substituteRegex : (fallback?.substituteRegex ?? 0),
    };
  }

  const src = (raw.source && typeof raw.source === 'object' ? raw.source : {}) as Record<string, unknown>;
  const dest = (raw.destination && typeof raw.destination === 'object' ? raw.destination : {}) as Record<string, unknown>;
  const placement: number[] = [];
  if (src.user_input) placement.push(1);
  if (src.ai_output) placement.push(2);
  if (src.slash_command) placement.push(3);
  if (src.world_info) placement.push(5);
  if (src.reasoning) placement.push(6);

  const id = typeof raw.id === 'string' && raw.id ? raw.id : fallback?.id;
  const scriptName = String(raw.script_name ?? fallback?.scriptName ?? (id ? `未命名-${id}` : 'Unnamed Regex'));
  return {
    id,
    scriptName,
    findRegex: String(raw.find_regex ?? fallback?.findRegex ?? ''),
    replaceString: String(raw.replace_string ?? fallback?.replaceString ?? ''),
    disabled: raw.enabled !== undefined ? !raw.enabled : Boolean(fallback?.disabled),
    placement,
    strictPlacement: placement.length === 0 ? true : undefined,
    trimStrings: Array.isArray(raw.trim_strings) ? raw.trim_strings.map(String) : (fallback?.trimStrings ?? []),
    markdownOnly: dest.display !== undefined ? Boolean(dest.display) : Boolean(fallback?.markdownOnly),
    promptOnly: dest.prompt !== undefined ? Boolean(dest.prompt) : Boolean(fallback?.promptOnly),
    runOnEdit: raw.run_on_edit !== undefined ? Boolean(raw.run_on_edit) : Boolean(fallback?.runOnEdit),
    minDepth: typeof raw.min_depth === 'number' ? raw.min_depth : raw.min_depth === null ? null : (fallback?.minDepth ?? null),
    maxDepth: typeof raw.max_depth === 'number' ? raw.max_depth : raw.max_depth === null ? null : (fallback?.maxDepth ?? null),
    substituteRegex: fallback?.substituteRegex ?? 0,
  };
}

function numOr(val: unknown, def: number): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : def;
}

function namesBehaviorToPrefix(val: unknown): string {
  if (typeof val === 'string' && ['none', 'default', 'completion', 'content'].includes(val)) return val;
  const n = Number(val);
  if (n === 0) return 'default';
  if (n === 1) return 'completion';
  if (n === 2) return 'content';
  return 'none';
}

function prefixToNamesBehavior(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (val === 'default') return 0;
  if (val === 'completion') return 1;
  if (val === 'content') return 2;
  return -1;
}

export function defaultTavernPresetSettings(meta: Record<string, unknown> = {}): TavernPresetSettings {
  return {
    max_context: numOr(meta.openai_max_context ?? meta.max_context, 200000),
    max_completion_tokens: numOr(meta.openai_max_tokens ?? meta.max_completion_tokens, 4096),
    reply_count: numOr(meta.n ?? meta.reply_count, 1),
    should_stream: Boolean(meta.stream_openai ?? meta.should_stream ?? true),
    temperature: numOr(meta.temperature ?? meta.temp_openai, 1),
    frequency_penalty: numOr(meta.frequency_penalty ?? meta.freq_pen_openai, 0),
    presence_penalty: numOr(meta.presence_penalty ?? meta.pres_pen_openai, 0),
    repetition_penalty: numOr(meta.repetition_penalty ?? meta.repetition_penalty_openai, 1),
    top_p: numOr(meta.top_p ?? meta.top_p_openai, 1),
    min_p: numOr(meta.min_p ?? meta.min_p_openai, 0),
    top_k: numOr(meta.top_k ?? meta.top_k_openai, 0),
    top_a: numOr(meta.top_a ?? meta.top_a_openai, 0),
    seed: numOr(meta.seed, -1),
    squash_system_messages: Boolean(meta.squash_system_messages ?? false),
    reasoning_effort: String(meta.reasoning_effort ?? 'auto'),
    request_thoughts: Boolean(meta.show_thoughts ?? meta.request_thoughts ?? false),
    request_images: Boolean(meta.request_images ?? false),
    enable_function_calling: Boolean(meta.function_calling ?? meta.enable_function_calling ?? false),
    enable_web_search: Boolean(meta.enable_web_search ?? false),
    allow_sending_images: String(
      meta.allow_sending_images ?? (meta.image_inlining ? (meta.inline_image_quality ?? 'auto') : 'disabled'),
    ),
    allow_sending_videos: Boolean(meta.video_inlining ?? meta.allow_sending_videos ?? false),
    character_name_prefix: namesBehaviorToPrefix(meta.character_name_prefix ?? meta.names_behavior),
    wrap_user_messages_in_quotes: Boolean(meta.wrap_in_quotes ?? meta.wrap_user_messages_in_quotes ?? false),
  };
}

export const DEFAULT_TAVERN_PRESET: TavernPreset = {
  settings: defaultTavernPresetSettings({}),
  prompts: [
    { id: 'main', name: 'Main Prompt', enabled: true, role: 'system', content: '' },
    { id: 'worldInfoBefore', name: 'World Info (before)', enabled: true, role: 'system', position: { type: 'relative' } },
    { id: 'personaDescription', name: 'Persona Description', enabled: true, role: 'system', position: { type: 'relative' } },
    { id: 'charDescription', name: 'Char Description', enabled: true, role: 'system', position: { type: 'relative' } },
    { id: 'charPersonality', name: 'Char Personality', enabled: true, role: 'system', position: { type: 'relative' } },
    { id: 'scenario', name: 'Scenario', enabled: true, role: 'system', position: { type: 'relative' } },
    { id: 'enhanceDefinitions', name: 'Enhance Definitions', enabled: false, role: 'system', content: '' },
    { id: 'nsfw', name: 'Auxiliary Prompt', enabled: true, role: 'system', content: '' },
    { id: 'worldInfoAfter', name: 'World Info (after)', enabled: true, role: 'system', position: { type: 'relative' } },
    { id: 'dialogueExamples', name: 'Chat Examples', enabled: true, role: 'system', position: { type: 'relative' } },
    { id: 'chatHistory', name: 'Chat History', enabled: true, role: 'system', position: { type: 'relative' } },
    { id: 'jailbreak', name: 'Post-History Instructions', enabled: true, role: 'system', content: '' },
  ],
  prompts_unused: [],
  extensions: {
    regex_scripts: [],
    tavern_helper: { scripts: [], variables: {} },
  },
};

export function toTavernPresetPrompt(item: PresetPromptItem): TavernPresetPrompt {
  const isPlaceholder = item.marker || PLACEHOLDER_PROMPT_IDS.has(item.identifier);
  const isSystem = !isPlaceholder && SYSTEM_PROMPT_IDS.has(item.identifier);
  const out: TavernPresetPrompt = {
    id: item.identifier,
    name: item.name,
    enabled: Boolean(item.enabled),
    role: item.role === 'user' || item.role === 'assistant' ? item.role : 'system',
  };
  if (!isSystem) {
    out.position =
      item.injectionPosition === 1
        ? {
            type: 'in_chat',
            depth: typeof item.injectionDepth === 'number' ? item.injectionDepth : 4,
            order: typeof item.injectionOrder === 'number' ? item.injectionOrder : 100,
          }
        : { type: 'relative' };
  }
  if (!isPlaceholder) {
    out.content = item.content ?? '';
  }
  if (item.extra && typeof item.extra === 'object' && Object.keys(item.extra).length > 0) {
    out.extra = { ...item.extra };
  }
  return out;
}

export function fromTavernPresetPrompt(
  raw: Partial<TavernPresetPrompt> & Record<string, unknown>,
  fallback?: PresetPromptItem,
  unused?: boolean,
): PresetPromptItem {
  const id = String(raw.id ?? raw.identifier ?? fallback?.identifier ?? `prompt-${Math.random().toString(36).slice(2, 8)}`);
  const isPlaceholder = Boolean(raw.marker) || PLACEHOLDER_PROMPT_IDS.has(id);
  const roleRaw = String(raw.role ?? fallback?.role ?? 'system');
  const role: 'system' | 'user' | 'assistant' =
    roleRaw === 'user' || roleRaw === 'assistant' ? roleRaw : 'system';
  const content = isPlaceholder
    ? ''
    : typeof raw.content === 'string'
      ? raw.content
      : (fallback?.content ?? '');

  let injectionPosition = fallback?.injectionPosition ?? 0;
  let injectionDepth = fallback?.injectionDepth ?? 4;
  let injectionOrder = fallback?.injectionOrder ?? 100;

  const pos = raw.position as { type?: string; depth?: number; order?: number } | undefined;
  if (pos && typeof pos === 'object') {
    if (pos.type === 'in_chat') {
      injectionPosition = 1;
      if (typeof pos.depth === 'number') injectionDepth = pos.depth;
      if (typeof pos.order === 'number') injectionOrder = pos.order;
    } else {
      injectionPosition = 0;
    }
  } else if (typeof raw.injection_position === 'number') {
    injectionPosition = raw.injection_position;
    if (typeof raw.injection_depth === 'number') injectionDepth = raw.injection_depth;
    if (typeof raw.injection_order === 'number') injectionOrder = raw.injection_order;
  }

  const rawExtra = raw.extra && typeof raw.extra === 'object' && !Array.isArray(raw.extra)
    ? { ...(raw.extra as Record<string, unknown>) }
    : fallback?.extra
      ? { ...fallback.extra }
      : undefined;
  const resolvedUnused = unused !== undefined ? unused : fallback?.unused;

  return {
    identifier: id,
    name: String(raw.name ?? fallback?.name ?? id),
    role,
    content,
    enabled: resolvedUnused ? false : raw.enabled !== undefined ? Boolean(raw.enabled) : (fallback?.enabled ?? true),
    marker: isPlaceholder,
    injectionPosition,
    injectionDepth,
    injectionOrder,
    isSectionHeader: !isPlaceholder && content.trim().length === 0,
    forbidOverrides: raw.forbid_overrides !== undefined ? Boolean(raw.forbid_overrides) : fallback?.forbidOverrides,
    ...(resolvedUnused ? { unused: true } : {}),
    ...(rawExtra && Object.keys(rawExtra).length > 0 ? { extra: rawExtra } : {}),
  };
}

export function toTavernPreset(preset: Preset, opts?: { includeHelperScriptContents?: boolean }): TavernPreset {
  const activePrompts: TavernPresetPrompt[] = [];
  const unusedPrompts: TavernPresetPrompt[] = [];
  for (const item of preset.prompts) {
    if (item.unused) unusedPrompts.push(toTavernPresetPrompt(item));
    else activePrompts.push(toTavernPresetPrompt(item));
  }

  const customExt: Record<string, unknown> = {};
  let storedThVars: Record<string, unknown> = {};
  if (preset.extensions && typeof preset.extensions === 'object') {
    for (const [k, v] of Object.entries(preset.extensions)) {
      if (k === 'regex_scripts') continue;
      if (k === 'tavern_helper' && v && typeof v === 'object' && !Array.isArray(v)) {
        const thObj = v as Record<string, unknown>;
        if (thObj.variables && typeof thObj.variables === 'object' && !Array.isArray(thObj.variables)) {
          storedThVars = { ...(thObj.variables as Record<string, unknown>) };
        }
        continue;
      }
      customExt[k] = v;
    }
  }

  return {
    settings: defaultTavernPresetSettings(preset.samplingMeta),
    prompts: activePrompts,
    prompts_unused: unusedPrompts,
    extensions: {
      ...customExt,
      regex_scripts: (preset.regexScripts ?? []).map((r, i) => toTavernRegex(r, i)),
      tavern_helper: {
        scripts: (preset.tavernHelperScripts ?? []).map((s) => ({
          id: s.id,
          type: 'script',
          name: s.name,
          enabled: s.enabled,
          content: opts?.includeHelperScriptContents ? s.content : '',
          ...(s.info !== undefined ? { info: s.info } : {}),
          ...(s.data !== undefined ? { data: s.data } : {}),
          ...(s.button ? { button: s.button } : {}),
        })),
        variables: storedThVars,
      },
    },
  };
}

export function fromTavernPreset(
  raw: Partial<TavernPreset> & Record<string, unknown>,
  base?: Preset,
  opts?: { id?: string; name?: string },
): Preset {
  const existingPromptMap = new Map<string, PresetPromptItem>();
  for (const p of base?.prompts ?? []) {
    existingPromptMap.set(p.identifier, p);
  }
  const existingRegexMap = new Map<string, RegexScript>();
  for (const r of base?.regexScripts ?? []) {
    if (r.id) existingRegexMap.set(r.id, r);
  }

  // Handle native ST OpenAI format (`prompt_order` + `prompts` with `identifier`) as well
  const rawPrompts = Array.isArray(raw.prompts) ? (raw.prompts as unknown as Array<Record<string, unknown>>) : null;
  const rawUnused = Array.isArray(raw.prompts_unused) ? (raw.prompts_unused as unknown as Array<Record<string, unknown>>) : [];
  const rawPromptOrder = Array.isArray(raw.prompt_order) ? (raw.prompt_order as unknown as Array<Record<string, unknown>>) : null;

  let prompts: PresetPromptItem[] = base?.prompts ? [...base.prompts] : [];
  if (rawPrompts) {
    const usedIds = new Set<string>();
    const allocateUniqueId = (baseKey: string): string => {
      if (!baseKey) return `prompt-${Math.random().toString(36).slice(2, 8)}`;
      if (!usedIds.has(baseKey)) {
        usedIds.add(baseKey);
        return baseKey;
      }
      // Deduplicate repeated normal prompt IDs while keeping system/placeholder IDs unique
      let n = 2;
      while (usedIds.has(`${baseKey}-${n}`)) n++;
      const dedup = `${baseKey}-${n}`;
      usedIds.add(dedup);
      return dedup;
    };

    if (rawPromptOrder && rawPromptOrder.length > 0) {
      const targetOrder =
        rawPromptOrder.find((po) => po.character_id === 100001 && Array.isArray(po.order)) ??
        [...rawPromptOrder].reverse().find((po) => Array.isArray(po.order));
      const orderEntries = Array.isArray(targetOrder?.order)
        ? (targetOrder.order as Array<Record<string, unknown>>)
        : [];
      const byId = new Map<string, Record<string, unknown>>();
      for (const item of rawPrompts) {
        const key = String(item.identifier ?? item.id ?? '');
        if (key) byId.set(key, item);
      }
      const ordered: PresetPromptItem[] = [];
      const seen = new Set<string>();
      for (const entry of orderEntries) {
        const key = String(entry.identifier ?? '');
        const item = byId.get(key);
        if (!item || seen.has(key)) continue;
        seen.add(key);
        usedIds.add(key);
        ordered.push(fromTavernPresetPrompt({ ...item, enabled: Boolean(entry.enabled) }, existingPromptMap.get(key), false));
      }
      for (const item of rawPrompts) {
        const key = String(item.identifier ?? item.id ?? '');
        if (!key || seen.has(key)) continue;
        seen.add(key);
        usedIds.add(key);
        const isUnused = orderEntries.length > 0;
        ordered.push(
          fromTavernPresetPrompt(
            { ...item, enabled: isUnused ? false : (item.enabled !== undefined ? Boolean(item.enabled) : undefined) },
            existingPromptMap.get(key),
            isUnused,
          ),
        );
      }
      prompts = ordered;
    } else {
      const mapped: PresetPromptItem[] = [];
      for (const item of rawPrompts) {
        const rawKey = String(item.id ?? item.identifier ?? '');
        const isSysOrPh = SYSTEM_PROMPT_IDS.has(rawKey) || PLACEHOLDER_PROMPT_IDS.has(rawKey);
        if (isSysOrPh && usedIds.has(rawKey)) continue;
        const uniqueKey = allocateUniqueId(rawKey);
        mapped.push(
          fromTavernPresetPrompt(
            uniqueKey !== rawKey ? { ...item, id: uniqueKey, identifier: uniqueKey } : item,
            existingPromptMap.get(rawKey),
            false,
          ),
        );
      }
      for (const item of rawUnused) {
        const rawKey = String(item.id ?? item.identifier ?? '');
        if (rawKey && usedIds.has(rawKey)) continue;
        const uniqueKey = allocateUniqueId(rawKey);
        mapped.push(
          fromTavernPresetPrompt(
            uniqueKey !== rawKey ? { ...item, id: uniqueKey, identifier: uniqueKey, enabled: false } : { ...item, enabled: false },
            existingPromptMap.get(rawKey),
            true,
          ),
        );
      }
      prompts = mapped;
    }
  }

  // Regex scripts & arbitrary extensions preservation
  let regexScripts: RegexScript[] = base?.regexScripts ? [...base.regexScripts] : [];
  let tavernHelperScripts: TavernHelperScript[] | undefined = base?.tavernHelperScripts;
  const ext = raw.extensions as Record<string, unknown> | undefined;
  // When raw.extensions is explicitly passed, honor key deletions (do not resurrect deleted custom keys from base).
  const nextExtensions: Record<string, unknown> =
    ext && typeof ext === 'object' && !Array.isArray(ext) ? {} : { ...(base?.extensions ?? {}) };

  if (ext && typeof ext === 'object' && !Array.isArray(ext)) {
    if (Array.isArray(ext.regex_scripts)) {
      regexScripts = (ext.regex_scripts as Array<Record<string, unknown>>).map((r) => {
        const id = typeof r.id === 'string' ? r.id : undefined;
        return fromTavernRegex(r, id ? existingRegexMap.get(id) : undefined);
      });
    }
    for (const [k, v] of Object.entries(ext)) {
      if (k === 'regex_scripts') continue;
      if (k === 'tavern_helper' && v && typeof v === 'object' && !Array.isArray(v)) {
        const thObj = v as Record<string, unknown>;
        if (thObj.variables && typeof thObj.variables === 'object' && !Array.isArray(thObj.variables)) {
          nextExtensions.tavern_helper = { variables: { ...(thObj.variables as Record<string, unknown>) } };
        } else if (base?.extensions?.tavern_helper) {
          nextExtensions.tavern_helper = base.extensions.tavern_helper;
        }
        // Preserve helper scripts on newly created presets or when script contents are explicitly provided,
        // backfilling omitted `content: ''` stubs from existing base scripts so adding one script never wipes others.
        if (Array.isArray(thObj.scripts) && thObj.scripts.length > 0) {
          const hasAnyContent = (thObj.scripts as Array<Record<string, unknown>>).some(
            (sc) => typeof sc?.content === 'string' && sc.content.length > 0,
          );
          if (!base?.tavernHelperScripts || hasAnyContent) {
            try {
              const parsed = parseHelperScriptImportJson(thObj.scripts, opts?.name ?? base?.name ?? 'Preset Script');
              const baseById = new Map<string, TavernHelperScript>();
              const baseByName = new Map<string, TavernHelperScript>();
              for (const bs of base?.tavernHelperScripts ?? []) {
                if (bs.id) baseById.set(bs.id, bs);
                if (bs.name && !baseByName.has(bs.name)) baseByName.set(bs.name, bs);
              }
              tavernHelperScripts = parsed.map((sc) => {
                if (sc.content) return sc;
                const matched = (sc.id ? baseById.get(sc.id) : undefined) ?? baseByName.get(sc.name);
                return matched ? { ...sc, content: matched.content } : sc;
              });
            } catch {
              // ignore invalid empty script stubs
            }
          }
        }
        continue;
      }
      nextExtensions[k] = v;
    }
  }

  // Full sampling & generation settings round-trip (all 23 TavernPresetSettings fields)
  // Legacy *_openai aliases are applied BEFORE canonical keys so modifying `temperature` etc. is never overwritten by stale aliases.
  const samplingMeta: Record<string, unknown> = { ...(base?.samplingMeta ?? {}) };
  const s = (raw.settings && typeof raw.settings === 'object' ? raw.settings : raw) as Record<string, unknown>;
  const mapNum = (fromKey: string, toKey: string) => {
    if (typeof s[fromKey] === 'number' && Number.isFinite(s[fromKey] as number)) {
      samplingMeta[toKey] = s[fromKey];
    }
  };
  const mapBool = (fromKey: string, toKey: string) => {
    if (typeof s[fromKey] === 'boolean') {
      samplingMeta[toKey] = s[fromKey];
    }
  };
  const mapStr = (fromKey: string, toKey: string) => {
    if (typeof s[fromKey] === 'string') {
      samplingMeta[toKey] = s[fromKey];
    }
  };
  mapNum('temp_openai', 'temperature');
  mapNum('temperature', 'temperature');
  mapNum('top_p_openai', 'top_p');
  mapNum('top_p', 'top_p');
  mapNum('top_k_openai', 'top_k');
  mapNum('top_k', 'top_k');
  mapNum('top_a_openai', 'top_a');
  mapNum('top_a', 'top_a');
  mapNum('min_p_openai', 'min_p');
  mapNum('min_p', 'min_p');
  mapNum('freq_pen_openai', 'frequency_penalty');
  mapNum('frequency_penalty', 'frequency_penalty');
  mapNum('pres_pen_openai', 'presence_penalty');
  mapNum('presence_penalty', 'presence_penalty');
  mapNum('repetition_penalty_openai', 'repetition_penalty');
  mapNum('repetition_penalty', 'repetition_penalty');
  mapNum('openai_max_context', 'openai_max_context');
  mapNum('max_context', 'openai_max_context');
  mapNum('openai_max_tokens', 'openai_max_tokens');
  mapNum('max_completion_tokens', 'openai_max_tokens');
  mapNum('seed', 'seed');
  mapNum('n', 'n');
  mapNum('reply_count', 'n');
  mapBool('stream_openai', 'stream_openai');
  mapBool('should_stream', 'stream_openai');
  mapBool('squash_system_messages', 'squash_system_messages');
  mapStr('reasoning_effort', 'reasoning_effort');
  mapBool('show_thoughts', 'show_thoughts');
  mapBool('request_thoughts', 'show_thoughts');
  mapBool('request_images', 'request_images');
  mapBool('function_calling', 'function_calling');
  mapBool('enable_function_calling', 'function_calling');
  mapBool('enable_web_search', 'enable_web_search');
  mapBool('video_inlining', 'video_inlining');
  mapBool('allow_sending_videos', 'video_inlining');
  mapBool('wrap_in_quotes', 'wrap_in_quotes');
  mapBool('wrap_user_messages_in_quotes', 'wrap_in_quotes');

  if (typeof s.allow_sending_images === 'string') {
    samplingMeta.allow_sending_images = s.allow_sending_images;
    samplingMeta.image_inlining = s.allow_sending_images !== 'disabled';
    if (s.allow_sending_images !== 'disabled') {
      samplingMeta.inline_image_quality = s.allow_sending_images;
    }
  } else if (typeof s.image_inlining === 'boolean') {
    samplingMeta.image_inlining = s.image_inlining;
    if (typeof s.inline_image_quality === 'string') {
      samplingMeta.inline_image_quality = s.inline_image_quality;
    }
  }

  if (s.character_name_prefix !== undefined) {
    samplingMeta.character_name_prefix = namesBehaviorToPrefix(s.character_name_prefix);
    samplingMeta.names_behavior = prefixToNamesBehavior(s.character_name_prefix);
  } else if (s.names_behavior !== undefined) {
    samplingMeta.names_behavior = prefixToNamesBehavior(s.names_behavior);
    samplingMeta.character_name_prefix = namesBehaviorToPrefix(s.names_behavior);
  }

  return {
    id: opts?.id ?? base?.id ?? `preset-${Date.now()}`,
    name: opts?.name ?? base?.name ?? 'Imported Preset',
    prompts,
    regexScripts,
    ...(Object.keys(nextExtensions).length > 0 ? { extensions: nextExtensions } : {}),
    resourceOrigins: base?.resourceOrigins,
    tavernHelperScripts,
    samplingMeta,
    importedAt: base?.importedAt ?? new Date().toISOString(),
  };
}

function isHelperScriptRecord(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if ('prompts' in obj || 'prompt_order' in obj || 'main_prompt' in obj) return false;
  if ('findRegex' in obj || 'find_regex' in obj) return false;
  if (obj.type === 'script' && typeof obj.content === 'string') return true;
  if (obj.type === 'folder' && (Array.isArray(obj.scripts) || Array.isArray(obj.children))) return true;
  if (typeof obj.content === 'string' && ('button' in obj || 'enabled' in obj) && typeof obj.name === 'string') {
    return true;
  }
  return false;
}

export function isHelperScriptImportJson(raw: unknown): boolean {
  if (Array.isArray(raw)) {
    if (raw.length === 0) return false;
    // Tuple format [["scripts", [...]]]
    if (raw.some((e) => Array.isArray(e) && e[0] === 'scripts' && Array.isArray(e[1]))) return true;
    return raw.every(isHelperScriptRecord);
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (isHelperScriptRecord(obj)) return true;
    if (!('prompts' in obj) && !('prompt_order' in obj) && Array.isArray(obj.scripts) && obj.scripts.length > 0) {
      return obj.scripts.some(isHelperScriptRecord);
    }
  }
  return false;
}

export function parseHelperScriptImportJson(
  raw: unknown,
  fallbackName = 'Unnamed Script',
): TavernHelperScript[] {
  const out: TavernHelperScript[] = [];
  let nextIdx = 0;

  const walk = (list: unknown[], parentEnabled: boolean, depth: number): void => {
    if (depth > 10 || !Array.isArray(list)) return;
    for (const item of list) {
      const idx = nextIdx++;
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const payload =
        rec.value && typeof rec.value === 'object' ? (rec.value as Record<string, unknown>) : rec;
      const itemEnabled = parentEnabled && payload.enabled !== false;

      const isFolder =
        rec.type === 'folder' ||
        payload.type === 'folder' ||
        Array.isArray(payload.scripts) ||
        Array.isArray(payload.children);
      if (isFolder) {
        const nested = Array.isArray(payload.scripts)
          ? payload.scripts
          : Array.isArray(payload.children)
            ? payload.children
            : [];
        walk(nested, itemEnabled, depth + 1);
        if (!payload.content) continue;
      }

      const content = typeof payload.content === 'string' ? payload.content : '';
      if (!content && !payload.name) continue;
      const id = [payload.id, rec.id].find((v): v is string => typeof v === 'string' && !!v.trim());
      const rawButton = payload.button as Record<string, unknown> | undefined;
      const info = typeof payload.info === 'string' ? payload.info : undefined;
      const dataObj = payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
        ? (payload.data as Record<string, unknown>)
        : undefined;
      out.push({
        id: id ?? `global-script-${Date.now()}-${idx}`,
        name: String(payload.name ?? fallbackName),
        content,
        enabled: itemEnabled,
        ...(info !== undefined ? { info } : {}),
        ...(dataObj ? { data: dataObj } : {}),
        ...(rawButton && typeof rawButton === 'object'
          ? {
              button: {
                enabled: rawButton.enabled !== false,
                buttons: normalizeScriptButtons(rawButton.buttons),
              },
            }
          : {}),
      });
    }
  };

  if (Array.isArray(raw)) {
    const scriptsTuple = raw.find(
      (entry) => Array.isArray(entry) && entry[0] === 'scripts' && Array.isArray(entry[1]),
    ) as [string, unknown[]] | undefined;
    walk(scriptsTuple ? scriptsTuple[1] : raw, true, 0);
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.scripts) && obj.type !== 'folder') {
      walk(obj.scripts, true, 0);
    } else {
      walk([obj], true, 0);
    }
  }

  if (out.length === 0) {
    throw new Error('文件中没有有效的酒馆助手脚本。');
  }
  return out;
}
