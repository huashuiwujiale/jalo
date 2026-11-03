export const utf8Bom = '\uFEFF';
// Keep the signature in the decoded string so UTF-8 encoding reproduces the disk bytes.
export const fileTextDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function withoutUtf8Bom(source: string) {
  return source.startsWith(utf8Bom) ? source.slice(1) : source;
}
