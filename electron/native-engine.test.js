// @vitest-environment node
// electron/native-engine.test.js
//
// Fork: the native recognition engine, fetched and run by the app. No network
// and no runtime here: the downloads are bytes the test holds, the process a
// recorder, and the port answers what the test says it does. Only the files
// are real, in a folder of their own, and one test talks to a real socket on
// this computer for the shape of a live recognition.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createNativeEngine, openLive, languageName, languageLocale, modelHears, translatorFits, unspaced, echoOf, endless, hintChecked, tidied, systemTar, ENGINE, MODELS, LLAMA, TRANSLATORS, COACHES, LLAMA_RUNTIME } = require('./native-engine.js');
const { hfMirrorOf } = require('./fetch-file.js');
const { audioBuildChoice } = require('./native-engine.js');

const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const ARCHIVE = Buffer.from('an archive of the engine');
const MODEL = Buffer.from('the weights of a model, in a few bytes — enough to be cut in two');
const CATALOG = {
  engine: { version: '1.0.0', builds: { 'win32-x64': { url: 'https://example.test/engine.zip', bytes: ARCHIVE.length, sha256: sha(ARCHIVE), archive: 'engine.zip', exe: 'server.exe', backend: 'vulkan' } } },
  models: { m1: { file: 'm1.gguf', url: 'https://example.test/m1.gguf', bytes: MODEL.length, sha256: sha(MODEL), family: 'fam', mode: 'streaming', options: { 'fam.step': '160' } } },
};

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-native-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** A response whose body arrives in the pieces given. */
const answer = (pieces, status = 200) => new Response(new ReadableStream({
  start(controller) { for (const piece of pieces) controller.enqueue(new Uint8Array(piece)); controller.close(); },
}), { status });

/** A computer: what the network serves, every process started, and whether the port answers. */
function computer({
  platform = 'win32', arch = 'x64', fetch: ownFetch, healthy = true, warmEvent = { type: 'done', text: '' },
  served = { 'https://example.test/engine.zip': ARCHIVE, 'https://example.test/m1.gguf': MODEL },
  catalog = CATALOG, ...deps
} = {}) {
  const world = { requests: [], started: [], changes: [], streamEvents: [], lives: [], windows: [], priorities: [], healthy };
  const fetchIt = ownFetch ?? (async (url, init = {}) => {
    world.requests.push({ url, range: init.headers?.Range });
    const whole = served[url];
    if (!whole) return answer([], 404);
    const from = init.headers?.Range ? Number(/bytes=(\d+)-/.exec(init.headers.Range)[1]) : 0;
    return answer([whole.subarray(from)], from > 0 ? 206 : 200);
  });
  const spawn = (bin, args, options) => {
    const child = new EventEmitter();
    child.pid = 4242;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => { child.killed = true; queueMicrotask(() => child.emit('exit', null)); return true; };
    world.started.push({ bin, args, options, child });
    return child;
  };
  // A recognition of either kind: the first one opened is the warm-up, and is answered.
  const recognition = (list) => (target, onEvent) => {
    const first = world.lives.length + world.windows.length === 0;
    const stream = { target, written: [], ended: false, aborted: false, onEvent, write(pcm) { stream.written.push(pcm); }, end() { stream.ended = true; if (first && warmEvent) queueMicrotask(() => onEvent(warmEvent)); }, abort() { stream.aborted = true; } };
    list.push(stream);
    return stream;
  };
  const live = recognition(world.lives);
  const window = recognition(world.windows);
  const engine = createNativeEngine({
    dir,
    platform,
    arch,
    catalog,
    fetch: fetchIt,
    spawn,
    live,
    window,
    extract: async (archive, into) => { world.extracted = fs.readFileSync(archive); fs.writeFileSync(path.join(into, 'server.exe'), 'exe'); },
    freePort: async () => 45123,
    get: async (port, pathname) => { world.asked = `${port}${pathname}`; return world.healthy ? { status: 200, body: '{"status":"ok"}' } : null; },
    setPriority: (pid, priority) => world.priorities.push([pid, priority]),
    sleep: async () => {},
    onChange: (status) => world.changes.push(status),
    onStream: (event) => world.streamEvents.push(event),
    readyTimeoutMs: 50,
    warmTimeoutMs: 200,
    ...deps,
  });
  return { world, engine };
}

const modelFile = () => path.join(dir, 'models', 'm1.gguf');
const exeFile = () => path.join(dir, 'engine-1.0.0', 'server.exe');

describe('the Windows audio builds', () => {
  const vulkan = CATALOG.engine.builds['win32-x64'];
  const archives = ['cuda', 'cudart'].map((name) => ({
    ...vulkan, archive: `${name}.zip`, url: `https://example.test/${name}.zip`,
  }));
  const cuda = { backend: 'cuda', exe: vulkan.exe, archives, bytes: 2 * ARCHIVE.length };
  const catalog = { ...CATALOG, engine: { version: '1.0.0', builds: { 'win32-x64': { ...vulkan, cuda } } } };
  const served = Object.fromEntries([vulkan, ...archives].map((part) => [part.url, ARCHIVE]));
  served[CATALOG.models.m1.url] = MODEL;
  const card = { memoryMB: 16384, cuda13: true };

  it('counts both pinned archives in one download and starts the CUDA recognizer without voice options', async () => {
    const audio = audioBuildChoice(card, dir);
    const { world, engine } = computer({ catalog, served, audio, hasCudaDevice: async () => true });
    expect(ENGINE.builds['win32-x64'].cuda.bytes).toBe(862292086);
    expect(engine.status().engineBytes).toBe(cuda.bytes);
    await engine.download('m1');
    expect(world.requests.map((r) => r.url)).toEqual([...archives.map((a) => a.url), CATALOG.models.m1.url]);
    const progress = world.changes.map((s) => s.models.m1)
      .filter((m) => ['downloading', 'verifying'].includes(m.state));
    expect(progress.every((m) => m.total === cuda.bytes + MODEL.length)).toBe(true);
    expect(progress.map((m) => m.received)).toEqual(progress.map((m) => m.received).sort((a, b) => a - b));
    expect((await engine.start('m1')).run.state).toBe('ready');
    expect(world.started[0].bin).toBe(path.join(dir, 'engine-1.0.0-cuda', 'server.exe'));
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'models', 'server.json')));
    expect(config.backend).toBe('cuda');
    expect(config.models[0].session_options).toEqual(CATALOG.models.m1.options);
    await engine.stop();
  });

  it.each(['no device', 'early exit'])('serves the same request with Vulkan after %s and remembers it', async (why) => {
    const audio = audioBuildChoice(card, dir, '1.0.0');
    const { engine, world } = computer({
      catalog, served, audio, hasCudaDevice: async () => why !== 'no device',
      get: async () => {
        if (world.started.at(-1).bin.includes('-cuda')) world.started.at(-1).child.emit('exit', 1);
        return { status: 200 };
      },
    });
    await engine.download('m1');
    expect((await engine.start('m1')).run.state).toBe('ready');
    expect(world.started.at(-1).bin).toBe(exeFile());
    expect(world.requests.at(-1).url).toBe(vulkan.url);
    expect(world.requests.filter((r) => r.url === CATALOG.models.m1.url)).toHaveLength(1);
    expect(fs.existsSync(path.join(dir, 'engine-1.0.0-cuda'))).toBe(false);
    await engine.stop();
    const next = computer({ catalog, served, audio: audioBuildChoice(card, dir, '1.0.0') });
    expect((await next.engine.start('m1')).run.state).toBe('ready');
    expect(next.world.requests).toEqual([]);
    expect(next.world.started[0].bin).toBe(exeFile());
    await next.engine.stop();
    expect(audioBuildChoice(card, dir, '1.0.1').cuda).toBe(true);
  });

  it('holds to the build the user chose: Vulkan by choice, CUDA tried again, and nothing remembered as failed', async () => {
    const vulkanChosen = audioBuildChoice(card, dir, '1.0.0', { build: 'vulkan' });
    expect(vulkanChosen.cuda).toBe(false);
    const cudaChosen = audioBuildChoice(card, dir, '1.0.0', { build: 'cuda' });
    expect(cudaChosen.cuda).toBe(true);
    cudaChosen.useVulkan();
    expect(cudaChosen.cuda).toBe(false);
    // A failure under the user's own choice is not written down for the app's: left to it, CUDA is tried.
    expect(audioBuildChoice(card, dir, '1.0.0').cuda).toBe(true);
    expect(audioBuildChoice({ ...card, cuda13: false }, dir, '1.0.0', { build: 'cuda' }).cuda).toBe(false);
  });

  it('keeps this version\'s other build once the user has chosen one, and only the one in use before', async () => {
    fs.mkdirSync(path.join(dir, 'engine-1.0.0-cuda'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'engine-0.9.0'), { recursive: true });
    const held = computer({ catalog, served, audio: audioBuildChoice(card, dir, '1.0.0', { build: 'vulkan' }) });
    await held.engine.download('m1');
    expect(fs.existsSync(path.join(dir, 'engine-1.0.0-cuda'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'engine-0.9.0'))).toBe(false);
    await held.engine.stop();
  });

  it('downloads and unpacks each shared archive once and lets both servers use the fallback', async () => {
    const audio = audioBuildChoice(card, dir);
    const voiceDir = path.join(dir, 'voice');
    const extracted = [];
    const shared = { catalog, served, audio, runtimeRoot: dir, legacyRuntimeRoot: voiceDir,
      extract: async (archive, into) => {
        extracted.push(path.basename(archive));
        fs.writeFileSync(path.join(into, 'server.exe'), 'exe');
      } };
    const asr = computer({ ...shared, hasCudaDevice: async () => false });
    const voice = computer({
      ...shared, dir: voiceDir, hasCudaDevice: () => { throw new Error('CUDA was already rejected'); },
    });
    await Promise.all([asr.engine.download('m1'), voice.engine.download('m1')]);
    await asr.engine.start('m1');
    expect((await voice.engine.start('m1')).run.state).toBe('ready');
    expect(voice.world.started.map((s) => s.bin)).toEqual([exeFile()]);
    expect([...asr.world.requests, ...voice.world.requests].map((r) => r.url).filter((url) => url.endsWith('.zip')))
      .toEqual([...archives.map((a) => a.url), vulkan.url]);
    expect(extracted).toEqual([...archives.map((a) => a.archive), vulkan.archive]);
    await asr.engine.remove('m1');
    expect(voice.engine.status()).toMatchObject({ engine: 'ready', run: { state: 'ready' }, models: { m1: { state: 'downloaded' } } });
    await Promise.all([asr.engine.stop(), voice.engine.stop()]);
  });

  it('finishes the shared install for the voice when the recognizer cancels', async () => {
    const shared = { catalog, served, audio: audioBuildChoice(card, dir), runtimeRoot: dir };
    const asr = computer(shared);
    const voice = computer({ ...shared, dir: path.join(dir, 'voice') });
    const first = asr.engine.download('m1');
    const second = voice.engine.download('m1');
    asr.engine.cancel('m1');
    const [a, b] = await Promise.all([first, second]);
    expect(a.models.m1.state).toBe('absent');
    expect(b.models.m1.state).toBe('downloaded');
    expect(voice.world.requests.map((r) => r.url)).toEqual([CATALOG.models.m1.url]);
    expect(asr.world.requests.map((r) => r.url)).toEqual(archives.map((a) => a.url));
  });

  it.each([true, false])('reuses the complete legacy Vulkan install and removes duplicate copies (ASR installed: %s)', async (asrInstalled) => {
    const voiceDir = path.join(dir, 'native-voice');
    const old = path.join(voiceDir, 'engine-1.0.0');
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, 'server.exe'), 'voice copy');
    if (asrInstalled) {
      fs.mkdirSync(path.dirname(exeFile()));
      fs.writeFileSync(exeFile(), 'ASR copy');
    }
    const voice = computer({ dir: voiceDir, runtimeRoot: dir, legacyRuntimeRoot: voiceDir });
    await voice.engine.updateRuntime();
    expect(fs.readFileSync(exeFile(), 'utf8')).toBe(asrInstalled ? 'ASR copy' : 'voice copy');
    expect(fs.existsSync(old)).toBe(false);
    expect(voice.world.requests).toEqual([]);
  });

  it('starts Vulkan when the fallback marker cannot be written', async () => {
    const profile = path.join(dir, 'not-a-directory');
    fs.writeFileSync(profile, '');
    const audio = audioBuildChoice(card, profile);
    const { engine, world } = computer({ catalog, served, audio, hasCudaDevice: async () => false });
    await engine.download('m1');
    expect((await engine.start('m1')).run.state).toBe('ready');
    expect(world.started[0].bin).toBe(exeFile());
    expect(audio.cuda).toBe(false);
    expect(audioBuildChoice(card, profile).cuda).toBe(true);
    await engine.stop();
  });

  it('keeps CUDA when the user stops a start or the model takes too long to load', async () => {
    const audio = audioBuildChoice(card, dir);
    let begin, finish;
    const polling = new Promise((resolve) => { begin = resolve; });
    const response = new Promise((resolve) => { finish = resolve; });
    const { engine } = computer({
      catalog, served, audio, hasCudaDevice: async () => true,
      get: () => { begin(); return response; },
    });
    await engine.download('m1');
    const start = engine.start('m1');
    await polling;
    await engine.stop();
    finish(null);
    expect((await start).run.state).toBe('stopped');
    expect(audio.cuda).toBe(true);
    expect((await engine.start('m1')).run.state).toBe('failed');
    expect(audio.cuda).toBe(true);
  });
});

describe('a model made of several pinned files', () => {
  const second = { file: 'decoder.onnx', url: 'https://example.test/decoder', bytes: 3, sha256: sha(Buffer.from('two')) };
  const catalog = { ...CATALOG, models: { m1: { ...CATALOG.models.m1, bytes: MODEL.length + 3, files: [CATALOG.models.m1, second] } } };
  const served = { 'https://example.test/engine.zip': ARCHIVE, 'https://example.test/m1.gguf': MODEL, [second.url]: Buffer.from('two') };
  it('is ready only with all parts, keeps progress on one total, and removes every part', async () => {
    const { engine, world } = computer({ catalog, served });
    await engine.download('m1');
    expect(engine.status().models.m1.state).toBe('downloaded');
    expect(world.changes.filter((s) => s.models.m1.state === 'downloading').every((s) => s.models.m1.total === ARCHIVE.length + MODEL.length + 3)).toBe(true);
    fs.rmSync(path.join(dir, 'models', second.file));
    expect(engine.status().models.m1.state).toBe('absent');
    expect((await engine.start('m1')).run.state).toBe('failed');
    world.requests.length = 0;
    await engine.download('m1');
    expect(world.requests.map((r) => r.url)).toEqual([second.url]);
    await engine.remove('m1');
    expect(fs.existsSync(modelFile())).toBe(false);
    expect(fs.existsSync(path.join(dir, 'models', second.file))).toBe(false);
  });
  it('keeps good parts but discards a corrupt part, and retries only what is missing', async () => {
    const { engine, world } = computer({ catalog, served: { ...served, [second.url]: Buffer.from('bad') } });
    expect((await engine.download('m1')).models.m1.state).toBe('failed');
    expect(fs.existsSync(modelFile())).toBe(true);
    expect(fs.existsSync(path.join(dir, 'models', second.file))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'models', `${second.file}.part`))).toBe(false);
    expect(world.requests.map((r) => r.url)).toContain(second.url);
  });
  it('cancels between parts without fetching the next one', async () => {
    let engine;
    const made = computer({ catalog, fetch: async (url) => {
      if (url === CATALOG.models.m1.url) queueMicrotask(() => engine.cancel('m1'));
      return answer([served[url]]);
    } });
    engine = made.engine;
    await engine.download('m1');
    expect(engine.status().models.m1.state).not.toBe('downloaded');
    expect(fs.existsSync(path.join(dir, 'models', second.file))).toBe(false);
  });
});

describe('a model kept from an earlier version of the app', () => {
  it('gets this version’s runtime by itself, fetching nothing else, and the earlier runtime goes', async () => {
    const { world, engine } = computer();
    fs.mkdirSync(path.join(dir, 'models'), { recursive: true });
    fs.writeFileSync(modelFile(), MODEL);
    fs.mkdirSync(path.join(dir, 'engine-0.9.0'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'engine-0.9.0', 'server.exe'), 'old');
    expect(engine.status()).toMatchObject({ engine: 'absent', models: { m1: { state: 'downloaded' } } });
    await engine.updateRuntime();
    expect(world.requests.map((r) => r.url)).toEqual(['https://example.test/engine.zip']);
    expect(engine.status()).toMatchObject({ engine: 'ready', models: { m1: { state: 'downloaded' } } });
    expect(fs.existsSync(exeFile())).toBe(true);
    expect(fs.existsSync(path.join(dir, 'engine-0.9.0'))).toBe(false);
    // Nothing more to do now.
    expect(engine.updateRuntime()).toBeNull();
  });

  it('says the model is kept while the runtime comes for it', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const { engine } = computer({ fetch: async (url) => { await gate; return answer([url.endsWith('.zip') ? ARCHIVE : MODEL]); } });
    fs.mkdirSync(path.join(dir, 'models'), { recursive: true });
    fs.writeFileSync(modelFile(), MODEL);
    const done = engine.updateRuntime();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(engine.status()).toMatchObject({ engine: 'downloading', models: { m1: { state: 'downloading', runtime: true, kept: true } } });
    release();
    await done;
    expect(engine.status().engine).toBe('ready');
  });

  it('is left alone where no model was kept, or the runtime is this version’s', async () => {
    const { world, engine } = computer();
    expect(engine.updateRuntime()).toBeNull();
    expect(world.requests).toEqual([]);
  });

  it('clears an earlier runtime where this version’s was fetched before', async () => {
    const { world, engine } = computer();
    fs.mkdirSync(path.dirname(exeFile()), { recursive: true });
    fs.writeFileSync(exeFile(), 'exe');
    fs.mkdirSync(path.join(dir, 'engine-0.9.0'), { recursive: true });
    expect(engine.updateRuntime()).toBeNull();
    expect(fs.existsSync(path.join(dir, 'engine-0.9.0'))).toBe(false);
    expect(fs.existsSync(exeFile())).toBe(true);
    expect(world.requests).toEqual([]);
  });
});

describe('a download on a drive without room', () => {
  it('is refused before anything is fetched, saying how much room there is and is needed', async () => {
    const fetched = [];
    const engine = createNativeEngine({
      dir, platform: 'win32', arch: 'x64', catalog: CATALOG,
      files: { ...fs, statfsSync: () => ({ bavail: 1024, bsize: 1024 }) },
      fetch: async (url) => { fetched.push(url); throw new Error('nothing is fetched'); },
    });
    const after = await engine.download('m1');
    expect(fetched).toEqual([]);
    expect(after.models.m1).toMatchObject({ state: 'failed', error: expect.stringMatching(/not enough room on the drive: 0\.0 GB free/) });
  });
});

describe('what is fetched', () => {
  it('is fixed by address, size and hash, for the platforms the runtime is published for', () => {
    for (const build of Object.values(ENGINE.builds)) {
      expect(build.url).toMatch(/^https:\/\/github\.com\/0xShug0\/audio\.cpp\/releases\/download\/v[\d.]+\//);
      expect(build.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(build.bytes).toBeGreaterThan(1_000_000);
    }
    expect(Object.keys(ENGINE.builds).sort()).toEqual(['darwin-arm64', 'win32-x64']);
    for (const model of Object.values(MODELS)) {
      // A revision, never a branch: the file behind the address cannot change.
      expect(model.url).toMatch(/^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/[0-9a-f]{40}\//);
      expect(model.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(model.file).toMatch(/^[\w.-]+\.gguf$/);
    }
  });

  it('offers a model only on the systems it names: a system left with none is not offered the runtime either', async () => {
    const nothing = async () => { throw new Error('nothing is fetched'); };
    expect(MODELS['r2t2-q8'].platforms).toEqual(['win32-x64']);
    // A Mac is offered the model that is for every system, and not the one that names Windows alone.
    const mac = createNativeEngine({ dir, platform: 'darwin', arch: 'arm64', fetch: nothing });
    expect(Object.keys(mac.status().models)).toEqual(['cohere-transcribe-2-q8', 'cohere-transcribe-2-nano-q8', 'qwen3-asr-1.7b-q8', 'sensevoice-small-q8', 'qwen3-asr-0.6b-q8', 'nemotron-asr-0.6b-q8']);
    const here = createNativeEngine({ dir, platform: 'win32', arch: 'x64', fetch: nothing });
    expect(here.status()).toMatchObject({ supported: true, models: { 'r2t2-q8': { state: 'absent' }, 'qwen3-asr-1.7b-q8': { state: 'absent' } } });
    // A catalog whose every model names another system leaves this one with nothing to run.
    const only = createNativeEngine({ dir, platform: 'darwin', arch: 'arm64', fetch: nothing, catalog: { engine: ENGINE, models: { 'r2t2-q8': MODELS['r2t2-q8'] } } });
    expect(only.status()).toMatchObject({ supported: false, engine: 'unsupported', models: {} });
  });

  it('says so where the runtime is not published, and fetches nothing there', async () => {
    const { world, engine } = computer({ platform: 'linux' });
    expect(engine.status()).toMatchObject({ supported: false, engine: 'unsupported' });
    await engine.download('m1');
    expect(world.requests).toEqual([]);
  });
});

describe('the tool that unpacks the runtime', () => {
  it('is the system tar by its full path: another tar first on the PATH reads a drive letter as a host', () => {
    expect(systemTar('win32', { SystemRoot: 'D:\\Win' })).toBe('D:\\Win\\System32\\tar.exe');
    expect(systemTar('win32', {})).toBe('C:\\Windows\\System32\\tar.exe');
    expect(systemTar('darwin', {})).toBe('/usr/bin/tar');
  });
});

describe('the translation runtime', () => {
  it('is fixed the same way: the server by its release, each model by a revision of its makers own repository', () => {
    expect(Object.keys(LLAMA.builds).sort()).toEqual(['darwin-arm64', 'win32-x64']);
    for (const build of Object.values(LLAMA.builds)) {
      expect(build.url).toMatch(/^https:\/\/github\.com\/ggml-org\/llama\.cpp\/releases\/download\/b\d+\//);
      expect(build.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(build.exe).toMatch(/llama-server(\.exe)?$/);
    }
    expect(Object.keys(TRANSLATORS)).toEqual(['index-translate-2b', 'hy-mt2-1.8b', 'hy-mt3-1.8b', 'hy-mt2-streamrevise-v4', 'plamo-3-translate-2b', 'plamo-3-translate-0.8b', 'hy-mt1.5-1.8b']);
    for (const model of Object.values(TRANSLATORS)) {
      expect(model.url).toMatch(/^https:\/\/huggingface\.co\/(IndexTeam|tencent|pfnet|febilly)\/[^/]+\/resolve\/[0-9a-f]{40}\//);
      expect(model.url.endsWith(`/${model.file}`)).toBe(true);
      expect(model.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(model.bytes).toBeGreaterThan(500_000_000);
    }
  });

  it('runs the feedback models too, each fixed by a revision, a size and a hash', () => {
    expect(Object.keys(COACHES)).toEqual(['gemma-4-e2b']);
    for (const model of Object.values(COACHES)) {
      expect(model.url).toMatch(/^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/[0-9a-f]{40}\/[\w.-]+\.gguf$/);
      expect(model.url.endsWith(`/${model.file}`)).toBe(true);
      expect(model.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(model.bytes).toBeGreaterThan(500_000_000);
    }
    const engine = createNativeEngine({ dir, platform: 'darwin', arch: 'arm64', catalog: { engine: LLAMA, models: COACHES }, runtime: LLAMA_RUNTIME, fetch: async () => { throw new Error('nothing is fetched'); } });
    expect(engine.status()).toMatchObject({ supported: true, models: { 'gemma-4-e2b': { state: 'absent' } } });
  });

  it('is started on one model by its file, on this computer alone, and warmed by one short answer', async () => {
    const posted = [];
    const { world, engine } = computer();
    const translator = createNativeEngine({
      dir,
      platform: 'win32',
      arch: 'x64',
      catalog: CATALOG,
      runtime: LLAMA_RUNTIME,
      fetch: async (url) => answer([url.endsWith('.zip') ? ARCHIVE : MODEL]),
      spawn: (bin, args, options) => { const child = new EventEmitter(); child.pid = 7; child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => { queueMicrotask(() => child.emit('exit', null)); return true; }; world.started.push({ bin, args, options, child }); return child; },
      extract: async (archive, into) => { fs.writeFileSync(path.join(into, 'server.exe'), 'exe'); },
      freePort: async () => 45200,
      get: async () => ({ status: 200, body: '{"status":"ok"}' }),
      post: async (port, pathname, body, timeoutMs, key) => { posted.push({ port, pathname, body, key }); return { status: 200, body: '{}' }; },
      setPriority: () => {},
      sleep: async () => {},
      env: { PATH: 'C:\\Windows', LLAMA_API_KEY: 'the-persons-own', LLAMA_ARG_CTX_SIZE: '512' },
    });
    void engine;
    await translator.download('m1');
    const status = await translator.start('m1');
    expect(status.run).toMatchObject({ state: 'ready', model: 'm1', port: 45200 });
    // It answers only who has the key of this run — made for it, long, and told to the page with the port.
    expect(status.run.key).toMatch(/^[0-9a-f]{48}$/);
    expect(world.started[0].args).toEqual(['-m', 'm1.gguf', '--host', '127.0.0.1', '--port', '45200', '-ngl', '99', '-c', '4096', '--no-webui', '--no-slots', '--api-key', status.run.key]);
    expect(posted[0].key).toBe(status.run.key);
    // Nothing a person set for a llama.cpp of their own reaches it: their key would be asked of the app.
    expect(world.started[0].options.env).toEqual({ PATH: 'C:\\Windows' });

    expect(world.started[0].options.cwd).toBe(path.join(dir, 'models'));
    // No config file of the other runtime's is written.
    expect(fs.existsSync(path.join(dir, 'models', 'server.json'))).toBe(false);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ port: 45200, pathname: '/v1/chat/completions', body: { max_tokens: 4 } });
    // None is left once it is stopped; another run, another key.
    await translator.stop();
    expect(translator.status().run.key).toBeNull();
    const again = await translator.start('m1');
    expect(again.run.key).toMatch(/^[0-9a-f]{48}$/);
    expect(again.run.key).not.toBe(status.run.key);
    await translator.stop();
  });
});

describe('a reading that says the context back (fork)', () => {
  const hints = ['VRC', '糖豆', '吉庆', '筱筱', '悠米露', 'Nanachiki', 'Jackal', '比翼鸟'];
  const echo = echoOf(hints);

  it('is nothing heard: the list of words to expect, with or without its lead', () => {
    expect(echo('VRC、糖豆、吉庆、筱筱、悠米露、Nanachiki、Jackal、比翼鸟。')).toBe('');
    expect(echo('可能出现的人名和词语：VRC、糖豆、吉庆')).toBe('');
    expect(echo('糖豆，吉庆。')).toBe('');
    expect(echo('jackal, nanachiki')).toBe('');
  });

  it('is nothing heard where a word of the list has a comma in it and comes back in pieces, said over and over (2026-11-05)', () => {
    const theirs = echoOf(['VRC', '糖豆', 'Jackal, ジャカル', '比翼鸟', 'Rizum,リズム', 'Rizum天才', '天才', '我牛逼死了', '我太牛了', '要发财了']);
    expect(theirs('我牛逼死了！我太牛了、要发财了、Jackal, ジャカル、比翼鸟、Rizum,リズム、Rizum天才、天才、我牛逼死了、我太牛了、要发财了、Jackal, ジャカル、比翼鸟、Rizum,リズム、Rizum天才、天才、我牛逼死了、我太牛了、要发财了')).toBe('');
  });

  it('keeps a sentence that names the words, and one word said alone', () => {
    expect(echo('今天和糖豆还有吉庆一起去VRC玩了。')).toBe('今天和糖豆还有吉庆一起去VRC玩了。');
    expect(echo('糖豆。')).toBe('糖豆。');
    expect(echo('糖豆、你好、明天见、走吧')).toBe('糖豆、你好、明天见、走吧');
  });
});

describe('a reading that runs on to its end (fork)', () => {
  it('is kept up to the end of the first time', () => {
    expect(endless('今天天气很好。我们去公园吧我们去公园吧我们去公园吧我们去')).toBe('今天天气很好。我们去公园吧');
    expect(endless('可能出现的人名和词语可能出现的人名和词语可能')).toBe('可能出现的人名和词语');
  });

  it('keeps what is said twice on purpose, and what does not repeat to its end', () => {
    for (const text of ['哈哈哈哈哈哈', '好的好的', '谢谢你谢谢你', '对对对对对对对对', '这个这个可以', '今天和糖豆一起去VRC玩了。']) expect(endless(text)).toBe(text);
  });
});

describe('a reading with hinted words in it (fork)', () => {
  const hints = ['VRC', '糖豆'];
  const seconds = (s) => Buffer.alloc(Math.round(s * 16000) * 2);
  const reader = (answers) => {
    const asked = [];
    const read = (request) => { asked.push(request); const text = answers[request.context ? 'hinted' : 'plain']; return { done: Promise.resolve({ ok: true, text }), abort: () => {} }; };
    return { asked, read };
  };

  it('keeps nothing where read without the hints it heard nothing: the list said back over a sound, however short', async () => {
    for (const plain of ['', '。', 'the']) {
      const noise = reader({ hinted: '糖豆', plain });
      expect((await hintChecked(noise.read, hints)({ context: 'x', pcm: seconds(0.6), sampleRate: 16000 }).done).text).toBe('');
    }
  });

  it('keeps what a mumble was heard as, not the word the hints made of it', async () => {
    const mumble = reader({ hinted: 'インスタンス', plain: '嗯' });
    expect((await hintChecked(mumble.read, ['インスタンス'])({ context: 'x', pcm: seconds(0.7), sampleRate: 16000 }).done).text).toBe('嗯');
    const name = reader({ hinted: 'Rizum', plain: 'リズム' });
    expect((await hintChecked(name.read, ['Rizum'])({ context: 'x', pcm: seconds(0.7), sampleRate: 16000 }).done).text).toBe('Rizum');
  });

  it('is read again without the hints, and that kept where it heard clearly more', async () => {
    const { asked, read } = reader({ hinted: 'The VRC', plain: 'Привет, как у тебя дела сегодня?' });
    const answer = await hintChecked(read, hints)({ context: '可能出现的人名和词语：VRC、糖豆', pcm: seconds(3), sampleRate: 16000 }).done;
    expect(answer.text).toBe('Привет, как у тебя дела сегодня?');
    expect(asked.map((r) => r.context === undefined)).toEqual([false, true]);
  });

  it('keeps a name that was called, short or not', async () => {
    const called = reader({ hinted: '糖豆！', plain: '唐豆！' });
    expect((await hintChecked(called.read, hints)({ context: 'x', pcm: seconds(2), sampleRate: 16000 }).done).text).toBe('糖豆！');
    const short = reader({ hinted: 'VRC', plain: 'VRC.' });
    expect((await hintChecked(short.read, hints)({ context: 'x', pcm: seconds(0.8), sampleRate: 16000 }).done).text).toBe('VRC');
  });

  it('reads a sentence with no hinted word once', async () => {
    const plain = reader({ hinted: '我们去吧', plain: '我们去吧' });
    expect((await hintChecked(plain.read, hints)({ context: 'x', pcm: seconds(3), sampleRate: 16000 }).done).text).toBe('我们去吧');
    expect(plain.asked.length).toBe(1);
  });

  it('says, of each hinted word it keeps, what the plain reading has in its place, for the page to hear', async () => {
    const over = reader({ hinted: 'Nanachiki非常非常恐怖，每天更新几千部。', plain: '那些短剧非常非常恐怖，每天更新几千部。' });
    expect(await hintChecked(over.read, ['Nanachiki'])({ context: 'x', pcm: seconds(3), sampleRate: 16000 }).done)
      .toMatchObject({ text: 'Nanachiki非常非常恐怖，每天更新几千部。', hinted: [{ start: 0, end: 9, plain: '那些短剧' }] });
    // A reading of the word alone, about as long as what was heard: the whole of it.
    const called = reader({ hinted: '糖豆！', plain: '唐豆！' });
    expect((await hintChecked(called.read, hints)({ context: 'x', pcm: seconds(2), sampleRate: 16000 }).done).hinted).toEqual([{ start: 0, end: 3, plain: '唐豆！' }]);
    // No hinted word, nothing said of any.
    const none = reader({ hinted: '我们去吧', plain: '我们去吧' });
    expect(await hintChecked(none.read, hints)({ context: 'x', pcm: seconds(3), sampleRate: 16000 }).done).not.toHaveProperty('hinted');
  });

  it('keeps each hinted word’s place where the text is put right afterwards, and none for a word that went', () => {
    const answer = { ok: true, text: '今天 和 Rizum 去 VRC', hinted: [{ start: 5, end: 10, plain: '里祖姆' }, { start: 13, end: 16, plain: 'VR西' }] };
    expect(tidied(answer, '今天和Rizum去VRC')).toEqual({ ok: true, text: '今天和Rizum去VRC', hinted: [{ start: 3, end: 8, plain: '里祖姆' }, { start: 9, end: 12, plain: 'VR西' }] });
    expect(tidied(answer, '')).toEqual({ ok: true, text: '' });
    expect(tidied(answer, answer.text)).toEqual(answer);
  });

  it('keeps a hinted word in a sentence where the plain reading heard something in its place', async () => {
    const said = reader({ hinted: '今天和糖豆一起去VRC玩了。', plain: '今天和唐斗一起去VR西玩了。' });
    expect((await hintChecked(said.read, hints)({ context: 'x', pcm: seconds(3), sampleRate: 16000 }).done).text).toBe('今天和糖豆一起去VRC玩了。');
    const jackal = reader({ hinted: 'さっきJackalが来た', plain: 'さっきジャッカルが来た' });
    expect((await hintChecked(jackal.read, ['Jackal'])({ context: 'x', pcm: seconds(3), sampleRate: 16000 }).done).text).toBe('さっきJackalが来た');
    expect(said.asked.map((r) => r.context === undefined)).toEqual([false, true]);
  });

  it('takes out a hinted word laid into a sentence over noise: nothing, or far too little, in its place', async () => {
    const crowd = reader({ hinted: 'なんでもこうやってJackal。ああ、誰もいない。', plain: 'なんでもこうやって。ああ、誰もいない。' });
    expect((await hintChecked(crowd.read, ['Jackal', 'Rizum'])({ context: 'x', pcm: seconds(4), sampleRate: 16000 }).done).text).toBe('なんでもこうやって。ああ、誰もいない。');
    const little = reader({ hinted: '我们去VRC吧', plain: '我们去吧' });
    expect((await hintChecked(little.read, hints)({ context: 'x', pcm: seconds(3), sampleRate: 16000 }).done).text).toBe('我们去吧');
    const english = reader({ hinted: 'I think Rizum is right', plain: 'I think it is right' });
    expect((await hintChecked(english.read, ['Rizum'])({ context: 'x', pcm: seconds(3), sampleRate: 16000 }).done).text).toBe('I think is right');
    const kana = reader({ hinted: 'それはJackalだね', plain: 'それはあだね' });
    expect((await hintChecked(kana.read, ['Jackal'])({ context: 'x', pcm: seconds(3), sampleRate: 16000 }).done).text).toBe('それはだね');
  });

  it('keeps the hinted reading where the plain one failed', async () => {
    const read = (request) => ({ done: Promise.resolve(request.context ? { ok: true, text: '我们去VRC吧' } : { ok: false, message: 'busy' }), abort: () => {} });
    expect((await hintChecked(read, hints)({ context: 'x', pcm: seconds(3), sampleRate: 16000 }).done).text).toBe('我们去VRC吧');
  });
});

describe('a download', () => {
  it('fetches the runtime, unpacks it, then the model — each kept only once it hashes right', async () => {
    const { world, engine } = computer();
    expect(engine.status()).toMatchObject({ supported: true, engine: 'absent', models: { m1: { state: 'absent', total: MODEL.length } } });
    const after = await engine.download('m1');
    expect(world.requests.map((r) => r.url)).toEqual(['https://example.test/engine.zip', 'https://example.test/m1.gguf']);
    expect(world.extracted.equals(ARCHIVE)).toBe(true);
    expect(fs.existsSync(path.join(dir, 'engine-1.0.0', 'engine.zip'))).toBe(false);
    expect(fs.readFileSync(modelFile()).equals(MODEL)).toBe(true);
    expect(after).toMatchObject({ engine: 'ready', models: { m1: { state: 'downloaded' } } });
    // It was told on the way: the runtime, then the model, each as it is checked.
    expect(world.changes.some((s) => s.engine === 'downloading')).toBe(true);
    expect(world.changes.some((s) => s.models.m1.state === 'downloading')).toBe(true);
    expect(world.changes.some((s) => s.models.m1.state === 'verifying')).toBe(true);
  });

  it('counts the runtime as the progress of the model it is fetched for, and the others wait (fork)', async () => {
    const { world, engine } = computer();
    await engine.download('m1');
    const seen = world.changes.find((s) => s.engine === 'downloading' && s.models.m1.runtime);
    // One bar for both: the runtime's bytes and then the model's, out of the two together.
    expect(seen.models.m1).toMatchObject({ state: 'downloading', runtime: true, total: ARCHIVE.length + MODEL.length });
    const fetching = world.changes.filter((s) => s.models.m1.state === 'downloading' || s.models.m1.state === 'verifying').map((s) => s.models.m1);
    expect(fetching.every((m) => m.total === ARCHIVE.length + MODEL.length)).toBe(true);
    // It never goes back: the model's bytes are counted on from the runtime's.
    for (let i = 1; i < fetching.length; i++) expect(fetching[i].received).toBeGreaterThanOrEqual(fetching[i - 1].received);
    expect(world.changes.at(-1).models.m1.runtime).toBeUndefined();
    expect(world.changes.at(-1).models.m1.total).toBe(MODEL.length);
  });

  it('counts the model alone where the runtime is already here', async () => {
    const { world, engine } = computer();
    await engine.download('m1');
    await engine.remove('m1');
    world.changes.length = 0;
    await engine.download('m1');
    const fetching = world.changes.filter((s) => s.models.m1.state === 'downloading').map((s) => s.models.m1);
    expect(fetching.length).toBeGreaterThan(0);
    expect(fetching.every((m) => m.total === MODEL.length && !m.runtime)).toBe(true);
  });

  it('goes on from where a stopped one left off', async () => {
    const { world, engine } = computer();
    fs.mkdirSync(path.join(dir, 'models'), { recursive: true });
    fs.writeFileSync(`${modelFile()}.part`, MODEL.subarray(0, 20));
    await engine.download('m1');
    expect(world.requests.find((r) => r.url.endsWith('m1.gguf')).range).toBe('bytes=20-');
    expect(fs.readFileSync(modelFile()).equals(MODEL)).toBe(true);
  });

  it('starts over when the server sends the whole file where a rest was asked for', async () => {
    const fetch = async (url, init = {}) => answer([url.endsWith('.zip') ? ARCHIVE : MODEL], 200);
    const { engine } = computer({ fetch });
    fs.mkdirSync(path.join(dir, 'models'), { recursive: true });
    fs.writeFileSync(`${modelFile()}.part`, MODEL.subarray(0, 20));
    await engine.download('m1');
    expect(fs.readFileSync(modelFile()).equals(MODEL)).toBe(true);
  });

  it('throws away a file that is not the one expected, and says so', async () => {
    const { engine } = computer({ served: { 'https://example.test/engine.zip': ARCHIVE, 'https://example.test/m1.gguf': Buffer.from(MODEL.toString().replace('weights', 'WEIGHTS')) } });
    const after = await engine.download('m1');
    expect(after.models.m1).toMatchObject({ state: 'failed' });
    expect(after.models.m1.error).toMatch(/not the one expected/);
    expect(fs.existsSync(modelFile())).toBe(false);
    expect(fs.existsSync(`${modelFile()}.part`)).toBe(false);
  });

  it('says what the network said when it refuses', async () => {
    const { engine } = computer({ served: { 'https://example.test/engine.zip': ARCHIVE } });
    expect((await engine.download('m1')).models.m1).toMatchObject({ state: 'failed', error: 'example.test: The download answered HTTP 404.' });
  });

  it('can be stopped: nothing failed, and what came stays for the next time', async () => {
    let engine;
    const fetch = async (url, init = {}) => {
      if (url.endsWith('.zip')) return answer([ARCHIVE]);
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(MODEL.subarray(0, 10)));
          init.signal.addEventListener('abort', () => controller.error(Object.assign(new Error('stopped'), { name: 'AbortError' })));
          // Once the first bytes are on disk.
          setTimeout(() => engine.cancel('m1'), 30);
        },
      }), { status: 200 });
    };
    ({ engine } = computer({ fetch }));
    const after = await engine.download('m1');
    expect(after.models.m1).toMatchObject({ state: 'absent', received: 10 });
    expect(fs.readFileSync(`${modelFile()}.part`).equals(MODEL.subarray(0, 10))).toBe(true);
  });

  it('is deleted with whatever was left of it, and its engine stopped first when it runs it', async () => {
    const { world, engine } = computer();
    await engine.download('m1');
    await engine.start('m1');
    const after = await engine.remove('m1');
    expect(world.started[0].child.killed).toBe(true);
    expect(fs.existsSync(modelFile())).toBe(false);
    expect(after).toMatchObject({ models: { m1: { state: 'absent' } }, run: { state: 'stopped', model: null } });
    // The runtime stays: another model would use it.
    expect(fs.existsSync(exeFile())).toBe(true);
  });
});

describe('model versions', () => {
  const repo = 'audio-cpp/audio.cpp-gguf';
  const file = 'family/m1.gguf';
  const url = `https://huggingface.co/${repo}/resolve/pinned/${file}`;
  const mirror = `https://modelscope.cn/models/${repo}/resolve/master/${file}`;
  const latest = Buffer.from('the latest weights');
  const model = { ...CATALOG.models.m1, url, mirror };
  const catalog = { ...CATALOG, models: { m1: model } };

  it.each(['huggingface.co', 'modelscope.cn', 'neither'])('uses the first valid official answer or the pin: %s', async (winner) => {
    const asked = [];
    const hosts = [];
    const { engine } = computer({ catalog, mirrorFirst: () => winner === 'modelscope.cn', fetch: async (source, init) => {
      if (source.endsWith('engine.zip')) return answer([ARCHIVE]);
      if (source.includes('/api/')) {
        const host = new URL(source).host;
        hosts.push(host);
        if (host !== winner) return Response.json({ Data: { Files: [{ Path: 'wrong', Size: 2, Sha256: sha(latest) }] } });
        if (host === 'huggingface.co') {
          expect(init.method).toBe('POST');
          expect(init.body.get('paths')).toBe(file);
          return Response.json([{ path: file, lfs: { size: latest.length, oid: sha(latest) } }]);
        }
        return Response.json({ Data: { Files: [{ Path: file, Size: latest.length, Sha256: sha(latest) }] } });
      }
      asked.push(source);
      return new Response(winner === 'neither' ? MODEL : latest);
    } });
    expect((await engine.download('m1')).models.m1.state).toBe('downloaded');
    expect(hosts.sort()).toEqual(['huggingface.co', 'modelscope.cn']);
    expect(asked).toEqual([winner === 'neither' ? url : winner === 'modelscope.cn' ? mirror : url.replace('/pinned/', '/main/')]);
  });

  it('uses the pinned revision when neither metadata request answers in time', async () => {
    const aborted = [];
    const { engine } = computer({ catalog, mirrorFirst: () => false, fetch: async (source, init) => {
      if (source.endsWith('engine.zip')) return answer([ARCHIVE]);
      if (source.includes('/api/')) return new Promise((_, reject) => init.signal.addEventListener('abort', () => {
        aborted.push(new URL(source).host);
        reject(init.signal.reason);
      }));
      expect(source).toBe(url);
      return answer([MODEL]);
    } });
    expect((await engine.download('m1')).models.m1.state).toBe('downloaded');
    expect(aborted.sort()).toEqual(['huggingface.co', 'modelscope.cn']);
  });

  it.each(['pinned', 'updated', 'corrupt'])('checks the size and digest of each accepted version: %s', async (which) => {
    const body = which === 'pinned' ? MODEL : which === 'updated' ? latest : Buffer.alloc(latest.length);
    const { engine } = computer({ catalog: { ...CATALOG, models: { m1: { ...CATALOG.models.m1,
      accepted: [{ bytes: latest.length, sha256: sha(latest) }] } } }, fetch: async (source) => {
      expect(source).not.toContain('/api/');
      return new Response(source.endsWith('engine.zip') ? ARCHIVE : body);
    } });
    expect((await engine.download('m1')).models.m1.state).toBe(which === 'corrupt' ? 'failed' : 'downloaded');
  });

  it('replaces an old prefix even when the new version accepts its offset', async () => {
    fs.mkdirSync(path.dirname(modelFile()), { recursive: true });
    fs.writeFileSync(`${modelFile()}.part`, 'OLD');
    const { engine, world } = computer();
    expect((await engine.download('m1')).models.m1.state).toBe('downloaded');
    expect(world.requests.filter((r) => r.url.endsWith('m1.gguf')).map((r) => r.range)).toEqual(['bytes=3-', undefined]);
    expect(fs.readFileSync(modelFile())).toEqual(MODEL);
  });
});

describe('a run', () => {
  it('ends a lost device and keeps the failure and the process lifetime on record', async () => {
    let time = 100;
    const lines = [];
    const log = Object.assign(() => {}, { line: (line) => lines.push(line) });
    const { engine, world } = computer({ now: () => time, log, disableCoopmat: () => true,
      engineInfo: { role: 'recognition', runtime: 'audio.cpp', appVersion: '2.1', card: { name: 'RX 9060 XT', driverVersion: '32.1' } } });
    await engine.download('m1');
    await engine.start('m1');
    const stream = engine.openStream({ model: 'm1' });
    const { child } = world.started[0];
    time += 65000;
    child.stderr.emit('data', 'ggml_vulkan: vk::Device::allocateMemory: ErrorDevice');
    child.stderr.emit('data', 'Lost\n');
    expect(child.killed).toBe(true);
    child.emit('exit', null, 'SIGTERM');
    await new Promise(setImmediate);
    expect(engine.status().run).toMatchObject({ state: 'failed', model: 'm1', tail: expect.stringContaining('ErrorDeviceLost') });
    expect(engine.openStream({ model: 'm1' })).toBeNull();
    expect(world.streamEvents).toContainEqual(expect.objectContaining({ id: stream, type: 'error' }));
    expect(world.started).toHaveLength(1);
    expect(lines).toEqual([
      'Engine started: app=2.1 engine=recognition runtime=audio.cpp 1.0.0 vulkan model=m1 file=m1.gguf card=RX 9060 XT driver=32.1 AMD switch=on',
      'Engine ended: engine=recognition code=none signal=SIGTERM duration=65000ms deviceLost=true',
    ]);
  });

  it('runs on the processor alone when told to, with the AMD switch left out', async () => {
    const lines = [];
    const log = Object.assign(() => {}, { line: (line) => lines.push(line) });
    const { engine, world } = computer({ log, disableCoopmat: () => true, processorOnly: async () => true,
      engineInfo: { role: 'recognition', runtime: 'audio.cpp', appVersion: '2.1', card: { name: 'RX 9060 XT', driverVersion: '32.1' } } });
    await engine.download('m1');
    await engine.start('m1');
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'models', 'server.json'), 'utf8'));
    expect(config.backend).toBe('cpu');
    const { args, options } = world.started[0];
    expect(args.slice(-2)).toEqual(['--threads', expect.stringMatching(/^[1-4]$/)]);
    expect(options.env).toMatchObject({ GGML_VK_VISIBLE_DEVICES: '-1', CUDA_VISIBLE_DEVICES: '-1' });
    expect(options.env.GGML_VK_DISABLE_COOPMAT).toBeUndefined();
    expect(lines[0]).toContain('audio.cpp 1.0.0 cpu model=m1');
  });

  it('asks llama.cpp for no layer on the card when it runs on the processor', () => {
    expect(LLAMA_RUNTIME.launch({ model: { file: 'm.gguf' }, port: 1, key: null, threads: 4 }))
      .toEqual(['-m', 'm.gguf', '--host', '127.0.0.1', '--port', '1', '-ngl', '0', '--device', 'none', '-t', '4', '-c', '4096', '--no-webui', '--no-slots']);
  });

  it('refuses a model that is not downloaded, in words', async () => {
    const { world, engine } = computer();
    expect((await engine.start('m1')).run).toMatchObject({ state: 'failed', model: 'm1', tail: 'The model is not downloaded.' });
    expect(world.started).toEqual([]);
  });

  it('starts the runtime in the models\' folder on a port of this computer alone, warms it at a lower priority, and is then ready', async () => {
    const { world, engine } = computer();
    await engine.download('m1');
    world.changes.length = 0;
    const after = await engine.start('m1');
    expect(world.started).toHaveLength(1);
    const { bin, args, options } = world.started[0];
    expect(bin).toBe(exeFile());
    expect(args).toEqual(['--config', 'server.json', '--no-ui', '--threads', '1']);
    expect(options.cwd).toBe(path.join(dir, 'models'));
    // The model is named by its file alone: the folder's own name is never written into the config.
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'models', 'server.json'), 'utf8'))).toEqual({
      host: '127.0.0.1', port: 45123, backend: 'vulkan', device: 0, lazy_load: false,
      models: [{ id: 'm1', family: 'fam', path: 'm1.gguf', task: 'asr', mode: 'streaming', session_options: { 'fam.step': '160' } }],
    });
    expect(world.asked).toBe('45123/health');
    // One short stretch of sound went through before it was called ready.
    expect(world.lives).toHaveLength(1);
    expect(world.lives[0].target).toMatchObject({ port: 45123, model: 'm1', sampleRate: 16000 });
    expect(world.lives[0].written[0].length).toBe(32000);
    expect(world.lives[0].ended).toBe(true);
    expect(world.changes.map((s) => s.run.state)).toEqual(['starting', 'warming', 'ready']);
    expect(world.priorities).toEqual([[4242, os.constants.priority.PRIORITY_BELOW_NORMAL], [4242, os.constants.priority.PRIORITY_NORMAL]]);
    expect(after.run).toMatchObject({ state: 'ready', model: 'm1', port: 45123 });
  });

  it('is started once: asked again for the model it has, it answers what it is doing', async () => {
    const { world, engine } = computer();
    await engine.download('m1');
    await Promise.all([engine.start('m1'), engine.start('m1')]);
    await engine.start('m1');
    expect(world.started).toHaveLength(1);
  });

  it('is ready even when the warm-up did not come back: the first sentence is then the slow one', async () => {
    const { engine } = computer({ warmEvent: { type: 'error', message: 'busy' } });
    await engine.download('m1');
    expect((await engine.start('m1')).run.state).toBe('ready');
  });

  it('fails with the runtime\'s last words when it never answers', async () => {
    let t = 0;
    const { world, engine } = computer({ healthy: false });
    await engine.download('m1');
    const slow = createNativeEngine({
      dir, platform: 'win32', arch: 'x64', catalog: CATALOG,
      spawn: (bin, args, options) => world.started.push({ bin, args, options, child: null }) && Object.assign(new EventEmitter(), { pid: 1, stdout: new EventEmitter(), stderr: new EventEmitter(), kill() { this.emit('exit', 1); } }),
      get: async () => null, freePort: async () => 1, sleep: async () => { t += 1000; }, now: () => t, readyTimeoutMs: 5000, setPriority: () => {},
    });
    const after = await slow.start('m1');
    expect(after.run.state).toBe('failed');
    expect(after.run.tail).toMatch(/did not answer in time/);
  });

  it('escalates a timed-out start if the runtime ignores the first stop', async () => {
    let time = 0;
    const signals = [];
    const { engine } = computer({
      healthy: false, now: () => time, sleep: async () => { time += 1000; }, stopPatienceMs: 5,
      spawn: () => Object.assign(new EventEmitter(), { kill(signal) {
        signals.push(signal);
        if (signal === 'SIGKILL') queueMicrotask(() => this.emit('exit', null, signal));
      } }),
    });
    await engine.download('m1');
    expect((await engine.start('m1')).run.state).toBe('failed');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(signals).toEqual([undefined, 'SIGKILL']);
    expect(engine.status().run.state).toBe('failed');
  });

  it('says so when the runtime goes away by itself, and tells every open recognition', async () => {
    const { world, engine } = computer();
    await engine.download('m1');
    await engine.start('m1');
    const id = engine.openStream({ language: 'ja', sampleRate: 24000 });
    world.started[0].child.stderr.emit('data', 'out of memory\n');
    world.started[0].child.emit('exit', 1);
    expect(engine.status().run).toMatchObject({ state: 'failed', tail: 'out of memory' });
    expect(world.streamEvents).toEqual([{ id, type: 'error', message: 'The recognition engine stopped.' }]);
  });
});

describe('a live recognition', () => {
  it('is opened only on a runtime that is ready, in the language\'s own name, at the rate the sound has', async () => {
    const { world, engine } = computer();
    expect(engine.openStream({ language: 'ja' })).toBeNull();
    await engine.download('m1');
    await engine.start('m1');
    const id = engine.openStream({ language: 'ja-JP', sampleRate: 24000 });
    expect(id).toEqual(expect.any(Number));
    expect(world.lives[1].target).toEqual({ port: 45123, model: 'm1', sampleRate: 24000, language: 'Japanese' });
    // A language it was not taught the name of is left to it to detect.
    engine.openStream({ language: 'th' });
    expect(world.lives[2].target.language).toBeNull();
  });

  it('carries the sound up and the text back under its id, and is forgotten once it is done', async () => {
    const { world, engine } = computer();
    await engine.download('m1');
    await engine.start('m1');
    const id = engine.openStream({ language: 'ja', sampleRate: 24000 });
    const stream = world.lives[1];
    expect(engine.writeStream(id, new Int16Array([1, 2, 3]))).toBe(true);
    expect(stream.written[0].equals(Buffer.from(new Int16Array([1, 2, 3]).buffer))).toBe(true);
    stream.onEvent({ type: 'delta', text: 'こん' });
    stream.onEvent({ type: 'delta', text: 'にちは' });
    engine.endStream(id);
    expect(stream.ended).toBe(true);
    stream.onEvent({ type: 'done', text: 'こんにちは' });
    expect(world.streamEvents).toEqual([{ id, type: 'delta', text: 'こん' }, { id, type: 'delta', text: 'にちは' }, { id, type: 'done', text: 'こんにちは' }]);
    expect(engine.writeStream(id, new Int16Array([4]))).toBe(false);
  });

  it('is dropped with the runtime when that is stopped', async () => {
    const { world, engine } = computer();
    await engine.download('m1');
    await engine.start('m1');
    engine.openStream({ language: 'ja' });
    await engine.stop();
    expect(world.lives[1].aborted).toBe(true);
    expect(engine.status().run).toMatchObject({ state: 'stopped', model: null });
  });

  it('is, for a model that reads a stretch at once, that stretch read as it grows — warmed the same way, and told the language by its code', async () => {
    const catalog = { engine: CATALOG.engine, models: { w1: { file: 'w1.gguf', url: 'https://example.test/w1.gguf', bytes: MODEL.length, sha256: sha(MODEL), family: 'fam2', mode: 'offline', languageAs: 'code' } } };
    const { world, engine } = computer({ catalog, served: { 'https://example.test/engine.zip': ARCHIVE, 'https://example.test/w1.gguf': MODEL } });
    await engine.download('w1');
    await engine.start('w1');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'models', 'server.json'), 'utf8')).models).toEqual([{ id: 'w1', family: 'fam2', path: 'w1.gguf', task: 'asr', mode: 'offline', session_options: {} }]);
    // The warm-up went the way its recognitions go.
    expect(world.lives).toHaveLength(0);
    expect(world.windows).toHaveLength(1);
    expect(world.windows[0].written[0].length).toBe(32000);
    const id = engine.openStream({ language: 'zh-CN', sampleRate: 16000 });
    expect(world.windows[1].target).toMatchObject({ port: 45123, model: 'w1', sampleRate: 16000, language: 'zh' });
    // What it reads meanwhile is passed on, and the recognition goes on: only its end ends it.
    world.windows[1].onEvent({ type: 'partial', text: '你' });
    expect(engine.writeStream(id, new Int16Array([1]))).toBe(true);
    world.windows[1].onEvent({ type: 'done', text: '你好' });
    expect(world.streamEvents).toEqual([{ id, type: 'partial', text: '你' }, { id, type: 'done', text: '你好' }]);
    expect(engine.writeStream(id, new Int16Array([2]))).toBe(false);
  });

  it('has a small model of the same family, read and told the language the same way', () => {
    const { file, url, mirror, bytes, sha256, ...rest } = MODELS['qwen3-asr-0.6b-q8'];
    const { file: f, url: u, mirror: m, bytes: b, sha256: h, ...big } = MODELS['qwen3-asr-1.7b-q8'];
    expect(rest).toEqual(big);
    expect(bytes).toBeLessThan(b / 2);
    expect(url).toMatch(/\/resolve\/[0-9a-f]{40}\/Qwen3-ASR-0\.6B-GGUF\/qwen3-asr-0\.6b-q8_0\.gguf$/);
    expect(file).toBe('qwen3-asr-0.6b-q8_0.gguf');
    expect(sha256).toMatch(/^[0-9a-f]{64}$/);
    expect([f, u, h].every(Boolean)).toBe(true);
  });

  it('has a light model of another family: its makers’ own file, read a stretch at once and whole, told one of five languages by its code', () => {
    expect(MODELS['sensevoice-small-q8']).toEqual({
      file: 'sensevoice-small-q8-audiocpp-v1.gguf',
      url: 'https://huggingface.co/FunAudioLLM/SenseVoiceSmall-GGUF-audiocpp/resolve/5c3fcfe748a8714216bc135476d5863084fddb72/sensevoice-small-q8-audiocpp-v1.gguf',
      bytes: 254211200,
      sha256: '4dedf169f625437fb336f2959674f399819729a765e184128c0e25a6e16ff0ec',
      family: 'sense_asr',
      mode: 'offline',
      requestOptions: { audio_chunk_mode: 'none' },
      languageAs: 'code',
      languages: ['zh', 'yue', 'en', 'ja', 'ko'],
      unspaced: true,
      saysLanguage: true,
    });
    for (const language of ['ja', 'zh-CN', 'zh-TW', 'yue', 'en-GB', 'ko-KR']) expect(modelHears('sensevoice-small-q8', language)).toBe(true);
    // Told another language it would not refuse, and write the speech down as one of its five: it is not offered for it.
    for (const language of ['fr', 'ru', 'th', 'auto', '']) expect(modelHears('sensevoice-small-q8', language)).toBe(false);
    // It is in the order the models are recommended in, before the small Qwen3 it is level with.
    expect(Object.keys(MODELS)).toEqual(['cohere-transcribe-2-q8', 'cohere-transcribe-2-nano-q8', 'r2t2-q8', 'qwen3-asr-1.7b-q8', 'sensevoice-small-q8', 'qwen3-asr-0.6b-q8', 'nemotron-asr-0.6b-q8']);
    const here = createNativeEngine({ dir, platform: 'win32', arch: 'x64', fetch: async () => { throw new Error('nothing is fetched'); } });
    expect(here.status().models['sensevoice-small-q8']).toEqual({ state: 'absent', received: 0, total: 254211200 });
    // For every system the runtime is published for: run on Windows (Vulkan) and on an Apple M2 (Metal).
    expect(MODELS['sensevoice-small-q8'].platforms).toBeUndefined();
    const mac = createNativeEngine({ dir, platform: 'darwin', arch: 'arm64', fetch: async () => { throw new Error('nothing is fetched'); } });
    expect(mac.status().models['sensevoice-small-q8']).toEqual({ state: 'absent', received: 0, total: 254211200 });
  });

  it('tells the runtime, in its config, what such a model is told with every reading — and takes out of its text the spaces it puts inside Japanese', async () => {
    const light = { file: 's1.gguf', url: 'https://example.test/s1.gguf', bytes: MODEL.length, sha256: sha(MODEL), family: 'sense_asr', mode: 'offline', requestOptions: { audio_chunk_mode: 'none' }, languageAs: 'code', languages: ['zh', 'yue', 'en', 'ja', 'ko'], unspaced: true };
    const catalog = { engine: CATALOG.engine, models: { s1: light, w1: { file: 'w1.gguf', url: 'https://example.test/w1.gguf', bytes: MODEL.length, sha256: sha(MODEL), family: 'fam2', mode: 'offline', languageAs: 'code' } } };
    const { world, engine } = computer({ catalog, served: { 'https://example.test/engine.zip': ARCHIVE, 'https://example.test/s1.gguf': MODEL, 'https://example.test/w1.gguf': MODEL } });
    await engine.download('s1');
    await engine.start('s1');
    // Its request options are the server's defaults for the model: every reading is of the whole stretch, with no
    // other model to cut it by. Its session options are none.
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'models', 'server.json'), 'utf8'))).toEqual({
      host: '127.0.0.1', port: 45123, backend: 'vulkan', device: 0, lazy_load: false,
      models: [{ id: 's1', family: 'sense_asr', path: 's1.gguf', task: 'asr', mode: 'offline', session_options: {}, default_request_options: { audio_chunk_mode: 'none' } }],
    });
    // Warmed as its recognitions go, with no language told.
    expect(world.windows).toHaveLength(1);
    expect(world.windows[0].target).toMatchObject({ model: 's1', language: null });
    engine.openStream({ language: 'ja-JP', sampleRate: 16000 });
    expect(world.windows[1].target).toMatchObject({ port: 45123, model: 's1', sampleRate: 16000, language: 'ja' });
    expect(world.windows[1].target.tidy('元 は 金持ち の 息子 でし たが。')).toBe('元は金持ちの息子でしたが。');
    // A model that writes no such spaces is read as it writes.
    await engine.download('w1');
    await engine.start('w1');
    engine.openStream({ language: 'ja', sampleRate: 16000 });
    expect(world.windows.at(-1).target).toMatchObject({ model: 'w1', language: 'ja' });
    expect(world.windows.at(-1).target.tidy).toBeUndefined();
    await engine.stop();
  });

  it('takes out the spaces a model put where the writing has none, and no other', () => {
    // Between two characters of Japanese or Chinese, their marks included, and between one and a figure.
    expect(unspaced('元 は 金持ち の 息子 でし たが、今 は財産 を 使い 尽く して。')).toBe('元は金持ちの息子でしたが、今は財産を使い尽くして。');
    expect(unspaced('今天 天气 很 好 ，我们 去 公园 吧。')).toBe('今天天气很好，我们去公园吧。');
    expect(unspaced('あと 15 秒 で 3 時')).toBe('あと15秒で3時');
    // A full-width space is one too.
    expect(unspaced(`のです 何しろ${String.fromCodePoint(0x3000)}その頃`)).toBe('のです何しろその頃');
    // Korean is written with spaces, and so are Latin words — also inside Japanese.
    expect(unspaced('오늘은 날씨가 좋아요')).toBe('오늘은 날씨가 좋아요');
    expect(unspaced('the weather is nice today')).toBe('the weather is nice today');
    expect(unspaced('VR Chat で 遊ぶ')).toBe('VR Chat で遊ぶ');
    expect(unspaced('Page 15 of 20')).toBe('Page 15 of 20');
    // Nothing to take out leaves the text as it is, and so does taking them out twice.
    expect(unspaced('そうだね。')).toBe('そうだね。');
    expect(unspaced(unspaced('元 は 金持ち'))).toBe('元は金持ち');
    expect(unspaced('')).toBe('');
  });

  it('tells a model that takes a locale the one of its own list: the app\u2019s regional one where it has it, the language\u2019s usual one otherwise', () => {
    expect(MODELS['nemotron-asr-0.6b-q8']).toMatchObject({ family: 'nemotron_asr', mode: 'offline', languageAs: 'locale' });
    expect(languageLocale('ja')).toBe('ja-JP');
    expect(languageLocale('zh-TW')).toBe('zh-CN');
    expect(languageLocale('en-AU')).toBe('en-US');
    expect(languageLocale('en-GB')).toBe('en-GB');
    expect(languageLocale('pt-BR')).toBe('pt-BR');
    expect(languageLocale('pt')).toBe('pt-PT');
    expect(languageLocale('es-419')).toBe('es-US');
    expect(languageLocale('no')).toBe('nb-NO');
    // One it was not taught is not told at all, and it is not offered for it.
    expect(languageLocale('id')).toBeNull();
    expect(languageLocale(null)).toBeNull();
    expect(modelHears('nemotron-asr-0.6b-q8', 'ko-KR')).toBe(true);
    expect(modelHears('nemotron-asr-0.6b-q8', 'id')).toBe(false);
    // Every locale it is told is one of the model's own (audio.cpp's nemotron_asr spec, v0.9.0).
    const known = ['ar-AR', 'bg-BG', 'cs-CZ', 'da-DK', 'de-DE', 'el-GR', 'en-GB', 'en-US', 'es-ES', 'es-US', 'et-EE', 'fi-FI', 'fr-CA', 'fr-FR', 'he-IL', 'hi-IN', 'hr-HR', 'hu-HU', 'it-IT', 'ja-JP', 'ko-KR', 'lt-LT', 'lv-LV', 'mt-MT', 'nb-NO', 'nl-NL', 'nn-NO', 'pl-PL', 'pt-BR', 'pt-PT', 'ro-RO', 'ru-RU', 'sk-SK', 'sl-SI', 'sv-SE', 'th-TH', 'tr-TR', 'uk-UA', 'vi-VN', 'zh-CN'];
    for (const language of [...MODELS['nemotron-asr-0.6b-q8'].languages, 'en-GB', 'es-US', 'es-419', 'es-MX', 'fr-CA', 'pt-BR']) expect(known).toContain(languageLocale(language));
  });

  it('opens a recognition of such a model with that locale', async () => {
    const catalog = { engine: CATALOG.engine, models: { w2: { file: 'w2.gguf', url: 'https://example.test/w2.gguf', bytes: MODEL.length, sha256: sha(MODEL), family: 'fam3', mode: 'offline', languageAs: 'locale' } } };
    const { world, engine } = computer({ catalog, served: { 'https://example.test/engine.zip': ARCHIVE, 'https://example.test/w2.gguf': MODEL } });
    await engine.download('w2');
    await engine.start('w2');
    engine.openStream({ language: 'ja', sampleRate: 24000 });
    expect(world.windows[1].target).toMatchObject({ model: 'w2', sampleRate: 24000, language: 'ja-JP' });
    engine.openStream({ language: 'pt-BR', sampleRate: 16000 });
    expect(world.windows[2].target).toMatchObject({ language: 'pt-BR' });
    await engine.stop();
  });

  it('names the languages the model was taught by name', () => {
    expect(languageName('ja')).toBe('Japanese');
    expect(languageName('zh-CN')).toBe('Chinese');
    expect(languageName('EN_us')).toBe('English');
    expect(languageName('th')).toBeNull();
    expect(languageName('')).toBeNull();
  });
});

describe('the request a live recognition is (a real socket on this computer)', () => {
  /** A runtime's live route: collects what is sent, answers as audio.cpp does. */
  const serve = (respond) => new Promise((resolve) => {
    const seen = { url: '', chunks: [] };
    const server = http.createServer((request, response) => {
      seen.url = request.url;
      respond(request, response, seen);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen }));
  });
  const sse = (event) => `data: ${JSON.stringify(event)}\n\n`;

  it('sends the sound as it comes and reads the text as it is written', async () => {
    const { server, port, seen } = await serve((request, response, got) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      request.on('data', (chunk) => {
        got.chunks.push(chunk);
        // Text while the sound is still coming.
        if (got.chunks.length === 1) response.write(sse({ type: 'transcript.text.delta', delta: 'こん' }));
      });
      request.on('end', () => {
        response.write(sse({ type: 'transcript.text.delta', delta: 'にちは' }));
        response.write(sse({ type: 'transcript.text.done', text: 'こんにちは' }));
        response.end('data: [DONE]\n\n');
      });
    });
    const events = [];
    let wake;
    const first = new Promise((resolve) => { wake = resolve; });
    const done = new Promise((resolve) => {
      const stream = openLive({ port, model: 'r2t2', sampleRate: 24000, language: 'Japanese' }, (event) => {
        events.push(event);
        if (event.type === 'delta' && events.length === 1) wake(stream);
        if (event.type !== 'delta') resolve();
      });
      stream.write(Buffer.from([1, 2, 3, 4]));
    });
    const stream = await first;
    // The first text came back before the sound was over.
    expect(events).toEqual([{ type: 'delta', text: 'こん' }]);
    stream.write(Buffer.from([5, 6]));
    stream.end();
    await done;
    server.close();
    expect(seen.url).toBe('/v1/audio/transcriptions/live?model=r2t2&sample_rate=24000&channels=1&sample_format=s16le&language=Japanese');
    expect(Buffer.concat(seen.chunks).equals(Buffer.from([1, 2, 3, 4, 5, 6]))).toBe(true);
    expect(events).toEqual([{ type: 'delta', text: 'こん' }, { type: 'delta', text: 'にちは' }, { type: 'done', text: 'こんにちは' }]);
  });

  it('says what the runtime refused with', async () => {
    const { server, port } = await serve((request, response) => { request.resume(); response.writeHead(503); response.end('{"error":"model busy"}'); });
    const event = await new Promise((resolve) => { openLive({ port, model: 'r2t2', sampleRate: 16000, language: null }, resolve).end(); });
    server.close();
    expect(event).toEqual({ type: 'error', message: 'The engine answered HTTP 503: {"error":"model busy"}' });
  });

  it('says so when nothing listens there', async () => {
    const event = await new Promise((resolve) => { openLive({ port: 1, model: 'r2t2', sampleRate: 16000, language: null }, resolve).end(); });
    expect(event.type).toBe('error');
  });
});

// Review (REVIEW-native-engine.md): defects found by reading the code, each pinned by a test that fails until it is
// put right. Production code is unchanged.
describe('review: what the code should do and does not yet', () => {
  /** A catalog of two models, so that a start of one can meet a start of the other. */
  const TWO = { engine: CATALOG.engine, models: { ...CATALOG.models, m2: { ...CATALOG.models.m1, file: 'm2.gguf', url: 'https://example.test/m2.gguf' } } };
  const SERVED_TWO = { 'https://example.test/engine.zip': ARCHIVE, 'https://example.test/m1.gguf': MODEL, 'https://example.test/m2.gguf': MODEL };
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  /** An engine on models already downloaded, whose free port is handed out only when the test says so. */
  async function heldAtThePort() {
    const { engine: fetcher } = computer({ catalog: TWO, served: SERVED_TWO });
    await fetcher.download('m1');
    await fetcher.download('m2');
    const world = { started: [], ports: [], streamEvents: [] };
    const engine = createNativeEngine({
      dir, platform: 'win32', arch: 'x64', catalog: TWO,
      spawn: (bin, args, options) => {
        const child = Object.assign(new EventEmitter(), { pid: 100 + world.started.length, stdout: new EventEmitter(), stderr: new EventEmitter() });
        child.kill = () => { child.killed = true; queueMicrotask(() => child.emit('exit', null)); return true; };
        world.started.push({ bin, args, options, child });
        return child;
      },
      freePort: () => new Promise((resolve) => world.ports.push(resolve)),
      get: async () => ({ status: 200, body: '{}' }),
      live: (target, onEvent) => ({ write() {}, end() { queueMicrotask(() => onEvent({ type: 'done', text: '' })); }, abort() {} }),
      setPriority: () => {}, sleep: async () => {},
      onStream: (event) => world.streamEvents.push(event),
    });
    return { world, engine };
  }

  it('does not call a runtime ready that was unpacked only halfway', async () => {
    // The unpacking stops after the program is written and before the libraries beside it are: the app closed, the
    // disk filled, or the system tar refused an entry and exited with an error.
    const { world, engine } = computer();
    const broken = createNativeEngine({
      dir, platform: 'win32', arch: 'x64', catalog: CATALOG,
      fetch: async (url, init = {}) => { world.requests.push({ url, range: init.headers?.Range }); return answer([url.endsWith('.zip') ? ARCHIVE : MODEL]); },
      extract: async (archive, into) => { fs.writeFileSync(path.join(into, 'server.exe'), 'ex'); throw new Error('tar exited with code 1'); },
    });
    void engine;
    const after = await broken.download('m1');
    expect(after.models.m1.state).toBe('failed');
    // The program is on disk, the rest is not: the runtime is not there, and the next download fetches it again.
    expect(after.engine).not.toBe('ready');
    await broken.download('m1');
    expect(world.requests.filter((r) => r.url.endsWith('engine.zip'))).toHaveLength(2);
  });

  it('leaves one runtime running, not two, when another model is started while one is being started', async () => {
    const { world, engine } = await heldAtThePort();
    const first = engine.start('m1');
    await flush();
    const second = engine.start('m2');
    await flush();
    // Both starts are waiting for a port: the second one's stop() found nothing to stop yet.
    expect(world.ports).toHaveLength(2);
    world.ports[0](45001);
    world.ports[1](45002);
    await Promise.all([first, second]);
    const alive = world.started.filter((s) => !s.child.killed);
    expect(alive).toHaveLength(1);
    expect(engine.status().run).toMatchObject({ state: 'ready', model: 'm2' });
    await engine.stop();
    // Nothing is left running once the engine is stopped.
    expect(world.started.filter((s) => !s.child.killed)).toHaveLength(0);
  });

  it('is not started after a stop that was asked for while the start was under way', async () => {
    const { world, engine } = await heldAtThePort();
    const starting = engine.start('m1');
    await flush();
    await engine.stop();
    world.ports[0](45001);
    await starting;
    expect(world.started.filter((s) => !s.child.killed)).toHaveLength(0);
    expect(engine.status().run.state).toBe('stopped');
  });

  it('takes no id for a model that is not one of its own: none of the names every object has', async () => {
    const { world, engine } = computer();
    // `MODELS_[id]` is a plain object's property: `constructor` and `__proto__` are "models" too.
    await engine.download('constructor');
    expect(world.requests).toEqual([]);
    await engine.download('m1');
    await engine.start('m1');
    await engine.start('__proto__').catch(() => {});
    // The runtime that was running is still running.
    expect(world.started[0].child.killed).toBeUndefined();
    expect(engine.status().run).toMatchObject({ state: 'ready', model: 'm1' });
  });

  it('tells an open recognition when the runtime under it is stopped, as it does when the runtime goes away by itself', async () => {
    const { world, engine } = computer();
    await engine.download('m1');
    await engine.start('m1');
    const id = engine.openStream({ language: 'ja', sampleRate: 16000 });
    await engine.stop();
    // Otherwise the page keeps sending sound into nothing, and waits for last words that never come.
    expect(world.streamEvents).toEqual([{ id, type: 'error', message: expect.any(String) }]);
  });
});

describe('a runtime an earlier run of the app left behind', () => {
  const runFile = () => path.join(dir, 'run.json');
  /** An engine that finds this note of an earlier run, on a computer where these processes run these programs. */
  function after(note, images) {
    if (note !== null) fs.writeFileSync(runFile(), typeof note === 'string' ? note : JSON.stringify(note));
    const world = { killed: [], asked: [], started: [] };
    const engine = createNativeEngine({
      dir, platform: 'win32', arch: 'x64', catalog: CATALOG,
      fetch: async (url) => answer([url.endsWith('.zip') ? ARCHIVE : MODEL]),
      extract: async (archive, into) => { fs.writeFileSync(path.join(into, 'server.exe'), 'exe'); },
      spawn: (bin, args, options) => {
        const child = Object.assign(new EventEmitter(), { pid: 900 + world.started.length, stdout: new EventEmitter(), stderr: new EventEmitter() });
        child.kill = () => { child.killed = true; queueMicrotask(() => child.emit('exit', null)); return true; };
        world.started.push({ bin, args, options, child });
        return child;
      },
      freePort: async () => 45300,
      get: async () => ({ status: 200, body: '{}' }),
      live: (target, onEvent) => ({ write() {}, end() { queueMicrotask(() => onEvent({ type: 'done', text: '' })); }, abort() {} }),
      setPriority: () => {}, sleep: async () => {},
      imageOf: async (pid) => { world.asked.push(pid); return images[pid] ?? null; },
      killPid: (pid) => world.killed.push(pid),
    });
    return { world, engine };
  }

  it('is ended when its process still runs this engine\'s program, before another is started', async () => {
    const { world, engine } = after({ pid: 4711 }, { 4711: 'server.exe' });
    await engine.download('m1');
    await engine.start('m1');
    expect(world.killed).toEqual([4711]);
    // The note is now of the runtime this run started.
    expect(JSON.parse(fs.readFileSync(runFile(), 'utf8'))).toEqual({ pid: 900 });
  });

  it('is left alone when that number is another program\'s by now, or nobody\'s', async () => {
    const taken = after({ pid: 4711 }, { 4711: 'notepad.exe' });
    await taken.engine.status();
    await taken.engine.start('m1');
    expect(taken.world.asked).toEqual([4711]);
    expect(taken.world.killed).toEqual([]);
    expect(fs.existsSync(runFile())).toBe(false);
    const gone = after({ pid: 4712 }, {});
    await gone.engine.start('m1');
    expect(gone.world.killed).toEqual([]);
  });

  it('is nothing to do where the note is not one: no process is asked about', async () => {
    for (const note of ['not json', { pid: -1 }, { pid: '4711' }, {}]) {
      const { world, engine } = after(note, { 4711: 'server.exe' });
      await engine.start('m1');
      expect(world.asked).toEqual([]);
      expect(world.killed).toEqual([]);
    }
  });

  it('has its note taken away when it ends, by a stop or by itself', async () => {
    const { world, engine } = after(null, {});
    await engine.download('m1');
    await engine.start('m1');
    expect(fs.existsSync(runFile())).toBe(true);
    await engine.stop();
    expect(fs.existsSync(runFile())).toBe(false);
    await engine.start('m1');
    expect(JSON.parse(fs.readFileSync(runFile(), 'utf8'))).toEqual({ pid: 901 });
    world.started[1].child.emit('exit', 1);
    expect(fs.existsSync(runFile())).toBe(false);
  });
});

describe('starting and stopping, in whatever order they are asked', () => {
  it('waits for the runtime before it to be gone before the next is started', async () => {
    const order = [];
    const engine = createNativeEngine({
      dir, platform: 'win32', arch: 'x64', catalog: CATALOG,
      fetch: async (url) => answer([url.endsWith('.zip') ? ARCHIVE : MODEL]),
      extract: async (archive, into) => { fs.writeFileSync(path.join(into, 'server.exe'), 'exe'); },
      spawn: () => {
        const n = order.filter((line) => line.startsWith('started')).length + 1;
        order.push(`started ${n}`);
        const child = Object.assign(new EventEmitter(), { pid: n, stdout: new EventEmitter(), stderr: new EventEmitter() });
        // It takes a moment to go, as a process holding gigabytes does.
        child.kill = () => { order.push(`told ${n} to end`); setTimeout(() => { order.push(`${n} gone`); child.emit('exit', null); }, 20); return true; };
        return child;
      },
      freePort: async () => 45400,
      get: async () => ({ status: 200, body: '{}' }),
      live: (target, onEvent) => ({ write() {}, end() { queueMicrotask(() => onEvent({ type: 'done', text: '' })); }, abort() {} }),
      setPriority: () => {}, sleep: async () => {},
    });
    await engine.download('m1');
    await engine.start('m1');
    // Stopped and started again at once: the second is not started while the first still holds its memory.
    void engine.stop();
    await engine.start('m1');
    expect(order).toEqual(['started 1', 'told 1 to end', '1 gone', 'started 2']);
    await engine.stop();
    expect(order.at(-1)).toBe('2 gone');
  });

  it('does not wait for ever for a runtime that will not go: it is told again, harder, and left', async () => {
    const told = [];
    const engine = createNativeEngine({
      dir, platform: 'win32', arch: 'x64', catalog: CATALOG, stopPatienceMs: 30,
      fetch: async (url) => answer([url.endsWith('.zip') ? ARCHIVE : MODEL]),
      extract: async (archive, into) => { fs.writeFileSync(path.join(into, 'server.exe'), 'exe'); },
      spawn: () => Object.assign(new EventEmitter(), { pid: 5, stdout: new EventEmitter(), stderr: new EventEmitter(), kill(signal) { told.push(signal ?? 'default'); if (signal === 'SIGKILL') queueMicrotask(() => this.emit('exit', null)); return true; } }),
      freePort: async () => 45401,
      get: async () => ({ status: 200, body: '{}' }),
      live: (target, onEvent) => ({ write() {}, end() { queueMicrotask(() => onEvent({ type: 'done', text: '' })); }, abort() {} }),
      setPriority: () => {}, sleep: async () => {},
    });
    await engine.download('m1');
    await engine.start('m1');
    const status = await engine.stop();
    expect(told).toEqual(['default', 'SIGKILL']);
    expect(status.run.state).toBe('stopped');
  });

  it('gives a recognition only to the model it was asked of', async () => {
    const { engine } = computer();
    await engine.download('m1');
    await engine.start('m1');
    expect(engine.openStream({ language: 'ja', sampleRate: 16000, model: 'another' })).toBeNull();
    expect(engine.openStream({ language: 'ja', sampleRate: 16000, model: 'm1' })).toEqual(expect.any(Number));
    // Asked of no model in particular: the one that is up.
    expect(engine.openStream({ language: 'ja', sampleRate: 16000 })).toEqual(expect.any(Number));
  });

  it('lowers the runtime\'s priority while it loads only where it can be raised again', async () => {
    const win = computer();
    await win.engine.download('m1');
    await win.engine.start('m1');
    expect(win.world.priorities).toHaveLength(2);
    const mac = computer({ platform: 'darwin', arch: 'arm64', catalog: { engine: { version: '1.0.0', builds: { 'darwin-arm64': { ...CATALOG.engine.builds['win32-x64'] } } }, models: CATALOG.models } });
    await mac.engine.download('m1');
    await mac.engine.start('m1');
    expect(mac.engine.status().run.state).toBe('ready');
    // A process that stepped back may not step forward again there: it would hear at a disadvantage for good.
    expect(mac.world.priorities).toEqual([]);
  });
});

describe('a download, once more', () => {
  it('keeps what came of an answer that ended early without saying so, and goes on from it', async () => {
    const requests = [];
    let short = true;
    const engine = createNativeEngine({
      dir, platform: 'win32', arch: 'x64', catalog: CATALOG,
      fetch: async (url, init = {}) => {
        requests.push({ url, range: init.headers?.Range });
        if (url.endsWith('.zip')) return answer([ARCHIVE]);
        const from = init.headers?.Range ? Number(/bytes=(\d+)-/.exec(init.headers.Range)[1]) : 0;
        if (short) { short = false; return answer([MODEL.subarray(0, 10)]); }
        return answer([MODEL.subarray(from)], from > 0 ? 206 : 200);
      },
      extract: async (archive, into) => { fs.writeFileSync(path.join(into, 'server.exe'), 'exe'); },
    });
    // Nobody has to start it again: it asks for the rest itself.
    expect((await engine.download('m1')).models.m1.state).toBe('downloaded');
    expect(fs.readFileSync(modelFile())).toEqual(MODEL);
    expect(requests.filter((r) => r.url.endsWith('m1.gguf')).map((r) => r.range)).toEqual([undefined, 'bytes=10-']);
  });

  describe('from a mirror', () => {
    const MIRRORED = { ...CATALOG, models: { m1: { ...CATALOG.models.m1, mirror: 'https://mirror.test/m1.gguf' } } };
    const serving = (requests, served) => async (url, init = {}) => {
      requests.push({ url, range: init.headers?.Range });
      if (url.endsWith('.zip')) return answer([ARCHIVE]);
      const from = init.headers?.Range ? Number(/bytes=(\d+)-/.exec(init.headers.Range)[1]) : 0;
      return served(url, from, init);
    };
    const extract = async (archive, into) => { fs.writeFileSync(path.join(into, 'server.exe'), 'exe'); };
    const asked = (requests) => requests.filter((r) => r.url.endsWith('m1.gguf')).map((r) => [new URL(r.url).host, r.range]);

    it('asks the mirror where the address does not answer, and keeps what hashes right', async () => {
      const requests = [];
      const engine = createNativeEngine({
        dir, platform: 'win32', arch: 'x64', catalog: MIRRORED, mirrorFirst: () => false, extract,
        fetch: serving(requests, (url, from) => { if (url.startsWith('https://example.test/')) throw new TypeError('fetch failed'); return answer([MODEL.subarray(from)], from > 0 ? 206 : 200); }),
      });
      const after = await engine.download('m1');
      expect(after.models.m1.state).toBe('downloaded');
      expect(fs.readFileSync(modelFile())).toEqual(MODEL);
      expect(asked(requests)).toEqual([['example.test', undefined], ['mirror.test', undefined]]);
    });

    it('goes on at the mirror from what the address brought before it broke off', async () => {
      const requests = [];
      const engine = createNativeEngine({
        dir, platform: 'win32', arch: 'x64', catalog: MIRRORED, mirrorFirst: () => false, extract,
        fetch: serving(requests, (url, from) => (url.startsWith('https://example.test/') ? answer([MODEL.subarray(0, 10)]) : answer([MODEL.subarray(from)], from > 0 ? 206 : 200))),
      });
      const after = await engine.download('m1');
      expect(after.models.m1.state).toBe('downloaded');
      expect(fs.readFileSync(modelFile())).toEqual(MODEL);
      // The address had brought something, so it is asked for the rest; it brings the same ten bytes, and the mirror is asked.
      expect(asked(requests)).toEqual([['example.test', undefined], ['example.test', 'bytes=10-'], ['mirror.test', 'bytes=10-']]);
    });

    it('asks the mirror first where the computer looks to be in mainland China, and the address only if that fails', async () => {
      const requests = [];
      const engine = createNativeEngine({
        dir, platform: 'win32', arch: 'x64', catalog: MIRRORED, mirrorFirst: () => true, extract,
        fetch: serving(requests, (url, from) => answer([MODEL.subarray(from)], from > 0 ? 206 : 200)),
      });
      expect((await engine.download('m1')).models.m1.state).toBe('downloaded');
      expect(asked(requests)).toEqual([['mirror.test', undefined]]);
    });

    it('leaves an address that does not begin to answer, for the mirror', async () => {
      const requests = [];
      const engine = createNativeEngine({
        dir, platform: 'win32', arch: 'x64', catalog: MIRRORED, mirrorFirst: () => false, answerWithinMs: 20, extract,
        fetch: serving(requests, (url, from, init) => (url.startsWith('https://example.test/')
          ? new Promise((resolve, reject) => { /* never answers: only its being given up ends it */ init.signal.addEventListener('abort', () => reject(new Error('given up'))); })
          : answer([MODEL.subarray(from)], from > 0 ? 206 : 200))),
      });
      const after = await engine.download('m1');
      expect(after.models.m1.state).toBe('downloaded');
      expect(asked(requests).map(([host]) => host)).toEqual(['example.test', 'mirror.test']);
    });

    it('says who was asked and what each said when none serves it', async () => {
      const engine = createNativeEngine({
        dir, platform: 'win32', arch: 'x64', catalog: MIRRORED, mirrorFirst: () => false, extract,
        fetch: serving([], () => answer([], 404)),
      });
      const after = await engine.download('m1');
      expect(after.models.m1).toMatchObject({ state: 'failed', error: 'example.test: The download answered HTTP 404. · mirror.test: The download answered HTTP 404.' });
    });

    it('waits longer the second time round for an address that was slow to answer, not dead', async () => {
      const requests = [];
      let asks = 0;
      const engine = createNativeEngine({
        dir, platform: 'win32', arch: 'x64', catalog: CATALOG, answerWithinMs: 40, extract,
        fetch: serving(requests, (url, from, init) => new Promise((resolve, reject) => {
          asks += 1;
          // It takes longer to answer than the first wait allows, and less than the second.
          const late = setTimeout(() => resolve(answer([MODEL.subarray(from)], from > 0 ? 206 : 200)), 70);
          init.signal.addEventListener('abort', () => { clearTimeout(late); reject(new Error('given up')); });
        })),
      });
      expect((await engine.download('m1')).models.m1.state).toBe('downloaded');
      expect(asks).toBe(2);
    });

    it('leaves an answer that begins and then says nothing more, and goes on from what it brought', async () => {
      const requests = [];
      const engine = createNativeEngine({
        dir, platform: 'win32', arch: 'x64', catalog: MIRRORED, mirrorFirst: () => false, answerWithinMs: 20, extract,
        fetch: serving(requests, (url, from) => (url.startsWith('https://example.test/')
          // Ten bytes, and then the line stays open with nothing on it.
          ? new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(MODEL.subarray(from, from + 10))); } }), { status: from > 0 ? 206 : 200 })
          : answer([MODEL.subarray(from)], from > 0 ? 206 : 200))),
      });
      const after = await engine.download('m1');
      expect(after.models.m1.state).toBe('downloaded');
      expect(fs.readFileSync(modelFile())).toEqual(MODEL);
    });

    it('writes down nothing of an answer that is a page, or another file', async () => {
      const requests = [];
      const page = () => new Response('<html>Not here</html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      const other = () => new Response(new Uint8Array(5), { status: 200, headers: { 'content-length': '5' } });
      const engine = createNativeEngine({
        dir, platform: 'win32', arch: 'x64', mirrorFirst: () => true, extract,
        catalog: { ...CATALOG, models: { m1: { ...CATALOG.models.m1, mirror: ['https://page.test/m1.gguf', 'https://other.test/m1.gguf'] } } },
        fetch: serving(requests, (url, from) => (url.startsWith('https://page.test/') ? page() : url.startsWith('https://other.test/') ? other() : answer([MODEL.subarray(from)], from > 0 ? 206 : 200))),
      });
      expect((await engine.download('m1')).models.m1.state).toBe('downloaded');
      // The address was asked for the whole file: nothing of the other two had been kept.
      expect(asked(requests)).toEqual([['page.test', undefined], ['other.test', undefined], ['example.test', undefined]]);
    });

    it('asks relays of GitHub for a runtime published there: first where GitHub is not reached, last elsewhere', async () => {
      const onGitHub = { ...CATALOG, engine: { version: '1.0.0', builds: { 'win32-x64': { ...CATALOG.engine.builds['win32-x64'], url: 'https://github.com/someone/engine/releases/download/v1/engine.zip' } } } };
      const hostsAsked = async (mirrorFirst, down) => {
        const requests = [];
        const engine = createNativeEngine({
          dir: fs.mkdtempSync(path.join(dir, 'relay-')), platform: 'win32', arch: 'x64', catalog: onGitHub, mirrorFirst, extract,
          fetch: async (url, init = {}) => {
            requests.push(url);
            if (down.includes(new URL(url).host)) throw new TypeError('fetch failed');
            return answer([url.endsWith('.zip') ? ARCHIVE : MODEL]);
          },
        });
        expect((await engine.download('m1')).engine).toBe('ready');
        return requests.filter((url) => url.endsWith('.zip'));
      };
      // In mainland China: a relay, the release's own address after it in full.
      expect(await hostsAsked(() => true, [])).toEqual(['https://ghfast.top/https://github.com/someone/engine/releases/download/v1/engine.zip']);
      // A relay that has gone is passed over.
      expect((await hostsAsked(() => true, ['ghfast.top'])).map((url) => new URL(url).host)).toEqual(['ghfast.top', 'gh-proxy.com']);
      // Elsewhere GitHub itself, and the relays only should it fail.
      expect((await hostsAsked(() => false, [])).map((url) => new URL(url).host)).toEqual(['github.com']);
      expect((await hostsAsked(() => false, ['github.com'])).map((url) => new URL(url).host)).toEqual(['github.com', 'ghfast.top']);
    });

    it('asks a public mirror of Hugging Face for a file published there: after its own mirror, before Hugging Face where that is not reached', async () => {
      const onTheHub = { ...CATALOG, models: { m1: { ...CATALOG.models.m1, url: 'https://huggingface.co/someone/model/resolve/0123abc/m1.gguf', mirror: 'https://mirror.test/m1.gguf' } } };
      const requests = [];
      const engine = createNativeEngine({
        dir, platform: 'win32', arch: 'x64', catalog: onTheHub, mirrorFirst: () => true, extract,
        fetch: serving(requests, (url, from) => { if (url.startsWith('https://mirror.test/')) throw new TypeError('fetch failed'); return answer([MODEL.subarray(from)], from > 0 ? 206 : 200); }),
      });
      expect((await engine.download('m1')).models.m1.state).toBe('downloaded');
      expect(requests.filter((r) => r.url.endsWith('m1.gguf')).map((r) => r.url)).toEqual(['https://mirror.test/m1.gguf', 'https://hf-mirror.com/someone/model/resolve/0123abc/m1.gguf']);
    });

    it('gives every model ModelScope keeps its address there, on the same file', () => {
      const every = { ...MODELS, ...TRANSLATORS, ...COACHES };
      const mirrored = Object.values(every).filter((model) => model.mirror);
      expect(mirrored.length).toBe(12);
      for (const model of mirrored) {
        expect(model.mirror).toMatch(/^https:\/\/modelscope\.cn\/models\/[^/]+\/[^/]+\/resolve\/master\//);
        expect(model.mirror.endsWith(`/${model.url.split('/').pop()}`)).toBe(true);
      }
      // R2T2 is published in one place only.
      expect(MODELS['r2t2-q8'].mirror).toBeUndefined();
      // So is SenseVoice-Small's file for this runtime: where Hugging Face is not reached, its public mirror has it.
      expect(MODELS['sensevoice-small-q8'].mirror).toBeUndefined();
      expect(hfMirrorOf(MODELS['sensevoice-small-q8'].url)).toEqual(['https://hf-mirror.com/FunAudioLLM/SenseVoiceSmall-GGUF-audiocpp/resolve/5c3fcfe748a8714216bc135476d5863084fddb72/sensevoice-small-q8-audiocpp-v1.gguf']);
    });
  });

  it('stops an answer that is longer than the file', async () => {
    const engine = createNativeEngine({
      dir, platform: 'win32', arch: 'x64', catalog: CATALOG,
      fetch: async (url) => answer(url.endsWith('.zip') ? [ARCHIVE] : [MODEL, MODEL]),
      extract: async (archive, into) => { fs.writeFileSync(path.join(into, 'server.exe'), 'exe'); },
    });
    const after = await engine.download('m1');
    expect(after.models.m1).toMatchObject({ state: 'failed', error: expect.stringContaining('larger') });
  });

  it('builds nothing on what an unpacking that stopped halfway left, and is ready once one runs to its end', async () => {
    let fails = true;
    const engine = createNativeEngine({
      dir, platform: 'win32', arch: 'x64', catalog: CATALOG,
      fetch: async (url) => answer([url.endsWith('.zip') ? ARCHIVE : MODEL]),
      extract: async (archive, into) => {
        fs.writeFileSync(path.join(into, fails ? 'half.dll' : 'whole.dll'), 'lib');
        fs.writeFileSync(path.join(into, 'server.exe'), 'exe');
        if (fails) { fails = false; throw new Error('tar exited with code 1'); }
      },
    });
    expect((await engine.download('m1')).engine).toBe('absent');
    expect((await engine.download('m1')).engine).toBe('ready');
    expect(fs.readdirSync(path.join(dir, 'engine-1.0.0')).sort()).toEqual(['server.exe', 'whole.dll']);
  });

  it('calls a runtime that was unpacked before this was watched for what it is: ready', async () => {
    // The folder as every version before this one left it: the program, and no mark of any kind.
    fs.mkdirSync(path.join(dir, 'engine-1.0.0'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'engine-1.0.0', 'server.exe'), 'exe');
    const { world, engine } = computer();
    expect(engine.status().engine).toBe('ready');
    await engine.download('m1');
    expect(world.requests.map((r) => r.url)).toEqual(['https://example.test/m1.gguf']);
  });
});

describe('whether a native translator takes a pair (fork)', () => {
  it('is any pair for the model that reads what it is given', () => {
    expect(translatorFits('index-translate-2b', 'ja', 'zh')).toBe(true);
    expect(translatorFits('index-translate-2b', 'sw', 'en')).toBe(true);
    expect(translatorFits('index-translate-2b', 'auto', 'ko')).toBe(true);
  });

  it('is the pair both ways for a model that lists its languages, and no other', () => {
    expect(translatorFits('hy-mt2-1.8b', 'ja', 'zh-CN')).toBe(true);
    expect(translatorFits('hy-mt2-1.8b', 'zh-TW', 'ja')).toBe(true);
    expect(translatorFits('hy-mt2-1.8b', 'auto', 'ja')).toBe(true);
    // Greek is not among the thirty-six.
    expect(translatorFits('hy-mt2-1.8b', 'ja', 'el')).toBe(false);
    expect(translatorFits('hy-mt2-1.8b', 'el', 'ja')).toBe(false);
  });

  it('knows no model by another name', () => {
    expect(translatorFits('a-model-that-is-gone', 'ja', 'zh')).toBe(false);
  });
});
