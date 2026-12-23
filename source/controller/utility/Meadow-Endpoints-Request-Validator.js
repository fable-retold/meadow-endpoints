/**
* Meadow Endpoint Utility Class - Check the parts of a request the endpoints rely on.
*
* By default this only stops what the operations cannot take at all, where they would throw. The
* MeadowEndpointsRefuseMalformedRequests setting adds the stricter checks.
*
* @license MIT
*
* @author Steven Velozo <steven@velozo.com>
* @module Meadow
*/

// How many levels deep a record or a filter may nest when malformed requests are refused. Serializing
// a value recurses once per level, so a few thousand levels (some kilobytes of brackets) exhaust the
// stack in whatever happens to serialize it: a driver, a logger, or meadow on a later tick, where
// nothing can catch the exception. A logger also indents each line by its level, so at 512 levels a
// record of one megabyte is more text than a string can hold. Real data nests some 20 levels.
const MAXIMUM_NESTING_DEPTH = 128;

class MeadowEndpointsRequestValidator
{
	/**
	 * @param {import('../Meadow-Endpoints-Controller-Base.js')} pController - The controller instance to which this validator belongs.
	 */
	constructor(pController)
	{
		this._Controller = pController;
	}

	/**
	 * Whether the app asked for the stricter checks. It is off unless the setting says true.
	 *
	 * Settings can arrive as text, so 'true' and '1' count as true.
	 *
	 * @return {boolean} - True if malformed requests are refused before an operation starts on them.
	 */
	refusesMalformedRequests()
	{
		return [ 'true', '1' ].includes(String(this._Controller.settings.MeadowEndpointsRefuseMalformedRequests).trim().toLowerCase());
	}

	/**
	 * Decide whether an operation can start on something a client sent as a record.
	 *
	 * A body or a row is whatever JSON can spell, or missing altogether. Nothing can be read from null.
	 * With the stricter checks it must be an object, without a key that hides the hasOwnProperty method
	 * the operations here and in meadow call, and nested no deeper than MAXIMUM_NESTING_DEPTH.
	 *
	 * @param {any} pValue - the value to check
	 *
	 * @return {boolean} - True if the value can be handled as a record.
	 */
	isRecord(pValue)
	{
		if ((pValue === null) || (typeof(pValue) === 'undefined'))
		{
			return false;
		}

		return !this.refusesMalformedRequests() ||
			((typeof(pValue) === 'object') && (typeof(pValue.hasOwnProperty) === 'function') && this.isNestedWithinLimit(pValue));
	}

	/**
	 * Decide whether something a client sent as a record ID can be compared, which is how an ID is checked.
	 *
	 * An object may have no value to compare, and then the comparison throws. With the stricter checks
	 * no object is an ID.
	 *
	 * @param {any} pValue - the value to check
	 *
	 * @return {boolean} - True if the value can be compared with an ID.
	 */
	isComparableRecordID(pValue)
	{
		if ((typeof(pValue) !== 'object') || (pValue === null))
		{
			return true;
		}
		if (this.refusesMalformedRequests())
		{
			return false;
		}

		try
		{
			return (typeof(pValue < 1) === 'boolean');
		}
		catch (pComparisonError)
		{
			return false;
		}
	}

	/**
	 * Decide whether an object is nested no deeper than MAXIMUM_NESTING_DEPTH.
	 *
	 * This goes level by level rather than recursing, so the check cannot run out of stack
	 * itself, and visits an object once however often it is referred to.
	 *
	 * @param {object} pObject - the object to measure
	 *
	 * @return {boolean} - True if the object is within the limit.
	 */
	isNestedWithinLimit(pObject)
	{
		let tmpVisited = new Set([ pObject ]);
		let tmpLevel = [ pObject ];

		for (let tmpDepth = 1; tmpLevel.length > 0; tmpDepth++)
		{
			if (tmpDepth > MAXIMUM_NESTING_DEPTH)
			{
				return false;
			}

			let tmpNextLevel = [];
			for (let i = 0; i < tmpLevel.length; i++)
			{
				// A Buffer has nothing nested in it, and one entry per byte.
				let tmpEntries = ArrayBuffer.isView(tmpLevel[i]) ? [] : Object.values(tmpLevel[i]);
				for (let j = 0; j < tmpEntries.length; j++)
				{
					if ((typeof(tmpEntries[j]) === 'object') && (tmpEntries[j] !== null) && !tmpVisited.has(tmpEntries[j]))
					{
						tmpVisited.add(tmpEntries[j]);
						tmpNextLevel.push(tmpEntries[j]);
					}
				}
			}
			tmpLevel = tmpNextLevel;
		}

		return true;
	}

	/**
	 * Find the record ID a request asks for: in its path, or else in the record in its body.
	 *
	 * @param {Record<string, any>} pRequest - the request
	 *
	 * @return {string | number} - The record ID, or 0 (never a valid ID) if the request does not give one.
	 */
	getRequestedRecordID(pRequest)
	{
		if (pRequest.params && (typeof(pRequest.params.IDRecord) === 'string'))
		{
			return pRequest.params.IDRecord;
		}

		// A DELETE is routed without a body parser, so there is usually no body here at all.
		let tmpIDRecord = this.isRecord(pRequest.body) ? pRequest.body[this._Controller.DAL.defaultIdentifier] : 0;

		return ((typeof(tmpIDRecord) === 'number') || (typeof(tmpIDRecord) === 'string')) ? tmpIDRecord : 0;
	}
}

module.exports = MeadowEndpointsRequestValidator;
