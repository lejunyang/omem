import { tokenize, isCode, word, identifier, afterExplain } from './lexer.ts';

/** PostgreSQL needs one seed term and one recursive reference. Keep indexed
 * edge lookups in a correlated LATERAL rather than materializing all edges. */
export function recursiveTerms(sql: string): string {
  const code = tokenize(sql, 'postgres').tokens.filter(isCode);
  // `explain … with recursive` describes the same statement, which needs the same rewrite.
  const at = afterExplain(code);
  if (word(code[at]) !== 'with' || word(code[at + 1]) !== 'recursive') return sql;
  const edits: Array<{ start: number; end: number; text: string }> = [];
  let depth = 0;
  for (let n = at + 2; n < code.length; n++) {
    const token = code[n];
    if (token.text === '(') depth++;
    else if (token.text === ')') depth--;
    if (depth || word(token) !== 'as') continue;
    let open = n + 1;
    if (word(code[open]) === 'materialized') open++;
    if (code[open]?.text !== '(') continue;
    let end = open + 1, inner = 1;
    for (; end < code.length; end++) {
      if (code[end].text === '(') inner++;
      else if (code[end].text === ')' && --inner === 0) break;
    }
    let header = n - 1;
    if (code[header].text === ')') {
      let d = 1;
      while (--header >= at + 2) {
        if (code[header].text === ')') d++;
        else if (code[header].text === '(' && --d === 0) { header--; break; }
      }
    }
    const name = identifier(code[header]), nameSql = code[header].text;
    const body = code.slice(open + 1, end);
    const terms: string[] = [], separators: string[] = [];
    let start = code[open].end, d = 0, limit = -1;
    for (let i = 0; i < body.length; i++) {
      if (body[i].text === '(') d++;
      else if (body[i].text === ')') d--;
      if (d) continue;
      if (word(body[i]) === 'union') {
        terms.push(sql.slice(start, body[i].start));
        const all = word(body[i + 1]) === 'all';
        separators.push(all ? 'union all' : 'union');
        start = body[i + (all ? 1 : 0)].end;
        if (all) i++;
      } else if (word(body[i]) === 'limit') { limit = body[i].start; break; }
    }
    terms.push(sql.slice(start, limit < 0 ? code[end].start : limit));
    const recursive = terms.map(term => tokenize(term, 'postgres').tokens.filter(isCode)
      .some((t, i, ts) => identifier(t) === name && ['from', 'join'].includes(word(ts[i - 1]))));
    const first = recursive.indexOf(true);
    if (first < 0) { n = end; continue; }
    const walk = limit < 0 ? nameSql : '"' + name.replaceAll('"', '""') + '__walk"';
    let rewritten: string;
    if (terms.length - first > 1) {
      const branches = terms.slice(first).map(term => {
        const ts = tokenize(term, 'postgres').tokens.filter(isCode);
        const at = ts.findIndex((t, i) => identifier(t) === name && word(ts[i - 1]) === 'from');
        // The supported source shape keeps the recursive relation outermost.
        const join = word(ts[at + 1]) === 'cross' ? at + 2 : at + 1;
        if (at < 0 || word(ts[join]) !== 'join') return undefined;
        let branch = term.slice(0, ts[at].start) + term.slice(ts[join].end);
        let depth = 0, joined = false;
        branch = tokenize(branch, 'postgres').tokens.map(t => {
          if (t.text === '(') depth++;
          else if (t.text === ')') depth--;
          if (!depth && word(t) === 'on' && !joined) { joined = true; return 'where'; }
          if (!depth && word(t) === 'where' && joined) return 'and';
          return t.text;
        }).join('');
        if (limit >= 0) branch = tokenize(branch, 'postgres').tokens.map(t => identifier(t) === name ? walk : t.text).join('');
        return branch;
      });
      if (branches.some(b => b === undefined)) { n = end; continue; }
      const seeds = terms.slice(0, first).join(' union ');
      rewritten = `(${seeds}) ${separators[first - 1]} select edge.* from ${walk} cross join lateral (${branches.join(' union ')}) edge`;
    } else {
      const seeds = terms.slice(0, first).join(' union ');
      const branch = limit < 0 ? terms[first] : tokenize(terms[first], 'postgres').tokens.map(t => identifier(t) === name ? walk : t.text).join('');
      rewritten = `${first > 1 ? '(' + seeds + ')' : seeds} ${separators[first - 1]} ${branch}`;
    }
    if (limit < 0) edits.push({ start: code[open].end, end: code[end].start, text: rewritten });
    else {
      const columns = sql.slice(code[header].end, token.start);
      edits.push({ start: code[header].start, end: code[end].end,
        text: `${walk}${columns}as (${rewritten}), ${nameSql}${columns}as materialized (select * from ${walk} ${sql.slice(limit, code[end].start)})` });
    }
    n = end;
  }
  for (const edit of edits.reverse()) sql = sql.slice(0, edit.start) + edit.text + sql.slice(edit.end);
  return sql;
}
