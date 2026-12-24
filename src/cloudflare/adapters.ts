import type { Blobs, DocType, Embedder, FileReader, FileToRead, Sql, SqlValue, Statement, Vectors } from '../core/ports';
import { readAll, toBase64 } from '../core/text';

export function d1Sql(db: D1Database): Sql {
  const prepare = (sql: string, params: SqlValue[]) => db.prepare(sql).bind(...params);
  return {
    async all<T>(sql: string, ...params: SqlValue[]) {
      return (await prepare(sql, params).all<T>()).results;
    },
    async batch(statements: Statement[]) {
      if (!statements.length) return [];
      const results = await db.batch(statements.map((s) => prepare(s.sql, s.params ?? [])));
      return results.map((r) => r.meta.changes);
    },
  };
}

export function r2Blobs(bucket: R2Bucket): Blobs {
  return {
    async put(key, data, mime) {
      await bucket.put(key, data as ReadableStream, { httpMetadata: { contentType: mime } });
    },
    async get(key) {
      const object = await bucket.get(key);
      return object && { body: object.body as ReadableStream<Uint8Array>, size: object.size };
    },
    async delete(keys) {
      if (keys.length) await bucket.delete(keys);
    },
  };
}

export function vectorize(index: VectorizeIndex | Vectorize): Vectors {
  return {
    async upsert(items) {
      if (items.length) await index.upsert(items.map((i) => ({ id: i.id, values: i.vector, metadata: { type: i.docType } })));
    },
    async query(vector, docTypes: DocType[], limit) {
      const { matches } = await index.query(vector, { topK: Math.min(limit, 100), filter: { type: { $in: docTypes } } });
      return matches.map((m) => ({ id: m.id, score: m.score }));
    },
    async delete(ids) {
      for (let i = 0; i < ids.length; i += 500) await index.deleteByIds(ids.slice(i, i + 500));
    },
  };
}

const EMBEDDING_MODEL = '@cf/qwen/qwen3-embedding-0.6b';
const TASK = 'Given a question about a person, find passages from their notes, conversations and records that answer it';

export function workersAiEmbedder(ai: Ai): Embedder {
  const run = async (input: Record<string, unknown>): Promise<Float32Array[]> => {
    const { data } = (await ai.run(EMBEDDING_MODEL, input as never)) as unknown as { data: number[][] };
    return data.map((v) => Float32Array.from(v));
  };
  return {
    documents: (texts) => run({ documents: texts }),
    query: async (text) => (await run({ queries: [text.slice(0, 6000)], instruction: TASK }))[0]!,
  };
}

const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 30 * 1024 * 1024;
const CLIP_SECONDS = 60;
const MAX_CLIPS = 10;

export function cloudflareFiles(env: { AI: Ai; IMAGES: ImagesBinding; MEDIA: MediaBinding }, blobs: Blobs): FileReader {
  const open = async (file: FileToRead) => {
    const blob = await blobs.get(file.key);
    if (!blob) throw new Error('The original file is missing');
    return blob.body;
  };
  const transcribe = async (audio: Uint8Array) => {
    const result = (await env.AI.run('@cf/openai/whisper-large-v3-turbo', { audio: toBase64(audio), vad_filter: true })) as { text?: string };
    return (result.text ?? '').trim();
  };
  return {
    async documentText(file) {
      if (file.size > MAX_DOCUMENT_BYTES) throw new Error('This document is too large to read (over 30 MB)');
      const bytes = await readAll(await open(file));
      const result = await env.AI.toMarkdown({ name: file.filename, blob: new Blob([bytes], { type: file.mime }) });
      if (result.format === 'error') return null;
      // A scanned PDF yields only its metadata and page headings, which must not pass for its text.
      return file.mime === 'application/pdf' ? result.data.replace(/^# .*\n## Metadata\n[\s\S]*?## Contents\n/, '').replace(/^### Page \d+\n/gm, '') : result.data;
    },
    async transcript(file) {
      if (file.size > MAX_AUDIO_BYTES) throw new Error('This recording is too large to transcribe (over 25 MB)');
      return transcribe(await readAll(await open(file)));
    },
    async imagePreview(file) {
      const result = await env.IMAGES.input(await open(file)).transform({ width: 1500, height: 1500, fit: 'scale-down' }).output({ format: 'image/jpeg', quality: 85 });
      return readAll(result.image() as ReadableStream<Uint8Array>);
    },
    async video(file) {
      if (file.size > MAX_VIDEO_BYTES) return null;
      const frames: Uint8Array[] = [];
      const speech: string[] = [];
      for (let clip = 0; clip < MAX_CLIPS; clip++) {
        const time = `${clip * CLIP_SECONDS}s`;
        try {
          const frame = env.MEDIA.input(await open(file)).transform({ width: 1200, height: 1200, fit: 'scale-down' }).output({ mode: 'spritesheet', time, duration: `${CLIP_SECONDS}s`, imageCount: 9 });
          frames.push(await readAll((await frame.media()) as ReadableStream<Uint8Array>));
        } catch (error) {
          // Asking for a time past the end is how the length shows itself.
          if (clip === 0) throw error;
          break;
        }
        try {
          const sound = env.MEDIA.input(await open(file)).output({ mode: 'audio', time, duration: `${CLIP_SECONDS}s` });
          speech.push(await transcribe(await readAll((await sound.media()) as ReadableStream<Uint8Array>)));
        } catch (error) {
          console.log('no sound in this part of the video', String(error));
        }
      }
      return { frames, transcript: speech.filter(Boolean).join('\n') };
    },
  };
}
