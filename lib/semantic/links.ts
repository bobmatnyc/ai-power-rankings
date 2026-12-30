/**
 * Typed links of the semantic API v1 (ai-T25): relation name -> relative href.
 *
 * Why: a caller follows named relations instead of guessing URLs; one place builds them.
 * What: pure href builders, all under `SEMANTIC_V1`.
 * Test: `tests/unit/semantic-api-t25.test.ts`.
 */
export const SEMANTIC_ROOT = "/api/semantic";
export const SEMANTIC_V1 = `${SEMANTIC_ROOT}/v1`;

export const semanticLinks = {
  catalogue: () => ({ catalogue: SEMANTIC_V1 }),
  list: (list: string) => ({
    snapshots: `${SEMANTIC_V1}/lists/${list}/snapshots`,
    current: `${SEMANTIC_V1}/lists/${list}/snapshots/current`,
  }),
  snapshot: (id: string) => ({
    board: `${SEMANTIC_V1}/snapshots/${id}/entries`,
    method: `${SEMANTIC_V1}/snapshots/${id}/method`,
  }),
  entry: (id: string, toolId: string) => ({ entry: `${SEMANTIC_V1}/snapshots/${id}/entries/${toolId}` }),
  evidence: (changeId: string) => ({ evidence: `${SEMANTIC_V1}/changes/${changeId}/evidence` }),
  compare: (list: string, toolId: string, from: string, to: string) => ({
    compare: `${SEMANTIC_V1}/changes?list=${encodeURIComponent(list)}&toolId=${toolId}&from=${from}&to=${to}`,
  }),
};
