/** Prevent WKWebView's Backspace-to-back default while preserving text editing. */
export function installBackspaceNavigationGuard(target: Window = window): () => void {
  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Backspace') return;
    const element = event.target instanceof Element ? event.target : target.document.activeElement;
    const editable = element?.closest('input, textarea, [contenteditable]');
    if (editable instanceof HTMLTextAreaElement) {
      if (!editable.readOnly && !editable.disabled) return;
    } else if (editable instanceof HTMLInputElement) {
      const nonTextTypes = [
        'button',
        'checkbox',
        'radio',
        'range',
        'submit',
        'reset',
        'image',
        'file',
        'color',
        'hidden',
      ];
      if (!editable.readOnly && !editable.disabled && !nonTextTypes.includes(editable.type)) return;
    } else if (editable && editable.getAttribute('contenteditable') !== 'false') {
      return;
    }
    // Other handlers (e.g. clearing a recorded shortcut) must still receive it.
    event.preventDefault();
  };
  target.addEventListener('keydown', handleKeyDown, true);
  return () => target.removeEventListener('keydown', handleKeyDown, true);
}
