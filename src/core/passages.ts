import type { DocType, Ports, Statement } from './ports';
import { ftsQuery, randomId } from './text';

/** How long embeddings stay in the database so new material is findable before the vector index catches up. */
const FRESH_MS = 60 * 60 * 1000;
const EMBED_BATCH = 24;
/** What the best word match adds to a similarity, which runs from about 0.2 (unrelated) to 0.7 (a direct answer). */
const WORD_WEIGHT = 0.1;

export interface PassageHit {
  docId: string;
  docType: DocType;
  text: string;
  seq: number;
  score: number;
  similarity: number | null;
}

interface PassageRow {
  id: string;
  doc_id: string;
  doc_type: DocType;
  seq: number;
  title: string;
  text: string;
}

/** Statements that replace (or extend) the searchable text of a document. */
export function writePassages(
  doc: { id: string; type: DocType; title: string },
  passages: { seq: number; text: string }[],
  mode: 'replace' | 'append',
): Statement[] {
  const rows = passages.map((p) => ({ id: randomId('p', 16), seq: p.seq, text: p.text }));
  const statements: Statement[] = mode === 'replace' ? [{ sql: 'DELETE FROM passages WHERE doc_id = ?', params: [doc.id] }] : [];
  // JSON batches keep large documents within the per-query parameter and size limits.
  for (let i = 0; i < rows.length; i += 50) {
    statements.push({
      sql: `INSERT INTO passages (id, doc_id, doc_type, seq, title, text)
            SELECT value->>'id', ?, ?, value->>'seq', ?, value->>'text' FROM json_each(?)`,
      params: [doc.id, doc.type, doc.title, JSON.stringify(rows.slice(i, i + 50))],
    });
  }
  return statements;
}

/** Embeds passages that are not in the vector index yet. Returns how many were done. */
export async function indexPassages(ports: Ports, limit = 240): Promise<number> {
  let done = 0;
  while (done < limit) {
    const rows = await ports.sql.all<PassageRow>(
      'SELECT id, doc_id, doc_type, seq, title, text FROM passages WHERE indexed_at IS NULL ORDER BY n DESC LIMIT ?',
      EMBED_BATCH,
    );
    if (!rows.length) break;
    const vectors = await ports.embedder.documents(rows.map((r) => `${r.title}\n\n${r.text}`));
    await ports.vectors.upsert(rows.map((r, i) => ({ id: r.id, vector: vectors[i]!, docType: r.doc_type })));
    const at = ports.now().toISOString();
    await ports.sql.batch(
      rows.map((r, i) => ({
        sql: 'UPDATE passages SET indexed_at = ?, embedding = ? WHERE id = ?',
        params: [at, new Uint8Array(vectors[i]!.buffer, vectors[i]!.byteOffset, vectors[i]!.byteLength), r.id],
      })),
    );
    done += rows.length;
    if (rows.length < EMBED_BATCH) break;
  }
  return done;
}

/** Drops embeddings the vector index has caught up with, and vectors whose passage is gone. */
export async function tidyIndex(ports: Ports): Promise<void> {
  const before = new Date(ports.now().getTime() - FRESH_MS).toISOString();
  await ports.sql.batch([
    { sql: 'UPDATE passages SET embedding = NULL WHERE embedding IS NOT NULL AND indexed_at < ?', params: [before] },
  ]);
  const gone = await ports.sql.all<{ id: string }>('SELECT id FROM dropped_passages LIMIT 500');
  if (!gone.length) return;
  await ports.vectors.delete(gone.map((g) => g.id));
  await ports.sql.batch([{ sql: 'DELETE FROM dropped_passages WHERE id IN (SELECT value FROM json_each(?))', params: [JSON.stringify(gone.map((g) => g.id))] }]);
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    aa += a[i]! * a[i]!;
    bb += b[i]! * b[i]!;
  }
  return dot / (Math.sqrt(aa * bb) || 1);
}

function toVector(blob: ArrayBuffer | Uint8Array | number[]): Float32Array {
  const bytes = Uint8Array.from(blob instanceof ArrayBuffer ? new Uint8Array(blob) : blob);
  return new Float32Array(bytes.buffer);
}

type WordHit = PassageRow & { relevance: number };

/**
 * Finds passages by meaning and by words. The score is the similarity in
 * meaning plus a bonus for matching words, so one weak match never outranks a
 * strong one just because it was the best of its group.
 *
 * Each group of document types is searched separately, so that a pile of long
 * conversations cannot crowd out entries, but all of them are ranked together.
 */
export async function findPassages(ports: Ports, question: string, groups: DocType[][], limit = 60): Promise<PassageHit[]> {
  const match = ftsQuery(question);
  const byWords = async (): Promise<WordHit[]> => {
    if (!match) return [];
    const found = await Promise.all(
      groups.map((types) =>
        ports.sql.all<WordHit>(
          `SELECT p.id, p.doc_id, p.doc_type, p.seq, p.title, p.text, bm25(passages_fts, 3.0, 1.0) AS relevance
           FROM passages_fts JOIN passages p ON p.n = passages_fts.rowid
           WHERE passages_fts MATCH ? AND p.doc_type IN (SELECT value FROM json_each(?))
           ORDER BY relevance LIMIT ?`,
          match,
          JSON.stringify(types),
          limit,
        ),
      ),
    );
    return found.flat().sort((a, b) => a.relevance - b.relevance);
  };
  const byMeaning = async (): Promise<[string, number][]> => {
    try {
      const vector = await ports.embedder.query(question);
      const found = await Promise.all(
        groups.map(async (types) => {
          const [indexed, fresh] = await Promise.all([
            ports.vectors.query(vector, types, limit),
            ports.sql.all<{ id: string; embedding: ArrayBuffer | number[] }>(
              `SELECT id, embedding FROM passages
               WHERE embedding IS NOT NULL AND doc_type IN (SELECT value FROM json_each(?)) ORDER BY n DESC LIMIT 400`,
              JSON.stringify(types),
            ),
          ]);
          const scores = new Map(indexed.map((h) => [h.id, h.score]));
          for (const row of fresh) scores.set(row.id, cosine(vector, toVector(row.embedding)));
          return [...scores].sort((a, b) => b[1] - a[1]).slice(0, limit);
        }),
      );
      return found.flat().sort((a, b) => b[1] - a[1]);
    } catch (error) {
      // Word search still works when the embedding service is down.
      console.error('meaning search failed', error);
      return [];
    }
  };
  const [words, meaning] = await Promise.all([byWords(), byMeaning()]);

  const known = new Map<string, PassageRow>(words.map((r) => [r.id, r]));
  const missing = meaning.map(([id]) => id).filter((id) => !known.has(id));
  if (missing.length) {
    const rows = await ports.sql.all<PassageRow>(
      'SELECT id, doc_id, doc_type, seq, title, text FROM passages WHERE id IN (SELECT value FROM json_each(?))',
      JSON.stringify(missing),
    );
    for (const row of rows) known.set(row.id, row);
  }
  // Vectors of deleted passages can linger in the index; they have no row here and drop out.
  const similarity = new Map(meaning.filter(([id]) => known.has(id)));
  const floor = similarity.size ? Math.min(...similarity.values()) : 0;
  const strongest = words[0]?.relevance ?? -1;
  const relevance = new Map(words.map((r) => [r.id, r.relevance / strongest]));
  return [...known.values()]
    .map((row) => ({
      docId: row.doc_id,
      docType: row.doc_type,
      text: row.text,
      seq: row.seq,
      score: (similarity.get(row.id) ?? floor) + WORD_WEIGHT * (relevance.get(row.id) ?? 0),
      similarity: similarity.get(row.id) ?? null,
    }))
    .sort((a, b) => b.score - a.score);
}
