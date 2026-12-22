import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { strToU8, zipSync } from '../node_modules/fflate/esm/index.mjs';
import { JSDOM } from '../node_modules/jsdom/lib/api.js';
import { importBundled } from './support/bundle-module.mjs';
import { root } from './support/react-dom.mjs';

globalThis.DOMParser = new JSDOM('').window.DOMParser;
const viewers = resolve(root, 'web/src/app/tools/viewers');
const { readWordDocument } = await importBundled(`${viewers}/docx.ts`);
const { readWorkbook } = await importBundled(`${viewers}/xlsx.ts`);
const { formatNumber } = await importBundled(`${viewers}/number-format.ts`);
const { columnName, MAX_ROWS, parseCsv } = await importBundled(`${viewers}/sheet-data.ts`);
const { readStl } = await importBundled(`${viewers}/stl.ts`);

const zip = (parts) => zipSync(Object.fromEntries(Object.entries(parts).map(([name, text]) => [name, strToU8(text)])));
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';
const RELS = (body) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${body}</Relationships>`;
const word = (body, more = {}) => readWordDocument(zip({ 'word/document.xml': `<w:document ${W}><w:body>${body}</w:body></w:document>`, ...more }));
const run = (text, look = '') => `<w:r><w:rPr>${look}</w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`;
const plain = (block) => block.content.map((part) => part.text ?? `[${part.part}]`).join('');

test('Word: headings by style, emphasis, and one span for a sentence split over runs', () => {
  const { blocks } = word(
    `<w:p><w:pPr><w:pStyle w:val="H2"/></w:pPr>${run('Figures')}</w:p><w:p>${run('Up ')}${run('12%', '<w:b/>')}${run(' this ')}${run('year', '<w:b w:val="0"/>')}</w:p>`,
    { 'word/styles.xml': `<w:styles ${W}><w:style w:styleId="Base"><w:name w:val="heading 2"/><w:rPr><w:b/></w:rPr></w:style><w:style w:styleId="H2"><w:name w:val="Mine"/><w:basedOn w:val="Base"/></w:style></w:styles>` },
  );
  assert.equal(blocks[0].heading, 2);
  assert.deepEqual(blocks[1].content.map((part) => [part.text, Boolean(part.bold)]), [['Up ', false], ['12%', true], [' this year', false]]);
});

test('Word: numbered lists count per level and restart, bullets do not count', () => {
  const item = (id, level, text) => `<w:p><w:pPr><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${id}"/></w:numPr></w:pPr>${run(text)}</w:p>`;
  const level = (n, format, text) => `<w:lvl w:ilvl="${n}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${text}"/></w:lvl>`;
  const { blocks } = word(item(1, 0, 'a') + item(1, 1, 'b') + item(1, 1, 'c') + item(1, 0, 'd') + item(1, 1, 'e') + item(2, 0, 'f') + item(3, 0, 'g'), {
    'word/numbering.xml': `<w:numbering ${W}><w:abstractNum w:abstractNumId="0">${level(0, 'decimal', '%1.')}${level(1, 'lowerRoman', '%1.%2)')}</w:abstractNum><w:abstractNum w:abstractNumId="1">${level(0, 'bullet', '\uf0b7')}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="5"/></w:lvlOverride></w:num><w:num w:numId="3"><w:abstractNumId w:val="1"/></w:num></w:numbering>`,
  });
  assert.deepEqual(blocks.map((block) => block.marker), ['1.', '1.i)', '1.ii)', '2.', '2.i)', '5.', '•']);
});

test('Word: tracked deletions are left out and a script link never becomes one', () => {
  const { blocks } = word(
    `<w:p><w:ins>${run('kept')}</w:ins><w:del><w:r><w:delText>gone</w:delText></w:r></w:del><w:hyperlink r:id="ok">${run(' link')}</w:hyperlink><w:hyperlink r:id="bad">${run(' &lt;img onerror=x&gt;')}</w:hyperlink></w:p>`,
    { 'word/_rels/document.xml.rels': RELS('<Relationship Id="ok" Target="https://example.com" TargetMode="External"/><Relationship Id="bad" Target="javascript:alert(1)" TargetMode="External"/>') },
  );
  assert.equal(plain(blocks[0]), 'kept link <img onerror=x>');
  assert.deepEqual(blocks[0].content.map((part) => part.href), [undefined, 'https://example.com', undefined]);
});

test('Word: merged table cells span, and a picture resolves to its part', () => {
  const cell = (text, look = '') => `<w:tc><w:tcPr>${look}</w:tcPr><w:p>${run(text)}</w:p></w:tc>`;
  const document = word(
    `<w:tbl><w:tr><w:trPr><w:tblHeader/></w:trPr>${cell('A', '<w:vMerge w:val="restart"/>')}${cell('B', '<w:gridSpan w:val="2"/>')}</w:tr><w:tr>${cell('', '<w:vMerge/>')}${cell('C')}${cell('D')}</w:tr></w:tbl><w:p><w:r><w:drawing><extent cx="952500"/><blip r:embed="pic"/></w:drawing></w:r></w:p>`,
    { 'word/_rels/document.xml.rels': RELS('<Relationship Id="pic" Target="media/a.png"/>'), 'word/media/a.png': 'x' },
  );
  const [table, picture] = document.blocks;
  assert.deepEqual(table.rows.map((row) => [row.header, row.cells.map((each) => [each.blocks.map(plain).join(''), each.colSpan, each.rowSpan])]), [
    [true, [['A', 1, 2], ['B', 2, 1]]], [false, [['C', 1, 1], ['D', 1, 1]]],
  ]);
  assert.deepEqual(picture.content[0], { kind: 'image', part: 'word/media/a.png', alt: '', width: 100 });
  assert.equal(document.image('word/media/a.png').mime, 'image/png');
});

test('files that are not what their name says are refused in words', () => {
  for (const read of [readWordDocument, readWorkbook]) {
    assert.throws(() => read(strToU8('not a zip')), { name: 'UnreadableFile' });
    assert.throws(() => read(zip({ 'hello.txt': 'x' })), { name: 'UnreadableFile' });
  }
  assert.throws(() => word('<w:p>'), { name: 'UnreadableFile' });
  const entity = zip({ 'word/document.xml': `<!DOCTYPE x [<!ENTITY a "aaaa">]><w:document ${W}><w:body/></w:document>` });
  assert.throws(() => readWordDocument(entity), { name: 'UnreadableFile' });
});

test('a small zip that claims a huge part is refused before it is unpacked', () => {
  const bytes = zipSync({ 'word/document.xml': new Uint8Array(60 * 1024 * 1024) });
  assert.ok(bytes.length < 200_000);
  assert.throws(() => readWordDocument(bytes), /too big/);
});

const S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const workbook = (sheet, more = {}) => readWorkbook(zip({
  'xl/workbook.xml': `<workbook ${S}><sheets><sheet name="One" r:id="a"/><sheet name="Secret" state="hidden" r:id="b"/></sheets></workbook>`,
  'xl/_rels/workbook.xml.rels': RELS('<Relationship Id="a" Target="/xl/worksheets/s1.xml"/><Relationship Id="b" Target="worksheets/s2.xml"/>'),
  'xl/worksheets/s1.xml': sheet,
  'xl/worksheets/s2.xml': `<worksheet ${S}/>`,
  ...more,
}));

test('Excel: values, dates, formulas without results, merges and hidden sheets', () => {
  const book = workbook(
    `<worksheet ${S}><sheetData><row r="2"><c r="B2" t="s" s="1"><v>0</v></c><c r="C2" s="2"><v>45658</v></c><c r="D2" s="3"><v>0.125</v></c></row><row r="3"><c r="B3"><f>SUM(C2:D2)</f><v></v></c><c r="C3" t="b"><v>1</v></c><c r="D3" t="inlineStr"><is><t>typed</t></is></c></row></sheetData><mergeCells><mergeCell ref="B2:B3"/></mergeCells></worksheet>`,
    {
      'xl/sharedStrings.xml': `<sst ${S}><si><r><t>Hel</t></r><r><t>lo</t></r><rPh><t>phonetic</t></rPh></si></sst>`,
      'xl/styles.xml': `<styleSheet ${S}><numFmts><numFmt numFmtId="170" formatCode="d mmm yyyy"/></numFmts><fonts><font/><font><b/></font></fonts><cellXfs><xf/><xf fontId="1"/><xf numFmtId="170"/><xf numFmtId="10"/></cellXfs></styleSheet>`,
    },
  );
  assert.deepEqual(book.sheets.map((sheet) => sheet.name), ['One']);
  const { rows, columns, covered } = book.sheets[0].read();
  assert.equal(columns, 4);
  assert.deepEqual(rows[0], []);
  assert.deepEqual(rows[1].slice(1).map((cell) => cell.text), ['Hello', '1 Jan 2025', '12.50%']);
  assert.equal(rows[1][1].bold, true);
  assert.deepEqual([rows[1][1].rowSpan, covered.has('2:1')], [2, true]);
  assert.deepEqual(rows[2].slice(1).map((cell) => cell.text), ['=SUM(C2:D2)', 'TRUE', 'typed']);
  assert.equal(rows[2][1].formula, true);
});

test('Excel: a long sheet stops at the limit, says so, and keeps its merges', () => {
  const rows = Array.from({ length: MAX_ROWS + 50 }, (_, i) => `<x:row r="${i + 1}"><x:c r="A${i + 1}"><x:v>${i}</x:v></x:c></x:row>`).join('');
  const sheet = workbook(`<x:worksheet xmlns:x="u"><x:sheetData>${rows}</x:sheetData><x:mergeCells><x:mergeCell ref="A1:A2"/></x:mergeCells></x:worksheet>`).sheets[0].read();
  assert.equal(sheet.rows.length, MAX_ROWS);
  assert.equal(sheet.cut, true);
  assert.equal(sheet.rows[0][0].rowSpan, 2);
});

test('number formats print what Excel prints', () => {
  for (const [value, code, text] of [
    [1234.5, 'General', '1234.5'], [0.1 + 0.2, 'General', '0.3'], [1234567.891, '#,##0.00', '1,234,567.89'], [-5, '£#,##0.00', '-£5.00'],
    [-1234.5, '#,##0.00;(#,##0.00)', '(1,234.50)'], [0, '0;-0;"none"', 'none'], [0.256, '0%', '26%'], [1500000, '0.0,,"M"', '1.5M'],
    [12345, '0.00E+00', '1.23E+04'], [7, '000', '007'], [3.14159, '0.##', '3.14'], [42, '[$€-407] #,##0', '€ 42'], [5, '0 "kg"', '5 kg'],
    [45720.6458333, 'dd/mm/yyyy hh:mm', '04/03/2025 15:30'], [45720.6458333, 'h:mm AM/PM', '3:30 PM'], [1.5, '[h]:mm', '36:00'],
    [45720, 'dddd d mmmm yy', 'Tuesday 4 March 25'], [0.5, 'mm:ss', '00:00'], [1, 'yyyy-mm-dd', '1900-01-01'], [61, 'yyyy-mm-dd', '1900-03-01'],
  ]) assert.equal(formatNumber(value, code), text, `${value} as ${code}`);
  assert.equal(formatNumber(0, 'yyyy-mm-dd', true), '1904-01-01');
});

test('CSV: quotes, embedded line breaks, other separators and the row limit', () => {
  const text = (data) => data.rows.map((row) => row.map((cell) => cell.text));
  assert.deepEqual(text(parseCsv('\uFEFFa,b\r\n"x, ""y""","line\nbreak"\r\n1,')), [['a', 'b'], ['x, "y"', 'line\nbreak'], ['1', '']]);
  assert.deepEqual(text(parseCsv('a;b\n1,5;2')), [['a', 'b'], ['1,5', '2']]);
  assert.deepEqual(text(parseCsv('a\tb\n\n"open')), [['a', 'b'], [], ['open']]);
  const long = parseCsv(`n\n${'1\n'.repeat(MAX_ROWS + 5)}`);
  assert.deepEqual([long.rows.length, long.cut], [MAX_ROWS, true]);
  assert.deepEqual([0, 25, 26, 701, 702].map(columnName), ['A', 'Z', 'AA', 'ZZ', 'AAA']);
});

test('STL: both forms, a binary header that says "solid", and damage', () => {
  const bytes = new Uint8Array(84 + 50);
  bytes.set(strToU8('solid from a binary writer'));
  const view = new DataView(bytes.buffer);
  view.setUint32(80, 1, true);
  [0, 0, 0, 10, 0, 0, 0, 20, 5].forEach((value, i) => view.setFloat32(96 + i * 4, value, true));
  const text = strToU8('solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1e1 0 0\nvertex 0 20 5\nendloop\nendfacet\nendsolid');
  for (const mesh of [readStl(bytes), readStl(text)]) {
    assert.deepEqual([mesh.triangles, [...mesh.min], [...mesh.max]], [1, [0, 0, 0], [10, 20, 5]]);
  }
  assert.throws(() => readStl(strToU8('solid empty\nendsolid')), { name: 'UnreadableFile' });
  view.setFloat32(96, NaN, true);
  assert.throws(() => readStl(bytes), { name: 'UnreadableFile' });
});
