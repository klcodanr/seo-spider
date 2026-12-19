import assert from 'assert';
import { exec as execCb, spawn } from 'child_process';
import { promisify } from 'util';
import { existsSync, readFileSync, rmSync } from 'fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import { Server } from './server.js';

async function exec(command) {
  const res = await promisify(execCb)(command);
  console.log(`CMD: ${command}`);
  console.log(`OUT: ${res.stdout}`);
  console.log(`ERR: ${res.stderr}`);
  return res;
}

const server = new Server();

function assertArrayContentsEqual(array1, array2) {
  assert.strictEqual(
    JSON.stringify(array1.sort(), null, 2),
    JSON.stringify(array2.sort(), null, 2),
  );
}

describe('cli Tests', () => {
  beforeAll(async () => server.start());
  beforeEach(() => {
    try {
      rmSync('dist', { recursive: true });
    } catch {
      // just ignore
    }
  });
  afterAll(() => server.stop());

  it('can crawl', async () => {
    const res = await exec('node src/cli.js http://localhost:8000/index.html');
    const report = JSON.parse(res.stdout);

    assertArrayContentsEqual(Object.keys(report), [
      'http://localhost:8000/',
      'http://localhost:8000/config.json',
      'http://localhost:8000/index.html',
      'http://localhost:8000/invalidpage.html',
      'http://localhost:8000/page2.html',
      'http://localhost:8000/an-image.png',
      'http://127.0.0.1:8000/page2.html',
    ]);
    assert.ok(res.stderr.includes('SEO Spider'));
  });

  it('batches report link lookups without losing links across URL pages', async () => {
    const pageCount = 140;
    const fixture = createServer((req, res) => {
      const page = Number(req.url.slice('/page/'.length));
      const next = page + 1;
      const link = next < pageCount ? `<a href="/page/${next}">Page ${next}</a>` : '';
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<html><body>${link}</body></html>`);
    });
    fixture.listen(0, '127.0.0.1');
    await once(fixture, 'listening');
    const start = `http://127.0.0.1:${fixture.address().port}/page/0`;
    const urlForPage = (page) => start.replace('/page/0', `/page/${page}`);
    const reportFile = 'dist/batched/report.json';
    try {
      await exec(`node src/cli.js --output-json ${reportFile} ${start}`);
      const report = JSON.parse(readFileSync(reportFile));
      assert.strictEqual(Object.keys(report).length, pageCount);
      assert.deepStrictEqual(report[start].outLinks, [
        { text: 'Page 1', target: urlForPage(1), type: 'resource' },
      ]);
      const lastUrl = urlForPage(pageCount - 1);
      assert.deepStrictEqual(report[lastUrl].inLinks, [
        {
          text: `Page ${pageCount - 1}`,
          source: urlForPage(pageCount - 2),
          type: 'resource',
        },
      ]);
      assert.deepStrictEqual(report[lastUrl].outLinks, []);
    } finally {
      await new Promise((resolve) => {
        fixture.close(resolve);
      });
    }
  });

  it('can ignore external', async () => {
    const res = await exec('node src/cli.js -x http://localhost:8000/index.html');
    const report = JSON.parse(res.stdout);
    assertArrayContentsEqual(Object.keys(report), [
      'http://localhost:8000/',
      'http://localhost:8000/config.json',
      'http://localhost:8000/index.html',
      'http://localhost:8000/invalidpage.html',
      'http://localhost:8000/an-image.png',
      'http://localhost:8000/page2.html',
    ]);
    assert.ok(res.stderr.includes('SEO Spider'));
  });

  it('can extract links from a large compressed page', async () => {
    const body = gzipSync(
      [
        '<html><head><title>Large page</title></head><body>',
        '<div><a href="#section">Skip</a></div>'.repeat(20000),
        '<a href="/destination" title="Read more">One &amp; two</a></body></html>',
      ].join(''),
    );
    const fixture = createServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-encoding': 'gzip',
        });
        res.end(body);
      } else {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('<a href="/not-html">Ignored</a>');
      }
    });
    fixture.listen(0, '127.0.0.1');
    await once(fixture, 'listening');
    try {
      const start = `http://127.0.0.1:${fixture.address().port}/`;
      const target = `${start}destination`;
      const { stdout } = await exec(`node src/cli.js ${start}`);
      const report = JSON.parse(stdout);
      assert.deepStrictEqual(Object.keys(report), [start, target]);
      assert.strictEqual(report[start].meta.title, 'Large page');
      assert.deepStrictEqual(report[start].outLinks, [
        {
          title: 'Read more',
          text: 'One & two',
          target,
          type: 'resource',
        },
      ]);
      assert.strictEqual(report[target].statusCode, 200);
    } finally {
      await new Promise((resolve) => {
        fixture.close(resolve);
      });
    }
  });

  it('can limit connections', async () => {
    const res = await exec('node src/cli.js -c 1 http://localhost:8000/index.html');
    const report = JSON.parse(res.stdout);
    assert.ok(report);
  });

  it('can set allowed hosts', async () => {
    const res = await exec('node src/cli.js -a host1,127.0.0.1 http://localhost:8000/index.html');
    const report = JSON.parse(res.stdout);
    assert.ok(report);
  });

  it('can ignore url patterns', async () => {
    const res = await exec('node src/cli.js -p page2.html http://localhost:8000/index.html');
    const report = JSON.parse(res.stdout);
    assert.ok(!Object.keys(report).includes('http://localhost:8000/page2.html'));
  });

  it('can specify config file', async () => {
    const res = await exec(
      'node src/cli.js --config test/res/config.json http://localhost:8000/index.html',
    );
    const report = JSON.parse(res.stdout);
    assert.ok(!Object.keys(report).includes('http://localhost:8000/page2.html'));
  });

  it('can write JSON', async () => {
    const res = await exec(
      'node src/cli.js --output-json dist/test-report.json http://localhost:8000/index.html ',
    );
    assert.strictEqual(res.stdout, '');
    assert.ok(existsSync('dist/test-report.json'));
  });

  it('stores crawl state beside report output and resumes it from there', async () => {
    await exec(
      'node src/cli.js -x --checkpoint dist/ignored.sqlite --output-json dist/crawl/report.json http://localhost:8000/index.html',
    );
    const databasePath = 'dist/crawl/.seo-spider/crawl.sqlite';
    assert.ok(existsSync(databasePath));
    const database = new DatabaseSync(databasePath);
    try {
      const plan = database
        .prepare(
          "EXPLAIN QUERY PLAN SELECT url FROM urls WHERE state = 'queued' ORDER BY rowid LIMIT ?",
        )
        .all(10);
      assert.ok(plan.some(({ detail }) => detail.includes('urls_state')));
    } finally {
      database.close();
    }
    assert.ok(!existsSync('dist/ignored.sqlite'));
    await exec(
      'node src/cli.js --resume --checkpoint dist/ignored-resume.sqlite --output-json dist/crawl/resumed.json',
    );
    assert.ok(!existsSync('dist/ignored-resume.sqlite'));
    assert.deepStrictEqual(
      JSON.parse(readFileSync('dist/crawl/resumed.json')),
      JSON.parse(readFileSync('dist/crawl/report.json')),
    );
    await assert.rejects(() => exec('node src/cli.js --resume'));
  });

  it('resumes pending requests without repeating completed ones after a hard crash', async () => {
    const requests = [];
    const userAgents = new Set();
    let interrupted = false;
    const fixture = createServer((req, res) => {
      requests.push(req.url);
      userAgents.add(req.headers['user-agent']);
      if (req.url === '/') {
        res.writeHead(302, { location: '/root' });
        res.end();
      } else if (req.url === '/pending' && !interrupted) {
        fixture.emit('pendingRequest');
      } else {
        res.writeHead(200, { 'content-type': 'text/html' });
        const pages = {
          '/root':
            '<head><title>Saved page</title></head><a href="/pending">Pending</a><a href="/queued">Queued</a>',
          '/pending':
            '<head><title>Retried page</title></head><a href="/">Home</a><a href="/new">New</a>',
        };
        res.end(pages[req.url]);
      }
    });
    fixture.listen(0, '127.0.0.1');
    await once(fixture, 'listening');
    const start = `http://127.0.0.1:${fixture.address().port}/`;
    const reportFile = 'dist/interrupted/report.json';
    const pending = once(fixture, 'pendingRequest');
    const child = spawn(
      process.execPath,
      ['src/cli.js', '-c', '1', '-u', 'Resume test', '--output-json', reportFile, start],
      { stdio: 'ignore' },
    );
    const exited = once(child, 'exit');
    try {
      await Promise.race([
        pending,
        exited.then(() => assert.fail('Crawl exited before the pending request')),
      ]);
      child.kill('SIGKILL');
      await exited;
      interrupted = true;
      await exec(`node src/cli.js --resume --output-json ${reportFile}`);
      const report = JSON.parse(readFileSync(reportFile));
      assert.strictEqual(report[start].statusCode, 302);
      assert.strictEqual(report[`${start}root`].meta.title, 'Saved page');
      assert.strictEqual(report[`${start}pending`].meta.title, 'Retried page');
      assert.deepStrictEqual(report[`${start}pending`].inLinks, [
        { source: `${start}root`, type: 'resource', text: 'Pending' },
      ]);
      assert.deepStrictEqual(requests, ['/', '/root', '/pending', '/pending', '/queued', '/new']);
      assert.deepStrictEqual([...userAgents], ['Resume test']);
      await exec(`node src/cli.js --resume --output-json ${reportFile}`);
      assert.deepStrictEqual(JSON.parse(readFileSync(reportFile)), report);
      assert.strictEqual(requests.length, 6);
    } finally {
      child.kill('SIGKILL');
      await new Promise((resolve) => {
        fixture.close(resolve);
      });
    }
  }, 20000);

  it('can extract meta tags', async () => {
    const res = await exec('node src/cli.js -m keywords http://localhost:8000/index.html ');
    const { meta } = JSON.parse(res.stdout)['http://localhost:8000/'];
    assert.strictEqual(Object.keys(meta).length, 1);
    assert.strictEqual(
      JSON.parse(res.stdout)['http://localhost:8000/'].meta.keywords,
      "Like it's 1999",
    );
  });

  it('can write csv', async () => {
    const res = await exec(
      'node src/cli.js --output-csv dist/csv http://localhost:8000/index.html',
    );
    assert.strictEqual(res.stdout, '');
    assert.ok(existsSync('dist/csv/inlinks.csv'));
    assert.ok(existsSync('dist/csv/outlinks.csv'));
    assert.ok(existsSync('dist/csv/urls.csv'));
  });

  it('fails with invalid directory', async () => {
    await assert.rejects(() =>
      exec('node src/cli.js --output-csv package.json http://localhost:8000/index.html'),
    );
  });

  it('can handle request failure', async () => {
    const fixture = createServer((req) => req.socket.destroy());
    fixture.listen(0, '127.0.0.1');
    await once(fixture, 'listening');
    try {
      const start = `http://127.0.0.1:${fixture.address().port}/`;
      const { stdout } = await exec(`node src/cli.js -t 10 --retry-timeout 10 ${start}`);
      assert.strictEqual(JSON.parse(stdout)[start].statusCode, 'ERROR');
    } finally {
      fixture.close();
    }
  });
});
