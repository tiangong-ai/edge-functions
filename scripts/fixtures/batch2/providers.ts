// Provider boundaries for Batch 2 offline hardening contract tests.
export const observations = {
  opensearchClientCreations: [] as Array<{ node?: unknown }>,
  supabaseClientCreations: [] as Array<{ options?: Record<string, unknown> }>,
  logDocuments: [] as Array<Record<string, unknown>>,
  rpcCalls: [] as Array<{ name: string; args?: unknown; authHeader?: string }>,
  tableInCalls: [] as Array<{ table: string; values: string[]; authHeader?: string }>,
  bigqueryCreateJobCalls: [] as Array<Record<string, unknown>>,
  bigqueryResultCalls: [] as Array<unknown>,
};

export const providerOverrides = {
  // deno-lint-ignore no-explicit-any
  pineconeMatches: [] as Array<{ id: string; metadata?: Record<string, any> }>,
  pineconeQueryHandler: null as
    | ((options: Record<string, unknown>) => Promise<{
        // deno-lint-ignore no-explicit-any
        matches: Array<{ id: string; metadata?: Record<string, any> }>;
      }>)
    | null,
  // deno-lint-ignore no-explicit-any
  journalsRows: [] as Array<Record<string, any>>,
  loginDelayMsByEmail: new Map<string, number>(),
  // deno-lint-ignore no-explicit-any
  bigqueryRows: [] as Array<Record<string, any>>,
  bigqueryError: null as Error | null,
  bigqueryResultError: null as Error | null,
};

export const remoteEmails = new Set<string>();
export const deniedEmails = new Set<string>();

export function resetObservations() {
  observations.opensearchClientCreations.length = 0;
  observations.supabaseClientCreations.length = 0;
  observations.logDocuments.length = 0;
  observations.rpcCalls.length = 0;
  observations.tableInCalls.length = 0;
  observations.bigqueryCreateJobCalls.length = 0;
  observations.bigqueryResultCalls.length = 0;
  providerOverrides.pineconeMatches = [];
  providerOverrides.pineconeQueryHandler = null;
  providerOverrides.journalsRows = [];
  providerOverrides.loginDelayMsByEmail.clear();
  providerOverrides.bigqueryRows = [];
  providerOverrides.bigqueryError = null;
  providerOverrides.bigqueryResultError = null;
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
  constructor(options: { node?: unknown }) {
    observations.opensearchClientCreations.push({ node: options?.node });
  }

  index(request: { body: Record<string, unknown> }) {
    observations.logDocuments.push(request.body);
    return Promise.resolve({});
  }

  search(_request: unknown) {
    return Promise.resolve({ body: { hits: { hits: [] } } });
  }

  mget(_request: unknown) {
    return Promise.resolve({ body: { docs: [] } });
  }
}

export class Pinecone {
  constructor(_options: unknown) {}

  index(_name: string) {
    return {
      namespace: (_namespace: string) => ({
        query: (options: Record<string, unknown>) =>
          providerOverrides.pineconeQueryHandler
            ? providerOverrides.pineconeQueryHandler(options)
            : Promise.resolve({ matches: [...providerOverrides.pineconeMatches] }),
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
          user: { role: 'authenticated' },
          session: { access_token: token },
        },
        error: null,
      };
    },
  };

  rpc(name: string, args?: unknown) {
    observations.rpcCalls.push({ name, args, authHeader: this.boundAuthHeader });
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
