// Setup type definitions for built-in Supabase Runtime APIs
import '@supabase/functions-js/edge-runtime.d.ts';

import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { Client } from '@opensearch-project/opensearch';
import { AwsSigv4Signer } from '@opensearch-project/opensearch/aws';
import { Pinecone } from '@pinecone-database/pinecone';
import { SupabaseClient } from '@supabase/supabase-js@2';
import { Redis } from '@upstash/redis';
import { corsHeaders } from '../_shared/cors.ts';
import decodeApiKey from '../_shared/decode_api_key.ts';
import {
  extractSynonymTerms,
  mergeSynonymTerms,
  prependSynonymsToText,
} from '../_shared/document_synonyms.ts';
import { createEmailAuthCache } from '../_shared/email_auth_cache.ts';
import generateQuery from '../_shared/generate_query_en.ts';
import {
  jsonResponse,
  MAX_EXT_K,
  MAX_TOP_K,
  normalizeBoundedInteger,
  normalizeRequiredString,
  parseJsonObject,
  RequestValidationError,
} from '../_shared/http_utils.ts';
import { generateEmbedding } from '../_shared/openai_embedding.ts';
import { buildLexicalQueryCandidates } from '../_shared/search_query_utils.ts';
import { authenticateUserSession } from '../_shared/supabase_auth.ts';
import logInsert from '../_shared/supabase_function_log.ts';

const openai_embedding_model = Deno.env.get('OPENAI_EMBEDDING_MODEL') ?? '';

const pinecone_api_key = Deno.env.get('PINECONE_API_KEY_US_EAST_1') ?? '';
const pinecone_index_name = Deno.env.get('PINECONE_INDEX_NAME') ?? '';
const pinecone_namespace_sci = Deno.env.get('PINECONE_NAMESPACE_SCI') ?? '';

const opensearch_region = Deno.env.get('OPENSEARCH_REGION') ?? '';
const opensearch_domain = Deno.env.get('OPENSEARCH_DOMAIN') ?? '';
const opensearch_index_name = Deno.env.get('OPENSEARCH_SCI_INDEX_NAME') ?? '';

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

interface JournalData {
  doi: string;
  title: string;
  authors: string[];
}

async function getMetadata(supabase: SupabaseClient, doi: string[]): Promise<JournalData[] | null> {
  const batchSize = 400;
  let allData: JournalData[] = [];

  for (let i = 0; i < doi.length; i += batchSize) {
    const batch = doi.slice(i, i + batchSize);
    const { data, error } = await supabase
      .from('journals')
      .select('doi, title, authors')
      .in('doi', batch);

    if (error) {
      return null;
    }

    allData = allData.concat(data as JournalData[]);
  }

  return allData;
}

function formatTimestampToYearMonth(timestamp: number): string {
  const date = new Date(timestamp * 1000);
  const year = date.getFullYear();
  const month = ('0' + (date.getMonth() + 1)).slice(-2);
  return `${year}-${month}`;
}

type FilterType = { [field: string]: string[] };
type DateFilterType = { [field: string]: { gte?: number; lte?: number } };

type FiltersItem = {
  terms?: { [field: string]: string[] };
  range?: { [field: string]: { gte?: number; lte?: number } };
};

type FiltersType = FiltersItem[];

type PCFilter = {
  $and: Array<{ [field: string]: { $in?: string[]; $gte?: number; $lte?: number } }>;
};

function filterToPCQuery(filters: FiltersType): PCFilter {
  const andConditions = filters.flatMap((item) => {
    const conditions: Array<{ [field: string]: { $in?: string[]; $gte?: number; $lte?: number } }> =
      [];

    if (item.terms) {
      for (const field in item.terms) {
        conditions.push({
          [field]: {
            $in: item.terms[field],
          },
        });
      }
    }

    if (item.range) {
      for (const field in item.range) {
        const rangeConditions: { $gte?: number; $lte?: number } = {};
        if (item.range[field].gte) {
          rangeConditions.$gte = item.range[field].gte;
        }
        if (item.range[field].lte) {
          rangeConditions.$lte = item.range[field].lte;
        }
        conditions.push({
          [field]: rangeConditions,
        });
      }
    }
    return conditions;
  });

  return {
    $and: andConditions,
  };
}

function getIdRange(id: string, extK: number): Set<string> {
  const idRange = new Set<string>();
  const match = id.match(/_(\d+)$/);
  if (match) {
    const baseId = parseInt(match[1], 10);
    for (let i = Math.max(0, baseId - extK); i <= baseId + extK; i++) {
      idRange.add(`${id.substring(0, id.lastIndexOf('_') + 1)}${i}`);
    }
  }
  return idRange;
}

interface Document {
  sort_id: number;
  id: string;
  text: string;
  synonyms: string[];
  journal: string;
  date: string;
}

const search = async (
  userSupabase: SupabaseClient | null,
  email: string,
  password: string,
  semantic_query: string,
  full_text_query: string[],
  topK: number,
  extK: number,
  getMeta?: boolean,
  filter?: FilterType,
  datefilter?: DateFilterType,
) => {
  const searchVector = await generateEmbedding(semantic_query, {
    model: openai_embedding_model,
  });

  // console.log(filter);

  const filters = [];
  if (filter || datefilter) {
    const filtersArray: Array<{ terms?: typeof filter; range?: typeof datefilter }> = [];
    if (filter) {
      filtersArray.push({ terms: filter });
    }
    if (datefilter) {
      filtersArray.push({ range: datefilter });
    }
    filters.push(...filtersArray);
  }
  // console.log(filters);

  const body = {
    query: filters
      ? {
          bool: {
            should: full_text_query.map((query) => ({
              match: { text: query },
            })),
            minimum_should_match: 1,
            filter: filters,
          },
        }
      : {
          bool: {
            should: full_text_query.map((query) => ({
              match: { text: query },
            })),
            minimum_should_match: 1,
          },
        },
    size: topK,
  };
  // console.log(body);

  interface QueryOptions {
    vector: number[];
    topK: number;
    includeMetadata: boolean;
    includeValues: boolean;
    filter?: PCFilter;
  }

  const queryOptions: QueryOptions = {
    vector: searchVector,
    topK: topK,
    includeMetadata: true,
    includeValues: false,
  };

  if (filters) {
    queryOptions.filter = filterToPCQuery(filters);
  }
  // console.log(queryOptions.filter);

  const [pineconeResponse, fulltextResponse] = await Promise.all([
    index.namespace(pinecone_namespace_sci).query(queryOptions),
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
    if (doc.metadata && doc.metadata.doi) {
      const metadata = doc.metadata as Record<string, any>;
      const id = doc.id;
      id_set.add(id);
      const date = metadata.date as number;

      unique_docs.push({
        sort_id: parseInt(doc.id.match(/_(\d+)$/)?.[1] ?? '0', 10),
        id: String(metadata.doi),
        text: metadata.text,
        synonyms: extractSynonymTerms(metadata),
        journal: metadata.journal,
        date: formatTimestampToYearMonth(date),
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
      const date = sourceDoc.date as number;

      unique_docs.push({
        sort_id: parseInt(doc._id.match(/_(\d+)$/)?.[1] ?? '0', 10),
        id: String(sourceDoc.doi),
        text: sourceDoc.text,
        synonyms: extractSynonymTerms(sourceDoc),
        journal: sourceDoc.journal,
        date: formatTimestampToYearMonth(date),
      });
    }
  }

  if (extK > 0 && id_set.size > 0) {
    const extend_ids = new Set<string>();
    for (const id of id_set) {
      const idRange = getIdRange(id, extK);
      for (const extendedId of idRange) {
        extend_ids.add(extendedId);
      }
    }

    for (const id of id_set) {
      extend_ids.delete(id);
    }

    // console.log(extend_ids);

    if (extend_ids.size > 0) {
      const extFulltextResponse = await opensearchClient.mget({
        index: opensearch_index_name,
        body: {
          ids: [...extend_ids],
        },
      });
      const filteredResponse = ((extFulltextResponse.body.docs ?? []) as unknown[]).filter(
        (
          doc: unknown,
        ): doc is {
          _id: string;
          _source: Record<string, any>;
          found: true;
        } => {
          if (!doc || typeof doc !== 'object') {
            return false;
          }

          const record = doc as Record<string, unknown>;
          return (
            record.found === true &&
            typeof record._id === 'string' &&
            !!record._source &&
            typeof record._source === 'object'
          );
        },
      );

      for (const doc of filteredResponse) {
        const sourceDoc = doc._source;
        const date =
          typeof sourceDoc.date === 'number'
            ? formatTimestampToYearMonth(sourceDoc.date)
            : String(sourceDoc.date ?? '');
        // console.log(filteredResponse);
        unique_docs.push({
          sort_id: parseInt(doc._id.match(/_(\d+)$/)?.[1] ?? '0', 10),
          id: sourceDoc.doi,
          text: sourceDoc.text,
          synonyms: extractSynonymTerms(sourceDoc),
          journal: sourceDoc.journal ?? sourceDoc.jounal,
          date,
        });
      }
    }
  }

  unique_docs.sort((a, b) => {
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return a.sort_id - b.sort_id;
  });
  // console.log(unique_docs);

  const combinedDocs: Document[] = [];
  let currentGroup: Document[] = [];
  let currentId: string | null = null;

  for (const doc of unique_docs) {
    if (doc.id !== currentId) {
      if (currentGroup.length > 0) {
        // Combine texts for the current group
        const combinedText = currentGroup.map((doc) => doc.text).join('\n');
        const combinedSynonyms = mergeSynonymTerms(...currentGroup.map((doc) => doc.synonyms));
        combinedDocs.push({
          ...currentGroup[0],
          text: combinedText,
          synonyms: combinedSynonyms,
        });
      }
      currentGroup = [doc];
      currentId = doc.id;
    } else {
      currentGroup.push(doc);
    }
  }

  // Handle the last group
  if (currentGroup.length > 0) {
    const combinedText = currentGroup.map((doc) => doc.text).join('\n');
    const combinedSynonyms = mergeSynonymTerms(...currentGroup.map((doc) => doc.synonyms));
    combinedDocs.push({
      ...currentGroup[0],
      text: combinedText,
      synonyms: combinedSynonyms,
    });
  }

  // console.log(combinedDocs);

  const uniqueIds = new Set(combinedDocs.map((doc) => doc.id));
  // console.log(Array.from(uniqueIds));
  // console.log(uniqueIds);

  if (getMeta) {
    let metadataClient = userSupabase;
    if (!metadataClient) {
      const authResult = await authenticateUserSession(
        supabase_url,
        supabase_publishable_key,
        email,
        password,
      );
      if (!authResult.ok) {
        return authResult.response;
      }
      metadataClient = authResult.client;
      // console.log('Re-authenticated');
    }

    const pgResponse = await getMetadata(metadataClient, Array.from(uniqueIds));
    const docList = combinedDocs.map((doc) => {
      const record = pgResponse?.find((r: { doi: string }) => r.doi === doc.id);
      // console.log(record);

      if (record) {
        const title = record.title;
        const journal = doc.journal;
        const authors = record.authors.join(', ');
        const date = doc.date;
        const url = `https://doi.org/${record.doi}`;
        const sourceEntry = `[${title}, ${journal}. ${authors}. ${date}.](${url})`;
        return {
          content: prependSynonymsToText(doc.text, doc.synonyms),
          source: sourceEntry,
        };
      } else {
        throw new Error('Record not found');
      }
    });
    return docList;
  } else {
    const docList = combinedDocs.map((doc) => {
      const url = `https://doi.org/${doc.id}`;
      const sourceEntry = `${url}`;
      return {
        content: prependSynonymsToText(doc.text, doc.synonyms),
        source: sourceEntry,
      };
    });
    return docList;
  }
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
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

  let userSupabase: SupabaseClient | null = null;

  if (!emailAuthCache.isAllowed(email) && !(await emailAuthCache.exists(email))) {
    const authResult = await authenticateUserSession(
      supabase_url,
      supabase_publishable_key,
      email,
      password,
    );
    if (!authResult.ok) {
      return authResult.response;
    } else {
      await emailAuthCache.recordSuccessfulLogin(email);
      userSupabase = authResult.client;
    }
  }

  let query: string;
  let filter: FilterType | undefined;
  let datefilter: DateFilterType | undefined;
  let topK: number;
  let extK: number;
  let getMeta: boolean;

  try {
    const body = await parseJsonObject(req);
    query = normalizeRequiredString(body.query, 'query');
    filter = body.filter as FilterType | undefined;
    datefilter = body.datefilter as DateFilterType | undefined;
    topK = normalizeBoundedInteger(body.topK, {
      defaultValue: 5,
      min: 1,
      max: MAX_TOP_K,
      fieldName: 'topK',
    });
    extK = normalizeBoundedInteger(body.extK, {
      defaultValue: 0,
      min: 0,
      max: MAX_EXT_K,
      fieldName: 'extK',
    });
    getMeta = body.getMeta === undefined ? true : Boolean(body.getMeta);
  } catch (error) {
    if (error instanceof RequestValidationError) {
      return jsonResponse({ error: error.message }, { status: 400 });
    }
    throw error;
  }
  // console.log(query, filter);

  if (getMeta && !userSupabase) {
    const authResult = await authenticateUserSession(
      supabase_url,
      supabase_publishable_key,
      email,
      password,
    );
    if (!authResult.ok) {
      return authResult.response;
    }
    userSupabase = authResult.client;
  }

  logInsert(email, Date.now(), 'sci_search', topK, extK);

  const res = await generateQuery(query);

  const result = await search(
    userSupabase,
    email,
    password,
    res.semantic_query,
    buildLexicalQueryCandidates(res),
    topK,
    extK,
    getMeta,
    filter,
    datefilter,
  );
  // console.log(result);

  if (result instanceof Response) {
    return result;
  }

  return jsonResponse(result);
});
