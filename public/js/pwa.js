// Installable app support: service worker registration and the "Install app" button.
// The field app (/qorannoo/) and the full station system (/) are installed separately.
import { t } from './i18n.js';
import { html, $, modal } from './core.js';

export const FIELD = document.documentElement.dataset.app === 'field';
let deferred = null; // beforeinstallprompt event (Android / desktop Chrome, Edge)
const standalone = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const [url, scope] = FIELD ? ['/sw.js?app=field', '/qorannoo/'] : ['/sw.js', '/'];
  navigator.serviceWorker.register(url, { scope }).catch(() => { /* not supported here (e.g. private mode) */ });
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferred = e;
  document.querySelectorAll('[data-install]').forEach((b) => { b.hidden = false; });
});
window.addEventListener('appinstalled', () => {
  deferred = null;
  document.querySelectorAll('[data-install]').forEach((b) => { b.hidden = true; });
});

/** Button markup; hidden until the browser says the app can be installed (always shown on iPhone/iPad browsers). */
export const installButton = () => html`<button type="button" class="btn btn-sm install-btn" data-install ${deferred || (isIos() && !standalone()) ? '' : 'hidden'}>⤓ ${t('install_app')}</button>`;

export function bindInstall(root = document) {
  root.querySelectorAll('[data-install]').forEach((b) => b.addEventListener('click', async () => {
    if (deferred) {
      deferred.prompt();
      await deferred.userChoice.catch(() => null);
      deferred = null;
      b.hidden = true;
      return;
    }
    // iPhone / iPad: Safari has no install prompt — show the steps.
    modal(t('install_app'), html`<ol class="install-steps">
        <li>${t('install_ios_1')} <b aria-hidden="true">⎙</b></li><li>${t('install_ios_2')}</li><li>${t('install_ios_3')}</li></ol>
      <div class="form-actions"><button class="btn btn-primary" data-close>${t('close')}</button></div>`.html);
  }));
}

/** Shown when the app shell opened but the server cannot be reached. */
export function offlineView(retry) {
  document.body.className = 'is-login';
  $('#app').innerHTML = html`<main class="login-wrap"><div class="login-card" id="offline-box">
      <div class="brand-lg"><span class="logo" aria-hidden="true">⛟</span><div><strong>${FIELD ? t('field_title') : t('app_title')}</strong></div></div>
      <h1>${t('offline_title')}</h1><p class="muted">${t('offline_help')}</p>
      <button class="btn btn-primary btn-block" id="offline-retry">${t('retry')}</button></div></main>`.html;
  $('#offline-retry').addEventListener('click', retry);
}
