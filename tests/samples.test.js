import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SALAMANDER_NOTES } from '../src/audio/synth.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'public', 'samples', 'salamander');

const SIZES = {
  A0: 397686,
  C1: 378472,
  Ds1: 393097,
  Fs1: 367881,
  A1: 381920,
  C2: 369529,
  Ds2: 364446,
  Fs2: 337880,
  A2: 263698,
  C3: 263870,
  Ds3: 261623,
  Fs3: 264396,
  A3: 258086,
  C4: 265879,
  Ds4: 259127,
  Fs4: 238720,
  A4: 221173,
  C5: 256407,
  Ds5: 210822,
  Fs5: 194579,
  A5: 176156,
  C6: 107642,
  Ds6: 115290,
  Fs6: 101096,
  A6: 114757,
  C7: 70568,
  Ds7: 83051,
  Fs7: 86131,
  A7: 69360,
  C8: 68554
};

test('salamander samples are the Alexander Holm CC BY set', () => {
  const credits = fs.readFileSync(path.join(dir, 'CREDITS.txt'), 'utf8');
  assert.match(credits, /Alexander Holm/);
  assert.match(credits, /Salamander Grand Piano/);
  assert.match(credits, /CC BY 3\.0/);
  assert.match(credits, /creativecommons\.org\/licenses\/by\/3\.0/);

  assert.equal(SALAMANDER_NOTES.length, 30);
  assert.deepEqual(SALAMANDER_NOTES.map(([name]) => name), Object.keys(SIZES));
  for (let i = 1; i < SALAMANDER_NOTES.length; i++) {
    assert.equal(SALAMANDER_NOTES[i][1] - SALAMANDER_NOTES[i - 1][1], 3);
  }
  assert.equal(SALAMANDER_NOTES[0][1], 21);
  assert.equal(SALAMANDER_NOTES.at(-1)[1], 108);

  for (const [name, size] of Object.entries(SIZES)) {
    const bytes = fs.readFileSync(path.join(dir, `${name}.ogg`));
    assert.equal(bytes.length, size, name);
    assert.equal(bytes.subarray(0, 4).toString('ascii'), 'OggS', name);
  }
});
