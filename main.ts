// Fastest Nested JSON Flattener to Dotted CSV.
//
// One JSON.parse, one recursive walk per row. Column names are interned in a
// null-prototype object (so keys like "__proto__" and "constructor" are plain
// data) mapping dotted name -> provisional index; each row keeps only its
// present cells as a flat [index, escapedText, index, escapedText, ...] list,
// so sparse rows cost nothing for the columns they lack. After the walk the
// names are sorted with JavaScript's default string order (UTF-16 code
// units), provisional indices are remapped to sorted positions once, and
// each row is materialised as a dense array joined by commas. The whole
// output is built as an array of lines and written in a single write.
//
// Cell forms: strings verbatim, numbers/booleans via String() (identical to
// JSON.stringify for every finite number), arrays via JSON.stringify
// (compact, never flattened), null as an empty cell that still names its
// column, empty objects naming no column at all. A field is quoted exactly
// when it holds a comma, a double quote, LF or CR, with inner quotes doubled.
// Every line, header included, ends with one LF.

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

const NEEDS_QUOTE = /[",\n\r]/;

function escapeField(s) {
  if (!NEEDS_QUOTE.test(s)) return s;
  return '"' + (s.indexOf('"') === -1 ? s : s.replaceAll('"', '""')) + '"';
}

const colIndex = Object.create(null); // dotted name -> provisional index
const colNames = []; // provisional index -> dotted name
const rowCells = []; // per row: flat [provisionalIndex, escapedText, ...]

// Path trie: each node caches its children by single key, so a repeated
// nested path costs one short-key lookup per level instead of building and
// hashing the whole dotted name for every leaf of every row. The dotted
// name is concatenated once, when the node is created. A leaf node's
// provisional column index is assigned on first sight (-1 until then); a
// node first seen as a branch can later be a leaf (mixed shapes) and vice
// versa, so branch and leaf state live side by side.
const rootNode = { children: Object.create(null), idx: -1, name: '' };

function walk(obj, node, cells) {
  const children = node.children;
  for (const key in obj) {
    const value = obj[key];
    let child = children[key];
    if (child === undefined) {
      child = {
        children: Object.create(null),
        idx: -1,
        name: node.name === '' ? key : node.name + '.' + key,
      };
      children[key] = child;
    }
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      walk(value, child, cells);
      continue;
    }
    let idx = child.idx;
    if (idx === -1) {
      // A literal dotted key and the same nested path are one column:
      // the second node to reach a name adopts the first one's index.
      idx = colIndex[child.name];
      if (idx === undefined) {
        idx = colNames.length;
        colIndex[child.name] = idx;
        colNames.push(child.name);
      }
      child.idx = idx;
    }
    let text;
    if (value === null) text = '';
    else if (typeof value === 'string') text = escapeField(value);
    else if (typeof value === 'object') text = escapeField(JSON.stringify(value));
    else text = String(value); // number or boolean: never needs quoting
    cells.push(idx, text);
  }
}

const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
let inputName = null;
try {
  const names = readdirSync(inputDir);
  for (let i = 0; i < names.length; i++) {
    if (names[i].endsWith('.in')) { inputName = names[i]; break; }
  }
  if (inputName === null && names.length > 0) inputName = names[0];
} catch {
  inputName = null;
}

const raw = inputName === null
  ? readFileSync(0, 'utf8')
  : readFileSync(inputDir + '/' + inputName, 'utf8');
const rows = JSON.parse(raw);

for (let r = 0; r < rows.length; r++) {
  const cells = [];
  walk(rows[r], rootNode, cells);
  rowCells.push(cells);
}

// Default sort: UTF-16 code-unit order over the whole dotted name.
const sortedNames = colNames.slice().sort();
const nCols = sortedNames.length;
const position = new Array(nCols); // provisional index -> sorted position
const header = new Array(nCols);
for (let i = 0; i < nCols; i++) {
  position[colIndex[sortedNames[i]]] = i;
  header[i] = escapeField(sortedNames[i]);
}

const lines = new Array(rows.length + 1);
lines[0] = header.join(',');
// Cached comma runs for the sparse path: a row holding few of many columns
// is built by sorting its handful of cells into column order and filling
// the gaps with comma runs, instead of materialising a dense array of
// mostly holes and joining it. Measured on the practice example (about 900
// columns, about 11 cells a row) this roughly halves the transform time;
// dense rows keep the dense-array join, which wins there.
const commaRuns = [];
function commaRun(n) {
  let s = commaRuns[n];
  if (s === undefined) s = commaRuns[n] = ','.repeat(n);
  return s;
}
for (let r = 0; r < rows.length; r++) {
  const cells = rowCells[r];
  const k = cells.length / 2;
  if (k <= 32 && k * 4 < nCols) {
    for (let i = 0; i < cells.length; i += 2) cells[i] = position[cells[i]];
    // Insertion sort of the flat pairs by sorted position; k is small.
    for (let i = 2; i < cells.length; i += 2) {
      const p = cells[i];
      const t = cells[i + 1];
      let j = i - 2;
      while (j >= 0 && cells[j] > p) {
        cells[j + 2] = cells[j];
        cells[j + 3] = cells[j + 1];
        j -= 2;
      }
      cells[j + 2] = p;
      cells[j + 3] = t;
    }
    let s = '';
    let prev = -1;
    for (let i = 0; i < cells.length; i += 2) {
      s += commaRun(prev === -1 ? cells[i] : cells[i] - prev) + cells[i + 1];
      prev = cells[i];
    }
    s += commaRun(prev === -1 ? nCols - 1 : nCols - 1 - prev);
    lines[r + 1] = s;
  } else {
    const dense = new Array(nCols); // holes join as empty cells
    for (let i = 0; i < cells.length; i += 2) {
      dense[position[cells[i]]] = cells[i + 1];
    }
    lines[r + 1] = dense.join(',');
  }
}
const out = lines.join('\n') + '\n';

if (inputName === null) {
  process.stdout.write(out);
} else {
  const base = inputName.endsWith('.in') ? inputName.slice(0, -3) : inputName;
  writeFileSync(outputDir + '/' + base + '.out', out);
}
