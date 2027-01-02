// The GitHub issue about ScreenSquire itself: its text and the address that fills it in. Shared by the widget and the hub.
// Nothing here sends anything.
export const ISSUES_URL = 'https://github.com/granthulme/screensquire/issues';
export const REPOSITORY = 'granthulme/screensquire';
export const MAX_ISSUE_URL = 7000; // GitHub refuses long ones
const MAX_TITLE = 120;
const SHORTENED = '… (shortened)';

const BROWSERS = [['Edge', /\bEdg(?:A|iOS)?\/(\d{1,4})/], ['Opera', /\bOPR\/(\d{1,4})/], ['Firefox', /\b(?:Firefox|FxiOS)\/(\d{1,4})/], ['Chrome', /(?:Chrome|CriOS)\/(\d{1,4})/], ['Safari', /\bVersion\/(\d{1,4})[\d.]* (?:Mobile\/\w+ )?Safari\//]];
const SYSTEMS = [['Windows', /\bWindows NT\b/], ['Android', /\bAndroid\b/], ['iOS', /\b(?:iPhone|iPad)\b/], ['macOS', /\bMac OS X\b/], ['ChromeOS', /\bCrOS\b/], ['Linux', /\bLinux\b/]];
// 'Chrome 143 on Linux', or null. Made of our own words and a number, whatever the text holds.
export function describeBrowser(userAgent) {
  const ua = typeof userAgent === 'string' ? userAgent.slice(0, 500) : '';
  for (const [name, pattern] of BROWSERS) {
    const version = pattern.exec(ua)?.[1];
    if (!version) continue;
    const system = SYSTEMS.find(([, p]) => p.test(ua))?.[0];
    return `${name} ${version}${system ? ` on ${system}` : ''}`;
  }
  return null;
}

// What may stand in the environment section. Anything else is left out.
const FACTS = [
  ['screensquire', 'ScreenSquire', /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[0-9A-Za-z.]{1,20})?$/],
  ['node', 'Node', /^v\d{1,4}\.\d{1,4}\.\d{1,4}$/],
  ['browser', 'Browser', /^[A-Z][a-z]{1,10} \d{1,4}(?: on [A-Za-z]{2,10})?$/],
  ['system', 'System', /^[a-z][a-z0-9]{1,11}$/],
];

const GAP = '\u200b';
// Keeps GitHub from notifying people, linking other issues and hiding text because of what a report says.
const breakMarkup = (text) => text
  .replace(/(?<!\w)@(?=[A-Za-z0-9])/g, `@${GAP}`)
  .replace(/#(?=\d)/g, `#${GAP}`)
  .replace(/\bGH-(?=\d)/gi, (m) => m + GAP)
  .replace(/<(?=[A-Za-z/!?])/g, `<${GAP}`)
  .replace(/`{3,}|~{3,}/g, (run) => GAP + run);

function fenced(text) {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

const SECTIONS = [
  ['whatHappened', 'What happened', 'What did ScreenSquire do?'],
  ['expected', 'What did you expect?', 'What should it have done?'],
  ['steps', 'Steps to reproduce', 'How can it be seen again?'],
  ['details', 'Details', null],
];
function renderBody(sections, environment, isAgentDraft) {
  const parts = [];
  for (const [key, heading, hint] of SECTIONS) {
    const text = sections[key];
    if (text) parts.push(`### ${heading}\n\n${key === 'details' ? fenced(text) : breakMarkup(text)}`);
    else if (hint && !isAgentDraft) parts.push(`### ${heading}\n\n<!-- ${hint} -->`);
  }
  const facts = FACTS.filter(([key, , valid]) => typeof environment?.[key] === 'string' && valid.test(environment[key])).map(([key, name]) => `- ${name}: ${environment[key]}`);
  if (facts.length) parts.push(`### Environment\n\n${facts.join('\n')}`);
  if (isAgentDraft) parts.push("Written by an AI agent with ScreenSquire's `report_problem` tool.");
  return parts.join('\n\n');
}

const isHighSurrogate = (code) => code >= 0xd800 && code <= 0xdbff;
const cut = (text, n) => text.slice(0, n > 0 && n < text.length && isHighSurrogate(text.charCodeAt(n - 1)) ? n - 1 : n);

// Of the raw sections, as a finished text cannot be cut without breaking it. `body` is complete; `urlBody` is exactly what
// `url` holds, which has less room.
export function buildIssue({ title = '', environment = {}, isAgentDraft = false, ...raw } = {}) {
  const sections = Object.fromEntries(SECTIONS.map(([key]) => [key, String(raw[key] ?? '').toWellFormed().trim()]));
  const name = cut(String(title).toWellFormed().trim(), MAX_TITLE);
  const render = (texts) => renderBody(texts, environment, isAgentDraft);
  const address = (body) => `${ISSUES_URL}/new?${new URLSearchParams({ ...(name && { title: name }), body })}`;
  const fits = (texts) => address(render(texts)).length <= MAX_ISSUE_URL;

  const body = render(sections);
  const short = { ...sections };
  // The least important first, so what happened is the last to lose text.
  for (const key of ['details', 'steps', 'expected', 'whatHappened']) {
    if (fits(short)) break;
    const text = short[key];
    if (!text) continue;
    const trial = (n) => ({ ...short, [key]: cut(text, n) + SHORTENED });
    let [low, high] = [0, text.length - 1];
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (fits(trial(mid))) low = mid;
      else high = mid - 1;
    }
    Object.assign(short, trial(low));
  }
  const urlBody = render(short);
  return { title: name, body, url: address(urlBody), urlBody, isShortened: urlBody !== body };
}
