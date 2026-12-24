import { beforeEach, describe, expect, it } from 'vitest';
import { Almanac } from '../src/core/almanac';
import { dreamIfDue, eraseForgotten, ThinkerUnavailable } from '../src/core/dream';
import { setSetting } from '../src/core/settings';
import { localPorts, type LocalPorts } from './local';

let ports: LocalPorts;
let almanac: Almanac;
beforeEach(async () => {
  ports = localPorts();
  almanac = new Almanac(ports, () => {});
  await setSetting(ports, 'owner_name', 'Erik');
});

const later = (days = 1) => (ports.clock = new Date(ports.clock.getTime() + days * 86_400_000));
const dream = () => dreamIfDue(ports, { until: new Date(ports.clock.getTime() + 60_000) });
const change = (over: object) => ({ action: 'create', id: '', title: 'Boat', category: 'project', summary: 'A boat.', body: 'Erik has a boat.', aliases: [], sources: [], links: [], merged_into: '', reason: 'new', ...over });
const reply = (...changes: object[]) => () => ({ changes, diary: 'Learned things.' });
const say = (text: string, title = 'Chat') => almanac.log({ title, agent: 'ChatGPT', turns: [{ speaker: 'owner', text }] });
const only = async () => (await ports.sql.all<{ id: string }>("SELECT id FROM entries WHERE status = 'active'"))[0]!.id;

describe('the nightly run', () => {
  it('turns a session into an entry that points back to it, once', async () => {
    const { id } = await say('I bought a boat.');
    ports.replies.push(reply(change({ sources: [id, 'ses_invented'] })));
    await dream();
    const { entry, sources } = await almanac.openEntry(await only());
    expect(entry.title).toBe('Boat');
    expect(sources.map((s) => s.id)).toEqual([id]);
    expect(await dream()).toBeNull();
    later();
    expect(await dream()).toBeNull(); // nothing new, so no model call
    expect(ports.requests).toHaveLength(1);
  });

  it('reads only the new turns of a session that went on', async () => {
    const { id } = await say('ALPHA fact');
    ports.replies.push(reply());
    await dream();
    later();
    await almanac.log({ title: 'Chat', agent: 'ChatGPT', sessionId: id, turns: [{ speaker: 'owner', text: 'BETA fact' }] });
    ports.replies.push(reply());
    await dream();
    expect(ports.requests[1]!.prompt).toContain('(already read) Erik: ALPHA');
    expect(ports.requests[1]!.prompt).toContain('\n\nErik: BETA');
  });

  it('shows the model an entry it asked for by title and asks again', async () => {
    await say('boat');
    ports.replies.push(reply(change({})));
    await dream();
    const id = await only();
    ports.vectors.query = async () => [];
    await ports.sql.batch([{ sql: 'DELETE FROM passages', params: [] }]);
    later();
    await say('zebra quilt');
    ports.replies.push(reply(change({ body: 'Second' })), reply(change({ action: 'update', id, body: 'Erik has a boat and a quilt.' })));
    await dream();
    expect(ports.requests).toHaveLength(3);
    expect((await almanac.openEntry(id)).entry.body).toBe('Erik has a boat and a quilt.');
  });

  it('reads a long artifact in parts until all of it is read', async () => {
    const text = Array.from({ length: 15_000 }, (_, i) => `word${i}`).join(' ');
    await almanac.addBytes({ title: 'Long', writtenBy: 'owner', description: '', agent: 'Claude', occurredAt: '2026-12-24', filename: 'a.txt', bytes: new TextEncoder().encode(text) });
    ports.replies.push(reply(), reply(), reply());
    await dream();
    const read = ports.requests.map((r) => r.prompt.split('\n---\n').pop()!.split('\n</material>')[0]).join('');
    expect(read).toBe(text);
  });

  it('reads all of a very long turn', async () => {
    const text = Array.from({ length: 15_000 }, (_, i) => `word${i}`).join(' ');
    const { id } = await say(text);
    expect((await say(text)).id).toBe(id);
    for (let i = 0; i < 5; i++) ports.replies.push(reply());
    await dream();
    const read = ports.requests.map((r) => r.prompt).join('\n');
    for (const word of ['word0 ', 'word7500 ', 'word14999']) expect(read).toContain(word);
    const stored = await ports.sql.all<{ text: string }>('SELECT text FROM turns WHERE source_id = ? ORDER BY seq', id);
    expect(stored.map((t) => t.text).join('')).toBe(text);
  });

  it('keeps material for later when Claude is unavailable, and tries again', async () => {
    await say('boat');
    ports.replies.push(() => {
      throw new ThinkerUnavailable('overloaded');
    });
    await dream();
    ports.replies.push(reply(change({})));
    await dream();
    expect(await only()).toBeTruthy();
  });

  it('gives up on material that keeps failing without blocking the rest', async () => {
    await say('bad one', 'Bad');
    await say('good one', 'Good');
    for (let i = 0; i < 12; i++) ports.replies.push((r) => (r.prompt.includes('title: Bad') ? 'not json' : { changes: [change({})], diary: 'ok' }));
    await dream();
    const rows = await ports.sql.all<{ title: string; dream_state: string }>('SELECT title, dream_state FROM sources ORDER BY title');
    expect(rows.map((r) => r.dream_state)).toEqual(['failed', 'done']);
  });

  it('stops at the monthly budget', async () => {
    await setSetting(ports, 'monthly_budget_usd', '0');
    await say('boat');
    await dream();
    expect(ports.requests).toHaveLength(0);
    expect((await almanac.overview()).run?.error).toContain('budget');
  });
});

describe('what the owner says wins', () => {
  beforeEach(async () => {
    await say('I have a red boat');
    ports.replies.push(reply(change({ body: 'The boat is red.' })));
    await dream();
    later();
  });

  it('shows a correction at once and hands it to the next dream', async () => {
    const id = await only();
    await almanac.correct({ correction: 'The boat is blue, not red.', entryId: id, agent: 'Claude' });
    expect((await almanac.openEntry(id)).corrections).toHaveLength(1);
    expect((await almanac.search({ query: 'boat', limit: 3 })).results.find((r) => r.id === id)?.corrections).toEqual(['The boat is blue, not red.']);
    ports.replies.push((r) => {
      expect(r.prompt).toContain(`corrects entry: ${id}`);
      return { changes: [change({ action: 'update', id, body: 'The boat is blue.' })], diary: 'Fixed.' };
    });
    await dream();
    const after = await almanac.openEntry(id);
    expect(after.corrections).toHaveLength(0);
    expect(after.entry.body).toBe('The boat is blue.');
  });

  it('never changes or retires an entry\'s owner text', async () => {
    const id = await only();
    await almanac.setOwnerText({ entryId: id, text: 'My boat, my words.', agent: 'Claude' });
    await say('more boat');
    ports.replies.push(reply(change({ action: 'update', id, body: 'Rewritten.' })));
    await dream();
    expect((await almanac.openEntry(id)).entry).toMatchObject({ owner_text: 'My boat, my words.', body: 'Rewritten.' });
    later();
    await say('no boat');
    ports.replies.push(reply(change({ action: 'retire', id })));
    await dream();
    expect((await almanac.openEntry(id)).entry.owner_text).toBe('My boat, my words.');
    expect((await almanac.search({ query: 'my words', limit: 3 })).results[0]?.id).toBe(id);
  });

  it('keeps the search text of the edit that won when two edits collide', async () => {
    const id = await only();
    let tick = 0;
    ports.now = () => new Date(ports.clock.getTime() + tick++);
    const edit = (text: string) => almanac.setOwnerText({ entryId: id, text, agent: 'Claude' });
    const done = await Promise.allSettled([edit('walnut'), edit('mahogany')]);
    expect(done.map((d) => d.status).sort()).toEqual(['fulfilled', 'rejected']);
    const kept = (await almanac.openEntry(id)).entry.owner_text;
    const texts = await ports.sql.all<{ text: string }>('SELECT text FROM passages WHERE doc_id = ?', id);
    expect(texts.map((t) => t.text)).toContain(kept);
  });

  it('merges an entry into another and follows the old id', async () => {
    const id = await only();
    const { id: source } = await say('the vessel');
    ports.replies.push(reply(change({ title: 'Vessel', sources: [source] }), change({ action: 'retire', id, merged_into: 'Vessel' })));
    await dream();
    const { entry, sources } = await almanac.openEntry(id);
    expect(entry.title).toBe('Vessel');
    expect(sources).toHaveLength(2);
  });
});

describe('forgetting', () => {
  it('keeps nothing of a source that is forgotten while the model is reading it', async () => {
    const { id } = await say('SECRET boat');
    ports.replies.push(() => {
      void almanac.forget(id);
      return { changes: [change({ sources: [id] })], diary: 'x' };
    });
    await dream();
    expect(await ports.sql.all("SELECT id FROM entries WHERE status = 'active'")).toEqual([]);
    expect((await almanac.search({ query: 'boat', limit: 3 })).results).toEqual([]);
    expect(ports.requests).toHaveLength(1);
  });

  it('retires entries that rest on nothing else and rewrites the others', async () => {
    const a = await say('red boat', 'A');
    const b = await say('blue car', 'B');
    ports.replies.push(reply(change({ title: 'Boat', sources: [a.id] }), change({ title: 'Garage', sources: [a.id, b.id] })));
    await dream();
    await almanac.forget(a.id);
    const titles = () => ports.sql.all<{ title: string }>("SELECT title FROM entries WHERE status = 'active'");
    expect(await titles()).toEqual([{ title: 'Garage' }]);
    later();
    const id = await only();
    ports.replies.push((r) => {
      expect(r.prompt).toContain('(WITHDRAWN)');
      return { changes: [change({ action: 'update', id, title: 'Garage', body: 'A blue car.' })], diary: 'x' };
    });
    await dream();
    expect((await almanac.openEntry(id)).sources.map((s) => s.id)).toEqual([b.id]);
    later(31);
    await eraseForgotten(ports);
    expect(await ports.sql.all('SELECT id FROM sources WHERE id = ?', a.id)).toEqual([]);
    expect(await ports.sql.all('SELECT * FROM turns WHERE source_id = ?', a.id)).toEqual([]);
  });
});
