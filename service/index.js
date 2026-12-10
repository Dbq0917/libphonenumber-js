// Ledger service entry point.
//
// Usage:
//   import createLedgerService from './service/index.js'
//   const service = createLedgerService()
//   service.processBatch(records)   // records: [{ id, number }]
//   service.lookupInternal('8123456')
//   const snapshot = service.snapshot()

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

import createLedger from './ledger.js'
import createClassifier from './classifier.js'

const SERVICE_DIR = path.dirname(fileURLToPath(import.meta.url))

export function loadLedgerMetadata() {
	return JSON.parse(
		fs.readFileSync(path.join(SERVICE_DIR, 'metadata.ledger.json'), 'utf8')
	)
}

export default function createLedgerService(options = {}) {
	const metadata = options.metadata || loadLedgerMetadata()
	const classifier = options.classifier || createClassifier(metadata)
	return createLedger({ ...options, metadata, classifier })
}

export { createClassifier }
