// Conformance test: the fast classifier must agree with the
// libphonenumber-js library itself (full metadata pack) on every
// record of the reference batch — validity, region and type.
// Run: node --test service/

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import parsePhoneNumberWithError from '../source/parsePhoneNumberWithError.js'
import createClassifier, { NON_GEOGRAPHIC_REGION } from './classifier.js'
import { loadLedgerMetadata } from './index.js'
import generateBatch from './dataset.js'

const ROOT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const fullMetadata = JSON.parse(
	fs.readFileSync(path.join(ROOT_DIR, 'metadata.full.json'), 'utf8')
)

const metadata = loadLedgerMetadata()
const classifier = createClassifier(metadata)
const batch = generateBatch(metadata)

const INTERNAL_PATTERN = /^8\d{6}$/

function libraryClassification(text) {
	try {
		const phone = parsePhoneNumberWithError(text, fullMetadata)
		if (!phone.isValid()) {
			return { dirty: true }
		}
		return {
			dirty: false,
			region: phone.country || NON_GEOGRAPHIC_REGION,
			type: phone.getType(),
			e164: phone.number
		}
	} catch (error) {
		return { dirty: true }
	}
}

test('classifier agrees with the library on every batch record', () => {
	let compared = 0
	let dirty = 0
	let nonGeographic = 0
	for (const record of batch) {
		const text = record.number
		if (INTERNAL_PATTERN.test(text)) {
			// Internal extensions are a ledger-level concept;
			// the library has no notion of them.
			continue
		}
		const expected = libraryClassification(text)
		const digits = text.replace(/^\+/, '')
		const actual = classifier.classifyInternational(digits)

		if (expected.dirty) {
			assert.ok(!actual.ok, `${text}: library says dirty, classifier says ${JSON.stringify(actual)}`)
			dirty++
			continue
		}

		assert.ok(actual.ok, `${text}: library says valid, classifier says ${JSON.stringify(actual)}`)
		assert.equal(actual.region, expected.region, `${text}: region`)
		assert.equal(actual.type, expected.type, `${text}: type`)
		assert.equal('+' + actual.callingCode + actual.nationalNumber, expected.e164, `${text}: e164`)
		if (actual.nonGeographic) {
			nonGeographic++
		}
		compared++
	}
	assert.ok(compared > 0)
	assert.equal(dirty, 292)
	assert.equal(nonGeographic, 412)
})
