/**
* Meadow Endpoint Utility Class - Parse a Filter String and put it into a Query.
*
* @license MIT
*
* @author Steven Velozo <steven@velozo.com>
* @module Meadow
*/

const { parse } = require('meadow-filter');

class MeadowEndpointsFilterParser
{
	/**
	 * @param {import('../Meadow-Endpoints-Controller-Base.js')} pController - The controller instance to which this parser belongs.
	 */
	constructor(pController)
	{
		this._Controller = pController;
	}

	/**
	 * @param {string} pFilterString - The filter string to parse.
	 * @param {any} pQuery - The foxhound query object to populate.
	 *
	 * @return {boolean} - True if the filter was parsed successfully, false otherwise.
	 */
	parseFilter(pFilterString, pQuery)
	{
		return parse(pFilterString, pQuery);
	}

	/**
	 * Parse the filter string of a request, where one the parser throws on is the client's mistake.
	 *
	 * @param {string} pFilterString - The filter string to parse.
	 * @param {any} pQuery - The foxhound query object to populate.
	 *
	 * @return {boolean} - True if the filter was parsed successfully, false otherwise.
	 * @throws {Error} - A 400, if the parser throws.
	 */
	parseRequestFilter(pFilterString, pQuery)
	{
		try
		{
			return this._Controller.parseFilter(pFilterString, pQuery);
		}
		catch (pParseError)
		{
			throw this._Controller.ErrorHandler.getError(`Filter failure - the filter could not be parsed: ${pParseError.message}`, 400);
		}
	}

	/**
	 * Set a filter that arrived as FoxHound filter stanzas instead of a string, which the body of
	 * a POST to /:Entity/Query may carry.
	 *
	 * When malformed requests are refused, everything in it has to be a stanza. Otherwise FoxHound
	 * decides, and what it throws becomes the answer.
	 *
	 * @param {any} pFilterStanzas - One filter stanza, or an array of them.
	 * @param {any} pQuery - The foxhound query object to populate.
	 *
	 * @return {any} - The foxhound query object.
	 * @throws {Error} - A 400, if malformed requests are refused and something in the filter cannot be a stanza.
	 */
	setFilterStanzas(pFilterStanzas, pQuery)
	{
		let tmpFilterStanzas = Array.isArray(pFilterStanzas) ? pFilterStanzas : [ pFilterStanzas ];

		if (this._Controller._RequestValidator.refusesMalformedRequests() && !tmpFilterStanzas.every((pStanza) => this._Controller._RequestValidator.isRecord(pStanza)))
		{
			throw this._Controller.ErrorHandler.getError('Filter failure - every stanza of a filter must be a valid object.', 400);
		}

		return pQuery.setFilter(pFilterStanzas);
	}
}

module.exports = MeadowEndpointsFilterParser;
