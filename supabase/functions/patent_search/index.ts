// Setup type definitions for built-in Supabase Runtime APIs
import '@supabase/functions-js/edge-runtime.d.ts';

import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { Client } from '@opensearch-project/opensearch';
import { AwsSigv4Signer } from '@opensearch-project/opensearch/aws';
import { Pinecone } from '@pinecone-database/pinecone';
import { Redis } from '@upstash/redis';
import { corsHeaders } from '../_shared/cors.ts';
import decodeApiKey from '../_shared/decode_api_key.ts';
import { extractSynonymTerms, prependSynonymsToText } from '../_shared/document_synonyms.ts';
import {
  createEmailAuthCache,
  isEmailAuthAllowed,
  recordEmailAuthLogin,
} from '../_shared/email_auth_cache.ts';
import generateQuery from '../_shared/generate_query_en.ts';
import {
  jsonResponse,
  MAX_TOP_K,
  normalizeBoundedInteger,
  normalizeRequiredString,
  parseJsonObject,
  RequestValidationError,
} from '../_shared/http_utils.ts';
import { generateEmbedding } from '../_shared/openai_embedding.ts';
import {
  buildOpenSearchFilters,
  buildOpenSearchSearchBody,
  filterToPCQuery,
  normalizeSearchDateFilter,
  normalizeSearchFilter,
  PineconeFilter,
  SearchDateFilter,
  SearchFilter,
} from '../_shared/search_helpers.ts';
import { buildLexicalQueryCandidates } from '../_shared/search_query_utils.ts';
import supabaseAuth, { createStatelessSupabaseClient } from '../_shared/supabase_auth.ts';
import logInsert from '../_shared/supabase_function_log.ts';

const openai_embedding_model = Deno.env.get('OPENAI_EMBEDDING_MODEL') ?? '';

const pinecone_api_key = Deno.env.get('PINECONE_API_KEY_US_EAST_1') ?? '';
const pinecone_index_name = Deno.env.get('PINECONE_INDEX_NAME') ?? '';
const pinecone_namespace_patent = Deno.env.get('PINECONE_NAMESPACE_PATENT') ?? '';

const opensearch_region = Deno.env.get('OPENSEARCH_REGION') ?? '';
const opensearch_domain = Deno.env.get('OPENSEARCH_DOMAIN') ?? '';
const opensearch_index_name = Deno.env.get('OPENSEARCH_PATENT_INDEX_NAME') ?? '';

const supabase_url = Deno.env.get('REMOTE_SUPABASE_URL') ?? Deno.env.get('SUPABASE_URL') ?? '';
const supabase_publishable_key =
  Deno.env.get('REMOTE_SUPABASE_PUBLISHABLE_KEY') ?? Deno.env.get('SUPABASE_PUBLISHABLE_KEY') ?? '';

const redis_url = Deno.env.get('UPSTASH_REDIS_URL') ?? '';
const redis_token = Deno.env.get('UPSTASH_REDIS_TOKEN') ?? '';

const pc = new Pinecone({ apiKey: pinecone_api_key });
const index = pc.index(pinecone_index_name);

const opensearchClient = new Client({
  ...AwsSigv4Signer({
    region: opensearch_region,
    service: 'aoss',

    getCredentials: () => {
      const credentialsProvider = defaultProvider();
      return credentialsProvider();
    },
  }),
  node: opensearch_domain,
});

const redis = new Redis({
  url: redis_url,
  token: redis_token,
});

const emailAuthCache = createEmailAuthCache(redis, {
  enabled: Deno.env.get('EMAIL_AUTH_L1_ENABLED')?.trim().toLowerCase() !== 'false',
});

function formatTimestampToDate(timestamp: number): string {
  const date = new Date(timestamp * 1000);
  const year = date.getFullYear();
  const month = ('0' + (date.getMonth() + 1)).slice(-2);
  const day = ('0' + date.getDate()).slice(-2);
  return `${year}-${month}-${day}`;
}

interface Document {
  id: string;
  text: string;
  synonyms: string[];
  country: string;
  publication_date: string;
  title: string;
  url: string;
}

const search = async (
  semantic_query: string,
  full_text_query: string[],
  topK: number,
  filter?: SearchFilter,
  datefilter?: SearchDateFilter,
) => {
  const searchVector = await generateEmbedding(semantic_query, {
    model: openai_embedding_model,
  });

  // console.log(filter);
  // console.log(filterToPCQuery(filter));

  const filters = buildOpenSearchFilters({ filter, datefilter });
  // console.log(filters);

  const body = buildOpenSearchSearchBody(full_text_query, topK, filters, 'abstract');
  // console.log(body.query);

  interface QueryOptions {
    vector: number[];
    topK: number;
    includeMetadata: boolean;
    includeValues: boolean;
    filter?: PineconeFilter;
  }

  const queryOptions: QueryOptions = {
    vector: searchVector,
    topK: topK,
    includeMetadata: true,
    includeValues: false,
  };

  const pcFilter = filterToPCQuery(filters);
  if (pcFilter) {
    queryOptions.filter = pcFilter;
  }
  // console.log(filters);

  const [pineconeResponse, fulltextResponse] = await Promise.all([
    index.namespace(pinecone_namespace_patent).query(queryOptions),
    opensearchClient.search({
      index: opensearch_index_name,
      body: body,
    }),
  ]);

  // console.log(pineconeResponse);
  // console.log(fulltextResponse.body.hits.hits);

  const id_set = new Set<string>();
  const unique_docs: Document[] = [];

  for (const doc of pineconeResponse.matches) {
    if (doc.metadata && doc.id) {
      const metadata = doc.metadata as Record<string, any>;
      const id = doc.id;
      id_set.add(id);
      const date = metadata.publication_date as number;

      unique_docs.push({
        id: String(doc.id),
        text: metadata.abstract,
        synonyms: extractSynonymTerms(metadata),
        country: metadata.country,
        publication_date: formatTimestampToDate(date),
        title: metadata.title,
        url: metadata.url,
      });
    }
  }

  for (const hit of fulltextResponse.body.hits.hits) {
    const doc = hit as { _id: string; _source?: Record<string, any> };
    const id = doc._id;
    if (!doc._source || typeof doc._source !== 'object') {
      continue;
    }
    if (!id_set.has(id)) {
      id_set.add(id);
      const sourceDoc = doc._source;
      const date = sourceDoc.publication_date as number;

      unique_docs.push({
        id: String(doc._id),
        text: sourceDoc.abstract,
        synonyms: extractSynonymTerms(sourceDoc),
        country: sourceDoc.country,
        publication_date: formatTimestampToDate(date),
        title: sourceDoc.title,
        url: sourceDoc.url,
      });
    }
  }

  return unique_docs.map((doc) => {
    const title = doc.title;
    const country = doc.country;
    const id = doc.id;
    const date = doc.publication_date;
    const url = doc.url;
    const sourceEntry = `[${title}, ${id}, ${country}. ${date}.](${url})`;
    return {
      content: prependSynonymsToText(doc.text, doc.synonyms),
      source: sourceEntry,
    };
  });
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
  let filter: SearchFilter | undefined;
  let datefilter: SearchDateFilter | undefined;
  let topK: number;

  try {
    const body = await parseJsonObject(req);
    query = normalizeRequiredString(body.query, 'query');
    filter = normalizeSearchFilter(body.filter);
    datefilter = normalizeSearchDateFilter(body.datefilter);
    topK = normalizeBoundedInteger(body.topK, {
      defaultValue: 5,
      min: 1,
      max: MAX_TOP_K,
      fieldName: 'topK',
    });
  } catch (error) {
    if (error instanceof RequestValidationError) {
      return jsonResponse({ error: error.message }, { status: 400 });
    }
    throw error;
  }
  // console.log(query, filter);

  logInsert(email, Date.now(), 'patent_search', topK);

  const res = await generateQuery(query);

  const result = await search(
    res.semantic_query,
    buildLexicalQueryCandidates(res),
    topK,
    filter,
    datefilter,
  );
  // console.log(result);

  return jsonResponse(result);
});
