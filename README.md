# weColab

A self-hosted, SharePoint-style team collaboration portal. Teams get **sites** with **document libraries**, custom **lists**, **news and wiki pages**, role-based **permissions** and **search** across everything they can access.

It has no third-party dependencies: the server is Node.js with the built-in `node:sqlite` module (including SQLite FTS5 for search), and the UI is a plain-JavaScript single-page app.

## Features

| Area | What you get |
|---|---|
| **Sites** | Team sites, each with a home page, news, activity feed and its own permissions |
| **Permissions** | Site roles: *Owner* (settings and people), *Member* (add and edit content), *Visitor* (read only). The first account becomes the global administrator, with owner rights on every site |
| **Document libraries** | Nested folders, drag-and-drop upload, previews (images, PDF, text, rendered Markdown), rename and move, version history with restore, check-out and check-in, and a recycle bin with restore and permanent delete |
| **Lists** | Typed columns (text, multi-line, number, date, choice, yes/no, person, hyperlink), templates (Tasks, Issue tracker, Contacts, Events), sort, filter, edit columns, CSV export |
| **Pages** | Markdown wiki pages and news posts, with a live-preview editor |
| **Search** | Full-text search over file names *and* text file contents, list items, pages, lists and sites. Results are limited to sites you can access |
| **Activity** | A per-site and cross-site feed of who changed what |
| **Admin** | User management: add users, grant or revoke admin, reset passwords |

## Quick start

Requires **Node.js 22.13 or later** (built-in SQLite). Nothing to install.

```bash
npm start                 # http://127.0.0.1:3000
```

Open the app and create the first account. That account becomes the administrator.

To explore with sample content, load the demo data into a fresh instance while the server is running:

```bash
node scripts/seed-demo.js http://127.0.0.1:3000
# sign in as admin@example.com / demo-password
```

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address (use `0.0.0.0` to expose on your network) |
| `WECOLAB_DATA_DIR` | `./data` | SQLite database and uploaded files |
| `WECOLAB_MAX_UPLOAD_MB` | `200` | Per-file upload limit |
| `WECOLAB_ALLOW_SIGNUP` | `true` | Set to `false` so only admins can create accounts (the first account can always register) |
| `WECOLAB_SECURE_COOKIES` | `false` | Set to `true` when serving over HTTPS |

**Backups:** everything lives in `WECOLAB_DATA_DIR`: `wecolab.db` plus `files/`. Each file version is stored as its own blob under a random name.

## Development

```bash
npm run dev    # restart on file changes
npm test       # API integration tests (node:test)
```

### Layout

```
src/
  server.js   entry point (env config)
  app.js      HTTP server + all API routes
  db.js       schema (SQLite + FTS5)
  auth.js     password hashing (scrypt), sessions, site role checks
  http.js     router, JSON/body helpers, validation
  mime.js     content-type detection
public/
  index.html, styles.css
  js/app.js       shell, router, home, search, admin
  js/site.js      site layout, home, members, settings, recycle bin
  js/docs.js      document library and document details
  js/lists.js     lists and items
  js/pages.js     pages, news and editor
  js/markdown.js  safe Markdown renderer
test/api.test.js
scripts/seed-demo.js
```

### API overview

All endpoints are under `/api` and use JSON. Requests that change data must send the header `X-WeColab: 1`.

- `POST /api/auth/register|login|logout|password`, `GET /api/auth/me`
- `GET|POST /api/sites`, `GET|PATCH|DELETE /api/sites/:slug`
- `GET|POST /api/sites/:slug/members`, `PATCH|DELETE /api/sites/:slug/members/:userId`
- `GET /api/sites/:slug/library?folder=`, `POST|PATCH|DELETE /api/sites/:slug/folders[/:id]`
- `PUT /api/sites/:slug/upload?name=&folder=&comment=`: the raw file is the request body. Uploading a name that already exists creates a new version
- `GET|PATCH|DELETE /api/sites/:slug/documents/:id`, `GET …/content?version=&inline=1`, `POST …/checkout|checkin|restore-version`
- `GET /api/sites/:slug/recycle`, `POST …/recycle/:type/:id/restore`, `DELETE …/recycle/:type/:id`
- `GET|POST /api/sites/:slug/lists`, `GET|PATCH|DELETE …/lists/:id`, `POST|PATCH|DELETE …/lists/:id/items[/:itemId]`, `GET …/lists/:id/export`
- `GET|POST /api/sites/:slug/pages`, `GET|PATCH|DELETE …/pages/:page`
- `GET /api/search?q=&site=`, `GET /api/activity`, `GET /api/sites/:slug/activity`
- `GET|POST /api/admin/users`, `PATCH /api/admin/users/:id`

## Security notes

- Passwords are hashed with scrypt. Sessions use random tokens in `HttpOnly`, `SameSite=Strict` cookies. Failed logins are throttled.
- State-changing requests need a custom header, which blocks cross-site form posts.
- Users who are not members of a site get a 404 for it, so they cannot tell it exists. Search is filtered the same way.
- Uploaded files are stored under random names and never under the user's file path. They download as attachments with `nosniff` and a sandboxing CSP. Only images, PDFs and plain text are shown inline.
- The Markdown renderer escapes all HTML and only allows `http(s)`, `mailto`, relative and anchor links.
- CSV export neutralizes spreadsheet formula injection.

For production, run it behind a TLS-terminating reverse proxy and set `WECOLAB_SECURE_COOKIES=true`.

## Not included (yet)

Office document co-authoring, SSO/LDAP, email notifications, approval workflows, item-level permissions, and text extraction from Office files or PDFs for search.
