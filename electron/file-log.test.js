// @vitest-environment node
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileLog } from './file-log.js';

describe('file logs', () => {
  it('timestamps each line once across chunks, split CRLF and a partial line from a previous run', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-log-'));
    const file = path.join(dir, 'engine.log');
    try {
      fs.writeFileSync(file, 'earlier run');
      let ms = 4;
      const log = fileLog(file, () => new Date(2026, 10, 30, 16, 3, 2, ms++));
      log('first par');
      log('t\r');
      log('\nsecond\nthird');
      log.line('Engine ended\nwith a signal');
      expect(fs.readFileSync(file, 'utf8')).toBe([
        'earlier run', '2026-11-30 16:03:02.004 first part', '2026-11-30 16:03:02.006 second',
        '2026-11-30 16:03:02.006 third', '2026-11-30 16:03:02.007 Engine ended with a signal', '',
      ].join('\n'));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('rotates at the next whole line when a live log crosses the cap', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-log-'));
    const file = path.join(dir, 'engine.log');
    try {
      const log = fileLog(file, () => new Date(2026, 10, 30, 16, 3, 2));
      const line = 'x'.repeat(1024 * 1024);
      for (let i = 0; i < 6; i += 1) log.line(`${i}-${line}`);
      const current = fs.readFileSync(file, 'utf8');
      const previous = fs.readFileSync(`${file}.1`, 'utf8');
      expect(current.length).toBeLessThanOrEqual(5 * 1024 * 1024);
      expect(previous).toContain('0-');
      expect(current).toContain('5-');
      expect(previous.endsWith('\n')).toBe(true);
      expect(current.endsWith('\n')).toBe(true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

});
