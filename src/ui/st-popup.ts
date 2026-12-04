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
} as const;

export interface GenericPopupOptions {
  okButton?: string | boolean;
  cancelButton?: string | boolean;
  wide?: boolean;
  large?: boolean;
  wider?: boolean;
  rows?: number;
  allowVerticalScrolling?: boolean;
  allowHorizontalScrolling?: boolean;
  defaultResult?: number | null;
  onClosing?: (popup: Popup) => boolean | Promise<boolean>;
  onClose?: (popup: Popup) => void | Promise<void>;
}

function appendContent(container: HTMLElement, content: unknown): void {
  if (content == null) return;
  if (typeof content === 'string') {
    container.innerHTML = content;
    return;
  }
  if (content instanceof Node) {
    container.appendChild(content);
    return;
  }
  // jQuery-like wrapper
  const maybeJq = content as { [key: number]: unknown; length?: number };
  if (typeof maybeJq === 'object' && typeof maybeJq.length === 'number') {
    for (let i = 0; i < maybeJq.length; i++) {
      const node = maybeJq[i];
      if (node instanceof Node) container.appendChild(node);
    }
    return;
  }
  container.textContent = String(content);
}

export class Popup {
  content: unknown;
  type: number;
  inputValue: string;
  options: GenericPopupOptions;
  result: unknown = null;
  value: unknown = null;
  dlg: HTMLDivElement | null = null;
  private resolver: ((value: unknown) => void) | null = null;

  constructor(
    content: unknown,
    type: number = POPUP_TYPE.TEXT,
    inputValue = '',
    options: GenericPopupOptions = {},
  ) {
    this.content = content;
    this.type = type;
    this.inputValue = inputValue ?? '';
    this.options = options ?? {};
  }

  async complete(result: number | null, value?: unknown): Promise<void> {
    this.result = result;
    this.value = value !== undefined ? value : result;
    if (typeof this.options.onClosing === 'function') {
      try {
        const allow = await this.options.onClosing(this);
        if (allow === false) return;
      } catch {
        // ignore callback errors
      }
    }
    if (this.dlg) {
      this.dlg.remove();
      this.dlg = null;
    }
    if (typeof this.options.onClose === 'function') {
      try {
        await this.options.onClose(this);
      } catch {
        // ignore callback errors
      }
    }
    const resolve = this.resolver;
    this.resolver = null;
    resolve?.(this.value);
  }

  completeAffirmative(): Promise<void> {
    return this.complete(POPUP_RESULT.AFFIRMATIVE, this.type === POPUP_TYPE.INPUT ? this.value : POPUP_RESULT.AFFIRMATIVE);
  }

  completeNegative(): Promise<void> {
    return this.complete(POPUP_RESULT.NEGATIVE, this.type === POPUP_TYPE.INPUT ? false : POPUP_RESULT.NEGATIVE);
  }

  completeCancelled(): Promise<void> {
    return this.complete(POPUP_RESULT.CANCELLED, null);
  }

  show(): Promise<unknown> {
    if (typeof document === 'undefined' || !document.body) {
      return Promise.resolve(this.type === POPUP_TYPE.INPUT ? this.inputValue : POPUP_RESULT.AFFIRMATIVE);
    }
    return new Promise((resolve) => {
      this.resolver = resolve;
      const overlay = document.createElement('div');
      overlay.className = 'popup-overlay st-generic-popup-overlay';
      overlay.style.cssText =
        'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.62);display:flex;align-items:center;justify-content:center;padding:14px;';

      const box = document.createElement('div');
      box.className = 'popup st-generic-popup';
      const maxW = this.options.wider || this.options.large ? '92vw' : this.options.wide ? '720px' : '500px';
      box.style.cssText =
        `background:var(--bg-card,#1b1b22);color:var(--fg,#e6e6ec);border:1px solid var(--border,#343444);` +
        `border-radius:8px;max-width:${maxW};width:100%;max-height:86vh;display:flex;flex-direction:column;` +
        `box-shadow:0 12px 36px rgba(0,0,0,0.45);overflow:hidden;font-size:13px;`;

      const body = document.createElement('div');
      body.className = 'popup-body';
      body.style.cssText = 'padding:14px 16px;overflow:auto;flex:1;line-height:1.5;';
      appendContent(body, this.content);
      box.appendChild(body);

      let inputEl: HTMLInputElement | HTMLTextAreaElement | null = null;
      if (this.type === POPUP_TYPE.INPUT) {
        const rows = this.options.rows ?? 1;
        inputEl = rows > 1 ? document.createElement('textarea') : document.createElement('input');
        inputEl.value = this.inputValue;
        if (inputEl instanceof HTMLTextAreaElement) inputEl.rows = rows;
        inputEl.style.cssText =
          'width:100%;box-sizing:border-box;margin-top:10px;padding:7px 9px;border-radius:5px;' +
          'border:1px solid var(--border,#3c3c4e);background:var(--bg,#121218);color:var(--fg,#e6e6ec);font:inherit;';
        body.appendChild(inputEl);
      }

      const controls = document.createElement('div');
      controls.className = 'popup-controls';
      controls.style.cssText =
        'display:flex;justify-content:flex-end;gap:8px;padding:10px 14px;border-top:1px solid var(--border,#2d2d3b);';

      const showCancel =
        this.options.cancelButton !== false &&
        (this.type === POPUP_TYPE.CONFIRM || this.type === POPUP_TYPE.INPUT || Boolean(this.options.cancelButton));
      const showOk = this.options.okButton !== false;

      const finish = (res: number | null) => {
        const val =
          res === POPUP_RESULT.AFFIRMATIVE && this.type === POPUP_TYPE.INPUT
            ? (inputEl?.value ?? this.inputValue)
            : res === POPUP_RESULT.NEGATIVE && this.type === POPUP_TYPE.INPUT
              ? false
              : res;
        this.value = val;
        window.removeEventListener('keydown', onKeyDown);
        void this.complete(res, val);
      };

      const onKeyDown = (evt: KeyboardEvent) => {
        if (evt.key === 'Escape') {
          evt.preventDefault();
          finish(showCancel ? POPUP_RESULT.NEGATIVE : POPUP_RESULT.CANCELLED);
        }
      };
      window.addEventListener('keydown', onKeyDown);

      if (showCancel) {
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'btn popup-button-cancel';
        cancelBtn.textContent = typeof this.options.cancelButton === 'string' ? this.options.cancelButton : '取消';
        cancelBtn.onclick = () => finish(POPUP_RESULT.NEGATIVE);
        controls.appendChild(cancelBtn);
      }

      if (showOk) {
        const okBtn = document.createElement('button');
        okBtn.type = 'button';
        okBtn.className = 'btn btn-primary popup-button-ok';
        okBtn.textContent = typeof this.options.okButton === 'string' ? this.options.okButton : '确定';
        okBtn.onclick = () => finish(POPUP_RESULT.AFFIRMATIVE);
        controls.appendChild(okBtn);
      }

      if (controls.childElementCount > 0) {
        box.appendChild(controls);
      }

      overlay.addEventListener('click', (evt) => {
        if (evt.target === overlay) {
          finish(showCancel ? POPUP_RESULT.NEGATIVE : POPUP_RESULT.CANCELLED);
        }
      });

      overlay.appendChild(box);
      document.body.appendChild(overlay);
      this.dlg = overlay;
      if (inputEl) inputEl.focus();
    });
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
