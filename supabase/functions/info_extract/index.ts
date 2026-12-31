// Setup type definitions for built-in Supabase Runtime APIs
import '@supabase/functions-js/edge-runtime.d.ts';

import { corsHeaders } from '../_shared/cors.ts';
import {
  jsonResponse,
  normalizeRequiredString,
  parseJsonObject,
  RequestValidationError,
} from '../_shared/http_utils.ts';
import { generateOntologyTuples } from '../_shared/openai_generation.ts';
import supabaseAuth, { createStatelessSupabaseClient } from '../_shared/supabase_auth.ts';
import logInsert from '../_shared/supabase_function_log.ts';

const supabase_url = Deno.env.get('REMOTE_SUPABASE_URL') ?? Deno.env.get('SUPABASE_URL') ?? '';
const supabase_publishable_key =
  Deno.env.get('REMOTE_SUPABASE_PUBLISHABLE_KEY') ?? Deno.env.get('SUPABASE_PUBLISHABLE_KEY') ?? '';

Deno.serve(async (req) => {
  // console.log(req);
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, { status: 405 });
  }
  // Get the session or user object
  const supabase = createStatelessSupabaseClient(supabase_url, supabase_publishable_key);
  const authResponse = await supabaseAuth(
    supabase,
    req.headers.get('email') ?? '',
    req.headers.get('password') ?? '',
  );
  if (authResponse.status !== 200) {
    return authResponse;
  }

  let question: string;
  let context: string;

  try {
    const body = await parseJsonObject(req);
    context = normalizeRequiredString(body.context, 'context');
    question = typeof body.question === 'string' ? body.question : ' ';
  } catch (error) {
    if (error instanceof RequestValidationError) {
      return jsonResponse({ error: error.message }, { status: 400 });
    }
    throw error;
  }
  // console.log(question);
  // console.log(question, context);
  // console.log(query, filter);
  logInsert(req.headers.get('email') ?? '', Date.now(), 'info_extract');

  const result = await generateOntologyTuples(context, question);
  // console.log(result)
  // const result = await generateQuery(query, question);
  return jsonResponse(result);
});
