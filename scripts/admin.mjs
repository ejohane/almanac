#!/usr/bin/env node
/**
 * Owner's maintenance commands. They need a Cloudflare API token that can edit the database:
 *   CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… node scripts/admin.mjs <command>
 *
 *   setup-link            a one-time link, valid for 7 days, to choose (or reset) the passphrase
 *   token <agent>         an access token for an agent that cannot sign in through a browser
 *   revoke <agent>        stop all access tokens of that agent
 *   dream                 ask for a dream cycle now instead of tonight (starts within two minutes)
 *   budget <usd>          the monthly limit for Claude API spending
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

const config = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
const databaseId = config.match(/"database_id":\s*"([^"]+)"/)[1];
const publicUrl = config.match(/"PUBLIC_URL":\s*"([^"]+)"/)[1];
const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } = process.env;

async function run(sql, ...params) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${databaseId}/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql, params }),
  });
  const body = await response.json();
  if (!body.success) throw new Error(JSON.stringify(body.errors));
  return body.result[0];
}
const set = (key, value) => run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value);
const secret = () => `alm_${randomBytes(30).toString('hex')}`;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();

const [command, argument] = process.argv.slice(2);
if (command === 'setup-link') {
  const value = secret();
  // An earlier link stops working when a new one is made.
  await run("UPDATE tickets SET used_at = ? WHERE purpose = 'owner-setup' AND used_at IS NULL", now());
  await run("INSERT INTO tickets (token_hash, purpose, data, expires_at) VALUES (?, 'owner-setup', '{}', ?)", hash(value), new Date(Date.now() + 7 * 86_400_000).toISOString());
  console.log(`${publicUrl}/setup/${value}`);
} else if (command === 'token' && argument) {
  const value = secret();
  await run('INSERT INTO access_tokens (token_hash, agent, created_at) VALUES (?, ?, ?)', hash(value), argument, now());
  console.log(value);
} else if (command === 'revoke' && argument) {
  const { meta } = await run('UPDATE access_tokens SET revoked_at = ? WHERE agent = ? AND revoked_at IS NULL', now(), argument);
  console.log(`Revoked ${meta.changes}`);
} else if (command === 'dream') {
  await set('dream_requested', 'yes');
  console.log('Requested. It starts within two minutes.');
} else if (command === 'budget' && Number(argument) >= 0) {
  await set('monthly_budget_usd', String(Number(argument)));
  console.log(`The limit is now $${Number(argument)} a month.`);
} else {
  console.error('Usage: admin.mjs setup-link | token <agent> | revoke <agent> | dream | budget <usd>');
  process.exit(1);
}
