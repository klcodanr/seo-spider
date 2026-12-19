#!/usr/bin/env node
import { program, InvalidArgumentError } from 'commander';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat } from 'fs/promises';
import { basename, join, dirname } from 'path';
import { tmpdir } from 'os';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { json2csv } from 'json-2-csv';
import { createRequire } from 'node:module';
import { Progress } from './progress.js';
import { SeoSpider } from './index.js';
import { CrawlStore } from './crawl-store.js';

const require = createRequire(import.meta.url);

const { version } = require('../package.json');

class Cli {
  static async #checkDirectory(dir) {
    try {
      const stats = await lstat(dir);
      if (!stats.isDirectory()) {
        throw new Error(`Invalid directory: ${dir}`);
      }
    } catch (err) {
      if (err.code === 'ENOENT') {
        await mkdir(dir, { recursive: true });
      } else {
        throw err;
      }
    }
  }

  static async #checkFile(file, crawlFilePath, resumeStats) {
    await Cli.#checkDirectory(dirname(file));
    if (crawlFilePath && join(await realpath(dirname(file)), basename(file)) === crawlFilePath) {
      throw new Error('The report and crawl file must use different files.');
    }
    try {
      const stats = await lstat(file);
      if (!stats.isFile()) {
        throw new Error(`Invalid file: ${file}`);
      }
      if (resumeStats && stats.dev === resumeStats.dev && stats.ino === resumeStats.ino) {
        throw new Error('The report and crawl file must use different files.');
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        throw err;
      } // otherwise the file doesn't exist which is fine
    }
  }

  /**
   * Parses the value into a number
   * @param {string} value
   * @returns {number|undefined}
   */
  static #parseInteger(value) {
    let parsedValue;
    if (value) {
      parsedValue = parseInt(value, 10);
      if (Number.isNaN(parsedValue)) {
        throw new InvalidArgumentError('Not a number.');
      }
    }
    return parsedValue;
  }

  /**
   * Parses the value into an array of strings
   * @param {string} value
   * @returns {string[]|undefined}
   */
  static #parseArray(value) {
    if (value) {
      return value.split(/,/g);
    }
    return undefined;
  }

  #options;

  #start;

  constructor(argv) {
    program
      .version(version)
      .name('seo-spider')
      .showHelpAfterError()
      .description(
        'Crawl websites and extract relevant information including metadata and in/out links',
      )
      .argument('[startUrl]', 'The start URL for the crawl (omit when resuming)')
      .option(
        '-a, --allowed-hosts <allowedHosts>',
        'The list of hosts which will be crawled. The hostname of the start URL will be added to this list',
        Cli.#parseArray,
      )
      .option('-d, --debug', 'Enable debug logging')
      .option(
        '-e, --extract-headers <extractHeaders>',
        'Header names to extract from the response',
        Cli.#parseArray,
      )
      .option(
        '-m, --extract-meta-tags <extractMetaTags>',
        'Meta tags to extract from the response HEAD',
        Cli.#parseArray,
      )
      .option(
        '-c, --max-connections <maxConnections>',
        'The maximum number of connections, 10 by default',
        Cli.#parseInteger,
      )
      .option('--referer <referer>', 'Set the referrer header on the requests')
      .option(
        '--retry-timeout <retryTimeout>',
        'Set the retry timeout for the requests',
        Cli.#parseInteger,
      )
      .option(
        '-i, --ignore-hosts <ignoreHosts>',
        'A comma separated list of hostnames to ignore and neither crawl nor check',
        Cli.#parseArray,
      )
      .option(
        '-x, --ignore-external',
        'Ignore all external hosts, external hosts will neither be crawled nor checked',
      )
      .option(
        '-p, --ignore-pattern <ignorePattern>',
        'Ignore urls matching the specified pattern. These urls will neither be crawled nor checked',
      )
      .option('-l, --rate-limit <rateLimit>', 'the rate limit in milliseconds', Cli.#parseInteger)
      .option(
        '-t, --timeout <timeout>',
        'the maximum duration before a request will be aborted in milliseconds',
        Cli.#parseInteger,
      )
      .option('-u, --user-agent <userAgent>', 'Set the user-agent header', `SEO-Spider/${version}`)
      .option('--link-selector <linkSelector>', 'Override the link selector')
      .option(
        '--resource-link-selector <resourceLinkSelector>',
        'Override the resource link selector',
      )
      .option('--media-link-selector <mediaLinkSelector>', 'Override the media link selector')
      .option(
        '--output-csv <directory>',
        'Write the output as CSV files to the specified directory',
      )
      .option('--output-json [type]', 'Write the output a JSON file')
      .option(
        '--checkpoint [file]',
        'Deprecated and ignored; crawl state is stored beside report output',
      )
      .option('--resume', 'Resume the crawl associated with the report output directory')
      .option('--config <config>', 'Use a configuration JSON file');

    program.parse(argv || process.argv);

    this.#start = program.args[0];
    this.#options = program.opts();
  }

  async run() {
    process.stderr.write(`SEO Spider v${version}\n`);
    if (this.#options.config) {
      const config = JSON.parse(await readFile(this.#options.config));
      this.#options = { ...config, ...this.#options };
    }
    const { resume } = this.#options;
    const resumeOptions = ['resume', 'outputCsv', 'outputJson', 'checkpoint'];
    if (
      resume &&
      (this.#start ||
        Object.keys(this.#options).some(
          (key) => program.getOptionValueSource(key) === 'cli' && !resumeOptions.includes(key),
        ))
    ) {
      program.error(
        '--resume uses the original crawl settings; only output options may be supplied.',
      );
    }
    if (!resume && !this.#start) {
      program.error("error: missing required argument 'startUrl'");
    }
    const { storePath, temporaryDirectory } = await this.validateParams(resume);
    const options = { ...this.#options };
    ['checkpoint', 'config', ...resumeOptions].forEach((key) => delete options[key]);
    const store = await CrawlStore.open(
      storePath,
      resume
        ? undefined
        : {
            startUrl: this.#start,
            options,
          },
    );
    try {
      const crawlOptions = store.metadata.options;
      const progress = new Progress(crawlOptions);
      const spider = new SeoSpider(store.metadata.startUrl, crawlOptions, progress, store);
      const interrupt = () => {
        process.stderr.write('Caught interrupt, writing output');
        this.output(spider).then(() => process.exit());
      };
      process.once('SIGINT', interrupt);
      try {
        await spider.crawl();
      } finally {
        process.off('SIGINT', interrupt);
      }
      await this.output(spider);
    } finally {
      await store.close();
      if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }

  async output(spider) {
    if (this.#options.outputCsv) {
      await Cli.#writeCsv(
        join(this.#options.outputCsv, 'urls.csv'),
        function* urlRows() {
          for (const [, info] of spider.iterateUrls()) yield info;
        },
        ['inLinks', 'outLinks'],
      );
      await Cli.#writeCsv(join(this.#options.outputCsv, 'inlinks.csv'), () =>
        spider.iterateLinks('in'),
      );
      await Cli.#writeCsv(join(this.#options.outputCsv, 'outlinks.csv'), () =>
        spider.iterateLinks('out'),
      );
    } else if (typeof this.#options.outputJson === 'string') {
      await Cli.#writeJson(this.#options.outputJson, spider.iterateUrls());
      process.stderr.write(`Report written to ${this.#options.outputJson}\n`);
    } else {
      await Cli.#writeJson(process.stdout, spider.iterateUrls());
    }
  }

  static async #writeJson(destination, entries) {
    async function* jsonChunks() {
      yield '{';
      let first = true;
      for (const [url, info] of entries) {
        yield `${first ? '\n' : ',\n'}  ${JSON.stringify(url)}: ${JSON.stringify(info, null, 2).replace(/\n/g, '\n  ')}`;
        first = false;
      }
      if (!first) yield '\n';
      yield '}';
    }
    const output = typeof destination === 'string' ? createWriteStream(destination) : destination;
    await pipeline(Readable.from(jsonChunks()), output, { end: typeof destination === 'string' });
  }

  static async #writeCsv(file, createRows, excludeKeys = []) {
    const rows = createRows();
    const fields = new Set();
    const collect = (value, prefix = '') => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        if (prefix) fields.add(prefix);
        return;
      }
      const keys = Object.keys(value);
      if (keys.length === 0 && prefix) fields.add(prefix);
      keys.forEach((key) => {
        const path = prefix ? `${prefix}.${key}` : key;
        if (!excludeKeys.includes(key) && !excludeKeys.includes(path)) collect(value[key], path);
      });
    };
    for (const row of rows) collect(row);
    if (fields.size === 0) {
      await pipeline(Readable.from([]), createWriteStream(file));
      return;
    }
    const keys = [...fields];
    const header = (await json2csv([{}], { keys })).split(/\r?\n/, 1)[0];
    async function* csvChunks() {
      yield `${header}\n`;
      for (const row of createRows()) {
        // Keep only one converted record in memory while honoring output backpressure.
        yield `${await json2csv([row], { keys, prependHeader: false })}\n`;
      }
    }
    await pipeline(Readable.from(csvChunks()), createWriteStream(file));
  }

  async validateParams(resume) {
    const outputDirectory =
      this.#options.outputCsv ||
      (typeof this.#options.outputJson === 'string'
        ? dirname(this.#options.outputJson)
        : undefined);
    if (resume && !outputDirectory) {
      throw new Error(
        '--resume requires --output-json <file> or --output-csv <directory> to locate the crawl database.',
      );
    }

    let storePath;
    let temporaryDirectory;
    if (outputDirectory) {
      await Cli.#checkDirectory(outputDirectory);
      const stateDirectory = join(await realpath(outputDirectory), '.seo-spider');
      await mkdir(stateDirectory, { recursive: true });
      storePath = join(stateDirectory, 'crawl.sqlite');
    } else {
      temporaryDirectory = await mkdtemp(join(tmpdir(), 'seo-spider-'));
      storePath = join(temporaryDirectory, 'crawl.sqlite');
    }

    let storeStats;
    try {
      storeStats = await stat(storePath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (this.#options.outputCsv) {
      await Promise.all(
        ['urls.csv', 'inlinks.csv', 'outlinks.csv'].map((name) =>
          Cli.#checkFile(join(this.#options.outputCsv, name), storePath, storeStats),
        ),
      );
    } else if (typeof this.#options.outputJson === 'string') {
      await Cli.#checkFile(this.#options.outputJson, storePath, storeStats);
    }
    return { storePath, temporaryDirectory };
  }
}

await new Cli().run();
