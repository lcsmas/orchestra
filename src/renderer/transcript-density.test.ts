import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COL_FULL, DEFAULT_TRANSCRIPT, colLabel, normalizeTranscript, parseTranscript, transcriptVars } from './transcript-density.ts';

test('nothing stored or garbage gives the default', () => {
  assert.deepEqual(parseTranscript(null), DEFAULT_TRANSCRIPT);
  assert.deepEqual(parseTranscript('{not json'), DEFAULT_TRANSCRIPT);
});

test('values are clamped to the slider ranges and snapped to their steps', () => {
  assert.deepEqual(normalizeTranscript({ font: 3, col: 99999 }), { font: 12, col: COL_FULL });
  assert.deepEqual(normalizeTranscript({ font: 14.6, col: 880 }), { font: 15, col: 900 });
  assert.deepEqual(normalizeTranscript({ font: 'x' }), DEFAULT_TRANSCRIPT);
});

test('the widest column is no column at all', () => {
  assert.deepEqual(transcriptVars({ font: 15, col: COL_FULL }), { '--av-prose': '15px', '--av-col': 'none' });
  assert.deepEqual(transcriptVars({ font: 13, col: 900 }), { '--av-prose': '13px', '--av-col': '900px' });
  assert.equal(colLabel(COL_FULL), 'Full');
  assert.equal(colLabel(900), '900px');
});
