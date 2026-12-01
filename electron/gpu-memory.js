// Fork: what the app's engines hold on the graphics card, for the diagnostic log — dedicated memory and the shared
// memory Windows moves it to when the card is full (where everything runs many times slower), per engine, for VRChat
// beside it, and for the whole card. Read from Windows' own per-process counters, as Task Manager shows them, in one
// PowerShell call. Windows only: elsewhere there is nothing to read this way.
const { execFile } = require('child_process');

const MB = 1024 ** 2;

/** Dedicated and shared MB of each group of processes, VRChat's, and the card's: or null where none can be read. */
function readGpuMemory(groups, { platform = process.platform, run = execFile } = {}) {
  if (platform !== 'win32') return Promise.resolve(null);
  const pids = Object.values(groups).flat().filter((pid) => Number.isInteger(pid) && pid > 0);
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$own = @(${pids.join(',')})`,
    "$vr = @(Get-Process -Name VRChat | ForEach-Object { $_.Id })",
    "$all = $own + $vr",
    "$c = (Get-Counter -Counter '\\GPU Process Memory(*)\\Dedicated Usage','\\GPU Process Memory(*)\\Shared Usage','\\GPU Adapter Memory(*)\\Dedicated Usage','\\GPU Adapter Memory(*)\\Shared Usage' -ErrorAction Stop).CounterSamples",
    // One card: the adapter holding the most (the one the engines and the game run on), never an integrated one beside it.
    "$top = $c | Where-Object { $_.Path -like '*gpu adapter memory*dedicated usage' } | Sort-Object CookedValue -Descending | Select-Object -First 1",
    "if (-not $top -or $top.InstanceName -notmatch '(luid_0x[0-9a-f]+_0x[0-9a-f]+)') { exit 1 }",
    "$luid = $Matches[1]",
    "$out = @{ vr = $vr; procs = @{}; card = @{ d = 0; s = 0 } }",
    "foreach ($x in $c) {",
    "  if ($x.InstanceName -notlike \"*$luid*\") { continue }",
    "  $shared = $x.Path -like '*shared usage'",
    "  if ($x.Path -like '*gpu adapter memory*') { if ($shared) { $out.card.s += $x.CookedValue } else { $out.card.d += $x.CookedValue }; continue }",
    "  if ($x.InstanceName -match '^pid_(\\d+)_') { $p = [int]$Matches[1]; if ($all -contains $p) {",
    "    $k = [string]$p; if (-not $out.procs[$k]) { $out.procs[$k] = @{ d = 0; s = 0 } }",
    "    if ($shared) { $out.procs[$k].s += $x.CookedValue } else { $out.procs[$k].d += $x.CookedValue } } }",
    "}",
    '$out | ConvertTo-Json -Depth 4 -Compress',
  ].join('\n');
  return new Promise((resolve) => {
    run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 15_000 }, (error, stdout) => {
      let read;
      try { read = error ? null : JSON.parse(String(stdout)); } catch { read = null; }
      const valid = (n) => Number.isFinite(n) && n >= 0;
      if (!valid(read?.card?.d) || !valid(read.card.s) || !read.procs ||
          !Object.values(read.procs).every((p) => valid(p?.d) && valid(p.s))) { resolve(null); return; }
      const sizes = (pidList) => pidList.reduce((sum, pid) => {
        const one = read.procs?.[String(pid)];
        return one ? { dedicatedMB: sum.dedicatedMB + one.d / MB, sharedMB: sum.sharedMB + one.s / MB } : sum;
      }, { dedicatedMB: 0, sharedMB: 0 });
      const round = ({ dedicatedMB, sharedMB }) => ({ dedicatedMB: Math.round(dedicatedMB), sharedMB: Math.round(sharedMB) });
      const parts = Object.fromEntries(Object.entries(groups).filter(([, list]) => list.length).map(([name, list]) => [name, round(sizes(list))]));
      // VRChat is part of the other programs. Subtract only our engines, before rounding.
      const own = sizes([...new Set(pids)]).dedicatedMB;
      const othersMB = Math.max(0, Math.round(read.card.d / MB - own));
      const vr = [].concat(read.vr ?? []);
      if (vr.length) parts.vrchat = round(sizes(vr));
      resolve({ card: round({ dedicatedMB: read.card.d / MB, sharedMB: read.card.s / MB }), parts, othersMB });
    });
  });
}

module.exports = { readGpuMemory };
