// throwaway probe: can electron's clipboard api put text and the 3 windows
// clipboard exclusion formats on the clipboard at the same time?
// run: npx electron probe/clipboard.js [scenario]  (with ELECTRON_RUN_AS_NODE unset)
// with no scenario it runs all of them. the last one run stays on the clipboard
// for the manual win+v check.
//
// electron 44 replaced the old sync api (writeBuffer, readBuffer,
// availableFormats are gone) with an async w3c style one. raw os formats are
// addressed as `electron application/osclipboard;format="<name>"`.
import { app, clipboard, ClipboardItem } from 'electron';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// unique per run, so a win+v history entry can be traced to the run that made it
const TEXT = `awa probe text ${randomBytes(3).toString('hex')}`;
const EXCLUSION_FORMATS = [
  'CanIncludeInClipboardHistory',
  'CanUploadToCloudClipboard',
  'ExcludeClipboardContentFromMonitorProcessing',
];
const osType = (format) => `electron application/osclipboard;format="${format}"`;
const zeroDword = () => new Blob([new Uint8Array(4)]);

function exclusionEntries() {
  return Object.fromEntries(EXCLUSION_FORMATS.map((f) => [osType(f), zeroDword()]));
}

const scenarios = {
  // baseline, so we know what plain text looks like to windows
  'text-only': () => clipboard.writeText(TEXT),
  // the one we want: everything in one atomic write
  'one-write': () =>
    clipboard.write([new ClipboardItem({ 'text/plain': TEXT, ...exclusionEntries() })]),
  // two writes, to see whether the second one wipes the first
  'text-then-formats': async () => {
    await clipboard.writeText(TEXT);
    await clipboard.write([new ClipboardItem(exclusionEntries())]);
  },
  'formats-then-text': async () => {
    await clipboard.write([new ClipboardItem(exclusionEntries())]);
    await clipboard.writeText(TEXT);
  },
};

// what windows itself sees, independent of electron's view. must be async:
// reading the clipboard from another process can ask electron (the owner) to
// render its data, so blocking electron's main thread here would deadlock.
async function osView() {
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$d = [System.Windows.Forms.Clipboard]::GetDataObject()',
    'if (-not $d) { "{}"; exit }',
    '$r = [ordered]@{ formats = @($d.GetFormats($false)); raw = [ordered]@{} }',
    `foreach ($f in @(${EXCLUSION_FORMATS.map((f) => `'${f}'`).join(',')})) {`,
    '  $v = $d.GetData($f)',
    '  if ($v -is [System.IO.MemoryStream]) { $r.raw[$f] = [BitConverter]::ToString($v.ToArray()) }',
    '  elseif ($v) { $r.raw[$f] = $v.GetType().Name }',
    '}',
    '$r | ConvertTo-Json -Compress -Depth 4',
  ].join('\n');
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-STA', '-Command', script],
    { encoding: 'utf8', timeout: 20000 },
  );
  return JSON.parse(stdout.trim());
}

async function inspect() {
  const text = await clipboard.readText();
  const items = await clipboard.read();
  const has = {};
  for (const f of EXCLUSION_FORMATS) has[f] = await clipboard.has(osType(f));
  const os = await osView();
  const osFormats = os.formats ?? [];
  return {
    textOnClipboard: text === TEXT,
    electronReadTypes: items.map((i) => i.types),
    electronHas: has,
    osFormats,
    osRawValues: os.raw ?? {},
    allExclusionFormatsOnClipboard: EXCLUSION_FORMATS.every((f) => osFormats.includes(f)),
  };
}

function historySetting() {
  try {
    const raw = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Clipboard', '/v', 'EnableClipboardHistory'],
      { encoding: 'utf8' },
    );
    return /0x1\b/.test(raw) ? 'on' : 'off';
  } catch {
    return 'not set (default off)';
  }
}

async function main() {
  const only = process.argv.slice(2).find((a) => scenarios[a]);
  const toRun = only ? [only] : Object.keys(scenarios);

  const out = {
    versions: { electron: process.versions.electron, node: process.versions.node },
    clipboardHistory: historySetting(),
    text: TEXT,
    results: {},
  };

  for (const name of toRun) {
    clipboard.clear();
    try {
      await scenarios[name]();
      out.results[name] = await inspect();
    } catch (err) {
      out.results[name] = { error: err.message };
    }
  }
  out.leftOnClipboard = toRun.at(-1);

  const json = JSON.stringify(out, null, 2);
  console.log(json);
  const dir = path.join(import.meta.dirname, 'out');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `clipboard${only ? `-${only}` : ''}.json`), json);
}

// no top-level await: electron holds 'ready' until the esm entry finishes
// evaluating, so awaiting whenReady() at the top level never resolves
app.whenReady().then(main).finally(() => app.quit());
