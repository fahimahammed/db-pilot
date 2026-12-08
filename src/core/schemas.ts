import { stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';

export const CONFIG_SCHEMA_VERSION = 1 as const;
export const SERVERS_SCHEMA_VERSION = 1 as const;

/** Directory mode for the state home (`~/.dbpilot` or `$DBPILOT_HOME`). */
export const HOME_MODE = 0o700;
/** File mode for state YAML files. */
export const FILE_MODE = 0o600;
/** Upper bound for a state YAML file. Prevents unbounded parsing. */
export const MAX_YAML_BYTES = 256 * 1024;

const SshSettingsSchema = z.strictObject({
  connectTimeoutMs: z.number().int().min(1000).max(30000).optional(),
});

const MetricsSettingsSchema = z.strictObject({
  intervalSeconds: z.number().int().min(2).max(60).optional(),
});

const HealthSettingsSchema = z.strictObject({
  diskWarnPercent: z.number().min(50).max(95).optional(),
});

export const ConfigSchema = z.strictObject({
  schemaVersion: z.literal(CONFIG_SCHEMA_VERSION),
  output: z.enum(['text', 'json']).default('text'),
  ssh: SshSettingsSchema.optional(),
  metrics: MetricsSettingsSchema.optional(),
  health: HealthSettingsSchema.optional(),
});

export type Config = z.infer<typeof ConfigSchema>;

/**
 * S01 inventory envelope. Entry-level server records arrive with S02;
 * S01 only guarantees the envelope shape and an array container.
 */
export const ServersSchema = z.strictObject({
  schemaVersion: z.literal(SERVERS_SCHEMA_VERSION),
  servers: z.array(z.unknown()).max(10000).default([]),
});

export type ServersFile = z.infer<typeof ServersSchema>;

export const DEFAULT_CONFIG_TEXT: string = stringifyYaml(ConfigSchema.parse({ schemaVersion: 1 }));

export const DEFAULT_SERVERS_TEXT: string = stringifyYaml(ServersSchema.parse({ schemaVersion: 1 }));
