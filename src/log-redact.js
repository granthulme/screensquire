// Takes secrets out of what programs print: the output of checks, and a dev server's stderr. Always on whole lines and before
// anything is cut, as half a secret is no longer recognised.
import { REDACTED, SECRET_KEY, SECRET_VALUE, redactText } from '../widget/redact.js';
import { SECRET_VARS } from './acp.js';

const MIN_SECRET_LENGTH = 6; // shorter ones are everywhere in ordinary text
const MIN_BARE_TOKEN_LENGTH = 16; // in `scheme://token@host`; what is shorter is a user name

const ANSI = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
export const stripAnsi = (text) => text.replace(ANSI, '');

// The longest first, so that one secret inside another leaves nothing behind.
export function collectEnvSecretValues(env) {
  const values = Object.entries(env ?? {})
    .filter(([key, value]) => typeof value === 'string' && value.length >= MIN_SECRET_LENGTH && (SECRET_KEY.test(key) || SECRET_VARS.includes(key)))
    .map(([, value]) => value);
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

// The limit on the scheme's length keeps a long run of letters from being scanned again from each position.
const URL_PASSWORD = /([a-z][a-z0-9+.-]{0,30}:\/\/)([^/\s:@?#]*):([^/\s@?#]+)@/gi;
const URL_TOKEN = /([a-z][a-z0-9+.-]{0,30}:\/\/)([^/\s:@?#]+)@/gi;
// A quote that is never closed ends with its line.
const ASSIGNMENT = /(^|[\s?&#;,('"[])([\w.-]+)=("[^"\n]*(?:"|$)|'[^'\n]*(?:'|$)|[^\s&#;,)'"\]]+)/gm;
const looksSecret = (value) => value.length >= MIN_BARE_TOKEN_LENGTH || new RegExp(SECRET_VALUE.source).test(value);

export function redactLogText(raw, { extraSecretValues = [] } = {}) {
  let text = String(raw ?? '');
  for (const value of extraSecretValues) if (value) text = text.replaceAll(value, () => REDACTED);
  text = text
    .replace(URL_PASSWORD, (_, scheme, user) => `${scheme}${user ? REDACTED : ''}:${REDACTED}@`)
    .replace(URL_TOKEN, (all, scheme, token) => (looksSecret(token) ? `${scheme}${REDACTED}@` : all))
    .replace(ASSIGNMENT, (all, before, key, value) => {
      if (!SECRET_KEY.test(key)) return all;
      const quote = /^["']/.exec(value)?.[0] ?? '';
      return `${before}${key}=${quote}${REDACTED}${quote}`;
    });
  return redactText(text);
}
