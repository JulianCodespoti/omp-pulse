/**
 * Commit the word a keyboard is still composing, keeping the keyboard up.
 *
 * Android keyboards hold the word being typed in a composition until a space,
 * so most taps on a Send button land in one. A button that waited for the
 * composition to end was grey after every message not ending in a space, and
 * blinked at each word. Leaving the field is what commits the word; focus
 * returns within the same task, before the keyboard starts to close.
 */
export function commitComposition(editor: HTMLTextAreaElement): void {
  editor.blur();
  editor.focus({ preventScroll: true });
}
