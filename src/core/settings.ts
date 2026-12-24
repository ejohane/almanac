import type { Ports, SqlValue } from './ports';

export interface Settings {
  ownerName: string;
  timezone: string;
}

export async function getSettings(ports: Ports): Promise<Settings> {
  const rows = await ports.sql.all<{ key: string; value: string }>("SELECT key, value FROM settings WHERE key IN ('owner_name', 'timezone')");
  const map = new Map(rows.map((r) => [r.key, r.value]));
  return { ownerName: map.get('owner_name') ?? 'the owner', timezone: map.get('timezone') ?? 'UTC' };
}

export async function getSetting(ports: Ports, key: string): Promise<string | null> {
  const [row] = await ports.sql.all<{ value: string }>('SELECT value FROM settings WHERE key = ?', key);
  return row?.value ?? null;
}

export async function setSetting(ports: Ports, key: string, value: SqlValue): Promise<void> {
  await ports.sql.batch([{ sql: 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', params: [key, value] }]);
}

/** The moment a calendar day begins in the owner's time zone. */
export function startOfDay(date: string, timezone: string): Date {
  const utc = new Date(`${date}T00:00:00Z`);
  const shown = new Date(`${utc.toLocaleString('sv-SE', { timeZone: timezone }).replace(' ', 'T')}Z`);
  return new Date(utc.getTime() - (shown.getTime() - utc.getTime()));
}

/** Calendar date and hour in the owner's time zone. */
export function localTime(at: Date, timezone: string): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
}
