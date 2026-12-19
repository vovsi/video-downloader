// Captures stream requests (HLS/DASH/MP4) per tab and hands downloads to the
// native host, which runs yt-dlp.

const HOST_NAME = 'com.ovsi.video_downloader';
const MAX_STREAMS_PER_TAB = 30;
// A stream captured this long before the player's labels changed is stale.
const LABELS_TOLERANCE_MS = 1500;

const STREAM_RE = /\.(m3u8|mpd)(?:[?#]|$)|\.(mp4|webm|mkv|mov|m4v)(?:[?#]|$)/i;
const SEGMENT_RE = /:hls:seg|[/_-]seg(?:ment)?-?\d+|\/init\.mp4|\.ts(?:[?#]|$)|\.m4s(?:[?#]|$)/i;
const FORWARDED_HEADERS = ['referer', 'origin', 'user-agent'];

const FORMATS = {
  best: 'bv*+ba/b',
  1080: 'bv*[height<=1080]+ba/b[height<=1080]/b',
  720: 'bv*[height<=720]+ba/b[height<=720]/b',
  480: 'bv*[height<=480]+ba/b[height<=480]/b',
  audio: 'ba/b',
};

const DEFAULT_SETTINGS = { outDir: '', quality: 'best', cookiesFromBrowser: '', concurrentFragments: 8 };

// ---------- state (mirrored to storage.session: the service worker can be stopped any time) ----------

let state = { tabs: {}, jobs: {} };
const ready = chrome.storage.session.get('state').then((r) => {
  if (r.state) state = r.state;
});
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => chrome.storage.session.set({ state }), 200);
}

function tabState(tabId) {
  if (!state.tabs[tabId]) state.tabs[tabId] = { streams: [], frames: {}, title: '', pageUrl: '' };
  return state.tabs[tabId];
}

function streamDir(url) {
  return url.split('?')[0].replace(/[^/]*$/, '');
}

// ---------- stream capture ----------

chrome.webRequest.onSendHeaders.addListener(
  (d) => {
    if (d.tabId < 0 || !STREAM_RE.test(d.url) || SEGMENT_RE.test(d.url)) return;
    ready.then(() => captureStream(d));
  },
  { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'other'] },
  ['requestHeaders', 'extraHeaders'],
);

function captureStream(d) {
  const tab = tabState(d.tabId);
  const kind = /\.m3u8/i.test(d.url) ? 'hls' : /\.mpd/i.test(d.url) ? 'dash' : 'file';
  const last = tab.streams[tab.streams.length - 1];

  if (tab.streams.some((s) => s.url === d.url)) return;
  // A master playlist is requested first, its variant playlists from the same dir right after.
  if (last && kind === 'hls' && last.kind === 'hls' && streamDir(last.url) === streamDir(d.url) && d.timeStamp - last.time < 10000) return;

  const headers = {};
  for (const h of d.requestHeaders || []) {
    const name = h.name.toLowerCase();
    if (FORWARDED_HEADERS.includes(name)) headers[h.name] = h.value;
  }
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'referer') && d.documentUrl) headers.Referer = d.documentUrl;

  const frame = tab.frames[d.frameId];
  tab.streams.push({
    url: d.url,
    kind,
    frameId: d.frameId,
    headers,
    time: d.timeStamp,
    labels: frame ? frame.labels : [],
  });
  if (tab.streams.length > MAX_STREAMS_PER_TAB) tab.streams.shift();
  save();
  notifyFrames(d.tabId, { type: 'streamsChanged', count: tab.streams.length });
}

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading' && info.url) {
    ready.then(() => {
      delete state.tabs[tabId];
      save();
    });
  }
});
chrome.tabs.onRemoved.addListener((tabId) => {
  ready.then(() => {
    delete state.tabs[tabId];
    save();
  });
});

function notifyFrames(tabId, msg, frameId) {
  const opts = frameId === undefined ? {} : { frameId };
  chrome.tabs.sendMessage(tabId, msg, opts).catch(() => {});
}

// ---------- naming ----------

function cleanTitle(title) {
  return (title || '')
    .replace(/\s*\(\s*\d+(\s*-\s*\d+)?\s*(сезон|сезони|season)[^)]*\)/gi, '')
    .replace(/\s*(смотреть|дивитися|дивитись|watch)(\s.*)?$/i, '')
    .trim();
}

function describeLabels(labels) {
  let season = null;
  let episode = null;
  const rest = [];
  for (const raw of labels || []) {
    const text = raw.trim();
    const num = (text.match(/\d+/) || [])[0];
    if (num && /сезон|season/i.test(text)) season = num;
    else if (num && /сери|серія|епізод|episode|эпизод/i.test(text)) episode = num;
    else if (text) rest.push(text);
  }
  const pad = (n) => String(n).padStart(2, '0');
  let se = '';
  if (season) se += 'S' + pad(season);
  if (episode) se += 'E' + pad(episode);
  return { se, extra: rest.join(', ') };
}

function buildFilename(tab, labels) {
  const { se, extra } = describeLabels(labels);
  const parts = [cleanTitle(tab.title) || 'video'];
  if (se) parts.push(se);
  if (extra) parts.push(`[${extra}]`);
  return parts.join(' ');
}

// ---------- native host ----------

let port = null;
const pendingPings = [];

function getPort() {
  if (port) return port;
  port = chrome.runtime.connectNative(HOST_NAME);
  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError ? chrome.runtime.lastError.message : 'native host disconnected';
    port = null;
    while (pendingPings.length) pendingPings.shift()({ ok: false, error: err });
    for (const job of Object.values(state.jobs)) {
      if (job.status === 'running') updateJob(job.id, { status: 'error', error: err });
    }
  });
  return port;
}

function onHostMessage(msg) {
  ready.then(() => {
    if (msg.event === 'pong') {
      while (pendingPings.length) pendingPings.shift()({ ok: true, version: msg.version, ytdlp: msg.ytdlp });
      return;
    }
    if (!state.jobs[msg.id]) return;
    if (msg.event === 'progress') {
      updateJob(msg.id, { percent: msg.percent, speed: msg.speed, eta: msg.eta });
    } else if (msg.event === 'done') {
      updateJob(msg.id, { status: 'done', percent: 100, path: msg.path });
      notify(state.jobs[msg.id], 'Скачано');
    } else if (msg.event === 'error') {
      const cancelled = msg.message === 'cancelled';
      updateJob(msg.id, { status: cancelled ? 'cancelled' : 'error', error: cancelled ? '' : msg.message });
      if (!cancelled) notify(state.jobs[msg.id], 'Ошибка');
    }
  });
}

function ping() {
  return new Promise((resolve) => {
    pendingPings.push(resolve);
    try {
      getPort().postMessage({ cmd: 'ping' });
    } catch (e) {
      pendingPings.pop();
      resolve({ ok: false, error: e.message });
    }
  });
}

function updateJob(id, patch) {
  const job = Object.assign(state.jobs[id], patch);
  save();
  updateBadge();
  chrome.runtime.sendMessage({ type: 'jobUpdated', job }).catch(() => {});
  if (job.tabId !== undefined && state.tabs[job.tabId]) notifyFrames(job.tabId, { type: 'jobUpdated', job }, job.frameId);
}

function updateBadge() {
  const active = Object.values(state.jobs).filter((j) => j.status === 'running');
  let text = '';
  if (active.length === 1 && active[0].percent != null) text = Math.floor(active[0].percent) + '%';
  else if (active.length) text = String(active.length);
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color: '#2563eb' });
}

function notify(job, title) {
  chrome.notifications.create(job.id, {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title,
    message: job.status === 'error' ? `${job.filename}\n${job.error}`.slice(0, 300) : job.filename,
  });
}
chrome.notifications.onClicked.addListener((id) => {
  ready.then(() => {
    const job = state.jobs[id];
    if (job && job.path) getPort().postMessage({ cmd: 'reveal', path: job.path });
  });
});

async function startDownload({ tabId, frameId, url, headers, filename }) {
  const settings = Object.assign({}, DEFAULT_SETTINGS, await chrome.storage.sync.get(Object.keys(DEFAULT_SETTINGS)));
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  state.jobs[id] = { id, tabId, frameId, url, filename, status: 'running', percent: null, speed: '', eta: '', created: Date.now() };
  try {
    getPort().postMessage({
      cmd: 'download',
      id,
      url,
      headers,
      filename,
      outDir: settings.outDir,
      format: FORMATS[settings.quality] || FORMATS.best,
      cookiesFromBrowser: settings.cookiesFromBrowser,
      concurrentFragments: settings.concurrentFragments,
    });
  } catch (e) {
    state.jobs[id].status = 'error';
    state.jobs[id].error = e.message;
  }
  updateJob(id, {});
  return state.jobs[id];
}

// Picks the stream that matches what the player in `frameId` currently shows.
function pickStream(tab, frameId, labels) {
  const fromFrame = tab.streams.filter((s) => s.frameId === frameId);
  const candidates = fromFrame.length ? fromFrame : tab.streams;
  const stream = candidates[candidates.length - 1];
  if (!stream) return { error: 'Видеопоток не найден. Запустите видео в плеере на пару секунд и повторите.' };

  const frame = tab.frames[frameId];
  if (labels && labels.length && frame && frame.changedAt && stream.time < frame.changedAt - LABELS_TOLERANCE_MS) {
    return { error: 'Плеер ещё не загрузил выбранную версию. Нажмите Play на секунду и повторите.' };
  }
  return { stream };
}

// ---------- messages ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  ready.then(() => handleMessage(msg, sender)).then(sendResponse, (e) => sendResponse({ error: e.message }));
  return true;
});

async function handleMessage(msg, sender) {
  const tabId = msg.tabId ?? sender.tab?.id;
  const frameId = msg.frameId ?? sender.frameId ?? 0;

  switch (msg.type) {
    case 'pageInfo': {
      const tab = tabState(tabId);
      if (frameId === 0) {
        tab.title = msg.title;
        tab.pageUrl = msg.url;
        save();
      }
      return {};
    }
    case 'labels': {
      const tab = tabState(tabId);
      const prev = tab.frames[frameId];
      const key = JSON.stringify(msg.labels);
      if (!prev || prev.key !== key) {
        tab.frames[frameId] = { labels: msg.labels, key, changedAt: msg.changedAt || Date.now() };
        save();
      }
      return {};
    }
    case 'download': {
      const tab = tabState(tabId);
      const labels = msg.labels ?? tab.frames[frameId]?.labels ?? [];
      let stream;
      if (msg.streamUrl) {
        stream = tab.streams.find((s) => s.url === msg.streamUrl);
      } else {
        const picked = pickStream(tab, frameId, labels);
        if (picked.error) return { error: picked.error };
        stream = picked.stream;
      }
      if (!stream) return { error: 'Поток не найден' };
      const job = await startDownload({
        tabId,
        frameId,
        url: stream.url,
        headers: stream.headers,
        filename: buildFilename(tab, labels.length ? labels : stream.labels),
      });
      return { job };
    }
    case 'downloadPage': {
      // For sites yt-dlp supports directly (YouTube, Vimeo, ...).
      const tab = tabState(tabId);
      const job = await startDownload({
        tabId,
        frameId: 0,
        url: msg.url || tab.pageUrl,
        headers: {},
        filename: cleanTitle(tab.title) || 'video',
      });
      return { job };
    }
    case 'getTabInfo': {
      const tab = state.tabs[tabId] || { streams: [], frames: {}, title: '' };
      const labelsFrame = Object.values(tab.frames).find((f) => f.labels.length);
      const labels = labelsFrame ? labelsFrame.labels : [];
      return {
        streams: tab.streams.slice().reverse(),
        labels,
        filename: buildFilename(tab, labels),
        pageUrl: tab.pageUrl,
      };
    }
    case 'getJobs':
      return { jobs: Object.values(state.jobs).sort((a, b) => b.created - a.created) };
    case 'cancel':
      if (port) port.postMessage({ cmd: 'cancel', id: msg.id });
      return {};
    case 'reveal':
      getPort().postMessage({ cmd: 'reveal', path: msg.path });
      return {};
    case 'clearJobs':
      for (const [id, job] of Object.entries(state.jobs)) if (job.status !== 'running') delete state.jobs[id];
      save();
      updateBadge();
      return {};
    case 'ping':
      return ping();
    default:
      return { error: 'unknown message' };
  }
}
