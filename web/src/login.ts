import './styles/base.css';
import './styles/login.css';
import { logoSvg } from './ui/logo';
import { everySecond, formatUtc } from './ui/clock';
import { startNetwork } from './ui/network-bg';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

$('logo').innerHTML = logoSvg(64);
$('host').textContent = location.host;
everySecond((d) => ($('utc').textContent = formatUtc(d)));
startNetwork($<HTMLCanvasElement>('network'));

const form = $<HTMLFormElement>('login-form');
const username = $<HTMLInputElement>('username');
const password = $<HTMLInputElement>('password');
const message = $('message');
const submit = $<HTMLButtonElement>('submit');

// Already signed in? Go straight to the map.
fetch('/api/session', { credentials: 'same-origin' })
  .then((r) => {
    if (r.ok) location.replace('/');
  })
  .catch(() => {});

let lockTimer = 0;
function lockFor(seconds: number) {
  clearInterval(lockTimer);
  submit.disabled = true;
  let left = seconds;
  const tick = () => {
    message.textContent = `Too many attempts. Retry in ${left}s.`;
    if (left-- <= 0) {
      clearInterval(lockTimer);
      submit.disabled = false;
      message.textContent = '';
    }
  };
  tick();
  lockTimer = window.setInterval(tick, 1000);
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  message.textContent = '';
  if (!username.value.trim() || !password.value) {
    message.textContent = 'Enter operator ID and passphrase.';
    return;
  }
  submit.disabled = true;
  submit.textContent = 'Verifying…';
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: username.value.trim(), password: password.value }),
    });
    if (res.status === 204) {
      submit.textContent = 'Access granted';
      location.replace('/');
      return;
    }
    password.value = '';
    if (res.status === 429) {
      const body = await res.json().catch(() => ({}));
      submit.textContent = 'Sign in';
      lockFor(Number(body.retryAfter) || 60);
      return;
    }
    message.textContent = res.status === 401 ? 'Access denied.' : `Server error (${res.status}).`;
    password.focus();
  } catch {
    message.textContent = 'Cannot reach the server.';
  }
  submit.textContent = 'Sign in';
  submit.disabled = false;
});
