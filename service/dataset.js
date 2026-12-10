// Deterministic reference batch generator.
//
// Produces the 26,050-record batch that mirrors the production incident:
//
//   * 25,250 ordinary international numbers across the served countries.
//   *    412 international non-geographic numbers (+800/+870/+881):
//        valid and routable, but their region is "001" (no geography) —
//        the old service mistook them for dirty numbers.
//   *     96 internal seven-digit workstation numbers ("8XXXXXX") —
//        the old service padded them with "+1" into the main pool.
//   *    292 truly dirty numbers (letters, bad calling codes,
//        impossible lengths, nationally invalid numbers).
//
// The generator is seeded, so the same batch comes out byte-for-byte
// identical on every run. Validity of generated numbers is checked with
// the real classifier, so the batch can never accidentally contain a
// "good" number that the service would reject.

import createClassifier from './classifier.js'

// mulberry32: small deterministic PRNG.
function createRng(seed) {
	let state = seed >>> 0
	return function next() {
		state = (state + 0x6D2B79F5) >>> 0
		let t = state
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

// Per-country generation rules: mobile/fixed prefixes and national
// significant number lengths. Candidates are validated against the real
// numbering plan metadata, so approximate rules are fine.
const COUNTRY_RULES = [
	{ callingCode: '1', prefixes: ['202', '212', '213', '310', '415', '650'], length: 10 },
	{ callingCode: '1', prefixes: ['416', '514', '604', '778'], length: 10 },
	{ callingCode: '7', prefixes: ['90', '91', '92', '93', '94', '95', '96', '97', '98', '99'], length: 10 },
	{ callingCode: '7', prefixes: ['70', '77', '78'], length: 10 },
	{ callingCode: '20', prefixes: ['10', '11', '12', '15'], length: 10 },
	{ callingCode: '27', prefixes: ['6', '7', '8'], length: 9 },
	{ callingCode: '30', prefixes: ['69'], length: 10 },
	{ callingCode: '31', prefixes: ['6'], length: 9 },
	{ callingCode: '33', prefixes: ['6', '7'], length: 9 },
	{ callingCode: '34', prefixes: ['6', '7'], length: 9 },
	{ callingCode: '39', prefixes: ['3'], length: 10 },
	{ callingCode: '40', prefixes: ['7'], length: 9 },
	{ callingCode: '44', prefixes: ['7'], length: 10 },
	{ callingCode: '49', prefixes: ['15', '16', '17'], length: 11 },
	{ callingCode: '52', prefixes: ['55', '33', '81'], length: 10 },
	{ callingCode: '55', prefixes: ['119', '219', '319'], length: 11 },
	{ callingCode: '61', prefixes: ['4'], length: 9 },
	{ callingCode: '65', prefixes: ['8', '9'], length: 8 },
	{ callingCode: '81', prefixes: ['90', '80', '70'], length: 10 },
	{ callingCode: '82', prefixes: ['10'], length: 10 },
	{ callingCode: '86', prefixes: ['13', '15', '17', '18'], length: 11 },
	{ callingCode: '91', prefixes: ['9', '8', '7', '6'], length: 10 }
]

export const BATCH_SIZE = 26050
export const INTERNAL_COUNT = 96
export const NON_GEOGRAPHIC_COUNT = 412
export const DIRTY_COUNT = 292

function digits(rng, count, firstDigitAllowed) {
	let result = ''
	for (let i = 0; i < count; i++) {
		const roll = rng()
		if (i === 0 && firstDigitAllowed) {
			result += firstDigitAllowed[Math.floor(roll * firstDigitAllowed.length)]
		} else {
			result += Math.floor(roll * 10)
		}
	}
	return result
}

// Generates a valid national number for the given rule,
// retrying with the (deterministic) RNG until the classifier accepts it.
function generateValidNationalNumber(rng, rule, classifier) {
	for (let attempt = 0; attempt < 1000; attempt++) {
		const prefix = rule.prefixes[Math.floor(rng() * rule.prefixes.length)]
		const national = prefix + digits(rng, rule.length - prefix.length)
		const result = classifier.classifyInternational(rule.callingCode + national)
		if (result.ok && result.type) {
			return national
		}
	}
	throw new Error(`Could not generate a valid number for +${rule.callingCode}`)
}

function generateGeographic(rng, count, classifier) {
	const records = []
	for (let i = 0; i < count; i++) {
		const rule = COUNTRY_RULES[Math.floor(rng() * COUNTRY_RULES.length)]
		records.push('+' + rule.callingCode + generateValidNationalNumber(rng, rule, classifier))
	}
	return records
}

function generateNonGeographic(rng, count, classifier) {
	// +800: 8 digits, first digit 1-9 (toll-free).
	// +870: 9 digits starting with 2/3/5/6 (satellite).
	// +881: 9 digits starting with 0-3 or 6-9 (global mobile satellite).
	const plans = [
		{ callingCode: '800', length: 8, firstDigit: '123456789' },
		{ callingCode: '870', length: 9, firstDigit: '2356' },
		{ callingCode: '881', length: 9, firstDigit: '01236789' }
	]
	const records = []
	for (let i = 0; i < count; i++) {
		const plan = plans[i % plans.length]
		for (let attempt = 0; attempt < 1000; attempt++) {
			const national = digits(rng, plan.length, plan.firstDigit)
			const candidate = plan.callingCode + national
			if (classifier.classifyInternational(candidate).ok) {
				records.push('+' + candidate)
				break
			}
		}
	}
	return records
}

function generateInternal(rng, count) {
	const numbers = new Set()
	while (numbers.size < count) {
		numbers.add('8' + digits(rng, 6))
	}
	return Array.from(numbers)
}

function generateDirty(rng, count) {
	const generators = [
		// Letters mixed into the number.
		() => '+86' + digits(rng, 3) + 'ABC' + digits(rng, 4),
		() => '+' + digits(rng, 2) + 'XYZ' + digits(rng, 5),
		// Unassigned country calling codes.
		() => '+999' + digits(rng, 8),
		() => '+0' + digits(rng, 9),
		// Impossible lengths.
		() => '+1' + digits(rng, 19),
		() => '+86' + digits(rng, 1),
		() => '+',
		() => '',
		() => '   ',
		() => '---',
		// Valid calling code, nationally invalid number.
		() => '+86' + '12' + digits(rng, 9),
		() => '+1' + '1' + digits(rng, 9),
		() => '+44' + digits(rng, 3)
	]
	const records = []
	for (let i = 0; i < count; i++) {
		const generate = generators[i % generators.length]
		records.push(generate())
	}
	return records
}

// Interleaves records deterministically so the batch looks like
// a real production feed instead of sorted blocks.
function interleave(rng, groups) {
	const positions = groups.map(() => 0)
	const batch = []
	let total = groups.reduce((sum, group) => sum + group.length, 0)
	while (total > 0) {
		let pick = Math.floor(rng() * total)
		for (let i = 0; i < groups.length; i++) {
			const left = groups[i].length - positions[i]
			if (pick < left) {
				batch.push(groups[i][positions[i]])
				positions[i]++
				break
			}
			pick -= left
		}
		total--
	}
	return batch
}

export default function generateBatch(metadata, seed = 20261211, classifier) {
	classifier = classifier || createClassifier(metadata)
	const rng = createRng(seed)

	const geographic = generateGeographic(
		rng,
		BATCH_SIZE - INTERNAL_COUNT - NON_GEOGRAPHIC_COUNT - DIRTY_COUNT,
		classifier
	)
	const nonGeographic = generateNonGeographic(rng, NON_GEOGRAPHIC_COUNT, classifier)
	const internal = generateInternal(rng, INTERNAL_COUNT)
	const dirty = generateDirty(rng, DIRTY_COUNT)

	const numbers = interleave(rng, [geographic, nonGeographic, internal, dirty])
	return numbers.map((number, index) => ({
		id: 'R' + String(index + 1).padStart(6, '0'),
		number
	}))
}
