/**
 * Offline contract tests for Batch 1 search fixes across edge functions.
 * deno test --no-config --import-map scripts/fixtures/search_contracts/import_map.json \
 *   --allow-env --allow-read=supabase/functions,scripts/fixtures \
 *   --deny-net scripts/search_contracts_test.ts
 */
import { RequestValidationError } from '../supabase/functions/_shared/http_utils.ts';
import {
  buildOpenSearchFilters,
  SearchFilter,
} from '../supabase/functions/_shared/search_helpers.ts';
import {
  observations,
  providerOverrides,
  remoteEmails,
  resetObservations,
} from './fixtures/search_contracts/providers.ts';

type Handler = (request: Request) => Response | Promise<Response>;

const adjacentSearchFunctions = [
  'esg_search',
  'standard_search',
  'edu_search',
  'report_search',
  'textbook_search',
  'green_deal_search',
  'internal_search',
] as const;

const allTestedFunctions = [...adjacentSearchFunctions, 'patent_search'] as const;
type FunctionName = (typeof allTestedFunctions)[number];

const handlers = new Map<FunctionName, Handler>();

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
let capturedHandler: Handler | undefined;
try {
  Deno.serve = ((handler: Handler) => {
    capturedHandler = handler;
    return {};
  }) as unknown as typeof Deno.serve;
  for (const name of allTestedFunctions) {
    capturedHandler = undefined;
    await import(`../supabase/functions/${name}/index.ts`);
    assert(capturedHandler, `${name} did not register its Deno.serve handler`);
    handlers.set(name, capturedHandler);
  }
} finally {
  Deno.serve = originalServe;
}

function invoke(name: FunctionName, body: Record<string, unknown>) {
  const email = `search-contract+${name}@example.com`;
  remoteEmails.add(email);
  const handler = handlers.get(name)!;
  return handler(
    new Request(`https://offline.invalid/${name}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': btoa(JSON.stringify({ email, password: 'test-password' })),
      },
      body: JSON.stringify({
        query: 'carbon neutrality policy',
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

for (const name of adjacentSearchFunctions) {
  Deno.test(
    `${name}: extK > 0 with zero initial hits skips mget and returns HTTP 200 with []`,
    async () => {
      resetObservations();
      providerOverrides.opensearchMget = strictOpenSearchMget();

      const response = await invoke(name, { extK: 2 });
      equal(response.status, 200, `${name} returns HTTP 200 on empty search`);
      equal(await response.json(), [], `${name} returns [] on empty search`);
      equal(observations.mgetCalls, [], `${name} does not call OpenSearch mget when no hits exist`);
    },
  );

  Deno.test(`${name}: backend OpenSearch search error propagates`, async () => {
    resetObservations();
    providerOverrides.opensearchSearchError = new Error(`${name} backend unavailable`);

    let caught: unknown;
    try {
      await invoke(name, { extK: 2 });
    } catch (error) {
      caught = error;
    }

    assert(caught instanceof Error, `${name} propagates backend error`);
    equal(caught.message, `${name} backend unavailable`, `${name} preserves error message`);
  });
}

Deno.test('patent_search: zero initial hits returns HTTP 200 with [] instead of 500', async () => {
  resetObservations();
  const response = await invoke('patent_search', {});
  equal(response.status, 200, 'patent_search returns HTTP 200 when no patents match');
  equal(await response.json(), [], 'patent_search returns [] when no patents match');
});

for (const name of [
  'esg_search',
  'standard_search',
  'textbook_search',
  'internal_search',
  'patent_search',
] as const) {
  Deno.test(`${name}: omits empty filter from Pinecone and OpenSearch queries`, async () => {
    resetObservations();
    providerOverrides.opensearchMget = strictOpenSearchMget();

    const response = await invoke(name, { extK: 0 });
    equal(response.status, 200, `${name} returns HTTP 200`);
    equal(observations.pineconeQueries.length, 1, `${name} sends one Pinecone query`);
    assert(
      !('filter' in observations.pineconeQueries[0]),
      `${name} omits filter key when no filter is supplied`,
    );
    const osQuery = observations.opensearchSearches[0]?.body?.query as {
      bool?: { filter?: unknown };
    };
    assert(
      !('filter' in (osQuery?.bool ?? {})),
      `${name} omits OpenSearch bool.filter when no filter is supplied`,
    );
  });
}

for (const name of ['report_search', 'green_deal_search', 'internal_search'] as const) {
  Deno.test(
    `${name}: preserves all fields in multi-field filter for Pinecone and OpenSearch`,
    async () => {
      resetObservations();
      providerOverrides.opensearchMget = strictOpenSearchMget();

      const response = await invoke(name, {
        filter: { tag: ['eu'], rec_id: ['doc-1'] },
        extK: 0,
      });
      equal(response.status, 200, `${name} returns HTTP 200`);
      equal(
        observations.pineconeQueries[0]?.filter,
        {
          $and: [{ tag: { $in: ['eu'] } }, { rec_id: { $in: ['doc-1'] } }],
        },
        `${name} maps all filter fields to Pinecone $and`,
      );
      const osQuery = observations.opensearchSearches[0]?.body?.query as {
        bool?: { filter?: unknown };
      };
      equal(
        osQuery?.bool?.filter,
        [{ terms: { tag: ['eu'] } }, { terms: { rec_id: ['doc-1'] } }],
        `${name} creates one OpenSearch terms clause per field`,
      );
    },
  );
}

Deno.test('esg_search: preserves 0 timestamp in datefilter range', async () => {
  resetObservations();
  providerOverrides.opensearchMget = strictOpenSearchMget();

  const response = await invoke('esg_search', {
    datefilter: { publication_date: { gte: 0, lte: 0 } },
    extK: 0,
  });
  equal(response.status, 200, 'esg_search returns HTTP 200');
  equal(
    observations.pineconeQueries[0]?.filter,
    { $and: [{ publication_date: { $gte: 0, $lte: 0 } }] },
    'gte: 0 and lte: 0 are preserved in Pinecone range filter',
  );
  const osQuery = observations.opensearchSearches[0]?.body?.query as {
    bool?: { filter?: unknown };
  };
  equal(
    osQuery?.bool?.filter,
    [{ range: { publication_date: { gte: 0, lte: 0 } } }],
    'gte: 0 and lte: 0 are preserved in OpenSearch range filter',
  );
});

Deno.test(
  'textbook_search: Pinecone match maps metadata.author and merges adjacent chunks',
  async () => {
    resetObservations();
    providerOverrides.pineconeMatches = [
      {
        id: 'tb-1_1',
        metadata: {
          rec_id: 'tb-1',
          page_number: 12,
          isbn_number: '978-0-123456-78-9',
          text: 'Chapter chunk 1',
          title: 'Environmental Engineering',
          author: 'Jane Doe',
          publication_date: 1704067200,
        },
      },
    ];
    providerOverrides.opensearchMget = strictOpenSearchMget({
      'tb-1_2': {
        rec_id: 'tb-1',
        page_number: 13,
        isbn_number: '978-0-123456-78-9',
        text: 'Chapter chunk 2',
        title: 'Environmental Engineering',
        author: 'Jane Doe',
        publication_date: 1704067200,
      },
    });

    const response = await invoke('textbook_search', { extK: 1 });
    equal(response.status, 200, 'textbook_search returns HTTP 200');
    const rows = await response.json();
    equal(rows.length, 1, 'Chunks grouped into one document');
    equal(rows[0].content, 'Chapter chunk 1\nChapter chunk 2', 'Adjacent chunks merged in order');
    assert(rows[0].source.includes('Jane Doe'), `Author included in source: ${rows[0].source}`);
    assert(!rows[0].source.includes('undefined'), `No undefined in source: ${rows[0].source}`);
  },
);

Deno.test(
  'standard_search: Pinecone match maps metadata.effective_date without NaN date',
  async () => {
    resetObservations();
    const timestamp = 1704067200;
    const expectedDateObj = new Date(timestamp * 1000);
    const expectedDate = `${expectedDateObj.getFullYear()}-${String(expectedDateObj.getMonth() + 1).padStart(2, '0')}-${String(expectedDateObj.getDate()).padStart(2, '0')}`;
    providerOverrides.pineconeMatches = [
      {
        id: 'std-1_0',
        metadata: {
          rec_id: 'std-1',
          organization: 'MEE',
          standard_number: 'HJ 1131-2020',
          title: 'Air Quality Standard',
          effective_date: timestamp,
          text: 'Standard limit details',
        },
      },
    ];

    const response = await invoke('standard_search', { extK: 0 });
    equal(response.status, 200, 'standard_search returns HTTP 200');
    const rows = await response.json();
    equal(rows.length, 1, 'One standard returned');
    assert(rows[0].source.includes(expectedDate), `Formatted date included: ${rows[0].source}`);
    assert(!rows[0].source.includes('NaN'), `No NaN in date: ${rows[0].source}`);
  },
);

Deno.test('green_deal_search: handles missing or array tags without crashing', async () => {
  resetObservations();
  providerOverrides.pineconeMatches = [
    {
      id: 'gd-1_0',
      metadata: {
        rec_id: 'gd-1',
        title: 'Battery Regulation',
        document_id: 'EU-2023-1542',
        issue_agency: 'European Parliament',
        publish_date: 1704067200,
        text: 'Battery recycling rules',
      },
    },
    {
      id: 'gd-2_0',
      metadata: {
        rec_id: 'gd-2',
        title: 'Circular Economy Plan',
        document_id: 'COM-2020-98',
        issue_agency: 'European Commission',
        publish_date: 1704067200,
        tags: ['circular', ' waste '],
        text: 'Circular rules',
      },
    },
  ];

  const response = await invoke('green_deal_search', { extK: 0 });
  equal(response.status, 200, 'green_deal_search returns HTTP 200');
  const rows = await response.json();
  equal(rows.length, 2, 'Both documents returned');
  equal(rows[0].tag, [], 'Missing tags yields empty array');
  equal(rows[1].tag, ['circular', 'waste'], 'Array tags are trimmed');
});

for (const name of ['esg_search', 'standard_search'] as const) {
  Deno.test(
    `${name}: empty meta_contains result short-circuits before generateEmbedding`,
    async () => {
      resetObservations();
      providerOverrides.rpcResult = { data: [], error: null };

      const response = await invoke(name, { meta_contains: 'nonexistent-company' });
      equal(response.status, 200, `${name} returns HTTP 200`);
      equal(
        observations.embeddingCalls,
        0,
        `${name} skips embedding call when meta_contains is empty`,
      );
      equal(observations.pineconeQueries.length, 0, `${name} skips Pinecone query`);
      equal(observations.opensearchSearches.length, 0, `${name} skips OpenSearch query`);
    },
  );

  Deno.test(`${name}: meta_contains RPC error propagates instead of dropping filter`, async () => {
    resetObservations();
    providerOverrides.rpcResult = {
      data: null as unknown as [],
      error: { message: 'RPC timeout' },
    };

    let caught: unknown;
    try {
      await invoke(name, { meta_contains: 'target-company' });
    } catch (error) {
      caught = error;
    }

    assert(caught instanceof Error, `${name} propagates RPC failure`);
    assert(caught.message.includes('RPC timeout'), `${name} preserves RPC error message`);
    equal(observations.pineconeQueries.length, 0, `${name} does not run unfiltered Pinecone query`);
  });
}

Deno.test(
  'report_search: omits wholly empty field-level filter arrays from Pinecone and OpenSearch',
  async () => {
    resetObservations();
    providerOverrides.opensearchMget = strictOpenSearchMget();

    const response = await invoke('report_search', {
      filter: { organization: [] },
      extK: 0,
    });
    equal(response.status, 200, 'report_search returns HTTP 200');
    assert(
      !('filter' in observations.pineconeQueries[0]),
      'Pinecone omits filter when all field arrays are empty',
    );
    const osQuery = observations.opensearchSearches[0]?.body?.query as {
      bool?: { filter?: unknown };
    };
    assert(
      !('filter' in (osQuery?.bool ?? {})),
      'OpenSearch omits bool.filter when all field arrays are empty',
    );
  },
);

Deno.test(
  'report_search: skips empty field-level arrays in mixed filter objects while keeping populated fields',
  async () => {
    resetObservations();
    providerOverrides.opensearchMget = strictOpenSearchMget();

    const response = await invoke('report_search', {
      filter: { organization: [], title: ['water'] },
      extK: 0,
    });
    equal(response.status, 200, 'report_search returns HTTP 200');
    equal(
      observations.pineconeQueries[0]?.filter,
      { $and: [{ title: { $in: ['water'] } }] },
      'Pinecone skips empty organization array and preserves title filter',
    );
    const osQuery = observations.opensearchSearches[0]?.body?.query as {
      bool?: { filter?: unknown };
    };
    equal(
      osQuery?.bool?.filter,
      [{ terms: { title: ['water'] } }],
      'OpenSearch skips empty organization array and preserves title filter',
    );
  },
);

Deno.test(
  'textbook_search: propagates per-document OpenSearch mget error items instead of silently dropping them',
  async () => {
    resetObservations();
    providerOverrides.pineconeMatches = [
      {
        id: 'tb-err_1',
        metadata: {
          rec_id: 'tb-err',
          page_number: 1,
          isbn_number: '978-0-000000-00-1',
          text: 'Chunk 1',
          title: 'Test Book',
          author: 'Author',
          publication_date: 1704067200,
        },
      },
    ];
    providerOverrides.opensearchMget = () =>
      Promise.resolve({
        body: {
          docs: [
            { _id: 'tb-err_0', found: false },
            {
              _id: 'tb-err_2',
              error: { type: 'unavailable_shards_exception', reason: 'shard unavailable' },
            },
          ],
        },
      });

    let caught: unknown;
    try {
      await invoke('textbook_search', { extK: 1 });
    } catch (error) {
      caught = error;
    }

    assert(caught instanceof Error, 'Per-document mget error must propagate');
    assert(
      caught.message.includes('unavailable_shards_exception'),
      `Error preserves OpenSearch error details: ${caught.message}`,
    );
  },
);

Deno.test(
  'textbook_search: propagates error when OpenSearch mget body.docs is not an array',
  async () => {
    resetObservations();
    providerOverrides.pineconeMatches = [
      {
        id: 'tb-malformed_1',
        metadata: {
          rec_id: 'tb-malformed',
          page_number: 1,
          isbn_number: '978-0-000000-00-2',
          text: 'Chunk 1',
          title: 'Test Book',
          author: 'Author',
          publication_date: 1704067200,
        },
      },
    ];
    providerOverrides.opensearchMget = () =>
      Promise.resolve({
        body: { docs: null as unknown as unknown[] },
      });

    let caught: unknown;
    try {
      await invoke('textbook_search', { extK: 1 });
    } catch (error) {
      caught = error;
    }

    assert(caught instanceof Error, 'Malformed non-array mget body.docs must throw');
    assert(
      caught.message.includes('expected body.docs array'),
      `Error describes malformed mget response: ${caught.message}`,
    );
  },
);

for (const name of [
  'esg_search',
  'standard_search',
  'report_search',
  'textbook_search',
  'green_deal_search',
  'internal_search',
  'patent_search',
] as const) {
  Deno.test(
    `${name}: rejects malformed filter values with HTTP 400 and CORS before provider calls`,
    async () => {
      const invalidFilters = [{ country: 'Japan' }, 'Japan', ['Japan'], { country: [123] }];

      for (const invalidFilter of invalidFilters) {
        resetObservations();
        const response = await invoke(name, { filter: invalidFilter, extK: 0 });
        equal(
          response.status,
          400,
          `${name} rejects filter=${JSON.stringify(invalidFilter)} with HTTP 400`,
        );
        equal(
          response.headers.get('Access-Control-Allow-Origin'),
          '*',
          `${name} malformed filter 400 includes CORS header`,
        );
        equal(observations.embeddingCalls, 0, `${name} skips embedding on malformed filter`);
        equal(observations.pineconeQueries, [], `${name} skips Pinecone on malformed filter`);
        equal(observations.opensearchSearches, [], `${name} skips OpenSearch on malformed filter`);
      }
    },
  );
}

for (const name of ['esg_search', 'standard_search', 'textbook_search', 'patent_search'] as const) {
  Deno.test(
    `${name}: rejects malformed datefilter values with HTTP 400 and CORS before provider calls`,
    async () => {
      const invalidDateFilters = [
        '2024',
        ['2024'],
        { publication_date: '2024' },
        { publication_date: { gte: '0' } },
        { publication_date: { gte: 200, lte: 100 } },
        { publication_date: { unknown: 1 } },
      ];

      for (const invalidDateFilter of invalidDateFilters) {
        resetObservations();
        const response = await invoke(name, { datefilter: invalidDateFilter, extK: 0 });
        equal(
          response.status,
          400,
          `${name} rejects datefilter=${JSON.stringify(invalidDateFilter)} with HTTP 400`,
        );
        equal(
          response.headers.get('Access-Control-Allow-Origin'),
          '*',
          `${name} malformed datefilter 400 includes CORS header`,
        );
        equal(observations.embeddingCalls, 0, `${name} skips embedding on malformed datefilter`);
        equal(observations.pineconeQueries, [], `${name} skips Pinecone on malformed datefilter`);
        equal(
          observations.opensearchSearches,
          [],
          `${name} skips OpenSearch on malformed datefilter`,
        );
      }
    },
  );
}

Deno.test(
  'buildOpenSearchFilters: throws RequestValidationError on non-array field filter values',
  () => {
    let caught: unknown;
    try {
      buildOpenSearchFilters({
        filter: { country: 'Japan' } as unknown as SearchFilter,
      });
    } catch (error) {
      caught = error;
    }

    assert(
      caught instanceof RequestValidationError,
      'buildOpenSearchFilters rejects non-array filter values with RequestValidationError',
    );
  },
);
