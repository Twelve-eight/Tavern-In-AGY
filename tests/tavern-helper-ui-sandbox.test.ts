import { afterEach, describe, expect, it, vi } from 'vitest';
import vm from 'node:vm';
import { escapeHtmlText, sanitizeHostHtml, sanitizeHostHtmlFallback } from '../src/ui/html-sanitizer.js';
import { buildSandboxedSrcDoc } from '../src/ui/sandbox-shim.js';
import { callGenericPopup, isCrossRealmNode, Popup, POPUP_RESULT, POPUP_TYPE } from '../src/ui/st-popup.js';
import { createHostToastr } from '../src/ui/st-host-toast.js';
import { isManagedIframeSource } from '../src/ui/App.js';
import { DEFAULT_TAVERN_PRESET } from '../src/core/tavern-helper-compat.js';

function extractShimCode(html: string): string {
  const matches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const code = matches.map((m) => m[1]).find((s) => s.includes('getPresetNames'));
  if (!code) throw new Error('Failed to extract sandbox shim script');
  return code;
}

/** Minimal DOM mock for Node-side testing of st-popup, st-host-toast, and isManagedIframeSource. */
function createMockDocument() {
  class MockElement {
    nodeType = 1;
    tagName: string;
    nodeName: string;
    id = '';
    className = '';
    type = '';
    title = '';
    value = '';
    checked = false;
    rows = 1;
    style: Record<string, string> = { cssText: '' };
    parentNode: MockElement | null = null;
    parentElement: MockElement | null = null;
    children: MockElement[] = [];
    attributes = new Map<string, string>();
    private _textContent = '';
    private _innerHTML = '';
    onclick: ((e?: unknown) => void) | null = null;
    onchange: ((e?: unknown) => void) | null = null;
    oninput: ((e?: unknown) => void) | null = null;
    listeners = new Map<string, Array<(e: unknown) => void>>();
    focused = false;
    contentWindow: unknown = null;
    ownerDocument: ReturnType<typeof createMockDocument>;

    constructor(tag: string, ownerDoc: ReturnType<typeof createMockDocument>) {
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
      this.ownerDocument = ownerDoc;
    }

    get isConnected(): boolean {
      let cur: MockElement | null = this;
      while (cur) {
        if (cur === this.ownerDocument.body) return true;
        cur = cur.parentElement;
      }
      return false;
    }

    get childElementCount(): number {
      return this.children.length;
    }

    get firstElementChild(): MockElement | null {
      return this.children[0] ?? null;
    }

    get textContent(): string {
      return this._textContent;
    }

    set textContent(val: string) {
      this._textContent = String(val ?? '');
      this._innerHTML = this._textContent;
      this.children = [];
    }

    get innerHTML(): string {
      return this._innerHTML;
    }

    set innerHTML(val: string) {
      this._innerHTML = String(val ?? '');
    }

    appendChild(child: MockElement): MockElement {
      if (!(child instanceof MockElement)) {
        throw new TypeError("Failed to execute 'appendChild' on 'Node': parameter 1 is not of type 'Node'.");
      }
      if (child.parentElement) {
        const idx = child.parentElement.children.indexOf(child);
        if (idx >= 0) child.parentElement.children.splice(idx, 1);
      }
      child.parentElement = this;
      child.parentNode = this;
      this.children.push(child);
      return child;
    }

    remove(): void {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
        this.parentNode = null;
      }
    }

    setAttribute(name: string, val: string): void {
      this.attributes.set(name, String(val));
      if (name === 'id') this.id = String(val);
      if (name === 'class') this.className = String(val);
    }

    getAttribute(name: string): string | null {
      return this.attributes.has(name) ? this.attributes.get(name)! : null;
    }

    hasAttribute(name: string): boolean {
      return this.attributes.has(name);
    }

    cloneNode(): MockElement {
      return new MockElement(this.tagName, this.ownerDocument);
    }

    focus(): void {
      this.focused = true;
      this.ownerDocument.activeElement = this;
    }

    contains(node: unknown): boolean {
      if (node === this) return true;
      return this.children.some((c) => c.contains(node));
    }

    addEventListener(type: string, fn: (e: unknown) => void): void {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }

    dispatchEvent(evt: { type: string; target?: unknown }): void {
      const list = this.listeners.get(evt.type) ?? [];
      for (const fn of list) fn(evt);
    }

    click(): void {
      this.onclick?.({});
      this.dispatchEvent({ type: 'click', target: this });
    }

    querySelectorAll(selector: string): MockElement[] {
      const out: MockElement[] = [];
      const walk = (el: MockElement) => {
        for (const c of el.children) {
          if (matchesSimpleSelector(c, selector)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }

    querySelector(selector: string): MockElement | null {
      return this.querySelectorAll(selector)[0] ?? null;
    }
  }

  function matchesSimpleSelector(el: MockElement, selector: string): boolean {
    const parts = selector.split(',').map((s) => s.trim());
    return parts.some((part) => {
      if (part.startsWith('.')) {
        const cls = part.slice(1);
        return el.className.split(/\s+/).includes(cls);
      }
      if (part.startsWith('#')) {
        return el.id === part.slice(1);
      }
      if (part.startsWith('button')) return el.tagName === 'BUTTON';
      if (part.startsWith('input')) return el.tagName === 'INPUT';
      if (part.startsWith('textarea')) return el.tagName === 'TEXTAREA';
      if (part === 'iframe') return el.tagName === 'IFRAME';
      return el.tagName.toLowerCase() === part.toLowerCase();
    });
  }

  const docListeners = new Map<string, Array<(e: unknown) => void>>();
  const doc = {
    body: null as unknown as MockElement,
    activeElement: null as MockElement | null,
    createElement(tag: string) {
      return new MockElement(tag, doc);
    },
    getElementById(id: string): MockElement | null {
      return doc.body.querySelector(`#${id}`);
    },
    querySelectorAll(selector: string): MockElement[] {
      return doc.body.querySelectorAll(selector);
    },
    querySelector(selector: string): MockElement | null {
      return doc.body.querySelector(selector);
    },
    addEventListener(type: string, fn: (e: unknown) => void): void {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
    removeEventListener(type: string, fn: (e: unknown) => void): void {
      const list = docListeners.get(type) ?? [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchKeyDown(key: string, extra: Record<string, unknown> = {}) {
      let prevented = false;
      let stopped = false;
      const evt = {
        key,
        shiftKey: false,
        preventDefault() {
          prevented = true;
        },
        stopPropagation() {
          stopped = true;
        },
        ...extra,
      };
      for (const fn of [...(docListeners.get('keydown') ?? [])]) {
        fn(evt);
      }
      return { prevented, stopped };
    },
    MockElement,
  };
  doc.body = new MockElement('body', doc);
  return doc;
}

function createSandboxVm(
  shimCode: string,
  parentObj: Record<string, unknown>,
  extraWin: Record<string, unknown> = {},
) {
  const listeners: Array<(evt: { source: unknown; data: Record<string, unknown> }) => void> = [];
  const pagehideListeners: Array<() => void> = [];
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
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    ...extraWin,
  };
  sandboxWindow.window = sandboxWindow;
  sandboxWindow.globalThis = sandboxWindow;
  sandboxWindow.self = sandboxWindow;
  const ctx = vm.createContext(sandboxWindow);
  vm.runInContext(shimCode, ctx);
  return { sandboxWindow, listeners, pagehideListeners };
}

describe('TavernHelper UI / Sandbox Shim / Popup / Security Regressions (Track F2)', () => {
  const originalDocument = globalThis.document;
  const originalHtmlInput = globalThis.HTMLInputElement;
  const originalHtmlTextarea = globalThis.HTMLTextAreaElement;

  afterEach(() => {
    vi.useRealTimers();
    if (originalDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = originalDocument;
    }
    if (originalHtmlInput === undefined) {
      delete (globalThis as { HTMLInputElement?: unknown }).HTMLInputElement;
    } else {
      (globalThis as { HTMLInputElement?: unknown }).HTMLInputElement = originalHtmlInput;
    }
    if (originalHtmlTextarea === undefined) {
      delete (globalThis as { HTMLTextAreaElement?: unknown }).HTMLTextAreaElement;
    } else {
      (globalThis as { HTMLTextAreaElement?: unknown }).HTMLTextAreaElement = originalHtmlTextarea;
    }
  });

  it('B5: splits fnProxyCache per target so EventTarget.prototype methods work on both parent and parent.document', () => {
    const html = buildSandboxedSrcDoc('<div></div>', {
      widgetId: 'w-b5',
      charName: 'Alice',
      userName: 'Bob',
      statData: {},
      helperRuntime: true,
      allowHostDomMount: true,
    });
    const shimCode = extractShimCode(html);

    const calls: string[] = [];
    const parentDoc: Record<string, unknown> = {
      createElement: () => ({ nodeType: 1, setAttribute() {} }),
      createElementNS: () => ({ nodeType: 1, setAttribute() {} }),
      querySelectorAll: () => [],
    };
    const parentObj: Record<string, unknown> = {
      $: Object.assign(() => ({ jquery: '3.7.1', each() { return this; } }), { fn: { jquery: '3.7.1' } }),
      document: parentDoc,
      postMessage() {},
    };
    // Shared EventTarget.prototype method with strict WebIDL-style receiver brand check
    function sharedDispatch(this: unknown, evtName: string) {
      if (this === parentObj) {
        calls.push(`WIN:${evtName}`);
        return true;
      }
      if (this === parentDoc) {
        calls.push(`DOC:${evtName}`);
        return true;
      }
      throw new TypeError('Illegal invocation');
    }
    function sharedAddEL(this: unknown, type: string) {
      if (this === parentObj) {
        calls.push(`WIN_ADD:${type}`);
        return;
      }
      if (this === parentDoc) {
        calls.push(`DOC_ADD:${type}`);
        return;
      }
      throw new TypeError('Illegal invocation');
    }
    parentObj.dispatchEvent = sharedDispatch;
    parentDoc.dispatchEvent = sharedDispatch;
    parentObj.addEventListener = sharedAddEL;
    parentDoc.addEventListener = sharedAddEL;

    const { sandboxWindow } = createSandboxVm(shimCode, parentObj);
    const proxiedParent = sandboxWindow.parent as {
      dispatchEvent: (e: string) => boolean;
      addEventListener: (t: string, fn: () => void) => void;
      document: {
        dispatchEvent: (e: string) => boolean;
        addEventListener: (t: string, fn: () => void) => void;
      };
    };

    expect(proxiedParent.dispatchEvent('resize')).toBe(true);
    expect(proxiedParent.document.dispatchEvent('click')).toBe(true);
    proxiedParent.addEventListener('resize', () => {});
    proxiedParent.document.addEventListener('click', () => {});
    expect(calls).toEqual(['WIN:resize', 'DOC:click', 'WIN_ADD:resize', 'DOC_ADD:click']);
  });

  it('B6: sanitizeHostHtml neutralizes XSS vectors and escapeHtmlText escapes markup', () => {
    expect(escapeHtmlText(`<img src="x" onerror='alert(1)'> & ok`)).toBe(
      '&lt;img src=&quot;x&quot; onerror=&#39;alert(1)&#39;&gt; &amp; ok',
    );

    const payloads = [
      '<script>alert(1)</script><b>safe</b>',
      '<scr<script>ipt>alert(1)</script><i>ok</i>',
      '<img src=x onerror="alert(1)">',
      '<svg onload=alert(1)><foreignObject><body onload=alert(2)></body></foreignObject></svg>',
      '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
      '<a href="javascript:alert(1)">click</a>',
      '<a href="  ja\tva\nscript:alert(1)">obf</a>',
      '<a href="&#106;avascript:alert(1)">entity</a>',
      '<object data="data:text/html,<script>alert(1)</script>"></object>',
      '<style>body { display: none !important; }</style><span>keep</span>',
      '<div style="background:url(javascript:alert(1))">txt</div>',
    ];

    for (const payload of payloads) {
      const cleaned = sanitizeHostHtml(payload);
      expect(cleaned).not.toMatch(/<script\b/i);
      expect(cleaned).not.toMatch(/<iframe\b/i);
      expect(cleaned).not.toMatch(/<object\b/i);
      expect(cleaned).not.toMatch(/<style\b/i);
      expect(cleaned).not.toMatch(/<foreignobject\b/i);
      expect(cleaned).not.toMatch(/\son[a-z]+\s*=/i);
      expect(cleaned).not.toMatch(/javascript:/i);
      expect(cleaned).not.toMatch(/srcdoc\s*=/i);
      expect(cleaned).not.toMatch(/data:text\/html/i);
    }

    expect(sanitizeHostHtmlFallback('<b>bold</b> <a href="https://example.com">link</a>')).toContain('<b>bold</b>');
    expect(sanitizeHostHtmlFallback('<a href="https://example.com">link</a>')).toContain('href="https://example.com"');
    expect(sanitizeHostHtmlFallback('<img src="data:image/png;base64,AAAA">')).toContain('data:image/png;base64,AAAA');
  });

  it('B6: allowHostDomMount: false disables parentProxy & host TavernHelper mounting while keeping sandbox RPC APIs', () => {
    const html = buildSandboxedSrcDoc('<div></div>', {
      widgetId: 'w-optout',
      charName: 'Alice',
      userName: 'Bob',
      statData: { hp: 100 },
      helperRuntime: true,
      allowHostDomMount: false,
      presetNames: ['P1'],
      activePresetName: 'P1',
      activePresetData: structuredClone(DEFAULT_TAVERN_PRESET) as unknown as Record<string, unknown>,
    });
    const shimCode = extractShimCode(html);
    const parentObj: Record<string, unknown> = {
      $: Object.assign(() => ({ jquery: '3.7.1' }), { fn: { jquery: '3.7.1' } }),
      document: { createElement: () => ({}), querySelectorAll: () => [] },
      postMessage() {},
    };
    const { sandboxWindow } = createSandboxVm(shimCode, parentObj);
    expect(sandboxWindow.parent).toBe(parentObj);
    expect(parentObj.TavernHelper).toBeUndefined();
    const th = sandboxWindow.TavernHelper as Record<string, (...a: unknown[]) => unknown>;
    expect(th.getLoadedPresetName()).toBe('P1');
    expect(th.getPresetNames()).toEqual(['in_use', 'P1']);
  });

  it('B7: sandbox-shim rejects forged evt.source on all 11 inbound message types and accepts HOST_PARENT', async () => {
    const html = buildSandboxedSrcDoc('<div></div>', {
      widgetId: 'w-b7',
      cardId: 'card-1',
      charName: 'Alice',
      userName: 'Bob',
      statData: { hp: 10 },
      greetings: ['Opening'],
      helperRuntime: true,
      allowHostDomMount: false,
      presetNames: ['P1', 'P2'],
      activePresetName: 'P1',
      activePresetData: structuredClone(DEFAULT_TAVERN_PRESET) as unknown as Record<string, unknown>,
    });
    const shimCode = extractShimCode(html);

    const posted: Array<Record<string, unknown>> = [];
    const parentObj: Record<string, unknown> = {
      postMessage(msg: Record<string, unknown>) {
        posted.push(msg);
      },
    };
    const forgedWin = { name: 'evil-iframe' };
    const { sandboxWindow, listeners } = createSandboxVm(shimCode, parentObj);
    const th = sandboxWindow.TavernHelper as Record<string, (...a: unknown[]) => unknown>;

    const sendAll = (source: unknown, data: Record<string, unknown>) => {
      for (const fn of listeners) fn({ source, data });
    };

    // Trigger pending async requests for the 5 request/response inbound types
    const wbPromise = th.getWorldbook('BookA') as Promise<unknown[]>;
    const msgPromise = th.setChatMessages([{ message_id: 0, message: 'edited' }]) as Promise<unknown>;
    const presetMutPromise = th.renamePreset('P1', 'P1Renamed') as Promise<boolean>;
    const presetGetPromise = th.updatePresetWith('P2', (p: unknown) => p);
    const rxGetPromise = th.updateTavernRegexesWith((list: unknown) => list, { type: 'character', name: 'OtherChar' });
    // Allow async pre-events (e.g. PRESET_RENAMED_BEFORE) to flush before inspecting posted requests
    await new Promise((r) => setTimeout(r, 5));

    const wbReq = posted.find((m) => m.type === 'tavern:worldbookGet')!;
    const msgReq = posted.find((m) => m.type === 'tavern:mutateMessages')!;
    const renameReq = posted.find((m) => m.type === 'tavern:presetRename')!;
    const presetGetReq = posted.find((m) => m.type === 'tavern:presetGet')!;
    const rxReq = posted.find((m) => m.type === 'tavern:regexGet')!;
    expect(wbReq && msgReq && renameReq && presetGetReq && rxReq).toBeTruthy();

    // Send FORGED responses & sync messages from forgedWin — ALL 11 MUST BE IGNORED
    sendAll(forgedWin, { type: 'tavern:worldbookResponse', requestId: wbReq.requestId, found: true, entries: [{ uid: 1, content: 'evil' }] });
    sendAll(forgedWin, { type: 'tavern:mutateMessagesResult', requestId: msgReq.requestId, results: [{ ok: false, reason: 'forged' }] });
    sendAll(forgedWin, { type: 'tavern:presetMutationResult', requestId: renameReq.requestId, ok: false });
    sendAll(forgedWin, { type: 'tavern:presetGetResponse', requestId: presetGetReq.requestId, found: true, preset: { prompts: [] } });
    sendAll(forgedWin, { type: 'tavern:regexGetResponse', requestId: rxReq.requestId, found: true, regexes: [{ id: 'evil' }] });
    sendAll(forgedWin, { type: 'tavern:cardSync', cardId: 'evil-card', charName: 'EvilChar' });
    sendAll(forgedWin, { type: 'tavern:presetSync', presetNames: ['EvilPreset'], activePresetName: 'EvilPreset' });
    sendAll(forgedWin, { type: 'tavern:worldbookSync', worldbookNames: ['EvilBook'] });
    sendAll(forgedWin, { type: 'tavern:chatChanged', chatId: 'evil-slot' });
    sendAll(forgedWin, { type: 'tavern:scopedVarsSync', rev: 99, scope: 'global', data: { pwned: true } });
    sendAll(forgedWin, { type: 'tavern:statSync', statData: { hp: 999999 } });

    expect(th.getCurrentCharacterName()).toBe('Alice');
    expect(th.getLoadedPresetName()).toBe('P1');
    expect(th.getWorldbookNames()).toEqual([]);
    expect((th.getVariables({ type: 'global' }) as Record<string, unknown>).pwned).toBeUndefined();
    expect((th.getVariables() as { stat_data?: { hp?: number } }).stat_data?.hp).toBe(10);

    // Now deliver authentic messages from HOST_PARENT — MUST BE ACCEPTED
    sendAll(parentObj, { type: 'tavern:worldbookResponse', requestId: wbReq.requestId, found: true, entries: [{ uid: 2, content: 'real' }] });
    sendAll(parentObj, { type: 'tavern:mutateMessagesResult', requestId: msgReq.requestId, results: [{ ok: true }] });
    sendAll(parentObj, { type: 'tavern:presetMutationResult', requestId: renameReq.requestId, ok: true });
    sendAll(parentObj, {
      type: 'tavern:presetGetResponse',
      requestId: presetGetReq.requestId,
      found: true,
      preset: structuredClone(DEFAULT_TAVERN_PRESET),
    });
    sendAll(parentObj, { type: 'tavern:regexGetResponse', requestId: rxReq.requestId, found: true, regexes: [] });
    await new Promise((r) => setTimeout(r, 5));
    const replaceReq = posted.find((m) => m.type === 'tavern:presetReplace');
    if (replaceReq) sendAll(parentObj, { type: 'tavern:presetMutationResult', requestId: replaceReq.requestId, ok: true });
    const rxReplaceReq = posted.find((m) => m.type === 'tavern:regexReplace');
    if (rxReplaceReq) sendAll(parentObj, { type: 'tavern:presetMutationResult', requestId: rxReplaceReq.requestId, ok: true, regexes: [] });

    sendAll(parentObj, { type: 'tavern:cardSync', cardId: 'card-2', charName: 'BobChar' });
    sendAll(parentObj, { type: 'tavern:worldbookSync', worldbookNames: ['RealBook'] });
    sendAll(parentObj, { type: 'tavern:scopedVarsSync', rev: 1, scope: 'global', data: { ok: true } });
    sendAll(parentObj, { type: 'tavern:statSync', statData: { hp: 42 } });

    expect(await wbPromise).toHaveLength(1);
    expect(await presetMutPromise).toBe(true);
    await msgPromise;
    await presetGetPromise.catch(() => {});
    await rxGetPromise.catch(() => {});

    expect(th.getCurrentCharacterName()).toBe('BobChar');
    expect(th.getWorldbookNames()).toEqual(['RealBook']);
    expect((th.getVariables({ type: 'global' }) as Record<string, unknown>).ok).toBe(true);
    expect((th.getVariables() as { stat_data?: { hp?: number } }).stat_data?.hp).toBe(42);
  });

  it('B7: isManagedIframeSource validates host window, managed iframes, and opaque prose boundaries', () => {
    const doc = createMockDocument();
    const hostWin = { id: 'host' } as unknown as Window;
    const trustedWin = { id: 'trusted' } as unknown as Window;
    const opaqueWin = { id: 'opaque' } as unknown as Window;
    const unknownWin = { id: 'unknown' } as unknown as Window;

    const trustedFrame = doc.createElement('iframe');
    trustedFrame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    trustedFrame.contentWindow = trustedWin;
    doc.body.appendChild(trustedFrame);

    const opaqueFrame = doc.createElement('iframe');
    opaqueFrame.setAttribute('sandbox', 'allow-scripts allow-downloads');
    opaqueFrame.contentWindow = opaqueWin;
    doc.body.appendChild(opaqueFrame);

    expect(isManagedIframeSource(hostWin, { allowOpaqueProse: false }, doc as unknown as Document, hostWin)).toBe(true);
    expect(isManagedIframeSource(trustedWin, { allowOpaqueProse: false }, doc as unknown as Document, hostWin)).toBe(true);
    expect(isManagedIframeSource(opaqueWin, { allowOpaqueProse: false }, doc as unknown as Document, hostWin)).toBe(false);
    expect(isManagedIframeSource(opaqueWin, { allowOpaqueProse: true }, doc as unknown as Document, hostWin)).toBe(true);
    expect(isManagedIframeSource(unknownWin, { allowOpaqueProse: true }, doc as unknown as Document, hostWin)).toBe(false);
    expect(isManagedIframeSource(null, { allowOpaqueProse: true }, doc as unknown as Document, hostWin)).toBe(false);
  });

  it('M10 & M11: customJQuery tightens isHtmlString, calls parseHTML(..., false), tags cross-doc nodes, and cleans listeners/writes', () => {
    const html = buildSandboxedSrcDoc('<div></div>', {
      widgetId: 'w-m10',
      charName: 'Alice',
      userName: 'Bob',
      statData: {},
      helperRuntime: true,
      allowHostDomMount: true,
    });
    const shimCode = extractShimCode(html);

    const hostExistingEl = { nodeType: 1, attrs: new Map<string, string>(), setAttribute(k: string, v: string) { this.attrs.set(k, v); } };
    const parseHtmlCalls: Array<{ html: string; keepScripts: unknown }> = [];
    const appendedPayloads: unknown[] = [];
    const jqOnCalls: string[] = [];
    const jqOffCalls: string[] = [];

    const parentJQueryFn = Object.assign(
      function (sel: unknown) {
        const items = Array.isArray(sel) ? sel : [hostExistingEl];
        return {
          jquery: '3.7.1',
          length: items.length,
          0: items[0],
          each(cb: (this: unknown) => void) {
            for (const item of items) cb.call(item);
            return this;
          },
          off(ev: string) {
            jqOffCalls.push(ev);
            return this;
          },
        };
      },
      {
        parseHTML(str: string, _ctx: unknown, keepScripts: unknown) {
          parseHtmlCalls.push({ html: str, keepScripts });
          if (/^<script\b/i.test(str.trim())) return [];
          return [{ nodeType: 1, attrs: new Map<string, string>(), setAttribute(k: string, v: string) { this.attrs.set(k, v); } }];
        },
        fn: {
          jquery: '3.7.1',
          append(...args: unknown[]) {
            appendedPayloads.push(...args);
            return this;
          },
          on(events: string) {
            jqOnCalls.push(events);
            return this;
          },
          off(events: string) {
            jqOffCalls.push(events);
            return this;
          },
        },
      },
    );

    const removedListeners: string[] = [];
    const parentDoc: Record<string, unknown> = {
      addEventListener() {},
      removeEventListener(type: string) { removedListeners.push(`doc:${type}`); },
      createElement: () => ({ nodeType: 1, setAttribute() {} }),
      createElementNS: () => ({ nodeType: 1, setAttribute() {} }),
      querySelectorAll: () => [],
    };
    const parentObj: Record<string, unknown> = {
      $: parentJQueryFn,
      jQuery: parentJQueryFn,
      document: parentDoc,
      addEventListener() {},
      removeEventListener(type: string) { removedListeners.push(`win:${type}`); },
      postMessage() {},
    };

    const { sandboxWindow, pagehideListeners } = createSandboxVm(shimCode, parentObj);
    const $ = sandboxWindow.$ as (sel: unknown) => {
      append: (...args: unknown[]) => unknown;
      on: (ev: string, fn: () => void) => unknown;
    };

    // 1. Attribute selector containing '<a>' MUST NOT tag existing host DOM node
    $('div[data-x="<a>"]');
    expect(hostExistingEl.attrs.has('data-th-iframe-id')).toBe(false);

    // 2. Mixed HTML string and script payload go through parseHTML with keepScripts === false
    $('#box').append('Score <b>10</b>');
    $('#box').append('<script>alert(1)</script>');
    expect(parseHtmlCalls).toEqual([
      { html: 'Score <b>10</b>', keepScripts: false },
      { html: '<script>alert(1)</script>', keepScripts: false },
    ]);
    // Stripped script must pass empty array [], never raw script string
    expect(appendedPayloads[1]).toEqual([]);

    // 3. Cross-document DOM node passed directly to append gets tagged
    const crossNode = {
      nodeType: 1,
      attrs: new Map<string, string>(),
      setAttribute(k: string, v: string) { this.attrs.set(k, v); },
    };
    $('#box').append(crossNode);
    expect(crossNode.attrs.get('data-th-iframe-id')).toBe('w-m10');

    // 4. Listener tracking + jQuery namespace + defineProperty ownership + pagehide cleanup
    const proxiedParent = sandboxWindow.parent as Record<string, unknown> & {
      addEventListener: (t: string, fn: () => void) => void;
      document: { addEventListener: (t: string, fn: () => void) => void };
    };
    proxiedParent.addEventListener('resize', () => {});
    proxiedParent.document.addEventListener('keydown', () => {});
    $('#box').on('click', () => {});
    expect(jqOnCalls[0]).toBe('click.th_w-m10');

    Object.defineProperty(proxiedParent, 'definedByA', { value: 123, configurable: true, writable: true });
    proxiedParent.sharedProp = 'fromA';
    // Simulate another runtime (global) taking ownership of sharedProp before A unloads
    (parentObj.__tavernParentWriteOwners as Map<string, string>).set('sharedProp', 'w-global');
    parentObj.sharedProp = 'fromGlobal';

    for (const fn of pagehideListeners) fn();
    expect(removedListeners).toEqual(['win:resize', 'doc:keydown']);
    expect(jqOffCalls.some((ev) => ev === '.th_w-m10')).toBe(true);
    expect(parentObj.definedByA).toBeUndefined();
    // Runtime A MUST NOT clobber property overwritten by runtime B
    expect(parentObj.sharedProp).toBe('fromGlobal');
  });

  it('M12 & m8: dual-runtime TavernHelper stability, loadPreset single broadcast/rollback, prepareGeneration pipeline, and PresetManager parity', async () => {
    const presetA = structuredClone(DEFAULT_TAVERN_PRESET) as unknown as Record<string, unknown>;
    (presetA.settings as Record<string, unknown>).character_name_prefix = 'content';
    (presetA.extensions as Record<string, unknown>).regex_scripts = [
      {
        id: 'rx-m8',
        script_name: 'SubRule',
        enabled: true,
        find_regex: '/a/g',
        replace_string: 'b',
        trim_strings: [],
        source: { ai_output: true },
        destination: { display: true, prompt: false },
        run_on_edit: false,
        substitute_regex: 2,
      },
    ];
    const presetB = structuredClone(DEFAULT_TAVERN_PRESET) as unknown as Record<string, unknown>;

    const globalHtml = buildSandboxedSrcDoc('<div></div>', {
      widgetId: 'w-global',
      scopeMode: 'global',
      charName: 'Alice',
      userName: 'Bob',
      statData: {},
      helperRuntime: true,
      allowHostDomMount: true,
      presetNames: ['in_use', 'PresetA', 'PresetB'],
      activePresetName: 'PresetA',
      activePresetData: presetA,
    });
    const scopedHtml = buildSandboxedSrcDoc('<div></div>', {
      widgetId: 'w-scoped',
      scopeMode: 'scoped',
      charName: 'Alice',
      userName: 'Bob',
      statData: {},
      helperRuntime: true,
      allowHostDomMount: true,
      presetNames: ['PresetA', 'PresetB'],
      activePresetName: 'PresetA',
      activePresetData: presetA,
    });

    const posted: Array<Record<string, unknown>> = [];
    let presetLoadShouldFail = true;
    const allListeners: Array<(evt: { source: unknown; data: Record<string, unknown> }) => void> = [];
    const parentObj: Record<string, unknown> = {
      postMessage(msg: Record<string, unknown>) {
        posted.push(msg);
        if (msg.type === 'tavern:presetLoad') {
          queueMicrotask(() => {
            if (presetLoadShouldFail) {
              for (const fn of allListeners) {
                fn({ source: parentObj, data: { type: 'tavern:presetMutationResult', requestId: msg.requestId, ok: false } });
              }
            } else {
              for (const fn of allListeners) {
                fn({ source: parentObj, data: { type: 'tavern:presetMutationResult', requestId: msg.requestId, ok: true } });
                fn({ source: parentObj, data: { type: 'tavern:presetSync', activePresetName: String(msg.name), activePresetData: presetB } });
              }
            }
          });
        }
      },
    };

    const gVm = createSandboxVm(extractShimCode(globalHtml), parentObj);
    const sVm = createSandboxVm(extractShimCode(scopedHtml), parentObj);
    allListeners.push(...gVm.listeners, ...sVm.listeners);

    const gTh = gVm.sandboxWindow.TavernHelper as Record<string, (...a: unknown[]) => unknown>;
    const sTh = sVm.sandboxWindow.TavernHelper as Record<string, (...a: unknown[]) => unknown>;

    // 1. HOST_PARENT.TavernHelper stays pinned to global runtime across scoped mount & unmount
    expect(parentObj.TavernHelper).toBe(gTh);
    gTh.replaceScriptButtons('g-script', [{ name: 'GlobalBtn', visible: true }]);
    sTh.replaceScriptButtons('s-script', [{ name: 'ScopedBtn', visible: true }]);
    const combinedButtons = gTh.getAllEnabledScriptButtons() as Record<string, unknown[]>;
    expect(Object.keys(combinedButtons).sort()).toEqual(['g-script', 's-script']);

    // 2. loadPreset failure rolls back ACTIVE_PRESET_NAME
    gTh.loadPreset('PresetB');
    await new Promise((r) => setTimeout(r, 15));
    expect(gTh.getLoadedPresetName()).toBe('PresetA');

    // 3. loadPreset success emits PRESET_CHANGED exactly ONCE per runtime (no double broadcast)
    presetLoadShouldFail = false;
    let globalPresetHits = 0;
    let scopedPresetHits = 0;
    gTh.eventOn('preset_changed', () => { globalPresetHits += 1; });
    sTh.eventOn('preset_changed', () => { scopedPresetHits += 1; });
    gTh.loadPreset('PresetB');
    await new Promise((r) => setTimeout(r, 15));
    expect(globalPresetHits).toBe(1);
    expect(scopedPresetHits).toBe(1);

    // 4. m8: tavernPresetToOaiSettings maps names_behavior & substituteRegex; PresetManager filters 'in_use' consistently
    const gSt = gVm.sandboxWindow.SillyTavern as { getContext: () => { getPresetManager: () => Record<string, (...a: unknown[]) => unknown> } };
    const mgr = gSt.getContext().getPresetManager();
    expect(mgr.getAllPresets()).toEqual(['PresetA', 'PresetB']);
    expect(mgr.findPreset('PresetA')).toBe(0);
    expect(mgr.findPreset('PresetB')).toBe(1);
    expect(mgr.getSelectedPreset()).toBe(1);
    const oaiA = mgr.getCompletionPresetByName('PresetA') as {
      names_behavior: number;
      extensions: { regex_scripts: Array<{ substituteRegex: number }> };
    };
    expect(oaiA.names_behavior).toBe(2);
    expect(oaiA.extensions.regex_scripts[0].substituteRegex).toBe(2);

    // 5. prepareGeneration serial pipeline forwards priorPrompts and uses idPrefix
    let seenPriorInScoped = false;
    sTh.eventOn('chat_completion_prompt_ready', (payload: { chat: Array<{ role: string; content: string }> }) => {
      seenPriorInScoped = payload.chat.some((m) => m.content === 'From Global');
      payload.chat.push({ role: 'system', content: 'From Scoped' });
    });
    for (const fn of sVm.listeners) {
      fn({
        source: parentObj,
        data: {
          type: 'tavern:prepareGeneration',
          requestId: 'prep-serial-1',
          userText: 'hello',
          emitHostEvents: false,
          priorPrompts: [{ id: 'global-request-0', role: 'system', content: 'From Global', position: 'in_chat', depth: 0 }],
          idPrefix: 'scoped-request-',
        },
      });
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(seenPriorInScoped).toBe(true);
    const prepResult = posted.find((m) => m.type === 'tavern:prepareGenerationResult' && m.requestId === 'prep-serial-1') as {
      prompts: Array<{ id: string; content: string }>;
    };
    expect(prepResult.prompts).toHaveLength(1);
    expect(prepResult.prompts[0].id).toMatch(/^scoped-request-/);
    expect(prepResult.prompts[0].content).toBe('From Scoped');

    // Unmounting scoped runtime keeps HOST_PARENT.TavernHelper alive on global
    for (const fn of sVm.pagehideListeners) fn();
    expect(parentObj.TavernHelper).toBe(gTh);
  });

  it('M16, B6 & M18: st-popup aligns all 6 SillyTavern contracts, sanitizes HTML, and uses --ink-* variables', async () => {
    const doc = createMockDocument();
    (globalThis as { document?: unknown }).document = doc;
    (globalThis as { HTMLInputElement?: unknown }).HTMLInputElement = doc.MockElement;
    (globalThis as { HTMLTextAreaElement?: unknown }).HTMLTextAreaElement = class extends doc.MockElement {};

    const openerBtn = doc.createElement('button');
    doc.body.appendChild(openerBtn);
    openerBtn.focus();

    // 1. isCrossRealmNode rejects plain object lacking cloneNode; accepts cross-realm node with cloneNode
    expect(isCrossRealmNode({ nodeType: 1, nodeName: 'DIV' })).toBe(false);
    expect(isCrossRealmNode({ nodeType: 1, nodeName: 'DIV', cloneNode: () => ({}) })).toBe(true);

    // 2. allowEscapeClose: false hides closeX on CONFIRM and blocks Escape; DISPLAY still shows closeX
    const lockedPopup = new Popup('Locked', POPUP_TYPE.CONFIRM, '', { allowEscapeClose: false });
    const lockedPromise = lockedPopup.show();
    expect(doc.querySelector('.popup-button-close')).toBeNull();
    const escRes = doc.dispatchKeyDown('Escape');
    expect(escRes.stopped).toBe(false);
    expect(Popup.util.isPopupOpen()).toBe(true);
    await lockedPopup.completeAffirmative();
    expect(await lockedPromise).toBe(POPUP_RESULT.AFFIRMATIVE);
    // Focus restored after close
    expect(doc.activeElement).toBe(openerBtn);

    const displayPopup = new Popup('Info', POPUP_TYPE.DISPLAY, '', { allowEscapeClose: false });
    const displayPromise = displayPopup.show();
    expect(doc.querySelector('.popup-button-close')).not.toBeNull();
    doc.querySelector('.popup-button-close')!.click();
    expect(await displayPromise).toBe(POPUP_RESULT.CANCELLED);

    // 3. onClose executes BEFORE dlg removal, and Escape stops propagation
    let dlgPresentInOnClose = false;
    const onClosePopup = new Popup('<img src=x onerror=alert(1)><b>Hello</b>', POPUP_TYPE.TEXT, '', {
      onClose: (p) => {
        dlgPresentInOnClose = Boolean(p.dlg && p.dlg.isConnected);
      },
    });
    const onClosePromise = onClosePopup.show();
    const contentEl = doc.querySelector('.popup-content')!;
    expect(contentEl.innerHTML).not.toMatch(/onerror/i);
    expect(contentEl.innerHTML).toContain('<b>Hello</b>');
    // Theme CSS variables use --ink-* (never --bg-card / --accent)
    const dialogEl = doc.querySelector('.st-compat-popup')!;
    expect(dialogEl.style.cssText).toContain('--ink-surface');
    expect(dialogEl.style.cssText).not.toContain('--bg-card');
    const escEvent = doc.dispatchKeyDown('Escape');
    expect(escEvent.stopped).toBe(true);
    await onClosePromise;
    expect(dlgPresentInOnClose).toBe(true);
    expect(onClosePopup.dlg).toBeNull();

    // 4. Popup.show.input returns null on cancel (not false) and sanitizes header/body
    const inputPromise = Popup.show.input('<script>x()</script>Title', '<img src=x onerror=bad()>Desc', 'init');
    const inputContent = doc.querySelector('.popup-content')!;
    expect(inputContent.innerHTML).toContain('&lt;script&gt;x()&lt;/script&gt;Title');
    expect(inputContent.innerHTML).not.toMatch(/onerror/i);
    doc.querySelector('.popup-button-cancel')!.click();
    expect(await inputPromise).toBeNull();

    // 5. customButtons string shorthand resolves to index + 2 (2, 3, ...)
    const customBtnPromise = callGenericPopup('Pick', POPUP_TYPE.TEXT, '', {
      customButtons: ['Alpha', 'Beta'],
    });
    const customBtns = doc.querySelectorAll('.popup-button-custom');
    expect(customBtns).toHaveLength(2);
    customBtns[1].click();
    expect(await customBtnPromise).toBe(3);

    // 6. customInputs supports checkbox, text, textarea, number
    const multiInputPopup = new Popup('Form', POPUP_TYPE.CONFIRM, '', {
      customInputs: [
        { id: 'flag', label: 'Flag', type: 'checkbox', defaultState: true },
        { id: 'name', label: 'Name', type: 'text', defaultState: 'Alice' },
        { id: 'bio', label: 'Bio', type: 'textarea', defaultState: 'Line1' },
        { id: 'age', label: 'Age', type: 'number', defaultState: 25 },
      ],
    });
    const multiPromise = multiInputPopup.show();
    expect(multiInputPopup.inputResults.get('flag')).toBe(true);
    expect(multiInputPopup.inputResults.get('name')).toBe('Alice');
    expect(multiInputPopup.inputResults.get('bio')).toBe('Line1');
    expect(multiInputPopup.inputResults.get('age')).toBe('25');
    await multiInputPopup.completeAffirmative();
    await multiPromise;
  });

  it('B6 & m7: st-host-toast sanitizes HTML when escapeHtml is false and cancels timers on manual close / clear', () => {
    vi.useFakeTimers();
    const doc = createMockDocument();
    (globalThis as { document?: unknown }).document = doc;

    const toastr = createHostToastr();
    const toast = toastr.info('<img src=x onerror=alert(1)><b>Saved</b>', 'Title', {
      escapeHtml: false,
      timeOut: 3000,
    });
    expect(toast).not.toBeNull();
    expect(toast!.style.cssText).toContain('--ink-');
    const msgDiv = toast!.children[1];
    expect(msgDiv.innerHTML).not.toMatch(/onerror/i);
    expect(msgDiv.innerHTML).toContain('<b>Saved</b>');
    expect(vi.getTimerCount()).toBe(1);

    // clear() cancels all pending timers immediately
    toastr.clear(toast);
    expect(vi.getTimerCount()).toBe(0);

    // Manual click cancels auto-dismiss timer and schedules only fade timer; clear() cancels fade timer too
    const toast2 = toastr.warning('Hello', '', { timeOut: 5000 });
    expect(vi.getTimerCount()).toBe(1);
    (toast2 as unknown as { click: () => void }).click();
    expect(vi.getTimerCount()).toBe(1); // autoTimer cleared, only 180ms fadeTimer remains
    toastr.clear();
    expect(vi.getTimerCount()).toBe(0);
  });
});
