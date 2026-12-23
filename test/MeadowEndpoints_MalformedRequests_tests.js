/**
 * Meadow Endpoints — a malformed request gets an answer, and never ends the process.
 *
 * Every endpoint runs its stages through fable's waterfall, which starts each one on
 * its own tick with no try/catch around it. An exception thrown in a stage is therefore
 * uncaught: node exits, and one bad request takes the whole server down, usually before
 * any behavior (tenancy, entitlements) has had a chance to refuse the caller.
 *
 * Nothing that was answered before is answered differently because of that. The stricter
 * checks, which do refuse things that used to be taken, run only with the
 * MeadowEndpointsRefuseMalformedRequests setting, and have a suite of their own below.
 *
 * These run over HTTP against a real server, because the body a handler sees (undefined
 * on a DELETE, null, a string, a Buffer) is decided by the HTTP layer's body parser.
 *
 *   npx mocha test/MeadowEndpoints_MalformedRequests_tests.js -u tdd --exit
 */

const Chai = require('chai');
const Expect = Chai.expect;

const libHTTP = require('http');

const libFable = require('fable');
const libOrator = require('orator');
const libOratorServiceServerRestify = require('orator-serviceserver-restify');
const libMeadow = require('meadow');
const libMeadowEndpoints = require('../source/Meadow-Endpoints.js');
const libMeadowConnectionSQLite = require('meadow-connection-sqlite');

const _BookSchema = require('../test_support/model/meadow_schema/BookStore-MeadowSchema-Book.json');

// How long to wait for an answer before calling the request unanswered.
const ANSWER_TIMEOUT_MS = 1000;

// Some 40 kilobytes of JSON that no recursive serializer survives.
const DEEP_ARRAY = '['.repeat(20000) + ']'.repeat(20000);

// JSON for a value that throws when anything compares it or puts it in a string.
const UNCONVERTIBLE = '{"toString":1}';

// A session as an x-trusted-session header carries it.
const SIGNED_IN = { CustomerID: 1, SessionID: '0xTEST', DeviceID: 'Test', UserID: 42, UserRole: 'Administrator', UserRoleIndex: 5, LoggedIn: true };

// Every endpoint that takes one record, and how it refuses something else.
const SINGLE_RECORD_ENDPOINTS =
[
	[ 'POST', '/1.0/Book', 500, 'a valid record is required' ],
	[ 'PUT', '/1.0/Book', 400, 'a valid record is required' ],
	[ 'PUT', '/1.0/Book/1', 400, 'a valid record is required' ],
	[ 'PATCH', '/1.0/Book/1', 400, 'a valid record is required' ],
	[ 'PUT', '/1.0/Book/Upsert', 500, 'a valid record is required' ],
	[ 'POST', '/1.0/Book/Schema/Validate', 500, 'a valid JSON object is required' ]
];

// The ways to ask POST /Books/Query for each read.
const QUERY_MODES = [ {}, { Lite: true }, { Distinct: true, Columns: 'Title' }, { Count: true } ];

let _Fable = false;
let _Orator = false;
let _MeadowEndpoints = false;
let _Port = 0;

// Everything logged since the current test began.
let _LoggedLines = [];

/**
 * Send one request to the test server and report what came back.
 *
 * @param {Record<string, any>} pRequest - Method, Path, and optionally Body (sent as is), ContentType, Session
 * @param {Array<Function>} pGiveUpFunctions - receives a function that stops waiting for the answer
 * @return {Promise<Record<string, any>>} Answered, StatusCode, Headers and Body (parsed, if it is JSON)
 */
function exchange(pRequest, pGiveUpFunctions)
{
	return new Promise(
		(fResolve) =>
		{
			let tmpResult = { Answered: false, StatusCode: 0, Headers: {}, Body: null };
			let tmpTimeout = false;

			let tmpHeaders = {};
			if (typeof(pRequest.Body) !== 'undefined')
			{
				tmpHeaders['Content-Type'] = pRequest.ContentType || 'application/json';
				tmpHeaders['Content-Length'] = Buffer.byteLength(pRequest.Body);
			}
			if (pRequest.Session)
			{
				tmpHeaders['x-trusted-session'] = JSON.stringify(pRequest.Session);
			}

			let tmpClientRequest = libHTTP.request({ host: '127.0.0.1', port: _Port, method: pRequest.Method, path: pRequest.Path, headers: tmpHeaders, agent: false },
				(pResponse) =>
				{
					let tmpChunks = [];
					pResponse.on('data', (pChunk) => { tmpChunks.push(pChunk); });
					// The connection closed in the middle of the answer.
					pResponse.on('error', () => { return fFinish(); });
					pResponse.on('end',
						() =>
						{
							let tmpText = Buffer.concat(tmpChunks).toString('utf8');
							tmpResult.Answered = true;
							tmpResult.StatusCode = pResponse.statusCode;
							tmpResult.Headers = pResponse.headers;
							try
							{
								tmpResult.Body = JSON.parse(tmpText);
							}
							catch (pParseError)
							{
								tmpResult.Body = tmpText;
							}
							return fFinish();
						});
				});

			let fFinish = () =>
			{
				clearTimeout(tmpTimeout);
				tmpClientRequest.destroy();
				return fResolve(tmpResult);
			};
			// The socket is torn down on purpose when a request goes unanswered.
			tmpClientRequest.on('error', fFinish);
			tmpTimeout = setTimeout(fFinish, ANSWER_TIMEOUT_MS);
			pGiveUpFunctions.push(fFinish);
			tmpClientRequest.end(pRequest.Body);
		});
}

/**
 * Send some requests side by side, and report what came back along with every exception that escaped.
 *
 * Mocha's own uncaughtException listener is parked while they run, so an exception that
 * escapes an endpoint is reported here, against the requests that caused it, rather than as
 * an anonymous failure of whichever test is current.
 *
 * @param {Array<Record<string, any>>} pRequests - the requests, as exchange takes them
 * @return {Promise<Record<string, any>>} Results (one per request, in order) and Uncaught (messages)
 */
async function sendRequests(pRequests)
{
	let tmpUncaught = [];
	let tmpGiveUpFunctions = [];

	let tmpMochaListeners = process.listeners('uncaughtException');
	let fRecordUncaught = (pError) =>
	{
		tmpUncaught.push((pError && pError.message) ? pError.message : String(pError));
		// What has not been answered shortly after this is not going to be.
		setTimeout(() => { tmpGiveUpFunctions.forEach((fGiveUp) => { return fGiveUp(); }); }, 20);
	};

	process.removeAllListeners('uncaughtException');
	process.on('uncaughtException', fRecordUncaught);
	try
	{
		let tmpResults = await Promise.all(pRequests.map((pRequest) => { return exchange(pRequest, tmpGiveUpFunctions); }));
		// An endpoint can still throw after it has answered (while it logs, say), so give the
		// remaining stages a few turns of the event loop before looking.
		await new Promise((fResolve) => { setTimeout(fResolve, 5); });

		return { Results: tmpResults, Uncaught: tmpUncaught };
	}
	finally
	{
		process.removeListener('uncaughtException', fRecordUncaught);
		tmpMochaListeners.forEach((fListener) => { process.on('uncaughtException', fListener); });
	}
}

/**
 * Send one request, and report what came back along with every exception that escaped.
 *
 * @param {string} pMethod - the HTTP method
 * @param {string} pPath - the path, from the leading slash
 * @param {string} [pBody] - the request body, sent as is
 * @param {string} [pContentType] - what the body is, if not JSON
 * @return {Promise<Record<string, any>>} what exchange reports, plus Uncaught (messages)
 */
async function sendRequest(pMethod, pPath, pBody, pContentType)
{
	let tmpOutcome = await sendRequests([ { Method: pMethod, Path: pPath, Body: pBody, ContentType: pContentType } ]);
	return Object.assign(tmpOutcome.Results[0], { Uncaught: tmpOutcome.Uncaught });
}

/**
 * Do something with malformed requests refused, as they are in an app that has the setting.
 *
 * @param {Function} fWork - what to do; may be asynchronous
 * @return {Promise<void>} resolves when it is done and the setting is gone again
 */
async function whileRefusingMalformedRequests(fWork)
{
	let tmpSettings = _MeadowEndpoints.controller.settings;
	tmpSettings.MeadowEndpointsRefuseMalformedRequests = true;
	try
	{
		await fWork();
	}
	finally
	{
		delete tmpSettings.MeadowEndpointsRefuseMalformedRequests;
	}
}

/**
 * Do something twice, with the same five books each time: in an app without the setting, and in one that has it.
 *
 * @param {Function} fWork - what to do; may be asynchronous
 * @return {Promise<void>} resolves when both are done
 */
async function withAndWithoutRefusing(fWork)
{
	await fWork();
	seedBooks();
	await whileRefusingMalformedRequests(fWork);
}

/**
 * Do something while the database answers on a later tick, the way one on a network does.
 *
 * SQLite answers before the call that asked it returns, so what a stage does with the answer still
 * runs inside the guard around that stage. With any other database it does not.
 *
 * @param {Function} fWork - what to do; may be asynchronous
 * @return {Promise<void>} resolves when it is done and the database is itself again
 */
async function withLateDatabase(fWork)
{
	let tmpProvider = _MeadowEndpoints.DAL.provider;
	let tmpMethods = {};
	for (let tmpName of [ 'Create', 'Read', 'Reads', 'Update', 'Delete', 'Undelete', 'Count' ])
	{
		tmpMethods[tmpName] = tmpProvider[tmpName];
		tmpProvider[tmpName] = (pQuery, fCallback) => { return tmpMethods[tmpName](pQuery, () => { setImmediate(fCallback); }); };
	}
	try
	{
		await fWork();
	}
	finally
	{
		Object.assign(tmpProvider, tmpMethods);
	}
}

/**
 * Do something with a behavior in place, and take it out again.
 *
 * @param {string} pBehaviorHash - where the behavior goes
 * @param {Function} fBehavior - the behavior
 * @param {Function} fWork - what to do; may be asynchronous
 * @return {Promise<void>} resolves when it is done and the behavior is gone again
 */
async function withBehavior(pBehaviorHash, fBehavior, fWork)
{
	let tmpBehaviors = _MeadowEndpoints.controller.BehaviorInjection;
	tmpBehaviors.setBehavior(pBehaviorHash, fBehavior);
	try
	{
		await fWork();
	}
	finally
	{
		delete tmpBehaviors._BehaviorFunctions[pBehaviorHash];
	}
}

/**
 * Assert that a request was answered, and that no exception escaped.
 *
 * @param {Record<string, any>} pResult - what sendRequest resolved with
 * @param {number} pStatusCode - the expected HTTP status code
 * @param {string} [pDescription] - what was sent, to tell the requests in a loop apart
 */
function expectAnswer(pResult, pStatusCode, pDescription)
{
	let tmpDescription = pDescription || 'the request';
	Expect(pResult.Uncaught, `uncaught exceptions from ${tmpDescription}`).to.deep.equal([]);
	Expect(pResult.Answered, `an answer to ${tmpDescription}`).to.equal(true);
	Expect(pResult.StatusCode, `the status code for ${tmpDescription}`).to.equal(pStatusCode);
}

/**
 * Assert that a request was answered with an error from an endpoint, and that no exception escaped.
 *
 * @param {Record<string, any>} pResult - what sendRequest resolved with
 * @param {number} pStatusCode - the expected HTTP status code
 * @param {string} pMessage - text the error message must contain
 * @param {string} [pDescription] - what was sent, to tell the requests in a loop apart
 */
function expectError(pResult, pStatusCode, pMessage, pDescription)
{
	expectAnswer(pResult, pStatusCode, pDescription);
	Expect(pResult.Body, `the body for ${pDescription || 'the request'}`).to.have.property('Error').that.is.a('string');
	Expect(pResult.Body.Error).to.contain(pMessage);
}

// Shorten a request body for the description of an assertion.
function describeBody(pBody)
{
	return (typeof(pBody) === 'undefined') ? 'no body' : pBody.replace(DEEP_ARRAY, '[[[...]]]').substring(0, 80);
}

/**
 * Ask POST /Books/Query for a read, with a filter given as JSON.
 *
 * @param {Record<string, any>} pMode - one of QUERY_MODES
 * @param {string} pFilterJSON - the filter, sent as is
 * @return {Promise<Record<string, any>>} what sendRequest resolves with
 */
function sendQuery(pMode, pFilterJSON)
{
	return sendRequest('POST', '/1.0/Books/Query', JSON.stringify(Object.assign({}, pMode, { Filter: 'FILTER' })).replace('"FILTER"', pFilterJSON));
}

// The same five books before every test, whatever the one before did to them.
function seedBooks()
{
	_Fable.MeadowSQLiteProvider.db.exec(
		`DELETE FROM Book;
		INSERT INTO Book (IDBook, GUIDBook, Title, Type, Genre, PublicationYear) VALUES
			(1, 'book-guid-1', 'Angels & Demons', 'Novel', 'Thriller', 2000),
			(2, 'book-guid-2', 'Dune', 'Novel', 'Science Fiction', 1965),
			(3, 'book-guid-3', 'Neuromancer', 'Novel', 'Science Fiction', 1984),
			(4, 'book-guid-4', 'Snow Crash', 'Novel', 'Science Fiction', 1992),
			(5, 'book-guid-5', 'The Da Vinci Code', 'Novel', 'Thriller', 2003);`);
}

function readBook(pIDBook)
{
	return _Fable.MeadowSQLiteProvider.db.prepare('SELECT * FROM Book WHERE IDBook = ?').get(pIDBook);
}

function countUndeletedBooks()
{
	return _Fable.MeadowSQLiteProvider.db.prepare('SELECT COUNT(*) AS BookCount FROM Book WHERE Deleted = 0').get().BookCount;
}

/**
 * Build a custom endpoint whose only stage throws, as an endpoint with a mistake in it would.
 *
 * @param {Function} [fAnswer] - what the stage does with the response before it throws
 * @return {Function} the endpoint
 */
function buildThrowingEndpoint(fAnswer)
{
	return function (pRequest, pResponse, fNext)
	{
		let tmpRequestState = this.initializeRequestState(pRequest, 'Throwing');
		this.waterfall(
			[
				() =>
				{
					if (fAnswer)
					{
						fAnswer(pResponse);
					}
					throw new TypeError('thrown by the test');
				}
			],
			(pError) =>
			{
				return this.ErrorHandler.handleErrorIfSet(pRequest, tmpRequestState, pResponse, pError, fNext);
			});
	};
}

suite
(
	'Meadow-Endpoints malformed requests',
	() =>
	{
		suiteSetup
		(
			function (fDone)
			{
				this.timeout(30000);

				_Fable = new libFable(
					{
						Product: 'MalformedRequestsTest',
						ProductVersion: '1.0.0',
						// Any free port, on the loopback only.
						APIServerPort: 0,
						SQLite: { SQLiteFilePath: ':memory:' },
						LogStreams: [ { streamtype: 'console', level: 'fatal' } ],
						// Signed in means an x-trusted-session header; signed out means none.
						MeadowEndpointsSessionDataSource: 'Header'
					});

				// fable-log's console and file loggers both serialize what they are given, with no
				// try/catch around it, so data they cannot serialize throws wherever it is logged.
				let tmpLogger = { loggerUUID: 'MalformedRequestsTest' };
				[ 'trace', 'debug', 'info', 'warn', 'error', 'fatal' ].forEach(
					(pLevel) =>
					{
						tmpLogger[pLevel] = (pText, pObject) => { _LoggedLines.push({ Level: pLevel, Text: pText, Data: JSON.stringify(pObject, null, 4) }); };
					});
				_Fable.log.addLogger(tmpLogger, 'trace');

				_Fable.serviceManager.addServiceType('OratorServiceServer', libOratorServiceServerRestify);
				_Fable.serviceManager.addServiceType('MeadowSQLiteProvider', libMeadowConnectionSQLite);
				_Fable.serviceManager.instantiateServiceProvider('MeadowSQLiteProvider');

				_Fable.MeadowSQLiteProvider.connectAsync(
					(pError) =>
					{
						if (pError)
						{
							return fDone(pError);
						}

						_Fable.MeadowSQLiteProvider.db.exec(
							`CREATE TABLE IF NOT EXISTS Book (
								IDBook INTEGER PRIMARY KEY AUTOINCREMENT,
								GUIDBook TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000',
								CreateDate TEXT,
								CreatingIDUser INTEGER NOT NULL DEFAULT 0,
								UpdateDate TEXT,
								UpdatingIDUser INTEGER NOT NULL DEFAULT 0,
								Deleted INTEGER NOT NULL DEFAULT 0,
								DeleteDate TEXT,
								DeletingIDUser INTEGER NOT NULL DEFAULT 0,
								Title TEXT NOT NULL DEFAULT '',
								Type TEXT NOT NULL DEFAULT '',
								Genre TEXT NOT NULL DEFAULT '',
								ISBN TEXT NOT NULL DEFAULT '',
								Language TEXT NOT NULL DEFAULT '',
								ImageURL TEXT NOT NULL DEFAULT '',
								PublicationYear INTEGER NOT NULL DEFAULT 0
							);`);

						let tmpMeadow = libMeadow.new(_Fable, 'Book')
							.setProvider('SQLite')
							.setSchema(_BookSchema.Schema)
							.setJsonSchema(_BookSchema.JsonSchema)
							.setDefaultIdentifier(_BookSchema.DefaultIdentifier)
							.setDefault(_BookSchema.DefaultObject);

						_Orator = new libOrator(_Fable, {});
						_Orator.initialize(
							() =>
							{
								_MeadowEndpoints = libMeadowEndpoints.new(tmpMeadow);
								_MeadowEndpoints.connectRoutes(_Orator.serviceServer);

								// Delete and Undelete also take their ID from a body, on a route that parses one.
								_MeadowEndpoints.connectRoute(_Orator.serviceServer, 'postWithBodyParser', '/DeleteByBody', _MeadowEndpoints._Endpoints.Delete);
								_MeadowEndpoints.connectRoute(_Orator.serviceServer, 'postWithBodyParser', '/UndeleteByBody', _MeadowEndpoints._Endpoints.Undelete);
								_MeadowEndpoints.connectRoute(_Orator.serviceServer, 'get', '/ThrowBeforeAnswering', buildThrowingEndpoint());
								_MeadowEndpoints.connectRoute(_Orator.serviceServer, 'get', '/ThrowAfterAnswering', buildThrowingEndpoint((pResponse) => { pResponse.send({ AnsweredFirst: true }); }));
								// The same, past the HTTP server: an answer it does not know about, and one that is not finished.
								_MeadowEndpoints.connectRoute(_Orator.serviceServer, 'get', '/ThrowAfterEnding', buildThrowingEndpoint((pResponse) => { pResponse.writeHead(200, { 'Content-Type': 'application/json' }); pResponse.end('{"AnsweredFirst":true}'); }));
								_MeadowEndpoints.connectRoute(_Orator.serviceServer, 'get', '/ThrowWhileAnswering', buildThrowingEndpoint((pResponse) => { pResponse.writeHead(200, { 'Content-Type': 'application/json' }); pResponse.write('[1,'); }));

								_Orator.startService(
									(pStartError) =>
									{
										if (pStartError)
										{
											return fDone(pStartError);
										}
										_Port = _Orator.serviceServer.server.address().port;
										return fDone();
									});
							});
					});
			}
		);

		setup
		(
			() =>
			{
				seedBooks();
				_LoggedLines = [];
			}
		);

		suiteTeardown
		(
			function (fDone)
			{
				this.timeout(10000);
				try { _Fable.MeadowSQLiteProvider.db.close(); } catch (pIgnore) { /* ignore */ }
				_Orator.serviceServer.server.close(() => { return fDone(); });
			}
		);

		suite
		(
			'What was answered before is answered the same',
			() =>
			{
				test
				(
					'an object as the record ID is up to the database',
					async () =>
					{
						// A list of one ID compares, and binds, like the ID in it.
						expectAnswer(await sendRequest('PUT', '/1.0/Book', '{"IDBook":[1],"Title":"Updated"}'), 200);
						Expect(readBook(1).Title).to.equal('Updated');
						expectAnswer(await sendRequest('PUT', '/1.0/Book/Upsert', '{"IDBook":[1],"Title":"Upserted"}'), 200);
						Expect(readBook(1).Title).to.equal('Upserted');

						// Nothing is greater than zero about these, so an upsert creates.
						for (let tmpID of [ '{}', '[]' ])
						{
							expectAnswer(await sendRequest('PUT', '/1.0/Book/Upsert', `{"IDBook":${tmpID},"Title":"Created"}`), 200, tmpID);
						}
						Expect(countUndeletedBooks()).to.equal(7);

						expectError(await sendRequest('PUT', '/1.0/Book', '{"IDBook":{},"Title":"Changed"}'), 500, 'cannot be bound');
					}
				);

				test
				(
					'a record nested deeper than any real one is up to the database',
					async () =>
					{
						let tmpNested = '['.repeat(1000) + ']'.repeat(1000);
						expectError(await sendRequest('PUT', '/1.0/Book', `{"IDBook":1,"Title":${tmpNested}}`), 500, 'cannot be bound');
						expectAnswer(await sendRequest('POST', '/1.0/Book/Schema/Validate', `{"IDBook":1,"NotAColumn":${tmpNested}}`), 200);
						expectAnswer(await sendRequest('POST', '/1.0/Book/DeleteByBody', `{"IDBook":2,"NotAColumn":${tmpNested}}`), 200);
						Expect(readBook(2).Deleted).to.equal(1);
					}
				);

				test
				(
					'a row that is a number or a string does not stop the others',
					async () =>
					{
						let tmpCreateResult = await sendRequest('POST', '/1.0/Books', '[5,"text",{"Title":"Good"}]');
						expectAnswer(tmpCreateResult, 200);
						Expect(tmpCreateResult.Body.slice(0, 2)).to.deep.equal([ 5, 'text' ]);
						Expect(tmpCreateResult.Body[2].Title).to.equal('Good');

						expectAnswer(await sendRequest('PUT', '/1.0/Books', '[5,{"IDBook":2,"Title":"Updated"}]'), 200);
						Expect(readBook(2).Title).to.equal('Updated');

						let tmpUpsertResult = await sendRequest('PUT', '/1.0/Book/Upserts', '[5,"text",{"IDBook":3,"Title":"Upserted"}]');
						expectAnswer(tmpUpsertResult, 200);
						Expect(tmpUpsertResult.Headers['x-meadow-upsert-errored']).to.equal('2');
						Expect(readBook(3).Title).to.equal('Upserted');
					}
				);

				test
				(
					'a behavior still sees the request before anything in it is refused',
					async () =>
					{
						let tmpSeenBodies = [];
						let fRefuse = function (pRequest, pRequestState, fComplete)
						{
							tmpSeenBodies.push(pRequest.body);
							return fComplete(this.ErrorHandler.getError('sign in first', 401));
						};

						await withBehavior('Create-PreRequest', fRefuse,
							async () =>
							{
								for (let tmpBody of [ 'null', '{"hasOwnProperty":1}', DEEP_ARRAY ])
								{
									expectError(await sendRequest('POST', '/1.0/Book', tmpBody), 401, 'sign in first', describeBody(tmpBody));
								}
							});
						Expect(tmpSeenBodies).to.have.length(3);

						await withBehavior('Reads-QueryConfiguration', fRefuse,
							async () =>
							{
								for (let tmpFilter of [ '[null]', '[5]', '{}' ])
								{
									expectError(await sendQuery({}, tmpFilter), 401, 'sign in first', tmpFilter);
								}
							});
					}
				);

				test
				(
					'a form-encoded record is still a record',
					async () =>
					{
						await withAndWithoutRefusing(
							async () =>
							{
								for (let tmpRequest of [ [ 'POST', '/1.0/Book', 'Title=Created' ], [ 'PUT', '/1.0/Book', 'IDBook=1&Title=Changed' ], [ 'PUT', '/1.0/Book/Upsert', 'IDBook=2&Title=Upserted' ] ])
								{
									expectAnswer(await sendRequest(tmpRequest[0], tmpRequest[1], tmpRequest[2], 'application/x-www-form-urlencoded'), 200);
								}
								Expect(countUndeletedBooks()).to.equal(6);
								Expect(readBook(1).Title).to.equal('Changed');
								Expect(readBook(2).Title).to.equal('Upserted');
							});
					}
				);

				test
				(
					'an upsert with a null ID still creates a record',
					async () =>
					{
						await withAndWithoutRefusing(
							async () =>
							{
								let tmpResult = await sendRequest('PUT', '/1.0/Book/Upsert', '{"IDBook":null,"Title":"Created"}');
								expectAnswer(tmpResult, 200);
								Expect(tmpResult.Body.Title).to.equal('Created');
								Expect(countUndeletedBooks()).to.equal(6);
							});
					}
				);

				test
				(
					'a raw filter of well-formed stanzas still filters',
					async () =>
					{
						await withAndWithoutRefusing(
							async () =>
							{
								let tmpStanza = '{"Column":"Title","Operator":"=","Value":"Dune","Connector":"AND","Parameter":"Title"}';
								for (let tmpFilter of [ tmpStanza, `[${tmpStanza}]` ])
								{
									let tmpResult = await sendQuery({}, tmpFilter);
									expectAnswer(tmpResult, 200);
									Expect(tmpResult.Body.map((pBook) => { return pBook.Title; })).to.deep.equal([ 'Dune' ]);
								}
							});
					}
				);

				test
				(
					'delete: the ID in a body still deletes that record',
					async () =>
					{
						for (let tmpBody of [ '{"IDBook":2}', '{"IDBook":"3"}' ])
						{
							let tmpResult = await sendRequest('POST', '/1.0/Book/DeleteByBody', tmpBody);
							expectAnswer(tmpResult, 200, describeBody(tmpBody));
							Expect(tmpResult.Body.Count).to.equal(1);
						}
						Expect(readBook(2).Deleted).to.equal(1);
						Expect(readBook(3).Deleted).to.equal(1);
						Expect(countUndeletedBooks()).to.equal(3);
					}
				);

				test
				(
					'undelete: the ID in a body still undeletes that record',
					async () =>
					{
						expectAnswer(await sendRequest('DELETE', '/1.0/Book/2'), 200);
						Expect(readBook(2).Deleted).to.equal(1);

						expectAnswer(await sendRequest('POST', '/1.0/Book/UndeleteByBody', '{"IDBook":2}'), 200);
						Expect(readBook(2).Deleted).to.equal(0);
					}
				);

				test
				(
					'a stage that completes twice goes on twice',
					async () =>
					{
						let tmpRuns = [];
						await new Promise(
							(fResolve) =>
							{
								_MeadowEndpoints.controller.waterfall(
									[
										(fStageComplete) => { fStageComplete(null, 'first'); fStageComplete(null, 'second'); },
										(pValue, fStageComplete) => { tmpRuns.push(pValue); return fStageComplete(null, pValue); }
									], () => { setTimeout(fResolve, 5); });
							});
						Expect(tmpRuns).to.deep.equal([ 'first', 'second' ]);
					}
				);

				test
				(
					'a filter the parser does not know, or that is none, is ignored',
					async () =>
					{
						for (let tmpFilter of [ 'garbage', 'Title~Dune', 'FBV~Title~EQ' ])
						{
							let tmpResult = await sendRequest('GET', `/1.0/Books/FilteredTo/${tmpFilter}`);
							expectAnswer(tmpResult, 200, tmpFilter);
							Expect(tmpResult.Body, tmpFilter).to.have.length(5);
						}
						for (let tmpFilter of [ '5', 'true' ])
						{
							let tmpResult = await sendQuery({}, tmpFilter);
							expectAnswer(tmpResult, 200, tmpFilter);
							Expect(tmpResult.Body, tmpFilter).to.have.length(5);
						}
					}
				);

				test
				(
					'the controller parses a filter for an app as it always has, and an app may parse it its own way',
					async () =>
					{
						let tmpController = _MeadowEndpoints.controller;
						Expect(() => { return tmpController.parseFilter('FBJV~Title~EQ~x', _MeadowEndpoints.DAL.query); }).to.throw(Error, /^Invalid format/).that.does.not.have.property('StatusCode');

						let tmpSeenFilters = [];
						tmpController.parseFilter = (pFilterString) => { tmpSeenFilters.push(pFilterString); return true; };
						try
						{
							expectAnswer(await sendRequest('GET', '/1.0/Books/FilteredTo/in-its-own-words'), 200);
						}
						finally
						{
							delete tmpController.parseFilter;
						}
						Expect(tmpSeenFilters).to.deep.equal([ 'in-its-own-words' ]);
					}
				);

				test
				(
					'what a behavior throws is answered with its stack trace',
					async () =>
					{
						await withBehavior('Create-PreRequest', (pRequest) => { return pRequest.body.Title.trim(); },
							async () =>
							{
								let tmpResult = await sendRequest('POST', '/1.0/Book', '{"Title":5}');
								expectError(tmpResult, 500, 'is not a function');
								Expect(tmpResult.Body.Stack).to.be.a('string').that.contains('MeadowEndpoints_MalformedRequests_tests.js');
							});
					}
				);

				test
				(
					'the rebuilt query fills in one parameter after another',
					async () =>
					{
						// A value that names a later parameter gets that one's value, and $& stands for the placeholder.
						let tmpFilter = 'FBV~NotAColumn~EQ~:Title_w1~FBV~Title~EQ~$&!';
						let tmpResult = await sendRequest('GET', `/1.0/Books/FilteredTo/${encodeURIComponent(tmpFilter)}`);
						expectError(tmpResult, 500, 'no such column');
						Expect(tmpResult.Body.RebuiltQueryString).to.contain('`NotAColumn` = :Title_w1! AND `Title` = :Title_w1!');
					}
				);
			}
		);

		suite
		(
			'Delete and Undelete without an ID',
			() =>
			{
				const BODIES_WITHOUT_AN_ID = [ undefined, 'null', '5', '"text"', '[]', '{}', '{"IDBook":null}', '{"IDBook":{}}', `{"IDBook":${UNCONVERTIBLE}}`, DEEP_ARRAY ];

				test
				(
					'delete: no ID and no body asks for a valid record ID',
					async () =>
					{
						let tmpResult = await sendRequest('DELETE', '/1.0/Book');
						expectError(tmpResult, 500, 'a valid record ID is required');
						Expect(countUndeletedBooks()).to.equal(5);
					}
				);

				test
				(
					'delete: a body without an ID asks for a valid record ID',
					async () =>
					{
						for (let tmpBody of BODIES_WITHOUT_AN_ID)
						{
							let tmpResult = await sendRequest('POST', '/1.0/Book/DeleteByBody', tmpBody);
							expectError(tmpResult, 500, 'a valid record ID is required', describeBody(tmpBody));
						}
						Expect(countUndeletedBooks()).to.equal(5);
					}
				);

				test
				(
					'undelete: no ID asks for a valid record ID',
					async () =>
					{
						for (let tmpBody of BODIES_WITHOUT_AN_ID)
						{
							let tmpResult = await sendRequest('POST', '/1.0/Book/UndeleteByBody', tmpBody);
							expectAnswer(tmpResult, 500, describeBody(tmpBody));
							// This one hands its error to the HTTP server, which words the answer its own way.
							Expect(tmpResult.Body.message).to.contain('a valid record ID is required');
						}
					}
				);
			}
		);

		suite
		(
			'Bodies that are not a record',
			() =>
			{
				test
				(
					'no body, a number, a string and a boolean are refused',
					async () =>
					{
						for (let tmpBody of [ undefined, '5', '"text"', 'true' ])
						{
							for (let tmpEndpoint of SINGLE_RECORD_ENDPOINTS)
							{
								let tmpResult = await sendRequest(tmpEndpoint[0], tmpEndpoint[1], tmpBody);
								expectError(tmpResult, tmpEndpoint[2], tmpEndpoint[3], `${tmpEndpoint[0]} ${tmpEndpoint[1]} with ${describeBody(tmpBody)}`);
							}
						}
						Expect(countUndeletedBooks()).to.equal(5);
					}
				);

				test
				(
					'null is refused by everything but Validate, which says what is wrong with it',
					async () =>
					{
						for (let tmpEndpoint of SINGLE_RECORD_ENDPOINTS.slice(0, -1))
						{
							expectError(await sendRequest(tmpEndpoint[0], tmpEndpoint[1], 'null'), tmpEndpoint[2], tmpEndpoint[3], `${tmpEndpoint[0]} ${tmpEndpoint[1]}`);
						}
						let tmpResult = await sendRequest('POST', '/1.0/Book/Schema/Validate', 'null');
						expectAnswer(tmpResult, 200);
						Expect(tmpResult.Body.Valid).to.equal(false);
						Expect(countUndeletedBooks()).to.equal(5);
					}
				);

				test
				(
					'a record with its own hasOwnProperty gets an answer, and changes nothing',
					async () =>
					{
						let fSendAll = async () =>
						{
							for (let tmpEndpoint of SINGLE_RECORD_ENDPOINTS)
							{
								let tmpResult = await sendRequest(tmpEndpoint[0], tmpEndpoint[1], '{"IDBook":1,"Title":"Changed","hasOwnProperty":1}');
								expectAnswer(tmpResult, tmpEndpoint[1].endsWith('/Validate') ? 200 : 500, `${tmpEndpoint[0]} ${tmpEndpoint[1]}`);
							}
							Expect(readBook(1).Title).to.equal('Angels & Demons');
							Expect(countUndeletedBooks()).to.equal(5);
						};
						await fSendAll();
						await withLateDatabase(fSendAll);
					}
				);

				test
				(
					'a record ID that cannot be compared is refused',
					async () =>
					{
						let tmpBody = `{"IDBook":${UNCONVERTIBLE},"Title":"Changed"}`;
						expectError(await sendRequest('PUT', '/1.0/Book', tmpBody), 400, 'a valid record ID is required');
						expectError(await sendRequest('PUT', '/1.0/Book/Upsert', tmpBody), 500, 'Record upsert');
						Expect(countUndeletedBooks()).to.equal(5);
					}
				);
			}
		);

		suite
		(
			'Rows that are not a record',
			() =>
			{
				const BAD_ROWS = [ 'null', '{"hasOwnProperty":1}', `{"IDBook":${UNCONVERTIBLE}}` ];

				test
				(
					'bulk create marks the bad rows and creates the good one',
					async () =>
					{
						// A create gives out its own ID, so the one in the last bad row does not matter to it.
						let tmpResult = await sendRequest('POST', '/1.0/Books', `[${BAD_ROWS.join(',')},{"Title":"Good"}]`);
						expectAnswer(tmpResult, 200);
						Expect(tmpResult.Body).to.have.length(BAD_ROWS.length + 1);
						Expect(tmpResult.Body[0]).to.deep.equal({ Error: 'Record create failure - a valid record is required.' });
						Expect(tmpResult.Body[1].Error).to.contain('hasOwnProperty');
						Expect(tmpResult.Body[2]).to.not.have.property('Error');
						Expect(tmpResult.Body[BAD_ROWS.length].Title).to.equal('Good');
						Expect(countUndeletedBooks()).to.equal(7);
					}
				);

				test
				(
					'bulk update stops at a row it cannot take an ID from, and marks the other bad ones',
					async () =>
					{
						// The rows before the bad one are already updated, and the ones after it are not.
						expectError(await sendRequest('PUT', '/1.0/Books', '[{"IDBook":1,"Title":"Before"},null,{"IDBook":2,"Title":"After"}]'), 400, 'a valid record is required');
						Expect(readBook(1).Title).to.equal('Before');
						Expect(readBook(2).Title).to.not.equal('After');

						expectError(await sendRequest('PUT', '/1.0/Books', `[{"IDBook":${UNCONVERTIBLE},"Title":"Changed"}]`), 400, 'a valid record ID is required');

						let tmpResult = await sendRequest('PUT', '/1.0/Books', '[{"IDBook":3,"Title":"Changed","hasOwnProperty":1},{"IDBook":4,"Title":"Good"}]');
						expectAnswer(tmpResult, 200);
						Expect(tmpResult.Body[0].Error).to.contain('hasOwnProperty');
						Expect(readBook(3).Title).to.equal('Neuromancer');
						Expect(readBook(4).Title).to.equal('Good');
					}
				);

				test
				(
					'bulk upsert counts the bad rows and upserts the good one',
					async () =>
					{
						let tmpBody = `[${BAD_ROWS.join(',')},{"IDBook":2,"Title":"x","hasOwnProperty":1},{"IDBook":1,"Title":"Good"}]`;

						let tmpResult = await sendRequest('PUT', '/1.0/Book/Upserts', tmpBody);
						expectAnswer(tmpResult, 200);
						Expect(tmpResult.Body).to.have.length(1);
						Expect(tmpResult.Headers['x-meadow-upsert-errored']).to.equal(String(BAD_ROWS.length + 1));
						Expect(readBook(1).Title).to.equal('Good');
						Expect(readBook(2).Title).to.equal('Dune');

						let tmpDetailedResult = await sendRequest('PUT', '/1.0/Book/Upserts/Detailed', tmpBody);
						expectAnswer(tmpDetailedResult, 200);
						Expect(tmpDetailedResult.Body.Counts).to.deep.equal({ Total: BAD_ROWS.length + 2, Succeeded: 1, Errored: BAD_ROWS.length + 1 });
						Expect(tmpDetailedResult.Body.ErrorRecords[0].Error).to.equal('Record upsert failure - a valid record is required.');
						Expect(tmpDetailedResult.Body.ErrorRecords[2].Error).to.contain('a valid record ID is required');
					}
				);

				test
				(
					'a long run of bad rows does not exhaust the stack',
					async function ()
					{
						this.timeout(10000);
						let tmpBody = JSON.stringify(new Array(5000).fill(null));

						let tmpCreateResult = await sendRequest('POST', '/1.0/Books', tmpBody);
						expectAnswer(tmpCreateResult, 200);
						Expect(tmpCreateResult.Body).to.have.length(5000);

						let tmpUpsertResult = await sendRequest('PUT', '/1.0/Book/Upserts', tmpBody);
						expectAnswer(tmpUpsertResult, 200);
						Expect(tmpUpsertResult.Headers['x-meadow-upsert-errored']).to.equal('5000');
					}
				);
			}
		);

		suite
		(
			'Filters',
			() =>
			{
				test
				(
					'a filter that cannot be parsed gets a 400 wherever a filter goes',
					async () =>
					{
						// A JSON filter needs a column and a path in it.
						const UNPARSEABLE_FILTER = 'FBJV~Title~EQ~x';

						for (let tmpPath of [ '/1.0/Books', '/1.0/Books/Lite', '/1.0/Books/LiteExtended/Genre', '/1.0/Books/Distinct/Title', '/1.0/BookSelect', '/1.0/Books/Count' ])
						{
							let tmpResult = await sendRequest('GET', `${tmpPath}/FilteredTo/${UNPARSEABLE_FILTER}`);
							expectError(tmpResult, 400, 'the filter could not be parsed', tmpPath);
						}
						for (let tmpMode of QUERY_MODES)
						{
							expectError(await sendQuery(tmpMode, JSON.stringify(UNPARSEABLE_FILTER)), 400, 'the filter could not be parsed', JSON.stringify(tmpMode));
						}
					}
				);

				test
				(
					'a filter on a column that is no valid regular expression gets the error of the database',
					async () =>
					{
						for (let tmpColumn of [ 'Ti(tle', 'Ti[tle', 'Ti*tle', 'Title\\' ])
						{
							let tmpResult = await sendRequest('GET', `/1.0/Books/FilteredTo/${encodeURIComponent(`FBV~${tmpColumn}~EQ~x`)}`);
							expectError(tmpResult, 500, '', tmpColumn);
							Expect(tmpResult.Body.RebuiltQueryString, tmpColumn).to.be.a('string').that.contains('SELECT');
						}
					}
				);

				test
				(
					'a raw filter with something other than stanzas in it gets an error',
					async () =>
					{
						for (let tmpFilter of [ '[null]', '[5]', '["text"]', '{"hasOwnProperty":1}' ])
						{
							for (let tmpMode of QUERY_MODES)
							{
								expectError(await sendQuery(tmpMode, tmpFilter), 500, '', `${JSON.stringify(tmpMode)} ${tmpFilter}`);
							}
						}
					}
				);

				test
				(
					'a raw filter with a malformed stanza gets an error',
					async () =>
					{
						for (let tmpMember of [ 'Column', 'Operator', 'Value', 'Connector', 'Parameter' ])
						{
							for (let tmpValue of [ 'null', '5', '{}', UNCONVERTIBLE ])
							{
								let tmpStanza = JSON.stringify(Object.assign({ Column: 'Title', Operator: '=', Value: 'Dune', Connector: 'AND', Parameter: 'Title' }, { [tmpMember]: 'MEMBER' })).replace('"MEMBER"', tmpValue);
								for (let tmpMode of QUERY_MODES)
								{
									let tmpResult = await sendQuery(tmpMode, `[${tmpStanza}]`);
									// Some of these the database takes, so there is not one right answer; there has to be one, though.
									Expect(tmpResult.Uncaught, `uncaught exceptions from ${tmpStanza}`).to.deep.equal([]);
									Expect(tmpResult.Answered, `an answer to ${tmpStanza}`).to.equal(true);
								}
							}
						}
						for (let tmpFilter of [ '{}', '[{}]', '[[]]' ])
						{
							let tmpResult = await sendQuery({}, tmpFilter);
							Expect(tmpResult.Uncaught, `uncaught exceptions from ${tmpFilter}`).to.deep.equal([]);
							Expect(tmpResult.StatusCode, tmpFilter).to.equal(500);
						}
					}
				);
			}
		);

		suite
		(
			'Answering with an error',
			() =>
			{
				test
				(
					'a request that a behavior leaves without a query gets the error of the behavior',
					async () =>
					{
						await withBehavior('Reads-QueryConfiguration',
							function (pRequest, pRequestState, fComplete)
							{
								pRequestState.Query = null;
								return fComplete(this.ErrorHandler.getError('refused by the test', 403));
							},
							async () => { expectError(await sendRequest('GET', '/1.0/Books'), 403, 'refused by the test'); });
					}
				);

				test
				(
					'the rebuilt query stops growing with values that name each other',
					async () =>
					{
						// Each of these makes the string three times as long: some 16 megabytes of answer for a
						// request this size, and out of memory a few filters on.
						let tmpFilters = [ 'FBV~NotAColumn~EQ~:Title_w1:Title_w1:Title_w1' ];
						for (let i = 2; i < 40; i++)
						{
							tmpFilters.push(`FBV~Title~EQ~:Title_w${i}:Title_w${i}:Title_w${i}`);
						}

						let tmpResult = await sendRequest('GET', `/1.0/Books/FilteredTo/${encodeURIComponent(tmpFilters.join('~'))}`);
						expectError(tmpResult, 500, 'no such column');
						Expect(tmpResult.Body.RebuiltQueryString.length).to.be.below(2000000);
					}
				);

				test
				(
					'the rebuilt query has its parameters filled in',
					() =>
					{
						let rebuild = (pBody, pParameters) => { return _MeadowEndpoints.controller.ErrorHandler.rebuildQueryString(pBody, pParameters); };

						Expect(rebuild('`Title` = :Title_w0 AND `Year` = :Year_w1;', { Title_w0: 'Dune', Year_w1: 1965 })).to.equal('`Title` = Dune AND `Year` = 1965;');
						// Names that share a beginning, joined and JSON columns, and columns that need their quotes.
						Expect(rebuild(':Title_w1 :Title_w11', { Title_w1: 'a', Title_w11: 'b' })).to.equal('a b');
						Expect(rebuild(':Book.Title_w0 :Some Column_w1 :Some-Column_2', { 'Book.Title_w0': 'a', 'Some Column_w1': 5, 'Some-Column_2': null })).to.equal('a 5 null');
						// Placeholders without a value, one that is no regular expression, and a value that cannot be a string.
						Expect(rebuild(':Title_w0 12:30:45', {})).to.equal(':Title_w0 12:30:45');
						Expect(rebuild(':Ti(tle_w0 :Title_w1', { 'Ti(tle_w0': 'a', Title_w1: 'b' })).to.equal(':Ti(tle_w0 b');
						Expect(rebuild(':Title_w0 :Title_w1', { Title_w0: JSON.parse(UNCONVERTIBLE), Title_w1: 'b' })).to.equal(':Title_w0 b');
						// One long value is not growth.
						Expect(rebuild(':Title_w0', { Title_w0: 'x'.repeat(5000000) })).to.have.length(5000000);
						// A value that stands for the rest of the query, two thousand times, is.
						Expect(rebuild(`:Title_w0 ${'x'.repeat(1000)}`, { Title_w0: "$'".repeat(2000) })).to.have.length.below(10000);
						// Nothing to rebuild.
						Expect(rebuild(undefined, { Title_w0: 'Dune' })).to.equal('');
						Expect(rebuild('SELECT 1', null)).to.equal('SELECT 1');
					}
				);

				test
				(
					'an error whose context cannot be logged is logged without it',
					() =>
					{
						let tmpRecord = { IDBook: 1 };
						tmpRecord.Self = tmpRecord;
						let tmpError = _MeadowEndpoints.controller.ErrorHandler.getError('refused by the test', 400);

						_MeadowEndpoints.controller.log.logRequestError({ url: '/1.0/Book/1' }, { Verb: 'Read', SessionData: SIGNED_IN, Record: tmpRecord }, tmpError);

						Expect(_LoggedLines).to.have.length(1);
						Expect(_LoggedLines[0].Level).to.equal('error');
						Expect(_LoggedLines[0].Text).to.contain('refused by the test');
						Expect(_LoggedLines[0].Data).to.contain('/1.0/Book/1');
					}
				);

				test
				(
					'a record can be logged whatever is in it, and so can a request without one',
					() =>
					{
						let prepare = (pRecord) => { return _MeadowEndpoints.controller.log.prepareLogData({}, { Record: pRecord }, {}); };

						Expect(prepare({ IDBook: 1, GUIDBook: 'book-guid-1', hasOwnProperty: 5 })).to.deep.equal({ IDBook: 1, GUIDBook: 'book-guid-1' });
						Expect(prepare(null)).to.deep.equal({});
						Expect(prepare(undefined)).to.deep.equal({});
					}
				);

				test
				(
					'Orator\'s in-process server gets its errors answered too',
					function (fDone)
					{
						// With no service server registered, Orator falls back to the one that runs in process.
						let tmpFable = new libFable({ Product: 'InProcessTest', LogStreams: [ { streamtype: 'console', level: 'fatal' } ] });
						let tmpOrator = new libOrator(tmpFable, {});
						tmpOrator.initialize(
							() =>
							{
								libMeadowEndpoints.new(_MeadowEndpoints.DAL).connectRoutes(tmpOrator.serviceServer);
								tmpOrator.startService(
									() =>
									{
										tmpOrator.invoke('DELETE', '/1.0/Book', undefined,
											(pError, pResponseData) =>
											{
												Expect(JSON.parse(pResponseData).Error).to.contain('a valid record ID is required');

												// An error whose context cannot be written as JSON goes out without the context.
												let tmpAnswers = [];
												let tmpResponse = { send: (pAnswer) => { tmpAnswers.push(JSON.stringify(pAnswer)); } };
												let tmpController = _MeadowEndpoints.controller;
												tmpController.ErrorHandler.sendError({ url: '/1.0/Book/1' }, { Verb: 'Update', SessionData: SIGNED_IN, Record: JSON.parse(DEEP_ARRAY) }, tmpResponse, tmpController.ErrorHandler.getError('refused by the test', 400),
													() =>
													{
														Expect(tmpAnswers).to.deep.equal([ '{"Error":"refused by the test","StatusCode":400}' ]);
														return fDone();
													});
											});
									});
							});
					}
				);
			}
		);

		suite
		(
			'Stages that throw',
			() =>
			{
				let runWaterfall = (pStages) =>
				{
					return new Promise((fResolve) => { _MeadowEndpoints.controller.waterfall(pStages, (...pResults) => { return fResolve(pResults); }); });
				};

				test
				(
					'an endpoint that throws answers with an error, and logs where it happened',
					async () =>
					{
						let tmpResult = await sendRequest('GET', '/1.0/Book/ThrowBeforeAnswering');
						expectError(tmpResult, 500, 'thrown by the test');
						// The stack trace is for whoever runs the server, not for the client.
						Expect(tmpResult.Body).to.not.have.property('Stack');
						Expect(_LoggedLines.filter((pLine) => { return (pLine.Level === 'error') && pLine.Data && pLine.Data.includes('MeadowEndpoints_MalformedRequests_tests.js'); })).to.have.length(1);
					}
				);

				test
				(
					'an endpoint that throws after it has answered does not answer again',
					async () =>
					{
						for (let tmpEndpoint of [ 'ThrowAfterAnswering', 'ThrowAfterEnding' ])
						{
							_LoggedLines = [];
							let tmpResult = await sendRequest('GET', `/1.0/Book/${tmpEndpoint}`);
							expectAnswer(tmpResult, 200, tmpEndpoint);
							Expect(tmpResult.Body, tmpEndpoint).to.deep.equal({ AnsweredFirst: true });
							Expect(_LoggedLines.some((pLine) => { return (pLine.Level === 'error') && pLine.Text.includes('thrown by the test'); }), tmpEndpoint).to.equal(true);
						}
					}
				);

				test
				(
					'an endpoint that throws in the middle of its answer closes the connection',
					async () =>
					{
						let tmpStarted = Date.now();
						let tmpResult = await sendRequest('GET', '/1.0/Book/ThrowWhileAnswering');
						Expect(tmpResult.Uncaught).to.deep.equal([]);
						// The client learns at once that the rest is not coming, rather than waiting for it.
						Expect(tmpResult.Answered).to.equal(false);
						Expect(Date.now() - tmpStarted).to.be.below(ANSWER_TIMEOUT_MS);
					}
				);

				test
				(
					'the waterfall stops at a stage that throws, whatever it throws',
					async () =>
					{
						for (let tmpThrown of [ new TypeError('thrown by the test'), 'thrown by the test', { Message: 'thrown by the test' } ])
						{
							let tmpLaterStageRan = false;
							let tmpResults = await runWaterfall([ (fStageComplete) => { return fStageComplete(); }, () => { throw tmpThrown; }, (fStageComplete) => { tmpLaterStageRan = true; return fStageComplete(); } ]);
							Expect(tmpResults).to.have.length(1);
							Expect(tmpResults[0]).to.be.an.instanceof(Error);
							Expect(tmpResults[0].message).to.equal('thrown by the test');
							Expect(tmpResults[0].StatusCode).to.equal(500);
							Expect(tmpLaterStageRan).to.equal(false);
						}

						let tmpResults = await runWaterfall([ () => { throw undefined; } ]);
						Expect(tmpResults[0]).to.be.an.instanceof(Error);
					}
				);

				test
				(
					'an error meant for the client keeps its status code',
					async () =>
					{
						let tmpError = _MeadowEndpoints.controller.ErrorHandler.getError('refused by the test', 403);
						let tmpResults = await runWaterfall([ () => { throw tmpError; } ]);
						Expect(tmpResults).to.deep.equal([ tmpError ]);
						Expect(tmpError.StatusCode).to.equal(403);
					}
				);

				test
				(
					'what a stage does after it threw does not count, and what it throws after it completed is only logged',
					async () =>
					{
						let tmpRuns = [];
						let tmpFirstResults = await runWaterfall(
							[
								(fStageComplete) => { setTimeout(() => { return fStageComplete(null, 'too late'); }, 1); throw new Error('thrown by the test'); },
								(pValue, fStageComplete) => { tmpRuns.push(pValue); return fStageComplete(); }
							]);
						Expect(tmpFirstResults[0].message).to.equal('thrown by the test');
						await new Promise((fResolve) => { setTimeout(fResolve, 10); });
						Expect(tmpRuns).to.deep.equal([]);

						for (let tmpThrown of [ new Error('thrown afterwards'), _MeadowEndpoints.controller.ErrorHandler.getError('thrown afterwards', 403) ])
						{
							_LoggedLines = [];
							let tmpSecondResults = await runWaterfall(
								[
									(fStageComplete) => { fStageComplete(null, 'done'); throw tmpThrown; },
									(pValue, fStageComplete) => { return fStageComplete(null, pValue); }
								]);
							Expect(tmpSecondResults).to.deep.equal([ null, 'done' ]);
							Expect(_LoggedLines.filter((pLine) => { return (pLine.Level === 'error') && pLine.Text.includes('thrown afterwards'); })).to.have.length(1);
						}
					}
				);

				test
				(
					'stages that behave run as they always have',
					async () =>
					{
						let tmpStages =
						[
							(fStageComplete) => { return fStageComplete(null, 1, 2); },
							(pFirst, pSecond, fStageComplete) => { setTimeout(() => { return fStageComplete(null, pFirst + pSecond); }, 1); },
							(pSum, fStageComplete) => { return fStageComplete(null, pSum, 'done'); }
						];
						Expect(await runWaterfall(tmpStages)).to.deep.equal([ null, 3, 'done' ]);
						Expect(await runWaterfall([ (fStageComplete) => { return fStageComplete('an error message'); } ])).to.deep.equal([ 'an error message' ]);
					}
				);
			}
		);

		suite
		(
			'With MeadowEndpointsRefuseMalformedRequests on',
			() =>
			{
				let expectRefusal = async (pBody) =>
				{
					for (let tmpEndpoint of SINGLE_RECORD_ENDPOINTS)
					{
						let tmpResult = await sendRequest(tmpEndpoint[0], tmpEndpoint[1], pBody);
						expectError(tmpResult, tmpEndpoint[2], tmpEndpoint[3], `${tmpEndpoint[0]} ${tmpEndpoint[1]} with ${describeBody(pBody)}`);
					}
					Expect(readBook(1).Title).to.equal('Angels & Demons');
					Expect(countUndeletedBooks()).to.equal(5);
				};

				const BAD_ROWS = [ 'null', '5', '"text"', '{"hasOwnProperty":1}', DEEP_ARRAY ];

				test
				(
					'only true switches it on',
					() =>
					{
						let tmpSettings = _MeadowEndpoints.controller.settings;
						let tmpValidator = _MeadowEndpoints.controller._RequestValidator;
						Expect(tmpValidator.refusesMalformedRequests()).to.equal(false);
						for (let tmpValue of [ undefined, null, false, 0, '', 'false', '0', 'yes', {} ])
						{
							tmpSettings.MeadowEndpointsRefuseMalformedRequests = tmpValue;
							Expect(tmpValidator.refusesMalformedRequests(), String(tmpValue)).to.equal(false);
						}
						// A setting that comes from the environment is text.
						for (let tmpValue of [ true, 1, 'true', ' True ', '1' ])
						{
							tmpSettings.MeadowEndpointsRefuseMalformedRequests = tmpValue;
							Expect(tmpValidator.refusesMalformedRequests(), String(tmpValue)).to.equal(true);
						}
						delete tmpSettings.MeadowEndpointsRefuseMalformedRequests;
					}
				);

				test
				(
					'no body, null, a number, a string and a boolean are refused',
					async () =>
					{
						await whileRefusingMalformedRequests(
							async () =>
							{
								for (let tmpBody of [ undefined, 'null', '5', '"text"', 'true' ])
								{
									await expectRefusal(tmpBody);
								}
							});
					}
				);

				test
				(
					'a record with its own hasOwnProperty is refused',
					async () =>
					{
						await whileRefusingMalformedRequests(
							async () =>
							{
								await expectRefusal('{"IDBook":1,"Title":"Changed","hasOwnProperty":1}');
							});
					}
				);

				test
				(
					'a record nested too deeply to serialize is refused',
					async () =>
					{
						await whileRefusingMalformedRequests(
							async () =>
							{
								await expectRefusal(DEEP_ARRAY);
								await expectRefusal(`{"IDBook":1,"Title":${DEEP_ARRAY}}`);
								await expectRefusal(`{"IDBook":1,"Title":"Changed","NotAColumn":${DEEP_ARRAY}}`);
							});
					}
				);

				test
				(
					'a record too wide and too deep to log is refused',
					async () =>
					{
						await whileRefusingMalformedRequests(
							async () =>
							{
								// Half a million values, each on a line of its own that is indented by its level.
								await expectRefusal(`{"IDBook":1,"Title":${'['.repeat(500)}0${',0'.repeat(520000)}${']'.repeat(500)}}`);
							});
					}
				);

				test
				(
					'a behavior does not get to see what is not a record',
					async () =>
					{
						let tmpSeenBodies = [];
						await whileRefusingMalformedRequests(
							() =>
							{
								return withBehavior('Create-PreRequest',
									(pRequest, pRequestState, fComplete) =>
									{
										tmpSeenBodies.push(pRequest.body);
										return fComplete();
									},
									async () =>
									{
										for (let tmpBody of [ 'null', '{"hasOwnProperty":1}', DEEP_ARRAY ])
										{
											expectError(await sendRequest('POST', '/1.0/Book', tmpBody), 500, 'a valid record is required', describeBody(tmpBody));
										}
										expectAnswer(await sendRequest('POST', '/1.0/Book', '{"Title":"Good"}'), 200);
									});
							});
						Expect(tmpSeenBodies).to.have.length(1);
						Expect(tmpSeenBodies[0].Title).to.equal('Good');
					}
				);

				test
				(
					'the nesting limit leaves room for real data',
					async () =>
					{
						await whileRefusingMalformedRequests(
							async () =>
							{
								let fNest = (pLevels) => { return JSON.parse('['.repeat(pLevels) + ']'.repeat(pLevels)); };

								Expect(_MeadowEndpoints.controller._RequestValidator.isRecord(fNest(128))).to.equal(true);
								Expect(_MeadowEndpoints.controller._RequestValidator.isRecord(fNest(129))).to.equal(false);

								// How often an object is referred to does not count, and neither does what is in a Buffer.
								let tmpShared = { Value: 1 };
								let tmpRecord = { Title: 'x', Many: new Array(5000).fill(tmpShared), Bytes: Buffer.alloc(5000) };
								tmpRecord.Self = tmpRecord;
								Expect(_MeadowEndpoints.controller._RequestValidator.isRecord(tmpRecord)).to.equal(true);
							});
					}
				);

				test
				(
					'an object as the record ID is refused',
					async () =>
					{
						await whileRefusingMalformedRequests(
							async () =>
							{
								for (let tmpID of [ '{}', '[]', UNCONVERTIBLE ])
								{
									let tmpBody = `{"IDBook":${tmpID},"Title":"Changed"}`;
									expectError(await sendRequest('PUT', '/1.0/Book', tmpBody), 400, 'a valid record ID is required', `an update with ${tmpBody}`);
									expectError(await sendRequest('PUT', '/1.0/Book/Upsert', tmpBody), 500, 'Record upsert', `an upsert with ${tmpBody}`);
								}
								Expect(countUndeletedBooks()).to.equal(5);
							});
					}
				);

				test
				(
					'bulk create marks the bad rows and creates the good one',
					async () =>
					{
						await whileRefusingMalformedRequests(
							async () =>
							{
								let tmpResult = await sendRequest('POST', '/1.0/Books', `[${BAD_ROWS.join(',')},{"Title":"Good"}]`);
								expectAnswer(tmpResult, 200);
								Expect(tmpResult.Body).to.have.length(BAD_ROWS.length + 1);
								for (let i = 0; i < BAD_ROWS.length; i++)
								{
									Expect(tmpResult.Body[i], describeBody(BAD_ROWS[i])).to.deep.equal({ Error: 'Record create failure - a valid record is required.' });
								}
								Expect(tmpResult.Body[BAD_ROWS.length].Title).to.equal('Good');
								Expect(countUndeletedBooks()).to.equal(6);
							});
					}
				);

				test
				(
					'bulk update refuses the request',
					async () =>
					{
						await whileRefusingMalformedRequests(
							async () =>
							{
								for (let tmpRow of BAD_ROWS)
								{
									expectError(await sendRequest('PUT', '/1.0/Books', `[${tmpRow}]`), 400, 'a valid record is required', describeBody(tmpRow));
								}
								expectError(await sendRequest('PUT', '/1.0/Books', `[{"IDBook":${UNCONVERTIBLE},"Title":"Changed"}]`), 400, 'a valid record ID is required');

								// The rows before the bad one are already updated, and the ones after it are not.
								expectError(await sendRequest('PUT', '/1.0/Books', '[{"IDBook":1,"Title":"Before"},null,{"IDBook":2,"Title":"After"}]'), 400, 'a valid record is required');
								Expect(readBook(1).Title).to.equal('Before');
								Expect(readBook(2).Title).to.not.equal('After');
							});
					}
				);

				test
				(
					'bulk upsert counts the bad rows and upserts the good one',
					async () =>
					{
						await whileRefusingMalformedRequests(
							async () =>
							{
								let tmpBadRows = BAD_ROWS.concat([ `{"IDBook":${UNCONVERTIBLE}}` ]);
								let tmpBody = `[${tmpBadRows.join(',')},{"IDBook":1,"Title":"Good"}]`;

								let tmpResult = await sendRequest('PUT', '/1.0/Book/Upserts', tmpBody);
								expectAnswer(tmpResult, 200);
								Expect(tmpResult.Body).to.have.length(1);
								Expect(tmpResult.Headers['x-meadow-upsert-errored']).to.equal(String(tmpBadRows.length));
								Expect(readBook(1).Title).to.equal('Good');

								let tmpDetailedResult = await sendRequest('PUT', '/1.0/Book/Upserts/Detailed', tmpBody);
								expectAnswer(tmpDetailedResult, 200);
								Expect(tmpDetailedResult.Body.Counts).to.deep.equal({ Total: tmpBadRows.length + 1, Succeeded: 1, Errored: tmpBadRows.length });
								for (let i = 0; i < BAD_ROWS.length; i++)
								{
									Expect(tmpDetailedResult.Body.ErrorRecords[i].Error, describeBody(BAD_ROWS[i])).to.equal('Record upsert failure - a valid record is required.');
								}
								Expect(tmpDetailedResult.Body.ErrorRecords[BAD_ROWS.length].Error).to.contain('a valid record ID is required');
							});
					}
				);

				test
				(
					'a raw filter with something other than stanzas in it gets a 400',
					async () =>
					{
						await whileRefusingMalformedRequests(
							async () =>
							{
								for (let tmpFilter of [ '5', 'true', '[null]', '[5]', '["text"]', '{"hasOwnProperty":1}', DEEP_ARRAY, `{"Column":"Title","Operator":"=","Value":${DEEP_ARRAY},"Connector":"AND","Parameter":"Title"}` ])
								{
									for (let tmpMode of QUERY_MODES)
									{
										expectError(await sendQuery(tmpMode, tmpFilter), 400, 'every stanza of a filter must be a valid object', `${JSON.stringify(tmpMode)} ${describeBody(tmpFilter)}`);
									}
								}
							});
					}
				);
			}
		);

		suite
		(
			'Every route',
			() =>
			{
				test
				(
					'answers every body, signed out and signed in, with the setting off and on, however late the database is',
					async function ()
					{
						this.timeout(60000);

						const ROUTE_PARAMETERS = { IDRecord: '1', Begin: '0', Cap: '10', Filter: 'FBV~Title~EQ~Dune', ColumnName: 'Title', ByField: 'Title', ByValue: 'Dune', Columns: 'Title', ExtraColumns: 'Genre' };
						const BODIES = [ undefined, '{}', '[]', '"text"', '5', 'null', '[null]' ];

						let tmpRoutes = Object.values(_Orator.serviceServer.server.router.getRoutes()).filter((pRoute) => { return !pRoute.path.includes('/Throw'); });
						// If routes stop turning up here, this is testing nothing.
						Expect(tmpRoutes.length).to.be.at.least(43);

						let fSendAll = async () =>
						{
							for (let tmpRoute of tmpRoutes)
							{
								let tmpPath = tmpRoute.path.replace(/:(\w+)/g, (pMatch, pName) => { return encodeURIComponent(ROUTE_PARAMETERS[pName]); });
								let tmpRequests = [];
								for (let tmpBody of BODIES)
								{
									tmpRequests.push({ Method: tmpRoute.method, Path: tmpPath, Body: tmpBody });
									tmpRequests.push({ Method: tmpRoute.method, Path: tmpPath, Body: tmpBody, Session: SIGNED_IN });
								}

								seedBooks();
								let tmpOutcome = await sendRequests(tmpRequests);

								Expect(tmpOutcome.Uncaught, `uncaught exceptions from ${tmpRoute.method} ${tmpRoute.path}`).to.deep.equal([]);
								tmpOutcome.Results.forEach(
									(pResult, pIndex) =>
									{
										Expect(pResult.Answered, `an answer to ${tmpRoute.method} ${tmpRoute.path} with ${describeBody(tmpRequests[pIndex].Body)}`).to.equal(true);
									});
							}
						};

						await withAndWithoutRefusing(fSendAll);
						await withLateDatabase(() => { return withAndWithoutRefusing(fSendAll); });
					}
				);
			}
		);
	}
);
