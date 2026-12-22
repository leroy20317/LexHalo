import type { ContentConfig, InputTrigger, PageBehavior } from '../shared/messages';
import { guessLang } from './page';
import { DEFAULT_BEHAVIOR } from '../shared/messages';
import type { SelectionSnapshot } from './card';

const TEXT_TYPES = new Set(['', 'text', 'search', 'email', 'url', 'tel']);

export function editableField(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof HTMLElement)) return null;
  if (target.closest('#lexhalo-ext-shadow-host')) return null;
  if (target instanceof HTMLTextAreaElement)
    return target.disabled || target.readOnly ? null : target;
  if (target instanceof HTMLInputElement) {
    if (target.disabled || target.readOnly || !TEXT_TYPES.has(target.type)) return null;
    return target;
  }
  if (target.isContentEditable && target.getAttribute('contenteditable') !== 'false') return target;
  return null;
}

export function fieldText(field: HTMLElement): string {
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) return field.value;
  return field.innerText;
}

export function slashSource(value: string): string | null {
  if (!value.startsWith('/')) return null;
  const body = value.slice(1).trim();
  if (!body || /^https?:\/\/\S+$/i.test(body)) return null;
  return body;
}

export function isTripleSpace(value: string): boolean {
  return value.endsWith('  ') && value.trim().length > 0 && !/^https?:\/\/\S+$/i.test(value.trim());
}

export function triggerSource(
  value: string,
  trigger: InputTrigger,
  repeats: number,
): string | null {
  const already = trigger === 'enter' ? 0 : Math.max(0, repeats - 1);
  const token = trigger === 'slash' ? '/' : ' ';
  if (already > 0 && !value.endsWith(token.repeat(already))) return null;
  const body = (already > 0 ? value.slice(0, value.length - already) : value).trim();
  if (!body || /^https?:\/\/\S+$/i.test(body)) return null;
  return body;
}

export function caretAtEnd(field: HTMLElement): boolean {
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
    return field.selectionStart === field.value.length && field.selectionEnd === field.value.length;
  }
  const selection = window.getSelection();
  if (!selection || !selection.isCollapsed || !field.contains(selection.anchorNode)) return false;
  const node = selection.anchorNode;
  return selection.anchorOffset === (node?.textContent?.length ?? 0);
}

export function writeField(field: HTMLElement, value: string): void {
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
    const proto =
      field instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(field, value);
    else field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    return;
  }
  field.textContent = value;
}

export function nearbyText(field: HTMLElement): string {
  const chunks: string[] = [];
  let node: Element | null = field.previousElementSibling;
  while (node && chunks.join('').length < 800) {
    const text = node.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    if (text) chunks.push(text);
    node = node.previousElementSibling;
  }
  if (chunks.length === 0)
    return field.parentElement?.textContent?.replace(/\s+/g, ' ').trim().slice(0, 800) ?? '';
  return chunks.join('\n').slice(0, 800);
}

export function inputTargetLang(mode: PageBehavior['inputTarget'], field: HTMLElement): string {
  if (mode === 'default') return '';
  const sample =
    mode === 'page' ? (document.body?.innerText ?? '').slice(0, 1500) : nearbyText(field);
  return guessLang(sample);
}

export function selectedFieldText(
  field: HTMLElement,
): { text: string; write: (value: string) => void } | null {
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
    const start = field.selectionStart ?? 0;
    const end = field.selectionEnd ?? 0;
    if (end <= start) return null;
    const text = field.value.slice(start, end).trim();
    if (!text) return null;
    return {
      text,
      write: (value) =>
        writeField(field, `${field.value.slice(0, start)}${value}${field.value.slice(end)}`),
    };
  }
  const selection = window.getSelection();
  if (
    !selection ||
    selection.isCollapsed ||
    selection.rangeCount === 0 ||
    !field.contains(selection.anchorNode)
  )
    return null;
  const text = selection.toString().trim();
  if (!text) return null;
  const range = selection.getRangeAt(0);
  return {
    text,
    write: (value) => {
      range.deleteContents();
      range.insertNode(document.createTextNode(value));
    },
  };
}

export function fieldRect(field: HTMLElement): SelectionSnapshot['rect'] {
  const rect = field.getBoundingClientRect();
  return {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  };
}

export class InputTranslator {
  private behavior: PageBehavior = DEFAULT_BEHAVIOR;
  private host = '';
  private listening = false;
  private repeats = 0;
  private lastKey = '';
  private lastAt = 0;

  constructor(
    private readonly openDraft: (
      text: string,
      apply: (translation: string) => void,
      rect: SelectionSnapshot['rect'],
      targetLang: string,
    ) => Promise<void>,
  ) {}

  apply(config: ContentConfig): void {
    this.behavior = config.behavior;
    try {
      this.host = location.hostname;
    } catch {
      this.host = '';
    }
    if (this.listening) return;
    this.listening = true;
    document.addEventListener('keydown', this.onKey, true);
  }

  translateFocused(): void {
    const field = editableField(document.activeElement);
    if (!field || this.blocked()) return;
    const picked = selectedFieldText(field);
    const raw = picked?.text ?? fieldText(field).trim().replace(/^\//, '').trim();
    if (!raw || /^https?:\/\/\S+$/i.test(raw)) return;
    if ([...raw].length < this.behavior.minChars || [...raw].length > 4000) return;
    void this.openDraft(
      raw,
      picked?.write ?? ((translation) => writeField(field, translation)),
      fieldRect(field),
      inputTargetLang(this.behavior.inputTarget, field),
    );
  }

  private blocked(): boolean {
    return !this.behavior.inputEnabled || this.behavior.inputHiddenSites.includes(this.host);
  }

  private onKey = (event: KeyboardEvent): void => {
    if (this.blocked() || event.isComposing || event.key === 'Process') return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      this.repeats = 0;
      return;
    }
    const expected =
      this.behavior.inputTrigger === 'enter'
        ? 'Enter'
        : this.behavior.inputTrigger === 'slash'
          ? '/'
          : ' ';
    if (event.key !== expected) {
      this.repeats = 0;
      return;
    }
    const field = editableField(event.target);
    const picked = field ? selectedFieldText(field) : null;
    if (!field || (!picked && !caretAtEnd(field))) {
      this.repeats = 0;
      return;
    }
    const now = Date.now();
    if (this.lastKey !== expected || now - this.lastAt > 450) this.repeats = 0;
    this.lastKey = expected;
    this.lastAt = now;
    this.repeats += 1;
    if (expected === 'Enter' || picked) {
      event.preventDefault();
      event.stopPropagation();
    }
    if (this.repeats < this.behavior.inputRepeats) return;
    if (picked) {
      this.repeats = 0;
      const length = [...picked.text].length;
      if (length < this.behavior.minChars || length > 4000 || /^https?:\/\/\S+$/i.test(picked.text))
        return;
      void this.openDraft(
        picked.text,
        picked.write,
        fieldRect(field),
        inputTargetLang(this.behavior.inputTarget, field),
      );
      return;
    }
    const source = triggerSource(
      fieldText(field),
      this.behavior.inputTrigger,
      this.behavior.inputRepeats,
    );
    this.repeats = 0;
    if (!source) return;
    const length = [...source].length;
    if (length < this.behavior.minChars || length > 4000) return;
    event.preventDefault();
    event.stopPropagation();
    writeField(field, source);
    void this.openDraft(
      source,
      (translation) => writeField(field, translation),
      fieldRect(field),
      inputTargetLang(this.behavior.inputTarget, field),
    );
  };
}
