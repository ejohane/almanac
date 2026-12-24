/**
 * Everything Almanac needs from the outside world. The core only talks to these
 * interfaces, so a fully local deployment is a second set of adapters, not a rewrite.
 */

export type SqlValue = string | number | null | Uint8Array;
export interface Statement {
  sql: string;
  params?: SqlValue[];
}
/** SQLite with FTS5: Cloudflare D1 in the cloud, a plain SQLite file locally. */
export interface Sql {
  all<T>(sql: string, ...params: SqlValue[]): Promise<T[]>;
  /** Runs the statements in one transaction. Returns the rows changed by each. */
  batch(statements: Statement[]): Promise<number[]>;
}

/**
 * A statement that makes the whole batch fail, and so change nothing, when the condition (a SQL expression) holds.
 * It breaks the NOT NULL rule of `settings` on purpose. Recognise the failure with `isRefused`.
 */
export function refuseIf(condition: string, ...params: SqlValue[]): Statement {
  return { sql: `INSERT INTO settings (key, value) SELECT 'refused', NULL WHERE ${condition}`, params };
}
export const isRefused = (error: unknown): boolean => error instanceof Error && error.message.includes('NOT NULL constraint failed: settings.value');

export interface Blob {
  body: ReadableStream<Uint8Array>;
  size: number;
}
/** File storage: R2 in the cloud, a folder locally. */
export interface Blobs {
  put(key: string, data: Uint8Array | ReadableStream<Uint8Array>, mime: string): Promise<void>;
  get(key: string): Promise<Blob | null>;
  delete(keys: string[]): Promise<void>;
}

export type DocType = 'entry' | 'session' | 'artifact' | 'correction';
export interface VectorHit {
  id: string;
  score: number;
}
/** Nearest-neighbour search. Writes may take a while to become visible. */
export interface Vectors {
  upsert(items: { id: string; vector: Float32Array; docType: DocType }[]): Promise<void>;
  query(vector: Float32Array, docTypes: DocType[], limit: number): Promise<VectorHit[]>;
  delete(ids: string[]): Promise<void>;
}

/** Turns text into vectors whose cosine similarity reflects meaning. */
export interface Embedder {
  documents(texts: string[]): Promise<Float32Array[]>;
  query(text: string): Promise<Float32Array>;
}

export interface ModelUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}
export interface ModelRequest {
  purpose: string;
  system: string;
  prompt: string;
  images?: { data: Uint8Array; mime: string }[];
  pdf?: Uint8Array;
  /** JSON schema the reply must match. Without it the reply is plain text. */
  schema?: Record<string, unknown>;
  maxTokens: number;
}
/** The language model used in the background only, never while answering a lookup. */
export interface Thinker {
  think(request: ModelRequest): Promise<{ text: string; usage: ModelUsage }>;
}

export interface FileToRead {
  key: string;
  filename: string;
  mime: string;
  size: number;
}
/** Reads files that are not plain text. Each method returns null when it cannot handle the file. */
export interface FileReader {
  documentText(file: FileToRead): Promise<string | null>;
  transcript(file: FileToRead): Promise<string | null>;
  /** A JPEG no larger than about 1500px on its longest side. */
  imagePreview(file: FileToRead): Promise<Uint8Array | null>;
  /** Transcript and still frames of a video. */
  video(file: FileToRead): Promise<{ transcript: string; frames: Uint8Array[] } | null>;
}

export interface Ports {
  sql: Sql;
  blobs: Blobs;
  vectors: Vectors;
  embedder: Embedder;
  thinker: Thinker;
  files: FileReader;
  now(): Date;
}
