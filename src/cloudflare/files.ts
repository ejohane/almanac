/** Private links for sending files in and getting originals out. Each link carries its own token. */
import type { Almanac, SourceRow, UploadTicket } from '../core/almanac';
import { mimeFor } from '../core/companion';
import { readTicket, useTicket } from '../core/tickets';
import { randomId } from '../core/text';
import { html, messagePage, uploadPage } from './pages';

const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;

const plain = (text: string, status: number) => new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

export async function handleUpload(request: Request, almanac: Almanac, bucket: R2Bucket): Promise<Response> {
  const url = new URL(request.url);
  const [, , token = '', ...rest] = url.pathname.split('/');
  const step = rest.join('/');
  const { ports } = almanac;
  const ticket = await readTicket<UploadTicket>(ports, 'upload', token);
  if (!ticket) {
    const text = 'This upload link was already used or has expired. Ask your agent for a new one.';
    return request.method === 'GET' ? html(messagePage('Link no longer works', text), 410) : plain(text, 410);
  }
  if (request.method === 'GET') {
    const nonce = randomId('n');
    return html(uploadPage(ticket.title, nonce), 200, nonce);
  }

  const save = async (id: string, name: string, type: string | null, size: number, note: string) => {
    if (!(await useTicket(ports, token))) {
      await bucket.delete(`original/${id}`);
      return plain('This upload link was already used.', 410);
    }
    const description = [ticket.description, note.trim()].filter(Boolean).join('\n');
    await almanac.registerFile({ ...ticket, description, id, key: `original/${id}`, filename: name.slice(0, 200) || 'file', mime: mimeFor(name, type), size });
    return Response.json({ saved: id });
  };

  if (request.method === 'POST' && step === 'start') {
    const file = await request.json<{ name: string; type: string; size: number }>();
    if (!file.size) return plain('That file is empty.', 400);
    if (file.size > MAX_FILE_BYTES) return plain('That file is too large. The limit is 2 GB.', 413);
    const id = randomId('art');
    const upload = await bucket.createMultipartUpload(`original/${id}`, { httpMetadata: { contentType: mimeFor(file.name, file.type) } });
    return Response.json({ id, upload: upload.uploadId });
  }
  if (request.method === 'PUT' && step === 'part') {
    const id = url.searchParams.get('id') ?? '';
    if (!/^art_[0-9a-z]{12}$/.test(id) || !request.body) return plain('Bad request', 400);
    return Response.json(await bucket.resumeMultipartUpload(`original/${id}`, url.searchParams.get('upload') ?? '').uploadPart(Number(url.searchParams.get('n')), await request.arrayBuffer()));
  }
  if (request.method === 'POST' && step === 'finish') {
    const done = await request.json<{ id: string; upload: string; parts: R2UploadedPart[]; name: string; type: string; note: string }>();
    if (!/^art_[0-9a-z]{12}$/.test(done.id)) return plain('Bad request', 400);
    const object = await bucket.resumeMultipartUpload(`original/${done.id}`, done.upload).complete(done.parts);
    return save(done.id, done.name, done.type, object.size, String(done.note ?? '').slice(0, 2000));
  }
  if (request.method === 'PUT') {
    // One request with the whole file, as "curl -T file link/" sends it.
    if (!request.body || !request.headers.get('Content-Length')) return plain('Send the file with a Content-Length.', 411);
    const id = randomId('art');
    const name = decodeURIComponent(step) || 'file';
    const object = await bucket.put(`original/${id}`, request.body, { httpMetadata: { contentType: mimeFor(name, request.headers.get('Content-Type')) } });
    return save(id, name, request.headers.get('Content-Type'), object.size, '');
  }
  return plain('Not found', 404);
}

export async function handleDownload(request: Request, almanac: Almanac, bucket: R2Bucket): Promise<Response> {
  const token = new URL(request.url).pathname.split('/')[2] ?? '';
  const ticket = await readTicket<{ id: string }>(almanac.ports, 'download', token);
  const [source] = ticket ? await almanac.ports.sql.all<SourceRow>('SELECT * FROM sources WHERE id = ? AND forgotten_at IS NULL', ticket.id) : [];
  const object = source?.blob_key ? await bucket.get(source.blob_key, { range: request.headers }) : null;
  if (!source || !object) return html(messagePage('Link no longer works', 'This link has expired. Ask your agent to open the file again.'), 410);
  const mime = source.mime!;
  // Anything that could run as a page on this address is downloaded instead of shown.
  const shown = /^(image\/(png|jpeg|gif|webp|avif|heic)|video\/|audio\/|application\/pdf$|text\/plain$)/.test(mime);
  const headers = new Headers({
    'Content-Type': shown ? (mime === 'text/plain' ? 'text/plain; charset=utf-8' : mime) : 'application/octet-stream',
    'Content-Disposition': `${shown ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(source.filename ?? 'file').replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
    'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
  });
  if (mime !== 'application/pdf') headers.set('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox");
  const range = object.range as { offset?: number; length?: number } | undefined;
  const partial = request.headers.has('Range') && range !== undefined;
  const offset = range?.offset ?? 0;
  const length = partial ? (range.length ?? object.size - offset) : object.size;
  headers.set('Content-Length', String(length));
  if (partial) headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${object.size}`);
  return new Response(object.body, { status: partial ? 206 : 200, headers });
}
