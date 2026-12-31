/**
 * Offline contract tests for course_search:
 * - OPTIONS (200) and non-POST method rejection (405 + CORS)
 * - Auth before JSON parsing, missing/invalid credentials (401), sanitized Bearer RPC error (503)
 * - Strict JSON parsing (400) and bounded topK/extK/filter/datefilter validation (400 + CORS)
 * - Per-field OpenSearch terms/range filter clauses (including collectionScope tag injection)
 * - Guarded OpenSearch mget adjacent-chunk merge and per-document error propagation (500)
 *
 * deno test --no-config --import-map scripts/fixtures/batch2/import_map.json \
 *   --allow-env --allow-read=supabase/functions,scripts/fixtures \
 *   --deny-net scripts/course_search_test.ts
 */
import {
  deniedEmails,
  observations,
  providerOverrides,
  redisStore,
  resetObservations,
} from './fixtures/batch2/providers.ts';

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
const envKeys = [
  'OPENSEARCH_COURSE_INDEX_NAME',
  'PINECONE_INDEX_NAME',
  'PINECONE_NAMESPACE_COURSE',
  'SUPABASE_SECRET_KEYS',
  'UPSTASH_REDIS_URL',
  'UPSTASH_REDIS_TOKEN',
] as const;
const savedEnv = new Map<string, string | undefined>(envKeys.map((k) => [k, Deno.env.get(k)]));
let handler: Handler | undefined;

try {
  Deno.env.set('OPENSEARCH_COURSE_INDEX_NAME', 'course-test-index');
  Deno.env.set('PINECONE_INDEX_NAME', 'course-test-pc');
  Deno.env.set('PINECONE_NAMESPACE_COURSE', 'course-test-ns');
  Deno.env.set('SUPABASE_SECRET_KEYS', JSON.stringify({ default: 'test-service-role-key' }));
  Deno.env.set('UPSTASH_REDIS_URL', 'https://redis.offline.invalid');
  Deno.env.set('UPSTASH_REDIS_TOKEN', 'offline-token');
  Deno.serve = ((h: Handler) => {
    handler = h;
    return {};
  }) as unknown as typeof Deno.serve;
  await import('../supabase/functions/course_search/index.ts');
  assert(handler, 'course_search did not register its Deno.serve handler');
} finally {
  Deno.serve = originalServe;
  for (const [k, v] of savedEnv.entries()) {
    if (v === undefined) Deno.env.delete(k);
    else Deno.env.set(k, v);
  }
}

function makeCourseRequest(
  rawBody: string | undefined,
  options: {
    method?: string;
    headers?: Record<string, string>;
  } = {},
) {
  const method = options.method ?? 'POST';
  return handler!(
    new Request('https://offline.invalid/course_search', {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...options.headers,
      },
      body: method === 'GET' || method === 'OPTIONS' ? undefined : rawBody,
    }),
  );
}

function apiKeyHeaders(email: string, password = 'valid-password') {
  return {
    'x-api-key': btoa(JSON.stringify({ email, password })),
  };
}

Deno.test('course_search: OPTIONS returns 200 and GET/PUT return 405 + CORS', async () => {
  resetObservations();
  const optRes = await makeCourseRequest(undefined, { method: 'OPTIONS' });
  equal(optRes.status, 200, 'OPTIONS returns 200');
  equal(optRes.headers.get('Access-Control-Allow-Origin'), '*', 'OPTIONS includes CORS');

  for (const method of ['GET', 'PUT'] as const) {
    resetObservations();
    const res = await makeCourseRequest(JSON.stringify({ query: 'hello' }), {
      method,
      headers: apiKeyHeaders('course@example.com'),
    });
    equal(res.status, 405, `course_search rejects ${method} with 405`);
    equal(res.headers.get('Access-Control-Allow-Origin'), '*', `${method} 405 includes CORS`);
    equal(observations.signInCalls, [], `${method} skips auth`);
  }
});

Deno.test(
  'course_search: authenticates before JSON parsing and rejects missing or malformed credentials',
  async () => {
    resetObservations();
    const res = await makeCourseRequest('{broken-json');
    equal(res.status, 401, 'Unauthenticated malformed JSON still fails auth with 401');
    equal(res.headers.get('Access-Control-Allow-Origin'), '*', '401 includes CORS');
    equal(observations.signInCalls, [], 'Missing credentials do not invoke Supabase Auth');

    for (const rawPayload of [
      JSON.stringify({ email: 123, password: 'pass' }),
      JSON.stringify({ email: '   ', password: 'pass' }),
    ]) {
      resetObservations();
      const badKeyRes = await makeCourseRequest(JSON.stringify({ query: 'hello' }), {
        headers: { 'x-api-key': btoa(rawPayload) },
      });
      equal(badKeyRes.status, 401, `Malformed x-api-key ${rawPayload} returns 401`);
      equal(badKeyRes.headers.get('Access-Control-Allow-Origin'), '*', '401 includes CORS');
      equal(observations.signInCalls, [], 'Malformed x-api-key does not invoke Supabase Auth');
    }
  },
);

Deno.test(
  'course_search: Bearer RPC errors and unexpected rejection rows return sanitized responses and logs',
  async () => {
    const logged: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map((arg) => String(arg)).join(' '));
    };

    try {
      resetObservations();
      const customErr = new Error('Redis unreachable at http://127.0.0.1:6379');
      customErr.name = 'http://127.0.0.1:6379/secret';
      providerOverrides.redisError = customErr;
      providerOverrides.rpcResult = {
        data: null,
        error: {
          code: 'http://127.0.0.1:54321/bad-code',
          message:
            'TypeError: error sending request for url (http://127.0.0.1:54321/rest/v1/rpc/verify_kb_api_key): client error (Connect)',
        },
      };

      const res = await makeCourseRequest(JSON.stringify({ query: 'water treatment' }), {
        headers: { Authorization: 'Bearer tg_test_token_1234567890' },
      });
      equal(res.status, 503, 'RPC error returns 503');
      equal(res.headers.get('Access-Control-Allow-Origin'), '*', '503 includes CORS');
      const body = await res.json();
      assert(
        typeof body.error === 'string' &&
          !body.error.includes('127.0.0.1') &&
          !body.error.includes('http://'),
        `Sanitized 503 must not leak internal URL: ${JSON.stringify(body)}`,
      );
      assert(
        logged.every((line) => !line.includes('127.0.0.1') && !line.includes('http://')),
        `Error logs must not leak internal URLs: ${JSON.stringify(logged)}`,
      );

      resetObservations();
      providerOverrides.rpcResult = {
        data: [{ ok: false, status: 503, message: 'internal http://127.0.0.1:54321 diagnostic' }],
        error: null,
      };
      const unexpectedRes = await makeCourseRequest(JSON.stringify({ query: 'water treatment' }), {
        headers: { Authorization: 'Bearer tg_unexpected_row_1234567890' },
      });
      equal(unexpectedRes.status, 503, 'Unexpected RPC rejection status returns 503');
      equal(
        await unexpectedRes.json(),
        { error: 'Authentication service unavailable.' },
        'Unexpected RPC rejection message is sanitized',
      );

      resetObservations();
      providerOverrides.rpcResult = {
        data: [{ ok: false, status: 401, code: 'revoked_token', message: 'should-use-allowlist' }],
        error: null,
      };
      const revokedRes = await makeCourseRequest(JSON.stringify({ query: 'water treatment' }), {
        headers: { Authorization: 'Bearer tg_revoked_row_1234567890' },
      });
      equal(revokedRes.status, 401, 'Revoked token returns 401');
      equal(
        await revokedRes.json(),
        { error: 'Bearer token has been revoked.' },
        'Known 401 rejection code maps to allowlisted public message',
      );
      resetObservations();
      providerOverrides.rpcResult = {
        data: [{ ok: false, status: 403, code: 'constructor', message: 'should-ignore-proto' }],
        error: null,
      };
      const protoRes = await makeCourseRequest(JSON.stringify({ query: 'water treatment' }), {
        headers: { Authorization: 'Bearer tg_proto_row_1234567890' },
      });
      equal(protoRes.status, 403, 'Prototype-key code returns 403');
      equal(
        await protoRes.json(),
        { error: 'Forbidden.' },
        'Object.prototype keys do not match rejection allowlist',
      );
    } finally {
      console.error = origError;
    }
  },
);

Deno.test(
  'course_search: fails closed on malformed RPC ok/collection_scope and corrupted cached scope',
  async () => {
    const origError = console.error;
    console.error = () => {};
    try {
      resetObservations();
      providerOverrides.rpcResult = {
        data: [
          {
            ok: 'false',
            status: 401,
            actor_user_id: 'actor-1',
            collection_scope: ['/courses/lca'],
          },
        ],
        error: null,
      };
      const stringOkRes = await makeCourseRequest(JSON.stringify({ query: 'water' }), {
        headers: { Authorization: 'Bearer tg_string_ok_1234567890' },
      });
      equal(stringOkRes.status, 401, 'Non-boolean ok="false" is rejected');

      resetObservations();
      providerOverrides.rpcResult = {
        data: [
          {
            ok: true,
            actor_user_id: 'actor-1',
            client_id: 'client-1',
            collection_scope: '/courses/lca',
            expires_at: null,
          },
        ],
        error: null,
      };
      const badScopeRes = await makeCourseRequest(JSON.stringify({ query: 'water' }), {
        headers: { Authorization: 'Bearer tg_bad_scope_1234567890' },
      });
      equal(badScopeRes.status, 503, 'Non-array collection_scope fails closed with 503');
      equal(observations.opensearchSearches, [], 'Malformed scope never runs search');
      equal(observations.redisWrites, [], 'Malformed scope is never cached');

      resetObservations();
      const token = 'Bearer tg_corrupt_cache_1234567890';
      providerOverrides.rpcResult = {
        data: [
          {
            ok: true,
            actor_user_id: 'actor-1',
            client_id: 'client-1',
            collection_scope: ['/courses/lca'],
            expires_at: null,
          },
        ],
        error: null,
      };
      const seedRes = await makeCourseRequest(JSON.stringify({ query: 'water' }), {
        headers: { Authorization: token },
      });
      equal(seedRes.status, 200, 'Initial scoped Bearer request caches auth context');
      const cacheKey = observations.redisWrites[0]?.key;
      assert(cacheKey, 'Expected cached auth key to be written');
      redisStore.set(cacheKey, JSON.stringify({ subject: 'client-1', expiresAt: null }));
      observations.rpcCalls.length = 0;
      const reverifyRes = await makeCourseRequest(JSON.stringify({ query: 'water' }), {
        headers: { Authorization: token },
      });
      equal(reverifyRes.status, 200, 'Corrupted cache falls back to live RPC');
      equal(observations.rpcCalls.length, 1, 'Corrupted cache entry missing scope forces RPC');
    } finally {
      console.error = origError;
    }
  },
);

Deno.test(
  'course_search: returns HTTP 400 + CORS on malformed JSON and invalid topK/extK/filter/datefilter',
  async () => {
    const headers = apiKeyHeaders('course-val@example.com');

    resetObservations();
    const badJson = await makeCourseRequest('{', { headers });
    equal(badJson.status, 400, 'Malformed JSON returns 400 instead of 500');
    equal(badJson.headers.get('Access-Control-Allow-Origin'), '*', 'Malformed JSON 400 has CORS');

    const invalidBodies: Array<Record<string, unknown>> = [
      { query: '   ' },
      { query: 'valid', topK: 0 },
      { query: 'valid', topK: 101 },
      { query: 'valid', topK: [3] },
      { query: 'valid', topK: '   ' },
      { query: 'valid', extK: -1 },
      { query: 'valid', extK: 21 },
      { query: 'valid', extK: [1] },
      { query: 'valid', filter: 'bad' },
      { query: 'valid', filter: { tags: [123] } },
      { query: 'valid', datefilter: '2024' },
      { query: 'valid', datefilter: { date: { gte: 200, lte: 100 } } },
      { query: 'valid', datefilter: { date: { extra: 1 } } },
    ];

    for (const invalidBody of invalidBodies) {
      resetObservations();
      const res = await makeCourseRequest(JSON.stringify(invalidBody), { headers });
      equal(res.status, 400, `course_search rejects ${JSON.stringify(invalidBody)} with HTTP 400`);
      equal(res.headers.get('Access-Control-Allow-Origin'), '*', '400 includes CORS');
      equal(observations.pineconeQueries, [], 'Invalid request skips Pinecone');
      equal(observations.opensearchSearches, [], 'Invalid request skips OpenSearch');
    }
  },
);

Deno.test(
  'course_search: emits independent mandatory collectionScope clause alongside caller tags',
  async () => {
    resetObservations();
    providerOverrides.rpcResult = {
      data: [
        {
          ok: true,
          actor_user_id: 'actor-1',
          client_id: 'client-1',
          collection_scope: ['/courses/lca'],
          expires_at: null,
        },
      ],
      error: null,
    };

    const res = await makeCourseRequest(
      JSON.stringify({
        query: 'life cycle',
        filter: { course: ['env-101'], language: 'en', tags: ['other'] },
        datefilter: { published_at: { gte: 100, lte: 200 }, updated_at: { gte: 50 } },
        topK: 4,
        extK: 0,
      }),
      { headers: { Authorization: 'Bearer tg_scope_token_1234567890' } },
    );

    equal(res.status, 200, 'Scoped multi-field search returns 200');
    const osQuery = observations.opensearchSearches[0]?.body?.query as {
      bool?: { filter?: unknown };
    };
    equal(
      osQuery?.bool?.filter,
      [
        { terms: { course: ['env-101'] } },
        { terms: { language: ['en'] } },
        { terms: { tags: ['other'] } },
        { terms: { tags: ['lca'] } },
        { range: { published_at: { gte: 100, lte: 200 } } },
        { range: { updated_at: { gte: 50 } } },
      ],
      'collectionScope stays a separate mandatory OpenSearch clause instead of unioning with caller tags',
    );
    equal(
      observations.pineconeQueries[0]?.filter,
      {
        $and: [
          { course: { $in: ['env-101'] } },
          { language: { $in: ['en'] } },
          { tags: { $in: ['other'] } },
          { tags: { $in: ['lca'] } },
          { published_at: { $gte: 100, $lte: 200 } },
          { updated_at: { $gte: 50 } },
        ],
      },
      'Pinecone $and enforces caller tags and collectionScope independently',
    );
  },
);

Deno.test(
  'course_search: excludes out-of-scope adjacent chunks during scoped extK expansion',
  async () => {
    resetObservations();
    providerOverrides.rpcResult = {
      data: [
        {
          ok: true,
          actor_user_id: 'actor-1',
          client_id: 'client-1',
          collection_scope: ['/courses/lca'],
          expires_at: null,
        },
      ],
      error: null,
    };
    providerOverrides.pineconeMatches = [
      {
        id: 'doc-1_1',
        score: 0.9,
        metadata: {
          text: 'Authorized center',
          raw_relative_path: 'unit1/lecture.pdf',
          page_number: 2,
          tags: 'lca',
        },
      },
      {
        id: 'doc-2_1',
        score: 0.95,
        metadata: {
          text: 'Out-of-scope initial hit',
          raw_relative_path: 'unit2/secret.pdf',
          page_number: 1,
          tags: 'other-course',
        },
      },
    ];
    providerOverrides.opensearchMget = () =>
      Promise.resolve({
        body: {
          docs: [
            {
              _id: 'doc-1_0',
              found: true,
              _source: {
                text: 'Unauthorized previous',
                raw_relative_path: 'unit1/lecture.pdf',
                page_number: 1,
                tags: 'other-course',
              },
            },
            {
              _id: 'doc-1_2',
              found: true,
              _source: {
                text: 'Authorized next',
                raw_relative_path: 'unit1/lecture.pdf',
                page_number: 3,
                tags: ['lca', 'week1'],
              },
            },
          ],
        },
      });

    const res = await makeCourseRequest(JSON.stringify({ query: 'lecture', extK: 1 }), {
      headers: { Authorization: 'Bearer tg_scoped_extk_1234567890' },
    });
    equal(res.status, 200, 'Scoped extK search returns 200');
    equal(
      observations.mgetCalls,
      [{ index: 'course-test-index', ids: ['doc-1_0', 'doc-1_2'] }],
      'mget targets expected index and neighbor chunk IDs',
    );
    const docs = await res.json();
    equal(docs.length, 1, 'Merged into one document');
    equal(
      docs[0].content,
      'Authorized center\nAuthorized next',
      'Out-of-scope adjacent chunk is excluded while authorized neighbor merges',
    );
  },
);

Deno.test(
  'course_search: merges adjacent chunks on mget success and returns 500 on per-document mget error',
  async () => {
    const headers = apiKeyHeaders('course-mget@example.com');

    resetObservations();
    providerOverrides.pineconeMatches = [
      {
        id: 'doc-1_1',
        score: 0.9,
        metadata: {
          text: 'Center chunk',
          raw_relative_path: 'unit1/lecture.pdf',
          page_number: 3,
          tags: 'course-tag',
        },
      },
    ];
    providerOverrides.opensearchMget = () =>
      Promise.resolve({
        body: {
          docs: [
            { _id: 'doc-1_0', found: false },
            {
              _id: 'doc-1_2',
              found: true,
              _source: {
                text: 'Next chunk',
                raw_relative_path: 'unit1/lecture.pdf',
                page_number: 4,
                tags: 'course-tag',
              },
            },
          ],
        },
      });

    const okRes = await makeCourseRequest(JSON.stringify({ query: 'lecture', extK: 1 }), {
      headers,
    });
    equal(okRes.status, 200, 'Happy-path adjacent mget returns 200');
    const docs = await okRes.json();
    equal(docs.length, 1, 'Merged into one document');
    equal(docs[0].content, 'Center chunk\nNext chunk', 'Adjacent chunks merged in order');
    equal(docs[0].document_id, 'doc-1', 'document_id preserved');

    resetObservations();
    providerOverrides.pineconeMatches = [
      {
        id: 'doc-1_1',
        score: 0.9,
        metadata: {
          text: 'Center chunk',
          raw_relative_path: 'unit1/lecture.pdf',
          page_number: 3,
          tags: 'course-tag',
        },
      },
    ];
    providerOverrides.opensearchMget = () =>
      Promise.resolve({
        body: {
          docs: [
            { _id: 'doc-1_0', found: false },
            {
              _id: 'doc-1_2',
              error: { type: 'unavailable_shards_exception', reason: 'shard unavailable' },
            },
          ],
        },
      });

    const errRes = await makeCourseRequest(JSON.stringify({ query: 'lecture', extK: 1 }), {
      headers,
    });
    equal(
      errRes.status,
      500,
      'Per-document mget error returns 500 instead of silently dropping adjacent chunk',
    );
    equal(errRes.headers.get('Access-Control-Allow-Origin'), '*', '500 includes CORS');
    const errBody = await errRes.json();
    equal(errBody, { error: 'course_search failed.' }, '500 response body is sanitized');
  },
);

Deno.test('course_search: rejects denied legacy credentials with 401', async () => {
  const email = 'course-denied@example.com';
  deniedEmails.add(email);
  try {
    resetObservations();
    const res = await makeCourseRequest(JSON.stringify({ query: 'lecture' }), {
      headers: apiKeyHeaders(email, 'wrong'),
    });
    equal(res.status, 401, 'Denied credentials return 401');
  } finally {
    deniedEmails.delete(email);
  }
});
