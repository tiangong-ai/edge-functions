/**
 * Offline contract tests for sci_search DOI filtering and adjacent chunk extension.
 * deno test --no-config --import-map scripts/fixtures/email_auth/import_map.json \
 *   --allow-env --allow-read=supabase/functions,scripts/fixtures/email_auth \
 *   --deny-net scripts/sci_search_test.ts
 */
import {
  observations,
  providerOverrides,
  remoteEmails,
  resetObservations,
} from './fixtures/email_auth/providers.ts';

type Handler = (request: Request) => Response | Promise<Response>;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function equal(actual: unknown, expected: unknown, message: string) {
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${message}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
  );
}

const originalServe = Deno.serve;
let sciHandler: Handler | undefined;
try {
  Deno.serve = ((handler: Handler) => {
    sciHandler = handler;
    return {};
  }) as unknown as typeof Deno.serve;
  await import('../supabase/functions/sci_search/index.ts');
  assert(sciHandler, 'sci_search did not register its Deno.serve handler');
} finally {
  Deno.serve = originalServe;
}

function invokeSci(body: Record<string, unknown>, email = 'sci-contract@example.com') {
  remoteEmails.add(email);
  return sciHandler!(
    new Request('https://offline.invalid/sci_search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': btoa(JSON.stringify({ email, password: 'test-password' })),
      },
      body: JSON.stringify({
        query: 'material flow analysis',
        topK: 3,
        ...body,
      }),
    }),
  );
}

function strictOpenSearchMget(docsById: Record<string, Record<string, unknown>> = {}) {
  return (request: { index?: string; body?: { ids?: unknown } }) => {
    const ids = request.body?.ids;
    if (!Array.isArray(ids) || ids.length === 0) {
      return Promise.reject(
        new Error('action_request_validation_exception: Validation Failed: 1: no documents to get'),
      );
    }
    return Promise.resolve({
      body: {
        docs: ids.map((id) => {
          const source = typeof id === 'string' ? docsById[id] : undefined;
          return source ? { _id: id, _source: source, found: true } : { _id: id, found: false };
        }),
      },
    });
  };
}

Deno.test(
  'sci_search: non-existent DOI with extK > 0 skips mget and returns HTTP 200 with [] (getMeta=true)',
  async () => {
    resetObservations();
    providerOverrides.opensearchMget = strictOpenSearchMget();

    const response = await invokeSci({
      filter: { doi: ['10.9999/nonexistent-doi'] },
      extK: 2,
      getMeta: true,
    });

    equal(response.status, 200, 'Non-existent DOI returns HTTP 200');
    equal(await response.json(), [], 'Non-existent DOI returns empty array');
    equal(observations.mgetCalls, [], 'OpenSearch mget is not called when there are no hits');
  },
);

Deno.test(
  'sci_search: non-existent DOI with extK > 0 skips mget and returns HTTP 200 with [] (getMeta=false)',
  async () => {
    resetObservations();
    providerOverrides.opensearchMget = strictOpenSearchMget();

    const response = await invokeSci({
      filter: { doi: ['10.9999/nonexistent-doi'] },
      extK: 2,
      getMeta: false,
    });

    equal(response.status, 200, 'Non-existent DOI without metadata returns HTTP 200');
    equal(await response.json(), [], 'Non-existent DOI without metadata returns empty array');
    equal(observations.mgetCalls, [], 'OpenSearch mget is not called when there are no hits');
  },
);

Deno.test(
  'sci_search: existing DOI with extK > 0 fetches adjacent chunks and returns HTTP 200 content',
  async () => {
    resetObservations();
    const doi = '10.1000/existing-doi';
    const timestamp = 1704067200; // 2024-01
    providerOverrides.pineconeMatches = [
      {
        id: 'paper-abc_1',
        metadata: {
          doi,
          text: 'Chunk 1 text',
          journal: 'Journal of Test Science',
          date: timestamp,
        },
      },
    ];
    providerOverrides.opensearchMget = strictOpenSearchMget({
      'paper-abc_2': {
        doi,
        text: 'Chunk 2 text',
        journal: 'Journal of Test Science',
        date: timestamp,
      },
    });
    providerOverrides.journalsRows = [
      {
        doi,
        title: 'Test Paper',
        authors: ['Alice', 'Bob'],
      },
    ];

    const response = await invokeSci({
      filter: { doi: [doi] },
      extK: 1,
      getMeta: true,
    });

    equal(response.status, 200, 'Existing DOI returns HTTP 200');
    equal(
      observations.mgetCalls.map((call) => call.ids),
      [['paper-abc_0', 'paper-abc_2']],
      'Adjacent chunk IDs are fetched via mget',
    );
    const body = await response.json();
    equal(body.length, 1, 'Matched and extended chunks are grouped by DOI');
    equal(body[0].content, 'Chunk 1 text\nChunk 2 text', 'Chunks are merged in sort_id order');
    assert(
      body[0].source.includes(`https://doi.org/${doi}`),
      'Response includes DOI citation link',
    );
  },
);

Deno.test(
  'sci_search: existing hit with no neighbor IDs skips mget and returns HTTP 200 content',
  async () => {
    resetObservations();
    const doi = '10.1000/unnumbered-id';
    providerOverrides.opensearchHits = [
      {
        _id: 'paper-without-chunk-suffix',
        _source: {
          doi,
          text: 'Standalone chunk text',
          journal: 'Journal of Test Science',
          date: 1704067200,
        },
      },
    ];
    providerOverrides.opensearchMget = strictOpenSearchMget();

    const response = await invokeSci({
      filter: { doi: [doi] },
      extK: 2,
      getMeta: false,
    });

    equal(response.status, 200, 'Hit with empty extend_ids returns HTTP 200');
    equal(observations.mgetCalls, [], 'OpenSearch mget is skipped when extend_ids is empty');
    equal(
      await response.json(),
      [
        {
          content: 'Standalone chunk text',
          source: `https://doi.org/${doi}`,
        },
      ],
      'Standalone chunk content is returned',
    );
  },
);

Deno.test(
  'sci_search: backend execution error still propagates instead of returning []',
  async () => {
    resetObservations();
    providerOverrides.opensearchSearchError = new Error('OpenSearch service unavailable');

    let caught: unknown;
    try {
      await invokeSci({
        filter: { doi: ['10.1000/any-doi'] },
        extK: 2,
        getMeta: false,
      });
    } catch (error) {
      caught = error;
    }

    assert(caught instanceof Error, 'Backend error must propagate to HTTP 500 handler');
    equal(
      caught.message,
      'OpenSearch service unavailable',
      'Original backend error message is preserved',
    );
  },
);

Deno.test(
  'sci_search: omits empty filter from Pinecone/OpenSearch and preserves 0 datefilter bound',
  async () => {
    resetObservations();
    providerOverrides.opensearchMget = strictOpenSearchMget();

    const emptyRes = await invokeSci({ extK: 0, getMeta: false });
    equal(emptyRes.status, 200, 'Empty filter search returns HTTP 200');
    assert(
      !('filter' in observations.pineconeQueries[0]),
      'sci_search omits Pinecone filter when no filter is supplied',
    );
    const emptyOsQuery = observations.opensearchSearches[0]?.body?.query as {
      bool?: { filter?: unknown };
    };
    assert(
      !('filter' in (emptyOsQuery?.bool ?? {})),
      'sci_search omits OpenSearch bool.filter when no filter is supplied',
    );

    resetObservations();
    const zeroRes = await invokeSci({
      filter: { journal: [] },
      datefilter: { date: { gte: 0 } },
      extK: 0,
      getMeta: false,
    });
    equal(zeroRes.status, 200, 'Zero timestamp datefilter returns HTTP 200');
    equal(
      observations.pineconeQueries[0]?.filter,
      { $and: [{ date: { $gte: 0 } }] },
      'sci_search skips empty journal array and preserves gte: 0 in Pinecone filter',
    );
    const zeroOsQuery = observations.opensearchSearches[0]?.body?.query as {
      bool?: { filter?: unknown };
    };
    equal(
      zeroOsQuery?.bool?.filter,
      [{ range: { date: { gte: 0 } } }],
      'sci_search skips empty journal array and preserves gte: 0 in OpenSearch filter',
    );
  },
);

Deno.test(
  'sci_search: propagates per-document OpenSearch mget error items and non-array body.docs',
  async () => {
    resetObservations();
    providerOverrides.pineconeMatches = [
      {
        id: 'paper-err_1',
        metadata: {
          doi: '10.1000/err-doi',
          text: 'Chunk 1 text',
          journal: 'Journal of Test Science',
          date: 1704067200,
        },
      },
    ];
    providerOverrides.opensearchMget = () =>
      Promise.resolve({
        body: {
          docs: [
            { _id: 'paper-err_0', found: false },
            {
              _id: 'paper-err_2',
              error: { type: 'unavailable_shards_exception', reason: 'shard unavailable' },
            },
          ],
        },
      });

    let perDocError: unknown;
    try {
      await invokeSci({ extK: 1, getMeta: false });
    } catch (error) {
      perDocError = error;
    }
    assert(perDocError instanceof Error, 'Per-document mget error must propagate in sci_search');
    assert(
      perDocError.message.includes('unavailable_shards_exception'),
      `Per-document mget error preserves details: ${perDocError.message}`,
    );

    resetObservations();
    providerOverrides.pineconeMatches = [
      {
        id: 'paper-malformed_1',
        metadata: {
          doi: '10.1000/malformed-doi',
          text: 'Chunk 1 text',
          journal: 'Journal of Test Science',
          date: 1704067200,
        },
      },
    ];
    providerOverrides.opensearchMget = () =>
      Promise.resolve({
        body: { docs: null as unknown as unknown[] },
      });

    let malformedError: unknown;
    try {
      await invokeSci({ extK: 1, getMeta: false });
    } catch (error) {
      malformedError = error;
    }
    assert(malformedError instanceof Error, 'Malformed non-array mget body.docs must throw');
    assert(
      malformedError.message.includes('expected body.docs array'),
      `Malformed mget error describes shape mismatch: ${malformedError.message}`,
    );
  },
);

Deno.test(
  'sci_search: rejects malformed filter and datefilter with HTTP 400 and CORS before logging',
  async () => {
    const invalidBodies: Array<Record<string, unknown>> = [
      { filter: 'not-an-object', getMeta: false },
      { filter: ['10.1000/doi'], getMeta: false },
      { filter: { doi: '10.1000/not-an-array' }, getMeta: false },
      { filter: { doi: [123] }, getMeta: false },
      { datefilter: '2024', getMeta: false },
      { datefilter: { date: '2024' }, getMeta: false },
      { datefilter: { date: { gte: '0' } }, getMeta: false },
      { datefilter: { date: { gte: 200, lte: 100 } }, getMeta: false },
      { datefilter: { date: { extra: 1 } }, getMeta: false },
    ];

    for (const invalidBody of invalidBodies) {
      resetObservations();
      const response = await invokeSci(invalidBody);
      equal(response.status, 400, `sci_search rejects ${JSON.stringify(invalidBody)} with 400`);
      equal(
        response.headers.get('Access-Control-Allow-Origin'),
        '*',
        'sci_search 400 includes CORS header',
      );
      equal(observations.logDocuments, [], 'sci_search does not log invalid filter requests');
      equal(observations.pineconeQueries, [], 'sci_search skips Pinecone on invalid filters');
      equal(observations.opensearchSearches, [], 'sci_search skips OpenSearch on invalid filters');
    }
  },
);
