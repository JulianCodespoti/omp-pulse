import test from 'node:test';
import assert from 'node:assert/strict';
import { voiceReviewReason } from '../src/domain/composer-route.ts';
import { dictatedText } from '../src/domain/voice-intent.ts';

test('incomplete results and command prefixes require a review warning', () => {
  for (const result of ['partial', 'final']) {
    for (const prefix of ['', '  ', '\n\t']) for (const command of ['!', '!!', '/', '?', '']) {
      const text = `${prefix}${command}check this`;
      const reason = voiceReviewReason(text, result);
      assert.equal(reason === null, result === 'final' && command === '', JSON.stringify({ text, result }));
    }
  }
});

test('reading a partial never trims the typed prefix or duplicates spaces', () => {
  for (const prefix of ['', 'hi', 'hello ', 'hello\t', 'a\nb\n', 'mañana', '日本語']) {
    for (const words of ['', 'two words', 'many\nlines']) {
      assert.equal(dictatedText(prefix, words), prefix + (words && prefix && !/\s$/.test(prefix) ? ' ' : '') + words);
    }
  }
});
