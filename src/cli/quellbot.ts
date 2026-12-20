#!/usr/bin/env node
/**
 * The `quellbot` command for whoever runs an instance.
 *
 *   quellbot doctor          check the whole deployment, pass / warn / fail
 *   quellbot doctor --json   the same checks as JSON, for scripts
 *
 * It reads the environment the server reads, plus a `.env` file in the
 * current directory when there is one. Like the server's own entry file, this
 * is the only place the command touches `process.env`. In Docker Compose:
 *
 *   docker compose exec quellbot node src/cli/quellbot.ts doctor
 */
import { loadDotEnv } from '../config/server-env.ts';
import { exitCodeFor, renderReport, reportTarget, runDoctor } from './doctor.ts';

const USAGE = `Usage: quellbot <command>

Commands:
  doctor           Check the environment, database, GitHub App, webhooks,
                   runner and model credentials. Exits 1 if anything failed.
    --json         Print the checks as JSON instead.
    --no-color     Plain text, even in a terminal.
  help             Show this help.
`;

async function main(argv: string[]): Promise<number> {
  const [command, ...flags] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(USAGE);
    return command ? 0 : 1;
  }
  if (command !== 'doctor') {
    process.stderr.write(`quellbot: unknown command "${command}"\n\n${USAGE}`);
    return 1;
  }
  loadDotEnv('.env', process.env);
  const checks = await runDoctor({ env: process.env });
  if (flags.includes('--json')) {
    process.stdout.write(`${JSON.stringify({ checks, failed: exitCodeFor(checks) === 1 }, null, 2)}\n`);
  } else {
    // NO_COLOR is the terminal convention (no-color.org): any value, even an
    // empty one, turns colour off. It is not a server setting.
    const color = Boolean(process.stdout.isTTY) && !flags.includes('--no-color') && !('NO_COLOR' in process.env);
    process.stdout.write(renderReport(checks, { color, ...reportTarget(process.env) }));
  }
  return exitCodeFor(checks);
}

process.exitCode = await main(process.argv.slice(2));
