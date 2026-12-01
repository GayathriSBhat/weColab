# weColab

A self-hosted, SharePoint-style team collaboration portal. Teams get **sites** with **document libraries**, custom **lists**, **news and wiki pages**, role-based **permissions** and **search** across everything they can access.

![weColab home page: a greeting, your sites and recent activity, with a Create site button](docs/screenshots/home.png)

The server is Node.js on **PostgreSQL**, with **Google Cloud Storage** for files. The same code runs:

- **Locally with zero setup.** Records go to *PGlite*, a full Postgres engine embedded in the Node process, and files go to the local disk.
- **On Google Cloud.** Records go to **Cloud SQL for PostgreSQL**, files to a **Cloud Storage** bucket, and the app runs on **Cloud Run**.

The UI is a plain-JavaScript single-page app.

## Features

| Area | What you get |
|---|---|
| **Sites** | Team sites, each with a home page, news, activity feed and its own permissions |
| **Permissions** | Site roles: *Owner* (settings and people), *Member* (add and edit content), *Visitor* (read only). The first account becomes the global administrator, with owner rights on every site |
| **Document libraries** | Nested folders, drag-and-drop upload, previews (images, PDF, text, rendered Markdown), in-browser editing of text files (Markdown with live preview, TXT, CSV, JSON; every save is a new version), rename and move, version history with restore, check-out and check-in, and a recycle bin with restore and permanent delete |
| **Lists** | Typed columns (text, multi-line, number, date, choice, yes/no, person, hyperlink), templates (Tasks, Issue tracker, Contacts, Events), sort, filter, edit columns, CSV export |
| **Pages** | Markdown wiki pages and news posts, with a live-preview editor |
| **Search** | Full-text search over file names *and* text file contents, list items, pages, lists and sites. Results are limited to sites you can access |
| **Activity** | A per-site and cross-site feed of who changed what |
| **Related documents** | A graph of how files relate. Files are linked automatically when one names another (or links to its weColab URL) or when they share much of the same wording; people can add labelled links too ("supersedes", "appendix of"…). Each document lists its related files, ranked, with the reason; a **Document graph** page draws the whole site |
| **Google** | *Continue with Google* sign-in and sign-up (links to an existing account with the same verified email; can be limited to your Workspace domain), and *Import from Google Drive* in every document library: pick files in Google's picker; Google Docs, Sheets and Slides arrive as Word, Excel and PowerPoint. Both are off until configured |
| **Your account** | *My account* page: edit your name and email (changing email needs your password), change your password (signs out other devices), sign out everywhere else, see your sites, and delete your account (needs your password and typing `DELETE`; blocked while you are the last admin or the only owner of a site) |
| **Admin** | Users page: create accounts with a generated temporary password, edit name, email and admin role, reset passwords, sign a user out everywhere, delete users. Every change is recorded in the admin audit log |
| **Site cleanup** | For administrators: every site's storage, recycle-bin and old-version usage, last activity, and flags for *inactive*, *empty* and *ownerless* sites. Bulk-empty recycle bins, remove old file versions (keeping the latest N), delete sites, assign owners, purge orphaned stored files and expired sessions, and rebuild document links. Every action previews exactly what it removes before you confirm, and is recorded in a cleanup history |

## Quick start

Requires **Node.js 22.13 or later**.

```bash
npm install
npm start                 # http://127.0.0.1:3000  (embedded Postgres + local files in ./data)
```

Open the app: a fresh install opens the **Create account** page (`/signup`). The first account becomes the administrator. Later, people sign up at `/signup` (linked from the sign-in page). If self-registration is turned off (`WECOLAB_ALLOW_SIGNUP=false`), that page tells them to ask an administrator, who creates accounts under **Administration → Users**.

To explore with sample content, load the demo data into a fresh instance while the server is running:

```bash
npm run seed:demo -- http://127.0.0.1:3000
```

### Demo login credentials

The demo data creates two accounts, a "Product Team" site (folders, files with version history, a task list, news and a wiki page) and an empty "HR & People" site.

| Role | Email | Password |
|---|---|---|
| Administrator (owner rights on every site) | `admin@example.com` | `demo-password` |
| Member of "Product Team" | `sam@example.com` | `demo-password` |

> **Demo use only.** This password is published in this README and in `scripts/seed-demo.js`. Never seed a shared or cloud instance with it. If you already have, change both passwords right away (avatar menu, then **Change password**; admins can also reset passwords under **Administration**). A cloud deployment starts with no accounts: the first person to register becomes the administrator.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address (use `0.0.0.0` to expose on your network) |
| `DATABASE_URL` | *(unset)* | PostgreSQL connection string, e.g. Cloud SQL. If unset, an embedded PGlite database is used in `WECOLAB_DATA_DIR/pg` |
| `WECOLAB_GCS_BUCKET` | *(unset)* | Cloud Storage bucket for uploaded files. If unset, files go to `WECOLAB_DATA_DIR/files`. Auth uses Application Default Credentials |
| `WECOLAB_GCS_PREFIX` | *(empty)* | Optional object-name prefix inside the bucket |
| `WECOLAB_DATA_DIR` | `./data` | Local data: the embedded database and/or local files |
| `WECOLAB_MAX_UPLOAD_MB` | `200` | Per-file upload limit (Cloud Run caps request bodies at 32 MB) |
| `WECOLAB_ALLOW_SIGNUP` | `true` | Set to `false` so only admins can create accounts (the first account can always register) |
| `WECOLAB_SECURE_COOKIES` | `false` | Set to `true` when serving over HTTPS |
| `WECOLAB_PUBLIC_URL` | *(unset)* | The address people open weColab at, e.g. `http://localhost:3001` or `https://wecolab.example.com`. Needed for Google sign-in |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | *(unset)* | OAuth client for Google sign-in (see below) |
| `GOOGLE_API_KEY`, `GOOGLE_PROJECT_NUMBER` | *(unset)* | With `GOOGLE_CLIENT_ID`: turn on Google Drive import (Picker) |
| `WECOLAB_GOOGLE_ALLOWED_DOMAINS` | *(any)* | Comma-separated Google Workspace domains allowed to sign in with Google, e.g. `kenpath.io` |

### Where data is stored

| Data | Local mode | Google Cloud |
|---|---|---|
| Users, sites, lists, pages, versions, activity, search index | `data/pg/` (PGlite) | Cloud SQL for PostgreSQL 17 |
| Uploaded files (one object per version, random UUID names) | `data/files/` | `gs://<project>-wecolab-files/` |

The schema is created and upgraded automatically at startup (`src/db.js`, the `MIGRATIONS` list). In Postgres mode an advisory lock lets several Cloud Run instances start at the same time safely. On Cloud Run, the app refuses to start without `DATABASE_URL` and `WECOLAB_GCS_BUCKET`, because the container disk is temporary.

## Google sign-in and Google Drive import

Both features stay hidden until they are configured. You need one Google Cloud project; the one you deploy to is fine. Google only allows OAuth clients to be created in the Cloud Console, so these steps are manual.

1. **Turn on the APIs**:
   ```bash
   gcloud services enable drive.googleapis.com picker.googleapis.com --project <your-project>
   ```
2. **OAuth consent screen**: open Console → *Google Auth Platform* → *Branding*. Enter the app name (weColab), a support email and your domain.
   - Under *Audience*, choose **Internal** to allow only your Google Workspace organisation, or **External**. While an External app is in *Testing*, add the people who should be able to sign in as test users.
   - Under *Data access*, add the scopes `openid`, `email`, `profile` and `https://www.googleapis.com/auth/drive.file`. `drive.file` gives access only to the files a person picks, which is not a restricted scope.
3. **OAuth client**: *Clients* → *Create client* → *Web application*.
   - *Authorized JavaScript origins*: `http://localhost:3001`, plus your production address such as `https://wecolab.example.com`.
   - *Authorized redirect URIs*: `http://localhost:3001/api/auth/google/callback`, plus `https://wecolab.example.com/api/auth/google/callback`.
   - Copy the **Client ID** and **Client secret**.
4. **API key for the Drive picker**: *APIs & Services* → *Credentials* → *Create credentials* → *API key*. Restrict it to the **Google Picker API**, and to *HTTP referrers* `http://localhost:3001/*` and `https://wecolab.example.com/*`.
5. **Project number**:
   ```bash
   gcloud projects describe <your-project> --format='value(projectNumber)'
   ```
6. **Start weColab** with the settings, and open it at exactly the `WECOLAB_PUBLIC_URL` address. Cookies are per host, so `localhost` and `127.0.0.1` count as different sites:
   ```bash
   WECOLAB_PUBLIC_URL=http://localhost:3001 PORT=3001 \
   GOOGLE_CLIENT_ID=…apps.googleusercontent.com GOOGLE_CLIENT_SECRET=… \
   GOOGLE_API_KEY=… GOOGLE_PROJECT_NUMBER=… \
   npm start
   ```
   The start-up log shows `google: sign-in on, Drive import on`.

How it behaves:
- **First sign-in with Google.** It signs in to the account that already has that verified email, or creates a new account when sign-ups are allowed. The very first account on a new install becomes the administrator.
- **Accounts created through Google** have no password. People can set one later under **My account**, and link or unlink Google there.
- **Drive import** copies the picked files into the current folder. Importing a file with the same name again adds a new version.
  - Google Docs, Sheets and Slides are converted to `.docx`, `.xlsx` and `.pptx`, and Drawings to `.pdf`.
  - Folders and Forms can't be imported.
  - weColab keeps a copy: later edits in Drive don't sync.
- **On Cloud Run**, put the client secret in Secret Manager and pass `GOOGLE_CLIENT_SECRET` with `--set-secrets`. Set the other variables with `--set-env-vars`, and set `WECOLAB_PUBLIC_URL` to the service URL.

## Deploying to Google Cloud

There are two scripts. Both are safe to re-run, and both reuse existing resources.

| | `npm run deploy:gcp-free` | `npm run deploy:gcp` |
|---|---|---|
| App | Cloud Run (scale to zero, max 2 instances) | Cloud Run |
| Files | Cloud Storage, 5 GB free (US regions) | Cloud Storage, any region |
| Records | **Neon** free Postgres (1 GB), outside GCP | **Cloud SQL** Postgres 17, with backups and point-in-time recovery |
| Cost | **US$0** within free limits | about US$10/month and up |
| Good for | trials, small teams, demos | production |

### Free tier (US$0)

Google Cloud's Always Free tier covers Cloud Run, 5 GB of Cloud Storage (in `us-central1`, `us-west1` or `us-east1` only) and Secret Manager. Cloud SQL has no free tier, so the database runs on [Neon](https://neon.com)'s free plan instead.

1. Create a free Neon project in a US region and copy its connection string. Change `sslmode=require` to `sslmode=verify-full`.
2. Deploy:

   ```bash
   gcloud auth login
   PROJECT_ID=my-project REGION=us-central1 \
   DATABASE_URL='postgresql://user:pass@ep-xxx-pooler.us-east-2.aws.neon.tech/neondb?sslmode=verify-full' \
   BILLING_ACCOUNT=XXXXXX-XXXXXX-XXXXXX \
     npm run deploy:gcp-free
   ```

   `BILLING_ACCOUNT` is optional. If you set it, the script creates a US$1/month budget that emails you as soon as anything costs money.

To stay inside the free limits, the script:
- uses request-based billing, scales to zero and allows at most 2 instances,
- caps uploads at 32 MB,
- turns off bucket soft-delete (deleted bytes would count against the 5 GB; weColab has its own recycle bin),
- keeps only the newest secret version,
- prunes old container images.

Trade-offs to expect:
- The first request after idle time takes a few seconds, because Cloud Run and Neon both sleep.
- Storage is limited to about 1 GB of records and 5 GB of files.
- Outbound traffic beyond the free allowance (downloads) is billed at standard rates.
- Neon has no point-in-time restore on the free plan.

Free limits are set per billing account and can change. Check [cloud.google.com/free](https://cloud.google.com/free) and [Neon's plans](https://neon.com/docs/introduction/plans).

To move to the paid setup later, point `DATABASE_URL` at Cloud SQL with `npm run migrate:sqlite` or `pg_dump`/`pg_restore`. The bucket stays the same.

### Production (Cloud SQL)

`scripts/gcp-deploy.sh` provisions everything and deploys.

```bash
gcloud auth login
PROJECT_ID=my-project REGION=asia-south1 npm run deploy:gcp
```

It creates:
- **Cloud SQL** PostgreSQL 17 (`db-f1-micro` by default; set `SQL_TIER` for production) with daily backups and point-in-time recovery
- a private **Cloud Storage** bucket (uniform access, public access prevention)
- the database URL in **Secret Manager**
- a dedicated **service account** with only the Cloud SQL client, bucket object-admin and secret-accessor roles
- a **Cloud Run** service built from the `Dockerfile`, connected to Cloud SQL over the built-in Unix-socket connector

It prints the URL at the end. Open it and create the first account, which becomes the administrator. Self-registration is turned off there, so add everyone else from the Administration page. Cloud SQL and Cloud Run are billable: the smallest setup costs roughly US$10 a month plus usage.

## Migrating existing data

Data from the original SQLite version (a `data/` folder containing `wecolab.db` and `files/`) can be copied into any target. The target is configured with the same variables as the server. Stop the old server first. The source is opened read-only, the target must be empty, and IDs are preserved.

```bash
# into the local embedded Postgres
WECOLAB_DATA_DIR=data npm run migrate:sqlite -- data

# into Google Cloud: start the Cloud SQL Auth Proxy, then
gcloud auth application-default login
cloud-sql-proxy my-project:asia-south1:wecolab-db --port 5433 &
DATABASE_URL="postgresql://wecolab:<password>@127.0.0.1:5433/wecolab" \
WECOLAB_GCS_BUCKET=my-project-wecolab-files \
  npm run migrate:sqlite -- /path/to/old/data
```

The database password is the one stored in Secret Manager (`gcloud secrets versions access latest --secret wecolab-database-url`).

## Development

```bash
npm run dev    # restart on file changes
npm test       # API integration tests (node:test) on embedded Postgres + local files
```

To run the same tests against a real Postgres server and a Cloud Storage emulator:

```bash
docker run -d --name pg -e POSTGRES_PASSWORD=pw -p 55432:5432 postgres:17
docker run -d --name gcs -p 54443:4443 fsouza/fake-gcs-server:1.52.2 -scheme http -port 4443 -external-url http://localhost:54443
curl -X POST -H 'content-type: application/json' -d '{"name":"wecolab-test"}' 'http://localhost:54443/storage/v1/b?project=test'

TEST_DATABASE_URL=postgres://postgres:pw@127.0.0.1:55432/postgres \
TEST_GCS_BUCKET=wecolab-test STORAGE_EMULATOR_HOST=http://localhost:54443 npm test
```

The tests create a throwaway database on that server and drop it afterwards.

### Layout

```
src/
  server.js   entry point (env config)
  app.js      HTTP server + all API routes
  db.js       Postgres layer (pg pool or embedded PGlite), schema migrations, full-text search
  graph.js    document relationship graph: derived links, related-document ranking
  cleanup.js  administrator site cleanup (plans first, applies on confirmation)
  storage.js  file blobs: local disk or Google Cloud Storage
  auth.js     password hashing (scrypt), sessions, site role checks
  http.js     router, JSON/body helpers, validation
  mime.js     content-type detection
public/
  index.html, styles.css
  js/app.js       shell, router, home, search, admin
  js/site.js      site layout, home, members, settings, recycle bin
  js/docs.js      document library, document details and related documents
  js/graph.js     site document graph (SVG)
  js/cleanup.js   Administration → Site cleanup
  js/lists.js     lists and items
  js/pages.js     pages, news and editor
  js/markdown.js  safe Markdown renderer
test/api.test.js, test/graph-cleanup.test.js
scripts/
  seed-demo.js            sample content for a running instance
  migrate-from-sqlite.js  copy data from the original SQLite version
  gcp-deploy.sh           provision Cloud SQL + Cloud Storage and deploy to Cloud Run
Dockerfile
```

### API overview

All endpoints are under `/api` and use JSON. Requests that change data must send the header `X-WeColab: 1`.

- `POST /api/auth/register|login|logout|password`, `GET /api/auth/me`
- `GET|PATCH|DELETE /api/account` (your profile; `DELETE` takes `{ password, confirm: "DELETE" }`), `POST /api/account/sign-out-others`
- `GET|POST /api/sites`, `GET|PATCH|DELETE /api/sites/:slug`
- `GET|POST /api/sites/:slug/members`, `PATCH|DELETE /api/sites/:slug/members/:userId`
- `GET /api/sites/:slug/library?folder=`, `POST|PATCH|DELETE /api/sites/:slug/folders[/:id]`
- `PUT /api/sites/:slug/upload?name=&folder=&comment=`: the raw file is the request body. Uploading a name that already exists creates a new version
- `GET|PATCH|DELETE /api/sites/:slug/documents/:id`, `GET …/content?version=&inline=1`, `POST …/checkout|checkin|restore-version`
- `GET /api/sites/:slug/recycle`, `POST …/recycle/:type/:id/restore`, `DELETE …/recycle/:type/:id`
- `GET|POST /api/sites/:slug/lists`, `GET|PATCH|DELETE …/lists/:id`, `POST|PATCH|DELETE …/lists/:id/items[/:itemId]`, `GET …/lists/:id/export`
- `GET|POST /api/sites/:slug/pages`, `GET|PATCH|DELETE …/pages/:page`
- `GET /api/search?q=&site=`, `GET /api/activity`, `GET /api/sites/:slug/activity`
- `GET /api/sites/:slug/documents/:id/related?depth=1..3&limit=`: ranked related documents with reasons; `POST …/documents/:id/links` `{ target_id, label }` and `DELETE …/documents/:id/links/:linkId` manage manual links; `GET /api/sites/:slug/graph`: the site's whole graph
- `GET|POST /api/admin/users`, `PATCH|DELETE /api/admin/users/:id`, `POST /api/admin/users/:id/sign-out`
- Site cleanup (administrators): `GET /api/admin/cleanup/sites?inactive_days=`, `GET|POST …/cleanup/storage`, `POST …/cleanup/empty-recycle|trim-versions|delete-sites|rebuild-links|assign-owner`, `GET …/cleanup/audit`. Every `POST` is a dry run that returns the plan unless the body has `"dry_run": false`
- `GET /api/health`: database and storage check (no sign-in needed)
- `GET /api/config`: which Google features are on (public)
- `GET /api/auth/google/start?next=` (or `?mode=link`), `GET /api/auth/google/callback`: Google sign-in; `DELETE /api/account/google` unlinks
- `POST /api/sites/:slug/import/google-drive` with `{ access_token, folder_id, files: [ids] }` (up to 20): import picked Drive files

## Security notes

- Passwords are hashed with scrypt. Sessions use random tokens in `HttpOnly`, `SameSite=Strict` cookies. Failed logins are throttled.
- State-changing requests need a custom header, which blocks cross-site form posts.
- Users who are not members of a site get a 404 for it, so they cannot tell it exists. Search is filtered the same way.
- Uploaded files are stored under random names and never under the user's file path. They download as attachments with `nosniff` and a sandboxing CSP. Only images, PDFs and plain text are shown inline.
- The Markdown renderer escapes all HTML and only allows `http(s)`, `mailto`, relative and anchor links.
- CSV export neutralizes spreadsheet formula injection.
- Google sign-in uses the authorization-code flow with PKCE, so the client secret stays on the server.
  - The flow's state is single-use, expires after 10 minutes, and is bound to the browser by a cookie, which blocks forged sign-ins.
  - The ID token's signature, audience, expiry and nonce are verified, and only Google-verified emails are accepted.
- Drive import uses a short-lived `drive.file` token that covers only the files a person picks. The server uses it only to download those files from `www.googleapis.com`, and never stores or logs it.

- On Google Cloud, the bucket is private and only the app's service account can reach it. Every download goes through the app's permission checks. The database password exists only in Secret Manager.

Cloud Run serves over HTTPS and the container sets `WECOLAB_SECURE_COOKIES=true`. For other production setups, run behind a TLS-terminating reverse proxy and set it yourself.

## Not included (yet)

Office document co-authoring, SSO/LDAP, email notifications, approval workflows, item-level permissions, and text extraction from Office files or PDFs for search. Uploads over 32 MB on Cloud Run would need direct-to-bucket signed-URL uploads.
