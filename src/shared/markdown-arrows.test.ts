import { test } from 'node:test';
import assert from 'node:assert/strict';
import { arrowSublines } from './markdown-arrows.ts';

test('the arrow line of a list item becomes a quote inside the item', () => {
  assert.equal(arrowSublines('- **Lead.**\n  → why\n- next\n  → because'), '- **Lead.**\n  > why\n- next\n  > because');
});

test('an arrow outside a list, or not at the start of an indented line, is left alone', () => {
  assert.equal(arrowSublines('a → b\n→ top level\n  → indented, no list'), 'a → b\n→ top level\n  → indented, no list');
  assert.equal(arrowSublines('- a → b'), '- a → b');
});

test('a paragraph after the list ends it', () => {
  assert.equal(arrowSublines('- a\n\npara\n  → not a sub-line'), '- a\n\npara\n  → not a sub-line');
});

test('nothing inside a fenced block is touched, even under a list item', () => {
  const t = '- a\n  ```\n  → code\n  ```\n  → sub';
  assert.equal(arrowSublines(t), '- a\n  ```\n  → code\n  ```\n  > sub');
});
