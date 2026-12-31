/**
 * Offline contract tests for Batch 2 hardening:
 * - CORS headers across 200, 400, and 401 responses
 * - JSON and query/topK/extK request validation with bounds
 * - Request-scoped stateless Supabase clients (no concurrent session cross-talk)
 * - OpenSearch Client reuse in logInsert keyed by (region, domain)
 *
 * deno test --no-config --import-map scripts/fixtures/batch2/import_map.json \
 *   --allow-env --allow-read=supabase/functions,scripts/fixtures \
 *   --deny-net scripts/batch2_hardening_test.ts
 */
import logInsert from '../supabase/functions/_shared/supabase_function_log.ts';
import {
  deniedEmails,
  observations,
  providerOverrides,
  remoteEmails,
  resetObservations,
} from './fixtures/batch2/providers.ts';

type Handler = (request: Request) => Response | Promise<Response>;

const searchWithExtFunctions = [
  'sci_search',
  'esg_search',
  'standard_search',
  'edu_search',
  'report_search',
  'textbook_search',
  'green_deal_search',
  'internal_search',
] as const;

const allSearchFunctions = [...searchWithExtFunctions, 'patent_search', 'bigquery_search'] as const;
const generationFunctions = ['info_extract', 'kg_generate', 'question_generation'] as const;
const allFunctions = [...allSearchFunctions, ...generationFunctions] as const;
type FunctionName = (typeof allFunctions)[number];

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
const originalBigqueryKey = Deno.env.get('BIGQUERY_KEY');
let capturedHandler: Handler | undefined;
try {
  Deno.env.set('BIGQUERY_KEY', btoa('{}'));
  Deno.serve = ((handler: Handler) => {
    capturedHandler = handler;
    return {};
  }) as unknown as typeof Deno.serve;
  for (const name of allFunctions) {
    capturedHandler = undefined;
    await import(`../supabase/functions/${name}/index.ts`);
    assert(capturedHandler, `${name} did not register its Deno.serve handler`);
    handlers.set(name, capturedHandler);
  }
} finally {
  Deno.serve = originalServe;
  if (originalBigqueryKey === undefined) Deno.env.delete('BIGQUERY_KEY');
  else Deno.env.set('BIGQUERY_KEY', originalBigqueryKey);
}

function makeRequest(
  name: FunctionName,
  rawBody: string,
  email: string,
  password = 'valid-password',
) {
  const isGen = (generationFunctions as readonly string[]).includes(name);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (isGen) {
    headers.email = email;
    headers.password = password;
  } else {
    headers['x-api-key'] = btoa(JSON.stringify({ email, password }));
  }
  return handlers.get(name)!(
    new Request(`https://offline.invalid/${name}`, {
      method: 'POST',
      headers,
      body: rawBody,
    }),
  );
}

function validPayload(name: FunctionName): Record<string, unknown> {
  if (name === 'info_extract' || name === 'kg_generate') {
    return { context: 'Carbon capture removes CO2 from flue gas.', question: 'What is captured?' };
  }
  if (name === 'question_generation') {
    return { query: 'life cycle assessment' };
  }
  if (name === 'sci_search') {
    return { query: 'life cycle assessment', topK: 3, extK: 0, getMeta: false };
  }
  return { query: 'life cycle assessment', topK: 3 };
}

Deno.test(
  'logInsert: reuses OpenSearch Client for identical region/domain and refreshes on change',
  () => {
    const prevRegion = Deno.env.get('OPENSEARCH_REGION');
    const prevDomain = Deno.env.get('OPENSEARCH_DOMAIN');
    try {
      resetObservations();
      Deno.env.set('OPENSEARCH_REGION', 'us-east-1');
      Deno.env.set('OPENSEARCH_DOMAIN', 'https://aoss-1.example.invalid');

      logInsert('a@example.com', 1, 'sci_search', 5, 0);
      logInsert('b@example.com', 2, 'sci_search', 5, 0);
      logInsert('c@example.com', 3, 'sci_search', 5, 0);

      equal(observations.logDocuments.length, 3, 'All 3 log calls write documents');
      equal(
        observations.opensearchClientCreations.length,
        1,
        'Repeated logInsert calls with same region/domain reuse one OpenSearch Client',
      );

      Deno.env.set('OPENSEARCH_DOMAIN', 'https://aoss-2.example.invalid');
      logInsert('d@example.com', 4, 'sci_search', 5, 0);

      equal(
        observations.opensearchClientCreations.length,
        2,
        'Changing OPENSEARCH_DOMAIN creates a fresh OpenSearch Client',
      );
      equal(
        observations.opensearchClientCreations[1]?.node,
        'https://aoss-2.example.invalid',
        'New client targets updated domain',
      );
    } finally {
      if (prevRegion === undefined) Deno.env.delete('OPENSEARCH_REGION');
      else Deno.env.set('OPENSEARCH_REGION', prevRegion);
      if (prevDomain === undefined) Deno.env.delete('OPENSEARCH_DOMAIN');
      else Deno.env.set('OPENSEARCH_DOMAIN', prevDomain);
    }
  },
);

for (const name of allFunctions) {
  Deno.test(
    `${name}: returns CORS headers on 200, 400 (invalid JSON), and 401 responses`,
    async () => {
      const deniedEmail = `denied+${name}@example.com`;
      deniedEmails.add(deniedEmail);
      try {
        resetObservations();
        const unauthRes = await makeRequest(
          name,
          JSON.stringify(validPayload(name)),
          deniedEmail,
          'wrong-pass',
        );
        equal(unauthRes.status, 401, `${name} rejects unauthenticated request with 401`);
        equal(
          unauthRes.headers.get('Access-Control-Allow-Origin'),
          '*',
          `${name} 401 includes Access-Control-Allow-Origin`,
        );
      } finally {
        deniedEmails.delete(deniedEmail);
      }

      const okEmail = `cors-ok+${name}@example.com`;
      remoteEmails.add(okEmail);

      resetObservations();
      const badJsonRes = await makeRequest(name, '{not-json', okEmail);
      equal(badJsonRes.status, 400, `${name} returns 400 for malformed JSON`);
      equal(
        badJsonRes.headers.get('Access-Control-Allow-Origin'),
        '*',
        `${name} 400 includes Access-Control-Allow-Origin`,
      );
      equal(observations.logDocuments, [], `${name} does not log invalid JSON requests`);

      resetObservations();
      if (name === 'patent_search') {
        providerOverrides.pineconeMatches = [
          {
            id: 'US-1',
            metadata: {
              abstract: 'Patent abstract',
              country: 'US',
              publication_date: 1704067200,
              title: 'Test Patent',
              url: 'https://example.invalid/patent',
            },
          },
        ];
      }
      const okRes = await makeRequest(name, JSON.stringify(validPayload(name)), okEmail);
      equal(okRes.status, 200, `${name} returns 200 for valid request`);
      equal(
        okRes.headers.get('Access-Control-Allow-Origin'),
        '*',
        `${name} 200 includes Access-Control-Allow-Origin`,
      );
    },
  );
}

for (const name of searchWithExtFunctions) {
  Deno.test(
    `${name}: validates required query and strict topK/extK bounds with HTTP 400`,
    async () => {
      const email = `bounds+${name}@example.com`;
      remoteEmails.add(email);

      const invalidBodies = [
        { query: '   ', topK: 5, extK: 0 },
        { query: 'valid query', topK: 0, extK: 0 },
        { query: 'valid query', topK: 101, extK: 0 },
        { query: 'valid query', topK: [3], extK: 0 },
        { query: 'valid query', topK: '   ', extK: 0 },
        { query: 'valid query', topK: true, extK: 0 },
        { query: 'valid query', topK: { toString: 1 }, extK: 0 },
        { query: 'valid query', topK: 1.5, extK: 0 },
        { query: 'valid query', topK: 5, extK: -1 },
        { query: 'valid query', topK: 5, extK: 21 },
        { query: 'valid query', topK: 5, extK: [] },
        { query: 'valid query', topK: 5, extK: '   ' },
        { query: 'valid query', topK: 5, extK: false },
        { query: 'valid query', topK: 5, extK: { toString: 1 } },
      ];

      for (const invalidBody of invalidBodies) {
        resetObservations();
        const response = await makeRequest(name, JSON.stringify(invalidBody), email);
        equal(response.status, 400, `${name} rejects ${JSON.stringify(invalidBody)} with 400`);
        equal(
          response.headers.get('Access-Control-Allow-Origin'),
          '*',
          `${name} validation error includes CORS header`,
        );
        equal(observations.logDocuments, [], `${name} does not log rejected validation request`);
      }
    },
  );
}

Deno.test(
  'patent_search: validates required query and strict topK bounds with HTTP 400',
  async () => {
    const email = 'bounds+patent_search@example.com';
    remoteEmails.add(email);

    for (const invalidBody of [
      { query: '   ' },
      { query: 'valid', topK: 0 },
      { query: 'valid', topK: 101 },
      { query: 'valid', topK: [3] },
      { query: 'valid', topK: '   ' },
      { query: 'valid', topK: { toString: 1 } },
    ]) {
      resetObservations();
      const response = await makeRequest('patent_search', JSON.stringify(invalidBody), email);
      equal(response.status, 400, `patent_search rejects ${JSON.stringify(invalidBody)} with 400`);
      equal(
        response.headers.get('Access-Control-Allow-Origin'),
        '*',
        'patent_search 400 includes CORS',
      );
      equal(observations.logDocuments, [], 'patent_search does not log invalid request');
    }
  },
);

Deno.test(
  'bigquery_search: validates required query and strict maxResults bounds with HTTP 400',
  async () => {
    const email = 'bounds+bigquery_search@example.com';
    remoteEmails.add(email);

    for (const invalidBody of [
      { query: '' },
      { query: 'valid', maxResults: 0 },
      { query: 'valid', maxResults: 101 },
      { query: 'valid', maxResults: [3] },
      { query: 'valid', maxResults: '   ' },
      { query: 'valid', maxResults: { toString: 1 } },
    ]) {
      resetObservations();
      const response = await makeRequest('bigquery_search', JSON.stringify(invalidBody), email);
      equal(
        response.status,
        400,
        `bigquery_search rejects ${JSON.stringify(invalidBody)} with 400`,
      );
      equal(
        response.headers.get('Access-Control-Allow-Origin'),
        '*',
        'bigquery_search 400 includes CORS',
      );
    }
  },
);

Deno.test(
  'bigquery_search: forwards parameterized query and maxResults, returns rows, and propagates backend errors',
  async () => {
    const email = 'bq-results+bigquery_search@example.com';
    remoteEmails.add(email);

    resetObservations();
    const expectedRows = [
      { GLOBALEVENTID: 'evt-1', Actor1Name: 'EUROPEAN UNION', SOURCEURL: 'https://example.test/1' },
    ];
    providerOverrides.bigqueryRows = expectedRows;

    const okRes = await makeRequest(
      'bigquery_search',
      JSON.stringify({ query: '  battery recycling  ', maxResults: 7 }),
      email,
    );
    equal(okRes.status, 200, 'bigquery_search returns HTTP 200');
    equal(
      okRes.headers.get('Access-Control-Allow-Origin'),
      '*',
      'bigquery_search 200 includes CORS',
    );
    equal(await okRes.json(), expectedRows, 'bigquery_search returns BigQuery rows');
    equal(observations.bigqueryCreateJobCalls.length, 1, 'Creates one BigQuery job');
    const jobOptions = observations.bigqueryCreateJobCalls[0];
    assert(
      typeof jobOptions.query === 'string' &&
        jobOptions.query.includes('TIMESTAMP_TRUNC(_PARTITIONTIME, DAY)') &&
        jobOptions.query.includes('@searchQuery') &&
        jobOptions.query.includes('LIMIT @maxResults') &&
        !jobOptions.query.includes('LIMIT 1000') &&
        !jobOptions.query.includes('battery recycling'),
      `BigQuery SQL must be parameterized and partition-bounded: ${String(jobOptions.query)}`,
    );
    equal(
      jobOptions.params,
      { searchQuery: 'battery recycling', maxResults: 7 },
      'BigQuery job receives trimmed query and maxResults params',
    );
    equal(
      observations.bigqueryResultCalls,
      [undefined],
      'getQueryResults is called without options so SDK auto-pagination waits for pending jobs',
    );

    resetObservations();
    providerOverrides.bigqueryError = new Error('BigQuery quota exceeded');
    let caught: unknown;
    try {
      await makeRequest(
        'bigquery_search',
        JSON.stringify({ query: 'battery recycling', maxResults: 5 }),
        email,
      );
    } catch (error) {
      caught = error;
    }
    assert(
      caught instanceof Error,
      'BigQuery backend failure must propagate instead of returning []',
    );
    equal(caught.message, 'BigQuery quota exceeded', 'BigQuery error message is preserved');

    resetObservations();
    providerOverrides.bigqueryResultError = new Error('BigQuery result stream failed');
    let resultError: unknown;
    try {
      await makeRequest(
        'bigquery_search',
        JSON.stringify({ query: 'battery recycling', maxResults: 5 }),
        email,
      );
    } catch (error) {
      resultError = error;
    }
    assert(resultError instanceof Error, 'BigQuery getQueryResults failure must propagate');
    equal(
      resultError.message,
      'BigQuery result stream failed',
      'BigQuery result error message is preserved',
    );
  },
);

for (const name of ['info_extract', 'kg_generate'] as const) {
  Deno.test(`${name}: rejects missing context with HTTP 400`, async () => {
    resetObservations();
    const res = await makeRequest(
      name,
      JSON.stringify({ question: 'q' }),
      `gen+${name}@example.com`,
    );
    equal(res.status, 400, `${name} requires non-empty context`);
    equal(res.headers.get('Access-Control-Allow-Origin'), '*', `${name} 400 includes CORS`);
  });
}

Deno.test('question_generation: rejects empty query with HTTP 400', async () => {
  resetObservations();
  const res = await makeRequest(
    'question_generation',
    JSON.stringify({ query: '' }),
    'gen+q@example.com',
  );
  equal(res.status, 400, 'question_generation requires non-empty query');
  equal(
    res.headers.get('Access-Control-Allow-Origin'),
    '*',
    'question_generation 400 includes CORS',
  );
});

for (const name of ['esg_search', 'standard_search'] as const) {
  Deno.test(
    `${name}: concurrent metadata requests bind each user Bearer token to its own RPC call`,
    async () => {
      resetObservations();
      const userA = `concurrent-a+${name}@example.com`;
      const userB = `concurrent-b+${name}@example.com`;
      remoteEmails.add(userA);
      remoteEmails.add(userB);
      providerOverrides.loginDelayMsByEmail.set(userA, 20);
      providerOverrides.loginDelayMsByEmail.set(userB, 1);

      const [resA, resB] = await Promise.all([
        makeRequest(name, JSON.stringify({ query: 'carbon', meta_contains: 'acme' }), userA),
        makeRequest(name, JSON.stringify({ query: 'carbon', meta_contains: 'beta' }), userB),
      ]);

      equal(resA.status, 200, `${name} userA succeeds`);
      equal(resB.status, 200, `${name} userB succeeds`);
      const byMeta = new Map(
        observations.rpcCalls.map((call) => [
          (call.args as { meta_contains?: string })?.meta_contains,
          call.authHeader,
        ]),
      );
      equal(
        byMeta.get('acme'),
        `Bearer token-for-${userA}`,
        `${name} binds userA Bearer token specifically to acme RPC call`,
      );
      equal(
        byMeta.get('beta'),
        `Bearer token-for-${userB}`,
        `${name} binds userB Bearer token specifically to beta RPC call`,
      );
      assert(
        observations.supabaseClientCreations.every((entry) => {
          const auth = entry.options?.auth as
            | { autoRefreshToken?: boolean; persistSession?: boolean }
            | undefined;
          return auth?.autoRefreshToken === false && auth?.persistSession === false;
        }),
        `${name} only creates stateless Supabase clients`,
      );
    },
  );

  Deno.test(
    `${name}: cache-hit metadata auth failure returns 401 + CORS before logging`,
    async () => {
      const email = `cached-denied-meta+${name}@example.com`;
      remoteEmails.add(email);
      deniedEmails.add(email);
      try {
        resetObservations();
        const res = await makeRequest(
          name,
          JSON.stringify({ query: 'carbon', meta_contains: 'acme' }),
          email,
          'wrong-password',
        );
        equal(res.status, 401, `${name} rejects failed metadata auth with 401`);
        equal(res.headers.get('Access-Control-Allow-Origin'), '*', `${name} 401 includes CORS`);
        equal(observations.logDocuments, [], `${name} does not log failed metadata auth`);
      } finally {
        deniedEmails.delete(email);
      }
    },
  );
}

Deno.test(
  'sci_search: concurrent getMeta requests bind each user Bearer token to its own DOI lookup',
  async () => {
    resetObservations();
    const userA = 'concurrent-a+sci@example.com';
    const userB = 'concurrent-b+sci@example.com';
    remoteEmails.add(userA);
    remoteEmails.add(userB);
    providerOverrides.loginDelayMsByEmail.set(userA, 20);
    providerOverrides.loginDelayMsByEmail.set(userB, 1);
    providerOverrides.pineconeQueryHandler = (options) => {
      const filter = options.filter as { $and?: Array<{ doi?: { $in?: string[] } }> } | undefined;
      const doi = filter?.$and?.[0]?.doi?.$in?.[0] ?? '10.1000/default';
      return Promise.resolve({
        matches: [
          {
            id: `${doi}_0`,
            metadata: {
              doi,
              text: `Sample text for ${doi}`,
              journal: 'Test Journal',
              date: 1704067200,
            },
          },
        ],
      });
    };
    providerOverrides.journalsRows = [
      { doi: '10.1000/doi-a', title: 'Title A', authors: ['Alice'] },
      { doi: '10.1000/doi-b', title: 'Title B', authors: ['Bob'] },
    ];

    const [resA, resB] = await Promise.all([
      makeRequest(
        'sci_search',
        JSON.stringify({ query: 'carbon', filter: { doi: ['10.1000/doi-a'] }, getMeta: true }),
        userA,
      ),
      makeRequest(
        'sci_search',
        JSON.stringify({ query: 'carbon', filter: { doi: ['10.1000/doi-b'] }, getMeta: true }),
        userB,
      ),
    ]);

    equal(resA.status, 200, 'sci_search userA succeeds');
    equal(resB.status, 200, 'sci_search userB succeeds');
    const byDoi = new Map(
      observations.tableInCalls
        .filter((call) => call.table === 'journals')
        .map((call) => [call.values[0], call.authHeader]),
    );
    equal(
      byDoi.get('10.1000/doi-a'),
      `Bearer token-for-${userA}`,
      'sci_search binds userA Bearer token specifically to doi-a lookup',
    );
    equal(
      byDoi.get('10.1000/doi-b'),
      `Bearer token-for-${userB}`,
      'sci_search binds userB Bearer token specifically to doi-b lookup',
    );
    assert(
      observations.supabaseClientCreations.every((entry) => {
        const auth = entry.options?.auth as
          | { autoRefreshToken?: boolean; persistSession?: boolean }
          | undefined;
        return auth?.autoRefreshToken === false && auth?.persistSession === false;
      }),
      'sci_search only creates stateless Supabase clients',
    );
  },
);

Deno.test(
  'sci_search: cache-hit getMeta auth failure returns 401 + CORS before logging',
  async () => {
    const email = 'cached-denied-meta+sci_search@example.com';
    remoteEmails.add(email);
    deniedEmails.add(email);
    try {
      resetObservations();
      const res = await makeRequest(
        'sci_search',
        JSON.stringify({ query: 'carbon', getMeta: true }),
        email,
        'wrong-password',
      );
      equal(res.status, 401, 'sci_search rejects failed getMeta auth with 401');
      equal(res.headers.get('Access-Control-Allow-Origin'), '*', 'sci_search 401 includes CORS');
      equal(observations.logDocuments, [], 'sci_search does not log failed getMeta auth');
    } finally {
      deniedEmails.delete(email);
    }
  },
);

for (const name of allFunctions) {
  Deno.test(
    `${name}: rejects GET and PUT with HTTP 405 + CORS without provider calls`,
    async () => {
      for (const method of ['GET', 'PUT'] as const) {
        resetObservations();
        const res = await handlers.get(name)!(
          new Request(`https://offline.invalid/${name}`, {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: method === 'PUT' ? JSON.stringify(validPayload(name)) : undefined,
          }),
        );
        equal(res.status, 405, `${name} rejects ${method} with HTTP 405`);
        equal(
          res.headers.get('Access-Control-Allow-Origin'),
          '*',
          `${name} 405 includes Access-Control-Allow-Origin`,
        );
        equal(observations.redisExists, [], `${name} ${method} does not touch Redis`);
        equal(observations.signInCalls, [], `${name} ${method} does not touch Supabase Auth`);
        equal(observations.logDocuments, [], `${name} ${method} does not log`);
      }
    },
  );
}

for (const name of allSearchFunctions) {
  Deno.test(
    `${name}: missing credentials return HTTP 401 + CORS without touching Redis even when Redis is down`,
    async () => {
      resetObservations();
      providerOverrides.redisError = new Error('Connection refused (127.0.0.1:1)');
      const res = await handlers.get(name)!(
        new Request(`https://offline.invalid/${name}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validPayload(name)),
        }),
      );
      equal(res.status, 401, `${name} rejects missing credentials with 401 when Redis is down`);
      equal(res.headers.get('Access-Control-Allow-Origin'), '*', `${name} 401 includes CORS`);
      equal(observations.redisExists, [], `${name} does not query Redis for empty email`);
      equal(observations.signInCalls, [], `${name} does not call Supabase Auth for empty email`);
      equal(observations.logDocuments, [], `${name} does not log missing-credential request`);
    },
  );

  Deno.test(
    `${name}: malformed non-string or whitespace x-api-key returns HTTP 401 + CORS without throwing`,
    async () => {
      for (const rawKey of [
        JSON.stringify({ email: 123, password: 'pass' }),
        JSON.stringify({ email: '   ', password: 'pass' }),
        JSON.stringify({ email: 'user@example.com', password: 456 }),
      ]) {
        resetObservations();
        const res = await handlers.get(name)!(
          new Request(`https://offline.invalid/${name}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-api-key': btoa(rawKey),
            },
            body: JSON.stringify(validPayload(name)),
          }),
        );
        equal(res.status, 401, `${name} rejects malformed x-api-key ${rawKey} with 401`);
        equal(res.headers.get('Access-Control-Allow-Origin'), '*', `${name} 401 includes CORS`);
        equal(observations.redisExists, [], `${name} does not touch Redis for malformed key`);
        equal(observations.signInCalls, [], `${name} does not touch Supabase Auth`);
        equal(observations.logDocuments, [], `${name} does not log malformed key`);
      }
    },
  );

  Deno.test(
    `${name}: Redis outage falls back to live Supabase Auth without unhandled 500 or raw error logs`,
    async () => {
      const okEmail = `redis-down-ok+${name}@example.com`;
      const badEmail = `redis-down-bad+${name}@example.com`;
      deniedEmails.add(badEmail);
      const logged: string[] = [];
      const origError = console.error;
      console.error = (...args: unknown[]) => {
        logged.push(args.map((arg) => String(arg)).join(' '));
      };
      try {
        resetObservations();
        providerOverrides.redisError = new Error('Redis ECONNREFUSED https://secret.redis.invalid');
        const badRes = await makeRequest(
          name,
          JSON.stringify(validPayload(name)),
          badEmail,
          'wrong-password',
        );
        equal(badRes.status, 401, `${name} rejects bad credentials with 401 during Redis outage`);
        equal(badRes.headers.get('Access-Control-Allow-Origin'), '*', `${name} 401 includes CORS`);

        resetObservations();
        providerOverrides.redisError = new Error('Redis ECONNREFUSED https://secret.redis.invalid');
        const okRes = await makeRequest(
          name,
          JSON.stringify(validPayload(name)),
          okEmail,
          'valid-password',
        );
        equal(
          okRes.status,
          200,
          `${name} falls back to live auth and returns 200 during Redis outage`,
        );
        equal(okRes.headers.get('Access-Control-Allow-Origin'), '*', `${name} 200 includes CORS`);
        equal(
          observations.signInCalls.length,
          1,
          `${name} performs live Supabase sign-in when Redis read fails`,
        );
        assert(
          logged.every((line) => !line.includes('secret.redis.invalid')),
          `${name} error logs must not include raw Redis error URLs: ${JSON.stringify(logged)}`,
        );
      } finally {
        console.error = origError;
        deniedEmails.delete(badEmail);
      }
    },
  );
}

Deno.test(
  'edu_search: rejects missing or whitespace credentials before JSON parsing and action dispatch',
  async () => {
    const cases: Array<{ label: string; headers: Record<string, string>; body: string }> = [
      { label: 'missing creds + malformed JSON', headers: {}, body: '{broken' },
      {
        label: 'missing creds + unknown action',
        headers: {},
        body: JSON.stringify({ action: 'x' }),
      },
      {
        label: 'whitespace header email + list_filter_options',
        headers: { email: '   ', password: 'valid-password' },
        body: JSON.stringify({ action: 'list_filter_options' }),
      },
    ];
    for (const c of cases) {
      resetObservations();
      const res = await handlers.get('edu_search')!(
        new Request('https://offline.invalid/edu_search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...c.headers },
          body: c.body,
        }),
      );
      equal(res.status, 401, `edu_search rejects ${c.label} with 401`);
      equal(res.headers.get('Access-Control-Allow-Origin'), '*', '401 includes CORS');
      equal(observations.redisExists, [], 'Does not touch Redis');
      equal(observations.signInCalls, [], 'Does not touch Supabase Auth');
    }
  },
);
