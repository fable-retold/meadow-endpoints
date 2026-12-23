// How much longer than the query and its parameter values together the readable copy of a failed query may get.
const MAXIMUM_REBUILT_QUERY_GROWTH = 1048576;

/**
 * Error object extended with the extra response-shape metadata
 * meadow-endpoints attaches: an HTTP StatusCode and a flag telling
 * the error handler whether to include a stack trace in the response.
 *
 * @typedef {Error & { StatusCode?: number, SuppressSoftwareTrace?: boolean, code?: string }} MeadowEndpointError
 */

class MeadowEndpointsControllerErrorBase
{
	/**
	 * @param {import('../Meadow-Endpoints-Controller-Base.js')} pController
	 */
	constructor(pController)
	{
		this._Controller = pController;
	}

	// Get the error object
	getError(pMessage, pStatusCode, pSuppressSoftwareTrace)
	{
		const tmpError = /** @type {MeadowEndpointError} */ (new Error(pMessage));

		// Default the error status code to 400 if none is passed
		tmpError.StatusCode = (typeof(pStatusCode) == 'number') ? pStatusCode : 400;
		// This suppresses the stack trace from being sent back or logged.
		// And by default it does not send a stack trace, as we expect errors created this way to be protocol, schema or data related.
		tmpError.SuppressSoftwareTrace = (typeof(pSuppressSoftwareTrace) != 'undefined') ? pSuppressSoftwareTrace : true;

		return tmpError;
	}

	/**
	 * Coerce anything that arrives on an error path into a MeadowEndpointError.
	 *
	 * The behavior injection contract (see Meadow-Endpoints-Controller-BehaviorInjection.js)
	 * lets a handler signal failure with a string, and endpoints may still complete a
	 * waterfall with a legacy {Code, Message} object. Neither carries a `message`, so
	 * without this the response body and the log line both end up empty.
	 *
	 * @param {*} pError - the error to coerce, of any shape
	 * @return {MeadowEndpointError} the error as a MeadowEndpointError
	 */
	normalizeError(pError)
	{
		if (pError instanceof Error)
		{
			const tmpNativeError = /** @type {MeadowEndpointError} */ (pError);

			// Filled in place rather than rebuilt so the original stack survives.
			if ((typeof(tmpNativeError.message) !== 'string') || (tmpNativeError.message.length < 1))
			{
				tmpNativeError.message = `Unknown ${tmpNativeError.name || 'Error'}.`;
			}

			return tmpNativeError;
		}

		if (typeof(pError) === 'string')
		{
			return this.getError(pError, 500);
		}

		if ((typeof(pError) === 'object') && (pError !== null))
		{
			// Legacy {Code, Message} errors carry an HTTP status in Code; anything else
			// (a driver error code such as ER_BAD_FIELD_ERROR) is not a status code.
			const tmpStatusCode = (typeof(pError.StatusCode) === 'number') ? pError.StatusCode
				: ((typeof(pError.Code) === 'number') && (pError.Code >= 100) && (pError.Code <= 599)) ? pError.Code
				: 500;

			const tmpMessage = ((typeof(pError.Message) === 'string') && (pError.Message.length > 0)) ? pError.Message
				: ((typeof(pError.message) === 'string') && (pError.message.length > 0)) ? pError.message
				: this.describeError(pError);

			const tmpError = this.getError(tmpMessage, tmpStatusCode, pError.SuppressSoftwareTrace);

			if ((typeof(pError.code) === 'string') || (typeof(pError.code) === 'number'))
			{
				tmpError.code = String(pError.code);
			}

			return tmpError;
		}

		return this.getError(this.describeError(pError), 500);
	}

	/**
	 * Flatten an error into a message string, for the in-band per-record failure markers
	 * the bulk endpoints attach to a returned record.
	 *
	 * A raw Error cannot be used there: `message` is not an enumerable own property, so
	 * JSON.stringify drops it and the marker reaches the client with no message at all.
	 *
	 * @param {*} pError - the error to flatten, of any shape
	 * @return {string} the error message
	 */
	getErrorMessage(pError)
	{
		return this.normalizeError(pError).message;
	}

	/**
	 * Describe an error value that carries no message of its own, so its payload still
	 * reaches the log and the client rather than being flattened to [object Object].
	 *
	 * @param {*} pError - the error value to describe
	 * @return {string} a serialized description of the error
	 */
	describeError(pError)
	{
		try
		{
			const tmpSerializedError = JSON.stringify(pError);

			if ((typeof(tmpSerializedError) === 'string') && (tmpSerializedError !== '{}'))
			{
				return (tmpSerializedError.length > 512) ? tmpSerializedError.substring(0, 512) : tmpSerializedError;
			}
		}
		catch (pSerializationError)
		{
			// Fall through to the tag-based description below.
		}

		// Object.prototype.toString is used rather than String() because it is safe for
		// null-prototype and Symbol.toPrimitive-hostile values, which would otherwise
		// throw from inside the error handler itself.
		return Object.prototype.toString.call(pError);
	}

	// Handle an error if set -- some errors don't send the response back because they aren't fully errory errors.
	handleErrorIfSet(pRequest, pRequestState, pResponse, pError, fCallback)
	{
		if (pError)
		{
			return this.sendError(pRequest, pRequestState, pResponse, pError, fCallback);
		}

		return fCallback();
	}

	// Send an error object
	sendError(pRequest, pRequestState, pResponse, pError, fCallback)
	{
		const tmpError = this.normalizeError(pError);

		this._Controller.log.logRequestError(pRequest, pRequestState, tmpError);

		// A stage can fail after it has answered the request (while logging it, for example), or while a
		// list is on its way. There is no second answer to give, and sending one throws. The HTTP server
		// would send one for the error, so it gets false, which ends the request.
		if (pResponse.headersSent)
		{
			if (!pResponse.writableEnded)
			{
				// The client has part of an answer and will not get the rest.
				pResponse.destroy();
			}
			return fCallback(false);
		}

		// Unset means send them; only an explicit false opts out.  Orator's in-process server has no status to set.
		if ((this._Controller.ControllerOptions.SendErrorStatusCodes !== false) && (typeof(pResponse.status) === 'function'))
		{
			let tmpStatusCode = (typeof(tmpError.StatusCode) === 'number') ? tmpError.StatusCode : 500;
			pResponse.status(tmpStatusCode);
		}

		let tmpResponseObject = (
			{
				Error:tmpError.message,
				StatusCode:tmpError.StatusCode
			});

		tmpResponseObject = this._Controller.ErrorHandler.prepareRequestContextOutputObject(tmpResponseObject, pRequest, pRequestState, tmpError);

		try
		{
			pResponse.send(tmpResponseObject);
		}
		catch (pSendError)
		{
			// The context of an error holds what the client sent, which may be more than can be written as JSON.
			// The error itself can be.
			pResponse.send({ Error: tmpError.message, Code: tmpError.code, StatusCode: tmpError.StatusCode });
		}

		fCallback(tmpError);
	}

	/**
	 * Reconstruct a non prepared string version of a query, to help whoever reads the error.
	 *
	 * Column names and values come from the client. A name may be no regular expression and a value may
	 * have no text, and then the placeholder stays. A value may also name other placeholders, which are
	 * then filled in too: that can multiply the text with every parameter until the process runs out of
	 * memory, so a parameter that would take it past the limit is left out.
	 *
	 * @param {any} pQueryBody - the query, with a `:Name` placeholder for each parameter
	 * @param {Record<string, any>} pQueryParameters - the parameter values, by name
	 * @return {string} the query with its parameters filled in, or an empty string if there is no query
	 */
	rebuildQueryString(pQueryBody, pQueryParameters)
	{
		let tmpQueryString = (typeof(pQueryBody) === 'string') ? pQueryBody : '';

		const tmpParameters = [];
		let tmpLengthLimit = tmpQueryString.length;
		for (const tmpName of Object.keys(pQueryParameters || {}))
		{
			try
			{
				const tmpParameter = { Placeholder: new RegExp(`:${tmpName}\\b`, 'g'), Text: String(pQueryParameters[tmpName]) };
				tmpLengthLimit += tmpParameter.Text.length;
				tmpParameters.push(tmpParameter);
			}
			catch (pParameterError)
			{
				// There is no way to fill this one in.
			}
		}
		tmpLengthLimit = (tmpLengthLimit * 2) + MAXIMUM_REBUILT_QUERY_GROWTH;

		for (const tmpParameter of tmpParameters)
		{
			const tmpPlaceholderCount = (tmpQueryString.match(tmpParameter.Placeholder) || []).length;
			// $& and its kin in a replacement stand for a piece of the query itself.
			const tmpPatternCount = (tmpParameter.Text.match(/\$[&`']/g) || []).length;
			const tmpGrowth = tmpPlaceholderCount * (tmpParameter.Text.length + (tmpPatternCount * tmpQueryString.length));

			if ((tmpQueryString.length + tmpGrowth) <= tmpLengthLimit)
			{
				tmpQueryString = tmpQueryString.replace(tmpParameter.Placeholder, tmpParameter.Text);
			}
		}

		return tmpQueryString;
	}

	// This looks for some generic markers in the request state and puts them into a log or send object
	prepareRequestContextOutputObject(pObjectToPopulate, pRequest, pRequestState, pError)
	{
		// Internally created errors supress stack traces
		if (pError)
		{
			pObjectToPopulate.Error = pError.message;
			pObjectToPopulate.Code = pError.code;
			pObjectToPopulate.StatusCode = pError.StatusCode;

			if (!pError.SuppressSoftwareTrace)
			{
				pObjectToPopulate.Stack = pError.stack;
			}

			if (pRequestState.hasOwnProperty('Record'))
			{
				pObjectToPopulate.Record = pRequestState.Record;
			}

			if (pRequestState.hasOwnProperty('Query') && pRequestState.Query && (typeof(pRequestState.Query) == 'object'))
			{
				if (pRequestState.Query.query)
				{
					if (typeof(pRequestState.Query.query.body) == 'string')
					{
						pObjectToPopulate.Query = pRequestState.Query.query.body;
					}

					if ((typeof(pRequestState.Query.query.parameters) == 'object'))
					{
						pObjectToPopulate.QueryParameters = pRequestState.Query.query.parameters;

						pObjectToPopulate.RebuiltQueryString = this.rebuildQueryString(pObjectToPopulate.Query, pObjectToPopulate.QueryParameters);
					}
				}
			}
		}

		return pObjectToPopulate;
	}
}

module.exports = MeadowEndpointsControllerErrorBase;
