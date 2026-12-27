import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { STORAGE_DIR } from './config.js';

const DEFAULTS = {
  'users.json': [],
  'orders.json': [],
  'conversations.json': [],
  'timelines.json': {},
  'brands.json': [],
  'idempotency.json': {},
};

export class JsonStore {
  constructor(dir = STORAGE_DIR) {
    this.dir = dir;
    this.queue = Promise.resolve();
    this.ensureFilesSync();
  }

  ensureFilesSync() {
    fsSync.mkdirSync(this.dir, { recursive: true });
    for (const [file, fallback] of Object.entries(DEFAULTS)) {
      const fullPath = path.join(this.dir, file);
      if (!fsSync.existsSync(fullPath)) {
        fsSync.writeFileSync(fullPath, JSON.stringify(fallback, null, 2), 'utf8');
      }
    }
  }

  filePath(name) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULTS, name)) {
      throw new Error(`Disallowed storage file: ${name}`);
    }
    return path.join(this.dir, name);
  }

  enqueue(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  async readRaw(name) {
    const full = this.filePath(name);
    try {
      const text = await fs.readFile(full, 'utf8');
      return text.trim() ? JSON.parse(text) : structuredClone(DEFAULTS[name]);
    } catch (err) {
      if (err.code === 'ENOENT') {
        const fallback = structuredClone(DEFAULTS[name]);
        await this.writeAtomic(full, fallback);
        return fallback;
      }
      throw err;
    }
  }

  async writeAtomic(fullPath, data) {
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    const tmpPath = `${fullPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const payload = JSON.stringify(data, null, 2);
    const handle = await fs.open(tmpPath, 'w');
    try {
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      let renamed = false;
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          await fs.rename(tmpPath, fullPath);
          renamed = true;
          break;
        } catch (err) {
          if (['EPERM', 'EBUSY', 'EACCES'].includes(err.code) && attempt < 5) {
            await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
            continue;
          }
          throw err;
        }
      }
      if (!renamed) throw new Error(`Failed atomic rename to ${fullPath}`);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  read(name) {
    return this.enqueue(() => this.readRaw(name));
  }

  write(name, data) {
    return this.enqueue(async () => {
      await this.writeAtomic(this.filePath(name), data);
      return data;
    });
  }

  update(name, updater) {
    return this.enqueue(async () => {
      const current = await this.readRaw(name);
      const next = await updater(current);
      const finalValue = next === undefined ? current : next;
      await this.writeAtomic(this.filePath(name), finalValue);
      return finalValue;
    });
  }
}

export const store = new JsonStore();

export async function appendTimelineEvent(awbOrId, event) {
  const key = String(awbOrId || '').trim();
  if (!key) return null;
  const entry = {
    id: crypto.randomUUID(),
    at: new Date().toISOString(),
    ...event,
  };
  await store.update('timelines.json', (timelines) => {
    if (!Array.isArray(timelines[key])) timelines[key] = [];
    timelines[key].push(entry);
    return timelines;
  });
  return entry;
}

export async function getTimeline(awbOrId) {
  const key = String(awbOrId || '').trim();
  if (!key) return [];
  const timelines = await store.read('timelines.json');
  return Array.isArray(timelines[key]) ? timelines[key] : [];
}
