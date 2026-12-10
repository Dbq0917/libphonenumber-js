// Ledger service: routes a batch of phone number records into
// the main number pool, the internal extension pool, the backfill
// queue and the dead-letter store.
//
// Design notes (the four production bugs this fixes):
//
//  1. "No region" is not "invalid".
//     International toll-free / satellite numbers (+800, +870, +881, ...)
//     resolve to the non-geographic region "001". They are routable and go
//     straight to the main pool with their real type. Only numbers that
//     actually fail to parse or validate enter the backfill queue, so a
//     good number is never wrongly queued.
//
//  2. Internal extensions stay internal.
//     Seven-digit workstation numbers are stored in a dedicated internal
//     pool keyed by the short number itself. They are never padded with a
//     country calling code, never enter the international pool, and stay
//     lookupable by their short number.
//
//  3. The backfill queue terminates.
//     Every queued entry carries an attempt counter. A repair round tries
//     deterministic normalization strategies; after `MAX_QUEUE_ATTEMPTS`
//     failed rounds the entry moves to the dead-letter store with its
//     reason instead of bouncing back into the queue forever.
//
//  4. The type column is never blank.
//     The ledger metadata pack ships type regexes for every served
//     numbering plan; internal and dead-letter entries get explicit
//     INTERNAL / INVALID types.

import createClassifier, { NON_GEOGRAPHIC_REGION } from './classifier.js'

export const TYPE_INTERNAL = 'INTERNAL'
export const TYPE_INVALID = 'INVALID'

export const MAX_QUEUE_ATTEMPTS = 3

// Punctuation that may legitimately appear in a phone number
// (mirrors `VALID_PUNCTUATION` from `source/constants.js`).
const STRIPPABLE = /[-‐-―−ー－\uFF0F/.．. \u00A0\u00AD\u200B\u2060\u3000()（）［］[\]~⁓∼～]/g

const PLUS = '+'

export default function createLedger({ metadata, classifier: sharedClassifier, internalPrefix = '8', internalLength = 7 } = {}) {
	if (!metadata && !sharedClassifier) {
		throw new Error('createLedger: `metadata` is required')
	}
	// The classifier is stateless; ledger instances may share one.
	const classifier = sharedClassifier || createClassifier(metadata)

	// Main pool (international numbers), columnar for compact snapshots.
	const main = { ids: [], numbers: [], regions: [], types: [] }
	// Internal pool: short number -> entry.
	const internal = new Map()
	// Dead-letter store: dirty numbers that exhausted repair attempts.
	const deadLetter = []
	// Backfill queue: dirty numbers awaiting repair.
	let queue = []

	const stats = {
		received: 0,
		routed: 0,
		nonGeographic: 0,
		internal: 0,
		queued: 0,
		repaired: 0,
		deadLettered: 0
	}

	function isInternalNumber(digits) {
		return digits.length === internalLength && digits[0] === internalPrefix
	}

	// Strips punctuation and splits an optional leading `+`.
	// Returns `{ plus, digits }` or `null` when the text contains
	// characters that can never belong to a phone number.
	function normalize(text) {
		if (typeof text !== 'string') {
			return null
		}
		const stripped = text.trim().replace(STRIPPABLE, '')
		if (stripped === '') {
			return null
		}
		const plus = stripped[0] === PLUS
		const digits = plus ? stripped.slice(1) : stripped
		if (!/^\d+$/.test(digits)) {
			return null
		}
		if (plus && digits === '') {
			return null
		}
		return { plus, digits }
	}

	function addInternal(id, digits) {
		if (!internal.has(digits)) {
			internal.set(digits, { id, number: digits, type: TYPE_INTERNAL })
			stats.internal++
		}
	}

	function addMain(id, result) {
		main.ids.push(id)
		main.numbers.push(PLUS + result.callingCode + result.nationalNumber)
		main.regions.push(result.region)
		main.types.push(result.type)
		stats.routed++
		if (result.nonGeographic) {
			stats.nonGeographic++
		}
	}

	// Classifies a raw string. Returns
	//   { kind: 'internal', digits }
	//   { kind: 'main', result }
	//   { kind: 'dirty', reason }
	function classifyText(text) {
		const normalized = normalize(text)
		if (!normalized) {
			return { kind: 'dirty', reason: 'NOT_A_NUMBER' }
		}
		const { plus, digits } = normalized
		if (!plus) {
			if (isInternalNumber(digits)) {
				return { kind: 'internal', digits }
			}
			// A bare digit string without a calling code: cannot be routed
			// without guessing a country (that guess was the "+1 padding" bug).
			return { kind: 'dirty', reason: 'MISSING_COUNTRY_CODE' }
		}
		const result = classifier.classifyInternational(digits)
		if (!result.ok) {
			return { kind: 'dirty', reason: result.reason }
		}
		return { kind: 'main', result }
	}

	// Deterministic repair strategies for queued (dirty) records.
	// Each returns a candidate string or `null`.
	const REPAIR_STRATEGIES = [
		// "008613..." -> "+8613..." (international dialing prefix).
		(text) => {
			const normalized = normalize(text)
			if (normalized && !normalized.plus && normalized.digits.startsWith('00')) {
				return PLUS + normalized.digits.slice(2)
			}
			return null
		},
		// "8613..." -> "+8613...": try the digits as an international
		// number; the calling-code table decides where it belongs
		// (never a hard-coded "+1").
		(text) => {
			const normalized = normalize(text)
			if (normalized && !normalized.plus && normalized.digits.length > internalLength) {
				return PLUS + normalized.digits
			}
			return null
		},
		// "+8613012..." -> drop a fat-fingered national prefix "0"
		// after the calling code.
		(text) => {
			const normalized = normalize(text)
			if (normalized && normalized.plus) {
				const result = classifier.classifyInternational(normalized.digits)
				if (!result.ok && result.callingCode) {
					const national = normalized.digits.slice(result.callingCode.length)
					if (national.startsWith('0')) {
						return PLUS + result.callingCode + national.slice(1)
					}
				}
			}
			return null
		}
	]

	function route(id, text) {
		const classification = classifyText(text)
		if (classification.kind === 'internal') {
			addInternal(id, classification.digits)
			return true
		}
		if (classification.kind === 'main') {
			addMain(id, classification.result)
			return true
		}
		return false
	}

	function tryRepair(entry) {
		for (const strategy of REPAIR_STRATEGIES) {
			const candidate = strategy(entry.raw)
			if (candidate !== null && route(entry.id, candidate)) {
				return true
			}
		}
		return false
	}

	// Drains the backfill queue. Bounded by MAX_QUEUE_ATTEMPTS per entry:
	// entries that cannot be repaired move to the dead-letter store
	// instead of re-entering the queue forever.
	function drainQueue() {
		let pending = queue
		queue = []
		while (pending.length > 0) {
			const entry = pending.shift()
			if (tryRepair(entry)) {
				stats.repaired++
				continue
			}
			entry.attempts++
			if (entry.attempts >= MAX_QUEUE_ATTEMPTS) {
				deadLetter.push({ id: entry.id, raw: entry.raw, reason: entry.reason })
				stats.deadLettered++
			} else {
				pending.push(entry)
			}
		}
	}

	function processBatch(records) {
		for (const record of records) {
			stats.received++
			const classification = classifyText(record.number)
			if (classification.kind === 'internal') {
				addInternal(record.id, classification.digits)
			} else if (classification.kind === 'main') {
				addMain(record.id, classification.result)
			} else {
				queue.push({
					id: record.id,
					raw: record.number,
					reason: classification.reason,
					attempts: 0
				})
				stats.queued++
			}
		}
		drainQueue()
		return getStats()
	}

	function lookupInternal(number) {
		return internal.get(number) || null
	}

	function getStats() {
		return {
			...stats,
			main: main.numbers.length,
			queue: queue.length,
			deadLetter: deadLetter.length,
			blankTypes: countBlankTypes()
		}
	}

	function countBlankTypes() {
		let blank = 0
		for (const type of main.types) {
			if (!type) {
				blank++
			}
		}
		return blank
	}

	// Deterministic, compact snapshot. Enum tables keep repeated
	// strings out of the per-record columns.
	function snapshot() {
		const regions = []
		const regionIndex = {}
		const types = []
		const typeIndex = {}
		const reasons = []
		const reasonIndex = {}

		const mainRegionColumn = new Array(main.regions.length)
		const mainTypeColumn = new Array(main.types.length)
		for (let i = 0; i < main.regions.length; i++) {
			const region = main.regions[i]
			if (regionIndex[region] === undefined) {
				regionIndex[region] = regions.length
				regions.push(region)
			}
			mainRegionColumn[i] = regionIndex[region]
			const type = main.types[i]
			if (typeIndex[type] === undefined) {
				typeIndex[type] = types.length
				types.push(type)
			}
			mainTypeColumn[i] = typeIndex[type]
		}
		if (typeIndex[TYPE_INTERNAL] === undefined) {
			typeIndex[TYPE_INTERNAL] = types.length
			types.push(TYPE_INTERNAL)
		}
		if (typeIndex[TYPE_INVALID] === undefined) {
			typeIndex[TYPE_INVALID] = types.length
			types.push(TYPE_INVALID)
		}

		const deadLetterReasonColumn = deadLetter.map((entry) => {
			if (reasonIndex[entry.reason] === undefined) {
				reasonIndex[entry.reason] = reasons.length
				reasons.push(entry.reason)
			}
			return reasonIndex[entry.reason]
		})

		return {
			version: 1,
			regions,
			types,
			reasons,
			main: {
				numbers: main.numbers.slice(),
				region: mainRegionColumn,
				type: mainTypeColumn
			},
			internal: {
				numbers: Array.from(internal.keys())
			},
			deadLetter: {
				raw: deadLetter.map((entry) => entry.raw),
				reason: deadLetterReasonColumn
			},
			queue: {
				raw: queue.map((entry) => entry.raw)
			},
			stats: getStats()
		}
	}

	return {
		processBatch,
		lookupInternal,
		getStats,
		snapshot,
		NON_GEOGRAPHIC_REGION
	}
}
