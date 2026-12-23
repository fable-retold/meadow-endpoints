/**
* Meadow Endpoint - Read a Set of Records
*/
const doAPIEndpointReads = function(pRequest, pResponse, fNext)
{
	let tmpRequestState = this.initializeRequestState(pRequest, 'Reads');
	let fBehaviorInjector = (pBehaviorHash) => { return (fStageComplete) => { this.BehaviorInjection.runBehavior(pBehaviorHash, this, pRequest, tmpRequestState, fStageComplete); }; };

	this.waterfall(
	[
		(fStageComplete) =>
		{
			tmpRequestState.Query = this.DAL.query;
			this.stampSessionOverrideOnQuery(tmpRequestState);

			this.stampPaginationOnQuery(pRequest, tmpRequestState);
			if (typeof(pRequest.params.Filter) === 'string')
			{
				// If a filter has been passed in, parse it and add the values to the query.
				this._FilterParser.parseRequestFilter(pRequest.params.Filter, tmpRequestState.Query);
			}
			else if (pRequest.params.Filter)
			{
				this._FilterParser.setFilterStanzas(pRequest.params.Filter, tmpRequestState.Query);
			}

			return fStageComplete();
		},
		fBehaviorInjector(`Reads-QueryConfiguration`),
		(fStageComplete) =>
		{
			this.DAL.doReads(tmpRequestState.Query, fStageComplete);
		},
		(pQuery, pRecords, fStageComplete) =>
		{
			if (!pRecords)
			{
				return fStageComplete(this.ErrorHandler.getError('No records found.', 404));
			}
			tmpRequestState.Records = pRecords;
			return fStageComplete();
		},
		fBehaviorInjector(`Reads-PostOperation`),
		(fStageComplete) =>
		{
			this.doStreamRecordArray(pResponse, tmpRequestState.Records, fStageComplete);
		},
		(fStageComplete) =>
		{
			this.log.requestCompletedSuccessfully(pRequest, tmpRequestState, 'Read a list of records.');
			return fStageComplete();
		}
	],
	(pError) =>
	{
		return this.ErrorHandler.handleErrorIfSet(pRequest, tmpRequestState, pResponse, pError, fNext);
	});
};

module.exports = doAPIEndpointReads;
