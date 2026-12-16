import { createInterface } from 'node:readline';
import { openSsh, scanHostKey } from '@dbpilot/ssh';
import { KeyRing, openDatabase, pathsFrom, ServerStore } from '@dbpilot/store';
import { Command } from 'commander';
import {
  type AddInput,
  type CliDeps,
  keyRecover,
  serverAdd,
  serverCheck,
  serverList,
  userReset,
} from './commands.ts';
import { controllerRestore } from './controller-restore.ts';

/** Resolves to '' when the input ends without an answer. */
function ask(question: string): Promise<string> {
  return new Promise((resolve) => {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    prompt.once('close', () => resolve(''));
    prompt.question(question, (answer) => {
      resolve(answer);
      prompt.close();
    });
  });
}

async function withDeps(command: (deps: CliDeps) => number | Promise<number>): Promise<void> {
  const { dataDir, masterKeyFile } = pathsFrom(process.env);
  const db = openDatabase(dataDir);
  try {
    const print = (line: string) => console.log(line);
    const servers = new ServerStore(db);
    process.exitCode = await command({
      db,
      masterKeyFile,
      servers,
      keys: () => KeyRing.open(db, masterKeyFile),
      scanHostKey,
      openSsh,
      ask,
      print,
    });
  } finally {
    db.close();
  }
}

const program = new Command('dbpilot').description('Developer commands for dbpilot');
const server = program.command('server').description('Manage database servers');

server
  .command('add')
  .description('Confirm a server by its host key and save it')
  .requiredOption('--name <name>', 'short name, such as db1')
  .requiredOption('--host <host>', 'IP address or host name')
  .option('--port <port>', 'SSH port', '22')
  .requiredOption('--user <user>', 'login user')
  .requiredOption('--key <path>', 'private key file')
  .action((options: AddInput) => withDeps((deps) => serverAdd(deps, options)));

server
  .command('list')
  .description('Show saved servers')
  .action(() => withDeps(serverList));

server
  .command('check <name>')
  .description('Check whether a server is ready for MongoDB')
  .action((name: string) => withDeps((deps) => serverCheck(deps, name)));

program
  .command('user')
  .description('Help users who cannot sign in')
  .command('reset <email>')
  .description('Remove the password, 2FA and tokens of a user, and print an invite code')
  .action((email: string) => withDeps((deps) => userReset(deps, email)));

program
  .command('key')
  .description('Encryption keys')
  .command('recover')
  .description('Make a new master key with the recovery key')
  .action(() => withDeps(keyRecover));

program
  .command('controller')
  .description('The controller itself')
  .command('restore')
  .description('Make this computer the new controller, from the off-site backup and the recovery key')
  .action(async () => {
    process.exitCode = await controllerRestore({
      ...pathsFrom(process.env), fetch, ask, print: (line) => console.log(line),
    });
  });

try {
  await program.parseAsync();
} catch (error) {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
