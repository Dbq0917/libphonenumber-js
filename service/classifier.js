// Fast phone number classifier for the ledger service.
//
// Semantics mirror `libphonenumber-js` (`source/helpers/getNumberType.js`,
// `source/isValid.js`, `source/helpers/getCountryByNationalNumber.js`),
// but the hot path is optimized for batch processing:
//
//   * Metadata regular expressions are compiled once at startup and reused.
//     The library re-creates `Metadata`/`NumberingPlan` objects (and their
//     regexes) on every call, which costs ~25us per number; this classifier
//     costs ~1-2us per number.
//   * Validity and type are computed in a single pass.
//
// A conformance test (`service/conformance.test.mjs`) verifies that this
// classifier agrees with the library on validity, region and type for every
// record of the reference batch.

// Same precedence order as `NON_FIXED_LINE_PHONE_TYPES`
// in `source/helpers/getNumberType.js`.
const NON_FIXED_LINE_PHONE_TYPES = [
	'MOBILE',
	'PREMIUM_RATE',
	'TOLL_FREE',
	'SHARED_COST',
	'VOIP',
	'PERSONAL_NUMBER',
	'PAGER',
	'UAN',
	'VOICEMAIL'
]

// Same mapping as `getType()` in `source/metadata.js`.
const TYPE_INDEX = {
	FIXED_LINE: 0,
	MOBILE: 1,
	TOLL_FREE: 2,
	PREMIUM_RATE: 3,
	PERSONAL_NUMBER: 4,
	VOICEMAIL: 5,
	UAN: 6,
	PAGER: 7,
	VOIP: 8,
	SHARED_COST: 9
}

// Same bounds as `source/constants.js`.
const MIN_LENGTH_FOR_NSN = 2
const MAX_LENGTH_FOR_NSN = 17
const MAX_LENGTH_COUNTRY_CODE = 3

// Region code used by libphonenumber for non-geographic entities
// (international toll-free, satellite, ...).
export const NON_GEOGRAPHIC_REGION = '001'

function compileType(typeData, nationalPossibleLengths) {
	if (!typeData) {
		return null
	}
	const pattern = typeData[0]
	return {
		// An empty pattern means the type pattern was deduplicated
		// (see `getNumberType` in the library): keep it as "".
		pattern,
		regexp: pattern ? new RegExp('^(?:' + pattern + ')$') : null,
		possibleLengths: typeData[1] || nationalPossibleLengths
	}
}

function compilePlan(planMetadata, region, nonGeographic) {
	const nationalPossibleLengths = planMetadata[3]
	const typesData = planMetadata[11]
	const hasTypes = !!typesData
	const types = {}
	if (hasTypes) {
		for (const type of Object.keys(TYPE_INDEX)) {
			types[type] = compileType(typesData[TYPE_INDEX[type]], nationalPossibleLengths)
		}
	}
	const leadingDigits = planMetadata[10]
	return {
		region,
		callingCode: planMetadata[0],
		nonGeographic,
		nationalRegexp: new RegExp('^(?:' + planMetadata[2] + ')$'),
		possibleLengths: nationalPossibleLengths,
		leadingDigitsRegexp: leadingDigits ? new RegExp(leadingDigits) : null,
		hasTypes,
		types
	}
}

function isTypeEqualTo(nationalNumber, type, plan) {
	const typeDefinition = plan.types[type]
	if (!typeDefinition || !typeDefinition.pattern) {
		return false
	}
	if (
		typeDefinition.possibleLengths &&
		typeDefinition.possibleLengths.indexOf(nationalNumber.length) < 0
	) {
		return false
	}
	return typeDefinition.regexp.test(nationalNumber)
}

// Mirrors `getNumberType()` from `source/helpers/getNumberType.js`.
export function getPlanNumberType(nationalNumber, plan) {
	if (!plan.nationalRegexp.test(nationalNumber)) {
		return undefined
	}
	if (isTypeEqualTo(nationalNumber, 'FIXED_LINE', plan)) {
		const mobile = plan.types.MOBILE
		if (mobile && mobile.pattern === '') {
			return 'FIXED_LINE_OR_MOBILE'
		}
		if (!mobile) {
			return 'FIXED_LINE_OR_MOBILE'
		}
		if (isTypeEqualTo(nationalNumber, 'MOBILE', plan)) {
			return 'FIXED_LINE_OR_MOBILE'
		}
		return 'FIXED_LINE'
	}
	for (const type of NON_FIXED_LINE_PHONE_TYPES) {
		if (isTypeEqualTo(nationalNumber, type, plan)) {
			return type
		}
	}
	return undefined
}

// Mirrors `isValidNumber()` from `source/isValid.js`.
function isValidNationalNumber(nationalNumber, plan) {
	if (plan.hasTypes) {
		return getPlanNumberType(nationalNumber, plan) !== undefined
	}
	return plan.nationalRegexp.test(nationalNumber)
}

export default function createClassifier(metadata) {
	// Calling code -> numbering plan (geographic or non-geographic).
	const plansByCallingCode = {}
	// Calling code -> ordered candidate plans for geographic codes
	// shared by several countries.
	const candidatePlansByCallingCode = {}

	for (const callingCode of Object.keys(metadata.country_calling_codes)) {
		const countries = metadata.country_calling_codes[callingCode]
		const plans = countries.map((country) =>
			compilePlan(metadata.countries[country], country, false)
		)
		candidatePlansByCallingCode[callingCode] = plans
		// Direct lookup is only unambiguous when a single country
		// uses the calling code.
		if (plans.length === 1) {
			plansByCallingCode[callingCode] = plans[0]
		}
	}

	if (metadata.nonGeographic) {
		for (const callingCode of Object.keys(metadata.nonGeographic)) {
			plansByCallingCode[callingCode] = compilePlan(
				metadata.nonGeographic[callingCode],
				NON_GEOGRAPHIC_REGION,
				true
			)
		}
	}

	// Mirrors `getCountryByNationalNumber()` from the library:
	// "leading digits" first, then full type matching.
	function resolvePlan(nationalNumber, candidates) {
		for (const plan of candidates) {
			if (plan.leadingDigitsRegexp) {
				if (nationalNumber.search(plan.leadingDigitsRegexp) === 0) {
					return plan
				}
			} else if (getPlanNumberType(nationalNumber, plan)) {
				return plan
			}
		}
		return undefined
	}

	/**
	 * Classifies an international phone number given as a plain digit string
	 * (without the leading `+`).
	 *
	 * Returns an object:
	 *   {
	 *     ok: boolean,             - `false` means the number is dirty
	 *     reason: string?,         - why the number is dirty
	 *     callingCode: string?,
	 *     nationalNumber: string?,
	 *     region: string?,         - ISO country code or "001" (non-geographic)
	 *     nonGeographic: boolean,
	 *     type: string?            - phone number type (when `ok`)
	 *   }
	 */
	function classifyInternational(digits) {
		if (digits.length < MIN_LENGTH_FOR_NSN) {
			return { ok: false, reason: 'TOO_SHORT' }
		}

		// Extract the country calling code (1-3 digits).
		let callingCode
		let plan
		const maxCodeLength = Math.min(MAX_LENGTH_COUNTRY_CODE, digits.length)
		for (let codeLength = 1; codeLength <= maxCodeLength; codeLength++) {
			const candidate = digits.slice(0, codeLength)
			if (plansByCallingCode[candidate] || candidatePlansByCallingCode[candidate]) {
				callingCode = candidate
				plan = plansByCallingCode[candidate]
				break
			}
		}
		if (!callingCode) {
			return { ok: false, reason: 'INVALID_COUNTRY_CODE' }
		}

		const nationalNumber = digits.slice(callingCode.length)
		if (nationalNumber.length < MIN_LENGTH_FOR_NSN) {
			return { ok: false, reason: 'TOO_SHORT' }
		}
		if (nationalNumber.length > MAX_LENGTH_FOR_NSN) {
			return { ok: false, reason: 'TOO_LONG' }
		}

		if (!plan) {
			// Several countries share this calling code.
			const candidates = candidatePlansByCallingCode[callingCode]
			plan = resolvePlan(nationalNumber, candidates) || candidates[0]
		}

		if (!isValidNationalNumber(nationalNumber, plan)) {
			return { ok: false, reason: 'NOT_A_VALID_NUMBER', callingCode }
		}

		return {
			ok: true,
			callingCode,
			nationalNumber,
			region: plan.region,
			nonGeographic: plan.nonGeographic,
			type: plan.hasTypes ? getPlanNumberType(nationalNumber, plan) : undefined
		}
	}

	return { classifyInternational }
}
