import { test } from 'node:test';
import assert from 'node:assert/strict';
import { opensWithPath, attachmentLabel, openerAmong, pdfNote, readBy, stripPdfNotes, takeBackOrder, type Waiting } from './in-flight.ts';
import { transcriptToEvents } from './agent-transcript.ts';

const w = (id: string, handed = true): Waiting => ({ id, uuid: `cli-${id}`, text: id, handed, byPerson: true, msg: null });
const ids = (l: Waiting[]): string[] => l.map((x) => x.id);

test('read = named by a frame AND handed to the CLI, in consumption order', () => {
  const list = [w('a'), w('b'), w('c', false)];
  assert.deepEqual(ids(readBy(list, ['cli-b', 'cli-a', 'cli-c', 'zzz'])), ['b', 'a']);
  assert.deepEqual(ids(readBy(list, [])), []);
});

test('the turn’s opener is the LAST member of a batch, and only when the turn had none', () => {
  const read = [w('a'), w('b')];
  assert.equal(openerAmong(read, false)?.id, 'b');
  assert.equal(openerAmong(read, true), null);
  assert.equal(openerAmong([], false), null);
});

test('take-back order: the handed messages from the last one down to the target', () => {
  const list = [w('a'), w('b'), w('c'), w('d', false)];
  assert.deepEqual(ids(takeBackOrder(list, 'b')), ['c', 'b']);
  assert.deepEqual(ids(takeBackOrder(list, 'd')), []);
  assert.deepEqual(ids(takeBackOrder(list, 'nope')), []);
});

test('a waiting message with no text names its attachments', () => {
  assert.equal(attachmentLabel(['image/png']), '(image)');
  assert.equal(attachmentLabel(['application/pdf']), '(PDF)');
  assert.equal(attachmentLabel(['image/png', 'image/jpeg', 'application/pdf']), '(2 images) (PDF)');
  assert.equal(attachmentLabel([]), '');
});

test('history shows what the human wrote, not the note Orchestra added for a PDF read mid-turn', () => {
  const note = pdfNote('/w/.orchestra/attachments/ab-1.pdf');
  assert.equal(stripPdfNotes(`look at this\n\n${note}`), 'look at this');
  assert.equal(stripPdfNotes(note), '');
  assert.equal(stripPdfNotes('[Attached PDF saved to /elsewhere/x.pdf — read it with the Read tool.]'), '[Attached PDF saved to /elsewhere/x.pdf — read it with the Read tool.]', 'only Orchestra’s own file');
  const line = JSON.stringify({ type: 'attachment', uuid: 'a', timestamp: '2026-01-01T00:00:00Z', attachment: { type: 'queued_command', source_uuid: 's', prompt: [{ type: 'text', text: `look at this\n\n${note}` }] } });
  const shown = transcriptToEvents(line, { seq: 0 }).flatMap((e) => (e.type === 'user-message' ? [e.text] : []));
  assert.deepEqual(shown, ['look at this']);
});

test('#1228 opensWithPath: a file path is text, a command (even a sub-directory skill) is not', () => {
  for (const t of ['/home/me/file.ts is broken', '  /etc/hosts', '/src/a.ts:12 fails', '/home/me/\nlook']) assert.equal(opensWithPath(t, ['ship']), true, t);
  for (const t of ['/ship', '/ship a/b', '/slack:standup x', '/tmp is full', 'see /home/me/a.ts', '', '/']) assert.equal(opensWithPath(t, ['ship']), false, t);
  assert.equal(opensWithPath('/apps/web:deploy now', ['/apps/web:deploy']), false);
});
