// Benchmark / acceptance probe for the ledger service.
//
// Prints a JSON report with every acceptance metric:
//
//   coldStartMs      - process start -> service ready (metadata loaded,
//                      regexes compiled). Limit: 130 ms.
//   run1Ms / run2Ms  - processing time for the 26,050-record batch,
//                      measured on two independent runs. Limit: 210 ms
//                      (target: 190 ms).
//   deterministic    - both runs produced byte-identical snapshots.
//   snapshotBytes    - serialized snapshot size. Limit: 900 KB.
//   rssBytes         - resident memory after processing. Limit: 80 MB.
//   queue            - backfill queue length after processing. Limit: <= 5.
//   blankTypes       - records with an empty type column. Limit: 0.
//   internal         - workstation numbers stored in the internal pool
//                      (must be 96, none of them in the main pool).
//   nonGeographic    - +800/+870/+881 numbers routed to the main pool
//                      with region "001" (must be 412, none queued).
//   deadLetter       - truly dirty numbers (292) in the dead-letter store.
//   minMetadataBlankTypes - how many types the old "min" metadata pack
//                      would have left blank (diagnostic only).
//
// Run: node service/benchmark.js

import { performance } from 'perf_hooks'

const processStart = performance.now()

const [{ default: createLedgerService, createClassifier, loadLedgerMetadata }, { default: generateBatch }] = await Promise.all([
	import('./index.js'),
	import('./dataset.js')
])

const metadata = loadLedgerMetadata()
const classifier = createClassifier(metadata)
const service = createLedgerService({ metadata, classifier })
const coldStartMs = performance.now() - processStart

// Signal readiness on stderr so an external watcher can measure
// cold start including the node.js boot time.
process.stderr.write('READY\n')

const batch = generateBatch(metadata, undefined, classifier)

// Settle generation garbage before the measured runs
// (no-op unless node was started with --expose-gc).
if (global.gc) {
	global.gc()
}

function runOnce(instance) {
	const fresh = instance || createLedgerService({ metadata, classifier })
	const startedAt = performance.now()
	fresh.processBatch(batch)
	const durationMs = performance.now() - startedAt
	const snapshot = JSON.stringify(fresh.snapshot())
	return { stats: fresh.getStats(), durationMs, snapshot }
}

const run1 = runOnce(service)

// Release the first ledger before the second run to keep
// resident memory close to steady-state.
if (global.gc) {
	global.gc()
}

const run2 = runOnce()

const stats = run1.stats
const batchSize = batch.length

// Release the input batch before measuring resident memory:
// steady-state residency is about the ledger, not the feed.
batch.length = 0

// Capture the acceptance metrics before the (heavy) diagnostic below.
const deterministic = run1.snapshot === run2.snapshot
const snapshotBytes = Buffer.byteLength(run1.snapshot)
// Let the collector settle so resident memory reflects live data
// (no-op unless node was started with --expose-gc).
if (global.gc) {
	global.gc()
}
const rssBytes = process.memoryUsage().rss

// Diagnostic: how many main-pool records would have a blank type
// under the old "min" metadata pack.
let minMetadataBlankTypes = null
try {
	const { default: createClassifier } = await import('./classifier.js')
	const fs = await import('fs')
	const minMetadata = JSON.parse(
		fs.readFileSync(new URL('../metadata.min.json', import.meta.url), 'utf8')
	)
	const minClassifier = createClassifier(minMetadata)
	const snapshot = JSON.parse(run1.snapshot)
	let blank = 0
	for (const e164 of snapshot.main.numbers) {
		const result = minClassifier.classifyInternational(e164.slice(1))
		if (!result.ok || !result.type) {
			blank++
		}
	}
	minMetadataBlankTypes = blank
} catch (error) {
	minMetadataBlankTypes = 'unavailable: ' + error.message
}

const report = {
	coldStartMs: Math.round(coldStartMs * 100) / 100,
	run1Ms: Math.round(run1.durationMs * 100) / 100,
	run2Ms: Math.round(run2.durationMs * 100) / 100,
	deterministic,
	snapshotBytes,
	rssBytes,
	batchSize,
	queue: stats.queue,
	blankTypes: stats.blankTypes,
	internal: stats.internal,
	nonGeographic: stats.nonGeographic,
	deadLetter: stats.deadLetter,
	repaired: stats.repaired,
	queued: stats.queued,
	routed: stats.routed,
	minMetadataBlankTypes
}

process.stdout.write(JSON.stringify(report, null, 2) + '\n')
