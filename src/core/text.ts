const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

export function randomId(prefix: string, length = 12): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return `${prefix}_${Array.from(bytes, (b) => ALPHABET[b % 32]).join('')}`;
}

export function randomToken(): string {
  return randomId('alm', 40);
}

export async function sha256(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Case, punctuation and accents do not make two titles different. */
export function titleKey(title: string): string {
  return title
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Splits text into passages of roughly `size` characters, preferring paragraph, then sentence breaks. */
export function splitPassages(text: string, size = 1200): string[] {
  const pieces: string[] = [];
  for (const paragraph of text.replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    let rest = paragraph.trim();
    while (rest.length > size) {
      const window = rest.slice(0, size);
      const cut = Math.max(
        window.lastIndexOf('\n'),
        window.lastIndexOf('. ') + 1,
        window.lastIndexOf('? ') + 1,
        window.lastIndexOf('! ') + 1,
      );
      const at = cut > size / 3 ? cut : window.lastIndexOf(' ') > size / 3 ? window.lastIndexOf(' ') : size;
      pieces.push(rest.slice(0, at).trim());
      rest = rest.slice(at).trim();
    }
    if (rest) pieces.push(rest);
  }
  const passages: string[] = [];
  let current = '';
  for (const piece of pieces) {
    if (current && current.length + piece.length + 2 > size) {
      passages.push(current);
      current = '';
    }
    current = current ? `${current}\n\n${piece}` : piece;
  }
  if (current) passages.push(current);
  return passages;
}

const TURN_CHARS = 30_000;

/** Cuts a long text after a space or line break. The pieces add up to exactly the same text. */
export function splitTurn(text: string): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > TURN_CHARS) {
    const space = Math.max(rest.lastIndexOf(' ', TURN_CHARS - 1), rest.lastIndexOf('\n', TURN_CHARS - 1));
    let cut = space > TURN_CHARS / 2 ? space + 1 : TURN_CHARS;
    // Never cut a character that takes two units in half.
    if (/[\uD800-\uDBFF]/.test(rest[cut - 1]!)) cut--;
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) pieces.push(rest);
  return pieces;
}

const STOPWORDS = new Set(
  ('a an and are as at be been but by can could did do does for from had has have how i if in into is it its me my of on or our ' +
    'she he they them so some than that the their then there these this those to was we were what when where which who whom why will with would you your about tell know find').split(' '),
);

/** Turns a plain-language question into a safe FTS5 query. Null when nothing is worth matching. */
export function ftsQuery(question: string): string | null {
  const words = question.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const useful = [...new Set(words.filter((w) => !STOPWORDS.has(w)))].slice(0, 24);
  const chosen = useful.length ? useful : [...new Set(words)].slice(0, 24);
  return chosen.length ? chosen.map((w) => `"${w}"`).join(' OR ') : null;
}

export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${cut.slice(0, space > max * 0.7 ? space : max)}…`;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function fromBase64(value: string): Uint8Array {
  const clean = value.replace(/^data:[^,]*,/, '').replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(clean), (c) => c.charCodeAt(0));
}

export async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream as unknown as BodyInit).arrayBuffer());
}
