// Fastest Nested JSON Flattener to Dotted CSV.
//
// Single-pass tokenizer over the raw JSON text: no object tree is built.
// Nested plain objects are walked with an explicit prefix stack (the call
// stack of parseObject, depth <= 32 per spec); arrays are copied as raw
// text minus inter-token whitespace, which the spec guarantees equals
// JSON.stringify(array). Column names are interned in a Map; cells are
// stored as flat (columnIndex, csvReadyText) pairs per row and emitted
// after sorting the column names with the default string sort.
//
// Input numbers are already in JSON.stringify form, so number / true /
// false tokens are sliced verbatim. Strings without a backslash are
// sliced verbatim (only a comma can force CSV quoting there, since an
// unescaped quote / LF / CR cannot occur inside a JSON string); strings
// with escapes are decoded manually, doubling quotes inline so cell
// values come out of the scanner already CSV-ready.

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

// ---- scanner state (reset by flattenText) ----
let s = '';          // whole input text
let i = 0;           // scan position
let colMap = new Map(); // column name -> column index
let colNames = [];      // column index -> name
let cellCols = [];      // flat: column index per cell, row after row
let cellVals = [];      // flat: CSV-ready cell text per cell
let rowStarts = [];     // offset into cellCols/cellVals where each row begins
let strVal = '';        // result of scanString()
let strFlags = 0;       // scanString(): 1 = needs CSV quotes, 2 = contains '"'
let arrVal = '';        // result of scanArray()
let arrFlags = 0;       // scanArray(): 1 = CSV quotes, 2 = contains '"', 4 = non-canonical escape

function skipWs() {
  // Every JSON token character is > 32, so one comparison suffices.
  while (s.charCodeAt(i) <= 32) i++;
}

function quoteCsv(v, flags) {
  return flags & 2 ? '"' + v.replaceAll('"', '""') + '"' : '"' + v + '"';
}

function addCell(name, cell) {
  let idx = colMap.get(name);
  if (idx === undefined) {
    idx = colNames.length;
    colMap.set(name, idx);
    colNames.push(name);
  }
  cellCols.push(idx);
  cellVals.push(cell);
}

// Scan a JSON string starting at s[i] === '"'. Sets strVal, and strFlags
// when wantFlags (cell values; keys do not need CSV-quote tracking).
function scanString(wantFlags) {
  const start = i + 1;
  const end = s.indexOf('"', start);
  const raw = s.slice(start, end);
  if (!raw.includes('\\')) {
    // No escapes: raw text is the decoded value. Only a comma can force
    // CSV quoting (quote / LF / CR cannot appear unescaped).
    strFlags = wantFlags && raw.includes(',') ? 1 : 0;
    strVal = strFlags ? '"' + raw + '"' : raw;
    i = end + 1;
    return;
  }
  // Decode escapes, jumping between them with indexOf. The first '"'
  // found above may be escaped, so the true end is the first quote that
  // precedes the next backslash.
  let out = '';
  let flags = 0;
  let seg = start; // start of the current unescaped run
  for (;;) {
    const bs = s.indexOf('\\', seg);
    const q = s.indexOf('"', seg);
    if (bs === -1 || q < bs) { // closing quote at q
      if (q > seg) {
        const part = s.slice(seg, q);
        if (wantFlags && part.includes(',')) flags |= 1;
        out += part;
      }
      i = q + 1;
      break;
    }
    if (bs > seg) {
      const part = s.slice(seg, bs);
      if (wantFlags && part.includes(',')) flags |= 1;
      out += part;
    }
    const e = s.charCodeAt(bs + 1);
    if (e === 117) { // \uXXXX
      let code = 0;
      for (let k = bs + 2; k < bs + 6; k++) {
        const h = s.charCodeAt(k);
        code = (code << 4) | (h <= 57 ? h - 48 : (h | 32) - 87);
      }
      // Surrogate pairs arrive as two \u escapes; appending both code
      // units consecutively reproduces the astral character.
      out += code === 34 && wantFlags ? '""' : String.fromCharCode(code);
      if (code === 44 || code === 34 || code === 10 || code === 13) {
        flags |= 1;
        if (code === 34) flags |= 2;
      }
      seg = bs + 6;
    } else {
      // \" \\ \/ \b \f \n \r \t (quote doubled inline for CSV cells)
      out += e === 110 ? '\n'
        : e === 114 ? '\r'
        : e === 116 ? '\t'
        : e === 98 ? '\b'
        : e === 102 ? '\f'
        : e === 34 && wantFlags ? '""'
        : s[bs + 1]; // " \ /
      if (e === 34) flags |= 3;
      else if (e === 110 || e === 114) flags |= 1;
      seg = bs + 2;
    }
  }
  strVal = wantFlags && flags ? '"' + out + '"' : out;
  strFlags = flags;
}

// Scan a JSON array starting at s[i] === '['. Sets arrVal / arrFlags.
// The compact text is the raw text with inter-token whitespace removed;
// string contents (including escapes) are copied verbatim, which per
// spec equals JSON.stringify of the array.
function scanArray() {
  let depth = 0;
  let inStr = false;
  let flags = 0;
  let parts = null; // allocated only if whitespace must be stripped
  let seg = i;      // start of current kept segment
  let p = i;
  for (;;) {
    const c = s.charCodeAt(p);
    if (inStr) {
      if (c === 92) {
        // Spec: array text is already JSON.stringify-form, so \uXXXX for a
        // printable char and \/ never occur. Flag them anyway; the caller
        // canonicalizes just this array if one ever shows up.
        const e = s.charCodeAt(p + 1);
        if (e === 117 || e === 47) flags |= 4;
        p++; // skip escaped char
      } else if (c === 34) inStr = false;
      p++;
      continue;
    }
    if (c === 34) { inStr = true; flags |= 3; p++; continue; }
    if (c === 44) { flags |= 1; p++; continue; }
    if (c === 91 || c === 123) { depth++; p++; continue; }
    if (c === 93 || c === 125) {
      depth--;
      p++;
      if (depth === 0) break;
      continue;
    }
    if (c <= 32) {
      // Inter-token whitespace: cut the segment here, skip the run.
      if (parts === null) parts = [];
      if (p > seg) parts.push(s.slice(seg, p));
      while (s.charCodeAt(p) <= 32) p++;
      seg = p;
      continue;
    }
    p++;
  }
  if (parts === null) {
    arrVal = s.slice(i, p);
  } else {
    if (p > seg) parts.push(s.slice(seg, p));
    arrVal = parts.join('');
  }
  arrFlags = flags;
  i = p;
}

// Parse one plain object at s[i] === '{', flattening leaves under prefix.
function parseObject(prefix) {
  i++; // '{'
  skipWs();
  if (s.charCodeAt(i) === 125) { i++; return; } // empty object: no columns
  for (;;) {
    scanString(false);
    const key = strVal;
    skipWs();
    i++; // ':'
    skipWs();
    const child = prefix === '' ? key : prefix + '.' + key;
    const c = s.charCodeAt(i);
    if (c === 123) { // nested object
      parseObject(child);
    } else if (c === 91) { // array leaf
      scanArray();
      if (arrFlags & 4) { // non-canonical escape inside: canonicalize this array only
        arrVal = JSON.stringify(JSON.parse(arrVal));
        arrFlags = (arrVal.includes(',') ? 1 : 0) | (arrVal.includes('"') ? 3 : 0);
      }
      addCell(child, arrFlags ? quoteCsv(arrVal, arrFlags) : arrVal);
    } else if (c === 34) { // string leaf (already CSV-ready)
      scanString(true);
      addCell(child, strVal);
    } else if (c === 116) { // true
      i += 4;
      addCell(child, 'true');
    } else if (c === 102) { // false
      i += 5;
      addCell(child, 'false');
    } else if (c === 110) { // null: empty cell, column still exists
      i += 4;
      addCell(child, '');
    } else { // number, already in JSON.stringify form: slice verbatim
      const start = i;
      // A number token ends at ',', '}' or whitespace.
      let d = s.charCodeAt(i);
      while (d > 32 && d !== 44 && d !== 125) {
        i++;
        d = s.charCodeAt(i);
      }
      addCell(child, s.slice(start, i));
    }
    skipWs();
    if (s.charCodeAt(i) === 44) { i++; skipWs(); continue; } // ','
    i++; // '}'
    return;
  }
}

function flattenText(text) {
  s = text;
  i = 0;
  colMap = new Map();
  colNames = [];
  cellCols = [];
  cellVals = [];
  rowStarts = [];

  skipWs();
  i++; // '[' of the top-level array
  skipWs();
  if (s.charCodeAt(i) !== 93) { // not ']': at least one row
    for (;;) {
      rowStarts.push(cellCols.length);
      parseObject('');
      skipWs();
      if (s.charCodeAt(i) === 44) { i++; skipWs(); continue; }
      break; // ']'
    }
  }

  // Columns sorted with the default (UTF-16 code unit) string sort.
  const sorted = colNames.slice().sort();
  const nCol = sorted.length;
  const rank = new Array(nCol);
  for (let r = 0; r < nCol; r++) rank[colMap.get(sorted[r])] = r;

  // Header: quote a name only if it contains , " LF or CR.
  let out = sorted.map((name) =>
    name.includes(',') || name.includes('"') || name.includes('\n') || name.includes('\r')
      ? '"' + name.replaceAll('"', '""') + '"'
      : name).join(',') + '\n';

  // Dense emit: holes in the array join as empty cells. Rows are
  // concatenated (rope) instead of collected and re-joined, saving one
  // full copy of the output; measured faster than sparse sorted emit
  // even at 1000x900, where sorting each row's pairs costs more than
  // the native join over mostly-empty arrays.
  const total = cellCols.length;
  for (let r = 0; r < rowStarts.length; r++) {
    const from = rowStarts[r];
    const to = r + 1 < rowStarts.length ? rowStarts[r + 1] : total;
    const cells = new Array(nCol);
    for (let k = from; k < to; k++) cells[rank[cellCols[k]]] = cellVals[k];
    out += cells.join(',') + '\n';
  }
  return out;
}

// ---- IO ----
// Grading layout: read the single /input/<id>.in, write /output/<id>.out.
// Fallback (local testing only, one branch at startup): if /input is not
// readable, read stdin and write stdout.
let inputText;
let outputPath = null;
try {
  const files = readdirSync('/input');
  const name = files.find((f) => f.endsWith('.in')) ?? files[0];
  inputText = readFileSync('/input/' + name, 'utf8');
  outputPath = '/output/' + name.replace(/\.in$/, '') + '.out';
} catch {
  inputText = readFileSync(0, 'utf8');
}
const outputText = flattenText(inputText);
if (outputPath !== null) writeFileSync(outputPath, outputText);
else process.stdout.write(outputText);
