// Populates a running weColab server with demo users, a site, documents, a list and pages.
// Usage: node scripts/seed-demo.js [baseUrl]   (default http://127.0.0.1:3000)
// Intended for a fresh, local instance only — the demo accounts use a well-known password.

const base = process.argv[2] || process.env.WECOLAB_URL || 'http://127.0.0.1:3000';
const PASSWORD = 'demo-password';

function client() {
  let cookie = '';
  return async (method, path, body, raw) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'X-WeColab': '1', cookie, ...(body && !raw ? { 'Content-Type': 'application/json' } : {}) },
      body: raw ?? (body ? JSON.stringify(body) : undefined),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${data.error || ''}`);
    return data;
  };
}

async function account(call, name, email) {
  try {
    return (await call('POST', '/api/auth/register', { name, email, password: PASSWORD })).user;
  } catch {
    return (await call('POST', '/api/auth/login', { email, password: PASSWORD })).user;
  }
}

const admin = client();
const sam = client();
await account(admin, 'Avery Admin', 'admin@example.com');
await account(sam, 'Sam Rivera', 'sam@example.com');

const { site } = await admin('POST', '/api/sites', { title: 'Product Team', slug: 'product-team', description: 'Roadmaps, specs and release planning for the product group.' });
await admin('POST', '/api/sites/product-team/members', { email: 'sam@example.com', role: 'member' });
await admin('POST', '/api/sites', { title: 'HR & People', slug: 'hr', description: 'Policies, onboarding and benefits.' });

const specs = (await admin('POST', '/api/sites/product-team/folders', { name: 'Specs' })).folder;
await admin('POST', '/api/sites/product-team/folders', { name: 'Design' });
const up = (who, name, text, folder) => who('PUT', `/api/sites/product-team/upload?name=${encodeURIComponent(name)}${folder ? `&folder=${folder}` : ''}`, null, text);
await up(admin, 'Roadmap 2027.md', '# Roadmap 2027\n\n## Q1\n- Offline mode\n- SSO with SAML\n\n## Q2\n- Mobile app beta');
await up(sam, 'Roadmap 2027.md', '# Roadmap 2027\n\n## Q1\n- Offline mode\n- SSO with SAML\n- Audit log\n\n## Q2\n- Mobile app beta\n- Public API');
await up(sam, 'Search relevance spec.txt', 'Search relevance: boost recent documents and exact title matches.', specs.id);
await up(admin, 'pricing.csv', 'plan,price\nStarter,0\nTeam,8\nEnterprise,20');

const { list } = await admin('POST', '/api/sites/product-team/lists', {
  title: 'Release tasks',
  description: 'Everything needed to ship v2.0',
  columns: [
    { name: 'Title', type: 'text', required: true },
    { name: 'Status', type: 'choice', choices: ['Not started', 'In progress', 'Blocked', 'Completed'] },
    { name: 'Priority', type: 'choice', choices: ['Low', 'Medium', 'High'] },
    { name: 'Assigned to', type: 'person' },
    { name: 'Due date', type: 'date' },
  ],
});
const [title, status, priority, assignee, due] = list.columns.map((c) => c.key);
const people = (await admin('GET', `/api/sites/product-team/lists/${list.id}`)).people;
const rows = [
  ['Finalize release notes', 'In progress', 'High', 0, '2026-12-10'],
  ['Security review sign-off', 'Not started', 'High', 1, '2026-12-12'],
  ['Update onboarding tour', 'Completed', 'Medium', 1, '2026-12-03'],
  ['Migrate staging database', 'Blocked', 'Medium', 0, '2026-12-08'],
];
for (const [t, s, p, who, d] of rows) {
  await admin('POST', `/api/sites/product-team/lists/${list.id}/items`, { data: { [title]: t, [status]: s, [priority]: p, [assignee]: people[who % people.length].id, [due]: d } });
}

await admin('POST', '/api/sites/product-team/pages', { title: 'v2.0 beta is live', is_news: true, body: 'The **v2.0 beta** is now available to internal users.\n\nPlease report issues in the *Release tasks* list.' });
await sam('POST', '/api/sites/product-team/pages', { title: 'Design review moved to Thursdays', is_news: true, body: 'Starting next week, design review happens on **Thursdays at 14:00**.' });
await sam('POST', '/api/sites/product-team/pages', { title: 'Engineering handbook', body: '# Engineering handbook\n\n## Code review\n- Keep PRs small\n- [ ] Add tests\n- [x] Update docs\n\n| Env | URL |\n|---|---|\n| Staging | https://staging.example.com |\n\n> Ship small, ship often.' });

console.log(`Seeded ${base}: site "${site.title}". Sign in as admin@example.com or sam@example.com with password "${PASSWORD}".`);
