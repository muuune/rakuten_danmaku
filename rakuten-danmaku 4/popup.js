'use strict';

const DEFAULTS = {
  enabled:      true,
  speed:        8,
  fontSize:     24,
  opacity:      90,
  lanes:        15,
  hidePanel:    false,
  hideUsername: true,
};

const DISPLAY = {
  speed:    (v) => `${v}s`,
  fontSize: (v) => `${v}px`,
  opacity:  (v) => `${v}%`,
  lanes:    (v) => `${v}`,
};

const SLIDERS = ['speed', 'fontSize', 'opacity', 'lanes'];

document.addEventListener('DOMContentLoaded', () => {
  chrome.storage.sync.get(DEFAULTS, (saved) => {
    document.getElementById('enabled').checked      = saved.enabled;
    document.getElementById('hidePanel').checked    = saved.hidePanel;
    document.getElementById('hideUsername').checked = saved.hideUsername;

    for (const key of SLIDERS) {
      const input = document.getElementById(key);
      const val   = document.getElementById(`${key}-val`);
      input.value  = saved[key];
      val.textContent = DISPLAY[key](saved[key]);
    }
  });

  document.getElementById('enabled').addEventListener('change', (e) => {
    chrome.storage.sync.set({ enabled: e.target.checked });
  });

  document.getElementById('hidePanel').addEventListener('change', (e) => {
    chrome.storage.sync.set({ hidePanel: e.target.checked });
  });

  document.getElementById('hideUsername').addEventListener('change', (e) => {
    chrome.storage.sync.set({ hideUsername: e.target.checked });
  });

  for (const key of SLIDERS) {
    document.getElementById(key).addEventListener('input', (e) => {
      const n = Number(e.target.value);
      document.getElementById(`${key}-val`).textContent = DISPLAY[key](n);
      chrome.storage.sync.set({ [key]: n });
    });
  }

  document.getElementById('test-btn').addEventListener('click', () => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (!tabs[0]) return;
      chrome.scripting.executeScript({
        target: { tabId: tabs[0].id },
        func: () => {
          window.dispatchEvent(new CustomEvent('__rakutenDanmakuTest', {
            detail: { text: 'テスト弾幕なのだ！🎯' }
          }));
        },
      });
    });
  });
});
