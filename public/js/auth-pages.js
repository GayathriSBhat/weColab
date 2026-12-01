// Public pages: sign in (/login) and create an account (/signup).
import { api, enc } from './api.js';
import { h, icon, toast, field } from './dom.js';
import { navigate, state } from './app.js';

const MIN_PASSWORD = 8;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const COMMON = new Set(['password', 'password1', 'password123', '12345678', '123456789', '1234567890', 'qwerty123', 'qwertyuiop',
  'iloveyou', 'admin123', 'welcome1', 'letmein1', '11111111', 'abc12345', 'passw0rd', 'changeme']);

/** Where to go after signing in: the ?next= path if it is a safe same-site path. */
function nextPath() {
  const next = new URLSearchParams(location.search).get('next');
  return next && next.startsWith('/') && !next.startsWith('//') && !/^\/(login|signup)\b/.test(next) ? next : '/';
}
const withNext = (path) => {
  const next = new URLSearchParams(location.search).get('next');
  return next ? `${path}?next=${enc(next)}` : path;
};

function layout(card) {
  return h('main', { class: 'auth-page' },
    h('section', { class: 'auth-hero' },
      h('h2', {}, 'Your team’s intranet, in one place.'),
      h('ul', {},
        h('li', {}, icon('folder'), 'Document libraries with version history and check-out'),
        h('li', {}, icon('list'), 'Custom lists to track tasks, issues and assets'),
        h('li', {}, icon('news'), 'News and wiki pages for every team'),
        h('li', {}, icon('search'), 'Search across everything you can access'))),
    card);
}

const brand = () => h('div', { class: 'auth-brand' }, h('img', { src: '/favicon.svg', alt: '', width: 40, height: 40 }), h('span', {}, 'weColab'));

function passwordBox(input) {
  const toggle = h('button', {
    type: 'button', class: 'pw-toggle', 'aria-label': 'Show password', 'aria-pressed': 'false',
    onclick: () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      toggle.textContent = show ? 'Hide' : 'Show';
      toggle.setAttribute('aria-pressed', String(show));
      toggle.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    },
  }, 'Show');
  return h('div', { class: 'pw-box' }, input, toggle);
}

/** 0–4 score with a short, actionable hint. */
function passwordStrength(pw, { name = '', email = '' } = {}) {
  if (!pw) return { score: 0, label: '', hint: `Use at least ${MIN_PASSWORD} characters.` };
  if (pw.length < MIN_PASSWORD) return { score: 0, label: 'Too short', hint: `${MIN_PASSWORD - pw.length} more character${MIN_PASSWORD - pw.length === 1 ? '' : 's'} needed.` };
  const lower = pw.toLowerCase();
  const personal = [name.toLowerCase().split(/\s+/), email.toLowerCase().split('@')[0]].flat().filter((p) => p.length >= 3);
  if (COMMON.has(lower) || personal.some((p) => lower.includes(p))) {
    return { score: 1, label: 'Weak', hint: 'Avoid common passwords and your own name or email.' };
  }
  let score = 1;
  if (pw.length >= 12) score++;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score++;
  if (/\d/.test(pw) && /[^A-Za-z0-9]/.test(pw)) score++;
  if (pw.length >= 16) score++;
  score = Math.min(4, score);
  const labels = ['Too short', 'Weak', 'Fair', 'Good', 'Strong'];
  const hint = score >= 4 ? 'Great password.' : pw.length < 12 ? 'Longer is stronger: try 12 or more characters, or a short phrase.' : 'Add a mix of upper and lower case, numbers or symbols.';
  return { score, label: labels[score], hint };
}


// --------------------------------------------------------------- Google

const G_LOGO = '<svg viewBox="0 0 48 48" width="18" height="18" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';

const GOOGLE_ERRORS = {
  google_cancelled: 'Google sign-in was cancelled.',
  google_expired: 'Your Google sign-in took too long or was interrupted. Please try again.',
  google_failed: 'Google sign-in didn’t work. Please try again.',
  google_unverified: 'Your Google account’s email address isn’t verified yet.',
  google_no_account: 'There’s no weColab account for that Google account. Ask an administrator to invite you.',
  google_domain: () => `Use your ${(state.config?.google?.allowedDomains || []).join(' or ')} Google account.`,
};

const googleOn = () => !!state.config?.google?.signIn;

function googleButton(label) {
  const next = new URLSearchParams(location.search).get('next');
  const href = `/api/auth/google/start${next ? `?next=${enc(next)}` : ''}`;
  // A full-page navigation (not the SPA router): the server redirects to Google.
  return [
    h('a', { href, class: 'btn btn-google btn-block', target: '_self' }, h('span', { class: 'brand-icon', html: G_LOGO }), label),
    h('div', { class: 'auth-divider', role: 'separator' }, h('span', {}, 'or')),
  ];
}

/** Error banner for ?error= codes coming back from the Google flow. */
function googleError() {
  const code = new URLSearchParams(location.search).get('error');
  const msg = GOOGLE_ERRORS[code];
  if (!msg) return null;
  return h('p', { class: 'form-error', role: 'alert' }, typeof msg === 'function' ? msg() : msg);
}

// -------------------------------------------------------------------- sign in

export async function loginView() {
  const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const email = h('input', { name: 'email', type: 'email', autocomplete: 'email', required: true, autofocus: true });
  const password = h('input', { name: 'password', type: 'password', autocomplete: 'current-password', required: true });
  const submit = h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, 'Sign in');

  const form = h('form', {
    class: 'auth-card',
    onsubmit: async (e) => {
      e.preventDefault();
      submit.disabled = true;
      error.hidden = true;
      try {
        const res = await api.post('/api/auth/login', { email: email.value, password: password.value });
        state.me = res.user;
        navigate(nextPath(), { replace: true });
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
      } finally {
        submit.disabled = false;
      }
    },
  },
  brand(),
  h('h1', {}, 'Sign in'),
  h('p', { class: 'muted' }, 'Welcome back to your team workspace.'),
  googleError(),
  googleOn() ? googleButton('Continue with Google') : null,
  field('Email', email),
  field('Password', passwordBox(password)),
  error, submit,
  h('p', { class: 'auth-switch muted' }, state.signupOpen
    ? ['New to weColab? ', h('a', { href: withNext('/signup') }, 'Create an account')]
    : 'Need an account? Ask your administrator.'));
  return layout(form);
}

// ------------------------------------------------------------ create account

export async function signupView() {
  if (!state.signupOpen) {
    return layout(h('div', { class: 'auth-card' },
      brand(),
      h('h1', {}, 'Create an account'),
      h('p', {}, 'Sign-ups are turned off for this workspace.'),
      h('p', { class: 'muted' }, 'Ask an administrator to create an account for you. They’ll give you a temporary password that you can change after signing in.'),
      h('a', { href: withNext('/login'), class: 'btn btn-block' }, 'Back to sign in')));
  }

  const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const name = h('input', { name: 'name', autocomplete: 'name', required: true, maxlength: 100, autofocus: true });
  const email = h('input', { name: 'email', type: 'email', autocomplete: 'email', required: true, maxlength: 254 });
  const password = h('input', { name: 'password', type: 'password', autocomplete: 'new-password', required: true, minlength: MIN_PASSWORD, maxlength: 200, 'aria-describedby': 'pw-hint' });
  const confirm = h('input', { name: 'confirm', type: 'password', autocomplete: 'new-password', required: true, maxlength: 200, 'aria-describedby': 'pw-match' });

  const meter = h('div', { class: 'pw-meter', 'aria-hidden': 'true' }, [0, 1, 2, 3].map(() => h('span')));
  const strengthLabel = h('strong');
  const strengthHint = h('span', { class: 'muted' });
  const strength = h('div', { class: 'pw-strength', id: 'pw-hint', 'aria-live': 'polite' }, meter, h('p', { class: 'small' }, strengthLabel, ' ', strengthHint));
  const match = h('p', { class: 'small pw-match', id: 'pw-match', 'aria-live': 'polite' });

  const update = () => {
    const s = passwordStrength(password.value, { name: name.value, email: email.value });
    meter.dataset.score = password.value ? String(s.score) : '';
    strengthLabel.textContent = s.label;
    strengthHint.textContent = s.hint;
    if (!confirm.value) { match.textContent = ''; match.className = 'small pw-match'; return; }
    const ok = confirm.value === password.value;
    match.textContent = ok ? '✓ Passwords match' : 'Passwords don’t match yet';
    match.className = `small pw-match ${ok ? 'ok' : 'bad'}`;
  };
  for (const el of [name, email, password, confirm]) {
    el.addEventListener('input', () => { error.hidden = true; update(); }); // clear a stale error once the user edits
  }
  update();

  const submit = h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, 'Create account');
  const form = h('form', {
    class: 'auth-card',
    noValidate: true,
    onsubmit: async (e) => {
      e.preventDefault();
      error.hidden = true;
      const problems = [];
      if (!name.value.trim()) problems.push('Enter your full name.');
      if (!EMAIL_RE.test(email.value.trim())) problems.push('Enter a valid email address.');
      if (password.value.length < MIN_PASSWORD) problems.push(`Your password needs at least ${MIN_PASSWORD} characters.`);
      else if (passwordStrength(password.value, { name: name.value, email: email.value }).score < 1) problems.push('Choose a stronger password.');
      if (password.value !== confirm.value) problems.push('The two passwords don’t match.');
      if (problems.length) {
        error.replaceChildren(...problems.map((p) => h('span', { class: 'error-line' }, p)));
        error.hidden = false;
        (problems[0].includes('name') ? name : problems[0].includes('email') ? email : problems[0].includes('match') ? confirm : password).focus();
        return;
      }
      submit.disabled = true;
      submit.textContent = 'Creating account…';
      try {
        const res = await api.post('/api/auth/register', { name: name.value.trim(), email: email.value.trim(), password: password.value });
        state.me = res.user;
        state.firstRun = false;
        toast(res.user.is_admin ? `Welcome, ${res.user.name}! You are the administrator of this workspace.` : `Welcome to weColab, ${res.user.name}!`, 'success');
        navigate(nextPath(), { replace: true });
      } catch (err) {
        error.textContent = err.status === 409 ? 'An account with this email already exists. Try signing in instead.' : err.message;
        error.hidden = false;
        submit.disabled = false;
        submit.textContent = 'Create account';
      }
    },
  },
  brand(),
  h('h1', {}, 'Create your account'),
  h('p', { class: 'muted' }, state.firstRun
    ? 'You’re the first person here, so this account will be the administrator.'
    : 'Join your team on weColab. It only takes a minute.'),
  googleError(),
  googleOn() ? googleButton('Sign up with Google') : null,
  field('Full name', name),
  field('Work email', email, 'You’ll use this to sign in.'),
  h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Password'), passwordBox(password), strength),
  h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Confirm password'), passwordBox(confirm), match),
  error, submit,
  h('p', { class: 'auth-switch muted' }, 'Already have an account? ', h('a', { href: withNext('/login') }, 'Sign in')));
  return layout(form);
}
