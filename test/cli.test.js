import assert from 'assert';
import { exec as execCb, spawn } from 'child_process';
import { promisify } from 'util';
import { appendFileSync, existsSync, rmSync } from 'fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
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

  it('can write the same report when a checkpoint is already complete', async () => {
    const crawl = await exec(
      'node src/cli.js -x --checkpoint dist/crawl.jsonl http://localhost:8000/index.html',
    );
    const resumed = await exec('node src/cli.js --resume dist/crawl.jsonl');
    assert.deepStrictEqual(JSON.parse(resumed.stdout), JSON.parse(crawl.stdout));
    await assert.rejects(() =>
      exec('node src/cli.js --resume dist/crawl.jsonl --output-json dist/crawl.jsonl'),
    );
    await assert.rejects(() =>
      exec('node src/cli.js --checkpoint dist/crawl.jsonl http://localhost:8000/index.html'),
    );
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
    const checkpoint = 'dist/interrupted.jsonl';
    const pending = once(fixture, 'pendingRequest');
    const child = spawn(
      process.execPath,
      ['src/cli.js', '-c', '1', '-u', 'Resume test', '--checkpoint', checkpoint, start],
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
      appendFileSync(checkpoint, '{"requestedUrl":"incomplete');
      const { stdout } = await exec(`node src/cli.js --resume ${checkpoint}`);
      const report = JSON.parse(stdout);
      assert.strictEqual(report[start].statusCode, 302);
      assert.strictEqual(report[`${start}root`].meta.title, 'Saved page');
      assert.strictEqual(report[`${start}pending`].meta.title, 'Retried page');
      assert.deepStrictEqual(report[`${start}pending`].inLinks, [
        { source: `${start}root`, type: 'resource', text: 'Pending' },
      ]);
      assert.deepStrictEqual(requests, ['/', '/root', '/pending', '/pending', '/queued', '/new']);
      assert.deepStrictEqual([...userAgents], ['Resume test']);
      const resumedAgain = await exec(`node src/cli.js --resume ${checkpoint}`);
      assert.deepStrictEqual(JSON.parse(resumedAgain.stdout), report);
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
