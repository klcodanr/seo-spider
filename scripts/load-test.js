#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { parseArgs, promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import {
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const execFileAsync = promisify(execFile);
const MEBIBYTE = 1024 * 1024;

function parsePositiveInteger(value, name, minimum = 1) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new Error(`${name} must be an integer greater than or equal to ${minimum}.`);
  }
  return parsed;
}

function getOptions() {
  const { values } = parseArgs({
    options: {
      pages: { type: 'string', default: '100000' },
      'random-links': { type: 'string', default: '10' },
      connections: { type: 'string', default: '10' },
      seed: { type: 'string', default: '42' },
      'output-dir': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(`Usage: npm run load-test -- [options]

Options:
  --pages <count>          Reachable pages to crawl (default: 100000)
  --random-links <count>   Additional random links per page (default: 10)
  --connections <count>    Maximum concurrent requests (default: 10)
  --seed <number>          Seed for repeatable random links (default: 42)
  --output-dir <directory> Keep the report and SQLite database here
  -h, --help               Show this help
`);
    process.exit(0);
  }
  const pages = parsePositiveInteger(values.pages, '--pages', 2);
  const randomLinks = parsePositiveInteger(values['random-links'], '--random-links', 0);
  if (randomLinks > pages - 2) {
    throw new Error('--random-links must be no greater than --pages minus 2.');
  }
  return {
    pages,
    randomLinks,
    connections: parsePositiveInteger(values.connections, '--connections'),
    seed: parsePositiveInteger(values.seed, '--seed', 0),
    outputDirectory: values['output-dir'] ? resolve(values['output-dir']) : undefined,
  };
}

function randomTargets(page, options) {
  const modulus = 2147483647;
  const seedPart = options.seed % (modulus - 1);
  const pagePart = (page + 1) % (modulus - 1);
  let state = (seedPart + pagePart) % (modulus - 1);
  state += 1;
  const targets = new Set([page]);
  if (page + 1 < options.pages) targets.add(page + 1);
  const random = () => {
    state = (state * 48271) % modulus;
    return state;
  };
  const result = [];
  while (result.length < options.randomLinks) {
    const target = random() % options.pages;
    if (!targets.has(target)) {
      targets.add(target);
      result.push(target);
    }
  }
  return result;
}

function pageHtml(page, options) {
  const links = [];
  if (page + 1 < options.pages) links.push(page + 1);
  links.push(...randomTargets(page, options));
  return `<html><head><title>Page ${page}</title></head><body>${links
    .map((target) => `<a href="/page/${target}">Page ${target}</a>`)
    .join('')}</body></html>`;
}

async function sampleRss(pid) {
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'rss=', '-p', String(pid)]);
    const kibibytes = Number(stdout.trim());
    return Number.isFinite(kibibytes) ? kibibytes * 1024 : undefined;
  } catch {
    return undefined;
  }
}

async function monitorRss(child, serverRequests) {
  const closed = once(child, 'close');
  let peakRss = 0;
  let monitoring = true;
  const monitor = (async () => {
    while (monitoring) {
      // eslint-disable-next-line no-await-in-loop
      const rss = await sampleRss(child.pid);
      if (rss) peakRss = Math.max(peakRss, rss);
      process.stderr.write(
        `\rServed ${serverRequests.count.toLocaleString()} requests; peak crawler RSS ${(peakRss / MEBIBYTE).toFixed(1)} MiB`,
      );
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolveDelay) => {
        setTimeout(resolveDelay, 1000);
      });
    }
  })();
  await closed;
  monitoring = false;
  await monitor;
  process.stderr.write('\n');
  return peakRss;
}

async function run() {
  const options = getOptions();
  const temporaryDirectory = !options.outputDirectory;
  const outputDirectory = options.outputDirectory
    || mkdtempSync(join(tmpdir(), 'seo-spider-load-test-'));
  const reportPath = join(outputDirectory, 'report.json');
  const databasePath = join(outputDirectory, '.seo-spider', 'crawl.sqlite');
  if (existsSync(reportPath) || existsSync(databasePath)) {
    throw new Error(`Load-test output already exists; choose a fresh directory: ${outputDirectory}`);
  }

  let requestCount = 0;
  const server = createServer((request, response) => {
    const match = /^\/page\/(\d+)$/.exec(new URL(request.url, 'http://localhost').pathname);
    const page = match && Number(match[1]);
    if (page === false || page === null || page >= options.pages) {
      response.writeHead(404).end('Not found');
      return;
    }
    requestCount += 1;
    const body = pageHtml(page, options);
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': Buffer.byteLength(body),
    }).end(body);
  });

  let child;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    const startUrl = `http://127.0.0.1:${port}/page/0`;
    const cliPath = resolve('src/cli.js');
    const tail = [];
    child = spawn(process.execPath, [
      cliPath,
      '-c', String(options.connections),
      '-l', '0',
      '-x',
      '--output-json', reportPath,
      startUrl,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.on('data', (chunk) => {
      tail.push(chunk);
      while (tail.reduce((size, item) => size + item.length, 0) > 8192) tail.shift();
    });

    process.stderr.write(
      `Crawling ${options.pages.toLocaleString()} generated pages (${options.randomLinks} random links/page, ${options.connections} connections)\n`,
    );
    const started = Date.now();
    const peakRss = await monitorRss(child, {
      get count() {
        return requestCount;
      },
    });
    const elapsedSeconds = (Date.now() - started) / 1000;
    if (child.exitCode !== 0) {
      throw new Error(`Crawler exited with code ${child.exitCode}:\n${Buffer.concat(tail).toString()}`);
    }

    const database = new DatabaseSync(databasePath);
    const urlCounts = database.prepare(`
      SELECT COUNT(*) AS total,
        SUM(CASE WHEN state = 'completed' THEN 1 ELSE 0 END) AS completed
      FROM urls
    `).get();
    const linkCounts = database.prepare(`
      SELECT SUM(CASE WHEN out_link IS NOT NULL THEN 1 ELSE 0 END) AS outgoing,
        SUM(CASE WHEN in_link IS NOT NULL THEN 1 ELSE 0 END) AS incoming
      FROM links
    `).get();
    database.close();

    const results = {
      expectedPages: options.pages,
      requestedPages: requestCount,
      storedUrls: urlCounts.total,
      completedUrls: urlCounts.completed,
      storedOutgoingLinks: linkCounts.outgoing,
      storedIncomingLinks: linkCounts.incoming,
      elapsedSeconds: Number(elapsedSeconds.toFixed(1)),
      pagesPerSecond: Number((requestCount / elapsedSeconds).toFixed(1)),
      peakCrawlerRssMiB: peakRss ? Number((peakRss / MEBIBYTE).toFixed(1)) : null,
      reportSizeMiB: Number((statSync(reportPath).size / MEBIBYTE).toFixed(1)),
      databaseSizeMiB: Number((statSync(databasePath).size / MEBIBYTE).toFixed(1)),
      outputDirectory: temporaryDirectory ? '(temporary; removed after this run)' : outputDirectory,
    };
    process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
    if (requestCount !== options.pages || urlCounts.total !== options.pages
      || urlCounts.completed !== options.pages
      || linkCounts.outgoing !== linkCounts.incoming) {
      throw new Error('Load-test validation failed: page or link counts did not match expectations.');
    }
  } finally {
    if (child && child.exitCode === null) child.kill('SIGTERM');
    if (server.listening) {
      await new Promise((resolveClose) => {
        server.close(() => resolveClose());
      });
    }
    if (temporaryDirectory) rmSync(outputDirectory, { recursive: true, force: true });
  }
}

try {
  await run();
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
