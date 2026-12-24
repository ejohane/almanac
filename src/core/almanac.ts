import { spentThisMonth } from './budget';
import { artifactPassages, isText, mimeFor, prepareArtifact } from './companion';
import { findPassages, indexPassages, writePassages, type PassageHit } from './passages';
import { isRefused, refuseIf, type DocType, type Ports, type Statement } from './ports';
import { getSettings, startOfDay } from './settings';
import { issueTicket } from './tickets';
import { clip, randomId, readAll, sha256, splitPassages, splitTurn } from './text';

export type WrittenBy = 'owner' | 'agent' | 'other' | 'mixed';
export type SearchKind = 'entry' | 'session' | 'artifact';

/** A problem the calling agent can act on. Its message is shown to the agent. */
export class UserError extends Error {}

export interface Turn {
  speaker: 'owner' | 'agent';
  text: string;
}
export interface SourceRow {
  id: string;
  kind: 'session' | 'artifact' | 'correction';
  title: string;
  written_by: WrittenBy;
  agent: string;
  description: string;
  occurred_at: string;
  created_at: string;
  updated_at: string;
  filename: string | null;
  mime: string | null;
  size: number | null;
  origin_url: string | null;
  blob_key: string | null;
  text_key: string | null;
  preview_key: string | null;
  text_state: 'ready' | 'waiting' | 'failed';
  text_note: string | null;
  entry_id: string | null;
  dream_state: 'waiting' | 'done' | 'failed';
  dreamed_to: number;
}
export interface EntryRow {
  id: string;
  title: string;
  category: string;
  summary: string;
  body: string;
  owner_text: string | null;
  owner_text_at: string | null;
  owner_text_agent: string | null;
  aliases: string;
  status: 'active' | 'retired';
  merged_into: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
}
export interface SourceRef {
  id: string;
  kind: string;
  title: string;
  agent: string;
  written_by: WrittenBy;
  occurred_at: string;
}
export interface SearchResult {
  id: string;
  type: SearchKind;
  title: string;
  date: string;
  agent: string | null;
  writtenBy: WrittenBy | null;
  summary: string | null;
  passages: string[];
  ownerText: string | null;
  corrections: string[];
  sources: SourceRef[];
}
export interface UploadTicket {
  title: string;
  writtenBy: WrittenBy;
  description: string;
  agent: string;
  occurredAt: string;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PAGE_CHARS = 40_000;
const MAX_INLINE_BYTES = 10 * 1024 * 1024;

export class Almanac {
  constructor(
    readonly ports: Ports,
    /** Keeps work going after the reply is sent. */
    private readonly later: (work: Promise<unknown>) => void,
  ) {}

  private now(): string {
    return this.ports.now().toISOString();
  }

  private when(date?: string): string {
    if (!date) return this.now();
    // A bare day is stored as its midday, so that it stays the same day in the owner's time zone.
    const parsed = new Date(DAY.test(date) ? `${date}T12:00:00Z` : date);
    if (Number.isNaN(parsed.getTime())) throw new UserError(`"${date}" is not a date I can read. Use a form like 2026-12-24.`);
    return parsed.toISOString();
  }

  private index(): void {
    this.later(indexPassages(this.ports).catch((error) => console.error('indexing will be retried', error)));
  }

  // ---- log ---------------------------------------------------------------

  async log(input: { title: string; turns: Turn[]; agent: string; sessionId?: string; occurredAt?: string }) {
    // A very long turn is stored as several, so that each fits in one reading of the dream cycle.
    const turns = input.turns.flatMap((t) => splitTurn(t.text.trim()).map((text) => ({ speaker: t.speaker, text })));
    if (!turns.length) throw new UserError('There was nothing to log: every turn was empty.');
    const { ownerName } = await getSettings(this.ports);
    const now = this.now();
    if (!input.sessionId) {
      // A retried call must not create the same session twice.
      const hash = await sha256(JSON.stringify([input.agent, turns]));
      const [same] = await this.ports.sql.all<{ id: string; turns: number }>(
        `SELECT id, (SELECT COUNT(*) FROM turns WHERE source_id = sources.id) AS turns FROM sources WHERE kind = 'session' AND sha256 = ? AND forgotten_at IS NULL`,
        hash,
      );
      if (same) return { id: same.id, added: 0, total: same.turns };
      const id = randomId('ses');
      await this.ports.sql.batch([
        {
          sql: `INSERT INTO sources (id, kind, title, written_by, agent, occurred_at, created_at, updated_at, sha256) VALUES (?, 'session', ?, 'mixed', ?, ?, ?, ?, ?)`,
          params: [id, input.title, input.agent, this.when(input.occurredAt), now, now, hash],
        },
        ...this.turnStatements(id, input.title, turns, 0, ownerName, input.agent, now),
      ]);
      this.index();
      return { id, added: turns.length, total: turns.length };
    }

    const [session] = await this.ports.sql.all<SourceRow>("SELECT * FROM sources WHERE id = ? AND kind = 'session' AND forgotten_at IS NULL", input.sessionId);
    if (!session) throw new UserError(`There is no session ${input.sessionId}. Leave session_id out to start a new one.`);
    const stored = await this.ports.sql.all<Turn & { seq: number }>('SELECT seq, speaker, text FROM turns WHERE source_id = ? ORDER BY seq', session.id);
    // Agents often resend turns that are already saved. Skip the overlap.
    let overlap = Math.min(stored.length, turns.length);
    const matches = (k: number) => stored.slice(stored.length - k).every((s, i) => s.speaker === turns[i]!.speaker && s.text === turns[i]!.text);
    const isPrefix = turns.length <= stored.length && turns.every((t, i) => stored[i]!.speaker === t.speaker && stored[i]!.text === t.text);
    while (overlap > 0 && !matches(overlap)) overlap--;
    const fresh = isPrefix ? [] : turns.slice(overlap);
    if (fresh.length) {
      await this.ports.sql.batch([
        ...this.turnStatements(session.id, session.title, fresh, stored.length, ownerName, session.agent, now),
        { sql: "UPDATE sources SET updated_at = ?, dream_state = 'waiting', dream_attempts = 0 WHERE id = ?", params: [now, session.id] },
      ]);
      this.index();
    }
    return { id: session.id, added: fresh.length, total: stored.length + fresh.length };
  }

  private turnStatements(id: string, title: string, turns: Turn[], from: number, owner: string, agent: string, at: string): Statement[] {
    const statements: Statement[] = [];
    const passages: { seq: number; text: string }[] = [];
    let current: { seq: number; text: string } | null = null;
    turns.forEach((turn, i) => {
      const seq = from + i + 1;
      statements.push({ sql: 'INSERT INTO turns (source_id, seq, speaker, text, at) VALUES (?, ?, ?, ?, ?)', params: [id, seq, turn.speaker, turn.text, at] });
      const name = turn.speaker === 'owner' ? owner : agent;
      for (const piece of splitPassages(turn.text)) {
        const text = `${name}: ${piece}`;
        if (current && current.text.length + text.length < 1200) current.text += `\n\n${text}`;
        else passages.push((current = { seq, text }));
      }
    });
    return [...statements, ...writePassages({ id, type: 'session', title }, passages, 'append')];
  }

  // ---- add ---------------------------------------------------------------

  async addBytes(input: UploadTicket & { filename: string; mime?: string; bytes: Uint8Array; originUrl?: string }) {
    const mime = mimeFor(input.filename, input.mime);
    if (!input.bytes.length) throw new UserError('The file is empty.');
    if (input.bytes.length > MAX_INLINE_BYTES) throw new UserError('That is too large to send inside a tool call. Call add without content to get an upload link.');
    const hash = await sha256(input.bytes);
    const [same] = await this.ports.sql.all<{ id: string; title: string }>(
      "SELECT id, title FROM sources WHERE kind = 'artifact' AND sha256 = ? AND forgotten_at IS NULL",
      hash,
    );
    if (same) return { id: same.id, title: same.title, duplicate: true, ready: true };
    const id = randomId('art');
    const key = `original/${id}`;
    await this.ports.blobs.put(key, input.bytes, mime);
    return this.registerFile({ ...input, id, key, mime, size: input.bytes.length, sha256: hash });
  }

  /** Records a file whose bytes are already in storage. */
  async registerFile(input: UploadTicket & { id: string; key: string; filename: string; mime?: string; size: number; sha256?: string; originUrl?: string }) {
    const now = this.now();
    const mime = mimeFor(input.filename, input.mime);
    const title = input.title || input.filename;
    await this.ports.sql.batch([
      {
        sql: `INSERT INTO sources (id, kind, title, written_by, agent, description, occurred_at, created_at, updated_at, filename, mime, size, sha256, origin_url, blob_key, text_state)
              VALUES (?, 'artifact', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting')`,
        params: [input.id, title, input.writtenBy, input.agent, input.description, this.when(input.occurredAt), now, now, input.filename, mime, input.size, input.sha256 ?? null, input.originUrl ?? null, input.key],
      },
      // Findable by title and description straight away, before the text companion is ready.
      ...artifactPassages({ id: input.id, title, description: input.description }, '').statements,
    ]);
    if (!isText(mime)) this.index();
    const work = prepareArtifact(this.ports, input.id).then(() => indexPassages(this.ports));
    if (isText(mime)) await work.catch((error) => console.error('will be retried', error));
    else this.later(work);
    return { id: input.id, title, duplicate: false, ready: isText(mime) };
  }

  uploadLink(ticket: UploadTicket): Promise<string> {
    return issueTicket(this.ports, 'upload', ticket, 24 * 60);
  }

  // ---- correct -----------------------------------------------------------

  /** Records that something is wrong. It shows on the entry at once and the next dream cycle fixes the text. */
  async correct(input: { correction: string; entryId?: string; agent: string }) {
    const entry = input.entryId ? await this.entryRow(input.entryId) : null;
    const id = randomId('cor');
    const now = this.now();
    const title = entry ? `Correction to ${entry.title}` : 'Correction';
    await this.ports.sql.batch([
      {
        sql: `INSERT INTO sources (id, kind, title, written_by, agent, description, occurred_at, created_at, updated_at, entry_id) VALUES (?, 'correction', ?, 'owner', ?, ?, ?, ?, ?, ?)`,
        params: [id, title, input.agent, input.correction, now, now, now, entry?.id ?? null],
      },
      ...writePassages({ id, type: 'correction', title }, [{ seq: 0, text: input.correction }], 'replace'),
    ]);
    this.index();
    return { id, entry: entry && { id: entry.id, title: entry.title } };
  }

  /** Puts the owner's exact words on an entry. The dream cycle can never change them. */
  async setOwnerText(input: { entryId: string; text: string; agent: string }) {
    const entry = await this.entryRow(input.entryId);
    const text = input.text.trim() || null;
    const now = this.now();
    const statements: Statement[] = [
      refuseIf('NOT EXISTS (SELECT 1 FROM entries WHERE id = ? AND revision = ?)', entry.id, entry.revision),
      {
        sql: 'UPDATE entries SET owner_text = ?, owner_text_at = ?, owner_text_agent = ?, revision = revision + 1, updated_at = ? WHERE id = ?',
        params: [text, text && now, text && input.agent, now, entry.id],
      },
      {
        sql: `INSERT INTO entry_revisions (entry_id, revision, title, summary, body, owner_text, changed_by, reason, at)
              SELECT id, revision, title, summary, body, owner_text, 'owner', ?, ? FROM entries WHERE id = ?`,
        params: [text ? 'Edited directly' : 'Direct edit removed', now, entry.id],
      },
      ...entryPassages({ ...entry, owner_text: text }),
    ];
    try {
      await this.ports.sql.batch(statements);
    } catch (error) {
      if (isRefused(error)) throw new UserError('This entry changed while you were editing it. Open it again and retry.');
      throw error;
    }
    this.index();
    return { id: entry.id, title: entry.title };
  }

  private async entryRow(id: string): Promise<EntryRow> {
    const [entry] = await this.ports.sql.all<EntryRow>('SELECT * FROM entries WHERE id = ?', id);
    if (!entry) throw new UserError(`There is no entry ${id}. Search for it first and use the id from the result.`);
    if (entry.status === 'retired' && entry.merged_into) return this.entryRow(entry.merged_into);
    return entry;
  }

  // ---- forget ------------------------------------------------------------

  async forget(id: string) {
    const now = this.now();
    if (id.startsWith('ent_')) {
      const entry = await this.entryRow(id);
      await this.ports.sql.batch([
        { sql: "UPDATE entries SET status = 'retired', updated_at = ?, revision = revision + 1 WHERE id = ?", params: [now, entry.id] },
        { sql: 'DELETE FROM passages WHERE doc_id = ?', params: [entry.id] },
      ]);
      return { id: entry.id, title: entry.title, affected: 0 };
    }
    const [source] = await this.ports.sql.all<SourceRow>('SELECT * FROM sources WHERE id = ? AND forgotten_at IS NULL', id);
    if (!source) throw new UserError(`There is nothing with the id ${id}. Search for it first and use the id from the result.`);
    const cited = await this.ports.sql.all<{ entry_id: string; others: number; owner_text: string | null }>(
      `SELECT es.entry_id, e.owner_text, (SELECT COUNT(*) FROM entry_sources o JOIN sources s ON s.id = o.source_id
         WHERE o.entry_id = es.entry_id AND o.source_id <> ? AND s.forgotten_at IS NULL) AS others
       FROM entry_sources es JOIN entries e ON e.id = es.entry_id WHERE es.source_id = ? AND e.status = 'active'`,
      id,
      id,
    );
    const statements: Statement[] = [
      { sql: 'UPDATE sources SET forgotten_at = ?, updated_at = ?, dream_state = ? WHERE id = ?', params: [now, now, cited.length ? 'waiting' : 'done', id] },
      { sql: 'DELETE FROM passages WHERE doc_id = ?', params: [id] },
    ];
    // An entry that rests on nothing else goes with it. The rest are rewritten by the next dream cycle.
    for (const entry of cited.filter((c) => !c.others && !c.owner_text)) {
      statements.push(
        { sql: "UPDATE entries SET status = 'retired', updated_at = ?, revision = revision + 1 WHERE id = ?", params: [now, entry.entry_id] },
        { sql: 'DELETE FROM passages WHERE doc_id = ?', params: [entry.entry_id] },
      );
    }
    await this.ports.sql.batch(statements);
    return { id, title: source.title, affected: cited.length };
  }

  // ---- search ------------------------------------------------------------

  async search(input: { query?: string; kind?: SearchKind; agent?: string; writtenBy?: WrittenBy; since?: string; until?: string; limit: number }) {
    const { timezone } = await getSettings(this.ports);
    // A bare date means the whole of that day where the owner is.
    const edge = (date: string, plus: number) => {
      const at = this.when(date);
      return DAY.test(date) ? new Date(startOfDay(date, timezone).getTime() + plus).toISOString() : at;
    };
    const since = input.since ? edge(input.since, 0) : null;
    const until = input.until ? edge(input.until, 86_400_000 - 1) : null;
    const fits = (r: { agent: string | null; writtenBy: WrittenBy | null; date: string }) =>
      (!input.agent || (r.agent ?? '').toLowerCase().includes(input.agent.toLowerCase())) &&
      (!input.writtenBy || r.writtenBy === input.writtenBy) &&
      (!since || r.date >= since) &&
      (!until || r.date <= until);
    // Entries mix many sources, so agent and author filters only make sense for raw material.
    const kinds: SearchKind[] = input.kind ? [input.kind] : input.agent || input.writtenBy ? ['session', 'artifact'] : ['entry', 'session', 'artifact'];
    const filtered = Boolean(input.agent || input.writtenBy || since || until);

    const query = input.query?.trim();
    if (!query) return { results: await this.recent(kinds, fits, input.limit), weak: false };

    const raw = kinds.filter((k) => k !== 'entry');
    const groups: DocType[][] = [...(kinds.includes('entry') ? [['entry', 'correction'] as DocType[]] : []), ...(raw.length ? [raw] : [])];
    const hits = await findPassages(this.ports, query, groups, filtered ? 100 : 50);
    const best = Math.max(0, ...hits.map((h) => h.similarity ?? 0));
    const grouped = new Map<string, { score: number; hits: PassageHit[] }>();
    const corrections = hits.filter((h) => h.docType === 'correction');
    const targets = corrections.length
      ? await this.ports.sql.all<{ id: string; entry_id: string | null }>(
          'SELECT id, entry_id FROM sources WHERE id IN (SELECT value FROM json_each(?))',
          JSON.stringify(corrections.map((c) => c.docId)),
        )
      : [];
    for (const hit of hits) {
      // A correction that matches brings up the entry it corrects.
      const docId = hit.docType === 'correction' ? targets.find((t) => t.id === hit.docId)?.entry_id : hit.docId;
      if (!docId) continue;
      const group = grouped.get(docId) ?? { score: 0, hits: [] };
      // The best passage decides; further matches in the same document add a little.
      group.score = Math.max(group.score + (group.score ? 0.005 : 0), hit.score);
      if (hit.docType !== 'correction') group.hits.push(hit);
      grouped.set(docId, group);
    }
    // Entries hold the current, corrected facts, so they go above raw material that matches about as well.
    const order = [...grouped]
      .map(([id, g]) => ({ id, ...g, score: g.score + (id.startsWith('ent_') ? ENTRY_BONUS : 0) }))
      .sort((a, b) => b.score - a.score);
    const described = await this.describe(order.map((o) => o.id));
    const results = order
      .flatMap((o) => {
        const doc = described.get(o.id);
        return doc ? [{ ...doc, passages: o.hits.slice(0, 2).map((h) => clip(h.text, 700)) }] : [];
      })
      .filter(fits)
      .slice(0, input.limit);
    return { results, weak: results.length > 0 && best > 0 && best < WEAK_MATCH };
  }

  private async recent(kinds: SearchKind[], fits: (r: SearchResult) => boolean, limit: number): Promise<SearchResult[]> {
    const rows = await this.ports.sql.all<{ id: string }>(
      `SELECT id FROM (
         SELECT id, kind, updated_at FROM sources WHERE forgotten_at IS NULL
         UNION ALL SELECT id, 'entry', updated_at FROM entries WHERE status = 'active')
       WHERE kind IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC LIMIT 300`,
      JSON.stringify(kinds),
    );
    const described = await this.describe(rows.map((r) => r.id));
    return rows.flatMap((r) => described.get(r.id) ?? []).filter(fits).slice(0, limit);
  }

  private async describe(ids: string[]): Promise<Map<string, SearchResult>> {
    const list = JSON.stringify(ids);
    const [entries, sources, corrections, refs] = await Promise.all([
      this.ports.sql.all<EntryRow>("SELECT * FROM entries WHERE status = 'active' AND id IN (SELECT value FROM json_each(?))", list),
      this.ports.sql.all<SourceRow>('SELECT * FROM sources WHERE forgotten_at IS NULL AND id IN (SELECT value FROM json_each(?))', list),
      this.waitingCorrections(ids),
      this.ports.sql.all<SourceRef & { entry_id: string }>(
        `SELECT es.entry_id, s.id, s.kind, s.title, s.agent, s.written_by, s.occurred_at FROM entry_sources es JOIN sources s ON s.id = es.source_id
         WHERE s.forgotten_at IS NULL AND es.entry_id IN (SELECT value FROM json_each(?)) ORDER BY s.occurred_at DESC`,
        list,
      ),
    ]);
    const map = new Map<string, SearchResult>();
    for (const e of entries) {
      map.set(e.id, {
        id: e.id, type: 'entry', title: e.title, date: e.updated_at, agent: null, writtenBy: null, summary: e.summary, passages: [], ownerText: e.owner_text,
        corrections: corrections.filter((c) => c.entry_id === e.id).map((c) => c.description),
        sources: refs.filter((r) => r.entry_id === e.id).slice(0, 3),
      });
    }
    for (const s of sources) {
      if (s.kind === 'correction') continue;
      map.set(s.id, {
        id: s.id, type: s.kind, title: s.title, date: s.occurred_at, agent: s.agent, writtenBy: s.written_by, summary: s.description || null, passages: [], ownerText: null, corrections: [], sources: [],
      });
    }
    return map;
  }

  private waitingCorrections(entryIds: string[]) {
    return this.ports.sql.all<{ id: string; entry_id: string; description: string; created_at: string }>(
      `SELECT id, entry_id, description, created_at FROM sources
       WHERE kind = 'correction' AND dream_state <> 'done' AND forgotten_at IS NULL AND entry_id IN (SELECT value FROM json_each(?)) ORDER BY created_at`,
      JSON.stringify(entryIds),
    );
  }

  // ---- open --------------------------------------------------------------

  async openEntry(id: string) {
    const entry = await this.entryRow(id);
    if (entry.status === 'retired') throw new UserError(`"${entry.title}" was removed.`);
    const [corrections, sources, links] = await Promise.all([
      this.waitingCorrections([entry.id]),
      this.ports.sql.all<SourceRef>(
        `SELECT s.id, s.kind, s.title, s.agent, s.written_by, s.occurred_at FROM entry_sources es JOIN sources s ON s.id = es.source_id
         WHERE es.entry_id = ? AND s.forgotten_at IS NULL ORDER BY s.occurred_at DESC`,
        entry.id,
      ),
      this.ports.sql.all<{ id: string; title: string; summary: string; relation: string; incoming: number }>(
        `SELECT e.id, e.title, e.summary, l.relation, l.incoming FROM (
           SELECT to_id AS other, relation, 0 AS incoming FROM entry_links WHERE from_id = ?
           UNION ALL SELECT from_id, relation, 1 FROM entry_links WHERE to_id = ?) l
         JOIN entries e ON e.id = l.other WHERE e.status = 'active' LIMIT 40`,
        entry.id,
        entry.id,
      ),
    ]);
    return { entry, corrections, sources, links };
  }

  async openSource(id: string, from: number) {
    const [source] = await this.ports.sql.all<SourceRow>('SELECT * FROM sources WHERE id = ? AND forgotten_at IS NULL', id);
    if (!source) throw new UserError(`There is nothing with the id ${id}. Search for it first and use the id from the result.`);
    const entries = await this.ports.sql.all<{ id: string; title: string }>(
      "SELECT e.id, e.title FROM entry_sources es JOIN entries e ON e.id = es.entry_id WHERE es.source_id = ? AND e.status = 'active'",
      id,
    );
    if (source.kind === 'session') {
      const all = await this.ports.sql.all<Turn & { seq: number }>('SELECT seq, speaker, text FROM turns WHERE source_id = ? AND seq >= ? ORDER BY seq', id, from);
      const turns: typeof all = [];
      let size = 0;
      for (const turn of all) {
        if (turns.length && size + turn.text.length > PAGE_CHARS) break;
        turns.push(turn);
        size += turn.text.length;
      }
      return { source, entries, turns, text: '', next: turns.length < all.length ? all[turns.length]!.seq : null };
    }
    if (source.kind === 'correction') return { source, entries, turns: [], text: source.description, next: null };
    const blob = source.text_key ? await this.ports.blobs.get(source.text_key) : null;
    const text = blob ? new TextDecoder().decode(await readAll(blob.body)) : '';
    const end = from + PAGE_CHARS;
    return { source, entries, turns: [], text: text.slice(from, end), next: text.length > end ? end : null };
  }

  downloadLink(source: SourceRow): Promise<string> {
    return issueTicket(this.ports, 'download', { id: source.id }, 60);
  }

  async overview() {
    const [[counts], [run], recent, budget, troubled] = await Promise.all([
      this.ports.sql.all<{ entries: number; sessions: number; artifacts: number; waiting: number }>(
        `SELECT (SELECT COUNT(*) FROM entries WHERE status = 'active') AS entries,
                (SELECT COUNT(*) FROM sources WHERE kind = 'session' AND forgotten_at IS NULL) AS sessions,
                (SELECT COUNT(*) FROM sources WHERE kind = 'artifact' AND forgotten_at IS NULL) AS artifacts,
                (SELECT COUNT(*) FROM sources WHERE dream_state = 'waiting') AS waiting`,
      ),
      this.ports.sql.all<{ started_at: string; finished_at: string | null; notes: string; error: string | null; sources: number; created: number; updated: number; retired: number }>(
        'SELECT * FROM dream_runs ORDER BY started_at DESC LIMIT 1',
      ),
      this.search({ limit: 12 }),
      spentThisMonth(this.ports),
      this.ports.sql.all<{ id: string; title: string; problem: string }>(
        `SELECT id, title, CASE WHEN dream_state = 'failed' THEN 'Dream cycle: ' || COALESCE(dream_error, 'failed') ELSE text_note END AS problem
         FROM sources WHERE forgotten_at IS NULL AND (dream_state = 'failed' OR text_state = 'failed') ORDER BY updated_at DESC LIMIT 5`,
      ),
    ]);
    return { counts: counts!, run: run ?? null, recent: recent.results, budget, troubled };
  }
}

/** Below this similarity nothing found is really about the question. Measured for the embedding model in use. */
export const WEAK_MATCH = 0.35;
const ENTRY_BONUS = 0.05;

export function entryPassages(entry: Pick<EntryRow, 'id' | 'title' | 'summary' | 'body' | 'owner_text' | 'aliases'>): Statement[] {
  const aliases = (JSON.parse(entry.aliases) as string[]).join(', ');
  const parts = [`${entry.summary}${aliases ? `\nAlso known as: ${aliases}` : ''}`, ...(entry.owner_text ? splitPassages(entry.owner_text) : []), ...splitPassages(entry.body)];
  return writePassages({ id: entry.id, type: 'entry', title: entry.title }, parts.map((text, seq) => ({ seq, text })), 'replace');
}
