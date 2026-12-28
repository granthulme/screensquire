// Lets a test push to a hosted address such as git@gitlab.com:team/app.git: git runs this file instead of ssh,
// and it serves a local bare repository whatever the host and path were.
import { execFileSync, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
// git runs the command in a POSIX shell, also on Windows.
const quote = (s) => `'${s.replaceAll('\\', '/').replaceAll("'", "'\\''")}'`;

export function configureFakeSsh(cwd, barePath) {
  const set = (key, value) => execFileSync('git', ['config', key, value], { cwd });
  set('ssh.variant', 'simple');
  set('core.sshCommand', [process.execPath, self, barePath].map(quote).join(' '));
}

function serve([bare, ...args]) {
  const withValue = new Set(['-p', '-o', '-i', '-l', '-F']);
  while (args[0]?.startsWith('-')) args.splice(0, withValue.has(args[0]) ? 2 : 1);
  const service = /^git[- ](receive-pack|upload-pack)\b/.exec(args.slice(1).join(' '))?.[1]; // args[0] is the host
  if (!service) {
    console.error(`Unexpected ssh command: ${args.join(' ')}`);
    process.exit(2);
  }
  spawn('git', [service, bare], { stdio: 'inherit' }).on('close', (code) => process.exit(code ?? 1));
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(self)) serve(process.argv.slice(2));
