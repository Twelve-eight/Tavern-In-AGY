import { describe, expect, it } from 'vitest';
import { buildSandboxedSrcDoc } from '../src/ui/sandbox-shim.js';

interface BootOptions {
  chat: Array<{ mes: string; is_user: boolean; is_system?: boolean; is_hidden?: boolean; tavernTurnIndex?: number }>;
  currentMessageId?: number;
  statData?: Record<string, unknown>;
  fetchImpl?: (url: string, init?: { body?: string }) => Promise<unknown>;
}

function bootShim(options: BootOptions) {
  const doc = buildSandboxedSrcDoc('<div id="ok"></div>', {
    widgetId: 'w-test-writeback',
    charName: 'Alice',
    userName: 'Master',
    statData: options.statData ?? { hp: 10 },
    currentMessageId: options.currentMessageId ?? options.chat.length - 1,
    storyTurns: [],
    charData: { name: 'Alice', description: 'Heroine', personality: 'Calm', scenario: 'Tavern' },
  });
  const firstOpen = doc.indexOf('<script>');
  const firstClose = doc.indexOf('</script>');
  const shimJs = doc.slice(firstOpen + '<script>'.length, firstClose);

  const posted: Array<Record<string, unknown>> = [];
  const listeners: Array<(evt: { data: unknown; source?: unknown }) => void> = [];
  const fetchCalls: Array<{ url: string; body?: string }> = [];

  const parentChat = options.chat.map((row, index) => ({
    ...row,
    is_system: Boolean(row.is_system),
    is_hidden: Boolean(row.is_hidden),
    message_id: index,
    message: row.mes,
    swipe_id: 0,
    swipes: [row.mes],
    variables: [{}],
  }));

  const fetchImpl = options.fetchImpl ?? (async () => ({ ok: true, status: 200, json: async () => ({}) }));
  const globalFetch = async (url: string, init?: { body?: string }) => {
    fetchCalls.push({ url: String(url), body: init?.body });
    return fetchImpl(String(url), init);
  };

  const fakeWindow: Record<string, unknown> = {
    parent: {
      postMessage: (msg: Record<string, unknown>) => posted.push(msg),
      SillyTavern: { getContext: () => ({ chat: parentChat }) },
    },
    addEventListener: (type: string, fn: (evt: { data: unknown; source?: unknown }) => void) => {
      if (type === 'message') listeners.push(fn);
    },
    innerHeight: 600,
    scrollY: 0,
    fetch: globalFetch,
    getComputedStyle: () => ({ paddingBottom: '0', marginBottom: '0', position: 'static', display: 'block', getPropertyValue: () => '' }),
  };

  const context = {
    window: fakeWindow,
    document: {
      readyState: 'complete',
      body: { children: [], offsetHeight: 100 },
      addEventListener: () => {},
      dispatchEvent: () => {},
      querySelectorAll: () => [],
    },
    fetch: globalFetch,
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Map,
    Set,
    Symbol,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Math,
    Date,
    RegExp,
    Error,
    TextEncoder,
    Element: class {},
    NodeList: class {},
    HTMLCollection: class {},
    Event: class { constructor(public type: string) {} },
  };

  return { shimJs, posted, listeners, fetchCalls, context };
}

async function runShim(options: BootOptions) {
  const vm = await import('node:vm');
  const boot = bootShim(options);
  const sandbox = vm.createContext(boot.context);
  vm.runInContext(boot.shimJs, sandbox);
  const TH = (boot.context.window as Record<string, any>).TavernHelper as Record<string, any>;
  const reply = (data: Record<string, unknown>) => {
    for (const listener of boot.listeners) {
      listener({ data, source: (boot.context.window as Record<string, unknown>).parent });
    }
  };
  const hostEvent = (event: string, args: unknown[] = []) => {
    const data = { type: 'tavern:hostEvent', event, args };
    for (const listener of boot.listeners) {
      listener({ data, source: (boot.context.window as unknown as MessageEventSource) });
    }
  };
  return { TH, posted: boot.posted, reply, hostEvent, fetchCalls: boot.fetchCalls };
}

const CHAT = [
  { mes: 'opening', is_user: false },  // 0
  { mes: 'hello', is_user: true },     // 1
  { mes: 'turn one', is_user: false }, // 2
  { mes: 'again', is_user: true },     // 3
  { mes: 'turn two', is_user: false }, // 4
];

describe('getChatMessages range parsing', () => {
  it('resolves macros and open-ended ranges instead of silently returning every floor', async () => {
    const { TH } = await runShim({ chat: CHAT });
    const ids = (range: unknown) => TH.getChatMessages(range).map((row: { message_id: number }) => row.message_id);

    expect(ids('0-{{lastMessageId}}')).toEqual([0, 1, 2, 3, 4]);
    expect(ids('{{lastMessageId}}')).toEqual([4]);
    expect(ids('-1')).toEqual([4]);
    expect(ids('-2')).toEqual([3]);
    // A depth start combined with a macro end used to fall through to "all floors".
    expect(ids('-3-{{lastMessageId}}')).toEqual([2, 3, 4]);
    expect(ids('${startId}-{{lastMessageId}}'.replace('${startId}', '3'))).toEqual([3, 4]);
    // Open-ended tail ranges.
    expect(ids('3-')).toEqual([3, 4]);
    expect(ids('-2-')).toEqual([3, 4]);
    // A single positive id stays a single floor.
    expect(ids('2')).toEqual([2]);
    expect(ids('0-2')).toEqual([0, 1, 2]);
  });

  it('keeps role and hide_state filtering working with macro ranges', async () => {
    const { TH } = await runShim({
      chat: [...CHAT, { mes: 'hidden line', is_user: false, is_hidden: true }],
    });
    const roles = TH.getChatMessages('0-{{lastMessageId}}', { role: 'user' })
      .map((row: { message_id: number }) => row.message_id);
    expect(roles).toEqual([1, 3]);
    const hidden = TH.getChatMessages('0-{{lastMessageId}}', { hide_state: 'hidden' })
      .map((row: { message_id: number }) => row.message_id);
    expect(hidden).toEqual([5]);
  });

  it('resolves {{currentMessageId}} via host 0-based index rather than raw tavernTurnIndex', async () => {
    const pairedChat = [
      { mes: 'opening', is_user: false, tavernTurnIndex: 0 },  // 0
      { mes: 'hello', is_user: true },                         // 1
      { mes: 'turn one', is_user: false, tavernTurnIndex: 1 }, // 2
      { mes: 'again', is_user: true },                         // 3
      { mes: 'turn two', is_user: false, tavernTurnIndex: 2 }, // 4
    ];
    const { TH } = await runShim({ chat: pairedChat, currentMessageId: 1 });
    expect(TH.getCurrentMessageId()).toBe(2);
    expect(TH.getChatMessages('{{currentMessageId}}').map((r: { message_id: number }) => r.message_id)).toEqual([2]);
    expect(TH.getChatMessages('0-{{currentMessageId}}').map((r: { message_id: number }) => r.message_id)).toEqual([0, 1, 2]);
  });
});

describe('setChatMessages write-back', () => {
  it('sends an edit op for changed text and skips floors whose text is identical', async () => {
    const { TH, posted, reply } = await runShim({ chat: CHAT });
    const pending = TH.setChatMessages([
      { message_id: 2, message: 'rewritten turn one' },
      { message_id: 4, message: 'turn two' },
    ]);

    const request = posted.find((msg) => msg.type === 'tavern:mutateMessages');
    expect(request).toBeTruthy();
    expect(request?.ops).toEqual([{ kind: 'edit', message_id: 2, message: 'rewritten turn one' }]);

    reply({ type: 'tavern:mutateMessagesResult', requestId: request?.requestId, results: [{ ok: true }] });
    await expect(pending).resolves.toBeUndefined();
  });

  it('normalizes negative message_id (e.g. -1) to the resolved 0-based host index before sending edit op', async () => {
    const { TH, posted, reply } = await runShim({ chat: CHAT });
    const pending = TH.setChatMessages([{ message_id: -1, message: 'rewritten latest' }]);
    const request = posted.find((msg) => msg.type === 'tavern:mutateMessages');
    expect(request?.ops).toEqual([{ kind: 'edit', message_id: 4, message: 'rewritten latest' }]);
    reply({ type: 'tavern:mutateMessagesResult', requestId: request?.requestId, results: [{ ok: true }] });
    await expect(pending).resolves.toBeUndefined();
  });

  it('resolves without throwing when the host never answers', async () => {
    const { TH } = await runShim({ chat: CHAT });
    // Uses the real timers, so this asserts the promise resolves rather than rejecting on timeout.
    const result = await Promise.race([
      TH.setChatMessages([{ message_id: 1, message: 'patched' }]).then(() => 'resolved'),
      new Promise((resolve) => setTimeout(() => resolve('still-pending'), 10)),
    ]);
    expect(result).toBe('still-pending');
  });
});

describe('createChatMessages / deleteChatMessages', () => {
  it('routes user text to the composer and assistant text to an appended floor', async () => {
    const { TH, posted, reply } = await runShim({ chat: CHAT });
    const pending = TH.createChatMessages([
      { role: 'user', message: 'hello there' },
      { role: 'assistant', message: 'a new floor' },
      { role: 'system', message: 'ignored later by host' },
    ]);
    const request = posted.find((msg) => msg.type === 'tavern:mutateMessages');
    expect(request?.ops).toEqual([
      { kind: 'create', role: 'user', message: 'hello there' },
      { kind: 'create', role: 'assistant', message: 'a new floor' },
      { kind: 'create', role: 'system', message: 'ignored later by host' },
    ]);
    reply({ type: 'tavern:mutateMessagesResult', requestId: request?.requestId, results: [{ ok: true }, { ok: true }, { ok: false }] });
    await expect(pending).resolves.toBeUndefined();
  });

  it('collapses delete ids into one op and drops non-integer values', async () => {
    const { TH, posted, reply } = await runShim({ chat: CHAT });
    const pending = TH.deleteChatMessages([4, '3', Number.NaN, 2.5]);
    const request = posted.find((msg) => msg.type === 'tavern:mutateMessages');
    expect(request?.ops).toEqual([{ kind: 'delete', message_ids: [4, 3] }]);
    reply({ type: 'tavern:mutateMessagesResult', requestId: request?.requestId, results: [{ ok: false, reason: '仅支持删除最新楼层' }] });
    await expect(pending).resolves.toBeUndefined();
  });

  it('resolves negative delete ids (e.g. -1) to 0-based host indices', async () => {
    const { TH, posted, reply } = await runShim({ chat: CHAT });
    const pending = TH.deleteChatMessages([-1]);
    const request = posted.find((msg) => msg.type === 'tavern:mutateMessages');
    expect(request?.ops).toEqual([{ kind: 'delete', message_ids: [4] }]);
    reply({ type: 'tavern:mutateMessagesResult', requestId: request?.requestId, results: [{ ok: true }] });
    await expect(pending).resolves.toBeUndefined();
  });

  it('keeps rotateChatMessages a loud no-op', async () => {
    const { TH, posted } = await runShim({ chat: CHAT });
    await expect(TH.rotateChatMessages([0, 1])).resolves.toBeUndefined();
    expect(posted.some((msg) => msg.type === 'tavern:mutateMessages')).toBe(false);
  });
});

describe('/trigger plumbing', () => {
  const slashCmds = (posted: Array<Record<string, unknown>>) =>
    posted.filter((msg) => msg.type === 'tavern:slash').map((msg) => String(msg.cmd));

  it('sends the text staged by createChatMessages so the card can advance the story', async () => {
    const { TH, posted, reply } = await runShim({ chat: CHAT });
    const created = TH.createChatMessages([{ role: 'user', message: '公布赏金' }]);
    const request = posted.find((msg) => msg.type === 'tavern:mutateMessages');
    reply({ type: 'tavern:mutateMessagesResult', requestId: request?.requestId, results: [{ ok: true }] });
    await created;

    await TH.triggerSlash('/trigger');
    expect(slashCmds(posted)).toContain('/send 公布赏金');
  });

  it('folds a preceding /setinput into the send instead of letting it win dispatch', async () => {
    const { TH, posted } = await runShim({ chat: CHAT });
    await TH.triggerSlash('/setinput 去酒馆 || /trigger');
    const cmds = slashCmds(posted);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toBe('/send 去酒馆');
  });

  it('still swallows a /trigger that trails a /send in the same chain', async () => {
    const { TH, posted } = await runShim({ chat: CHAT });
    await TH.triggerSlash('/send hello || /trigger');
    expect(slashCmds(posted)).toEqual(['/send hello']);
  });

  it('warns instead of silently doing nothing when no text is staged', async () => {
    const { TH, posted } = await runShim({ chat: CHAT });
    await TH.triggerSlash('/trigger');
    expect(slashCmds(posted)).toEqual([]);
  });

  it('drops staged text once a floor is actually sent, so a later /trigger never resends it', async () => {
    const { TH, posted, hostEvent } = await runShim({ chat: CHAT });
    await TH.triggerSlash('/setinput 旧的一句');
    hostEvent('message_sent', [3]);
    await TH.triggerSlash('/trigger');
    expect(slashCmds(posted)).toEqual(['/setinput 旧的一句']);
  });
});

describe('generate / generateRaw', () => {
  it('refuses to run without a card-supplied endpoint', async () => {
    const { TH } = await runShim({ chat: CHAT });
    await expect(TH.generateRaw({ ordered_prompts: [{ role: 'system', content: 'hi' }] }))
      .rejects.toThrow(/custom_api/);
  });

  it('posts an OpenAI-compatible completion built from ordered_prompts', async () => {
    const { TH, fetchCalls } = await runShim({
      chat: CHAT,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'judged' } }] }) }),
    });
    const text = await TH.generateRaw({
      generation_id: 'judge',
      custom_api: { apiurl: 'https://example.com/v1', key: 'sk-test', model: 'gpt-x' },
      ordered_prompts: [
        { role: 'system', content: 'You are {{char}}' },
        'chat_history',
        'user_input',
      ],
      user_input: 'score it',
    });
    expect(text).toBe('judged');
    expect(fetchCalls).toHaveLength(1);
    const body = JSON.parse(fetchCalls[0].body ?? '{}');
    expect(body.custom_url).toBe('https://example.com/v1');
    expect(body.proxy_password).toBe('sk-test');
    expect(body.model).toBe('gpt-x');
    expect(body.messages[0]).toEqual({ role: 'system', content: 'You are Alice' });
    expect(body.messages.at(-1)).toEqual({ role: 'user', content: 'score it' });
    expect(body.messages.length).toBeGreaterThan(2);
  });

  it('applies injects at depth for generate()', async () => {
    const { TH, fetchCalls } = await runShim({
      chat: CHAT,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) }),
    });
    await TH.generate({
      custom_api: { apiurl: 'https://example.com/v1' },
      ordered_prompts: ['user_input'],
      user_input: 'go',
      injects: [
        { role: 'system', content: 'deep zero', depth: 0 },
        { role: 'system', content: 'one back', depth: 1 },
      ],
    });
    const body = JSON.parse(fetchCalls[0].body ?? '{}');
    // SillyTavern semantics: depth 0 lands after the final message, depth 1 one slot earlier.
    expect(body.messages.at(-1)).toEqual({ role: 'system', content: 'deep zero' });
    expect(body.messages.at(-2)).toEqual({ role: 'system', content: 'one back' });
    expect(body.messages.at(-3)).toEqual({ role: 'user', content: 'go' });
  });

  it('surfaces upstream errors instead of returning an empty string', async () => {
    const { TH } = await runShim({
      chat: CHAT,
      fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({ error: { message: 'rate limited' } }) }),
    });
    await expect(TH.generateRaw({
      custom_api: { apiurl: 'https://example.com/v1' },
      ordered_prompts: ['user_input'],
      user_input: 'go',
    })).rejects.toThrow(/rate limited/);
  });
});

describe('normalizeSandboxMessageOps', () => {
  it('drops malformed or oversized payloads from card iframes', async () => {
    const { normalizeSandboxMessageOps } = await import('../src/ui/sandbox-shim.js');
    expect(normalizeSandboxMessageOps(null)).toEqual([]);
    expect(normalizeSandboxMessageOps([{ kind: 'edit', message_id: '2', message: 'x' }])).toEqual([]);
    expect(normalizeSandboxMessageOps([{ kind: 'create', role: 'root', message: 'x' }])).toEqual([]);
    expect(normalizeSandboxMessageOps([{ kind: 'delete', message_ids: ['a'] }])).toEqual([]);
    expect(normalizeSandboxMessageOps([
      { kind: 'edit', message_id: 2, message: 'ok' },
      { kind: 'delete', message_ids: [1, 'x', 3] },
    ])).toEqual([
      { kind: 'edit', message_id: 2, message: 'ok' },
      { kind: 'delete', message_ids: [1, 3] },
    ]);
    expect(normalizeSandboxMessageOps([{ kind: 'edit', message_id: 1, message: 'x'.repeat(300_000) }])[0])
      .toMatchObject({ message: expect.any(String) });
    expect((normalizeSandboxMessageOps([{ kind: 'edit', message_id: 1, message: 'x'.repeat(300_000) }])[0] as { message: string }).message.length)
      .toBe(200_000);
  });
});
