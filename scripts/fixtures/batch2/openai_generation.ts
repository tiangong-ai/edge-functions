export function generateOntologyTuples(_context: string, _question?: string) {
  return Promise.resolve({ tuples: [] });
}

export function generateKnowledgeGraph(_context: string, _question?: string) {
  return Promise.resolve({ nodes: [], edges: [] });
}

export function generatePerspectiveQuestions(_query: string) {
  return Promise.resolve({ questions: [] });
}
