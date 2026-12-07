/**
 * SillyTavern-compatible Popup / callGenericPopup implementation for TavernInAGY.
 * Handles cross-realm DOM nodes / jQuery collections passed from sandbox iframes.
 */
import { canUseTemplateDomSanitizer, escapeHtmlText, sanitizeHostHtml, sanitizeHostHtmlToFragment } from './html-sanitizer';

export const POPUP_TYPE = {
  TEXT: 1,
  CONFIRM: 2,
  INPUT: 3,
  DISPLAY: 4,
  CROP: 5,
} as const;

export const POPUP_RESULT = {
  AFFIRMATIVE: 1,
  NEGATIVE: 0,
  CANCELLED: null,
  CUSTOM1: 1001,
  CUSTOM2: 1002,
  CUSTOM3: 1003,
  CUSTOM4: 1004,
  CUSTOM5: 1005,
  CUSTOM6: 1006,
  CUSTOM7: 1007,
  CUSTOM8: 1008,
  CUSTOM9: 1009,
} as const;

export interface PopupCustomButton {
  text: string;
  classes?: string | string[];
  action?: () => void;
  appendAtEnd?: boolean;
  result?: number;
}

export interface PopupCustomInput {
  id: string;
  label: string;
  tooltip?: string;
  type?: 'checkbox' | 'text' | 'textarea' | 'number';
  defaultState?: boolean | string | number;
}

export interface GenericPopupOptions {
  okButton?: string | boolean;
  cancelButton?: string | boolean;
  rows?: number;
  wide?: boolean;
  wider?: boolean;
  large?: boolean;
  transparent?: boolean;
  allowHorizontalScrolling?: boolean;
  allowVerticalScrolling?: boolean;
  defaultResult?: number | null;
  leftAlign?: boolean;
  allowEscapeClose?: boolean;
  customButtons?: Array<string | PopupCustomButton>;
  customInputs?: PopupCustomInput[];
  onOpen?: (popup: Popup) => void | Promise<void>;
  onClosing?: (popup: Popup) => boolean | Promise<boolean>;
  onClose?: (popup: Popup) => void | Promise<void>;
}

/** Cross-realm safe DOM Node check (works for nodes created inside child iframes). */
export function isCrossRealmNode(value: unknown): value is Node {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof (value as { nodeType?: unknown }).nodeType === 'number' &&
      typeof (value as { nodeName?: unknown }).nodeName === 'string' &&
      typeof (value as { cloneNode?: unknown }).cloneNode === 'function',
  );
}

function safeAppendNode(container: HTMLElement, node: Node): void {
  try {
    container.appendChild(node);
  } catch {
    // Fallback gracefully if a cross-realm or pseudo node cannot be adopted
  }
}

function setSanitizedHtml(container: HTMLElement, html: string): void {
  const doc = container.ownerDocument;
  if (canUseTemplateDomSanitizer(doc)) {
    container.textContent = '';
    container.appendChild(sanitizeHostHtmlToFragment(html, doc));
    return;
  }
  container.innerHTML = sanitizeHostHtml(html, doc);
}

function appendContent(container: HTMLElement, content: unknown): void {
  if (content == null) return;
  if (typeof content === 'string') {
    setSanitizedHtml(container, content);
    return;
  }
  if (isCrossRealmNode(content)) {
    safeAppendNode(container, content);
    return;
  }
  // jQuery-like wrapper or NodeList / array of nodes (cross-realm safe)
  const maybeJq = content as { [key: number]: unknown; length?: number };
  if (typeof maybeJq === 'object' && typeof maybeJq.length === 'number') {
    for (let i = 0; i < maybeJq.length; i++) {
      const node = maybeJq[i];
      if (isCrossRealmNode(node)) {
        safeAppendNode(container, node);
      } else if (typeof node === 'string') {
        const span = container.ownerDocument.createElement('span');
        setSanitizedHtml(span, node);
        container.appendChild(span);
      }
    }
    return;
  }
  container.textContent = String(content);
}

const activePopups = new Set<Popup>();

export function closeAllPopups(): void {
  for (const popup of Array.from(activePopups)) {
    try {
      void popup.completeCancelled();
    } catch {
      // ignore
    }
  }
  activePopups.clear();
  if (typeof document !== 'undefined') {
    try {
      document.querySelectorAll('.st-compat-popup-overlay').forEach((el) => el.remove());
    } catch {
      // ignore
    }
  }
}

export class Popup {
  content: HTMLElement | null = null;
  rawContent: unknown;
  type: number;
  inputValue: string;
  options: GenericPopupOptions;
  result: unknown = null;
  value: unknown = null;
  dlg: HTMLDivElement | null = null;
  body: HTMLDivElement | null = null;
  inputResults = new Map<string, boolean | string>();
  private mainInputEl: HTMLInputElement | HTMLTextAreaElement | null = null;
  private lastFocus: HTMLElement | null = null;
  private resolver: ((value: unknown) => void) | null = null;
  private openPromise: Promise<unknown> | null = null;
  private keydownHandler: ((e: KeyboardEvent) => void) | null = null;
  private focusTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private closing = false;

  static util = {
    isPopupOpen(): boolean {
      if (typeof document === 'undefined') return false;
      return document.querySelectorAll('.st-compat-popup-overlay').length > 0;
    },
  };

  static show = {
    text(header: string, text: string, options: GenericPopupOptions = {}): Promise<unknown> {
      const rawText = String(text ?? '');
      const html = header ? `<h3>${escapeHtmlText(header)}</h3><div>${rawText}</div>` : rawText;
      return callGenericPopup(html, POPUP_TYPE.TEXT, '', options);
    },
    confirm(header: string, text: string, options: GenericPopupOptions = {}): Promise<unknown> {
      const rawText = String(text ?? '');
      const html = header ? `<h3>${escapeHtmlText(header)}</h3><div>${rawText}</div>` : rawText;
      return callGenericPopup(html, POPUP_TYPE.CONFIRM, '', options);
    },
    async input(header: string, text: string, defaultValue = '', options: GenericPopupOptions = {}): Promise<string | null> {
      const rawText = String(text ?? '');
      const html = header ? `<h3>${escapeHtmlText(header)}</h3><div>${rawText}</div>` : rawText;
      const res = await callGenericPopup(html, POPUP_TYPE.INPUT, defaultValue, options);
      return typeof res === 'string' ? res : null;
    },
    display(content: unknown, options: GenericPopupOptions = {}): Promise<unknown> {
      return callGenericPopup(content, POPUP_TYPE.DISPLAY, '', options);
    },
  };

  constructor(
    content: unknown,
    type: number = POPUP_TYPE.TEXT,
    inputValue = '',
    options: GenericPopupOptions = {},
  ) {
    this.rawContent = content;
    this.type = type;
    this.inputValue = inputValue ?? '';
    this.options = options ?? {};
    if (typeof document !== 'undefined') {
      this.buildDom();
    }
  }

  private buildDom(): void {
    const overlay = document.createElement('div');
    overlay.className = 'st-compat-popup-overlay';
    overlay.style.cssText =
      'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.62);display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;';

    const dialog = document.createElement('div');
    dialog.className = 'popup st-compat-popup';
    dialog.tabIndex = -1;
    const maxW = this.options.wider ? '94vw' : this.options.wide || this.options.large ? '84vw' : '560px';
    const maxH = this.options.large ? '90vh' : '82vh';
    dialog.style.cssText = [
      'position:relative',
      `width:min(${maxW}, 100%)`,
      `max-height:${maxH}`,
      'display:flex',
      'flex-direction:column',
      'gap:12px',
      'padding:16px',
      'border-radius:10px',
      this.options.transparent
        ? 'background:transparent;border:none;box-shadow:none'
        : 'background:var(--ink-surface,#211e1a);color:var(--ink-text,#ccc3b4);border:1px solid var(--ink-border,#332f28);box-shadow:0 16px 48px rgba(0,0,0,0.55)',
      'box-sizing:border-box',
      'font-size:13px',
      'line-height:1.5',
      this.options.leftAlign ? 'text-align:left' : '',
    ].join(';');

    const allowCloseX = this.type === POPUP_TYPE.DISPLAY || this.options.allowEscapeClose !== false;
    if (allowCloseX) {
      const closeX = document.createElement('button');
      closeX.type = 'button';
      closeX.className = 'popup-button-close';
      closeX.textContent = '×';
      closeX.title = '关闭';
      closeX.style.cssText =
        'position:absolute;top:8px;right:10px;background:transparent;border:none;color:var(--ink-text,#ccc3b4);font-size:18px;line-height:1;cursor:pointer;padding:2px 6px;opacity:0.75;';
      closeX.onclick = () => {
        if (this.type !== POPUP_TYPE.DISPLAY && this.options.allowEscapeClose === false) return;
        void this.complete(POPUP_RESULT.CANCELLED);
      };
      dialog.appendChild(closeX);
    }

    const body = document.createElement('div');
    body.className = 'popup-body';
    body.style.cssText = [
      'flex:1',
      'min-height:0',
      this.options.allowVerticalScrolling === false ? 'overflow-y:hidden' : 'overflow-y:auto',
      this.options.allowHorizontalScrolling ? 'overflow-x:auto' : 'overflow-x:hidden',
      'word-break:break-word',
      'padding-right:16px',
    ].join(';');

    const contentWrap = document.createElement('div');
    contentWrap.className = 'popup-content';
    appendContent(contentWrap, this.rawContent);
    body.appendChild(contentWrap);

    if (this.type === POPUP_TYPE.INPUT) {
      const rows = this.options.rows ?? 1;
      const inputEl =
        rows > 1 ? document.createElement('textarea') : document.createElement('input');
      if (inputEl instanceof HTMLTextAreaElement) {
        inputEl.rows = rows;
      } else {
        inputEl.type = 'text';
      }
      inputEl.className = 'popup-input text_pole';
      inputEl.value = this.inputValue;
      inputEl.style.cssText =
        'width:100%;margin-top:10px;padding:8px 10px;border-radius:6px;border:1px solid var(--ink-border-strong,#4a443b);background:var(--ink-bg,#191714);color:var(--ink-text-bright,#dfd7c8);box-sizing:border-box;font-family:inherit;font-size:13px;';
      this.mainInputEl = inputEl;
      body.appendChild(inputEl);
    }

    if (Array.isArray(this.options.customInputs) && this.options.customInputs.length > 0) {
      const inputsBox = document.createElement('div');
      inputsBox.className = 'popup-inputs';
      inputsBox.style.cssText = 'display:flex;flex-direction:column;gap:6px;margin-top:10px;';
      for (const ci of this.options.customInputs) {
        const inputType = ci.type ?? 'checkbox';
        if (inputType === 'checkbox') {
          const label = document.createElement('label');
          label.style.cssText = 'display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;';
          if (ci.tooltip) label.title = ci.tooltip;
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.id = ci.id;
          cb.checked = Boolean(ci.defaultState);
          this.inputResults.set(ci.id, cb.checked);
          cb.onchange = () => {
            this.inputResults.set(ci.id, cb.checked);
          };
          const span = document.createElement('span');
          span.textContent = ci.label;
          label.appendChild(cb);
          label.appendChild(span);
          inputsBox.appendChild(label);
        } else {
          const label = document.createElement('label');
          label.style.cssText = 'display:flex;flex-direction:column;gap:4px;font-size:12px;';
          if (ci.tooltip) label.title = ci.tooltip;
          const span = document.createElement('span');
          span.textContent = ci.label;
          label.appendChild(span);
          const field =
            inputType === 'textarea'
              ? document.createElement('textarea')
              : document.createElement('input');
          if (!(field instanceof HTMLTextAreaElement)) {
            field.type = inputType === 'number' ? 'number' : 'text';
          }
          field.id = ci.id;
          field.className = 'text_pole';
          field.value = ci.defaultState != null && typeof ci.defaultState !== 'boolean' ? String(ci.defaultState) : '';
          field.style.cssText =
            'width:100%;padding:6px 8px;border-radius:6px;border:1px solid var(--ink-border-strong,#4a443b);background:var(--ink-bg,#191714);color:var(--ink-text-bright,#dfd7c8);box-sizing:border-box;font-family:inherit;font-size:12px;';
          this.inputResults.set(ci.id, field.value);
          const syncField = () => {
            this.inputResults.set(ci.id, field.value);
          };
          field.oninput = syncField;
          field.onchange = syncField;
          label.appendChild(field);
          inputsBox.appendChild(label);
        }
      }
      body.appendChild(inputsBox);
    }

    dialog.appendChild(body);

    const footer = document.createElement('div');
    footer.className = 'popup-controls';
    footer.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;padding-top:4px;';

    const isDisplay = this.type === POPUP_TYPE.DISPLAY;
    const showOk = isDisplay
      ? Boolean(this.options.okButton)
      : this.options.okButton !== false;
    const showCancel = isDisplay
      ? Boolean(this.options.cancelButton)
      : this.type === POPUP_TYPE.CONFIRM || this.type === POPUP_TYPE.INPUT || Boolean(this.options.cancelButton);

    const okLabel = typeof this.options.okButton === 'string' ? this.options.okButton : '确定';
    const cancelLabel = typeof this.options.cancelButton === 'string' ? this.options.cancelButton : '取消';

    const customButtons = (this.options.customButtons ?? []).map((entry, idx): PopupCustomButton => {
      if (typeof entry === 'string') {
        // Match SillyTavern popup.js:289: string shorthand custom buttons resolve to `index + 2`.
        return { text: entry, result: idx + 2 };
      }
      // Match SillyTavern popup.js: object customButtons without an explicit `result` invoke `action` without closing.
      return { ...entry };
    });

    const makeCustomBtnEl = (btn: PopupCustomButton): HTMLButtonElement => {
      const el = document.createElement('button');
      el.type = 'button';
      const extraClasses = Array.isArray(btn.classes)
        ? btn.classes.flatMap((c) => String(c).split(/\s+/)).filter(Boolean)
        : typeof btn.classes === 'string'
          ? btn.classes.split(/\s+/).filter(Boolean)
          : [];
      el.className = ['menu_button', 'popup-button-custom', ...extraClasses].join(' ');
      el.textContent = btn.text;
      el.style.cssText =
        'padding:6px 12px;border-radius:6px;border:1px solid var(--ink-border-strong,#4a443b);background:transparent;color:var(--ink-text,#ccc3b4);cursor:pointer;font-size:12px;';
      el.onclick = () => {
        try {
          btn.action?.();
        } catch {
          // ignore custom button handler errors
        }
        if (btn.result !== undefined) {
          void this.complete(btn.result);
        }
      };
      return el;
    };

    for (const btn of customButtons.filter((b) => !b.appendAtEnd)) {
      footer.appendChild(makeCustomBtnEl(btn));
    }

    if (showCancel) {
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'popup-button-cancel menu_button';
      cancelBtn.textContent = cancelLabel;
      cancelBtn.style.cssText =
        'padding:6px 14px;border-radius:6px;border:1px solid var(--ink-border-strong,#4a443b);background:transparent;color:var(--ink-text,#ccc3b4);cursor:pointer;font-size:12px;';
      cancelBtn.onclick = () => {
        void this.complete(POPUP_RESULT.NEGATIVE);
      };
      footer.appendChild(cancelBtn);
    }

    if (showOk) {
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = 'popup-button-ok menu_button';
      okBtn.textContent = okLabel;
      okBtn.style.cssText =
        'padding:6px 14px;border-radius:6px;border:1px solid var(--ink-accent,#b8a383);background:var(--ink-accent,#b8a383);color:var(--ink-bg,#191714);cursor:pointer;font-size:12px;font-weight:500;';
      okBtn.onclick = () => {
        const val = this.type === POPUP_TYPE.INPUT ? (this.mainInputEl?.value ?? '') : POPUP_RESULT.AFFIRMATIVE;
        void this.complete(POPUP_RESULT.AFFIRMATIVE, val);
      };
      footer.appendChild(okBtn);
    }

    for (const btn of customButtons.filter((b) => b.appendAtEnd)) {
      footer.appendChild(makeCustomBtnEl(btn));
    }

    if (footer.childElementCount > 0) {
      dialog.appendChild(footer);
    }

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay && this.options.allowEscapeClose !== false) {
        void this.complete(POPUP_RESULT.CANCELLED);
      }
    });

    overlay.appendChild(dialog);
    this.dlg = overlay;
    this.body = body;
    this.content = contentWrap;
  }

  async complete(result: number | null, value?: unknown): Promise<void> {
    if (this.closed || this.closing) return;
    this.closing = true;
    this.result = result;
    if (value !== undefined) {
      this.value = value;
    } else if (this.type === POPUP_TYPE.INPUT) {
      if (typeof result === 'number' && result >= POPUP_RESULT.AFFIRMATIVE) {
        this.value = this.mainInputEl?.value ?? '';
      } else if (result === POPUP_RESULT.NEGATIVE) {
        this.value = false;
      } else {
        this.value = null;
      }
    } else {
      this.value = result;
    }
    if (typeof this.options.onClosing === 'function') {
      try {
        const allow = await this.options.onClosing(this);
        if (allow === false) {
          this.result = undefined;
          this.value = undefined;
          this.closing = false;
          return;
        }
      } catch {
        // ignore callback errors
      }
    }
    this.closed = true;
    this.closing = false;
    activePopups.delete(this);
    if (this.focusTimer !== null) {
      clearTimeout(this.focusTimer);
      this.focusTimer = null;
    }
    if (this.keydownHandler) {
      document.removeEventListener('keydown', this.keydownHandler);
      this.keydownHandler = null;
    }
    // Match SillyTavern popup.js:825-830: run onClose BEFORE removing DOM so handlers can inspect popup.dlg.
    if (typeof this.options.onClose === 'function') {
      try {
        await this.options.onClose(this);
      } catch {
        // ignore callback errors
      }
    }
    if (this.dlg) {
      this.dlg.remove();
      this.dlg = null;
    }
    const prevFocus = this.lastFocus;
    this.lastFocus = null;
    if (prevFocus && typeof prevFocus.focus === 'function') {
      try {
        prevFocus.focus();
      } catch {
        // ignore focus restore errors
      }
    }
    const resolve = this.resolver;
    this.resolver = null;
    this.openPromise = null;
    if (resolve) resolve(this.value);
  }

  completeAffirmative(): Promise<void> {
    const val = this.type === POPUP_TYPE.INPUT ? (this.mainInputEl?.value ?? '') : POPUP_RESULT.AFFIRMATIVE;
    return this.complete(POPUP_RESULT.AFFIRMATIVE, val);
  }

  completeNegative(): Promise<void> {
    return this.complete(POPUP_RESULT.NEGATIVE);
  }

  completeCancelled(): Promise<void> {
    return this.complete(POPUP_RESULT.CANCELLED);
  }

  show(): Promise<unknown> {
    if (typeof document === 'undefined') {
      if (this.type === POPUP_TYPE.INPUT) return Promise.resolve(this.inputValue);
      return Promise.resolve(this.options.defaultResult ?? POPUP_RESULT.AFFIRMATIVE);
    }
    if (this.openPromise && this.dlg?.isConnected && !this.closed) {
      return this.openPromise;
    }
    if (!this.dlg) this.buildDom();
    this.closed = false;
    this.closing = false;
    const active = document.activeElement;
    this.lastFocus = active && typeof (active as HTMLElement).focus === 'function' ? (active as HTMLElement) : null;
    if (this.keydownHandler) {
      document.removeEventListener('keydown', this.keydownHandler);
      this.keydownHandler = null;
    }

    const promise = new Promise((resolve) => {
      this.resolver = resolve;

      const onKeyDown = (e: KeyboardEvent) => {
        if (!this.dlg) return;
        const overlays = document.querySelectorAll('.st-compat-popup-overlay');
        if (overlays.length > 0 && overlays[overlays.length - 1] !== this.dlg) return;
        if (e.key === 'Escape' && this.options.allowEscapeClose !== false) {
          e.preventDefault();
          e.stopPropagation();
          void this.complete(POPUP_RESULT.CANCELLED);
        } else if (e.key === 'Tab') {
          const focusables = Array.from(
            this.dlg.querySelectorAll<HTMLElement>(
              'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            ),
          );
          if (focusables.length > 0) {
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const current = document.activeElement as HTMLElement | null;
            if (e.shiftKey) {
              if (!current || current === first || !this.dlg.contains(current)) {
                e.preventDefault();
                last.focus();
              }
            } else if (!current || current === last || !this.dlg.contains(current)) {
              e.preventDefault();
              first.focus();
            }
          }
        } else if (
          e.key === 'Enter' &&
          this.type === POPUP_TYPE.INPUT &&
          this.mainInputEl instanceof HTMLInputElement &&
          document.activeElement === this.mainInputEl
        ) {
          e.preventDefault();
          void this.complete(POPUP_RESULT.AFFIRMATIVE, this.mainInputEl.value);
        }
      };
      this.keydownHandler = onKeyDown;
      document.addEventListener('keydown', onKeyDown);

      if (this.dlg && !this.dlg.isConnected) {
        document.body.appendChild(this.dlg);
      }
      activePopups.add(this);
      if (typeof this.options.onOpen === 'function') {
        try {
          void Promise.resolve(this.options.onOpen(this)).catch(() => {});
        } catch {
          // ignore callback errors
        }
      }
      if (this.focusTimer !== null) {
        clearTimeout(this.focusTimer);
        this.focusTimer = null;
      }
      this.focusTimer = setTimeout(() => {
        this.focusTimer = null;
        if (this.closed || !this.dlg?.isConnected) return;
        if (this.mainInputEl) {
          this.mainInputEl.focus();
          return;
        }
        const okBtn = this.dlg.querySelector<HTMLElement>('.popup-button-ok');
        if (okBtn && typeof okBtn.focus === 'function') {
          okBtn.focus();
          return;
        }
        const firstFocusable = this.dlg.querySelector<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        if (firstFocusable && typeof firstFocusable.focus === 'function') {
          firstFocusable.focus();
          return;
        }
        const dialogBox = this.dlg.querySelector<HTMLElement>('.st-compat-popup');
        dialogBox?.focus();
      }, 0);
    });
    this.openPromise = promise;
    return promise;
  }
}

export function callGenericPopup(
  content: unknown,
  type: number = POPUP_TYPE.TEXT,
  inputValue = '',
  options: GenericPopupOptions = {},
): Promise<unknown> {
  const popup = new Popup(content, type, inputValue, options);
  return popup.show();
}
