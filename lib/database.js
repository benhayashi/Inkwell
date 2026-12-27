// Portable SQLite snapshot. Live drafts remain editable UTF-8 files on disk.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const schema = [
  'CREATE TABLE manifest (format TEXT, scope TEXT, settings TEXT) STRICT',
  'CREATE TABLE files (book_id TEXT, path TEXT, content BLOB, PRIMARY KEY(book_id,path)) STRICT',
];

async function temporary(bytes, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'inkwell-db-'));
  const file = path.join(dir, 'snapshot.sqlite');
  try {
    if (bytes) await fs.writeFile(file, bytes);
    const db = new DatabaseSync(file, { readOnly: !!bytes });
    let result;
    try { result = fn(db); } finally { db.close(); }
    return bytes ? result : await fs.readFile(file);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export function toDatabase(data) {
  return temporary(null, db => {
    db.exec('BEGIN');
    for (const sql of schema) db.exec(sql);
    db.prepare('INSERT INTO manifest VALUES (?,?,?)').run('inkwell/sqlite/1', data.scope, JSON.stringify(data.settings ?? null));
    const insert = db.prepare('INSERT INTO files VALUES (?,?,?)');
    for (const { id, files } of data.books) {
      for (const [key, value] of Object.entries(files)) insert.run(id, key, Buffer.from(value, 'base64'));
    }
    db.exec('COMMIT');
  });
}

export function fromDatabase(bytes) {
  return temporary(bytes, db => {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    const tables = db.prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid LIMIT 3').all();
    if (tables.length !== schema.length || schema.some((sql, i) => tables[i].sql !== sql)) {
      throw new Error('Expected an Inkwell SQLite database.');
    }
    const rows = db.prepare('SELECT * FROM manifest LIMIT 2').all();
    if (rows.length !== 1 || rows[0].format !== 'inkwell/sqlite/1') throw new Error('Unsupported database version.');
    const books = new Map();
    let size = 0;
    for (const { book_id: id, path: name, content } of db.prepare('SELECT * FROM files').iterate()) {
      if (!books.has(id)) books.set(id, { id, files: Object.create(null) });
      size += content.byteLength + id.length + name.length;
      if (size > 128 * 1024 ** 2) throw new Error('Oversized database.');
      books.get(id).files[name] = Buffer.from(content).toString('base64');
    }
    return { format: 'inkwell/1', scope: rows[0].scope, settings: JSON.parse(rows[0].settings), books: [...books.values()] };
  });
}
