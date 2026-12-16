import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkEndpoint } from '@dbpilot/backup';
import { readSnapshot } from '@dbpilot/cluster';
import { safeText } from '@dbpilot/core';
import { AuditStore, KeyRing, openDatabase, type Paths, ServerStore } from '@dbpilot/store';

export interface RestoreDeps extends Paths {
  fetch: typeof fetch;
  ask(question: string): Promise<string>;
  print(line: string): void;
}

/** Makes a new controller from its off-site backup. It needs nothing from the old one (FR-05). */
export async function controllerRestore(deps: RestoreDeps): Promise<number> {
  const { dataDir, masterKeyFile, print } = deps;
  const file = join(dataDir, 'dbpilot.db');
  let created = false;
  try {
    if (existsSync(file)) throw new Error(`${dataDir} already has a database. Use an empty folder, so that nothing is lost`);
    if (existsSync(masterKeyFile)) throw new Error(`${masterKeyFile} already exists. Move it away first`);
    const ask = async (question: string, fallback?: string): Promise<string> => {
      const answer = (await deps.ask(question)).trim() || fallback;
      if (!answer) throw new Error(`Enter an answer to: ${question.trim()}`);
      return answer;
    };
    print('Enter the storage of the controller backup, and the recovery key that you keep offline.');
    const endpoint = checkEndpoint(await ask('Storage address (https://...): '));
    const region = await ask('Region (empty for "auto"): ', 'auto');
    const bucket = await ask('Bucket: ');
    const accessKeyId = await ask('Access key ID: ');
    const secretAccessKey = await ask('Secret access key: ');
    const recoveryKey = await ask('Recovery key: ');
    const { data, at } = await readSnapshot({ endpoint, region, bucket, accessKeyId, secretAccessKey }, recoveryKey, deps.fetch);

    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(file, data, { flag: 'wx', mode: 0o600, flush: true });
    created = true;
    const db = openDatabase(dataDir);
    try {
      KeyRing.recover(db, masterKeyFile, recoveryKey);
      db.transaction(() => {
        // Both belong to the old computer.
        db.exec('DELETE FROM controller_lease; DELETE FROM sessions;');
        new AuditStore(db).record({ actor: 'local command', action: 'controller.restore', target: at, result: 'ok' });
      }).immediate();
      print(`Restored the controller as it was at ${at}. Changes after that are not in it.`);
      print('1. Stop the old controller for good. Two controllers must never manage the same servers.');
      print('2. Let the IP address of this computer use SSH on each database server. Their firewall knows only the old one.');
      print('   How: docs/07-operations-runbook.md, R5.');
      const missing = new ServerStore(db).list().filter((s) => s.keyPath !== null);
      if (missing.length > 0) {
        print(`   The SSH keys of these servers were files on the old computer. Copy them to the same place: ${missing.map((s) => `${s.name} (${s.keyPath})`).join(', ')}`);
      }
      print('3. Start it: pnpm start');
      return 0;
    } finally {
      db.close();
    }
  } catch (error) {
    // Only files that this command made.
    if (created) for (const end of ['', '-wal', '-shm']) rmSync(file + end, { force: true });
    print(`Error: ${safeText(error instanceof Error ? error.message : String(error))}`);
    return 1;
  }
}
