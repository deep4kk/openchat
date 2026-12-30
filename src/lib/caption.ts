/**
 * The word a caption asks people to comment: "Follow and comment SHIP, and I'll…" -> SHIP.
 * Only words in capitals count, so "comment below" isn't one. Used to label automations.
 */
export function askedWord(texts: (string | undefined)[]): string | null {
  for (const text of texts) {
    for (const m of (text ?? "").matchAll(/\bcomment(?:\s+the\s+word)?\s+["'“”‘’]?([\p{Lu}\p{N}]{2,20})(?![\p{L}\p{N}…])/giu)) {
      // The i flag is for "Comment"/"COMMENT"; the word itself must really be in capitals.
      if (m[1] === m[1].toUpperCase() && /\p{Lu}/u.test(m[1])) return m[1];
    }
  }
  return null;
}
