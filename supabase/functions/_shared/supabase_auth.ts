// Setup type definitions for built-in Supabase Runtime APIs
import '@supabase/functions-js/edge-runtime.d.ts';

import { createClient, SupabaseClient } from '@supabase/supabase-js@2';
import { corsHeaders } from './cors.ts';

const statelessClientOptions = {
  auth: {
    autoRefreshToken: false,
    persistSession: false,
  },
};

export function createStatelessSupabaseClient(
  url: string,
  publishableKey: string,
  accessToken?: string,
): SupabaseClient {
  return createClient(
    url,
    publishableKey,
    accessToken
      ? {
          ...statelessClientOptions,
          global: {
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          },
        }
      : statelessClientOptions,
  );
}

export type UserSessionAuthResult =
  | { ok: true; client: SupabaseClient; response: Response }
  | { ok: false; response: Response };

export async function authenticateUserSession(
  url: string,
  publishableKey: string,
  email: string,
  password: string,
): Promise<UserSessionAuthResult> {
  if (!email.trim() || !password) {
    return {
      ok: false,
      response: new Response('Unauthorized', { status: 401, headers: corsHeaders }),
    };
  }

  const authClient = createStatelessSupabaseClient(url, publishableKey);
  const { data, error } = await authClient.auth.signInWithPassword({
    email,
    password,
  });

  if (error) {
    return {
      ok: false,
      response: new Response('Unauthorized', { status: 401, headers: corsHeaders }),
    };
  }

  if (data.user?.role !== 'authenticated') {
    return {
      ok: false,
      response: new Response('You are not an authenticated user.', {
        status: 401,
        headers: corsHeaders,
      }),
    };
  }

  const accessToken = data.session?.access_token;
  if (!accessToken) {
    return {
      ok: false,
      response: new Response('Unauthorized', { status: 401, headers: corsHeaders }),
    };
  }

  return {
    ok: true,
    client: createStatelessSupabaseClient(url, publishableKey, accessToken),
    response: new Response('Authorized', { status: 200, headers: corsHeaders }),
  };
}

async function supabaseAuth(supabase: SupabaseClient, email: string, password: string) {
  if (!email.trim() || !password) {
    return new Response('Unauthorized', { status: 401, headers: corsHeaders });
  }

  const { data, error } = await supabase.auth.signInWithPassword({
    email: email,
    password: password,
  });
  if (error) {
    return new Response('Unauthorized', { status: 401, headers: corsHeaders });
  }
  if (data.user?.role !== 'authenticated') {
    return new Response('You are not an authenticated user.', {
      status: 401,
      headers: corsHeaders,
    });
  } else {
    return new Response('Authorized', { status: 200, headers: corsHeaders });
  }
}

export default supabaseAuth;
