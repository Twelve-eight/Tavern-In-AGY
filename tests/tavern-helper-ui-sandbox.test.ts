import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  escapeHtmlText,
  sanitizeHostHtml,
  sanitizeHostHtmlFallback,
  sanitizeHostHtmlToFragment,
  sanitizeStyleValue,
} from '../src/ui/html-sanitizer.js';
import { buildSandboxedSrcDoc } from '../src/ui/sandbox-shim.js';
import { callGenericPopup, closeAllPopups, isCrossRealmNode, Popup, POPUP_RESULT, POPUP_TYPE } from '../src/ui/st-popup.js';
import { createHostToastr } from '../src/ui/st-host-toast.js';
import { AppView, isManagedIframeSource } from '../src/ui/App.js';
import { DEFAULT_TAVERN_PRESET, toTavernPreset } from '../src/core/tavern-helper-compat.js';
import type { Preset } from '../src/core/types.js';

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

    // 4. m8 & m2: tavernPresetToOaiSettings maps names_behavior & substituteRegex; PresetManager filters 'in_use' and returns truthy string index
    const gSt = gVm.sandboxWindow.SillyTavern as { getContext: () => { getPresetManager: () => Record<string, (...a: unknown[]) => unknown> } };
    const mgr = gSt.getContext().getPresetManager();
    expect(mgr.getAllPresets()).toEqual(['PresetA', 'PresetB']);
    expect(mgr.findPreset('PresetA')).toBe('0');
    expect(Boolean(mgr.findPreset('PresetA'))).toBe(true);
    expect(mgr.findPreset('PresetB')).toBe('1');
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

  // Absorbed from tavern-helper-preset-compat.test.ts (UI / Popup / sandbox-shim coverage)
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
        button: { enabled: false, buttons: [] },
        info: '',
      },
    ],
    samplingMeta: { temperature: 0.85, top_p: 0.9 },
    importedAt: '2026-01-01T00:00:00.000Z',
  };

  it('handles cross-realm DOM nodes and Popup helpers safely', async () => {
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

    const shimCode = extractShimCode(html);
    const posted: Array<Record<string, unknown>> = [];
    const allListeners: Array<(evt: { source: unknown; data: Record<string, unknown> }) => void> = [];
    const parentObj: Record<string, unknown> = {
      postMessage(msg: Record<string, unknown>) {
        posted.push(msg);
        if (msg.type === 'tavern:presetGet') {
          queueMicrotask(() => {
            const found = msg.name === 'Other Preset';
            for (const fn of allListeners) {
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
            for (const fn of allListeners) {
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
            for (const fn of allListeners) {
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

    const { sandboxWindow, listeners } = createSandboxVm(shimCode, parentObj);
    allListeners.push(...listeners);

    const th = sandboxWindow.TavernHelper as Record<string, (...args: unknown[]) => unknown>;
    const st = sandboxWindow.SillyTavern as { getContext: () => Record<string, unknown> };
    const toastr = sandboxWindow.toastr as {
      options: Record<string, unknown>;
      info: (msg: string, title?: string) => unknown;
      clear: () => void;
    };

    expect(th.getPresetNames()).toEqual(['in_use', 'Test Preset', 'Other Preset']);
    expect(th.getLoadedPresetName()).toBe('Test Preset');
    expect(parentObj.TavernHelper).toBe(th);
    expect((th as unknown as { default_preset: { prompts: unknown[] } }).default_preset.prompts.length).toBeGreaterThanOrEqual(12);

    expect(() => th.getPreset('Other Preset')).toThrow(/not yet cached/i);
    const updatedOther = (await th.updatePresetWith('Other Preset', (cur: { prompts: Array<{ id: string; enabled: boolean }> }) => {
      const target = cur.prompts.find((x) => x.id === 'other_prompt');
      if (target) target.enabled = true;
      return cur;
    })) as { prompts: Array<{ id: string; enabled: boolean }> };
    expect(updatedOther.prompts.find((x) => x.id === 'other_prompt')?.enabled).toBe(true);
    expect(updatedOther.prompts.length).toBeGreaterThanOrEqual(13);

    const otherCharRx = (await th.updateTavernRegexesWith(
      (list: Array<{ script_name: string; enabled: boolean }>) => list.map((r) => ({ ...r, enabled: false })),
      { type: 'character', name: 'OtherChar' },
    )) as Array<{ script_name: string; enabled: boolean }>;
    expect(otherCharRx).toHaveLength(1);
    expect(otherCharRx[0].script_name).toBe('Other Char Regex');
    expect(otherCharRx[0].enabled).toBe(false);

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
    expect(th.formatAsTavernRegexedString('hello {{user}}', 'ai_output', 'display')).toBe('world {{user}}');

    const stCtx = st.getContext();
    expect(stCtx.mainApi).toBe('openai');
    expect(typeof stCtx.saveSettingsDebounced).toBe('function');
    expect(typeof stCtx.substituteParams).toBe('function');
    const mgr = (stCtx.getPresetManager as (api: string) => Record<string, (...a: unknown[]) => unknown>)('openai');
    expect(mgr.getAllPresets()).toEqual(['Test Preset', 'Other Preset']);
    expect(mgr.findPreset('Test Preset')).toBe('0');
    expect(mgr.findPreset('Other Preset')).toBe('1');
    expect(mgr.getSelectedPreset()).toBe(0);
    expect(mgr.getCompletionPresetByName('NonExistent')).toBeUndefined();
    expect(mgr.readPresetExtensionField({ path: 'my_panel_config.theme' })).toBe('neon');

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

    toastr.options.timeOut = 2000;
    toastr.info('Saved!', 'Preset');
    expect(posted.some((m) => m.type === 'tavern:toast' && m.level === 'info' && m.title === 'Preset' && m.text === 'Saved!')).toBe(true);

    const btns = th.replaceScriptButtons('script-a', [{ name: 'Open', visible: true }]) as Array<{ name: string }>;
    expect(btns).toEqual([{ name: 'Open', visible: true }]);
    const allBtns = th.getAllEnabledScriptButtons() as Record<string, Array<{ button_id: string; button_name: string }>>;
    expect(allBtns['script-a']).toEqual([{ button_id: 'script_button::script-a::Open', button_name: 'Open' }]);
    th.replaceScriptInfo('info-v2', 'script-a');
    expect(th.getScriptInfo('script-a')).toBe('info-v2');
  });

  it('parentProxy preserves constructor, static properties, rootjQuery singleton, cardSync/presetSync, and pagehide cleanup', async () => {
    const tp = toTavernPreset(samplePreset);
    const html = buildSandboxedSrcDoc('<div></div>', {
      widgetId: 'w-proxy-test',
      cardId: 'card-a',
      charName: 'CharA',
      userName: 'UserA',
      statData: {},
      helperRuntime: true,
      allowHostDomMount: true,
      presetNames: ['Test Preset'],
      activePresetName: 'Test Preset',
      activePresetData: tp as unknown as Record<string, unknown>,
      globalRegexes: [],
      presetRegexes: [],
      charRegexes: [],
    });
    const shimCode = extractShimCode(html);

    const posted: Array<Record<string, unknown>> = [];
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
    const { sandboxWindow, listeners, pagehideListeners } = createSandboxVm(shimCode, parentObj);

    expect(sandboxWindow.parent).not.toBe(parentObj);
    const th = sandboxWindow.TavernHelper as Record<string, (...args: unknown[]) => unknown>;
    let buttonClicked = 0;
    th.eventOn('script_button::s1::Go', () => { buttonClicked++; });
    for (const fn of listeners) {
      fn({ source: parentObj, data: { type: 'tavern:scriptButtonClick', scriptId: 's1', buttonName: 'Go' } });
    }
    expect(buttonClicked).toBe(1);

    for (const fn of listeners) {
      fn({ source: parentObj, data: { type: 'tavern:prepareGeneration', requestId: 'prep-1', userText: 'hi', emitHostEvents: false } });
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(posted.some((m) => m.type === 'tavern:prepareGenerationResult' && m.requestId === 'prep-1')).toBe(true);

    const proxiedParent = sandboxWindow.parent as { Popup: typeof FakePopup };
    expect(proxiedParent.Popup.show.confirm()).toBe('confirmed');
    expect(new proxiedParent.Popup('ok').arg).toBe('ok');

    const jq = sandboxWindow.$ as (sel: unknown) => unknown;
    const origProto = Object.getPrototypeOf(rootJQuerySingleton);
    jq(() => {});
    expect(Object.getPrototypeOf(rootJQuerySingleton)).toBe(origProto);

    for (const fn of listeners) {
      fn({ source: parentObj, data: { type: 'tavern:cardSync', cardId: 'card-b', charName: 'CharB', charData: { name: 'CharB' } } });
    }
    expect(th.getCurrentCharacterName()).toBe('CharB');

    for (const fn of listeners) {
      fn({ source: parentObj, data: { type: 'tavern:presetSync', activePresetName: '', activePresetData: null } });
    }
    expect(() => th.getPreset('in_use')).toThrow(/No active preset loaded/);

    expect(parentObj.TavernHelper).toBe(th);
    for (const fn of pagehideListeners) fn();
    expect(parentObj.TavernHelper).toBeUndefined();
  });

  // =========================================================================
  // R2 Adversarial Regressions (B1, B2, M1, M2, M3, m1-m6)
  // =========================================================================

  it('R2-B1: App.tsx has zero React Hook calls after early return and AppView renders cleanly without Error #310', () => {
    const appSource = fs.readFileSync(path.resolve(process.cwd(), 'src/ui/App.tsx'), 'utf8');
    const earlyReturnIdx = appSource.indexOf('if (!data || data.panelPreview)');
    expect(earlyReturnIdx).toBeGreaterThan(0);

    // Positive control: hooks exist BEFORE the early return
    const beforeEarlyReturn = appSource.slice(0, earlyReturnIdx);
    const hookRe = /\buse(?:State|Effect|LayoutEffect|Memo|Callback|Ref|Reducer|Context|ImperativeHandle|SyncExternalStore|Transition|DeferredValue|Id)\s*\(/g;
    expect(beforeEarlyReturn.match(hookRe)?.length ?? 0).toBeGreaterThan(20);

    // Negative assertion: ZERO React Hook calls anywhere after the early return
    const afterEarlyReturn = appSource.slice(earlyReturnIdx);
    expect(afterEarlyReturn.match(hookRe)).toBeNull();

    // Verify MutationObserver hook tracks full bootstrap readiness (data && !data.panelPreview)
    expect(beforeEarlyReturn).toContain('const hasFullBootstrap = Boolean(data && !data.panelPreview);');
    expect(beforeEarlyReturn).toContain('[allowHostDomHelperMount, hasFullBootstrap]');

    // Dynamic SSR render of AppView confirms Hook sequence does not throw on initial null bootstrap
    const html = renderToStaticMarkup(React.createElement(AppView));
    expect(html).toContain('TavernInAGY');
  });

  it('R2-B2: html-sanitizer blocks slash/quote/CSS/mXSS bypasses, prevents entity amplification, and builds safe DocumentFragments', () => {
    // 1. Slash attribute separator bypass
    const slashImg = sanitizeHostHtmlFallback('<img/onerror=alert(1) src=x>');
    expect(slashImg).not.toMatch(/onerror/i);
    expect(slashImg).toContain('<img src="x">');

    // 2. Foreign-namespace <svg/onload=...> stripped completely
    expect(sanitizeHostHtmlFallback('<svg/onload=alert(1)>')).toBe('');
    expect(sanitizeHostHtmlFallback('<svg/onload=alert(1)><script>alert(2)</script></svg><b>ok</b>')).toBe('<b>ok</b>');

    // 3. Unquoted attribute containing stray quote
    const quoteImg = sanitizeHostHtmlFallback(`<img src=x title=a'b onerror=alert(1)>`);
    expect(quoteImg).not.toMatch(/onerror/i);
    expect(quoteImg).toContain('src="x"');
    expect(quoteImg).toContain('title="a&#39;b"');

    // 4. CSS comment + backslash hex escape + position:fixed bypasses
    const cssComment = sanitizeHostHtmlFallback('<div style="background:url(/*a*/data:image/svg+xml;base64,PHN2Zz4=)">x</div>');
    expect(cssComment).not.toMatch(/url\(/i);
    expect(cssComment).not.toMatch(/style=/i);
    expect(cssComment).toBe('<div>x</div>');

    const cssHex = sanitizeHostHtmlFallback('<div style="background:\\65xpression(alert(1))">x</div>');
    expect(cssHex).not.toMatch(/expression/i);
    expect(cssHex).not.toMatch(/style=/i);
    expect(cssHex).toBe('<div>x</div>');

    expect(sanitizeStyleValue('position: fixed; inset: 0; color: #fff')).toBe('inset: 0; color: #fff');
    expect(sanitizeStyleValue('background: url(https://evil.example/track.png)')).toBe('');

    // 5. Entity preservation (ZERO 8x/16x amplification)
    expect(sanitizeHostHtmlFallback('<img title="--&gt;">')).toBe('<img title="--&gt;">');
    expect(sanitizeHostHtmlFallback('<a href="https://example.com/?a=1&amp;b=2">ok</a>')).toBe(
      '<a href="https://example.com/?a=1&amp;b=2">ok</a>',
    );

    // 6. <math> / <noembed> mXSS vectors stripped
    const mxssMath = '<math><mtext><table><mglyph><noembed><!--</noembed><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">';
    const cleanedMath = sanitizeHostHtmlFallback(mxssMath);
    expect(cleanedMath).not.toMatch(/<math\b/i);
    expect(cleanedMath).not.toMatch(/<noembed\b/i);
    expect(cleanedMath).not.toMatch(/onerror\s*=/i);

    const mxssNoembed = '<noembed><!--</noembed><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">';
    const cleanedNoembed = sanitizeHostHtmlFallback(mxssNoembed);
    expect(cleanedNoembed).not.toMatch(/<noembed\b/i);
    expect(cleanedNoembed).toBe('<img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">');

    // 7. DOM-mode sanitizeHostHtmlToFragment builds fresh allowlisted HTML-namespace nodes directly
    interface MiniNode {
      nodeType: number;
      nodeValue?: string;
      tagName?: string;
      namespaceURI?: string;
      attributes?: Array<{ name: string; value: string }>;
      childNodes: MiniNode[];
      appendChild: (child: MiniNode) => MiniNode;
      setAttribute?: (k: string, v: string) => void;
    }
    const makeMiniNode = (
      nodeType: number,
      tagName?: string,
      namespaceURI = 'http://www.w3.org/1999/xhtml',
      attrs: Array<{ name: string; value: string }> = [],
      nodeValue?: string,
    ): MiniNode => {
      const node: MiniNode = {
        nodeType,
        tagName: tagName?.toUpperCase(),
        namespaceURI,
        attributes: attrs,
        nodeValue,
        childNodes: [],
        appendChild(child: MiniNode) {
          node.childNodes.push(child);
          return child;
        },
        setAttribute(k: string, v: string) {
          node.attributes!.push({ name: k, value: v });
        },
      };
      return node;
    };

    const fakeDoc = {
      createDocumentFragment: () => makeMiniNode(11),
      createTextNode: (text: string) => makeMiniNode(3, undefined, undefined, [], text),
      createElement(tag: string) {
        if (tag === 'template') {
          const content = makeMiniNode(11);
          // Populate template content with a mix of foreign-namespace <svg>, <noembed>, dangerous attrs, and safe <b>
          const svgEl = makeMiniNode(1, 'svg', 'http://www.w3.org/2000/svg', [{ name: 'onload', value: 'alert(1)' }]);
          svgEl.appendChild(makeMiniNode(1, 'script', 'http://www.w3.org/2000/svg', [], undefined));
          const noembedEl = makeMiniNode(1, 'noembed');
          noembedEl.appendChild(makeMiniNode(3, undefined, undefined, [], '<!--'));
          const safeDiv = makeMiniNode(1, 'div', 'http://www.w3.org/1999/xhtml', [
            { name: 'onclick', value: 'evil()' },
            { name: 'style', value: 'color: red; background: \\65xpression(1); position: fixed' },
            { name: 'data-ok', value: 'yes' },
          ]);
          safeDiv.appendChild(makeMiniNode(3, undefined, undefined, [], 'SafeText'));
          const styledSpan = makeMiniNode(1, 'span', 'http://www.w3.org/1999/xhtml', [
            { name: 'style', value: 'position: fixed; color: red; font-weight: bold' },
          ]);
          styledSpan.appendChild(makeMiniNode(3, undefined, undefined, [], 'Styled'));
          content.appendChild(svgEl);
          content.appendChild(noembedEl);
          content.appendChild(makeMiniNode(8, undefined, undefined, [], 'comment'));
          content.appendChild(safeDiv);
          content.appendChild(styledSpan);
          return {
            content,
            set innerHTML(_v: string) {},
          };
        }
        return makeMiniNode(1, tag);
      },
    } as unknown as Document;

    const frag = sanitizeHostHtmlToFragment('ignored-by-mock', fakeDoc) as unknown as MiniNode;
    expect(frag.childNodes).toHaveLength(2);
    const rebuiltDiv = frag.childNodes[0];
    expect(rebuiltDiv.tagName).toBe('DIV');
    // Attack style containing decoded expression() is fail-closed dropped entirely
    expect(rebuiltDiv.attributes).toEqual([{ name: 'data-ok', value: 'yes' }]);
    expect(rebuiltDiv.childNodes[0].nodeValue).toBe('SafeText');
    const rebuiltSpan = frag.childNodes[1];
    expect(rebuiltSpan.tagName).toBe('SPAN');
    // Benign style strips position:fixed while retaining safe visual CSS
    expect(rebuiltSpan.attributes).toEqual([{ name: 'style', value: 'color: red; font-weight: bold' }]);

    // 8. Popup.show.text sanitizes only ONCE (no 16x entity amplification)
    const doc = createMockDocument();
    (globalThis as { document?: unknown }).document = doc;
    const p = Popup.show.text('Hdr', '<img title="--&gt;">');
    const popupContent = doc.querySelector('.popup-content')!;
    expect(popupContent.innerHTML).toBe('<h3>Hdr</h3><div><img title="--&gt;"></div>');
    doc.querySelector('.popup-button-ok')!.click();
    return p;
  });

  it('R2-M1: dual-runtime $(window.parent).on(...) teardown preserves surviving global runtime listeners & jQuery expando', () => {
    const globalHtml = buildSandboxedSrcDoc('<div></div>', {
      widgetId: 'w-global-m1',
      scopeMode: 'global',
      charName: 'Alice',
      userName: 'Bob',
      statData: {},
      helperRuntime: true,
      allowHostDomMount: true,
    });
    const scopedHtml = buildSandboxedSrcDoc('<div></div>', {
      widgetId: 'w-scoped-m1',
      scopeMode: 'scoped',
      charName: 'Alice',
      userName: 'Bob',
      statData: {},
      helperRuntime: true,
      allowHostDomMount: true,
    });

    // Simulate real jQuery 3.7.1 shared expando + single native eventHandle per (target, eventType)
    const EXPANDO = 'jQuery37100001';
    const dataCache = new Map<number, { events: Record<string, Array<{ ns: string; fn: () => void }>>; handle?: () => void }>();
    let nextCacheId = 1;
    const nativeListeners = new Map<object, Map<string, Set<() => void>>>();

    const addNative = (target: object, type: string, fn: () => void) => {
      let byType = nativeListeners.get(target);
      if (!byType) { byType = new Map(); nativeListeners.set(target, byType); }
      let set = byType.get(type);
      if (!set) { set = new Set(); byType.set(type, set); }
      set.add(fn);
    };
    const removeNative = (target: object, type: string, fn: () => void) => {
      nativeListeners.get(target)?.get(type)?.delete(fn);
    };
    const triggerNative = (target: object, type: string) => {
      for (const fn of Array.from(nativeListeners.get(target)?.get(type) ?? [])) fn();
    };

    const makeRealLikeJQuery = () => {
      const jq = function (sel: unknown) {
        const elems = Array.isArray(sel) ? sel : [sel];
        const obj: Record<string, unknown> = {
          jquery: '3.7.1',
          length: elems.length,
        };
        elems.forEach((el, i) => { obj[i] = el; });
        Object.setPrototypeOf(obj, jq.fn);
        return obj;
      };
      jq.expando = EXPANDO;
      jq.fn = {
        jquery: '3.7.1',
        on(this: Record<number, Record<string, unknown>> & { length: number }, events: string, handler: () => void) {
          const [type, ...nsParts] = events.split('.');
          const ns = nsParts.join('.');
          for (let i = 0; i < this.length; i += 1) {
            const elem = this[i];
            let id = elem[EXPANDO] as number | undefined;
            if (!id) {
              id = nextCacheId++;
              elem[EXPANDO] = id;
            }
            let entry = dataCache.get(id);
            if (!entry) {
              entry = { events: {} };
              dataCache.set(id, entry);
            }
            if (!entry.events[type]) {
              entry.events[type] = [];
              const sharedHandle = () => {
                for (const h of [...entry!.events[type]]) h.fn();
              };
              entry.handle = sharedHandle;
              (elem.addEventListener as (t: string, f: () => void) => void)(type, sharedHandle);
            }
            entry.events[type].push({ ns, fn: handler });
          }
          return this;
        },
        off(this: Record<number, Record<string, unknown>> & { length: number }, events: string) {
          const ns = events.startsWith('.') ? events.slice(1) : events.split('.').slice(1).join('.');
          for (let i = 0; i < this.length; i += 1) {
            const elem = this[i];
            const id = elem[EXPANDO] as number | undefined;
            if (!id) continue;
            const entry = dataCache.get(id);
            if (!entry) continue;
            for (const type of Object.keys(entry.events)) {
              entry.events[type] = entry.events[type].filter((h) => h.ns !== ns);
            }
          }
          return this;
        },
      };
      return jq;
    };

    const parentJQuery = makeRealLikeJQuery();
    const parentDoc: Record<string, unknown> = {
      createElement: () => ({ nodeType: 1, setAttribute() {} }),
      createElementNS: () => ({ nodeType: 1, setAttribute() {} }),
      querySelectorAll: () => [],
      addEventListener(type: string, fn: () => void) { addNative(parentDoc, type, fn); },
      removeEventListener(type: string, fn: () => void) { removeNative(parentDoc, type, fn); },
    };
    const parentObj: Record<string, unknown> = {
      $: parentJQuery,
      jQuery: parentJQuery,
      document: parentDoc,
      postMessage() {},
      addEventListener(type: string, fn: () => void) { addNative(parentObj, type, fn); },
      removeEventListener(type: string, fn: () => void) { removeNative(parentObj, type, fn); },
    };

    const sVm = createSandboxVm(extractShimCode(scopedHtml), parentObj);
    const gVm = createSandboxVm(extractShimCode(globalHtml), parentObj);

    let scopedResizeHits = 0;
    let globalResizeHits = 0;
    let scopedDocHits = 0;
    let globalDocHits = 0;

    // Scoped binds FIRST (so it triggers initial expando & native listener creation), then global binds SECOND
    const sJq = sVm.sandboxWindow.$ as (sel: unknown) => { on: (ev: string, fn: () => void) => void };
    const gJq = gVm.sandboxWindow.$ as (sel: unknown) => { on: (ev: string, fn: () => void) => void };
    sJq(sVm.sandboxWindow.parent).on('resize', () => { scopedResizeHits += 1; });
    gJq(gVm.sandboxWindow.parent).on('resize', () => { globalResizeHits += 1; });
    sJq((sVm.sandboxWindow.parent as { document: unknown }).document).on('keydown', () => { scopedDocHits += 1; });
    gJq((gVm.sandboxWindow.parent as { document: unknown }).document).on('keydown', () => { globalDocHits += 1; });

    // Unload scoped runtime
    for (const fn of sVm.pagehideListeners) fn();

    // Global runtime's expando and native listeners MUST survive completely intact
    expect(parentObj[EXPANDO]).toBeDefined();
    expect(parentDoc[EXPANDO]).toBeDefined();
    expect(nativeListeners.get(parentObj)?.get('resize')?.size).toBe(1);
    expect(nativeListeners.get(parentDoc)?.get('keydown')?.size).toBe(1);

    triggerNative(parentObj, 'resize');
    triggerNative(parentDoc, 'keydown');
    expect(scopedResizeHits).toBe(0);
    expect(globalResizeHits).toBe(1);
    expect(scopedDocHits).toBe(0);
    expect(globalDocHits).toBe(1);
  });

  it('R2-M2: parentDocumentProxy forwards set/has/defineProperty/deleteProperty to target so WebIDL setters pass brand check', () => {
    const html = buildSandboxedSrcDoc('<div></div>', {
      widgetId: 'w-m2',
      charName: 'Alice',
      userName: 'Bob',
      statData: {},
      helperRuntime: true,
      allowHostDomMount: true,
    });
    const shimCode = extractShimCode(html);

    let docTitle = 'init';
    const parentDoc: Record<string, unknown> = {
      createElement: () => ({ nodeType: 1, setAttribute() {} }),
      createElementNS: () => ({ nodeType: 1, setAttribute() {} }),
      querySelectorAll: () => [],
    };
    Object.defineProperty(parentDoc, 'title', {
      configurable: true,
      enumerable: true,
      get() {
        if (this !== parentDoc) throw new TypeError('Illegal getter invocation');
        return docTitle;
      },
      set(val: string) {
        if (this !== parentDoc) throw new TypeError('Illegal setter invocation');
        docTitle = String(val);
      },
    });
    const parentObj: Record<string, unknown> = {
      $: Object.assign(() => ({ jquery: '3.7.1' }), { fn: { jquery: '3.7.1' } }),
      document: parentDoc,
      postMessage() {},
    };

    const { sandboxWindow } = createSandboxVm(shimCode, parentObj);
    const proxiedDoc = (sandboxWindow.parent as { document: Record<string, unknown> }).document;

    expect('title' in proxiedDoc).toBe(true);
    expect(proxiedDoc.title).toBe('init');
    expect(() => { proxiedDoc.title = 'updated-title'; }).not.toThrow();
    expect(docTitle).toBe('updated-title');
    expect(proxiedDoc.title).toBe('updated-title');

    Object.defineProperty(proxiedDoc, 'customFlag', { value: 42, configurable: true, writable: true });
    expect(parentDoc.customFlag).toBe(42);
    delete proxiedDoc.customFlag;
    expect('customFlag' in parentDoc).toBe(false);
  });

  it('R2-M3: allowHostDomMount: false prevents initializeGlobal from polluting HOST_PARENT while working locally', async () => {
    const html = buildSandboxedSrcDoc('<div></div>', {
      widgetId: 'w-m3',
      charName: 'Alice',
      userName: 'Bob',
      statData: {},
      helperRuntime: true,
      allowHostDomMount: false,
    });
    const shimCode = extractShimCode(html);
    const parentObj: Record<string, unknown> = {
      document: {},
      postMessage() {},
    };

    const { sandboxWindow } = createSandboxVm(shimCode, parentObj);
    const initGlobal = sandboxWindow.initializeGlobal as (name: string, val: unknown) => void;
    const waitGlobal = sandboxWindow.waitGlobalInitialized as (name: string) => Promise<unknown>;

    const pending = waitGlobal('privateHelper');
    initGlobal('privateHelper', { version: 2 });
    await expect(pending).resolves.toEqual({ version: 2 });
    expect(sandboxWindow.privateHelper).toEqual({ version: 2 });
    expect(parentObj.privateHelper).toBeUndefined();
    expect(parentObj.__TAVERN_SHARED_GLOBALS__).toBeUndefined();
    expect(parentObj.__TAVERN_PENDING_GLOBALS__).toBeUndefined();
  });

  it('R2-m1 & m2: deletePreset/renamePreset keep LAST_CONFIRMED_PRESET_NAME synced and PresetManager.selectPreset accepts string index "0"', async () => {
    const presetA = structuredClone(DEFAULT_TAVERN_PRESET) as unknown as Record<string, unknown>;
    const html = buildSandboxedSrcDoc('<div></div>', {
      widgetId: 'w-m1m2',
      charName: 'Alice',
      userName: 'Bob',
      statData: {},
      helperRuntime: true,
      allowHostDomMount: false,
      presetNames: ['PresetA', 'PresetB'],
      activePresetName: 'PresetA',
      activePresetData: presetA,
    });
    const shimCode = extractShimCode(html);
    const allListeners: Array<(evt: { source: unknown; data: Record<string, unknown> }) => void> = [];
    const loadedNames: string[] = [];
    const parentObj: Record<string, unknown> = {
      postMessage(msg: Record<string, unknown>) {
        if (msg.type === 'tavern:presetLoad') {
          loadedNames.push(String(msg.name));
          queueMicrotask(() => {
            for (const fn of allListeners) {
              fn({ source: parentObj, data: { type: 'tavern:presetMutationResult', requestId: msg.requestId, ok: true } });
              fn({ source: parentObj, data: { type: 'tavern:presetSync', activePresetName: String(msg.name), activePresetData: presetA } });
            }
          });
        } else if (
          msg.type === 'tavern:presetDelete' ||
          msg.type === 'tavern:presetReplace' ||
          msg.type === 'tavern:presetRename'
        ) {
          queueMicrotask(() => {
            for (const fn of allListeners) {
              fn({ source: parentObj, data: { type: 'tavern:presetMutationResult', requestId: msg.requestId, ok: true, preset: msg.preset ?? presetA } });
            }
          });
        }
      },
    };
    const { sandboxWindow, listeners } = createSandboxVm(shimCode, parentObj);
    allListeners.push(...listeners);
    const th = sandboxWindow.TavernHelper as Record<string, (...a: unknown[]) => unknown>;
    const st = sandboxWindow.SillyTavern as { getContext: () => { getPresetManager: () => Record<string, (...a: unknown[]) => unknown> } };

    let presetChangedHits = 0;
    th.eventOn('preset_changed', () => { presetChangedHits += 1; });

    // m1-a: delete active preset -> recreate with same name -> load must emit PRESET_CHANGED
    await th.deletePreset('PresetA');
    await th.createPreset('PresetA', presetA);
    th.loadPreset('PresetA');
    await new Promise((r) => setTimeout(r, 15));
    expect(presetChangedHits).toBe(1);

    // m1-b: rename active preset -> host presetSync with new name must NOT spuriously emit PRESET_CHANGED
    await th.renamePreset('PresetA', 'PresetA_Renamed');
    for (const fn of allListeners) {
      fn({ source: parentObj, data: { type: 'tavern:presetSync', presetNames: ['PresetB', 'PresetA_Renamed'], activePresetName: 'PresetA_Renamed', activePresetData: presetA } });
    }
    expect(presetChangedHits).toBe(1);

    // m2: findPreset returns truthy "0" and selectPreset("0") resolves first preset
    const mgr = st.getContext().getPresetManager();
    const firstVal = mgr.findPreset('PresetB');
    expect(firstVal).toBe('0');
    expect(Boolean(firstVal)).toBe(true);
    expect(mgr.selectPreset(firstVal)).toBe(true);
    expect(loadedNames.at(-1)).toBe('PresetB');
  });

  it('R2-m3: st-popup aligns input cancel/custom-button values, onClosing veto reset, focus timer cancellation, string classes, and closeAllPopups', async () => {
    vi.useFakeTimers();
    const doc = createMockDocument();
    (globalThis as { document?: unknown }).document = doc;
    (globalThis as { HTMLInputElement?: unknown }).HTMLInputElement = doc.MockElement;
    (globalThis as { HTMLTextAreaElement?: unknown }).HTMLTextAreaElement = class extends doc.MockElement {};

    const opener = doc.createElement('button');
    doc.body.appendChild(opener);
    opener.focus();

    // 1. POPUP_TYPE.INPUT cancel resolves Popup.show() to false (while Popup.show.input returns null)
    const rawInputPopup = new Popup('Enter name', POPUP_TYPE.INPUT, 'Alice');
    const rawCancelPromise = rawInputPopup.show();
    doc.querySelector('.popup-button-cancel')!.click();
    expect(await rawCancelPromise).toBe(false);
    // Focus timer was cancelled before firing — advancing timers must NOT steal focus from opener
    vi.runAllTimers();
    expect(doc.activeElement).toBe(opener);

    // 2. POPUP_TYPE.INPUT custom button (result >= 1) preserves typed input & string classes split by whitespace
    const customInputPopup = new Popup('Prompt', POPUP_TYPE.INPUT, 'typed-value', {
      customButtons: [{ text: 'Save Draft', classes: 'redWarningBG extraCls', result: POPUP_RESULT.CUSTOM1 }],
    });
    const customInputPromise = customInputPopup.show();
    const customBtn = doc.querySelector('.popup-button-custom')!;
    expect(customBtn.className.split(/\s+/)).toContain('redWarningBG');
    expect(customBtn.className.split(/\s+/)).toContain('extraCls');
    expect(customBtn.className).not.toContain('r e d');
    customBtn.click();
    expect(await customInputPromise).toBe('typed-value');

    // 3. onClosing returning false resets popup.result and popup.value to undefined
    let allowClose = false;
    const vetoPopup = new Popup('Confirm?', POPUP_TYPE.CONFIRM, '', {
      onClosing: () => allowClose,
    });
    const vetoPromise = vetoPopup.show();
    await vetoPopup.completeAffirmative();
    expect(vetoPopup.result).toBeUndefined();
    expect(vetoPopup.value).toBeUndefined();
    expect(Popup.util.isPopupOpen()).toBe(true);

    // Non-input popup moves focus inside dialog when 0ms focus timer runs
    vi.runAllTimers();
    expect(vetoPopup.dlg!.contains(doc.activeElement)).toBe(true);

    allowClose = true;
    await vetoPopup.completeAffirmative();
    expect(await vetoPromise).toBe(POPUP_RESULT.AFFIRMATIVE);
    expect(doc.activeElement).toBe(opener);

    // 4. closeAllPopups closes open popups cleanly (m5 support)
    const danglingPopup = new Popup('Open', POPUP_TYPE.TEXT);
    const danglingPromise = danglingPopup.show();
    expect(Popup.util.isPopupOpen()).toBe(true);
    closeAllPopups();
    expect(await danglingPromise).toBeNull();
    expect(Popup.util.isPopupOpen()).toBe(false);
  });
});
