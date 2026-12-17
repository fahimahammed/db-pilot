import type { Database } from './database.ts';

export interface MailSettings {
  host: string;
  port: number;
  /** `tls` from the first byte, usually port 465. `starttls` upgrades, usually port 587. */
  security: 'tls' | 'starttls';
  username: string;
  /** Null for a server that needs no login. */
  passwordSealed: Buffer | null;
  sender: string;
  recipients: string[];
}
export interface HeartbeatSettings {
  /** The URL can hold a secret, so only the host is shown. */
  urlSealed: Buffer;
  host: string;
}
/** What the monitor sees in one round. The key says what it is about, so it is the same in every round. */
export interface Seen {
  key: string;
  clusterId: string | null;
  kind: 'problem' | 'event';
  text: string;
}
export interface Alert extends Seen {
  id: number;
  openedAt: number;
  closedAt: number | null;
}
export interface Unsent extends Alert {
  change: 'opened' | 'reminder' | 'solved' | 'opened and solved' | 'happened';
}

const ALERT = `SELECT id, key, cluster_id AS clusterId, kind, text, opened_at AS openedAt, closed_at AS closedAt,
  sent_at AS sentAt, closed_sent_at AS closedSentAt FROM alerts`;
interface Row extends Alert {
  sentAt: number | null;
  closedSentAt: number | null;
}

export class AlertStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  /** Opens what is new, updates the text of what is still seen, and closes problems that are not seen any more. */
  sync(now: number, seen: readonly Seen[]): void {
    this.#db.transaction(() => {
      const open = new Map((this.#db.prepare(`${ALERT} WHERE closed_at IS NULL`).all() as Row[]).map((r) => [r.key, r]));
      for (const s of seen) {
        const old = open.get(s.key);
        if (old) {
          this.#db.prepare('UPDATE alerts SET text = ? WHERE id = ?').run(s.text, old.id);
          open.delete(s.key);
        } else if (s.kind === 'problem') {
          this.#db.prepare('INSERT INTO alerts (key, cluster_id, kind, text, opened_at) VALUES (?, ?, ?, ?, ?)')
            .run(s.key, s.clusterId, s.kind, s.text, now);
        } else {
          // An event exists once, also after the next restart of dbpilot.
          this.#db.prepare(`INSERT INTO alerts (key, cluster_id, kind, text, opened_at, closed_at) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT DO NOTHING`).run(s.key, s.clusterId, s.kind, s.text, now, now);
        }
      }
      for (const gone of open.values()) this.#db.prepare('UPDATE alerts SET closed_at = ? WHERE id = ?').run(now, gone.id);
    })();
  }

  /** Something that happened, outside of a round. Saved once for its key. */
  event(now: number, e: Omit<Seen, 'kind'>): void {
    this.#db.prepare(`INSERT INTO alerts (key, cluster_id, kind, text, opened_at, closed_at) VALUES (?, ?, 'event', ?, ?, ?)
      ON CONFLICT DO NOTHING`).run(e.key, e.clusterId, e.text, now, now);
  }

  list({ open, limit = 100 }: { open: boolean; limit?: number }): Alert[] {
    const rows = this.#db.prepare(`${ALERT} WHERE (closed_at IS NULL) = ? ORDER BY opened_at DESC, id DESC LIMIT ?`)
      .all(open ? 1 : 0, limit) as Row[];
    return rows.map(({ sentAt: _, closedSentAt: __, ...alert }) => alert);
  }

  /** What the next email must say, oldest first. */
  unsent(now: number, remindAfterMs: number): Unsent[] {
    const rows = this.#db.prepare(`${ALERT} WHERE (closed_at IS NULL AND (sent_at IS NULL OR sent_at <= ?))
      OR (closed_at IS NOT NULL AND kind = 'problem' AND closed_sent_at IS NULL)
      OR (kind = 'event' AND sent_at IS NULL) ORDER BY opened_at, id`).all(now - remindAfterMs) as Row[];
    return rows.map(({ sentAt, closedSentAt: _, ...alert }) => ({
      ...alert,
      change: alert.kind === 'event' ? 'happened'
        : alert.closedAt === null ? (sentAt === null ? 'opened' : 'reminder')
          : (sentAt === null ? 'opened and solved' : 'solved'),
    }));
  }

  markSent(alerts: readonly Unsent[], now: number): void {
    this.#db.transaction(() => {
      for (const a of alerts) {
        if (a.closedAt === null || a.kind === 'event') this.#db.prepare('UPDATE alerts SET sent_at = ? WHERE id = ?').run(now, a.id);
        else this.#db.prepare('UPDATE alerts SET sent_at = coalesce(sent_at, ?), closed_sent_at = ? WHERE id = ?').run(now, now, a.id);
      }
      this.#db.prepare('UPDATE mail_settings SET last_error = NULL').run();
    })();
  }

  mail(): MailSettings | undefined {
    const row = this.#db.prepare(`SELECT host, port, security, username, password_sealed AS passwordSealed, sender, recipients
      FROM mail_settings`).get() as (Omit<MailSettings, 'recipients'> & { recipients: string }) | undefined;
    return row && { ...row, recipients: JSON.parse(row.recipients) as string[] };
  }

  saveMail(s: MailSettings): void {
    this.#db.prepare(`INSERT INTO mail_settings (id, host, port, security, username, password_sealed, sender, recipients)
      VALUES (1, @host, @port, @security, @username, @passwordSealed, @sender, @recipients)
      ON CONFLICT (id) DO UPDATE SET host = excluded.host, port = excluded.port, security = excluded.security,
        username = excluded.username, password_sealed = excluded.password_sealed, sender = excluded.sender,
        recipients = excluded.recipients, last_error = NULL`).run({ ...s, recipients: JSON.stringify(s.recipients) });
  }

  /** The last reason why an email could not be sent. Cleared by the next success. */
  mailError(): string | null {
    return (this.#db.prepare('SELECT last_error FROM mail_settings').pluck().get() as string | null | undefined) ?? null;
  }

  setMailError(error: string): void {
    this.#db.prepare('UPDATE mail_settings SET last_error = ?').run(error);
  }

  heartbeat(): HeartbeatSettings | undefined {
    return this.#db.prepare('SELECT url_sealed AS urlSealed, host FROM heartbeat_settings').get() as HeartbeatSettings | undefined;
  }

  saveHeartbeat(s: HeartbeatSettings): void {
    this.#db.prepare(`INSERT INTO heartbeat_settings (id, url_sealed, host) VALUES (1, @urlSealed, @host)
      ON CONFLICT (id) DO UPDATE SET url_sealed = excluded.url_sealed, host = excluded.host`).run(s);
  }

  forgetHeartbeat(): void {
    this.#db.prepare('DELETE FROM heartbeat_settings').run();
  }
}
