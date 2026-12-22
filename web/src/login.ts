import '@fontsource-variable/inter/wght.css';
import './styles/base.css';
import './styles/login.css';
import { logoSvg } from './ui/logo';
import { applySavedTheme } from './ui/theme-mode';
import { sanitizeHashForLogin } from './ui/deeplink';

applySavedTheme();

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

$('logo').innerHTML = logoSvg(76);

const form = $<HTMLFormElement>('login-form');
const username = $<HTMLInputElement>('username');
const password = $<HTMLInputElement>('password');
const message = $('message');
const submit = $<HTMLButtonElement>('submit');

const nextAfterLogin = () => `/${sanitizeHashForLogin(location.hash)}`;

// Already signed in? Go straight to the map.
fetch('/api/session', { credentials: 'same-origin' })
  .then((r) => {
    if (r.ok) location.replace(nextAfterLogin());
  })
  .catch(() => {});

let lockTimer = 0;
function lockFor(seconds: number) {
  clearInterval(lockTimer);
  submit.disabled = true;
  let left = seconds;
  const tick = () => {
    message.textContent = `Too many attempts. Try again in ${left} s.`;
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
    message.textContent = 'Enter your username and password.';
    return;
  }
  submit.disabled = true;
  submit.textContent = 'Signing In…';
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: username.value.trim(), password: password.value }),
    });
    if (res.status === 204) {
      submit.textContent = 'Signed In';
      location.replace(nextAfterLogin());
      return;
    }
    password.value = '';
    if (res.status === 429) {
      const body = await res.json().catch(() => ({}));
      submit.textContent = 'Sign In';
      lockFor(Number(body.retryAfter) || 60);
      return;
    }
    message.textContent = res.status === 401 ? 'Wrong username or password.' : `Server error (${res.status}).`;
    password.focus();
  } catch {
    message.textContent = 'Cannot reach the server.';
  }
  submit.textContent = 'Sign In';
  submit.disabled = false;
});
