import path from 'node:path';

const TYPES = {
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.log': 'text/plain', '.json': 'application/json',
  '.xml': 'application/xml', '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.js': 'text/javascript',
  '.yml': 'text/yaml', '.yaml': 'text/yaml',
  '.pdf': 'application/pdf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg',
};

/** Pick a MIME type from the file extension; fall back to a sane client-declared type. */
export function mimeFor(name, declared) {
  const byExt = TYPES[path.extname(name).toLowerCase()];
  if (byExt) return byExt;
  const d = String(declared || '').split(';')[0].trim().toLowerCase();
  return /^[a-z]+\/[\w.+-]+$/.test(d) ? d : 'application/octet-stream';
}

export function isTextual(mime) {
  return /^text\//.test(mime) || mime === 'application/json' || mime === 'application/xml';
}
