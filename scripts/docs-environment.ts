/**
 * Generates docs/configure/environment.md, the environment variable
 * reference, from the settings definition in src/config/settings.ts, so the
 * page can never drift from what the server reads and checks.
 * test/docs-environment.test.ts fails when the page is stale.
 *
 *   pnpm docs:environment          rewrite the page
 *   pnpm docs:environment --check  exit 1 if the page is stale
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SETTING_GROUPS, SETTINGS, type Setting } from '../src/config/settings.ts';

export const ENV_PAGE_PATH = fileURLToPath(new URL('../docs/configure/environment.md', import.meta.url));

const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\n/g, ' ');

function row(s: Setting): string {
  const name = `\`${s.name}\`${s.secret ? ' <Badge type="warning" text="secret" />' : ''}`;
  return `| ${name} | ${s.required ? 'yes' : ''} | ${cell(s.default ?? '')} | ${cell(s.about)} |`;
}

export function renderEnvironmentReference(): string {
  const out: string[] = [
    '# Environment reference',
    '',
    '<!-- Generated from src/config/settings.ts by `pnpm docs:environment`. Edit that file, not this page. -->',
    '',
    "quellbot's server is configured with environment variables: the GitHub App, the database, the encryption key, the runner and optional extras such as alert email. Set them the way your host keeps secrets (`fly secrets set`, a Compose `environment:` block, a systemd unit). A `.env` file in the working directory is read too, and a variable that is already set wins over it.",
    '',
    '## How the server checks them',
    '',
    'The server reads every variable once, at boot, and checks it before doing anything else:',
    '',
    '- A variable marked **required** must be set. A missing one stops the server.',
    '- A set value that does not parse, such as `PORT=eighty` or `LOG_LEVEL=loud`, stops the server too. An empty value counts as unset.',
    '- Every problem is logged at once, so one restart is enough to fix them all. Secret values are never written to the log.',
    '- No secret falls back to a built-in value. The one exception is `NODE_ENV=development`, for a local checkout: required settings may then be missing, and development values stand in for the webhook secret and the encryption key.',
    '',
    'Variables marked <Badge type="warning" text="secret" /> hold credentials. Keep them in a secret store, never in a committed file.',
  ];
  for (const g of SETTING_GROUPS) {
    const settings = SETTINGS.filter((s) => s.group === g.id);
    if (!settings.length) continue;
    out.push('', `## ${g.title}`, '', g.intro, '', '| Variable | Required | Default | What it does |', '| --- | --- | --- | --- |');
    for (const s of settings) out.push(row(s));
  }
  return `${out.join('\n')}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const page = renderEnvironmentReference();
  if (process.argv.includes('--check')) {
    if (readFileSync(ENV_PAGE_PATH, 'utf8') !== page) {
      process.stderr.write('docs/configure/environment.md is stale. Run `pnpm docs:environment` and commit the result.\n');
      process.exit(1);
    }
  } else {
    writeFileSync(ENV_PAGE_PATH, page);
    process.stdout.write(`wrote ${ENV_PAGE_PATH}\n`);
  }
}
