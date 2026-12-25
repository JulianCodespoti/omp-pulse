// One of several equal parts of a list of tests, for machines that share the work.

/**
 * @param {string} [text] "2/4" is the second of four parts
 * @returns {((test: unknown, index: number) => boolean) | null} for `filter`; null if `text` names no part
 */
export function shardOf(text) {
  const [, i, n] = /^([1-9]\d*)\/([1-9]\d*)$/.exec(text ?? "") ?? [];
  return i && Number(i) <= Number(n) ? (_, index) => index % Number(n) === Number(i) - 1 : null;
}
