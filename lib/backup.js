import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import * as store from './store.js';
import { checkProfiles } from './workflow.js';

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const limit = 128 * 1024 * 1024;
const identifier = /^[\w-]+$/;
const allowed = /^(?:book\.json|outline\.json|bible\.json|plan\.json|review\.json|design\.json|art\.json|notes\.md|chapters\/[\w-]+\.md|assets\/[\w-]+\.[a-zA-Z0-9]+)$/;

export async function backup(settingsOnly) {
  const settings = await store.getSettings();
  delete settings.cloud.apiKey;
  const data = { format: 'inkwell/1', settings, scope: settingsOnly ? 'settings' : 'library', books: [] };
  let bytes = 0;
  if (!settingsOnly) {
    for (const { id } of await store.listBooks()) {
      const dir = path.join(store.BOOKS_DIR, id);
      const files = {};
      for (const entry of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const filename = path.join(entry.parentPath || entry.path, entry.name);
        const name = path.relative(dir, filename).split(path.sep).join('/');
        if (!allowed.test(name)) throw new Error('Unrecognized book file: ' + name);
        bytes += (await fs.stat(filename)).size;
        if (bytes > limit * 0.7) throw new Error('Library too large for portable backup. Copy the data directory offline.');
        files[name] = (await fs.readFile(filename)).toString('base64');
      }
      data.books.push({ id, files });
    }
  }
  const raw = Buffer.from(JSON.stringify(data));
  if (raw.length > limit) throw new Error('Backup exceeds the 128 MiB limit.');
  return compress(raw);
}

export async function restore(buffer) {
  const raw = await decompress(buffer, { maxOutputLength: limit });
  const data = JSON.parse(raw);
  if (data?.format !== 'inkwell/1' || !['settings', 'library'].includes(data.scope) ||
      !Array.isArray(data.books) || !data.settings || typeof data.settings !== 'object' ||
      Array.isArray(data.settings) || (data.scope === 'settings' && data.books.length)) {
    throw new Error('Invalid Inkwell backup.');
  }
  checkProfiles(data.settings.profiles);
  const root = store.BOOKS_DIR;
  await fs.mkdir(root, { recursive: true });
  if (data.scope === 'library' && (await fs.readdir(root)).length) {
    throw new Error('Restore a full backup to an empty library. Existing files were kept.');
  }
  const staging = await fs.mkdtemp(path.join(root, '.restore-'));
  const published = [];
  try {
    for (const { id, files } of data.books) {
      if (!identifier.test(id) || typeof id !== 'string' || !id.startsWith('book-')) throw new Error('Invalid book ID.');
      const dir = path.join(staging, id);
      await fs.mkdir(dir);
      await fs.mkdir(path.join(dir, 'chapters'));
      for (const [key, value] of Object.entries(files)) {
        if (!allowed.test(key) || typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
          throw new Error('Invalid backup file.');
        }
        const bytes = Buffer.from(value, 'base64');
        if (key.endsWith('.json')) JSON.parse(bytes.toString('utf8'));
        const file = path.join(dir, key);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, bytes, { flag: 'wx' });
      }
      const read = async key => JSON.parse(await fs.readFile(path.join(dir, key + '.json'), 'utf8'));
      const meta = await read('book');
      const outline = await read('outline');
      if (meta.id !== id || !Array.isArray(outline.chapters) ||
          outline.chapters.some(ch => typeof ch.id !== 'string' || !identifier.test(ch.id))) {
        throw new Error('Invalid book or chapter in backup.');
      }
    }
    for (const { id } of data.books) {
      await fs.rename(path.join(staging, id), path.join(root, id));
      published.push(id);
    }
    // Keep only credentials already configured on the destination.
    const settings = data.settings;
    settings.cloud = { ...settings.cloud, enabled: false };
    delete settings.cloud.apiKey;
    await store.saveSettings(settings);
    return { restored: published.length, scope: data.scope };
  } catch (error) {
    for (const id of published) await fs.rm(path.join(root, id), { recursive: true, force: true });
    throw error;
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}
