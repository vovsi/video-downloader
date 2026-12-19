// Runs in every frame. Adds a "Download" button to known players (and a generic
// one over plain <video> elements) and reports the player's current selection
// (season / episode / voice-over) to the background.

(() => {
  if (window.__vdLoaded) return;
  window.__vdLoaded = true;

  const isTop = window === window.top;
  const send = (msg) => chrome.runtime.sendMessage(msg).catch(() => ({}));

  // ---------- site adapters ----------
  // Each adapter knows how to read the current selection and where to put the button.
  const ADAPTERS = [
    {
      // Cinemar / Playerjs-like players with dropdown groups (uakinogo, etc.)
      name: 'playlist-groups',
      detect: () => document.querySelector('.playlist .playlist-group:not(.vd-group) > .playlist-title'),
      root: () => document.querySelector('.playlist'),
      labels: () =>
        [...document.querySelectorAll('.playlist .playlist-group:not(.vd-group) > .playlist-title')].map((b) => b.textContent.trim()),
      mount(button) {
        const group = document.createElement('div');
        group.className = 'playlist-group vd-group';
        button.classList.add('playlist-title');
        group.appendChild(button);
        this.root().appendChild(group);
        return group;
      },
    },
    // Add new players here. Players without an adapter get the generic button over <video>.
  ];

  let adapter = null;
  let mounted = null;
  let button = null;
  let lastLabelsKey = null;

  function makeButton() {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'vd-btn';
    b.textContent = '⬇ Скачать';
    b.title = 'Скачать выбранную версию через yt-dlp';
    b.addEventListener('click', onClick, true);
    return b;
  }

  function currentLabels() {
    try {
      return adapter ? adapter.labels() : [];
    } catch {
      return [];
    }
  }

  function reportLabels() {
    const labels = currentLabels();
    const key = JSON.stringify(labels);
    if (key === lastLabelsKey) return;
    lastLabelsKey = key;
    send({ type: 'labels', labels, changedAt: Date.now() });
  }

  async function onClick(e) {
    e.preventDefault();
    e.stopPropagation();
    setButton('⏳ …', true);
    const res = await send({ type: 'download', labels: currentLabels() });
    if (res && res.error) {
      setButton('⚠ Ошибка', false);
      toast(res.error);
      setTimeout(() => setButton('⬇ Скачать', false), 3000);
    } else if (res && res.job) {
      toast('Скачивание: ' + res.job.filename);
      renderJob(res.job);
    } else {
      setButton('⬇ Скачать', false);
    }
  }

  function setButton(text, busy) {
    if (!button) return;
    button.textContent = text;
    button.classList.toggle('vd-busy', !!busy);
  }

  function renderJob(job) {
    if (job.status === 'running') setButton(job.percent != null ? `⬇ ${job.percent.toFixed(0)}%` : '⬇ …', true);
    else if (job.status === 'done') {
      setButton('✔ Готово', false);
      setTimeout(() => setButton('⬇ Скачать', false), 4000);
    } else if (job.status === 'error') {
      setButton('⚠ Ошибка', false);
      toast(job.error || 'Ошибка загрузки');
      setTimeout(() => setButton('⬇ Скачать', false), 4000);
    } else setButton('⬇ Скачать', false);
  }

  let toastEl = null;
  function toast(text) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'vd-toast';
      document.documentElement.appendChild(toastEl);
    }
    toastEl.textContent = text;
    toastEl.classList.add('vd-show');
    clearTimeout(toastEl._t);
    toastEl._t = setTimeout(() => toastEl.classList.remove('vd-show'), 5000);
  }

  // ---------- generic <video> overlay ----------

  let overlayVideo = null;
  function attachGeneric() {
    const videos = [...document.querySelectorAll('video')].filter((v) => {
      const r = v.getBoundingClientRect();
      return r.width >= 240 && r.height >= 135;
    });
    const video = videos.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
    if (!video) return;
    if (!button) {
      button = makeButton();
      button.classList.add('vd-floating');
      document.documentElement.appendChild(button);
      const place = () => {
        if (!overlayVideo || !overlayVideo.isConnected) return;
        const r = overlayVideo.getBoundingClientRect();
        button.style.top = Math.max(r.top + 8, 4) + 'px';
        button.style.left = Math.max(r.left + 8, 4) + 'px';
        button.style.display = r.width ? '' : 'none';
      };
      window.addEventListener('scroll', place, { passive: true, capture: true });
      window.addEventListener('resize', place);
      setInterval(place, 1000);
      button._place = place;
    }
    overlayVideo = video;
    button._place();
  }

  // ---------- init / watch DOM ----------

  function scan() {
    if (!adapter) adapter = ADAPTERS.find((a) => a.detect()) || null;
    if (adapter && adapter.mount) {
      if (!mounted || !mounted.isConnected) {
        if (!adapter.root()) return;
        button = makeButton();
        mounted = adapter.mount(button);
      }
      reportLabels();
    } else {
      attachGeneric();
    }
  }

  let scanQueued = false;
  const observer = new MutationObserver(() => {
    // Report selection changes right away: the stream request follows immediately.
    if (adapter) reportLabels();
    if (scanQueued) return;
    scanQueued = true;
    setTimeout(() => {
      scanQueued = false;
      scan();
    }, 300);
  });
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  scan();

  if (isTop) {
    const title =
      document.querySelector('meta[property="og:title"]')?.content ||
      document.querySelector('h1')?.textContent ||
      document.title;
    send({ type: 'pageInfo', title: title.trim(), url: location.href });
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'jobUpdated') renderJob(msg.job);
  });
})();
