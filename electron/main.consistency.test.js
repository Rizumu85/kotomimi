import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');

const handlerBody = (channel) => {
  const start = source.indexOf(`ipcMain.handle('${channel}'`);
  const next = source.indexOf("ipcMain.handle('", start + 1);
  return source.slice(start, next < 0 ? source.length : next);
};

describe('main-process ownership guards', () => {
  it('gates every native start and download while model storage moves', () => {
    for (const engine of ['native-engine', 'native-translator', 'native-coach', 'native-voice']) {
      const start = handlerBody(`${engine}:start`);
      const download = handlerBody(`${engine}:download`);
      expect(start, `${engine}:start`).toMatch(/storageMove/);
      expect(download, `${engine}:download`).toMatch(/storageMove/);
      expect(start.match(/storageMove/g)?.length, `${engine}:start checks`).toBe(1);
      expect(download.match(/storageMove/g)?.length, `${engine}:download checks`).toBe(1);
    }
  });

  it('tears down the model-sharing server for renderer loss and navigation', () => {
    expect(source).toMatch(/contents\.on\('render-process-gone'[\s\S]+endLan\(\)/);
    expect(source).toMatch(/contents\.on\('did-start-navigation'[\s\S]+endLan\(\)/);
    expect(source).toMatch(/mainWindow\.on\('closed'[\s\S]+stopLanServer\(lanContents\)/);
    expect(source).toMatch(/lanOwner/);
    expect(source).toMatch(/lanGeneration/);
    expect(source).not.toMatch(/lanStarting|lanIntent|lanStartQueue/);
    expect(source).not.toMatch(/contents\.on\('did-navigate'/);
  });
});
