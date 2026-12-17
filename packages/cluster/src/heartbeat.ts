import { isIP } from 'node:net';
import { redact, safeText } from '@dbpilot/core';
import { AlertStore, type Database, type KeyRing } from '@dbpilot/store';
import { secretContext } from './tools.ts';

const TIMEOUT_MS = 10_000;

/** Loopback, private, shared, link-local and cloud metadata addresses. A heartbeat must leave this network. */
const isInside = (ip: string): boolean =>
  /^(0|10|127)\.|^169\.254\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip) ||
  /^\[?(::1?|f[cd].*|fe[89ab].*|::ffff:.*)\]?$/i.test(ip);

/** Refuses what is not an outside HTTPS address. Checked again before every call, because DNS answers can change. */
export async function checkHeartbeatUrl(text: string, resolve: (name: string) => Promise<string[]>): Promise<URL> {
  const url = URL.canParse(text) ? new URL(text) : undefined;
  if (url?.protocol !== 'https:') throw new Error('The heartbeat address must start with https://');
  if (url.username || url.password) throw new Error('Enter the address without a user or password');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) throw new Error('The heartbeat must go to a service outside of this network');
  const addresses = isIP(host) ? [host] : await resolve(host).catch(() => []);
  if (addresses.length === 0) throw new Error(`${host} does not resolve to an address`);
  if (addresses.some(isInside)) throw new Error('The heartbeat must go to a service outside of this network');
  return url;
}

interface HeartbeatDeps {
  db: Database;
  keys: KeyRing;
  resolve(name: string): Promise<string[]>;
  fetch: typeof fetch;
  log(text: string, error?: unknown): void;
}

/** FR-43: an outside service expects a call every minute and alerts when the calls stop. */
export class Heartbeat {
  readonly #deps: HeartbeatDeps;
  readonly #store: AlertStore;
  #lastAt: number | null = null;
  #error: string | null = null;

  constructor(deps: HeartbeatDeps) {
    this.#deps = deps;
    this.#store = new AlertStore(deps.db);
  }

  async save(text: string): Promise<void> {
    this.store(await checkHeartbeatUrl(text, this.#deps.resolve));
  }

  /** For an address that `checkHeartbeatUrl` accepted. */
  store(url: URL): void {
    this.#store.saveHeartbeat({ urlSealed: this.#deps.keys.seal(url.href, secretContext.heartbeat), host: url.hostname });
    this.#lastAt = null;
    this.#error = null;
  }

  forget(): void {
    this.#store.forgetHeartbeat();
    this.#lastAt = null;
    this.#error = null;
  }

  state(): { host: string | null; lastAt: number | null; error: string | null } {
    return { host: this.#store.heartbeat()?.host ?? null, lastAt: this.#lastAt, error: this.#error };
  }

  /** `isWorking`: the monitor finished a round recently. A controller that only half works must not say it is fine. */
  async beat(isWorking: boolean, now = Date.now()): Promise<boolean> {
    const settings = this.#store.heartbeat();
    if (!settings || !isWorking) return false;
    const text = this.#deps.keys.unseal(settings.urlSealed, secretContext.heartbeat);
    // The path often is the secret of the check.
    const secret = text.slice(new URL(text).origin.length + 1);
    try {
      const url = await checkHeartbeatUrl(text, this.#deps.resolve);
      const response = await this.#deps.fetch(url.href, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
      await response.body?.cancel();
      if (!response.ok) throw new Error(`${settings.host} answered with ${response.status}`);
      this.#lastAt = now;
      this.#error = null;
      return true;
    } catch (error) {
      this.#error = safeText(redact(error instanceof Error ? error.message : String(error), secret === '' ? [] : [secret]));
      this.#deps.log(`The heartbeat to ${settings.host} failed`);
      return false;
    }
  }
}
