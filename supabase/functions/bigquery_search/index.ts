// Setup type definitions for built-in Supabase Runtime APIs
import '@supabase/functions-js/edge-runtime.d.ts';

import { BigQuery } from '@google-cloud/bigquery';
import { Redis } from '@upstash/redis';

import { corsHeaders } from '../_shared/cors.ts';
import decodeApiKey from '../_shared/decode_api_key.ts';
import {
  createEmailAuthCache,
  isEmailAuthAllowed,
  recordEmailAuthLogin,
} from '../_shared/email_auth_cache.ts';
import {
  jsonResponse,
  MAX_TOP_K,
  normalizeBoundedInteger,
  normalizeRequiredString,
  parseJsonObject,
  RequestValidationError,
} from '../_shared/http_utils.ts';
import supabaseAuth, { createStatelessSupabaseClient } from '../_shared/supabase_auth.ts';

const supabase_url = Deno.env.get('REMOTE_SUPABASE_URL') ?? Deno.env.get('SUPABASE_URL') ?? '';
const supabase_publishable_key =
  Deno.env.get('REMOTE_SUPABASE_PUBLISHABLE_KEY') ?? Deno.env.get('SUPABASE_PUBLISHABLE_KEY') ?? '';

const redis_url = Deno.env.get('UPSTASH_REDIS_URL') ?? '';
const redis_token = Deno.env.get('UPSTASH_REDIS_TOKEN') ?? '';

const bigquery_credentials = JSON.parse(atob(Deno.env.get('BIGQUERY_KEY') ?? ''));

const redis = new Redis({
  url: redis_url,
  token: redis_token,
});

const emailAuthCache = createEmailAuthCache(redis, {
  enabled: Deno.env.get('EMAIL_AUTH_L1_ENABLED')?.trim().toLowerCase() !== 'false',
});

const search = async (searchQuery: string, limit: number = 5) => {
  const bigquery = new BigQuery({ credentials: bigquery_credentials });

  const sql = `SELECT * FROM \`gdelt-bq.gdeltv2.events_partitioned\`
WHERE TIMESTAMP_TRUNC(_PARTITIONTIME, DAY) = TIMESTAMP("2025-03-24")
  AND (
    STRPOS(LOWER(COALESCE(Actor1Name, '')), LOWER(@searchQuery)) > 0
    OR STRPOS(LOWER(COALESCE(Actor2Name, '')), LOWER(@searchQuery)) > 0
    OR STRPOS(LOWER(COALESCE(ActionGeo_FullName, '')), LOWER(@searchQuery)) > 0
    OR STRPOS(LOWER(COALESCE(SOURCEURL, '')), LOWER(@searchQuery)) > 0
  )
LIMIT @maxResults`;

  const options = {
    query: sql,
    params: {
      searchQuery,
      maxResults: limit,
    },
    location: 'US',
  };

  const [job] = await bigquery.createQueryJob(options);
  const [rows] = await job.getQueryResults();
  return Array.isArray(rows) ? rows : [];
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, { status: 405 });
  }

  let email = req.headers.get('email') ?? '';
  let password = req.headers.get('password') ?? '';

  const apiKey = req.headers.get('x-api-key') ?? '';
  // console.log(apiKey);

  if (apiKey && (!email || !password)) {
    const credentials = decodeApiKey(apiKey);

    if (credentials) {
      if (!email) email = credentials.email;
      if (!password) password = credentials.password;
    } else {
      return new Response(JSON.stringify({ error: 'Invalid API Key' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
  }

  if (!email.trim()) {
    return jsonResponse({ error: 'Unauthorized' }, { status: 401 });
  }

  // let first_login = false;

  if (!(await isEmailAuthAllowed(emailAuthCache, email))) {
    const authResponse = await supabaseAuth(
      createStatelessSupabaseClient(supabase_url, supabase_publishable_key),
      email,
      password,
    );
    if (authResponse.status !== 200) {
      return authResponse;
    } else {
      await recordEmailAuthLogin(emailAuthCache, email);
      // first_login = true;
    }
  }

  let query: string;
  let maxResults: number;

  try {
    const body = await parseJsonObject(req);
    query = normalizeRequiredString(body.query, 'query');
    maxResults = normalizeBoundedInteger(body.maxResults, {
      defaultValue: 5,
      min: 1,
      max: MAX_TOP_K,
      fieldName: 'maxResults',
    });
  } catch (error) {
    if (error instanceof RequestValidationError) {
      return jsonResponse({ error: error.message }, { status: 400 });
    }
    throw error;
  }
  // console.log(query, maxResults);

  // logInsert(email, Date.now(), 'bigquery_search', maxResults);

  const result = await search(query, maxResults);
  // console.log(result);

  return jsonResponse(result);
});
