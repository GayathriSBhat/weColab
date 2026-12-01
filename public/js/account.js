// "My account" page and the administrator Users page.
import { api, enc } from './api.js';
import { h, icon, avatar, toast, modal, field, formatDate, fullDate } from './dom.js';
import { navigate, refresh, state } from './app.js';
import { actionMenu } from './site.js';
import { adminTabs } from './cleanup.js';

const MIN_PASSWORD = 8;

/** Random, readable temporary password (no look-alike characters). */
function generatePassword(length = 14) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint32Array(length));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

function passwordInput(name, { autocomplete = 'new-password', required = true, value } = {}) {
  const input = h('input', { type: 'password', name, required, minlength: autocomplete === 'new-password' ? MIN_PASSWORD : null, autocomplete, value });
  const toggle = h('button', {
    type: 'button', class: 'btn btn-sm', 'aria-label': 'Show password',
    onclick: () => { input.type = input.type === 'password' ? 'text' : 'password'; toggle.textContent = input.type === 'password' ? 'Show' : 'Hide'; },
  }, 'Show');
  return { input, node: h('div', { class: 'input-row' }, input, toggle) };
}

function card(title, description, ...children) {
  return h('section', { class: 'card pad stack' }, h('h2', {}, title), description ? h('p', { class: 'muted' }, description) : null, ...children);
}

/** Shows freshly set credentials once, so an admin can pass them on. */
function showCredentials(title, email, password) {
  const text = `Sign in at ${location.origin}\nEmail: ${email}\nTemporary password: ${password}`;
  return modal({
    title,
    submitLabel: 'Copy and close',
    cancelLabel: 'Close',
    body: [
      h('p', {}, 'Share these details privately. The password is shown only once. Ask the person to change it under My account after signing in.'),
      h('pre', { class: 'credentials' }, text),
    ],
    onSubmit: async () => { await navigator.clipboard?.writeText(text); toast('Copied', 'success'); },
  });
}

// ----------------------------------------------------------------- My account

export async function accountView() {
  const { account, sites, other_sessions: otherSessions, deletion_blockers: blockers } = await api.get('/api/account');

  // Profile
  const name = h('input', { name: 'name', required: true, maxlength: 100, autocomplete: 'name', value: account.name });
  const email = h('input', { name: 'email', type: 'email', required: true, maxlength: 254, autocomplete: 'email', value: account.email });
  const emailPassword = passwordInput('current_password', { autocomplete: 'current-password', required: false });
  const emailPasswordField = field('Current password', emailPassword.node, 'Needed to change the email you sign in with.');
  emailPasswordField.hidden = true;
  email.addEventListener('input', () => {
    const changed = email.value.trim().toLowerCase() !== account.email.toLowerCase();
    emailPasswordField.hidden = !changed;
    emailPassword.input.required = changed;
  });
  const profile = h('form', {
    class: 'stack',
    onsubmit: async (e) => {
      e.preventDefault();
      try {
        const { user } = await api.patch('/api/account', { name: name.value, email: email.value, current_password: emailPassword.input.value || undefined });
        Object.assign(state.me, { name: user.name, email: user.email });
        toast('Profile saved', 'success');
        refresh();
      } catch (err) { toast(err.message, 'error'); }
    },
  }, field('Full name', name), field('Email', email), emailPasswordField,
  h('div', {}, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Save profile')));

  // Password
  const current = passwordInput('current', { autocomplete: 'current-password' });
  const next = passwordInput('next');
  const confirm = passwordInput('confirm');
  const passwordForm = h('form', {
    class: 'stack',
    onsubmit: async (e) => {
      e.preventDefault();
      if (next.input.value !== confirm.input.value) { toast('The new passwords do not match', 'error'); return; }
      try {
        await api.post('/api/auth/password', { current: current.input.value, next: next.input.value });
        toast('Password changed. Other devices were signed out.', 'success');
        e.target.reset();
        refresh();
      } catch (err) { toast(err.message, 'error'); }
    },
  }, field('Current password', current.node), field('New password', next.node, `At least ${MIN_PASSWORD} characters.`), field('Confirm new password', confirm.node),
  h('div', {}, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Change password')));

  // Sessions
  const sessions = h('div', { class: 'cell-flex' },
    h('p', {}, otherSessions
      ? `You are also signed in on ${otherSessions} other browser${otherSessions === 1 ? '' : 's'} or device${otherSessions === 1 ? '' : 's'}.`
      : 'You are signed in only here.'),
    otherSessions ? h('button', {
      class: 'btn',
      onclick: async () => {
        try { const r = await api.post('/api/account/sign-out-others'); toast(`Signed out ${r.signed_out} other session${r.signed_out === 1 ? '' : 's'}`, 'success'); refresh(); } catch (err) { toast(err.message, 'error'); }
      },
    }, icon('logout', 16), 'Sign out everywhere else') : null);

  // Danger zone
  const deleteAccount = () => {
    const password = passwordInput('password', { autocomplete: 'current-password' });
    const typed = h('input', { name: 'confirm', required: true, autocomplete: 'off', placeholder: 'DELETE' });
    modal({
      title: 'Delete your account',
      danger: true,
      submitLabel: 'Delete my account',
      body: [
        h('p', {}, 'This permanently deletes your account. You will be removed from all sites and signed out everywhere.'),
        h('p', { class: 'muted' }, 'Files, list items and pages you created stay on their sites; they will no longer show you as the author.'),
        field('Password', password.node),
        field('Type DELETE to confirm', typed),
      ],
      onSubmit: async () => {
        await api.del('/api/account', { password: password.input.value, confirm: typed.value.trim() });
        state.me = null;
        toast('Your account has been deleted', 'success');
        navigate('/login', { replace: true });
      },
    });
  };
  const danger = h('section', { class: 'card pad stack danger-zone' },
    h('h2', {}, 'Delete account'),
    blockers.length
      ? [h('p', {}, 'You can’t delete your account yet:'), h('ul', { class: 'blockers' }, blockers.map((b) => h('li', {}, b.replace(/They are/g, 'You are'))))]
      : h('p', { class: 'muted' }, 'Permanently remove your account and your access to every site.'),
    h('div', {}, h('button', { class: 'btn btn-danger', onclick: deleteAccount, disabled: blockers.length > 0 }, icon('trash', 16), 'Delete my account')));

  return h('div', { class: 'container narrow' },
    h('div', { class: 'page-head' },
      h('div', { class: 'cell-flex' }, avatar(account.name, 'md'),
        h('div', {}, h('h1', {}, 'My account'),
          h('p', { class: 'muted' }, account.email, ' · ', account.is_admin ? 'Administrator' : 'User', ' · Joined ', formatDate(account.created_at))))),
    h('div', { class: 'stack account-stack' },
      card('Profile', null, profile),
      card('Password', 'Changing your password signs you out on every other device.', passwordForm),
      card('Sessions', null, sessions),
      card('Your sites', null, sites.length
        ? h('ul', { class: 'mini-list' }, sites.map((s) => h('li', {}, h('a', { href: `/sites/${enc(s.slug)}` }, s.title), h('span', { class: `role-chip role-${s.role}` }, s.role))))
        : h('p', { class: 'muted' }, 'You are not a member of any site yet.')),
      danger));
}

// ------------------------------------------------------- Administration: users

export async function adminUsersView() {
  const { users } = await api.get('/api/admin/users');
  let filter = '';

  const passwordWithGenerate = (initial = generatePassword()) => {
    const pw = passwordInput('password', { value: initial });
    pw.input.type = 'text';
    pw.node.querySelector('button').textContent = 'Hide';
    pw.node.append(h('button', { type: 'button', class: 'btn btn-sm', onclick: () => { pw.input.value = generatePassword(); } }, 'Generate'));
    return pw;
  };

  const addUser = () => {
    const name = h('input', { name: 'name', required: true, maxlength: 100 });
    const email = h('input', { name: 'email', type: 'email', required: true, maxlength: 254 });
    const pw = passwordWithGenerate();
    const admin = h('input', { type: 'checkbox', name: 'admin' });
    modal({
      title: 'Create account',
      submitLabel: 'Create account',
      body: [field('Full name', name), field('Email', email), field('Temporary password', pw.node, `At least ${MIN_PASSWORD} characters. A strong one is generated for you.`),
        h('label', { class: 'check' }, admin, 'Administrator (owner rights on every site)')],
      onSubmit: async () => {
        await api.post('/api/admin/users', { name: name.value, email: email.value, password: pw.input.value, is_admin: admin.checked });
        return { email: email.value.trim().toLowerCase(), password: pw.input.value };
      },
    }).then(async (created) => {
      if (!created || created === true) return;
      refresh();
      await showCredentials('Account created', created.email, created.password);
    });
  };

  const editUser = (u) => {
    const name = h('input', { name: 'name', required: true, maxlength: 100, value: u.name });
    const email = h('input', { name: 'email', type: 'email', required: true, maxlength: 254, value: u.email });
    const admin = h('input', { type: 'checkbox', checked: !!u.is_admin });
    modal({
      title: `Edit ${u.name}`,
      body: [field('Full name', name), field('Email', email), h('label', { class: 'check' }, admin, 'Administrator')],
      onSubmit: async () => {
        await api.patch(`/api/admin/users/${u.id}`, { name: name.value, email: email.value, is_admin: admin.checked });
        if (u.id === state.me.id) Object.assign(state.me, { name: name.value, email: email.value.trim().toLowerCase(), is_admin: admin.checked });
        toast('User updated', 'success');
        refresh();
      },
    });
  };

  const resetPassword = (u) => {
    const pw = passwordWithGenerate();
    modal({
      title: `Reset password for ${u.name}`,
      submitLabel: 'Reset password',
      body: [field('New temporary password', pw.node), h('p', { class: 'muted small' }, `${u.name} will be signed out everywhere and must use the new password.`)],
      onSubmit: async () => { await api.patch(`/api/admin/users/${u.id}`, { password: pw.input.value }); return pw.input.value; },
    }).then((password) => { if (password && password !== true) { refresh(); showCredentials('Password reset', u.email, password); } });
  };

  const signOut = async (u) => {
    try { const r = await api.post(`/api/admin/users/${u.id}/sign-out`); toast(`Signed ${u.name} out of ${r.signed_out} session${r.signed_out === 1 ? '' : 's'}`, 'success'); refresh(); } catch (err) { toast(err.message, 'error'); }
  };

  const deleteUser = (u) => modal({
    title: `Delete ${u.name}`,
    danger: true,
    submitLabel: 'Delete user',
    body: [
      h('p', {}, `This permanently deletes ${u.name}'s account (${u.email}) and removes them from ${u.site_count} site${u.site_count === 1 ? '' : 's'}.`),
      h('p', { class: 'muted' }, 'Their files, list items and pages stay; the author is shown as empty. If they are the only owner of a site, add another owner first.'),
    ],
    onSubmit: async () => { await api.del(`/api/admin/users/${u.id}`); toast(`${u.name} deleted`, 'success'); refresh(); },
  });

  const tbody = h('tbody');
  const renderRows = () => {
    const rows = users.filter((u) => !filter || `${u.name} ${u.email}`.toLowerCase().includes(filter));
    tbody.replaceChildren(...rows.map((u) => {
      const self = u.id === state.me.id;
      return h('tr', {},
        h('td', {}, h('span', { class: 'cell-flex' }, avatar(u.name), u.name, self ? h('span', { class: 'muted small' }, '(you)') : null)),
        h('td', {}, u.email),
        h('td', {}, u.is_admin ? h('span', { class: 'role-chip role-owner' }, 'Administrator') : h('span', { class: 'muted' }, 'User')),
        h('td', {}, u.site_count),
        h('td', { title: 'Browsers/devices currently signed in' }, u.active_sessions),
        h('td', { title: fullDate(u.created_at) }, formatDate(u.created_at)),
        h('td', { class: 'actions' }, actionMenu([
          { label: 'Edit details', icon: 'edit', onClick: () => editUser(u) },
          !self && { label: 'Reset password', icon: 'key', onClick: () => resetPassword(u) },
          self && { label: 'My account', icon: 'users', onClick: () => navigate('/account') },
          !self && u.active_sessions > 0 && { label: 'Sign out everywhere', icon: 'logout', onClick: () => signOut(u) },
          !self && { label: 'Delete user', icon: 'trash', danger: true, onClick: () => deleteUser(u) },
        ], `Actions for ${u.name}`)));
    }));
    if (!rows.length) tbody.append(h('tr', {}, h('td', { colspan: 7, class: 'muted center' }, 'No users match the filter.')));
  };
  renderRows();

  const admins = users.filter((u) => u.is_admin).length;
  return h('div', { class: 'container' },
    h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, 'Administration'),
        h('p', { class: 'muted' }, `${users.length} user${users.length === 1 ? '' : 's'}, ${admins} administrator${admins === 1 ? '' : 's'}. Administrators have owner rights on every site.`)),
      h('button', { class: 'btn btn-primary', onclick: addUser }, icon('plus'), 'Create account')),
    adminTabs('users'),
    h('div', { class: 'commandbar' },
      h('input', { type: 'search', class: 'filter', placeholder: 'Filter by name or email', 'aria-label': 'Filter users', oninput: (e) => { filter = e.target.value.toLowerCase(); renderRows(); } })),
    h('div', { class: 'card table-wrap' }, h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Email'), h('th', {}, 'Role'), h('th', {}, 'Sites'), h('th', {}, 'Sessions'), h('th', {}, 'Joined'), h('th', { 'aria-label': 'Actions' }))),
      tbody)));
}
