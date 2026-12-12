'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const { join } = require('node:path');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');
const { inspectProjectZip } = require('../src/files/archive-validation');
const { writeGeneratedZip } = require('../test/fixtures/generated-zip');

async function run(directory, count, reversed) {
  const path = join(directory, 'project.zip');
  const generated = await writeGeneratedZip(path, count, 96, reversed);
  const handle = await fs.open(path, 'r');
  const lag = monitorEventLoopDelay({ resolution: 10 });
  global.gc?.();
  const initial = process.memoryUsage();
  const peak = { ...initial };
  function sample() {
    const memory = process.memoryUsage();
    for (const key of Object.keys(peak)) peak[key] = Math.max(peak[key], memory[key]);
  }
  const sampler = setInterval(sample, 10);
  lag.enable();
  await new Promise(resolve => setTimeout(resolve, 25));
  const began = performance.now();
  let result;
  try {
    result = await inspectProjectZip(handle, generated.size);
    sample();
  } finally {
    lag.disable();
    clearInterval(sampler);
    await handle.close();
  }
  const elapsedMs = Math.round(performance.now() - began);
  assert.equal(result.count, count);
  assert.equal(result.centralBytes, generated.centralBytes);
  assert.deepEqual(await fs.readdir(directory), ['project.zip']);
  assert.ok(result.readOperations < count / 5, 'unexpected metadata read amplification');
  assert.ok(peak.rss - initial.rss < 300 * 1024 * 1024, 'unexpected RSS growth');
  assert.ok(lag.max < 250 * 1e6, 'event loop paused for at least 250 ms');
  console.log(JSON.stringify({ count, reversed, archiveBytes: generated.size, temporaryIndexBytes: 0, elapsedMs,
    ...result, baselineRss: initial.rss, peakRss: peak.rss, peakHeapUsed: peak.heapUsed,
    peakArrayBuffers: peak.arrayBuffers, processMaxRssKiB: process.resourceUsage().maxRSS,
    loopDelayP99Ms: lag.percentile(99) / 1e6, loopDelayMaxMs: lag.max / 1e6 }));
  await fs.unlink(path);
}

async function main() {
  const directory = await fs.mkdtemp(join(os.tmpdir(), 'portal-zip-benchmark-'));
  try {
    const args = process.argv.slice(2);
    const reversed = args.includes('--reverse');
    const parallel = args.includes('--parallel');
    const counts = args.filter(arg => arg !== '--reverse' && arg !== '--parallel').map(Number);
    const runCounts = counts.length ? counts : [100_000, 500_000, 999_999, 1_000_000];
    if (runCounts.some(count => !Number.isSafeInteger(count) || count < 1000 || count > 1_000_000)) {
      throw Error('Benchmark counts must be integers from 1,000 to 1,000,000');
    }
    console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, cpu: os.cpus()[0]?.model, parallel }));
    if (parallel) {
      if (runCounts.length !== 2) throw Error('Supply exactly two entry counts for --parallel');
      const dirs = await Promise.all(runCounts.map(() => fs.mkdtemp(join(directory, 'archive-'))));
      const results = await Promise.allSettled(runCounts.map((count, i) => run(dirs[i], count, reversed)));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    } else {
      for (const count of runCounts) await run(directory, count, reversed);
    }
  } finally {
    await fs.rm(directory, { force: true, recursive: true });
  }
  await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
  console.log('Fixture and workspace cleanup verified.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
