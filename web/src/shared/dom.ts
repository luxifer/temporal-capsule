// Small DOM utilities (no framework). All user content goes through
// text nodes (textContent): never inject HTML from remote data.

type Child = Node | string | number | null | undefined | false;
type AttrValue = string | number | boolean | null | undefined | EventListener;

export type Attrs = Record<string, AttrValue | Record<string, string> | undefined>;

/**
 * Creates an element. Rules:
 * - `class`, `id`, `for`, `role`, `style` (string), `data-*`/`aria-*` → attributes;
 * - `onClick`/`onInput`… (`on` key + event) → listener;
 * - `html` → trusted HTML only (code constants, never data);
 * - `text` → textContent;
 * - `true` → boolean attribute; `false`/`null`/`undefined` → ignored.
 */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Attrs | null,
  ...children: (Child | Child[])[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, raw] of Object.entries(attrs)) {
      if (raw === undefined || raw === null || raw === false) continue;
      if (key === 'class') node.className = String(raw);
      else if (key === 'text') node.textContent = String(raw);
      else if (key === 'html') node.innerHTML = String(raw);
      else if (key === 'dataset' && typeof raw === 'object') {
        for (const [dk, dv] of Object.entries(raw)) node.dataset[dk] = dv;
      } else if (key.startsWith('on') && typeof raw === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), raw as EventListener);
      } else if (raw === true) node.setAttribute(key, '');
      else node.setAttribute(key, String(raw));
    }
  }
  append(node, children);
  return node;
}

function append(parent: Node, children: (Child | Child[])[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) append(parent, child);
    else if (child instanceof Node) parent.appendChild(child);
    else parent.appendChild(document.createTextNode(String(child)));
  }
}

export function clear(node: Element): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

export function uid(prefix = 'id'): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}-${crypto.randomUUID()}`;
    }
  } catch {
    /* ignore */
  }
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

/** Copies to the clipboard with a fallback for browsers without the Clipboard API. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* try the fallback */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/** Global toast (aria-live polite), created on demand. */
let toastTimer: number | undefined;
export function toast(message: string, tone: 'info' | 'success' | 'error' = 'info'): void {
  let region = document.getElementById('toast-region');
  if (!region) {
    region = el('div', {
      id: 'toast-region',
      class: 'toast-region',
      role: 'status',
      'aria-live': 'polite',
      'aria-atomic': 'true',
    });
    document.body.appendChild(region);
  }
  clear(region);
  const item = el('div', { class: `toast toast--${tone}` }, message);
  region.appendChild(item);
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    if (region) clear(region);
  }, 4200);
}

export function focusFirst(container: ParentNode, selector = 'input, textarea, button, select, a[href], [tabindex]'): void {
  const target = container.querySelector<HTMLElement>(selector);
  if (target) {
    // Avoid scrolling the page on mount on mobile.
    try {
      target.focus({ preventScroll: true });
    } catch {
      target.focus();
    }
  }
}

/** Simple focus trap for modal dialogs. */
export function trapFocus(container: HTMLElement): () => void {
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key !== 'Tab') return;
    const focusables = Array.from(
      container.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), audio[controls], [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((n) => n.offsetParent !== null || n === document.activeElement);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (ev.shiftKey && document.activeElement === first) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && document.activeElement === last) {
      ev.preventDefault();
      first.focus();
    }
  };
  container.addEventListener('keydown', onKey);
  return () => container.removeEventListener('keydown', onKey);
}

export interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
}

/** Accessible modal confirmation, returns true if the action is confirmed. */
export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement as HTMLElement | null;
    const cancelBtn = el(
      'button',
      { type: 'button', class: 'btn btn--ghost', 'data-action': 'cancel' },
      opts.cancelLabel ?? 'Cancel',
    );
    const okBtn = el(
      'button',
      {
        type: 'button',
        class: `btn ${opts.danger ? 'btn--wax' : 'btn--ink'}`,
        'data-action': 'confirm',
      },
      opts.confirmLabel,
    );
    const titleId = uid('confirm-title');
    const card = el(
      'div',
      {
        class: 'modal__card parchment',
        role: 'alertdialog',
        'aria-modal': 'true',
        'aria-labelledby': titleId,
        'aria-describedby': `${titleId}-desc`,
      },
      el('h2', { class: 'modal__title', id: titleId }, opts.title),
      el('p', { class: 'modal__message', id: `${titleId}-desc` }, opts.message),
      el('div', { class: 'modal__actions' }, cancelBtn, okBtn),
    );
    const overlay = el('div', { class: 'modal', 'data-testid': 'confirm-dialog' }, card);
    let done = false;
    const close = (result: boolean) => {
      if (done) return;
      done = true;
      release();
      overlay.remove();
      if (previousFocus && typeof previousFocus.focus === 'function') {
        try {
          previousFocus.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
      resolve(result);
    };
    const release = trapFocus(card);
    cancelBtn.addEventListener('click', () => close(false));
    okBtn.addEventListener('click', () => close(true));
    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay) close(false);
    });
    overlay.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        close(false);
      }
    });
    document.body.appendChild(overlay);
    document.body.classList.add('has-modal');
    cancelBtn.focus({ preventScroll: true });
    overlay.addEventListener('DOMNodeRemoved', () => {}, { once: true });
    // Remove the scroll lock when the dialog is closed.
    const observer = new MutationObserver(() => {
      if (!overlay.isConnected) {
        document.body.classList.remove('has-modal');
        observer.disconnect();
      }
    });
    observer.observe(document.body, { childList: true });
  });
}
