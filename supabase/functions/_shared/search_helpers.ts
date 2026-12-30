import { RequestValidationError } from './http_utils.ts';

export type SearchFilter = { [field: string]: string[] };
export type SearchDateFilter = { [field: string]: { gte?: number; lte?: number } };

export type OpenSearchFilterClause = {
  terms?: SearchFilter;
  range?: SearchDateFilter;
};

export type PineconeFilter = {
  $and: Array<{ [field: string]: { $in?: string[]; $gte?: number; $lte?: number } }>;
};

export interface OpenSearchMgetDoc {
  _id: string;
  // deno-lint-ignore no-explicit-any
  _source: Record<string, any>;
  found: true;
}

export interface OpenSearchMgetClient {
  mget(params: { index: string; body: { ids: string[] } }): Promise<{
    body: { docs?: unknown };
  }>;
}

export function normalizeSearchFilter(rawFilter: unknown): SearchFilter | undefined {
  if (rawFilter === undefined || rawFilter === null) {
    return undefined;
  }

  if (typeof rawFilter !== 'object' || Array.isArray(rawFilter)) {
    throw new RequestValidationError(
      '`filter` must be a JSON object mapping field names to string arrays.',
    );
  }

  const normalized: SearchFilter = {};
  for (const [field, values] of Object.entries(rawFilter as Record<string, unknown>)) {
    if (!Array.isArray(values)) {
      throw new RequestValidationError(`\`filter.${field}\` must be an array of strings.`);
    }
    if (values.length === 0) {
      continue;
    }
    if (!values.every((value): value is string => typeof value === 'string')) {
      throw new RequestValidationError(`\`filter.${field}\` must contain only strings.`);
    }
    normalized[field] = [...values];
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function normalizeSearchDateFilter(rawDateFilter: unknown): SearchDateFilter | undefined {
  if (rawDateFilter === undefined || rawDateFilter === null) {
    return undefined;
  }

  if (typeof rawDateFilter !== 'object' || Array.isArray(rawDateFilter)) {
    throw new RequestValidationError(
      '`datefilter` must be a JSON object mapping field names to `{ gte?, lte? }` bounds.',
    );
  }

  const normalized: SearchDateFilter = {};
  for (const [field, rawRange] of Object.entries(rawDateFilter as Record<string, unknown>)) {
    if (!rawRange || typeof rawRange !== 'object' || Array.isArray(rawRange)) {
      throw new RequestValidationError(
        `\`datefilter.${field}\` must be an object with numeric \`gte\` and/or \`lte\` bounds.`,
      );
    }

    const rangeObj = rawRange as Record<string, unknown>;
    for (const key of Object.keys(rangeObj)) {
      if (key !== 'gte' && key !== 'lte') {
        throw new RequestValidationError(
          `Unsupported bound \`${key}\` in \`datefilter.${field}\`.`,
        );
      }
    }

    const rangeCondition: { gte?: number; lte?: number } = {};
    if (rangeObj.gte !== undefined && rangeObj.gte !== null) {
      if (typeof rangeObj.gte !== 'number' || !Number.isFinite(rangeObj.gte)) {
        throw new RequestValidationError(`\`datefilter.${field}.gte\` must be a finite number.`);
      }
      rangeCondition.gte = rangeObj.gte;
    }
    if (rangeObj.lte !== undefined && rangeObj.lte !== null) {
      if (typeof rangeObj.lte !== 'number' || !Number.isFinite(rangeObj.lte)) {
        throw new RequestValidationError(`\`datefilter.${field}.lte\` must be a finite number.`);
      }
      rangeCondition.lte = rangeObj.lte;
    }
    if (
      rangeCondition.gte !== undefined &&
      rangeCondition.lte !== undefined &&
      rangeCondition.gte > rangeCondition.lte
    ) {
      throw new RequestValidationError(
        `\`datefilter.${field}.gte\` must be less than or equal to \`lte\`.`,
      );
    }
    if (rangeCondition.gte !== undefined || rangeCondition.lte !== undefined) {
      normalized[field] = rangeCondition;
    }
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function buildOpenSearchFilters(options: {
  recIds?: string[];
  filter?: SearchFilter;
  datefilter?: SearchDateFilter;
}): OpenSearchFilterClause[] {
  const filters: OpenSearchFilterClause[] = [];

  if (options.recIds && options.recIds.length > 0) {
    filters.push({ terms: { rec_id: options.recIds } });
  }

  const normalizedFilter = normalizeSearchFilter(options.filter);
  if (normalizedFilter) {
    for (const [field, values] of Object.entries(normalizedFilter)) {
      filters.push({ terms: { [field]: values } });
    }
  }

  const normalizedDateFilter = normalizeSearchDateFilter(options.datefilter);
  if (normalizedDateFilter) {
    for (const [field, range] of Object.entries(normalizedDateFilter)) {
      filters.push({ range: { [field]: range } });
    }
  }

  return filters;
}

export function filterToPCQuery(filters: OpenSearchFilterClause[]): PineconeFilter | undefined {
  const andConditions = filters.flatMap((item) => {
    const conditions: Array<{ [field: string]: { $in?: string[]; $gte?: number; $lte?: number } }> =
      [];

    if (item.terms) {
      for (const [field, values] of Object.entries(item.terms)) {
        if (!Array.isArray(values)) {
          throw new RequestValidationError(`\`filter.${field}\` must be an array of strings.`);
        }
        if (values.length === 0) {
          continue;
        }
        conditions.push({
          [field]: {
            $in: values,
          },
        });
      }
    }

    if (item.range) {
      for (const [field, range] of Object.entries(item.range)) {
        if (!range) {
          continue;
        }
        const rangeConditions: { $gte?: number; $lte?: number } = {};
        if (range.gte !== undefined) {
          rangeConditions.$gte = range.gte;
        }
        if (range.lte !== undefined) {
          rangeConditions.$lte = range.lte;
        }
        if (rangeConditions.$gte !== undefined || rangeConditions.$lte !== undefined) {
          conditions.push({
            [field]: rangeConditions,
          });
        }
      }
    }

    return conditions;
  });

  if (andConditions.length === 0) {
    return undefined;
  }

  return {
    $and: andConditions,
  };
}

export function buildOpenSearchSearchBody(
  fullTextQueries: string[],
  topK: number,
  filters: OpenSearchFilterClause[],
  matchField = 'text',
) {
  const boolQuery: {
    should: Array<{ match: Record<string, string> }>;
    minimum_should_match: number;
    filter?: OpenSearchFilterClause[];
  } = {
    should: fullTextQueries.map((query) => ({
      match: { [matchField]: query },
    })),
    minimum_should_match: 1,
  };

  if (filters.length > 0) {
    boolQuery.filter = filters;
  }

  return {
    query: {
      bool: boolQuery,
    },
    size: topK,
  };
}

export function getIdRange(id: string, extK: number): Set<string> {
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

export function collectExtendIds(idSet: ReadonlySet<string>, extK: number): string[] {
  if (extK <= 0 || idSet.size === 0) {
    return [];
  }

  const extendIds = new Set<string>();
  for (const id of idSet) {
    for (const neighborId of getIdRange(id, extK)) {
      if (!idSet.has(neighborId)) {
        extendIds.add(neighborId);
      }
    }
  }

  return [...extendIds];
}

export async function fetchExtendedOpenSearchDocs(
  client: OpenSearchMgetClient,
  indexName: string,
  idSet: ReadonlySet<string>,
  extK: number,
): Promise<OpenSearchMgetDoc[]> {
  const extendIds = collectExtendIds(idSet, extK);
  if (extendIds.length === 0) {
    return [];
  }

  const extFulltextResponse = await client.mget({
    index: indexName,
    body: {
      ids: extendIds,
    },
  });

  if (!Array.isArray(extFulltextResponse.body?.docs)) {
    throw new Error('Invalid OpenSearch mget response: expected body.docs array');
  }

  const foundDocs: OpenSearchMgetDoc[] = [];
  for (const doc of extFulltextResponse.body.docs) {
    if (!doc || typeof doc !== 'object') {
      continue;
    }

    const record = doc as Record<string, unknown>;
    if (record.error !== undefined && record.error !== null) {
      const errorDetail =
        typeof record.error === 'string' ? record.error : JSON.stringify(record.error);
      throw new Error(`OpenSearch mget document error: ${errorDetail}`);
    }

    if (
      record.found === true &&
      typeof record._id === 'string' &&
      !!record._source &&
      typeof record._source === 'object'
    ) {
      foundDocs.push(record as unknown as OpenSearchMgetDoc);
    }
  }

  return foundDocs;
}

export function parseTagsField(rawTags: unknown): string[] {
  if (Array.isArray(rawTags)) {
    return rawTags
      .filter((tag): tag is string => typeof tag === 'string')
      .map((tag) => tag.trim())
      .filter((tag) => tag.length > 0);
  }

  if (typeof rawTags === 'string') {
    return rawTags
      .split(',')
      .map((tag) => tag.trim())
      .filter((tag) => tag.length > 0);
  }

  return [];
}
