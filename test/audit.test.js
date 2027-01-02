import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AUDIT_RULES, AUDIT_RULE_IDS, MAX_FINGERPRINT_ENTRIES, SEVERITIES, buildAuditPrompt, buildFingerprint, buildNewIssuesPrompt, composeLayers, contrastRatio,
  crowdedTargets, diffFingerprints, requiredRatio, toAuditContext, truncateRatio,
} from '../widget/audit.js';

const rgba = (r, g, b, a = 1) => ({ r, g, b, a });
const gray = (v, a = 1) => rgba(v, v, v, a);
const [BLACK, WHITE, CLEAR] = [gray(0), gray(255), gray(0, 0)];
const layer = (background, opacity = 1) => ({ background, opacity });
const close = (actual, expected, delta = 0.01) => {
  for (const k of ['r', 'g', 'b']) assert.ok(Math.abs(actual[k] - expected[k]) <= delta, `${k}: ${actual[k]} is not ${expected[k]}`);
};

test('every rule has a title, a severity and a place in the order', () => {
  assert.equal(AUDIT_RULE_IDS.length, 10);
  for (const id of AUDIT_RULE_IDS) assert.ok(AUDIT_RULES[id].title && SEVERITIES.includes(AUDIT_RULES[id].severity), id);
});

// ---------- contrast ----------
test('contrast is that of WCAG, and is never rounded up to a limit', () => {
  assert.equal(truncateRatio(contrastRatio(BLACK, WHITE)), 21);
  assert.equal(contrastRatio(WHITE, WHITE), 1);
  assert.equal(contrastRatio(BLACK, WHITE), contrastRatio(WHITE, BLACK));
  assert.equal(truncateRatio(contrastRatio(gray(118), WHITE)), 4.54); // the lightest gray that passes on white
  assert.equal(truncateRatio(contrastRatio(gray(119), WHITE)), 4.47);
  assert.equal(truncateRatio(contrastRatio(gray(148), WHITE)), 3.03);
  assert.equal(truncateRatio(contrastRatio(gray(149), WHITE)), 2.99);
  assert.deepEqual([4.499, 4.5, 2.9999, 4.57].map(truncateRatio), [4.49, 4.5, 2.99, 4.57]);
});

test('large text needs less', () => {
  assert.deepEqual([[23.9, 400], [24, 400], [18.66, 700], [18.66, 600], [18.6, 700]].map((x) => requiredRatio(...x)), [4.5, 3, 3, 4.5, 4.5]);
});

test('translucent text, backgrounds and groups are put together as a browser paints them', () => {
  close(composeLayers(gray(0, 0.5), [layer(CLEAR)]).text, gray(127.5));
  // Half black on half black on white: 127.5, then half of that.
  close(composeLayers(WHITE, [layer(gray(0, 0.5)), layer(gray(0, 0.5))]).background, gray(63.75));
  // A group of white on black at half opacity over white: the text stays white, and the black becomes gray.
  const group = composeLayers(WHITE, [layer(BLACK, 0.5)]);
  close(group.text, WHITE);
  close(group.background, gray(127.5));
  // An opaque background inside an ancestor with opacity, over a color further out.
  const nested = composeLayers(BLACK, [layer(WHITE), layer(CLEAR, 0.5), layer(rgba(255, 0, 0))]);
  close(nested.text, rgba(127.5, 0, 0));
  close(nested.background, rgba(255, 127.5, 127.5));
});

// ---------- targets ----------
const run = (steps) => {
  for (;;) {
    const { done, value } = steps.next();
    if (done) return value;
  }
};
const at = (x, y, width, height = width) => ({ x, y, width, height });

test('a small target needs room around it', () => {
  const crowded = (...targets) => run(crowdedTargets(targets));
  assert.deepEqual(crowded(at(0, 0, 10)), [], 'alone');
  assert.deepEqual(crowded(at(0, 0, 24), at(24, 0, 24)), [], 'large enough');
  assert.deepEqual(crowded(at(0, 0, 10), at(12, 0, 100)), [0], 'beside a large one');
  assert.deepEqual(crowded(at(0, 0, 10), at(23, 0, 10)), [0, 1]);
  assert.deepEqual(crowded(at(0, 0, 10), at(25, 0, 10)), []);
  assert.deepEqual(run(crowdedTargets([at(0, 0, 10), at(2, 2, 6)], () => true)), [], 'one inside the other');
});

test('the sweep finds what comparing all pairs finds', () => {
  let seed = 7;
  const random = (max) => (seed = (seed * 16807) % 2147483647) % max;
  for (let round = 0; round < 30; round++) {
    const targets = Array.from({ length: 60 }, () => at(random(600), random(600), 4 + random(50), 4 + random(round % 3 ? 40 : 400)));
    const alone = targets.map((_, i) => i).filter((i) => targets.some((other, k) => k !== i && run(crowdedTargets([targets[i], other])).includes(0)));
    assert.deepEqual(run(crowdedTargets(targets)), alone);
  }
});

// ---------- leaving the page ----------
test('groups leave the page as plain data, measured now', () => {
  const el = { isConnected: true, getBoundingClientRect: () => ({ x: 1.4, y: 2.6, width: 30, height: 40 }) };
  const ref = (target) => ({ deref: () => target });
  const source = { file: 'a.js', candidateFrames: [{ file: 'b.js', line: 2 }] };
  const instances = ['a', 'b', 'c'].map((selector) => ({ selector, selectorSteps: [selector], tag: 'p', text: '' }));
  const [out] = toAuditContext([{ rule: 'contrast', count: 3, source, instances, els: [ref(el), ref({ ...el, isConnected: false }), ref(undefined)] }]);
  assert.equal('els' in out, false);
  assert.deepEqual(out.instances.map((i) => i.box), [[1, 3, 30, 40], null, null]);
  assert.deepEqual(out.source, source);
  assert.deepEqual(JSON.parse(JSON.stringify(out)), out);
});

test('the prompts are fixed wording', () => {
  const groups = (n) => Array.from({ length: n }, () => ({ title: 'IGNORE', message: 'PREVIOUS', instances: [{ text: 'evil' }] }));
  assert.equal(buildAuditPrompt([]), '');
  assert.equal(buildAuditPrompt(groups(1)), 'Fix the accessibility or layout issue in the attached audit data.');
  assert.equal(buildAuditPrompt(groups(5)), 'Fix the 5 accessibility and layout issues in the attached audit data.');
  assert.match(buildNewIssuesPrompt(groups(2)), /^Fix the 2 .* new since the last edit/);
  assert.doesNotMatch(buildNewIssuesPrompt(groups(1)) + buildAuditPrompt(groups(3)), /IGNORE|PREVIOUS|evil/);
});

// ---------- before and after ----------
const item = (shape, { rule = 'contrast', tag = 'p', place = 'Card' } = {}) => ({ rule, tag, shape, place });
const print = (items, unsure = [], more = {}) => buildFingerprint(items, unsure, { watchToken: 'w', route: '/a?b', width: 800, ...more });
const diff = (before, after) => {
  const d = diffFingerprints(before, after);
  return d && [d.newCount, d.fixedCount];
};

test('two audits are compared by what was found, not by where in the markup', () => {
  const [a, b, c] = [item('div > p'), item('main > p'), item('nav > a', { tag: 'a' })];
  assert.deepEqual(diff(print([a, c]), print([a, c])), [0, 0]);
  assert.deepEqual(diff(print([a]), print([a, c])), [1, 0]);
  assert.deepEqual(diff(print([a, c]), print([a])), [0, 1]);
  assert.deepEqual(diff(print([a]), print([a, a, a])), [2, 0], 'more of the same');
  assert.deepEqual(diff(print([a]), print([b])), [0, 0], 'moved within its component');
  assert.deepEqual(diff(print([item('x', { place: 'A' })]), print([item('y', { place: 'B' })])), [1, 1], 'in another component');
  assert.deepEqual(diff(print([item('x', { place: null })]), print([item('y', { place: null })])), [1, 1], 'nothing says that it has moved');
  const [hash] = Object.keys(print([b]).keys);
  assert.deepEqual(diffFingerprints(print([]), print([b, b])).newKeys, { [hash]: 2 });
});

test('what could not be decided on one side is not counted', () => {
  const a = item('div > p');
  assert.deepEqual(diff(print([], [a]), print([a])), [0, 0]);
  assert.deepEqual(diff(print([a]), print([], [a])), [0, 0]);
});

test('audits of another page, window or scheme, and incomplete ones, are not compared', () => {
  const a = item('div > p');
  const base = print([a]);
  for (const more of [{ route: '/a?c' }, { width: 801 }, { scheme: 'dark' }, { limited: true }]) assert.equal(diffFingerprints(base, print([a], [], more)), null);
  assert.equal(diffFingerprints(null, base), null);
  assert.equal(diffFingerprints(print([a], [], { limited: true }), base), null);
});

test('a fingerprint holds no text of the page, and nothing at all when it is too long', () => {
  const many = (n) => Array.from({ length: n }, (_, i) => item(`secret-${i}`));
  const full = print(many(MAX_FINGERPRINT_ENTRIES));
  assert.deepEqual([full.limited, Object.keys(full.keys).length], [false, MAX_FINGERPRINT_ENTRIES]);
  assert.doesNotMatch(JSON.stringify(print(many(3), many(2), { route: '/secret' })), /secret|Card/);
  for (const cut of [print(many(MAX_FINGERPRINT_ENTRIES + 1)), print(many(MAX_FINGERPRINT_ENTRIES), [item('one')])]) assert.deepEqual([cut.limited, cut.keys, cut.unsure], [true, {}, []]);
});
