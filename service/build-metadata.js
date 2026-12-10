// Builds the trimmed "ledger" metadata pack from `metadata.full.json`.
//
// The ledger service needs phone number *types* for every record it routes
// (the "min" metadata pack leaves the type column blank for hundreds of
// numbers), but loading the full worldwide metadata pack inflates cold start
// and resident memory. This script trims the full pack down to the countries
// and non-geographic entities that the ledger actually serves, while keeping
// the type regular expressions intact.

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const SERVICE_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.join(SERVICE_DIR, '..')

// Countries served by the ledger. Shared calling codes are kept intact
// (e.g. US/CA for +1, RU/KZ for +7) so that country resolution behaves
// exactly like the full metadata pack for the served ranges.
export const INCLUDED_COUNTRIES = [
	'US', 'CA',
	'RU', 'KZ',
	'EG', 'ZA', 'GR', 'NL', 'FR', 'ES', 'IT', 'RO', 'GB', 'DE',
	'MX', 'BR', 'AU', 'SG', 'JP', 'KR', 'CN', 'IN'
]

// Non-geographic entities served by the ledger:
//   800 — international toll-free
//   870 — Inmarsat / global satellite
//   881 — global mobile satellite
// Numbers with these calling codes have no geographic region ("001")
// but they are perfectly routable and must never be treated as dirty.
export const INCLUDED_NON_GEOGRAPHIC = ['800', '870', '881']

export function buildLedgerMetadata(fullMetadata) {
	const countries = {}
	for (const country of INCLUDED_COUNTRIES) {
		if (!fullMetadata.countries[country]) {
			throw new Error(`Country ${country} is missing from the full metadata pack`)
		}
		countries[country] = fullMetadata.countries[country]
	}

	const nonGeographic = {}
	for (const callingCode of INCLUDED_NON_GEOGRAPHIC) {
		if (!fullMetadata.nonGeographic[callingCode]) {
			throw new Error(`Non-geographic entity ${callingCode} is missing from the full metadata pack`)
		}
		nonGeographic[callingCode] = fullMetadata.nonGeographic[callingCode]
	}

	// Rebuild `country_calling_codes` so that it only lists served countries.
	const countryCallingCodes = {}
	for (const country of INCLUDED_COUNTRIES) {
		const callingCode = fullMetadata.countries[country][0]
		if (!countryCallingCodes[callingCode]) {
			countryCallingCodes[callingCode] = []
		}
		countryCallingCodes[callingCode].push(country)
	}
	// Preserve the original country order within each calling code
	// (the "main" country for a calling code must stay first).
	for (const callingCode of Object.keys(countryCallingCodes)) {
		const originalOrder = fullMetadata.country_calling_codes[callingCode]
		countryCallingCodes[callingCode].sort(
			(a, b) => originalOrder.indexOf(a) - originalOrder.indexOf(b)
		)
	}

	return {
		version: fullMetadata.version,
		country_calling_codes: countryCallingCodes,
		countries,
		nonGeographic
	}
}

export default function buildLedgerMetadataFromFile() {
	const fullMetadata = JSON.parse(
		fs.readFileSync(path.join(ROOT_DIR, 'metadata.full.json'), 'utf8')
	)
	return buildLedgerMetadata(fullMetadata)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const ledgerMetadata = buildLedgerMetadataFromFile()
	const outputPath = path.join(SERVICE_DIR, 'metadata.ledger.json')
	fs.writeFileSync(outputPath, JSON.stringify(ledgerMetadata))
	console.log(`Wrote ${outputPath} (${fs.statSync(outputPath).size} bytes)`)
}
