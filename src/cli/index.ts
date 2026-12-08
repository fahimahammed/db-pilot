#!/usr/bin/env node
import { run } from './run.js';

const code = await run({ argv: process.argv.slice(2), env: process.env, stdout: process.stdout, stderr: process.stderr });
process.exit(code);
