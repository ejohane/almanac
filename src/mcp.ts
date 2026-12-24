import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { UserError, type Almanac, type SearchResult, type SourceRef, type WrittenBy } from './core/almanac';
import { readAll, toBase64, clip } from './core/text';
import { localTime } from './core/settings';
import { describe, instructions } from './guidance';

export interface Caller {
  /** The agent this connection belongs to, such as "Claude". */
  agent: string;
}
export interface McpOptions {
  almanac: Almanac;
  owner: string;
  timezone: string;
  caller: Caller;
  publicUrl: string;
  fetchUrl(url: string): Promise<{ bytes: Uint8Array; filename: string; mime: string }>;
  fromBase64(value: string): Uint8Array;
}

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export function createServer(options: McpOptions): McpServer {
  const { almanac, owner, caller, publicUrl } = options;
  const server = new McpServer({ name: 'almanac', title: 'Almanac', version: '1.0.0' }, { instructions: instructions(owner) });

  const day = (iso: string) => localTime(new Date(iso), options.timezone).date;
  const author = (w: WrittenBy, agent: string) =>
    ({ owner: `written by ${owner}`, agent: `written by ${agent}`, other: 'written by someone else', mixed: `${owner} and ${agent}` })[w];
  const sourceLine = (s: SourceRef) => `${s.id} · ${s.kind} "${s.title}" · ${day(s.occurred_at)} · via ${s.agent}, ${author(s.written_by, s.agent)}`;

  const run = async (work: () => Promise<string | Content[]>) => {
    try {
      const result = await work();
      return { content: typeof result === 'string' ? [{ type: 'text' as const, text: result }] : result };
    } catch (error) {
      if (!(error instanceof UserError)) console.error('tool failed', error);
      const text = error instanceof UserError ? error.message : 'Almanac hit an unexpected problem and nothing was changed. Try once more.';
      return { content: [{ type: 'text' as const, text }], isError: true };
    }
  };

  const showResult = (r: SearchResult, i: number) => {
    const lines = [`${i + 1}. ${r.title} [${r.type}, id ${r.id}]`];
    if (r.type === 'entry') {
      lines.push(`   Distilled entry, updated ${day(r.date)}`);
      if (r.ownerText) lines.push(`   ${owner}'s own words: ${clip(r.ownerText, 700)}`);
      for (const c of r.corrections) lines.push(`   CORRECTED by ${owner}, overrides the text below: ${c}`);
    } else lines.push(`   ${day(r.date)} · via ${r.agent} · ${author(r.writtenBy!, r.agent!)}`);
    if (r.summary) lines.push(`   ${clip(r.summary, 500)}`);
    for (const p of r.passages) if (!r.summary || !r.summary.startsWith(p.slice(0, 80))) lines.push(`   > ${p.replace(/\n+/g, '\n   > ')}`);
    if (r.sources.length) lines.push(`   From: ${r.sources.map((s) => `${s.kind} ${s.id} (${day(s.occurred_at)}, ${s.agent})`).join('; ')}`);
    return lines.join('\n');
  };

  server.registerTool(
    'search',
    {
      title: 'Search memory',
      description: describe.search(owner),
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({
        query: z.string().optional().describe('What to look for, in plain language. Leave out for the newest items.'),
        kind: z.enum(['entry', 'session', 'artifact']).optional().describe('entry: distilled knowledge. session: conversations. artifact: files and notes. Default: all.'),
        agent: z.string().optional().describe('Only sessions and artifacts that came through this agent, such as "ChatGPT".'),
        written_by: z.enum(['owner', 'agent', 'other']).optional().describe(`Only artifacts written by ${owner} (owner), an agent, or someone else (other).`),
        since: z.string().optional().describe('Earliest date, YYYY-MM-DD.'),
        until: z.string().optional().describe('Latest date, YYYY-MM-DD.'),
        limit: z.number().int().min(1).max(30).default(8),
      }),
    },
    (args) =>
      run(async () => {
        const { results, weak } = await almanac.search({
          query: args.query, kind: args.kind, agent: args.agent, writtenBy: args.written_by, since: args.since, until: args.until, limit: args.limit,
        });
        if (!results.length) return args.query ? 'Nothing found. Try other words, or remove filters.' : 'The memory is empty.';
        const head = weak ? 'No close match. These are the nearest items and may be unrelated:' : `${results.length} result${results.length === 1 ? '' : 's'}. Use open with an id to read one in full.`;
        return `${head}\n\n${results.map(showResult).join('\n\n')}`;
      }),
  );

  server.registerTool(
    'open',
    {
      title: 'Open from memory',
      description: describe.open(owner),
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.object({
        id: z.string().optional().describe('An id from search, such as ent_…, ses_… or art_…. Leave out for an overview.'),
        from: z.number().int().min(0).default(0).describe('Where to continue in a long item, as given at the end of the previous part.'),
      }),
    },
    (args) =>
      run(async () => {
        if (!args.id) return overview();
        if (args.id.startsWith('ent_')) return openEntry(args.id);
        return openSource(args.id, args.from);
      }),
  );

  async function overview(): Promise<string> {
    const o = await almanac.overview();
    const lines = [`${owner}'s memory holds ${o.counts.entries} entries, ${o.counts.sessions} sessions and ${o.counts.artifacts} artifacts. ${o.counts.waiting} items are waiting for the next dream cycle.`];
    if (o.run) {
      const state = o.run.error ? `stopped: ${o.run.error}` : o.run.finished_at ? 'finished' : 'still running';
      lines.push(`Last dream cycle: ${day(o.run.started_at)}, ${state}. Read ${o.run.sources} items; created ${o.run.created}, updated ${o.run.updated}, retired ${o.run.retired} entries.${o.run.notes ? `\n${o.run.notes}` : ''}`);
    } else lines.push('The dream cycle has not run yet.');
    lines.push(`Model spending this month: $${o.budget.spent.toFixed(2)} of $${o.budget.limit}.`);
    if (o.troubled.length) lines.push(`Needs attention:\n${o.troubled.map((t) => `- ${t.title} (${t.id}): ${t.problem}`).join('\n')}`);
    if (o.recent.length) lines.push(`Newest:\n${o.recent.map((r) => `- ${r.title} [${r.type}, id ${r.id}] ${day(r.date)}`).join('\n')}`);
    return lines.join('\n\n');
  }

  async function openEntry(id: string): Promise<string> {
    const { entry, corrections, sources, links } = await almanac.openEntry(id);
    const aliases = JSON.parse(entry.aliases) as string[];
    const lines = [`# ${entry.title}`, `${entry.category} · id ${entry.id} · updated ${day(entry.updated_at)}${aliases.length ? ` · also: ${aliases.join(', ')}` : ''}`];
    if (corrections.length) lines.push(`CORRECTED by ${owner}, overrides anything below until the next dream cycle:\n${corrections.map((c) => `- ${c.description}`).join('\n')}`);
    if (entry.owner_text) lines.push(`## In ${owner}'s own words (${day(entry.owner_text_at!)}, via ${entry.owner_text_agent})\n${entry.owner_text}`);
    lines.push(`## Distilled by the dream cycle\n${entry.summary}\n\n${entry.body}`);
    if (links.length) lines.push(`## Connected entries\n${links.map((l) => (l.incoming ? `- ${l.title} (${l.id}) → ${l.relation} → this` : `- this → ${l.relation} → ${l.title} (${l.id})`)).join('\n')}`);
    lines.push(`## Where this comes from\n${sources.map((s) => `- ${sourceLine(s)}`).join('\n') || '- The original material was removed.'}`);
    return lines.join('\n\n');
  }

  async function openSource(id: string, from: number): Promise<Content[]> {
    const { source, entries, turns, text, next } = await almanac.openSource(id, from);
    const lines = [`# ${source.title}`, `${source.kind} · id ${source.id} · ${day(source.occurred_at)} · via ${source.agent} · ${author(source.written_by, source.agent)}`];
    const content: Content[] = [];
    if (source.kind === 'artifact') {
      lines.push(`File: ${source.filename}, ${source.mime}, ${source.size} bytes${source.origin_url ? `, from ${source.origin_url}` : ''}\nOriginal (private link, works for one hour): ${publicUrl}/file/${await almanac.downloadLink(source)}`);
      if (source.description) lines.push(`Note saved with it: ${source.description}`);
      if (source.text_state !== 'ready') lines.push(source.text_state === 'waiting' ? 'Its text version is still being made.' : `It has no text version: ${source.text_note}`);
      else if (source.text_note) lines.push(`Text version (${source.text_note}):`);
      if (source.preview_key && from === 0) {
        const preview = await almanac.ports.blobs.get(source.preview_key);
        if (preview) content.push({ type: 'image', data: toBase64(await readAll(preview.body)), mimeType: 'image/jpeg' });
      }
    }
    if (turns.length) lines.push(turns.map((t) => `[${t.seq}] ${t.speaker === 'owner' ? owner : source.agent}: ${t.text}`).join('\n\n'));
    if (text) lines.push(text);
    if (next !== null) lines.push(`There is more. Continue with open, id ${source.id}, from ${next}.`);
    if (entries.length) lines.push(`Entries that draw on this: ${entries.map((e) => `${e.title} (${e.id})`).join('; ')}`);
    return [{ type: 'text', text: lines.join('\n\n') }, ...content];
  }

  server.registerTool(
    'log',
    {
      title: 'Save conversation',
      description: describe.log(owner),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      inputSchema: z.object({
        title: z.string().min(1).max(200).describe('What the conversation was about, specific enough to recognise in a list.'),
        turns: z
          .array(z.object({ speaker: z.enum(['owner', 'agent']).describe(`owner is ${owner}, agent is you.`), text: z.string() }))
          .min(1)
          .describe('In order. Only turns not saved before.'),
        session_id: z.string().optional().describe('From an earlier log call in this same conversation, to add to it.'),
        agent: z.string().optional().describe('Only when the conversation was with a different agent than you, such as one pasted in from elsewhere.'),
        date: z.string().optional().describe('When it took place, if not now.'),
      }),
    },
    (args) =>
      run(async () => {
        const saved = await almanac.log({ title: args.title, turns: args.turns, agent: args.agent ?? caller.agent, sessionId: args.session_id, occurredAt: args.date });
        return saved.added
          ? `Saved ${saved.added} turns (${saved.total} in total). session_id: ${saved.id}. Findable now. If this conversation goes on, log the new turns with this session_id.`
          : `Those turns were already saved. session_id: ${saved.id}.`;
      }),
  );

  server.registerTool(
    'add',
    {
      title: 'Keep a note or file',
      description: describe.add(owner),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      inputSchema: z.object({
        title: z.string().min(1).max(200),
        written_by: z.enum(['owner', 'agent', 'other']).describe(`Who made it: ${owner} (owner), you or another agent (agent), or somebody else, such as a saved article (other).`),
        text: z.string().optional().describe('The full text, unchanged.'),
        url: z.string().optional().describe('A public web address to save the content of.'),
        base64: z.string().optional().describe('The bytes of a small file. Needs filename.'),
        filename: z.string().optional().describe('With extension, such as sketch.png. Default for text: note.md.'),
        description: z.string().default('').describe('What it is and why it matters, in a sentence or two. Makes images, audio and video much easier to find.'),
        date: z.string().optional().describe('When it was made, if not now.'),
      }),
    },
    (args) =>
      run(async () => {
        const base = { title: args.title, writtenBy: args.written_by, description: args.description, agent: caller.agent, occurredAt: args.date ?? new Date().toISOString() };
        if ([args.text, args.url, args.base64].filter((v) => v !== undefined).length > 1) throw new UserError('Pass only one of text, url and base64.');
        let saved;
        if (args.text !== undefined) saved = await almanac.addBytes({ ...base, filename: args.filename ?? 'note.md', bytes: new TextEncoder().encode(args.text) });
        else if (args.url) saved = await almanac.addBytes({ ...base, ...(await options.fetchUrl(args.url)), originUrl: args.url });
        else if (args.base64) {
          if (!args.filename) throw new UserError('A filename is needed with base64.');
          let bytes: Uint8Array;
          try {
            bytes = options.fromBase64(args.base64);
          } catch {
            throw new UserError('That is not valid base64.');
          }
          saved = await almanac.addBytes({ ...base, filename: args.filename, bytes });
        } else {
          const link = `${publicUrl}/upload/${await almanac.uploadLink(base)}`;
          return `Nothing is saved yet. Upload link for "${args.title}", for one file, valid for 24 hours:\n${link}\n\nGive ${owner} this link to pick the file on their phone or computer. If you have the file and a shell, you can send it yourself: curl -T FILE ${link}/`;
        }
        if (saved.duplicate) return `This exact content is already saved as "${saved.title}" (id ${saved.id}).`;
        return `Saved "${saved.title}" (id ${saved.id}). ${saved.ready ? 'Findable now.' : 'Findable by title and description now; its text version is being made.'}`;
      }),
  );

  server.registerTool(
    'correct',
    {
      title: 'Correct memory',
      description: describe.correct(owner),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      inputSchema: z.object({
        entry_id: z.string().optional().describe('The entry that is wrong, if there is one. Needed for owner_text.'),
        correction: z.string().optional().describe(`What is right, in ${owner}'s words, and what it replaces.`),
        owner_text: z.string().optional().describe(`Exact wording from ${owner} to pin to the entry. Replaces earlier pinned text; an empty string removes it.`),
      }),
    },
    (args) =>
      run(async () => {
        if (args.owner_text !== undefined) {
          if (!args.entry_id) throw new UserError('owner_text needs an entry_id. Search for the entry first.');
          const entry = await almanac.setOwnerText({ entryId: args.entry_id, text: args.owner_text, agent: caller.agent });
          return args.owner_text.trim() ? `Pinned ${owner}'s words to "${entry.title}". The dream cycle will not change them.` : `Removed the pinned words from "${entry.title}".`;
        }
        if (!args.correction?.trim()) throw new UserError('Say what is right in correction.');
        const { entry } = await almanac.correct({ correction: args.correction, entryId: args.entry_id, agent: caller.agent });
        return entry ? `Noted on "${entry.title}". It overrides the entry from now on, and tonight's dream cycle rewrites the text.` : "Noted. Tonight's dream cycle fixes the entries it concerns.";
      }),
  );

  server.registerTool(
    'forget',
    {
      title: 'Remove from memory',
      description: describe.forget(owner),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      inputSchema: z.object({ id: z.string().describe('An id from search.') }),
    },
    (args) =>
      run(async () => {
        const gone = await almanac.forget(args.id);
        return `Removed "${gone.title}". It will be erased in 30 days.${gone.affected ? ` ${gone.affected} entries drew on it; the next dream cycle takes it out of them.` : ''}`;
      }),
  );

  return server;
}
