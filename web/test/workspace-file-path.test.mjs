import test from 'node:test';
import assert from 'node:assert/strict';
import { changedFilePath } from '../src/domain/workspace-file-path.ts';
import { editorText, fileText } from '../src/domain/file-line-endings.ts';

const file = { path: 'src/index.html', status: 'modified', binary: false };
test('Git paths are repo-relative, file reads are session-relative, including on Windows', () => {
  assert.equal(changedFilePath('/repo', '/repo', file), file.path);
  assert.equal(changedFilePath('/repo/', '/repo/src/', file), 'index.html');
  assert.equal(changedFilePath('C:/repo', 'C:\\repo\\src', file), 'index.html');
  assert.equal(changedFilePath('/repo', '/repo/src', { ...file, status: 'renamed', oldPath: 'old' }), 'index.html');
  for (const cwd of ['/repo/s', '/repo/src2', '/repo2', '/other', '/repo/../repo', '']) {
    assert.equal(changedFilePath('/repo', cwd, file), null);
  }
  for (const path of ['/src', '../a', 'src//x', 'src/./x', 'src/../x', 'src\\..\\x', 'artifact:page', 'D:/x', 'src/']) {
    assert.equal(changedFilePath('/repo', '/repo', { ...file, path }), null);
  }
  for (const change of [{ status: 'deleted' }, { binary: true }]) {
    assert.equal(changedFilePath('/repo', '/repo', { ...file, ...change }), null);
  }
});

test('every single-character edit leaves unrelated newline bytes intact', () => {
  const endings = ['\n', '\r\n', '\r'];
  for (const a of endings) for (const b of endings) for (const c of endings) {
    const source = `A${a}B${b}C${c}D`;
    for (const character of 'ABCD') {
      const edited = editorText(source).replace(character, 'longer');
      assert.equal(fileText(source, edited), source.replace(character, 'longer'));
    }
  }
});

test('deleting characters between different line endings never joins two editor lines', () => {
  for (const a of ['\r', '\n', '\r\n']) for (const b of ['\r', '\n', '\r\n']) {
    const source = `A${a}B${b}C`;
    for (const edit of ['', ' ', '\n', '\n\n']) {
      const edited = editorText(source).replace('B', edit);
      assert.equal(editorText(fileText(source, edited)), edited);
    }
  }
});
