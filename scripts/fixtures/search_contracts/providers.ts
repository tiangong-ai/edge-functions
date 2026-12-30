// Provider boundaries for offline search contract tests.
export const observations = {
  embeddingCalls: 0,
  pineconeQueries: [] as Array<Record<string, unknown>>,
  opensearchSearches: [] as Array<{ index?: string; body?: Record<string, unknown> }>,
  mgetCalls: [] as Array<{ index?: string; ids?: unknown }>,
  rpcCalls: [] as Array<{ name: string; args?: unknown }>,
};

export const providerOverrides = {
  // deno-lint-ignore no-explicit-any
  pineconeMatches: [] as Array<{ id: string; metadata?: Record<string, any> }>,
  // deno-lint-ignore no-explicit-any
  opensearchHits: [] as Array<Record<string, any>>,
  opensearchSearchError: null as Error | null,
  opensearchMget: null as
    | ((request: { index?: string; body?: { ids?: unknown } }) => Promise<{
        body: { docs: unknown[] };
      }>)
    | null,
  // deno-lint-ignore no-explicit-any
  rpcResult: { data: [] as any[], error: null as { message: string } | null },
};

export const remoteEmails = new Set<string>();

export function resetObservations() {
  observations.embeddingCalls = 0;
  observations.pineconeQueries.length = 0;
  observations.opensearchSearches.length = 0;
  observations.mgetCalls.length = 0;
  observations.rpcCalls.length = 0;
  providerOverrides.pineconeMatches = [];
  providerOverrides.opensearchHits = [];
  providerOverrides.opensearchSearchError = null;
  providerOverrides.opensearchMget = null;
  providerOverrides.rpcResult = { data: [], error: null };
}

export class Redis {
  constructor(_options: unknown) {}

  exists(email: string) {
    return Promise.resolve(remoteEmails.has(email) ? 1 : 0);
  }

  set(email: string, _value: unknown, _options: unknown) {
    if (remoteEmails.has(email)) return Promise.resolve(null);
    remoteEmails.add(email);
    return Promise.resolve('OK');
  }
}

export const defaultProvider = () => () => Promise.resolve({});
export const AwsSigv4Signer = (_options: unknown) => ({});

export class Client {
  constructor(_options: unknown) {}

  index(_request: unknown) {
    return Promise.resolve({});
  }

  search(request: { index?: string; body?: Record<string, unknown> }) {
    observations.opensearchSearches.push(request);
    if (providerOverrides.opensearchSearchError) {
      return Promise.reject(providerOverrides.opensearchSearchError);
    }
    return Promise.resolve({ body: { hits: { hits: [...providerOverrides.opensearchHits] } } });
  }

  mget(request: { index?: string; body?: { ids?: unknown } }) {
    observations.mgetCalls.push({ index: request?.index, ids: request?.body?.ids });
    if (providerOverrides.opensearchMget) {
      return providerOverrides.opensearchMget(request);
    }
    return Promise.resolve({ body: { docs: [] } });
  }
}

export class Pinecone {
  constructor(_options: unknown) {}

  index(_name: string) {
    return {
      namespace: (_namespace: string) => ({
        query: (options: Record<string, unknown>) => {
          observations.pineconeQueries.push(options);
          return Promise.resolve({ matches: [...providerOverrides.pineconeMatches] });
        },
      }),
    };
  }
}

export class SupabaseClient {
  auth = {
    signInWithPassword: (_credentials: { email: string; password: string }) =>
      Promise.resolve({
        data: {
          user: { role: 'authenticated' },
          session: { access_token: 'offline-session' },
        },
        error: null,
      }),
  };

  rpc(name: string, args?: unknown) {
    observations.rpcCalls.push({ name, args });
    return Promise.resolve({ ...providerOverrides.rpcResult });
  }

  from(_name: string) {
    return {
      select: (_fields: string) => {
        const result = { data: [], error: null };
        return {
          ...result,
          in: (_field: string, _values: string[]) => Promise.resolve(result),
        };
      },
    };
  }
}

export const createClient = (_url: string, _key: string, _options?: unknown) =>
  new SupabaseClient();
