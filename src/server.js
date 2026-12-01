import path from 'node:path';
import { createApp } from './app.js';

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
const dataDir = path.resolve(process.env.WECOLAB_DATA_DIR || 'data');

const server = createApp({
  dataDir,
  maxUploadMb: Number(process.env.WECOLAB_MAX_UPLOAD_MB || 200),
  allowSignup: process.env.WECOLAB_ALLOW_SIGNUP !== 'false',
  secureCookies: process.env.WECOLAB_SECURE_COOKIES === 'true',
});

server.listen(port, host, () => {
  console.log(`weColab running at http://${host}:${port}  (data: ${dataDir})`);
});

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
