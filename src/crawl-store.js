import { closeSync, existsSync, openSync, unlinkSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { LRUCache } from 'lru-cache';
import lockfile from 'proper-lockfile';

const SCHEMA_VERSION = 1;
const ENCOUNTERED_CACHE_SIZE = 10000;
const REPORT_BATCH_SIZE = 128;

/**
 * @typedef {Object} StoredLink
 * @property {string} [source]
 * @property {string} [target]
 * @property {string} [url]
 * @property {string} [type]
 * @property {string} [text]
 * @property {string} [title]
 */

/**
 * @typedef {Object} StoredUrlInfo
 * @property {string} url
 * @property {StoredLink[]} inLinks
 * @property {StoredLink[]} outLinks
 * @property {number|string} [statusCode]
 * @property {number} [size]
 * @property {Record<string, string>} [headers]
 * @property {Record<string, string>} [meta]
 * @property {string|Error} [error]
 */

/**
 * @typedef {Object} StoreChange
 * @property {number} inLinksStart
 * @property {boolean} includeDetails
 */

/**
 * SQLite-backed crawl state. Results and queued URLs are committed in the same
 * transaction so a resumed crawl never loses work discovered by a completed
 * response.
 */
export class CrawlStore {
  /** @type {import('node:sqlite').DatabaseSync} */
  #database;

  /** @type {() => Promise<void>} */
  #release;

  /** @type {import('node:sqlite').StatementSync} */
  #hasEncounteredStatement;

  /** @type {import('node:sqlite').StatementSync} */
  #claimPendingStatement;

  /** @type {import('node:sqlite').StatementSync} */
  #markRunningStatement;

  /** @type {import('node:sqlite').StatementSync} */
  #getUrlDetailsStatement;

  /** @type {import('node:sqlite').StatementSync} */
  #markCompletedStatement;

  /** @type {import('node:sqlite').StatementSync} */
  #upsertUrlStatement;

  /** @type {import('node:sqlite').StatementSync} */
  #ensureUrlStatement;

  /** @type {import('node:sqlite').StatementSync} */
  #insertLinkStatement;

  /** @type {import('node:sqlite').StatementSync} */
  #deleteOutgoingLinksStatement;

  /** @type {import('node:sqlite').StatementSync} */
  #markQueuedStatement;

  /** @type {Map<StoredUrlInfo, StoreChange>} */
  #changes = new Map();

  /** @type {Set<string>} */
  #queued = new Set();

  /** @type {import('lru-cache').LRUCache<string, true>} */
  #encounteredUrls = new LRUCache({ max: ENCOUNTERED_CACHE_SIZE });

  /** @type {Map<string, StoredUrlInfo>} */
  #responseUrls = new Map();

  /**
   * @param {import('node:sqlite').DatabaseSync} database
   * @param {() => Promise<void>} release
   */
  constructor(database, release) {
    this.#database = database;
    this.#release = release;
    this.#hasEncounteredStatement = database.prepare(
      "SELECT 1 FROM urls WHERE url = ? AND state IN ('queued', 'running', 'completed')",
    );
    this.#claimPendingStatement = database.prepare(
      "SELECT url FROM urls WHERE state = 'queued' ORDER BY rowid LIMIT ?",
    );
    this.#markRunningStatement = database.prepare(
      "UPDATE urls SET state = 'running' WHERE url = ? AND state = 'queued'",
    );
    this.#getUrlDetailsStatement = database.prepare('SELECT details FROM urls WHERE url = ?');
    this.#markCompletedStatement = database.prepare(
      "UPDATE urls SET state = 'completed' WHERE url = ?",
    );
    this.#upsertUrlStatement = database.prepare(`
      INSERT INTO urls (url, state, details) VALUES (?, 'discovered', ?)
      ON CONFLICT(url) DO UPDATE SET details = excluded.details
    `);
    this.#ensureUrlStatement = database.prepare(
      "INSERT OR IGNORE INTO urls (url, state) VALUES (?, 'discovered')",
    );
    this.#insertLinkStatement = database.prepare(
      'INSERT INTO links (source_url, target_url, in_link, out_link) VALUES (?, ?, ?, ?)',
    );
    this.#deleteOutgoingLinksStatement = database.prepare(
      'DELETE FROM links WHERE source_url = ? AND out_link IS NOT NULL',
    );
    this.#markQueuedStatement = database.prepare(`
      INSERT INTO urls (url, state) VALUES (?, 'queued')
      ON CONFLICT(url) DO UPDATE SET state = 'queued' WHERE urls.state = 'discovered'
    `);
  }

  static async open(path, metadata) {
    const release = await lockfile.lock(path, {
      realpath: false,
      retries: { retries: 11, minTimeout: 1000, factor: 1 },
    });
    let created = false;
    let database;
    try {
      if (metadata) {
        const file = openSync(path, 'wx', 0o600);
        closeSync(file);
        created = true;
      } else if (!existsSync(path)) {
        throw new Error(`Crawl file does not exist: ${path}`);
      }

      database = new DatabaseSync(path);
      database.exec(`
        PRAGMA busy_timeout = 10000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS metadata (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          version INTEGER NOT NULL,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS urls (
          url TEXT PRIMARY KEY,
          state TEXT NOT NULL,
          details TEXT NOT NULL DEFAULT '{}'
        );
        CREATE INDEX IF NOT EXISTS urls_state ON urls(state);
        CREATE TABLE IF NOT EXISTS links (
          id INTEGER PRIMARY KEY,
          source_url TEXT NOT NULL,
          target_url TEXT NOT NULL,
          in_link TEXT,
          out_link TEXT
        );
        CREATE INDEX IF NOT EXISTS links_source ON links(source_url, id);
        CREATE INDEX IF NOT EXISTS links_target ON links(target_url, id);
      `);

      const store = new CrawlStore(database, release);
      if (metadata) {
        store.metadata = metadata;
        database
          .prepare('INSERT INTO metadata (id, version, value) VALUES (1, ?, ?)')
          .run(SCHEMA_VERSION, JSON.stringify(metadata));
        database
          .prepare('INSERT INTO urls (url, state) VALUES (?, ?)')
          .run(metadata.startUrl, 'queued');
      } else {
        const saved = database.prepare('SELECT version, value FROM metadata WHERE id = 1').get();
        if (!saved || saved.version !== SCHEMA_VERSION) {
          throw new Error(
            'This crawl file is missing valid crawl metadata or uses an unsupported version.',
          );
        }
        store.metadata = JSON.parse(saved.value);
        database.prepare("UPDATE urls SET state = 'queued' WHERE state = 'running'").run();
      }
      store.#loadEncounteredCache();
      return store;
    } catch (error) {
      try {
        database?.close();
        if (created) unlinkSync(path);
      } finally {
        await release();
      }
      throw error;
    }
  }

  metadata;

  claimPending(limit) {
    this.#database.exec('BEGIN IMMEDIATE');
    try {
      const urls = this.#claimPendingStatement.all(limit).map(({ url }) => url);
      urls.forEach((url) => this.#markRunningStatement.run(url));
      this.#database.exec('COMMIT');
      return urls;
    } catch (error) {
      this.#database.exec('ROLLBACK');
      throw error;
    }
  }

  hasEncountered(url) {
    if (this.#queued.has(url)) return true;
    if (this.#encounteredUrls.get(url)) return true;
    if (!this.#hasEncounteredStatement.get(url)) return false;
    this.#rememberEncountered(url);
    return true;
  }

  /**
   * Adds a known URL to the bounded positive lookup cache, evicting the least
   * recently used entry when it reaches capacity.
   * @param {string} url
   */
  #rememberEncountered(url) {
    this.#encounteredUrls.set(url, true);
  }

  #loadEncounteredCache() {
    const urls = this.#database
      .prepare(`
      SELECT url FROM urls
      WHERE state IN ('queued', 'running', 'completed')
      ORDER BY rowid DESC
      LIMIT ?
    `)
      .all(ENCOUNTERED_CACHE_SIZE);
    urls.toReversed().forEach(({ url }) => this.#rememberEncountered(url));
  }

  getUrlInfo(url) {
    if (this.#responseUrls.has(url)) return this.#responseUrls.get(url);
    const row = this.#getUrlDetailsStatement.get(url);
    const info = {
      url,
      ...(row ? JSON.parse(row.details) : {}),
      inLinks: [],
      outLinks: [],
    };
    this.#responseUrls.set(url, info);
    return info;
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
      const { url, inLinks, outLinks, ...details } = info;
      return {
        url,
        inLinks: inLinks.slice(inLinksStart),
        outLinks,
        details: includeDetails ? details : undefined,
      };
    });
    this.#database.exec('BEGIN IMMEDIATE');
    try {
      this.#markCompletedStatement.run(requestedUrl);
      for (const change of changes) {
        if (change.details !== undefined) {
          this.#upsertUrlStatement.run(change.url, JSON.stringify(change.details));
          this.#deleteOutgoingLinksStatement.run(change.url);
          for (const link of change.outLinks) {
            const target = link.target || link.url;
            this.#insertLinkStatement.run(change.url, target, null, JSON.stringify(link));
          }
        } else {
          this.#ensureUrlStatement.run(change.url);
        }
        for (const link of change.inLinks) {
          this.#insertLinkStatement.run(link.source, change.url, JSON.stringify(link), null);
        }
      }
      for (const url of this.#queued) this.#markQueuedStatement.run(url);
      this.#database.exec('COMMIT');
      this.#rememberEncountered(requestedUrl);
      for (const url of this.#queued) this.#rememberEncountered(url);
      this.#changes.clear();
      this.#queued.clear();
      this.#responseUrls.clear();
    } catch (error) {
      this.#database.exec('ROLLBACK');
      throw error;
    }
  }

  *iterateUrls() {
    const placeholders = Array(REPORT_BATCH_SIZE).fill('?').join(', ');
    const page = this.#database.prepare(
      `SELECT rowid, url, details FROM urls WHERE rowid > ? ORDER BY rowid LIMIT ${REPORT_BATCH_SIZE}`,
    );
    const inLinks = this.#database.prepare(
      `SELECT target_url, in_link FROM links WHERE target_url IN (${placeholders}) AND in_link IS NOT NULL ORDER BY target_url, id`,
    );
    const outLinks = this.#database.prepare(
      `SELECT source_url, out_link FROM links WHERE source_url IN (${placeholders}) AND out_link IS NOT NULL ORDER BY source_url, id`,
    );
    let lastRowId = 0;
    while (true) {
      const rows = page.all(lastRowId);
      if (rows.length === 0) return;
      const urlValues = rows.map(({ url }) => url);
      const parameters = [...urlValues, ...Array(REPORT_BATCH_SIZE - urlValues.length).fill(null)];
      const inLinksByUrl = new Map();
      for (const { target_url: targetUrl, in_link: link } of inLinks.all(...parameters)) {
        if (!inLinksByUrl.has(targetUrl)) inLinksByUrl.set(targetUrl, []);
        inLinksByUrl.get(targetUrl).push(JSON.parse(link));
      }
      const outLinksByUrl = new Map();
      for (const { source_url: sourceUrl, out_link: link } of outLinks.all(...parameters)) {
        if (!outLinksByUrl.has(sourceUrl)) outLinksByUrl.set(sourceUrl, []);
        outLinksByUrl.get(sourceUrl).push(JSON.parse(link));
      }
      for (const row of rows) {
        lastRowId = row.rowid;
        yield [
          row.url,
          {
            url: row.url,
            ...JSON.parse(row.details),
            inLinks: inLinksByUrl.get(row.url) || [],
            outLinks: outLinksByUrl.get(row.url) || [],
          },
        ];
      }
    }
  }

  *iterateLinks(direction) {
    const column = direction === 'in' ? 'in_link' : 'out_link';
    const source = direction === 'in' ? 'target_url' : 'source_url';
    const page = this.#database.prepare(
      `SELECT id, ${column} AS link, ${source} AS url FROM links WHERE ${column} IS NOT NULL AND id > ? ORDER BY id LIMIT 128`,
    );
    let lastId = 0;
    while (true) {
      const rows = page.all(lastId);
      if (rows.length === 0) return;
      for (const row of rows) {
        lastId = row.id;
        yield direction === 'in'
          ? { ...JSON.parse(row.link), target: row.url }
          : { ...JSON.parse(row.link), source: row.url };
      }
    }
  }

  toObject() {
    return Object.fromEntries(this.iterateUrls());
  }

  async close() {
    try {
      this.#database.close();
    } finally {
      await this.#release();
    }
  }
}
