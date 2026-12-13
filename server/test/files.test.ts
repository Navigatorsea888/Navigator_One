// Uploaded files kept in the database (FILE_STORE=database), for hosts without a permanent disk, and the hourly work
// started from outside.
import type { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, DEMO_PASSWORD, makeApp } from './helpers.ts'; // first: it loads every module
import { buildApp } from '../src/app.ts';
import { config } from '../src/config.ts';
import { dropFile, filesSize, getFile, keepFilesIn, putFile } from '../src/core/files.ts';
import type { Db } from '../src/db/adapter.ts';

let app: FastifyInstance, db: Db, cookie = '';
const onDisk = () => ['uploads', 'documents'].flatMap((d) => { try { return fs.readdirSync(path.join(config.dataDir, d)); } catch { return []; } }).length;
const upload = (url: string, name: string, type: string, data: Buffer) => {
  const b = `x${crypto.randomUUID()}`;
  return app.inject({ method: 'POST', url, headers: { cookie, 'content-type': `multipart/form-data; boundary=${b}` },
    payload: Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]) });
};

beforeAll(async () => {
  ({ app, db } = await makeApp({ demo: true }));
  keepFilesIn(db);
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: ADMIN, password: DEMO_PASSWORD } });
  cookie = String(r.headers['set-cookie']).split(';')[0];
}, 240_000);
afterAll(async () => { keepFilesIn(null); await app.close(); await db.close(); });

describe('files kept in the database', () => {
  it('gives back exactly the bytes it was given, and never mixes the two areas', async () => {
    const data = crypto.randomBytes(300_000), before = onDisk(), size = await filesSize('uploads');
    const name = await putFile('uploads', data);
    expect((await getFile('uploads', name))!.equals(data)).toBe(true);
    expect(await getFile('documents', name)).toBeNull();
    expect((await filesSize('uploads')) - size).toBe(300_000);
    expect(onDisk()).toBe(before);
    await dropFile('uploads', name);
    expect(await getFile('uploads', name)).toBeNull();
  });
  it('stores, downloads and removes an attachment without touching the disk', async () => {
    const data = crypto.randomBytes(5000), before = onDisk();
    const up = await upload('/api/attachments?entity=shipment&id=1', 'photo.bin', 'application/octet-stream', data);
    expect(up.statusCode).toBe(200);
    const url = `/api/attachments/${up.json().id}`;
    const down = await app.inject({ url: `${url}/download`, headers: { cookie } });
    expect(down.rawPayload.equals(data)).toBe(true);
    expect((await app.inject({ method: 'DELETE', url, headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ url: `${url}/download`, headers: { cookie } })).statusCode).toBe(404);
    expect(onDisk()).toBe(before);
  });
  it('keeps a document of the Documents Centre the same way', async () => {
    const before = onDisk(), text = Buffer.from('Kept in the database, found by its words');
    const up = await upload('/api/documents/upload?object=shipment&record_id=1', 'note.txt', 'text/plain', text);
    expect(up.statusCode, up.body).toBe(201);
    const down = await app.inject({ url: `/api/documents/version/${up.json().version_id}/download`, headers: { cookie } });
    expect(down.body).toBe(text.toString());
    expect(onDisk()).toBe(before);
  });
});

describe('the hourly work started from outside', () => {
  it('answers only to the secret, and is not there without one', async () => {
    let ran = 0;
    const other = await buildApp(db, { jobs: async () => { ran++; } });
    const call = (authorization?: string) => other.inject({ url: '/api/public/run-jobs', headers: authorization ? { authorization } : {} });
    expect((await call('Bearer ')).statusCode).toBe(404);
    config.cronSecret = 'a-long-secret-for-the-test';
    try {
      expect((await call()).statusCode).toBe(404);
      expect((await call('Bearer a-long-secret-for-the-tesT')).statusCode).toBe(404);
      expect(ran).toBe(0);
      expect((await call('Bearer a-long-secret-for-the-test')).json()).toEqual({ ok: true });
      expect(ran).toBe(1);
    } finally { config.cronSecret = ''; await other.close(); }
  });
});
