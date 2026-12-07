/**
 * Lightweight SillyTavern-compatible host toastr notification layer.
 * Renders non-blocking auto-dismissing toasts in the host document and exposes
 * `info`, `success`, `warning`, `error`, `clear`, `remove`, and `options`.
 */
import { canUseTemplateDomSanitizer, sanitizeHostHtml, sanitizeHostHtmlToFragment } from './html-sanitizer';

export type ToastLevel = 'info' | 'success' | 'warning' | 'error';

export interface HostToastrOptions {
  timeOut?: number;
  extendedTimeOut?: number;
  closeButton?: boolean;
  progressBar?: boolean;
  escapeHtml?: boolean;
  positionClass?: string;
  [extra: string]: unknown;
}

export interface HostToastr {
  options: HostToastrOptions;
  info: (message: unknown, title?: unknown, overrides?: HostToastrOptions) => HTMLElement | null;
  success: (message: unknown, title?: unknown, overrides?: HostToastrOptions) => HTMLElement | null;
  warning: (message: unknown, title?: unknown, overrides?: HostToastrOptions) => HTMLElement | null;
  error: (message: unknown, title?: unknown, overrides?: HostToastrOptions) => HTMLElement | null;
  clear: (toastEl?: HTMLElement | null) => void;
  remove: (toastEl?: HTMLElement | null) => void;
}

const CONTAINER_ID = 'tavern-host-toast-container';

const LEVEL_COLORS: Record<ToastLevel, { bg: string; border: string }> = {
  info: { bg: 'var(--ink-surface-2, #27241f)', border: 'var(--ink-accent, #b8a383)' },
  success: { bg: 'rgba(28, 56, 40, 0.96)', border: '#6ea884' },
  warning: { bg: 'rgba(66, 52, 24, 0.96)', border: '#cfa35e' },
  error: { bg: 'rgba(68, 28, 26, 0.96)', border: 'var(--ink-danger, #a8554e)' },
};

interface ToastTimers {
  autoTimer?: ReturnType<typeof setTimeout>;
  fadeTimer?: ReturnType<typeof setTimeout>;
  dismissed?: boolean;
}

const activeToastTimers = new WeakMap<HTMLElement, ToastTimers>();
const trackedToasts = new Set<HTMLElement>();

function cancelToastTimers(el: HTMLElement | null | undefined): void {
  if (!el) return;
  const entry = activeToastTimers.get(el);
  if (entry) {
    if (entry.autoTimer !== undefined) {
      clearTimeout(entry.autoTimer);
      entry.autoTimer = undefined;
    }
    if (entry.fadeTimer !== undefined) {
      clearTimeout(entry.fadeTimer);
      entry.fadeTimer = undefined;
    }
    entry.dismissed = true;
    activeToastTimers.delete(el);
  }
  trackedToasts.delete(el);
}

function ensureToastContainer(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  let container = document.getElementById(CONTAINER_ID);
  if (!container) {
    container = document.createElement('div');
    container.id = CONTAINER_ID;
    container.style.cssText = [
      'position:fixed',
      'top:12px',
      'right:12px',
      'z-index:100000',
      'display:flex',
      'flex-direction:column',
      'gap:8px',
      'max-width:min(340px, calc(100vw - 24px))',
      'pointer-events:none',
    ].join(';');
    document.body.appendChild(container);
  }
  return container;
}

export function showHostToast(
  level: ToastLevel,
  message: unknown,
  title?: unknown,
  overrides?: HostToastrOptions,
  defaultOptions?: HostToastrOptions,
): HTMLElement | null {
  const container = ensureToastContainer();
  if (!container) return null;

  const merged = { ...(defaultOptions ?? {}), ...(overrides ?? {}) };
  const timeOut = typeof merged.timeOut === 'number' && Number.isFinite(merged.timeOut) ? merged.timeOut : 3500;
  const palette = LEVEL_COLORS[level] ?? LEVEL_COLORS.info;

  const toast = document.createElement('div');
  toast.className = `toast toast-${level}`;
  toast.style.cssText = [
    'pointer-events:auto',
    `background:${palette.bg}`,
    `border:1px solid ${palette.border}`,
    'border-left-width:4px',
    'color:var(--ink-text-bright, #dfd7c8)',
    'padding:8px 12px',
    'border-radius:6px',
    'box-shadow:0 8px 24px rgba(0,0,0,0.45)',
    'font-size:12px',
    'line-height:1.45',
    'word-break:break-word',
    'cursor:pointer',
    'transition:opacity 180ms ease',
  ].join(';');

  const titleStr = typeof title === 'string' && title.trim() ? title.trim() : '';
  if (titleStr) {
    const titleEl = document.createElement('div');
    titleEl.style.cssText = 'font-weight:600;margin-bottom:2px;';
    titleEl.textContent = titleStr;
    toast.appendChild(titleEl);
  }

  const msgEl = document.createElement('div');
  const msgStr = message == null ? '' : String(message);
  if (merged.escapeHtml === false && /<[a-z]/i.test(msgStr)) {
    const ownerDoc = container.ownerDocument;
    if (canUseTemplateDomSanitizer(ownerDoc)) {
      msgEl.appendChild(sanitizeHostHtmlToFragment(msgStr, ownerDoc));
    } else {
      msgEl.innerHTML = sanitizeHostHtml(msgStr, ownerDoc);
    }
  } else {
    msgEl.textContent = msgStr;
  }
  toast.appendChild(msgEl);

  const timers: ToastTimers = {};
  activeToastTimers.set(toast, timers);
  trackedToasts.add(toast);

  const dismiss = () => {
    if (timers.dismissed) return;
    timers.dismissed = true;
    if (timers.autoTimer !== undefined) {
      clearTimeout(timers.autoTimer);
      timers.autoTimer = undefined;
    }
    toast.style.opacity = '0';
    timers.fadeTimer = setTimeout(() => {
      cancelToastTimers(toast);
      toast.remove();
    }, 180);
  };
  toast.onclick = dismiss;

  container.appendChild(toast);
  // Keep stack tidy
  while (container.childElementCount > 6) {
    const oldest = container.firstElementChild as HTMLElement | null;
    cancelToastTimers(oldest);
    oldest?.remove();
  }
  if (timeOut > 0) {
    timers.autoTimer = setTimeout(dismiss, timeOut);
  }
  return toast;
}

export function createHostToastr(): HostToastr {
  const options: HostToastrOptions = {
    timeOut: 3500,
    extendedTimeOut: 1000,
    closeButton: false,
    progressBar: false,
    escapeHtml: true,
    positionClass: 'toast-top-right',
  };
  const clear = (toastEl?: HTMLElement | null) => {
    if (toastEl && typeof toastEl.remove === 'function') {
      cancelToastTimers(toastEl);
      toastEl.remove();
      return;
    }
    for (const el of Array.from(trackedToasts)) {
      cancelToastTimers(el);
    }
    if (typeof document === 'undefined') return;
    const container = document.getElementById(CONTAINER_ID);
    if (container) {
      while (container.firstElementChild) {
        const child = container.firstElementChild as HTMLElement;
        cancelToastTimers(child);
        child.remove();
      }
    }
  };
  return {
    options,
    info: (m, t, o) => showHostToast('info', m, t, o, options),
    success: (m, t, o) => showHostToast('success', m, t, o, options),
    warning: (m, t, o) => showHostToast('warning', m, t, o, options),
    error: (m, t, o) => showHostToast('error', m, t, o, options),
    clear,
    remove: clear,
  };
}
