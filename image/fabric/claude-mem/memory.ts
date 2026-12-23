// SPDX-License-Identifier: Apache-2.0
import { json } from 'node:stream/consumers';
import { SessionSearch } from './src/services/sqlite/SessionSearch.ts';
import { SessionStore } from './src/services/sqlite/SessionStore.ts';
import { loadRedactionConfig, redactSensitive } from './src/utils/redaction.ts';

process.umask(0o077);
const { project, text } = await json(process.stdin);
const config = loadRedactionConfig({
  CLAUDE_MEM_REDACT_ENABLED: 'true',
  CLAUDE_MEM_REDACT_GENERIC_ENABLED: 'true',
});

function run() {
  if (redactSensitive(text, config).redacted !== text) return [];
  const statement = /^(?:(?:I|we) (?:prefer|use|chose|decided on)|(?:my|our) [\w -]{1,60} (?:is|uses?)) [\p{L}\p{N} .,+_-]{1,140}$/iu.test(text);
  const stop = new Set('who what which when where how does did was the and that for our use uses prefer have with are'.split(' '));
  const words = text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  const terms = new Set(words.filter(word => !stop.has(word)).slice(0, 6));
  if (!statement && !terms.size) return [];
  const store = new SessionStore(undefined, { syncOpsEnabled: false });
  try {
    if (statement) {
      const session = store.getOrCreateManualSession(project);
      store.storeObservation(session, project, {
        type: 'discovery', title: 'OpenClaw preference or decision', narrative: text,
        subtitle: null, facts: [], concepts: [], files_read: [], files_modified: [],
      }, 0, 0, undefined, undefined, { skipTitleDedup: true });
      return [];
    }
    const search = new SessionSearch(store.db);
    const hits = new Map<number, { id: number; text: string; score: number }>();
    for (const term of terms) {
      for (const row of search.searchObservations(term, { project, limit: 10, orderBy: 'date_desc' })) {
        if (row.project !== project || !row.narrative) continue;
        const score = (hits.get(row.id)?.score ?? 0) + 1;
        hits.set(row.id, { id: row.id, text: row.narrative.slice(0, 220), score });
      }
    }
    return [...hits.values()].sort((a, b) => b.score - a.score || b.id - a.id)
      .slice(0, 3).map(hit => hit.text);
  } finally {
    store.db.close();
  }
}
process.stdout.write(JSON.stringify(run()));
