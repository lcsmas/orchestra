import test from 'node:test';
import assert from 'node:assert/strict';
import { formatSlackQuestion, parseSlackAnswer } from './slack-question.ts';
import type { AskQuestion } from './ask-user-question.ts';

const one: AskQuestion[] = [{ question: 'Which branch?', header: 'Branch', options: [{ label: 'main', description: 'the trunk' }, { label: 'dev' }, { label: 'fix/x' }] }];
const multi: AskQuestion[] = [{ question: 'Which checks?', multiSelect: true, options: [{ label: 'lint' }, { label: 'unit' }, { label: 'e2e' }] }];
const two: AskQuestion[] = [one[0], multi[0]];

test('formatSlackQuestion lists every option once, numbered, with its description', () => {
  const t = formatSlackQuestion(one);
  assert.match(t, /Which branch\?/);
  assert.match(t, /1\. \*main\* — the trunk/);
  assert.match(t, /2\. \*dev\*/);
  assert.match(t, /3\. \*fix\/x\*/);
  assert.equal((t.match(/Which branch\?/g) ?? []).length, 1);
});

test('formatSlackQuestion numbers several questions and says how to answer each', () => {
  const t = formatSlackQuestion(two);
  assert.match(t, /\*Q1\.\*/);
  assert.match(t, /\*Q2\.\*/);
  assert.match(t, /plusieurs choix/);
  assert.match(t, /`Q1: 2`/);
});

test('a number picks the option; a label (any case) picks it too', () => {
  assert.deepEqual(parseSlackAnswer(one, '2'), { kind: 'answer', answers: { 'Which branch?': ['dev'] }, fromOptions: true });
  assert.deepEqual(parseSlackAnswer(one, 'FIX/X'), { kind: 'answer', answers: { 'Which branch?': ['fix/x'] }, fromOptions: true });
});

test('answering by mentioning the bot strips the mention', () => {
  assert.deepEqual(parseSlackAnswer(one, '<@U0BOT> 1'), { kind: 'answer', answers: { 'Which branch?': ['main'] }, fromOptions: true });
});

test('free text is an « other » answer, flagged not-from-options', () => {
  assert.deepEqual(parseSlackAnswer(one, 'take release/2'), { kind: 'answer', answers: { 'Which branch?': ['take release/2'] }, fromOptions: false });
});

test('a number outside the options is a typo, not an answer', () => {
  const r = parseSlackAnswer(one, '9');
  assert.equal(r.kind, 'unclear');
});

test('single-select refuses two picks; multi-select takes several, deduplicated', () => {
  assert.equal(parseSlackAnswer(one, '1, 2').kind, 'unclear');
  assert.deepEqual(parseSlackAnswer(multi, '1, 3, 1'), { kind: 'answer', answers: { 'Which checks?': ['lint', 'e2e'] }, fromOptions: true });
});

test('several questions: one Q<n> line each, all required', () => {
  const ok = parseSlackAnswer(two, 'Q1: 3\nQ2: lint, unit');
  assert.deepEqual(ok, { kind: 'answer', answers: { 'Which branch?': ['fix/x'], 'Which checks?': ['lint', 'unit'] }, fromOptions: true });
  assert.equal(parseSlackAnswer(two, 'Q1: 3').kind, 'unclear');
  assert.equal(parseSlackAnswer(two, '3').kind, 'unclear');
  assert.deepEqual(parseSlackAnswer(two, 'Q1: 3\nQ2: nope'), { kind: 'answer', answers: { 'Which branch?': ['fix/x'], 'Which checks?': ['nope'] }, fromOptions: false });
});

test('empty or whitespace is no answer; a long free text is clipped', () => {
  assert.equal(parseSlackAnswer(one, '   ').kind, 'empty');
  assert.equal(parseSlackAnswer(one, '<@U0BOT>').kind, 'empty');
  const r = parseSlackAnswer(one, 'x'.repeat(5000));
  assert.equal(r.kind === 'answer' && r.answers['Which branch?'][0].length, 2000);
});

test('several questions: a free-text answer may span lines; a question answered twice is unclear', () => {
  const r = parseSlackAnswer(two, 'Q1: use the release\nbranch of May\nQ2: 1');
  assert.deepEqual(r, { kind: 'answer', answers: { 'Which branch?': ['use the release\nbranch of May'], 'Which checks?': ['lint'] }, fromOptions: false });
  assert.equal(parseSlackAnswer(two, 'Q1: 1\nQ1: 2\nQ2: 1').kind, 'unclear');
});
