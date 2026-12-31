// Provider boundaries for Batch 2 offline hardening contract tests.
export const observations = {
  opensearchClientCreations: [] as Array<{ node?: unknown }>,
  opensearchSearches: [] as Array<{ index?: string; body?: Record<string, unknown> }>,
  mgetCalls: [] as Array<{ index?: string; ids?: unknown }>,
  pineconeQueries: [] as Array<Record<string, unknown>>,
  supabaseClientCreations: [] as Array<{ options?: Record<string, unknown> }>,
  logDocuments: [] as Array<Record<string, unknown>>,
  rpcCalls: [] as Array<{ name: string; args?: unknown; authHeader?: string }>,
  tableInCalls: [] as Array<{ table: string; values: string[]; authHeader?: string }>,
  bigqueryCreateJobCalls: [] as Array<Record<string, unknown>>,
  bigqueryResultCalls: [] as Array<unknown>,
  redisExists: [] as string[],
  redisWrites: [] as Array<{ key: string; value: unknown; options?: unknown }>,
  redisGets: [] as string[],
  signInCalls: [] as Array<{ email: string; password: string }>,
};

export const providerOverrides = {
  // deno-lint-ignore no-explicit-any
  pineconeMatches: [] as Array<{ id: string; score?: number; metadata?: Record<string, any> }>,
  pineconeQueryHandler: null as
    | ((options: Record<string, unknown>) => Promise<{
        // deno-lint-ignore no-explicit-any
        matches: Array<{ id: string; score?: number; metadata?: Record<string, any> }>;
      }>)
    | null,
  // deno-lint-ignore no-explicit-any
  opensearchHits: [] as Array<{ _id: string; _score?: number; _source?: Record<string, any> }>,
  opensearchMget: null as
    | ((request: { index?: string; body?: { ids?: unknown } }) => Promise<{
        body: { docs?: unknown };
      }>)
    | null,
  // deno-lint-ignore no-explicit-any
  journalsRows: [] as Array<Record<string, any>>,
  loginDelayMsByEmail: new Map<string, number>(),
  // deno-lint-ignore no-explicit-any
  bigqueryRows: [] as Array<Record<string, any>>,
  bigqueryError: null as Error | null,
  bigqueryResultError: null as Error | null,
  redisError: null as Error | null,
  rpcResult: null as { data: unknown; error: unknown } | null,
};

export const remoteEmails = new Set<string>();
export const deniedEmails = new Set<string>();
export const redisStore = new Map<string, string>();

export function resetObservations() {
  observations.opensearchClientCreations.length = 0;
  observations.opensearchSearches.length = 0;
  observations.mgetCalls.length = 0;
  observations.pineconeQueries.length = 0;
  observations.supabaseClientCreations.length = 0;
  observations.logDocuments.length = 0;
  observations.rpcCalls.length = 0;
  observations.tableInCalls.length = 0;
  observations.bigqueryCreateJobCalls.length = 0;
  observations.bigqueryResultCalls.length = 0;
  observations.redisExists.length = 0;
  observations.redisWrites.length = 0;
  observations.redisGets.length = 0;
  observations.signInCalls.length = 0;
  providerOverrides.pineconeMatches = [];
  providerOverrides.pineconeQueryHandler = null;
  providerOverrides.opensearchHits = [];
  providerOverrides.opensearchMget = null;
  providerOverrides.journalsRows = [];
  providerOverrides.loginDelayMsByEmail.clear();
  providerOverrides.bigqueryRows = [];
  providerOverrides.bigqueryError = null;
  providerOverrides.bigqueryResultError = null;
  providerOverrides.redisError = null;
  providerOverrides.rpcResult = null;
  redisStore.clear();
}

export class Redis {
  constructor(_options: unknown) {}

  exists(email: string) {
    observations.redisExists.push(email);
    if (providerOverrides.redisError) {
      return Promise.reject(providerOverrides.redisError);
    }
    return Promise.resolve(remoteEmails.has(email) ? 1 : 0);
  }

  set(email: string, value: unknown, options: unknown) {
    observations.redisWrites.push({ key: email, value, options });
    if (providerOverrides.redisError) {
      return Promise.reject(providerOverrides.redisError);
    }
    if (remoteEmails.has(email)) return Promise.resolve(null);
    remoteEmails.add(email);
    return Promise.resolve('OK');
  }

  get(key: string) {
    observations.redisGets.push(key);
    if (providerOverrides.redisError) {
      return Promise.reject(providerOverrides.redisError);
    }
    return Promise.resolve(redisStore.get(key) ?? null);
  }

  setex(key: string, seconds: number, value: string) {
    observations.redisWrites.push({ key, value, options: { ex: seconds } });
    if (providerOverrides.redisError) {
      return Promise.reject(providerOverrides.redisError);
    }
    redisStore.set(key, value);
    return Promise.resolve('OK');
  }
}

export const defaultProvider = () => () => Promise.resolve({});
export const AwsSigv4Signer = (_options: unknown) => ({});

export class Client {
  constructor(options: { node?: unknown }) {
    observations.opensearchClientCreations.push({ node: options?.node });
  }

  index(request: { body: Record<string, unknown> }) {
    observations.logDocuments.push(request.body);
    return Promise.resolve({});
  }

  search(request: { index?: string; body?: Record<string, unknown> }) {
    observations.opensearchSearches.push(request);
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
          return providerOverrides.pineconeQueryHandler
            ? providerOverrides.pineconeQueryHandler(options)
            : Promise.resolve({ matches: [...providerOverrides.pineconeMatches] });
        },
      }),
    };
  }
}

export class SupabaseClient {
  private boundAuthHeader?: string;

  constructor(options?: Record<string, unknown>) {
    const globalOpt = options?.global as { headers?: Record<string, string> } | undefined;
    this.boundAuthHeader = globalOpt?.headers?.Authorization;
  }

  auth = {
    signInWithPassword: async (credentials: { email: string; password: string }) => {
      observations.signInCalls.push(credentials);
      const delay = providerOverrides.loginDelayMsByEmail.get(credentials.email) ?? 0;
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      if (deniedEmails.has(credentials.email)) {
        return {
          data: { user: null, session: null },
          error: { message: 'Invalid credentials' },
        };
      }
      const token = `token-for-${credentials.email}`;
      return {
        data: {
          user: { id: `user-for-${credentials.email}`, role: 'authenticated' },
          session: { access_token: token },
        },
        error: null,
      };
    },
  };

  rpc(name: string, args?: unknown) {
    observations.rpcCalls.push({ name, args, authHeader: this.boundAuthHeader });
    if (providerOverrides.rpcResult) {
      return Promise.resolve(providerOverrides.rpcResult);
    }
    return Promise.resolve({ data: [], error: null });
  }

  from(name: string) {
    return {
      select: (_fields: string) => {
        const result = { data: [], error: null };
        return {
          ...result,
          in: (_field: string, values: string[]) => {
            observations.tableInCalls.push({
              table: name,
              values: [...values],
              authHeader: this.boundAuthHeader,
            });
            if (name === 'journals') {
              return Promise.resolve({
                data: providerOverrides.journalsRows.filter(
                  (row) => typeof row.doi === 'string' && values.includes(row.doi),
                ),
                error: null,
              });
            }
            return Promise.resolve(result);
          },
        };
      },
    };
  }
}

export const createClient = (_url: string, _key: string, options?: Record<string, unknown>) => {
  observations.supabaseClientCreations.push({ options });
  return new SupabaseClient(options);
};

export class BigQuery {
  constructor(_options: unknown) {}

  createQueryJob(options: Record<string, unknown>) {
    observations.bigqueryCreateJobCalls.push(options);
    if (providerOverrides.bigqueryError) {
      return Promise.reject(providerOverrides.bigqueryError);
    }
    return Promise.resolve([
      {
        id: 'offline-job',
        getQueryResults: (resultOptions?: unknown) => {
          observations.bigqueryResultCalls.push(resultOptions);
          if (providerOverrides.bigqueryResultError) {
            return Promise.reject(providerOverrides.bigqueryResultError);
          }
          return Promise.resolve([[...providerOverrides.bigqueryRows]]);
        },
      },
    ]);
  }
}
