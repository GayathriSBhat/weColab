import path from 'node:path';
import { createApp } from './app.js';

const env = process.env;
const port = Number(env.PORT || 3000);
const host = env.HOST || '127.0.0.1';
const dataDir = path.resolve(env.WECOLAB_DATA_DIR || 'data');

// On Cloud Run (K_SERVICE is set) the local disk is temporary: refuse to start without cloud storage configured.
if (env.K_SERVICE && (!env.DATABASE_URL || !env.WECOLAB_GCS_BUCKET)) {
  console.error('Running on Cloud Run requires DATABASE_URL (Cloud SQL) and WECOLAB_GCS_BUCKET — local storage would be lost.');
  process.exit(1);
}

const server = await createApp({
  dataDir,
  databaseUrl: env.DATABASE_URL || undefined,
  gcsBucket: env.WECOLAB_GCS_BUCKET || undefined,
  gcsPrefix: env.WECOLAB_GCS_PREFIX || '',
  maxUploadMb: Number(env.WECOLAB_MAX_UPLOAD_MB || 200),
  allowSignup: env.WECOLAB_ALLOW_SIGNUP !== 'false',
  secureCookies: env.WECOLAB_SECURE_COOKIES === 'true',
});

server.listen(port, host, () => {
  const dbDesc = server.db.kind === 'postgres' ? 'PostgreSQL (DATABASE_URL)' : `embedded PGlite in ${dataDir}/pg`;
  const fileDesc = server.storage.kind === 'gcs' ? `gs://${env.WECOLAB_GCS_BUCKET}/${env.WECOLAB_GCS_PREFIX || ''}` : `${dataDir}/files`;
  console.log(`weColab running at http://${host}:${port}\n  database: ${dbDesc}\n  files:    ${fileDesc}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
