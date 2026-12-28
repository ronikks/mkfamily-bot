import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS guests(id TEXT PRIMARY KEY, profile TEXT NOT NULL DEFAULT '{}', history TEXT NOT NULL DEFAULT '[]', last_at INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0, pause_reason TEXT);
    CREATE TABLE IF NOT EXISTS log(id INTEGER PRIMARY KEY, guest TEXT NOT NULL, who TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS log_guest ON log(guest, id);
    CREATE TABLE IF NOT EXISTS tickets(number INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, guest TEXT NOT NULL, data TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new', at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS inbox(wa_id TEXT PRIMARY KEY, guest TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0);`);
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const run = (sql, ...a) => db.prepare(sql).run(...a);
  const ensure = (g) => run('INSERT OR IGNORE INTO guests(id) VALUES(?)', g);
  const ticket = (kind, guest, data) => {
    const json = JSON.stringify(data);
    const same = one('SELECT number FROM tickets WHERE kind=? AND guest=? AND data=? AND at>? ORDER BY number DESC', kind, guest, json, Date.now() - 10 * 60e3);
    if (same) return { number: same.number, duplicate: true };
    return { number: Number(run('INSERT INTO tickets(kind,guest,data,at) VALUES(?,?,?,?)', kind, guest, json, Date.now()).lastInsertRowid) };
  };
  return {
    close: () => db.close(),
    getGuest: (g) => { const r = one('SELECT profile FROM guests WHERE id=?', g); return r ? JSON.parse(r.profile) : null; },
    saveGuest: (g, p) => { ensure(g); run('UPDATE guests SET profile=? WHERE id=?', JSON.stringify(p), g); },
    getChat: (g) => { ensure(g); const r = one('SELECT history,last_at,paused FROM guests WHERE id=?', g); return { history: JSON.parse(r.history), lastAt: r.last_at, paused: !!r.paused }; },
    saveChat: (g, h) => { ensure(g); run('UPDATE guests SET history=?, last_at=? WHERE id=?', JSON.stringify(h), Date.now(), g); },
    pause: (g, on, reason = null) => { ensure(g); run('UPDATE guests SET paused=?, pause_reason=? WHERE id=?', on ? 1 : 0, on ? reason : null, g); },
    log: (g, who, text) => { ensure(g); run('INSERT INTO log(guest,who,text,at) VALUES(?,?,?,?)', g, who, text, Date.now()); },
    question: (g, d) => ticket('handoff', g, d),
    /** Вернуть переписку, если сервер перезапустился и потерял базу. */
    restore: (g, { messages, tickets, profile }) => {
      ensure(g);
      messages.forEach((m) => run('INSERT INTO log(guest,who,text,at) VALUES(?,?,?,?)', g, m.who, m.text, Date.now()));
      [...tickets].reverse().forEach((t) => run('INSERT OR IGNORE INTO tickets(number,kind,guest,data,at) VALUES(?,?,?,?,?)', t.number, t.kind, g, JSON.stringify(t.data), Date.now()));
      const history = messages.map((m) => (m.who === 'guest' ? { role: 'user', content: m.text } : { role: 'assistant', content: [{ type: 'text', text: m.text }] }));
      while (history[0]?.role === 'assistant') history.shift();
      run('UPDATE guests SET history=?, last_at=?, profile=? WHERE id=?', JSON.stringify(history), Date.now(), JSON.stringify(profile ?? {}), g);
    },
    ticketsOf: (g) => all('SELECT number,kind,data FROM tickets WHERE guest=? ORDER BY number DESC LIMIT 20', g).map((t) => ({ ...t, data: JSON.parse(t.data) })),
    /** Не храним переписку и номера дольше нужного. */
    purge: (days) => { const old = Date.now() - days * 864e5; for (const { guest } of all('SELECT guest FROM log GROUP BY guest HAVING max(at)<?', old)) for (const t of ['log', 'tickets', 'inbox', 'guests']) run(`DELETE FROM ${t} WHERE ${t === 'guests' ? 'id' : 'guest'}=?`, guest); },
    order: (g, d) => ticket('order', g, d),
    booking: (g, d) => ticket('booking', g, d),
    setStatus: (n, s) => run('UPDATE tickets SET status=? WHERE number=?', s, n).changes > 0,
    /** false, если это сообщение уже приходило: Meta иногда присылает их повторно. */
    receive: (id, g, text) => run('INSERT OR IGNORE INTO inbox(wa_id,guest,text,at) VALUES(?,?,?,?)', id, g, text, Date.now()).changes > 0,
    pending: (g) => all('SELECT wa_id,text FROM inbox WHERE guest=? AND done=0 ORDER BY rowid', g),
    pendingGuests: () => all('SELECT DISTINCT guest FROM inbox WHERE done=0 AND at>?', Date.now() - 3600e3).map((r) => r.guest),
    finish: (ids) => ids.forEach((id) => run('UPDATE inbox SET done=1 WHERE wa_id=?', id)),
    tickets: () => all('SELECT * FROM tickets ORDER BY number DESC LIMIT 200').map((t) => ({ ...t, data: JSON.parse(t.data) })),
    chats: () => all('SELECT id,profile,last_at,paused,pause_reason FROM guests ORDER BY paused DESC, last_at DESC LIMIT 100').map((g) => ({ ...g, profile: JSON.parse(g.profile) })),
    messages: (g) => all('SELECT * FROM (SELECT id,who,text,at FROM log WHERE guest=? ORDER BY id DESC LIMIT 200) ORDER BY id', g),
  };
}
