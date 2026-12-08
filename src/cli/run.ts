import { Command } from 'commander';
import { FsState } from '../adapters/fs-state.js';
import { doctorLocal } from '../core/doctor.js';
import { DbpilotError, EXIT } from '../core/errors.js';
import { resolveHome } from '../core/home.js';
import { initState } from '../core/state.js';
import { renderFailure, renderSuccess, type OutputFormat } from './output.js';
import { CLI_VERSION } from './version.js';

export interface RunOptions {
  argv: string[];
  env: NodeJS.ProcessEnv;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

type Phase = 'init' | 'doctor';

/**
 * Composition root: parses CLI input, wires `cli -> core -> adapters`,
 * renders output and maps outcomes to exit codes. Stdout carries results;
 * stderr carries only Commander-level usage text and fatal write failures.
 */
export async function run(options: RunOptions): Promise<number> {
  const program = new Command();
  program
    .name('dbpilot')
    .version(CLI_VERSION)
    .description('Operator CLI for self-hosted MongoDB Community on Ubuntu.')
    .exitOverride()
    .configureOutput({
      writeOut: (text) => options.stdout.write(text),
      writeErr: (text) => options.stderr.write(text),
    });

  const dispatch: { command: Phase | undefined; output: OutputFormat } = { command: undefined, output: 'text' };

  program
    .command('init')
    .description('Create safe local state (~/.dbpilot or $DBPILOT_HOME). Reruns are safe.')
    .option('--output <format>', 'output format: text|json', 'text')
    .action((cmdOptions: { output?: string }) => {
      dispatch.command = 'init';
      dispatch.output = parseOutput(cmdOptions.output, 'init');
    });

  program
    .command('doctor')
    .description('Check local state health. Read-only; changes nothing.')
    .option('--output <format>', 'output format: text|json', 'text')
    .action((cmdOptions: { output?: string }) => {
      dispatch.command = 'doctor';
      dispatch.output = parseOutput(cmdOptions.output, 'doctor');
    });

  try {
    await program.parseAsync(options.argv, { from: 'user' });
  } catch (error: unknown) {
    // Commander already routed usage/help text through configureOutput.
    return commanderExitCode(error);
  }

  // `--help` / `--version` perform no state I/O and exit before dispatch.
  if (dispatch.command === undefined) return EXIT.SUCCESS;

  const command: Phase = dispatch.command;
  const outputFormat = dispatch.output;
  try {
    if (command === 'init') {
      const data = initState(FsState.open(resolveHome(options.env, 'init'), 'init'));
      renderSuccess(command, data, outputFormat, options.stdout);
      return EXIT.SUCCESS;
    }
    const data = doctorLocal(FsState.open(resolveHome(options.env, 'doctor'), 'doctor'));
    const observations = { home: data.home, healthy: data.healthy, checks: data.checks };
    if (data.healthy) {
      renderSuccess(command, observations, outputFormat, options.stdout);
      return EXIT.SUCCESS;
    }
    renderFailure(
      command,
      {
        code: data.error?.code ?? 'DOCTOR_CRITICAL',
        message: data.error?.message ?? 'Local state is unhealthy.',
        phase: command,
        hint: data.error?.hint,
        retryable: false,
      },
      outputFormat,
      options.stdout,
      observations,
    );
    return EXIT.CRITICAL;
  } catch (error: unknown) {
    if (error instanceof DbpilotError) {
      renderFailure(
        command,
        { code: error.code, message: error.message, phase: error.phase, hint: error.hint, retryable: false },
        outputFormat,
        options.stdout,
      );
      return error.exitCode;
    }
    const message = error instanceof Error ? error.message : 'Unexpected failure.';
    renderFailure(
      command,
      { code: 'UNEXPECTED_ERROR', message, phase: command, retryable: false },
      outputFormat,
      options.stdout,
    );
    return EXIT.FAILURE;
  }
}

function parseOutput(raw: string | undefined, phase: Phase): OutputFormat {
  if (raw === undefined || raw === 'text' || raw === 'json') return raw ?? 'text';
  throw new DbpilotError({
    code: 'USAGE_ERROR',
    message: `Invalid --output format: ${JSON.stringify(raw)}. Expected text|json.`,
    exitCode: EXIT.USAGE,
    phase,
  });
}

function commanderExitCode(error: unknown): number {
  if (typeof error === 'object' && error !== null && 'exitCode' in error && typeof error.exitCode === 'number') {
    return error.exitCode;
  }
  return EXIT.FAILURE;
}
