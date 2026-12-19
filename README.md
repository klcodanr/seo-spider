[![License: ISC](https://img.shields.io/badge/License-ISC-blue.svg)](https://opensource.org/licenses/ISC) ![Build Status](https://img.shields.io/github/actions/workflow/status/klcodanr/seo-spider/.github%2Fworkflows%2Frelease.yml)


# SEO Spider

A CLI spider for crawling websites and exporting the results as JSON or CSV files. Included functionality:

 - Extract Headers
 - Extract Meta Tags
 - Exclude internal URLs
 - Allow crawling multiple domains
 - Capture in and out links
 - Rate limiting and retries

Requires Node.js 22.13 or newer.

## Installation

Install globally with:

    npm i seo-spider -g

or use with npx:

    npx seo-spider https://mysite.com

## Use


```
Usage: seo-spider [options] [startUrl]

Crawl websites and extract relevant information including metadata and in/out links

Arguments:
  startUrl                                                 The start URL for the crawl (omit when resuming)

Options:
  -V, --version                                            output the version number
  -a, --allowed-hosts <allowedHosts>                       The list of hosts which will be crawled. The hostname of the start URL will be added to this list
  -d, --debug                                              Enable debug logging
  -e, --extract-headers <extractHeaders>                   Header names to extract from the response
  -m, --extract-meta-tags <extractMetaTags>                Meta tags to extract from the response HEAD
  -c <maxConnections>, --max-connections <maxConnections>  The maximum number of connections, 10 by default
  --referer <referer>                                      Set the referrer header on the requests
  --retry-timeout <retryTimeout>                           Set the retry timeout for the requests
  -i, --ignore-hosts <ignoreHosts>                         A comma separated list of hostnames to ignore and neither crawl nor check
  -x, --ignore-external                                    Ignore all external hosts, external hosts will neither be crawled nor checked
  -p, --ignore-pattern <ignorePattern>                     Ignore urls matching the specified pattern. These urls will neither be crawled nor checked
  -l, --rate-limit <rateLimit>                             the rate limit in milliseconds
  -t, --timeout <timeout>                                  the maximum duration before a request will be aborted in milliseconds
  -u, --user-agent <userAgent>                             Set the user-agent header (default: "SEO-Spider/1.0.0")
  --link-selector <linkSelector>                           Override the link selector
  --resource-link-selector <resourceLinkSelector>          Override the resource link selector
  --media-link-selector <mediaLinkSelector>                Override the media link selector
  --output-csv <directory>                                 Write the output as CSV files to the specified directory
  --output-json [type]                                     Write the output a JSON file
  --checkpoint [file]                                      Deprecated and ignored; crawl state is stored beside report output
  --resume                                                 Resume the crawl associated with the report output directory
  --config <config>                                        Use a configuration JSON file
  -h, --help                                               display help for command
```

## Resuming an interrupted crawl

When writing JSON or CSV output, crawl settings, URL results, links, and queued
work are saved in a SQLite database under a hidden `.seo-spider` directory beside
the report output:

```sh
npx seo-spider https://example.com/ --output-json reports/report.json
```

If the process crashes, resume using an output path in the same directory:

```sh
npx seo-spider --resume --output-json reports/report.json
```

The SQLite database is the crawl's source of truth: the crawler does not retain
all discovered URLs and links in memory. Reports are streamed from the database
to JSON or CSV. Resume uses the original crawl settings, skips completed URLs,
and retries unfinished requests. The same directory can be resumed again after
another interruption. After a hard crash, it may wait up to about 11 seconds for
the previous writer's lock to expire. Use a different output directory for a
fresh crawl. When output is printed to stdout, the CLI uses a temporary SQLite
database and removes it after writing the report, so that crawl cannot be resumed.
The legacy `--checkpoint` flag is accepted but ignored; crawl state is stored beside
the report output instead.

The crawl database uses SQLite WAL mode with `synchronous=NORMAL`. This keeps the
database consistent and protects committed work from process crashes, while
avoiding a disk sync after every transaction. A system crash or power loss can
still discard recent crawl progress; the interrupted work will be retried on
resume.

## Load testing

Run the opt-in load test with a local synthetic site that generates each response
on demand (no page files are created). Pages form a crawlable chain and each page
also links to 10 deterministic random pages by default:

```sh
npm run load-test -- --pages 100000 --random-links 10 --connections 20
```

The harness reports crawl duration, peak crawler RSS, generated request count,
SQLite URL/link counts, and report/database sizes. Output artifacts use a
temporary directory and are removed after the run. Pass `--output-dir <directory>`
to retain the JSON report and SQLite database; the directory must be fresh. Use
`--seed <number>` to reproduce the same random links.

## Configuration JSON

To support reusing parameters, specify a JSON file with the `--config` option, for example: 

    npx seo-spider --config config.json http://mysite.com

The configuration JSON file must match the schema of the [SeoSpiderOptions](docs/API.md#SeoSpiderOptions)
