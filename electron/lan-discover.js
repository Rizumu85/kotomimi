// Fork: finding, on the local network, what this app can use another
// device's models through — a Kotomimi sharing its models, or a server that
// speaks OpenAI's wire (a LocalAI).
//
// A person asked for "the server's address" has no way to know whether the
// one they see is right. So the app looks instead: it asks every address of
// its own network, on the two ports these servers keep by default, for
// `GET /v1/models`, and lists whatever answers like one. Nothing is sent
// but that request, and nothing is asked beyond this computer's own
// network: a network wider than 256 addresses is searched only around this
// computer's own address, and a VPN's or a tunnel's not at all.
//
// A Kotomimi says so in every model it lists (`owned_by`), and gives its
// computer's name in a header. A server that asks for a key is still found:
// it answers 401, and is listed as wanting one.
//
// No Electron import: its tests search a real server on the loopback.
const http = require('http');
const os = require('os');
const dns = require('dns');

/** Where a sharing Kotomimi listens unless told otherwise, and where a LocalAI does. */
const KOTOMIMI_PORT = 8790;
const SERVER_PORT = 8080;
/**
 * Where a phone that lends its recognition engine listens (android/): a port of its own, because a Kotomimi that
 * does not know such a phone would list it as a device with a whole pipeline, and fail when it was chosen.
 */
const PHONE_PORT = 8792;
/** What such a phone says of itself on every answer. */
const NODE_HEADER = 'x-kotomimi-node';
// What kind of device a node is, where it says: `tablet` (the iPad app); a node that does not say is a phone.
const FORM_HEADER = 'x-kotomimi-form';
/** A device on the same network answers in a few milliseconds: this long is for a busy one. */
const PROBE_TIMEOUT_MS = 600;
/** Requests in flight at once. */
const CONCURRENCY = 170;
/** A model list is a few kilobytes: more than this is something else. */
const MAX_LIST_BYTES = 512 * 1024;
/** The header a sharing Kotomimi names its computer in (`lan-server.js`). */
const NAME_HEADER = 'x-kotomimi-name';
/** Set by a Kotomimi whose model list holds the models of a model server on its own computer (`lan-server.js`). */
const INCLUDES_HEADER = 'x-kotomimi-includes';

/** A home or office network's own range. */
const isPrivate = (address) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address);

const toNumber = (address) => address.split('.').reduce((n, part) => n * 256 + Number(part), 0);
const toAddress = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');

/**
 * The addresses to ask, for one of this computer's own: its network's, when
 * that is 256 addresses or fewer, else the 256 around it — without the
 * network's own address and its broadcast address.
 */
function neighbours(address, netmask) {
  const own = toNumber(address);
  const mask = Math.max(toNumber(netmask || '255.255.255.0'), 0xffffff00) >>> 0;
  const base = (own & mask) >>> 0;
  const size = (~mask >>> 0) + 1;
  const out = [];
  for (let i = 1; i < size - 1; i += 1) out.push(toAddress(base + i));
  return out;
}

/**
 * Every address and port to ask. This computer's own addresses are asked
 * too — a server may run beside the app — as the loopback, and only on the
 * ports this app does not listen on itself (`ownPorts`).
 */
function targets(interfaces = os.networkInterfaces(), { ports = [KOTOMIMI_PORT, SERVER_PORT, PHONE_PORT], ownPorts = [] } = {}) {
  const own = new Set();
  const hosts = new Set();
  for (const list of Object.values(interfaces)) {
    for (const entry of list ?? []) {
      if (entry.family !== 'IPv4' || entry.internal || !isPrivate(entry.address)) continue;
      own.add(entry.address);
      for (const host of neighbours(entry.address, entry.netmask)) hosts.add(host);
    }
  }
  const out = [];
  for (const port of ports) {
    if (!ownPorts.includes(port)) out.push({ host: '127.0.0.1', port, self: true });
    for (const host of hosts) if (!own.has(host)) out.push({ host, port, self: false });
  }
  return out;
}

/** A phone lends a handful of text models: more than this in its list is not a phone's list. */
const MOST_TEXT_MODELS = 16;

/**
 * The text models a phone lends (`text` of its model list): what each is for — a translation, grammar feedback, or
 * a voice, with the languages it speaks — its name, and whether its engine is up now (the first request for one that
 * is not waits for it to load). Anything else in the list is left out.
 */
function textModels(value, room = null) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const m of value) {
    if (!m || typeof m.id !== 'string' || !m.id || (m.kind !== 'translate' && m.kind !== 'coach' && m.kind !== 'voice')) continue;
    if (out.some((seen) => seen.id === m.id)) continue;
    const loaded = m.loaded === true;
    const holds = typeof m.holds_mb === 'number' && Number.isFinite(m.holds_mb) ? m.holds_mb : null;
    const languages = m.kind === 'voice' && Array.isArray(m.languages) ? m.languages.filter((l) => typeof l === 'string' && /^[a-z]{2,3}([-_][A-Za-z0-9]{2,8})?$/i.test(l)).slice(0, 40) : [];
    out.push({ id: m.id.slice(0, 80), kind: m.kind, name: typeof m.name === 'string' ? m.name.slice(0, 80) : '', loaded, ...(languages.length ? { languages } : {}), ...(room !== null && holds !== null ? { fits: loaded || holds <= room } : {}) });
    if (out.length >= MOST_TEXT_MODELS) break;
  }
  return out;
}

/**
 * What a phone could give a text model now, in MB: the memory it can have, and what its engines up hold of their
 * own — the recognizer and the text models loaded — which it ends to make room (the phone's `Share.ensure`). Null
 * where it gave none. The same reckoning as `src/lib/lan/discover.ts` `phoneRoom`.
 */
function phoneRoom(list) {
  const available = list && list.memory_mb && list.memory_mb.available;
  if (typeof available !== 'number' || !Number.isFinite(available)) return null;
  const held = (m) => (m && typeof m.holds_mb === 'number' && Number.isFinite(m.holds_mb) && m.holds_mb > 0 ? m.holds_mb : 0);
  const hearing = Array.isArray(list.data) ? list.data.reduce((sum, m) => sum + held(m), 0) : 0;
  const loaded = Array.isArray(list.text) ? list.text.reduce((sum, m) => sum + (m && m.loaded === true ? held(m) : 0), 0) : 0;
  return available + hearing + loaded;
}

/**
 * The recognizers a node has, by id, where it lists them (`hear`, the iPad app): any of them can be asked for by
 * name, where `data` holds only the one it lends unasked. At most eight; a node that lists none has only that one.
 */
function hearing(list) {
  if (!Array.isArray(list)) return [];
  const ids = [];
  for (const m of list) {
    const id = m && typeof m.id === 'string' ? m.id.slice(0, 80) : '';
    if (id && !ids.includes(id)) ids.push(id);
    if (ids.length >= 8) break;
  }
  return ids;
}

/** A computer's name without the network's suffix: a Mac's own name is `<name>.local`. */
const bareName = (name) => String(name).replace(/\.(local|lan|home|localdomain)\.?$/i, '');

/** What an answer to `GET /v1/models` says of the server, or null when it is no such server. */
function readAnswer(status, headers, body) {
  const named = typeof headers[NAME_HEADER] === 'string' ? headers[NAME_HEADER] : '';
  let name = '';
  try {
    name = bareName(decodeURIComponent(named)).slice(0, 80);
  } catch {
    name = '';
  }
  // A Kotomimi that shares the models of a model server on its own computer says so: that server is then not listed apart.
  const includes = headers[INCLUDES_HEADER] === 'model-server';
  // A phone whose owner set an access key still says what it is (android/ 0.9.1 on): it is listed as a phone that wants one.
  const tablet = headers[FORM_HEADER] === 'tablet' ? { tablet: true } : {};
  if ((status === 401 || status === 403) && headers[NODE_HEADER] === 'engine') return { kind: 'phone', name, models: 0, needsKey: true, includes: false, ...tablet };
  if (status === 401 || status === 403) return { kind: named ? 'kotomimi' : 'server', name, models: 0, needsKey: true, includes: false };
  if (status !== 200) return null;
  let list;
  try {
    list = JSON.parse(body);
  } catch {
    return null;
  }
  if (!list || !Array.isArray(list.data)) return null;
  const models = list.data.filter((m) => m && typeof m.id === 'string');
  // A phone lends the model it has loaded, to recognize speech with, and (0.8.0 on) text models besides, listed
  // apart under `text` so that a desktop that reads only `data` never takes one for a recognizer. A phone that lends
  // text models alone has an empty `data`: it is still a device to choose, for the stages those models run.
  if (headers[NODE_HEADER] === 'engine') {
    const text = textModels(list.text, phoneRoom(list));
    const hears = hearing(list.hear);
    if (!models.length && !text.length) return null;
    return {
      kind: 'phone', name, models: models.length + text.length, needsKey: false, includes: false, ...tablet,
      ...(models.length ? { model: String(models[0].id).slice(0, 80) } : {}),
      ...(text.length ? { text } : {}),
      ...(hears.length > 1 ? { hears } : {}),
    };
  }
  const kotomimi = models.some((m) => m.owned_by === 'kotomimi');
  // A sharing Kotomimi lists its pipeline first, which is no model of its own to count.
  return { kind: kotomimi ? 'kotomimi' : 'server', name, models: kotomimi ? Math.max(models.length - 1, 0) : models.length, needsKey: false, includes: kotomimi && includes };
}

/** One GET. Resolves with the answer, or null when there was none in time: never rejects. */
function get(host, port, path, timeoutMs, key) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      request.destroy();
      resolve(value);
    };
    const request = http.get({ host, port, path, agent: false, headers: { Accept: 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) } }, (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_LIST_BYTES) finish(null);
        else chunks.push(chunk);
      });
      response.on('end', () => finish({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', () => finish(null));
    });
    const timer = setTimeout(() => finish(null), timeoutMs);
    request.on('error', () => finish(null));
  });
}

/** Asks one address. Resolves with what is there, or null. */
async function probe({ host, port, self }, timeoutMs = PROBE_TIMEOUT_MS, keys = {}) {
  // A phone given a key here is asked with it (`src/lib/lan/phoneKeys.ts`); every other address without one.
  const answer = await get(host, port, '/v1/models', timeoutMs, keys[`${host}:${port}`]);
  const found = answer && readAnswer(answer.status, answer.headers, answer.body);
  return found ? { address: `${host}:${port}`, host, port, self, ...found } : null;
}

/**
 * What a server that is no Kotomimi is, where it can be told: a LocalAI
 * answers `GET /version` with its version, which no other server of this
 * wire does. Blank for anything else.
 */
async function productOf({ host, port }, timeoutMs = PROBE_TIMEOUT_MS) {
  const answer = await get(host, port, '/version', timeoutMs);
  if (!answer || answer.status !== 200) return '';
  try {
    return typeof JSON.parse(answer.body)?.version === 'string' ? 'LocalAI' : '';
  } catch {
    return '';
  }
}

/** A computer's name for an address, where the network knows one: asked briefly, and never waited for long. */
function nameOf(host, reverse = dns.promises.reverse, waitMs = 400) {
  return Promise.race([
    reverse(host).then((names) => bareName(names?.[0] ?? ''), () => ''),
    new Promise((resolve) => setTimeout(() => resolve(''), waitMs)),
  ]);
}

/** What of everything that answered is listed. */
function shown(found) {
  // A Kotomimi that shares its computer's model server speaks for it: that computer is listed once, by its Kotomimi.
  const spokenFor = new Set(found.filter((s) => s.kind === 'kotomimi' && s.includes && !s.self).map((s) => s.host));
  // A Kotomimi on this very computer — a second copy of the app — is no other device: "this computer" is the choice for it.
  return found.filter((s) => !(s.self && s.kind === 'kotomimi') && !(s.kind === 'server' && spokenFor.has(s.host)));
}

/**
 * Everything found, Kotomimis first, then by address. `ownPorts` are the
 * ports this app listens on now: it is not shown itself.
 */
async function discoverServers({ interfaces, ports, ownPorts = [], timeoutMs = PROBE_TIMEOUT_MS, concurrency = CONCURRENCY, reverse, keys = {} } = {}) {
  const queue = targets(interfaces, { ports, ownPorts });
  const found = [];
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const answer = await probe(next, timeoutMs, keys);
      if (answer) found.push(answer);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  const others = shown(found);
  await Promise.all(others.map(async (s) => {
    // A server that did not name itself: the network may know its computer's name, and the server what it is.
    const [name, product] = await Promise.all([
      s.name || s.self ? s.name : nameOf(s.host, reverse),
      s.kind === 'server' ? productOf(s, timeoutMs) : '',
    ]);
    s.name = name;
    s.product = product;
  }));
  const order = (s) => `${s.kind === 'kotomimi' ? 0 : s.kind === 'phone' ? 1 : 2}${s.self ? 0 : 1}${toNumber(s.host).toString().padStart(10, '0')}${String(s.port).padStart(5, '0')}`;
  return others.sort((a, b) => order(a).localeCompare(order(b))).map(({ address, kind, name, product, models, needsKey, self, model, text, tablet, hears }) => ({ address, kind, name, product, models, needsKey, self, ...(model ? { model } : {}), ...(text ? { text } : {}), ...(tablet ? { tablet } : {}), ...(hears ? { hears } : {}) }));
}

module.exports = { discoverServers, targets, neighbours, readAnswer, textModels, probe, productOf, nameOf, shown, KOTOMIMI_PORT, SERVER_PORT, PHONE_PORT, NAME_HEADER, INCLUDES_HEADER, NODE_HEADER, FORM_HEADER };
