/** The owner's passphrase: the only way to approve a new agent. */
import { scrypt, timingSafeEqual } from 'node:crypto';
import type { Ports } from '../core/ports';
import { getSetting, setSetting } from '../core/settings';
import { sha256 } from '../core/text';

const MAX_FAILURES = 8;
const WINDOW_MINUTES = 15;

function derive(passphrase: string, salt: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) =>
    scrypt(passphrase.normalize('NFKC'), salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, key) => (error ? reject(error) : resolve(key))),
  );
}
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

export async function setPassphrase(ports: Ports, passphrase: string): Promise<void> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  await setSetting(ports, 'passphrase', `${hex(salt)}:${hex(await derive(passphrase, salt))}`);
}

export async function checkPassphrase(ports: Ports, passphrase: string, address: string): Promise<'ok' | 'wrong' | 'blocked' | 'not set'> {
  const stored = await getSetting(ports, 'passphrase');
  if (!stored) return 'not set';
  const client = await sha256(address);
  const now = ports.now();
  const since = new Date(now.getTime() - WINDOW_MINUTES * 60_000).toISOString();
  // Counted before checking, so that parallel guesses cannot slip past the limit.
  await ports.sql.batch([
    { sql: 'DELETE FROM login_failures WHERE at < ?', params: [since] },
    { sql: 'INSERT INTO login_failures (client, at) VALUES (?, ?)', params: [client, now.toISOString()] },
  ]);
  const [row] = await ports.sql.all<{ n: number }>('SELECT COUNT(*) AS n FROM login_failures WHERE client = ?', client);
  if (row!.n > MAX_FAILURES) return 'blocked';
  const [salt, expected] = stored.split(':').map((part) => Buffer.from(part, 'hex'));
  if (!timingSafeEqual(await derive(passphrase, salt!), expected!)) return 'wrong';
  await ports.sql.batch([{ sql: 'DELETE FROM login_failures WHERE client = ?', params: [client] }]);
  return 'ok';
}
