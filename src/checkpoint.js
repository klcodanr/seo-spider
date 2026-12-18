import { closeSync, createReadStream, ftruncateSync, openSync, writeFileSync } from 'node:fs';
import { lock } from 'proper-lockfile';

export class CrawlCheckpoint {
  #file;

  #release;

  #changes = new Map();

  #queued = new Set();

  constructor(file, release) {
    this.#file = file;
    this.#release = release;
  }

  static async open(path, metadata) {
    const release = await lock(path, {
      realpath: false,
      // Allow the previous writer's lock to expire after a hard crash.
      retries: { retries: 11, minTimeout: 1000, factor: 1 },
    });
    let file;
    try {
      file = openSync(path, metadata ? 'wx' : 'a+', 0o600);
      const checkpoint = new CrawlCheckpoint(file, release);
      if (metadata) {
        checkpoint.#write({ version: 1, ...metadata });
        return { checkpoint };
      }
      const state = await checkpoint.#replay();
      return { checkpoint, state };
    } catch (error) {
      try {
        if (file !== undefined) closeSync(file);
      } finally {
        await release();
      }
      throw error;
    }
  }

  touch(info, includeDetails) {
    if (!this.#changes.has(info)) {
      this.#changes.set(info, { inLinksStart: info.inLinks.length, includeDetails });
    } else if (includeDetails) {
      this.#changes.get(info).includeDetails = true;
    }
  }

  queue(url) {
    this.#queued.add(url);
  }

  commit(requestedUrl) {
    const changes = Array.from(this.#changes, ([info, { inLinksStart, includeDetails }]) => {
      const { url, inLinks, ...details } = info;
      return {
        url,
        inLinks: inLinks.slice(inLinksStart),
        details: includeDetails ? details : undefined,
      };
    });
    // Save results and newly discovered work together before releasing the crawler slot.
    this.#write({ requestedUrl, queued: [...this.#queued], changes });
    this.#changes.clear();
    this.#queued.clear();
  }

  #write(record) {
    writeFileSync(this.#file, `${JSON.stringify(record)}\n`);
  }

  async close() {
    try {
      closeSync(this.#file);
    } finally {
      await this.#release();
    }
  }

  async #replay() {
    const urls = Object.create(null);
    const pending = new Set();
    const completed = new Set();
    const fragments = [];
    let committedBytes = 0;
    let metadata;
    const stream = createReadStream(null, {
      fd: this.#file,
      autoClose: false,
      start: 0,
      encoding: 'utf8',
    });
    for await (const chunk of stream) {
      const lines = chunk.split('\n');
      const trailing = lines.pop();
      for (const line of lines) {
        fragments.push(line);
        const record = fragments.join('');
        fragments.length = 0;
        committedBytes += Buffer.byteLength(record) + 1;
        const entry = JSON.parse(record);
        if (!metadata) {
          if (entry?.version !== 1 || typeof entry.startUrl !== 'string' || !entry.options) {
            throw new Error('This checkpoint does not contain the information needed to resume.');
          }
          metadata = entry;
          pending.add(entry.startUrl);
        } else {
          const { requestedUrl, queued, changes } = entry;
          completed.add(requestedUrl);
          pending.delete(requestedUrl);
          queued.forEach((url) => {
            if (!completed.has(url)) pending.add(url);
          });
          for (const { url, inLinks, details } of changes) {
            urls[url] ||= { url, inLinks: [] };
            const info = urls[url];
            inLinks.forEach((link) => info.inLinks.push(link));
            Object.assign(info, details);
          }
        }
      }
      fragments.push(trailing);
    }
    if (!metadata) throw new Error('The checkpoint has no complete crawl metadata.');
    // Discard a partial final write before appending new responses to the same file.
    if (stream.bytesRead > committedBytes) ftruncateSync(this.#file, committedBytes);
    return {
      ...metadata,
      urls,
      pending: [...pending],
      completed,
    };
  }
}
