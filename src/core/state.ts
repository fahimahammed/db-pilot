import type { FsState } from '../adapters/fs-state.js';
import { DEFAULT_CONFIG_TEXT, DEFAULT_SERVERS_TEXT } from './schemas.js';

export interface InitResult {
  home: string;
  config: 'created' | 'unchanged';
  servers: 'created' | 'unchanged';
  initialized: boolean;
}

/**
 * Initialize local state. Safe to rerun: existing contents are preserved
 * byte-for-byte, and only missing files are published atomically.
 * Refuses unsafe existing state instead of overwriting it.
 */
export function initState(fsState: FsState): InitResult {
  fsState.assertTrusted('init');
  fsState.ensureHome();
  fsState.assertSafeToPublish('init');

  const { config, servers } = fsState.paths;
  const configStatus = fsState.publishIfMissing(config, DEFAULT_CONFIG_TEXT);
  const serversStatus = fsState.publishIfMissing(servers, DEFAULT_SERVERS_TEXT);
  // Final read: the published (or preserved) state must validate.
  fsState.readSnapshot('init');

  return {
    home: fsState.home,
    config: configStatus,
    servers: serversStatus,
    initialized: configStatus === 'created' || serversStatus === 'created',
  };
}
