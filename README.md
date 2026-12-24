# Almanac

One memory that belongs to its owner, shared by every AI agent they use. An agent saves a conversation or a file; any other agent can find it later by asking in plain language. A nightly "dream cycle" reads what is new and keeps a small encyclopedia of the owner's world up to date.

Almanac is a backend, not an app. Agents reach it over [MCP](https://modelcontextprotocol.io).

## How it works

**Capture.** Agents save *sessions* (conversations, as evidence) and *artifacts* (notes, writing, images, recordings, any file, kept byte for byte). Everything records who wrote it, through which agent, and when. New material is searchable right away.

**Dream.** Once a night Claude reads the material that arrived since last time and creates, updates, merges or retires *entries*. Each entry lists the sources it rests on.

**Look up.** Search combines meaning (embeddings) and exact words. No language model runs while answering: the agent asking does the thinking.

The owner's words always win. The dream cycle has no way to change an artifact, a session, or the `owner_text` pinned to an entry. A correction shows on an entry immediately and is worked into the text by the next dream.

| Tool | What it does |
| --- | --- |
| `search` | Find entries, sessions and artifacts by meaning or words; filter by kind, agent, author, date |
| `open` | Read one item in full, with its sources and connections; without an id, an overview |
| `log` | Save a conversation, or add to one saved earlier |
| `add` | Keep a note or file: text, a web address, base64, or an upload link |
| `correct` | Say what is right, or pin the owner's exact words to an entry |
| `forget` | Remove an item; erased after 30 days |

## Layout

| Path | |
| --- | --- |
| `src/core/` | All behaviour. Depends only on the interfaces in `ports.ts`, never on Cloudflare |
| `src/core/dream.ts`, `dream-prompt.ts` | The dream cycle and its rules |
| `src/core/companion.ts` | Searchable text versions of files |
| `src/guidance.ts` | What agents are told about when to save and when to look things up |
| `src/mcp.ts` | The tools |
| `src/anthropic.ts` | Background model calls |
| `src/cloudflare/` | Hosting: adapters, sign-in, upload and download links, timer |
| `test/local.ts` | Local stand-ins for every port |

### Running it somewhere else

A local deployment needs its own versions of what is in `src/cloudflare/`: SQLite for D1, a folder for R2, any vector search for Vectorize, an embedding model, and a model for the dream cycle. `test/local.ts` already runs the whole core on plain SQLite and shows the shape. Two deployments share nothing.

## Hosting on Cloudflare

Uses Workers, D1, R2, Vectorize, Workers AI, Images, Media Transformations, KV (sign-ins only) and Secrets Store (the Claude API key).

```sh
npm install
npm run check          # types and tests
npx wrangler d1 migrations apply almanac-db --remote
npm run deploy
node scripts/admin.mjs setup-link   # one-time link for the owner to choose a passphrase
```

For a new installation, first create the resources named in `wrangler.jsonc` (the vector index has 1024 dimensions, cosine distance, and a string metadata index on `type`) and put your own ids and `PUBLIC_URL` in it.

`scripts/admin.mjs` also resets the passphrase, makes access tokens for agents without browser sign-in, asks for a dream now, and sets the monthly spending limit (default $40).

## Security

- `/mcp` accepts only OAuth access tokens or personal access tokens. Approving an agent takes the owner's passphrase, every time.
- Tokens, link tokens and the passphrase are stored only as hashes. Upload links work once; download links last an hour.
- Within one Almanac, every connected agent sees everything.
- Nothing personal belongs in this repository.

## Limits

Audio is transcribed up to 25 MB, video up to 100 MB and 10 minutes, documents are read up to 30 MB. Larger files are kept and can be found by title and description. Uploads go up to 2 GB.
