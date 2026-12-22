/** A textarea exposes LF even for a file read with CRLF or bare CR. */
export function editorText(raw: string): string {
  return raw.includes("\r") ? raw.replace(/\r\n?/g, "\n") : raw;
}

/** Keep the delimiters on both sides of the edit. For a new line prefer
 * the local style, not the operating system of the phone doing the edit. */
export function fileText(previous: string, next: string): string {
  if (!previous.includes("\r")) return next;
  if (!previous.includes("\n")) return next.replaceAll("\n", "\r");
  if (!/\r(?!\n)|(?:^|[^\r])\n/.test(previous)) return next.replaceAll("\n", "\r\n");

  const before = editorText(previous);
  let start = 0;
  let prefixLines = 0;
  while (start < before.length && before[start] === next[start]) {
    if (before[start++] === "\n") prefixLines++;
  }
  let end = next.length;
  let oldEnd = before.length;
  let suffixLines = 0;
  while (end > start && oldEnd > start && before[oldEnd - 1] === next[end - 1]) {
    if (next[--end] === "\n") suffixLines++;
    oldEnd--;
  }
  const endings = previous.match(/\r\n?|\n/g) ?? [];
  let line = 0;
  let suffix = endings.length - suffixLines;
  const local = endings[prefixLines - 1] ?? endings[prefixLines] ?? "\n";
  let afterCR = -1;
  return next.replace(/\n/g, (_, offset: number) => {
    const delimiter = offset >= end ? endings[suffix++]
      : line < endings.length - suffixLines ? endings[line++] : local;
    // Removing the text between a bare CR and LF would join two breaks
    // into one CRLF. Keep the blank line the editor showed.
    if (offset === afterCR && delimiter === "\n") return "\r\n";
    afterCR = delimiter === "\r" ? offset + 1 : -1;
    return delimiter;
  });
}
