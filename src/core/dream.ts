/**
 * The dream cycle: reads material that arrived since last time and folds it into the encyclopedia.
 * All progress is stored after each batch, so a run can stop at any point and pick up later.
 */
import { z } from 'zod';
import { entryPassages, type EntryRow, type SourceRow, type Turn } from './almanac';
import { BudgetError, think } from './budget';
import { DreamOutput, dreamSystem } from './dream-prompt';
import { findPassages, indexPassages } from './passages';
import { isRefused, refuseIf, type Ports, type Statement } from './ports';
import { getSetting, getSettings, localTime, setSetting } from './settings';
import { clip, randomId, readAll, titleKey } from './text';

/** Thrown by a Thinker when the model service itself is unavailable. The material is not at fault. */
export class ThinkerUnavailable extends Error {}

const DREAM_HOUR = 3;
const BATCH_CHARS = 60_000;
const BATCH_SOURCES = 8;
const LOADED_ENTRIES = 14;
const LISTED_ENTRIES = 200;
const MAX_ATTEMPTS = 4;
const LEASE_MINUTES = 16;
const FORGET_AFTER_DAYS = 30;

interface Segment {
  source: SourceRow;
  text: string;
  end: number;
  /** There is more of this artifact to read after `end`. */
  more?: boolean;
  withdrawn: boolean;
}

/** Called often by a timer. Starts at most one dream a night, and resumes one that did not finish. */
export async function dreamIfDue(ports: Ports, options: { force?: boolean; until: Date }): Promise<string | null> {
  const { timezone } = await getSettings(ports);
  const local = localTime(ports.now(), timezone);
  const [open] = await ports.sql.all<{ id: string }>('SELECT id FROM dream_runs WHERE finished_at IS NULL ORDER BY started_at DESC LIMIT 1');
  const due = local.hour >= DREAM_HOUR && (await getSetting(ports, 'last_dream')) !== local.date;
  if (!open && !due && !options.force) return null;
  if (!(await takeLease(ports))) return null;
  try {
    let runId = open?.id;
    if (!runId) {
      if (!options.force) await setSetting(ports, 'last_dream', local.date);
      if (!(await nextBatch(ports)).length) return null;
      runId = randomId('run');
      await ports.sql.batch([{ sql: 'INSERT INTO dream_runs (id, started_at) VALUES (?, ?)', params: [runId, ports.now().toISOString()] }]);
    }
    await dream(ports, runId, options.until);
    return runId;
  } finally {
    await setSetting(ports, 'dream_lease', '');
  }
}

async function takeLease(ports: Ports): Promise<boolean> {
  const now = ports.now();
  const [changed] = await ports.sql.batch([
    {
      sql: `INSERT INTO settings (key, value) VALUES ('dream_lease', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE value < ?`,
      params: [new Date(now.getTime() + LEASE_MINUTES * 60_000).toISOString(), now.toISOString()],
    },
  ]);
  return changed === 1;
}

async function dream(ports: Ports, runId: string, until: Date): Promise<void> {
  let refusals = 0;
  while (ports.now() < until) {
    const batch = await nextBatch(ports);
    if (!batch.length) {
      await finish(ports, runId, null);
      return;
    }
    try {
      await dreamBatch(ports, runId, batch);
    } catch (error) {
      if (isRefused(error) && ++refusals < MAX_ATTEMPTS) continue;
      const reason = error instanceof Error ? error.message : String(error);
      console.error('dream batch failed', reason);
      if (error instanceof BudgetError || error instanceof ThinkerUnavailable) {
        await finish(ports, runId, reason);
        // An outage is worth trying again soon; a spent budget is not.
        if (error instanceof ThinkerUnavailable) await setSetting(ports, 'last_dream', '');
        return;
      }
      await ports.sql.batch(
        batch.map(({ source }) => ({
          sql: `UPDATE sources SET dream_attempts = dream_attempts + 1, dream_error = ?,
                dream_state = CASE WHEN dream_attempts + 1 >= ? THEN 'failed' ELSE dream_state END WHERE id = ?`,
          params: [reason, MAX_ATTEMPTS, source.id],
        })),
      );
    }
  }
}

async function finish(ports: Ports, runId: string, error: string | null): Promise<void> {
  await ports.sql.batch([{ sql: 'UPDATE dream_runs SET finished_at = ?, error = ? WHERE id = ?', params: [ports.now().toISOString(), error, runId] }]);
}

/** The next material to read, oldest first, so later statements build on earlier ones. */
async function nextBatch(ports: Ports): Promise<Segment[]> {
  const rows = await ports.sql.all<SourceRow & { dream_attempts: number; forgotten_at: string | null }>(
    `SELECT * FROM sources WHERE dream_state = 'waiting' AND (text_state <> 'waiting' OR forgotten_at IS NOT NULL)
     ORDER BY dream_attempts, updated_at LIMIT ?`,
    BATCH_SOURCES,
  );
  const { ownerName } = await getSettings(ports);
  const batch: Segment[] = [];
  let room = BATCH_CHARS;
  for (const source of rows) {
    // After a failure, sources are read one at a time so that a bad one cannot hold up the others.
    if (batch.length && (source.dream_attempts > 0 || room < 2000)) break;
    const segment = await readSegment(ports, source, ownerName, room);
    room -= segment.text.length;
    batch.push(segment);
    if (source.dream_attempts > 0) break;
  }
  return batch;
}

async function readSegment(ports: Ports, source: SourceRow & { forgotten_at: string | null }, owner: string, room: number): Promise<Segment> {
  const withdrawn = source.forgotten_at !== null;
  if (source.kind === 'correction') return { source, withdrawn, end: 1, text: `${owner}: ${source.description}` };
  if (source.kind === 'session') {
    const from = withdrawn ? 0 : source.dreamed_to;
    const turns = await ports.sql.all<Turn & { seq: number }>('SELECT seq, speaker, text FROM turns WHERE source_id = ? AND seq > ? ORDER BY seq', source.id, Math.max(0, from - 3));
    const lines: string[] = [];
    let size = 0;
    let end = from;
    for (const turn of turns) {
      const name = turn.speaker === 'owner' ? owner : source.agent;
      if (turn.seq <= from) {
        lines.push(`(already read) ${name}: ${clip(turn.text, 600)}`);
        continue;
      }
      const line = `${name}: ${turn.text}`;
      if (end > from && size + line.length > room) break;
      lines.push(line);
      size += line.length;
      end = turn.seq;
    }
    return { source, withdrawn, end, text: lines.join('\n\n') };
  }
  const blob = source.text_key ? await ports.blobs.get(source.text_key) : null;
  const all = blob ? new TextDecoder().decode(await readAll(blob.body)) : '';
  const from = withdrawn ? 0 : source.dreamed_to;
  const text = all.slice(from, from + room);
  const note = source.description ? `Note saved with it: ${source.description}\n\n` : '';
  return { source, withdrawn, end: from + text.length, more: from + text.length < all.length, text: `${note}${text || '(no readable text; only the title and note are known)'}` };
}

async function dreamBatch(ports: Ports, runId: string, batch: Segment[]): Promise<void> {
  const loadIds = new Set(await relatedEntries(ports, batch));
  let entries = await loadEntries(ports, loadIds);
  let output = await askForChanges(ports, batch, entries);
  // The model may want to change an entry it has only seen the title of. Show it that entry and ask once more.
  const unseen = await needsLoading(ports, output, entries);
  if (unseen.length) {
    unseen.forEach((id) => loadIds.add(id));
    entries = await loadEntries(ports, loadIds);
    output = await askForChanges(ports, batch, entries);
  }
  await applyChanges(ports, runId, batch, entries, output);
  await indexPassages(ports);
}

async function relatedEntries(ports: Ports, batch: Segment[]): Promise<string[]> {
  const ids = JSON.stringify(batch.map((b) => b.source.id));
  const direct = await ports.sql.all<{ id: string }>(
    `SELECT entry_id AS id FROM entry_sources WHERE source_id IN (SELECT value FROM json_each(?))
     UNION SELECT entry_id FROM sources WHERE entry_id IS NOT NULL AND id IN (SELECT value FROM json_each(?))`,
    ids,
    ids,
  );
  const probes = batch.flatMap((b) => {
    const step = Math.max(1500, Math.ceil(b.text.length / 5));
    const pieces = [];
    for (let at = 0; at < b.text.length; at += step) pieces.push(`${b.source.title}\n${b.text.slice(at, at + 1500)}`);
    return pieces;
  });
  const scores = new Map<string, number>();
  for (const hits of await Promise.all(probes.slice(0, 24).map((p) => findPassages(ports, p, [['entry']], 12)))) {
    for (const hit of hits) scores.set(hit.docId, Math.max(scores.get(hit.docId) ?? 0, hit.score));
  }
  const similar = [...scores].sort((a, b) => b[1] - a[1]).map(([id]) => id);
  return [...new Set([...direct.map((d) => d.id), ...similar.slice(0, LOADED_ENTRIES)])];
}

async function loadEntries(ports: Ports, ids: Set<string>): Promise<EntryRow[]> {
  return ports.sql.all<EntryRow>("SELECT * FROM entries WHERE status = 'active' AND id IN (SELECT value FROM json_each(?)) ORDER BY id", JSON.stringify([...ids]));
}

async function askForChanges(ports: Ports, batch: Segment[], entries: EntryRow[]): Promise<DreamOutput> {
  const { ownerName, timezone } = await getSettings(ports);
  const loaded = new Set(entries.map((e) => e.id));
  const titles = await ports.sql.all<{ id: string; title: string; category: string; summary: string }>(
    "SELECT id, title, category, summary FROM entries WHERE status = 'active' ORDER BY updated_at DESC LIMIT ?",
    LISTED_ENTRIES,
  );
  const cited = await ports.sql.all<{ entry_id: string; source_id: string }>(
    'SELECT entry_id, source_id FROM entry_sources WHERE entry_id IN (SELECT value FROM json_each(?))',
    JSON.stringify([...loaded]),
  );
  const prompt = [
    `Today is ${localTime(ports.now(), timezone).date}.`,
    '# Entries that may be affected',
    entries.length
      ? entries
          .map((e) =>
            JSON.stringify({
              id: e.id, title: e.title, category: e.category, summary: e.summary, aliases: JSON.parse(e.aliases), updated: e.updated_at.slice(0, 10),
              owner_text: e.owner_text ?? undefined, body: e.body, sources: cited.filter((c) => c.entry_id === e.id).map((c) => c.source_id),
            }),
          )
          .join('\n')
      : '(none)',
    '# Titles of other entries',
    titles.filter((t) => !loaded.has(t.id)).map((t) => `${t.id} | ${t.title} | ${t.category} | ${clip(t.summary, 90)}`).join('\n') || '(none)',
    '# New material',
    ...batch.map(({ source, text, withdrawn }) => {
      const writer = { owner: ownerName, agent: `the agent (${source.agent})`, other: 'other (somebody else)', mixed: `${ownerName} and ${source.agent}, as labelled` }[source.written_by];
      const about = source.kind === 'correction' && source.entry_id ? `\ncorrects entry: ${source.entry_id}` : '';
      return `<material id="${source.id}">\nkind: ${source.kind}${withdrawn ? ' (WITHDRAWN)' : ''}\ntitle: ${source.title}\ndate: ${localTime(new Date(source.occurred_at), timezone).date}\ncame through: ${source.agent}\nwritten by: ${writer}${about}\n---\n${text}\n</material>`;
    }),
    'Decide what changes, if anything, this material calls for.',
  ].join('\n\n');
  const reply = await think(ports, { purpose: 'dream', system: dreamSystem(ownerName), prompt, schema: z.toJSONSchema(DreamOutput) as Record<string, unknown>, maxTokens: 48_000 });
  return DreamOutput.parse(JSON.parse(reply));
}

async function findByName(ports: Ports, name: string): Promise<string | null> {
  const [row] = await ports.sql.all<{ id: string }>("SELECT id FROM entries WHERE status = 'active' AND title_key = ? LIMIT 1", titleKey(name));
  return row?.id ?? null;
}

async function needsLoading(ports: Ports, output: DreamOutput, entries: EntryRow[]): Promise<string[]> {
  const loaded = new Set(entries.map((e) => e.id));
  const wanted: string[] = [];
  for (const change of output.changes) {
    const id = change.action === 'create' ? await findByName(ports, change.title) : change.id;
    if (id && !loaded.has(id)) wanted.push(id);
  }
  return (await loadEntries(ports, new Set(wanted))).map((e) => e.id);
}

async function applyChanges(ports: Ports, runId: string, batch: Segment[], entries: EntryRow[], output: DreamOutput): Promise<void> {
  const now = ports.now().toISOString();
  const usable = batch.filter((b) => !b.withdrawn).map((b) => b.source.id);
  // The owner may forget a source or edit an entry while the model is thinking. Then nothing is written and the material is read again.
  const statements: Statement[] = [
    refuseIf('EXISTS (SELECT 1 FROM sources WHERE forgotten_at IS NOT NULL AND id IN (SELECT value FROM json_each(?)))', JSON.stringify(usable)),
    refuseIf(
      "EXISTS (SELECT 1 FROM json_each(?) j LEFT JOIN entries e ON e.id = j.value->>'id' WHERE e.status IS NOT 'active' OR e.revision <> j.value->>'revision')",
      JSON.stringify(entries.map((e) => ({ id: e.id, revision: e.revision }))),
    ),
  ];
  const counts = { created: 0, updated: 0, retired: 0 };

  const current = new Map(entries.map((e) => [e.id, e]));

  const plans: { change: DreamOutput['changes'][number]; entry: EntryRow | null; id: string }[] = [];
  const taken = new Set<string>();
  const byTitle = new Map<string, string>();
  for (const change of output.changes) {
    const key = titleKey(change.title);
    const entry =
      change.action === 'create' ? ([...current.values()].find((e) => titleKey(e.title) === key) ?? null) : (current.get(change.id) ?? null);
    if (change.action !== 'create' && !entry) continue;
    if (change.action !== 'retire' && (!key || !change.summary.trim())) continue;
    const id = entry?.id ?? byTitle.get(key) ?? randomId('ent');
    if (taken.has(id)) continue;
    taken.add(id);
    if (change.action !== 'retire') byTitle.set(key, id);
    plans.push({ change, entry, id });
  }
  const mentioned = plans.flatMap((p) => [p.change.merged_into, ...p.change.links.map((l) => l.to)]);
  const existing = new Set((await loadEntries(ports, new Set(mentioned))).map((e) => e.id));
  const resolve = async (name: string) => (existing.has(name) ? name : (byTitle.get(titleKey(name)) ?? (await findByName(ports, name))));
  const linkStatements: Statement[] = [];

  for (const { change, entry, id } of plans) {
    if (change.action === 'retire') {
      // Anything the owner wrote on stays.
      if (!entry || entry.owner_text) continue;
      const target = change.merged_into ? await resolve(change.merged_into) : null;
      const into = target === id ? null : target;
      counts.retired++;
      statements.push(
        { sql: "UPDATE entries SET status = 'retired', revision = revision + 1, updated_at = ? WHERE id = ?", params: [now, id] },
        { sql: 'DELETE FROM passages WHERE doc_id = ?', params: [id] },
      );
      if (into) {
        linkStatements.push(
          { sql: 'UPDATE entries SET merged_into = ? WHERE id = ?', params: [into, id] },
          { sql: 'INSERT OR IGNORE INTO entry_sources (entry_id, source_id) SELECT ?, source_id FROM entry_sources WHERE entry_id = ?', params: [into, id] },
        );
      }
      continue;
    }
    const cited = change.sources.filter((s) => usable.includes(s));
    const row = { id, title: change.title.trim(), summary: change.summary.trim(), body: change.body.trim(), aliases: JSON.stringify(change.aliases), owner_text: entry?.owner_text ?? null };
    if (entry) {
      counts.updated++;
      // owner_text is deliberately absent: nothing in the dream cycle writes that column.
      statements.push({
        sql: 'UPDATE entries SET title = ?, title_key = ?, category = ?, summary = ?, body = ?, aliases = ?, revision = revision + 1, updated_at = ? WHERE id = ?',
        params: [row.title, titleKey(row.title), change.category, row.summary, row.body, row.aliases, now, id],
      });
    } else {
      counts.created++;
      statements.push({
        sql: 'INSERT INTO entries (id, title, title_key, category, summary, body, aliases, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        params: [id, row.title, titleKey(row.title), change.category, row.summary, row.body, row.aliases, now, now],
      });
    }
    statements.push(
      {
        sql: `INSERT INTO entry_revisions (entry_id, revision, title, summary, body, owner_text, changed_by, run_id, reason, at)
              SELECT id, revision, title, summary, body, owner_text, 'dream', ?, ?, ? FROM entries WHERE id = ?`,
        params: [runId, change.reason, now, id],
      },
      ...(cited.length ? cited : usable).map((s) => ({ sql: 'INSERT OR IGNORE INTO entry_sources (entry_id, source_id) VALUES (?, ?)', params: [id, s] })),
      ...entryPassages(row),
      { sql: 'DELETE FROM entry_links WHERE from_id = ?', params: [id] },
    );
    for (const link of change.links) {
      const to = await resolve(link.to);
      if (to && to !== id) linkStatements.push({ sql: 'INSERT OR REPLACE INTO entry_links (from_id, to_id, relation) VALUES (?, ?, ?)', params: [id, to, link.relation] });
    }
  }

  for (const { source, end, more, withdrawn } of batch) {
    if (withdrawn) {
      statements.push(
        { sql: 'DELETE FROM entry_sources WHERE source_id = ?', params: [source.id] },
        { sql: "UPDATE sources SET dream_state = 'done' WHERE id = ?", params: [source.id] },
      );
    } else if (source.kind === 'session') {
      statements.push({
        sql: `UPDATE sources SET dreamed_to = ?, dream_attempts = 0, dream_error = NULL,
              dream_state = CASE WHEN (SELECT MAX(seq) FROM turns WHERE source_id = sources.id) > ? THEN 'waiting' ELSE 'done' END WHERE id = ?`,
        params: [end, end, source.id],
      });
    } else {
      statements.push({
        sql: 'UPDATE sources SET dreamed_to = ?, dream_attempts = 0, dream_error = NULL, dream_state = ? WHERE id = ?',
        params: [end, more ? 'waiting' : 'done', source.id],
      });
    }
  }
  statements.push(...linkStatements, {
    sql: `UPDATE dream_runs SET sources = sources + ?, created = created + ?, updated = updated + ?, retired = retired + ?,
          notes = TRIM(notes || char(10) || ?, char(10)) WHERE id = ?`,
    params: [batch.length, counts.created, counts.updated, counts.retired, output.diary, runId],
  });
  await ports.sql.batch(statements);
}

/** Erases what the owner asked to forget once the grace period is over. */
export async function eraseForgotten(ports: Ports): Promise<void> {
  const before = new Date(ports.now().getTime() - FORGET_AFTER_DAYS * 86_400_000).toISOString();
  const rows = await ports.sql.all<SourceRow>("SELECT * FROM sources WHERE forgotten_at < ? AND dream_state <> 'waiting' LIMIT 20", before);
  for (const row of rows) await ports.blobs.delete([row.blob_key, row.text_key, row.preview_key].filter((k): k is string => k !== null));
  await ports.sql.batch([
    ...rows.map((r) => ({ sql: 'DELETE FROM sources WHERE id = ?', params: [r.id] })),
    // Old wordings of an entry could still hold forgotten material, so they go as well.
    ...(rows.length ? [{ sql: 'DELETE FROM entry_revisions WHERE at < ? AND revision < (SELECT revision FROM entries WHERE id = entry_id)', params: [before] }] : []),
    { sql: "DELETE FROM entries WHERE status = 'retired' AND merged_into IS NULL AND updated_at < ?", params: [before] },
    { sql: 'DELETE FROM tickets WHERE expires_at < ?', params: [new Date(ports.now().getTime() - 86_400_000).toISOString()] },
  ]);
}
