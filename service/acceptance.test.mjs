// Acceptance tests for the ledger service.
// Run: node --test service/

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import createLedgerService, { loadLedgerMetadata } from './index.js'
import generateBatch, {
	BATCH_SIZE,
	INTERNAL_COUNT,
	NON_GEOGRAPHIC_COUNT,
	DIRTY_COUNT
} from './dataset.js'

const SERVICE_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.join(SERVICE_DIR, '..')

const SNAPSHOT_LIMIT_BYTES = 900 * 1024
const RSS_LIMIT_BYTES = 80 * 1024 * 1024
const COLD_START_LIMIT_MS = 130
const BATCH_TIME_TARGET_MS = 190
const BATCH_TIME_LIMIT_MS = 210
const QUEUE_LIMIT = 5

const metadata = loadLedgerMetadata()
const batch = generateBatch(metadata)

function processFresh() {
	const service = createLedgerService({ metadata })
	const startedAt = performance.now()
	service.processBatch(batch)
	const durationMs = performance.now() - startedAt
	return { service, durationMs }
}

test('batch has the expected size', () => {
	assert.equal(batch.length, BATCH_SIZE)
})

test('backfill queue drains to <= 5 and only ever holds truly dirty numbers', () => {
	const { service } = processFresh()
	const stats = service.getStats()
	assert.ok(stats.queue <= QUEUE_LIMIT, `queue ${stats.queue} <= ${QUEUE_LIMIT}`)
	assert.equal(stats.queued, DIRTY_COUNT)
	assert.equal(stats.deadLetter, DIRTY_COUNT)
})

test('type column is never blank', () => {
	const { service } = processFresh()
	assert.equal(service.getStats().blankTypes, 0)
	const snapshot = service.snapshot()
	assert.equal(snapshot.main.type.length, snapshot.main.numbers.length)
	for (const typeIndex of snapshot.main.type) {
		assert.ok(snapshot.types[typeIndex], 'every main-pool record has a type')
	}
})

test('international toll-free numbers are routed, not queued', () => {
	const { service } = processFresh()
	const stats = service.getStats()
	assert.equal(stats.nonGeographic, NON_GEOGRAPHIC_COUNT)
	const snapshot = service.snapshot()
	const region001 = snapshot.regions.indexOf('001')
	assert.ok(region001 >= 0, 'region "001" exists in the region table')
	const nonGeographicInMain = snapshot.main.region.filter((r) => r === region001).length
	assert.equal(nonGeographicInMain, NON_GEOGRAPHIC_COUNT)
	// None of the +800/+870/+881 numbers may sit in the dead-letter store.
	const deadRaws = new Set(snapshot.deadLetter.raw)
	for (const record of batch) {
		if (/^\+(800|870|881)/.test(record.number)) {
			assert.ok(!deadRaws.has(record.number), `${record.number} must not be dead-lettered`)
		}
	}
})

test('internal workstation numbers are lookupable and never internationalized', () => {
	const { service } = processFresh()
	const stats = service.getStats()
	assert.equal(stats.internal, INTERNAL_COUNT)
	const snapshot = service.snapshot()
	assert.equal(snapshot.internal.numbers.length, INTERNAL_COUNT)
	const mainNumbers = new Set(snapshot.main.numbers)
	for (const shortNumber of snapshot.internal.numbers) {
		// Lookupable by the short number.
		const entry = service.lookupInternal(shortNumber)
		assert.ok(entry, `internal ${shortNumber} is lookupable`)
		assert.equal(entry.type, 'INTERNAL')
		// Never padded into the international pool (the old "+1" bug).
		assert.ok(!mainNumbers.has('+1' + shortNumber), `${shortNumber} must not appear as +1...`)
		assert.ok(!mainNumbers.has('+' + shortNumber))
	}
	// No seven-digit national numbers in the international pool at all.
	for (const e164 of mainNumbers) {
		assert.ok(e164.length !== 8 || !e164.startsWith('+1'), `${e164} looks like a padded extension`)
	}
})

test('every good record lands in a pool; only the 292 dirty ones do not', () => {
	const { service } = processFresh()
	const stats = service.getStats()
	assert.equal(stats.routed + stats.internal + stats.deadLetter, BATCH_SIZE)
	assert.equal(stats.routed, BATCH_SIZE - INTERNAL_COUNT - DIRTY_COUNT)
})

test('processing 26,050 records stays well under the time limit', () => {
	const { durationMs } = processFresh()
	assert.ok(
		durationMs < BATCH_TIME_LIMIT_MS,
		`batch took ${durationMs.toFixed(1)}ms (target ${BATCH_TIME_TARGET_MS}ms, limit ${BATCH_TIME_LIMIT_MS}ms)`
	)
})

test('snapshot stays under 900KB', () => {
	const { service } = processFresh()
	const bytes = Buffer.byteLength(JSON.stringify(service.snapshot()))
	assert.ok(bytes <= SNAPSHOT_LIMIT_BYTES, `snapshot ${bytes} <= ${SNAPSHOT_LIMIT_BYTES}`)
})

test('same batch twice produces byte-identical snapshots', () => {
	const first = processFresh().service
	const second = processFresh().service
	assert.equal(JSON.stringify(first.snapshot()), JSON.stringify(second.snapshot()))
})

test('repairable records are fixed instead of dead-lettered', () => {
	const service = createLedgerService({ metadata })
	const stats = service.processBatch([
		{ id: 'X1', number: '008613800123456' }, // IDD prefix -> "+8613..."
		{ id: 'X2', number: '8613800123456' }, // bare digits -> "+8613..."
		{ id: 'X3', number: '+1 (415) 555-0123' }, // punctuation is stripped
		{ id: 'X4', number: 'not a number' } // truly dirty
	])
	assert.equal(stats.repaired, 2) // X3 is cleaned during initial normalization
	assert.equal(stats.routed, 3)
	assert.equal(stats.deadLetter, 1)
	assert.equal(stats.queue, 0)
	const snapshot = service.snapshot()
	assert.ok(snapshot.main.numbers.includes('+8613800123456'))
	assert.ok(snapshot.main.numbers.includes('+14155550123'))
	assert.deepEqual(snapshot.deadLetter.raw, ['not a number'])
})

test('benchmark report meets cold-start, residency and throughput limits', async () => {
	const report = await new Promise((resolve, reject) => {
		const startedAt = performance.now()
		const child = spawn(
			process.execPath,
			['--max-semi-space-size=2', '--expose-gc', 'service/benchmark.js'],
			{ cwd: ROOT_DIR }
		)
		let readyMs = null
		let stdout = ''
		child.stderr.on('data', (chunk) => {
			if (readyMs === null && chunk.toString().includes('READY')) {
				readyMs = performance.now() - startedAt
			}
		})
		child.stdout.on('data', (chunk) => {
			stdout += chunk
		})
		child.on('error', reject)
		child.on('close', (code) => {
			if (code !== 0) {
				return reject(new Error(`benchmark exited with code ${code}`))
			}
			resolve({ ...JSON.parse(stdout), externalColdStartMs: readyMs })
		})
	})

	assert.ok(
		report.externalColdStartMs <= COLD_START_LIMIT_MS,
		`cold start ${report.externalColdStartMs.toFixed(1)}ms <= ${COLD_START_LIMIT_MS}ms`
	)
	assert.ok(
		report.run1Ms <= BATCH_TIME_LIMIT_MS && report.run2Ms <= BATCH_TIME_LIMIT_MS,
		`runs ${report.run1Ms}ms/${report.run2Ms}ms <= ${BATCH_TIME_LIMIT_MS}ms`
	)
	assert.equal(report.deterministic, true)
	assert.ok(
		report.snapshotBytes <= SNAPSHOT_LIMIT_BYTES,
		`snapshot ${report.snapshotBytes} <= ${SNAPSHOT_LIMIT_BYTES}`
	)
	assert.ok(
		report.rssBytes <= RSS_LIMIT_BYTES,
		`rss ${(report.rssBytes / 1048576).toFixed(1)}MB <= 80MB`
	)
	assert.ok(report.queue <= QUEUE_LIMIT)
	assert.equal(report.blankTypes, 0)
	assert.equal(report.internal, INTERNAL_COUNT)
	assert.equal(report.nonGeographic, NON_GEOGRAPHIC_COUNT)
	assert.equal(report.deadLetter, DIRTY_COUNT)
	assert.equal(report.batchSize, BATCH_SIZE)
})
