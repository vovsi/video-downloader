const $ = (id) => document.getElementById(id);
const SETTINGS = { outDir: '', quality: 'best', cookiesFromBrowser: '', concurrentFragments: 8 };
let tabId = null;
let info = null;

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab.id;

  chrome.runtime.sendMessage({ type: 'ping' }).then((r) => {
    $('host').className = r && r.ok ? 'ok' : 'bad';
    $('host').textContent = r && r.ok ? `host ok · yt-dlp ${r.ytdlp || 'не найден'}` : 'host не установлен';
    if (!(r && r.ok)) $('host').title = (r && r.error) || '';
  });

  await refreshTab();
  await refreshJobs();
  await loadSettings();
}

async function refreshTab() {
  info = await chrome.runtime.sendMessage({ type: 'getTabInfo', tabId });
  $('name').textContent = info.filename;
  $('streamCount').textContent = info.streams.length;
  $('dlSelected').disabled = !info.streams.length;
  $('streams').innerHTML = info.streams
    .map(
      (s, i) => `<li>
        <div class="row between"><span class="muted">${esc(s.kind)} · ${esc((s.labels || []).join(' / ') || '—')}</span>
        <button class="link" data-i="${i}">скачать</button></div>
        <div class="url">${esc(s.url.length > 160 ? s.url.slice(0, 160) + '…' : s.url)}</div>
      </li>`,
    )
    .join('');
}

function renderJob(j) {
  const pct = j.percent != null ? j.percent.toFixed(1) + '%' : '';
  const status =
    j.status === 'running' ? `${pct} ${j.speed || ''} ${j.eta ? '· ' + j.eta : ''}` :
    j.status === 'done' ? 'готово' :
    j.status === 'cancelled' ? 'отменено' : 'ошибка';
  const actions =
    j.status === 'running' ? `<button class="link" data-cancel="${j.id}">отмена</button>` :
    j.status === 'done' ? `<button class="link" data-reveal="${esc(j.path || '')}">показать</button>` : '';
  return `<li id="job-${j.id}">
    <div class="row between"><span>${esc(j.filename)}</span>${actions}</div>
    ${j.status === 'running' ? `<div class="bar"><div style="width:${j.percent || 0}%"></div></div>` : ''}
    <div class="muted">${esc(status)}</div>
    ${j.error ? `<div class="err">${esc(j.error)}</div>` : ''}
  </li>`;
}

async function refreshJobs() {
  const { jobs } = await chrome.runtime.sendMessage({ type: 'getJobs' });
  $('jobs').innerHTML = jobs.length ? jobs.map(renderJob).join('') : '<li class="muted">пусто</li>';
}

async function loadSettings() {
  const s = Object.assign({}, SETTINGS, await chrome.storage.sync.get(Object.keys(SETTINGS)));
  for (const key of Object.keys(SETTINGS)) {
    $(key).value = s[key];
    $(key).addEventListener('change', () => {
      const v = key === 'concurrentFragments' ? Math.max(1, Math.min(32, +$(key).value || 8)) : $(key).value.trim();
      chrome.storage.sync.set({ [key]: v });
    });
  }
}

async function download(msg) {
  const res = await chrome.runtime.sendMessage({ tabId, ...msg });
  if (res && res.error) alert(res.error);
  refreshJobs();
}

$('dlSelected').addEventListener('click', () =>
  download({ type: 'download', streamUrl: info.streams[0].url, labels: info.labels }),
);
$('dlPage').addEventListener('click', () => download({ type: 'downloadPage' }));
$('clear').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'clearJobs' });
  refreshJobs();
});

$('streams').addEventListener('click', (e) => {
  const i = e.target.dataset.i;
  if (i === undefined) return;
  const s = info.streams[+i];
  download({ type: 'download', streamUrl: s.url, labels: s.labels });
});

$('jobs').addEventListener('click', (e) => {
  if (e.target.dataset.cancel) chrome.runtime.sendMessage({ type: 'cancel', id: e.target.dataset.cancel });
  if (e.target.dataset.reveal !== undefined) chrome.runtime.sendMessage({ type: 'reveal', path: e.target.dataset.reveal });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type !== 'jobUpdated') return;
  const el = document.getElementById('job-' + msg.job.id);
  if (el) el.outerHTML = renderJob(msg.job);
  else refreshJobs();
});

init();
