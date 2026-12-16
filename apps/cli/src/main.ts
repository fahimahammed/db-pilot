import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { openSsh, scanHostKey } from '@dbpilot/ssh';
import { openDatabase, ServerStore } from '@dbpilot/store';
import { Command } from 'commander';
import { type AddInput, type CliDeps, serverAdd, serverCheck, serverList } from './commands.ts';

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
  const db = openDatabase(process.env['DBPILOT_DATA_DIR'] || join(homedir(), '.dbpilot'));
  try {
    const print = (line: string) => console.log(line);
    const servers = new ServerStore(db);
    process.exitCode = await command({ servers, scanHostKey, openSsh, ask, print });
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

try {
  await program.parseAsync();
} catch (error) {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
