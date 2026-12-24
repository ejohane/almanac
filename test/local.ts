/** Local stand-ins for every port. They double as proof that the core does not depend on Cloudflare. */
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { ModelRequest, Ports, SqlValue } from '../src/core/ports';
import { readAll, titleKey } from '../src/core/text';

const DIMENSIONS = 256;

/** Bag of words hashed into a vector: crude, but similar texts do land close together. */
function embed(text: string): Float32Array {
  const vector = new Float32Array(DIMENSIONS);
  for (const word of titleKey(text).split(' ')) {
    let hash = 7;
    for (const c of word) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
    vector[hash % DIMENSIONS]! += 1;
  }
  const length = Math.hypot(...vector) || 1;
  return vector.map((v) => v / length);
}

export interface LocalPorts extends Ports {
  clock: Date;
  replies: ((request: ModelRequest) => unknown)[];
  requests: ModelRequest[];
  vectorStore: Map<string, { vector: Float32Array; type: string }>;
  files_: Map<string, Uint8Array>;
}

export function localPorts(): LocalPorts {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync('migrations').sort()) db.exec(readFileSync(`migrations/${file}`, 'utf8'));
  const vectorStore: LocalPorts['vectorStore'] = new Map();
  const files = new Map<string, Uint8Array>();
  const ports: LocalPorts = {
    clock: new Date('2026-12-24T12:00:00Z'),
    replies: [],
    requests: [],
    vectorStore,
    files_: files,
    now: () => ports.clock,
    sql: {
      all: async <T>(sql: string, ...params: SqlValue[]) => db.prepare(sql).all(...params) as T[],
      async batch(statements) {
        db.exec('BEGIN');
        try {
          const changes = statements.map((s) => Number(db.prepare(s.sql).run(...(s.params ?? [])).changes));
          db.exec('COMMIT');
          return changes;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    },
    blobs: {
      async put(key, data) {
        files.set(key, data instanceof Uint8Array ? data : await readAll(data));
      },
      async get(key) {
        const data = files.get(key);
        return data ? { body: new Blob([data as Uint8Array<ArrayBuffer>]).stream() as ReadableStream<Uint8Array>, size: data.length } : null;
      },
      async delete(keys) {
        keys.forEach((k) => files.delete(k));
      },
    },
    vectors: {
      async upsert(items) {
        items.forEach((i) => vectorStore.set(i.id, { vector: i.vector, type: i.docType }));
      },
      async query(vector, types, limit) {
        return [...vectorStore]
          .filter(([, v]) => types.includes(v.type as never))
          .map(([id, v]) => ({ id, score: v.vector.reduce((sum, x, i) => sum + x * vector[i]!, 0) }))
          .sort((a, b) => b.score - a.score)
          .slice(0, limit);
      },
      async delete(ids) {
        ids.forEach((id) => vectorStore.delete(id));
      },
    },
    embedder: { documents: async (texts) => texts.map(embed), query: async (text) => embed(text) },
    thinker: {
      async think(request) {
        ports.requests.push(request);
        const reply = ports.replies.shift();
        if (!reply) throw new Error('The test did not expect a model call');
        const value = reply(request);
        return { text: typeof value === 'string' ? value : JSON.stringify(value), usage: { model: 'test', inputTokens: 1000, outputTokens: 100, costUsd: 0.01 } };
      },
    },
    files: {
      documentText: async () => 'Quarterly report: revenue grew by a third.',
      transcript: async () => 'Remember to water the ferns.',
      imagePreview: async () => new Uint8Array([1, 2, 3]),
      video: async () => ({ transcript: 'hello', frames: [new Uint8Array([1])] }),
    },
  };
  return ports;
}

export async function drain(work: Promise<unknown>[]): Promise<void> {
  while (work.length) await work.shift();
}
