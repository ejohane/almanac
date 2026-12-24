import { beforeEach, describe, expect, it } from 'vitest';
import { Almanac, entryPassages } from '../src/core/almanac';
import { prepareWaiting } from '../src/core/companion';
import { tidyIndex } from '../src/core/passages';
import { setSetting } from '../src/core/settings';
import { splitPassages } from '../src/core/text';
import { drain, localPorts, type LocalPorts } from './local';

let ports: LocalPorts;
let work: Promise<unknown>[];
let almanac: Almanac;
beforeEach(() => {
  ports = localPorts();
  work = [];
  almanac = new Almanac(ports, (p) => work.push(p));
});

const note = (text: string, title = 'Note') =>
  almanac.addBytes({ title, writtenBy: 'owner', description: '', agent: 'Claude', occurredAt: '2026-12-24', filename: 'note.md', bytes: new TextEncoder().encode(text) });

describe('sessions', () => {
  it('finds a session saved by one agent and says where it came from', async () => {
    await almanac.log({ title: 'Garden plans', agent: 'ChatGPT', turns: [{ speaker: 'owner', text: 'I want to plant ferns along the north wall.' }, { speaker: 'agent', text: 'Ostrich ferns like shade.' }] });
    const { results } = await almanac.search({ query: 'ferns by the wall', limit: 5 });
    expect(results[0]).toMatchObject({ type: 'session', title: 'Garden plans', agent: 'ChatGPT' });
    expect(results[0]!.passages[0]).toContain('north wall');
  });

  it('continues a session and skips turns that were already saved', async () => {
    const a = { speaker: 'owner' as const, text: 'First' };
    const b = { speaker: 'agent' as const, text: 'Second' };
    const c = { speaker: 'owner' as const, text: 'Third' };
    const { id } = await almanac.log({ title: 'T', agent: 'Claude', turns: [a, b] });
    expect(await almanac.log({ title: 'T', agent: 'Claude', turns: [a, b, c], sessionId: id })).toMatchObject({ added: 1, total: 3 });
    expect(await almanac.log({ title: 'T', agent: 'Claude', turns: [a], sessionId: id })).toMatchObject({ added: 0, total: 3 });
    const opened = await almanac.openSource(id, 0);
    expect(opened.turns.map((t) => t.text)).toEqual(['First', 'Second', 'Third']);
  });

  it('does not store a retried call twice', async () => {
    const input = { title: 'T', agent: 'Claude', turns: [{ speaker: 'owner' as const, text: 'Once' }] };
    const first = await almanac.log(input);
    expect((await almanac.log(input)).id).toBe(first.id);
  });

  it('pages through a long session without losing turns', async () => {
    const turns = Array.from({ length: 12 }, (_, i) => ({ speaker: 'owner' as const, text: `${i} ${'word '.repeat(2000)}` }));
    const { id } = await almanac.log({ title: 'Long', agent: 'Claude', turns });
    const seen: number[] = [];
    for (let from: number | null = 0; from !== null; ) {
      const part: Awaited<ReturnType<Almanac['openSource']>> = await almanac.openSource(id, from);
      seen.push(...part.turns.map((t) => t.seq));
      from = part.next;
    }
    expect(seen).toEqual(turns.map((_, i) => i + 1));
  });
});

describe('artifacts', () => {
  it('keeps the original bytes untouched and notices duplicates', async () => {
    const text = '# Idea\r\n\r\n  Odd   spacing\tkept. ünïcode ';
    const saved = await note(text, 'Idea');
    expect(new TextDecoder().decode(ports.files_.get(`original/${saved.id}`))).toBe(text);
    expect(await note(text, 'Again')).toMatchObject({ id: saved.id, duplicate: true });
    expect((await almanac.openSource(saved.id, 0)).text).toBe(text);
  });

  it('is findable by description first, then by its text companion', async () => {
    ports.replies.push(() => 'A diagram with a box labelled Zanzibar.');
    const { id, ready } = await almanac.addBytes({ title: 'Sketch', writtenBy: 'owner', description: 'whiteboard photo', agent: 'Claude', occurredAt: '2026-12-24', filename: 'a.png', bytes: new Uint8Array([9]) });
    expect(ready).toBe(false);
    expect((await almanac.search({ query: 'whiteboard', limit: 5 })).results[0]?.id).toBe(id);
    await drain(work);
    await prepareWaiting(ports);
    expect((await almanac.search({ query: 'zanzibar', limit: 5 })).results[0]?.id).toBe(id);
    expect(ports.files_.get(`original/${id}`)).toEqual(new Uint8Array([9]));
  });

  it('retries a failed companion and then gives up with a reason', async () => {
    ports.files.transcript = async () => {
      throw new Error('service down');
    };
    const { id } = await almanac.addBytes({ title: 'Memo', writtenBy: 'owner', description: '', agent: 'Claude', occurredAt: '2026-12-24', filename: 'a.mp3', bytes: new Uint8Array([9]) });
    await drain(work);
    for (let i = 0; i < 6; i++) {
      ports.clock = new Date(ports.clock.getTime() + 3_600_000);
      await prepareWaiting(ports);
    }
    const { source } = await almanac.openSource(id, 0);
    expect(source).toMatchObject({ text_state: 'failed', text_note: 'service down' });
    expect((await almanac.overview()).troubled[0]?.id).toBe(id);
  });
});

describe('search', () => {
  it('filters by agent, author and date, and lists the newest without a query', async () => {
    await almanac.log({ title: 'Old', agent: 'ChatGPT', occurredAt: '2026-01-05', turns: [{ speaker: 'owner', text: 'boat trip' }] });
    await almanac.log({ title: 'New', agent: 'Claude', turns: [{ speaker: 'owner', text: 'boat repair' }] });
    await note('boat drawing notes');
    const titles = async (extra: object) => (await almanac.search({ query: 'boat', limit: 9, ...extra })).results.map((r) => r.title).sort();
    expect(await titles({ agent: 'chatgpt' })).toEqual(['Old']);
    expect(await titles({ writtenBy: 'owner' })).toEqual(['Note']);
    expect(await titles({ until: '2026-01-05' })).toEqual(['Old']);
    expect((await almanac.search({ limit: 9 })).results).toHaveLength(3);
  });

  it('puts a good match in raw material above a poor match in an entry', async () => {
    await ports.sql.batch([
      { sql: "INSERT INTO entries (id, title, title_key, category, summary, body, created_at, updated_at) VALUES ('ent_1', 'Porch', 'porch', 'project', 'A random porch.', 'Larch.', '2026', '2026')", params: [] },
      ...entryPassages({ id: 'ent_1', title: 'Porch', summary: 'A random porch.', body: 'Larch.', owner_text: null, aliases: '[]' }),
    ]);
    await note('Random calibration blob', 'Blob');
    expect((await almanac.search({ query: 'random calibration blob', limit: 1 })).results[0]?.title).toBe('Blob');
    expect((await almanac.search({ query: 'larch porch', limit: 1 })).results[0]?.title).toBe('Porch');
  });

  it('treats dates as days where the owner lives', async () => {
    await setSetting(ports, 'timezone', 'America/Chicago');
    ports.clock = new Date('2026-12-25T03:00:00Z'); // still the 24th in Chicago
    await almanac.log({ title: 'Late', agent: 'Claude', turns: [{ speaker: 'owner', text: 'evening thought' }] });
    await almanac.log({ title: 'Given', agent: 'Claude', occurredAt: '2026-12-24', turns: [{ speaker: 'owner', text: 'another thought' }] });
    const on = async (date: string) => (await almanac.search({ since: date, until: date, limit: 9 })).results.length;
    expect([await on('2026-12-23'), await on('2026-12-24'), await on('2026-12-25')]).toEqual([0, 2, 0]);
  });

  it('survives punctuation and FTS syntax in a query', async () => {
    await note('the "quoted" thing');
    for (const query of ['"', 'a AND (', "what's NEAR(quoted)?", '***', '日本語']) await expect(almanac.search({ query, limit: 3 })).resolves.toBeDefined();
  });

  it('still answers by words when the embedding service is down', async () => {
    await note('tangerine');
    ports.embedder.query = async () => Promise.reject(new Error('down'));
    expect((await almanac.search({ query: 'tangerine', limit: 3 })).results).toHaveLength(1);
  });
});

it('forgetting removes an item from search and from the vector index', async () => {
  const { id } = await note('secret plan');
  await almanac.forget(id);
  expect((await almanac.search({ query: 'secret plan', limit: 3 })).results).toHaveLength(0);
  await tidyIndex(ports);
  expect(ports.vectorStore.size).toBe(0);
  await expect(almanac.openSource(id, 0)).rejects.toThrow('nothing with the id');
});

it('splits text without losing any of it', () => {
  const text = Array.from({ length: 300 }, (_, i) => `Sentence number ${i} is here.${i % 7 ? '' : '\n\n'}`).join(' ') + 'x'.repeat(5000);
  const passages = splitPassages(text);
  expect(Math.max(...passages.map((p) => p.length))).toBeLessThanOrEqual(1200);
  expect(passages.join('').replace(/\s/g, '')).toBe(text.replace(/\s/g, ''));
});
