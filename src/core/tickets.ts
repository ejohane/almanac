import type { Ports } from './ports';
import { randomToken, sha256 } from './text';

export type TicketPurpose = 'upload' | 'download' | 'owner-setup';

/** Creates a link token that works for one purpose until it expires. */
export async function issueTicket(ports: Ports, purpose: TicketPurpose, data: unknown, minutes: number): Promise<string> {
  const token = randomToken();
  await ports.sql.batch([
    {
      sql: 'INSERT INTO tickets (token_hash, purpose, data, expires_at) VALUES (?, ?, ?, ?)',
      params: [await sha256(token), purpose, JSON.stringify(data), new Date(ports.now().getTime() + minutes * 60_000).toISOString()],
    },
  ]);
  return token;
}

export async function readTicket<T>(ports: Ports, purpose: TicketPurpose, token: string): Promise<T | null> {
  const [row] = await ports.sql.all<{ data: string }>(
    'SELECT data FROM tickets WHERE token_hash = ? AND purpose = ? AND used_at IS NULL AND expires_at > ?',
    await sha256(token),
    purpose,
    ports.now().toISOString(),
  );
  return row ? (JSON.parse(row.data) as T) : null;
}

/** Marks a ticket as used. False when somebody else used it first. */
export async function useTicket(ports: Ports, token: string): Promise<boolean> {
  const [changed] = await ports.sql.batch([
    {
      sql: 'UPDATE tickets SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?',
      params: [ports.now().toISOString(), await sha256(token), ports.now().toISOString()],
    },
  ]);
  return changed === 1;
}
