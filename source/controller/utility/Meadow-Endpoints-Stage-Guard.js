/**
* Meadow Endpoint Utility Class - Run a waterfall whose stages cannot end the process.
*
* fable's waterfall starts each stage on its own tick with no try/catch around it. An
* exception thrown in a stage is therefore uncaught, and node exits: one bad request
* takes the whole server down.
*
* @license MIT
*
* @author Steven Velozo <steven@velozo.com>
* @module Meadow
*/

class MeadowEndpointsStageGuard
{
	/**
	 * @param {import('../Meadow-Endpoints-Controller-Base.js')} pController - The controller instance to which this guard belongs.
	 */
	constructor(pController)
	{
		this._Controller = pController;
	}

	/**
	 * Run a set of stages in order, the way fable's waterfall does, with each one guarded.
	 *
	 * @param {Array<Function>} pStages - the stages; each takes the previous stage's results, then a callback
	 * @param {Function} fComplete - called with (pError, ...pResults) after the last stage or the first error
	 *
	 * @return {any} whatever the waterfall returns
	 */
	waterfall(pStages, fComplete)
	{
		let tmpStages = Array.isArray(pStages) ? pStages.map((fStage) => this.guardStage(fStage)) : pStages;

		return this._Controller.DAL.fable.Utility.waterfall(tmpStages, fComplete);
	}

	/**
	 * Wrap a stage so that an exception it throws becomes the error it completes with.
	 *
	 * This covers what the stage does before it returns. Anything it leaves for later, in the
	 * callback of a DAL method for example, runs outside the guard: have the callback hand
	 * its result over, and do the work in the next stage.
	 *
	 * @param {Function} fStage - the stage to guard
	 *
	 * @return {Function} the guarded stage
	 */
	guardStage(fStage)
	{
		return (...pStageParameters) =>
		{
			let fStageComplete = pStageParameters.pop();
			let tmpCompleted = false;
			let tmpFailed = false;

			let fComplete = (...pResults) =>
			{
				// What a stage left running before it threw has nothing to add: the request is already answered.
				if (tmpFailed)
				{
					return;
				}
				tmpCompleted = true;
				return fStageComplete(...pResults);
			};

			try
			{
				return fStage(...pStageParameters, fComplete);
			}
			catch (pThrownError)
			{
				let tmpError = this._Controller.ErrorHandler.normalizeError(pThrownError);

				// A stage that throws after it has completed already has the next one on its way, so the log is all there is to tell.
				if (tmpCompleted)
				{
					this.logThrownError(tmpError);
					return;
				}
				tmpFailed = true;
				return fStageComplete(this.prepareThrownError(tmpError));
			}
		};
	}

	/**
	 * Get the error a stage threw ready to complete the stage with.
	 *
	 * An error from getError was meant for the client and goes on as it is. Anything else was
	 * not expected, so its stack trace is written to the log and kept out of the response.
	 *
	 * @param {import('../components/Meadow-Endpoints-Controller-Error.js').MeadowEndpointError} pError - what the stage threw, as an error
	 *
	 * @return {import('../components/Meadow-Endpoints-Controller-Error.js').MeadowEndpointError} the error to complete the stage with
	 */
	prepareThrownError(pError)
	{
		if (typeof(pError.StatusCode) !== 'number')
		{
			this.logThrownError(pError);
			pError.StatusCode = 500;
			pError.SuppressSoftwareTrace = true;
		}

		return pError;
	}

	/**
	 * Write what a stage threw to the log, with where it happened.
	 *
	 * @param {Error} pError - what the stage threw, as an error
	 */
	logThrownError(pError)
	{
		this._Controller.log.error(`An endpoint stage for ${this._Controller.DAL.scope} threw an exception: ${pError.message}`, { Stack: pError.stack });
	}
}

module.exports = MeadowEndpointsStageGuard;
