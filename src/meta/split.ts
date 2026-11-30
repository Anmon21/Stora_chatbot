/** Splits text into chunks of at most `maxBytes` UTF-8 bytes, preferring newline/space boundaries. */
export function splitByBytes(text: string, maxBytes = 1000): string[] {
  const enc = new TextEncoder();
  if (enc.encode(text).length <= maxBytes) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (enc.encode(rest).length > maxBytes) {
    // Longest prefix (by code points) that fits.
    let end = 0, bytes = 0;
    for (const ch of rest) {
      const b = enc.encode(ch).length;
      if (bytes + b > maxBytes) break;
      bytes += b; end += ch.length;
    }
    let cut = end;
    const window = rest.slice(0, end);
    const brk = Math.max(window.lastIndexOf('\n'), window.lastIndexOf(' '));
    if (brk > end / 2) cut = brk;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}
