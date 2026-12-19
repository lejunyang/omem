-- 由 node scripts/sql-pg-schema.ts 从翻译层兼容函数生成；不要手改。
-- 只供预编译与语义实验；应用运行时尚未安装或调用这些函数。
create schema omem_compat;
-- Statement clock, rounded to SQLite's millisecond precision. A transaction
-- clock would keep the same time across separate writes in a long transaction.
create function omem_compat.now_ms() returns text
language sql stable as $$
  select to_char(to_timestamp(round(extract(epoch from statement_timestamp())*1000)/1000) at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;
create function omem_compat.sync_key() returns text
language sql volatile as $$ select replace(gen_random_uuid()::text,'-','') $$;
-- Write contract two: SQLite's next rowid is above every stored one, but an
-- explicit value does not move a PostgreSQL identity sequence. The driver
-- passes explicitly written rowids through here (in RETURNING, per row). A
-- small gap is closed with nextval, which only ever moves forward, so a
-- concurrent allocation can never be handed out twice. A large jump uses
-- setval under a lock shared by all jumps on that sequence; it could only move
-- the sequence back if more values than the gap were drawn between the read
-- and the setval, and the column's unique index would still refuse a repeat.
create function omem_compat.advance_identity(table_arg text, column_arg text, value_arg bigint) returns bigint
language plpgsql volatile as $$
declare seq regclass := pg_get_serial_sequence(table_arg, column_arg)::regclass; last bigint;
begin
  if value_arg is null or seq is null then return value_arg; end if;
  last := coalesce(pg_sequence_last_value(seq), 0);
  if value_arg <= last then return value_arg; end if;
  if value_arg - last <= 1024 then
    while nextval(seq) < value_arg loop null; end loop;
  else
    perform pg_advisory_xact_lock(1869440365, hashtext(seq::text));
    if value_arg > coalesce(pg_sequence_last_value(seq), 0) then perform setval(seq, value_arg, true); end if;
  end if;
  return value_arg;
end $$;
-- SQLite interprets offset-free ISO date/time text in UTC. A PostgreSQL cast
-- otherwise uses the connection's TimeZone, including the initdb default.
create function omem_compat.time_input(value_arg text) returns timestamptz
-- The timestamp parser also accepts relative input, so it is stable rather
-- than immutable; fixing the offset does not freeze the transaction clock.
language plpgsql stable strict set TimeZone=0 as $$
begin
  return value_arg::timestamptz;
exception when invalid_datetime_format or datetime_field_overflow then return null;
end $$;
-- SQLite counts a negative start from the end: substr('abcd', -2) is 'cd'. Given that start as length + start + 1,
-- PostgreSQL's substr treats what falls before the first character the way SQLite does.
create function omem_compat.substr(value_arg text, start_arg bigint) returns text
language sql immutable strict as $$ select substr(value_arg, (case when start_arg < 0 then length(value_arg) + start_arg + 1 else start_arg end)::integer) $$;
create function omem_compat.substr(value_arg text, start_arg bigint, count_arg bigint) returns text
language sql immutable strict as $$ select substr(value_arg, (case when start_arg < 0 then length(value_arg) + start_arg + 1 else start_arg end)::integer, count_arg::integer) $$;

create function omem_compat.instr(haystack text, needle text) returns integer
language sql immutable strict as $$ select strpos(haystack, needle) $$;

create function omem_compat.json_path(path text) returns text[]
language plpgsql immutable strict as $$
declare rest text; part text; result text[] := '{}'; stop integer;
begin
  if left(path,1) <> '$' then raise exception 'unsupported JSON path: %', path using errcode='22023'; end if;
  rest := substr(path,2);
  while rest <> '' loop
    if left(rest,1) = '.' then
      rest := substr(rest,2);
      -- SQLite: a double-quoted key runs to the next quote (no escapes); a bare key runs to the next '.' or '['.
      if left(rest,1) = '"' then
        stop := strpos(substr(rest,2),'"');
        if stop = 0 then raise exception 'unsupported JSON path: %', path using errcode='22023'; end if;
        result := array_append(result,substr(rest,2,stop-1)); rest := substr(rest,stop+2);
        continue;
      end if;
      part := substring(rest from '^[^.\[]+');
      if part is null then raise exception 'unsupported JSON path: %', path using errcode='22023'; end if;
      result := array_append(result,part); rest := substr(rest,length(part)+1);
    elsif left(rest,1) = '[' then
      stop := strpos(rest,']'); part := substr(rest,2,stop-2);
      if stop < 3 or part !~ '^(?:[0-9]+|#(?:-[1-9][0-9]*)?)$' then raise exception 'unsupported JSON path: %', path using errcode='22023'; end if;
      result := array_append(result,case when part like '#-%' then substr(part,2) else part end); rest := substr(rest,stop+1);
    else raise exception 'unsupported JSON path: %', path using errcode='22023'; end if;
  end loop;
  return result;
end $$;
-- json_scalar, json_kind, json_extract and json_type are not strict, so PostgreSQL inlines them into the query:
-- a strict SQL function whose body has a CASE is called for every row instead. A NULL argument still gives NULL.
create function omem_compat.json_scalar(value jsonb) returns text
language sql immutable as $$
  select case jsonb_typeof(value) when 'null' then null when 'boolean' then case when value='true'::jsonb then '1' else '0' end
    when 'string' then value #>> '{}' else value::text end
$$;
-- SQLite typeof(json_extract(...)) treats objects/arrays as text too. Preserve
-- their member order and compact whitespace without changing quoted strings.
create function omem_compat.json_text(doc text, path_arg text, entry_key text default null, field_arg text default null) returns text
language plpgsql immutable as $$
declare value json; raw text; result text := ''; quoted boolean := false; escaped boolean := false; c text; i integer;
begin
  value := doc::json #> omem_compat.json_path(path_arg);
  if field_arg is not null then
    value := (case json_typeof(value) when 'array' then value -> entry_key::integer else value -> entry_key end) -> field_arg;
  end if;
  if json_typeof(value) = 'string' then return value #>> '{}'; end if;
  if json_typeof(value) not in ('object','array') or value is null then return null; end if;
  raw := value::text;
  for i in 1..length(raw) loop
    c := substr(raw,i,1);
    if quoted or c !~ '[[:space:]]' then result := result || c; end if;
    if escaped then escaped := false;
    elsif quoted and c = chr(92) then escaped := true;
    elsif c = '"' then quoted := not quoted; end if;
  end loop;
  return result;
end $$;
create function omem_compat.json_extract(doc text, path text) returns text
language sql immutable as $$ select omem_compat.json_scalar(doc::jsonb #> omem_compat.json_path(path)) $$;
create function omem_compat.json_numeric(doc text, path text) returns numeric
language sql immutable strict as $$
  select case jsonb_typeof(value) when 'number' then value::text::numeric
    when 'boolean' then case when value='true'::jsonb then 1 else 0 end else null end
  from (select doc::jsonb #> omem_compat.json_path(path) value) v
$$;
-- SQLite's JSON functions return minified text; jsonb's text form puts a space
-- after every ',' and ':'. In jsonb output those separators are the only
-- whitespace outside strings, and strings escape every '"', so splitting into
-- string and non-string runs is exact. Member order stays jsonb's.
create function omem_compat.json_minify(value jsonb) returns text
language sql immutable strict as $$
  select coalesce(string_agg(case when m[1] is not null then m[1] else replace(replace(m[2], ', ', ','), ': ', ':') end, '' order by n), '')
  from regexp_matches(value::text, '("(?:[^"\\]|\\.)*")|([^"]+)', 'g') with ordinality r(m, n)
$$;
-- SQLite's json(x): the same JSON, minified, its members in their own order (jsonb sorts the keys
-- and json_minify above keeps that order). The json type checks the text and keeps it as written;
-- outside strings JSON allows only space, tab, CR and LF as whitespace.
create function omem_compat.json(doc text) returns text
language sql immutable strict as $$
  select coalesce(string_agg(case when m[1] is not null then m[1] else regexp_replace(m[2], '[ \t\r\n]+', '', 'g') end, '' order by n), '')
  from regexp_matches((doc::json)::text, '("(?:[^"\\]|\\.)*")|([^"]+)', 'g') with ordinality r(m, n)
$$;
create function omem_compat.json_value(doc text, path text) returns jsonb
language sql immutable strict as $$
 select case jsonb_typeof(value) when 'boolean' then to_jsonb(case when value='true'::jsonb then 1 else 0 end) else value end
 from (select doc::jsonb #> omem_compat.json_path(path) value) v
$$;
-- DISTINCT aggregation in PostgreSQL sorts its input. SQLite retains the first
-- occurrence; group after aggregation and restore that ordinal explicitly.
create function omem_compat.json_distinct_array(values_arg jsonb) returns jsonb
language sql immutable strict as $$
 select coalesce(jsonb_agg(value order by first_at),'[]'::jsonb) from
   (select value,min(ordinality) first_at from jsonb_array_elements(values_arg) with ordinality group by value) d
$$;
create function omem_compat.json_kind(value jsonb) returns text
language sql immutable as $$
  select case jsonb_typeof(value) when 'string' then 'text' when 'boolean' then value::text
    when 'number' then case when value::text ~ '^-?[0-9]+$' then 'integer' else 'real' end else jsonb_typeof(value) end
$$;
create function omem_compat.json_type(doc text, path text default '$') returns text
language sql immutable as $$ select omem_compat.json_kind(doc::jsonb #> omem_compat.json_path(path)) $$;
create function omem_compat.json_valid(doc text) returns integer
language plpgsql immutable as $$
begin
  if doc is null then return null; end if;
  perform doc::jsonb; return 1;
exception when data_exception then return 0;
end $$;
create function omem_compat.json_array_length(doc text, path text default '$') returns bigint
language sql immutable strict as $$
  select case when value is null then null when jsonb_typeof(value)='array' then jsonb_array_length(value) else 0 end
  from (select doc::jsonb #> omem_compat.json_path(path) value) v
$$;
-- One SELECT in a non-strict SQL function, so the planner inlines it into the calling query: a
-- plpgsql loop costs several times as much per element.
-- A NULL document or path gives no rows, as the strict version did.
create function omem_compat.json_each(doc text, path_arg text default '$')
returns table(key text, value text, type text, atom text, id bigint, parent bigint, fullkey text, path text)
language sql immutable as $$
  select e.k, omem_compat.json_scalar(e.v), omem_compat.json_kind(e.v),
    case when jsonb_typeof(e.v) in ('array','object') then null else omem_compat.json_scalar(e.v) end,
    e.n, null::bigint,
    path_arg || case when e.k is null then '' when e.arr then '['||e.k||']' else '.'||e.k end, path_arg
  -- OFFSET 0 keeps this a subquery of its own: the document is parsed once, not once per reference to d.
  from (select doc::jsonb #> omem_compat.json_path(path_arg) d offset 0) s
  cross join lateral (
    select o.key k, o.value v, false arr, o.n from jsonb_each(case when jsonb_typeof(s.d)='object' then s.d else '{}'::jsonb end) with ordinality o(key,value,n)
    union all
    select (a.n-1)::text, a.value, true, a.n from jsonb_array_elements(case when jsonb_typeof(s.d)='array' then s.d else '[]'::jsonb end) with ordinality a(value,n)
    union all
    select null::text, s.d, false, 1::bigint where jsonb_typeof(s.d) not in ('array','object')
  ) e
$$;
-- Only a numeric column gives the extracted value numeric affinity. Against a
-- constant or an expression even numeric-looking strings sort above numbers.
create function omem_compat.json_compare(doc jsonb, path_arg text, rhs anyelement, op text, numeric_affinity boolean) returns boolean
language plpgsql immutable as $$
declare value jsonb; comparison integer; n numeric;
begin
  value := doc #> omem_compat.json_path(path_arg);
  if value is null or value='null'::jsonb or rhs is null then return null; end if;
  if numeric_affinity and jsonb_typeof(value)='string' and
      (value #>> '{}') ~ '^[[:space:]]*[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?[[:space:]]*$' then
    n := (value #>> '{}')::numeric;
  elsif jsonb_typeof(value) in ('string','array','object') then comparison := 1;
  else
    n := case value when 'true'::jsonb then 1 when 'false'::jsonb then 0 else (value #>> '{}')::numeric end;
  end if;
  if comparison is null then comparison := case when n<rhs then -1 when n>rhs then 1 else 0 end; end if;
  return case op when '=' then comparison=0 when '!=' then comparison<>0 when '<>' then comparison<>0
    when '<' then comparison<0 when '>' then comparison>0 when '<=' then comparison<=0 when '>=' then comparison>=0 end;
end $$;
create function omem_compat.json_compare(doc text, path_arg text, rhs anyelement, op text, numeric_affinity boolean) returns boolean
language sql immutable as $$ select omem_compat.json_compare(doc::jsonb, path_arg, rhs, op, numeric_affinity) $$;
create function omem_compat.json_compare(doc text, path_arg text, rhs numeric, op text) returns boolean
language sql immutable as $$ select omem_compat.json_compare(doc::jsonb, path_arg, rhs, op, false) $$;
create function omem_compat.json_compare(doc text, path_arg text, rhs double precision, op text) returns boolean
language sql immutable as $$ select omem_compat.json_compare(doc::jsonb, path_arg, rhs, op, false) $$;
create function omem_compat.json_compare(doc text, path_arg text, rhs bigint, op text) returns boolean
language sql immutable as $$ select omem_compat.json_compare(doc, path_arg, rhs::numeric, op) $$;
create function omem_compat.json_compare(doc text, path_arg text, rhs integer, op text) returns boolean
language sql immutable as $$ select omem_compat.json_compare(doc, path_arg, rhs::numeric, op) $$;
-- Against a TEXT column SQLite applies text affinity to json_extract's value: a JSON number compares as its
-- text, strings compare bytewise (BINARY), objects and arrays as their JSON text.
create function omem_compat.json_compare(doc text, path_arg text, rhs text, op text) returns boolean
language plpgsql immutable as $$
declare value text := omem_compat.json_extract(doc,path_arg) collate "C"; other text := rhs collate "C";
begin
  if value is null or rhs is null then return null; end if;
  if jsonb_typeof(doc::jsonb #> omem_compat.json_path(path_arg)) in ('array','object') then value := omem_compat.json_text(doc,path_arg) collate "C"; end if;
  return case op when '=' then value=other when '!=' then value<>other when '<>' then value<>other
    when '<' then value<other when '>' then value>other when '<=' then value<=other when '>=' then value>=other end;
end $$;
-- SQLite's truth value of a non-boolean operand in a condition: NULL stays NULL, a number is true unless 0,
-- text counts by its leading number ('2x' and ' 1' are true, 'abc' and '' are false).
create function omem_compat.truth(value_arg text) returns boolean
language sql immutable as $$
  select case when value_arg is null then null
    else coalesce(substring(value_arg from '^[[:space:]]*([+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)')::numeric <> 0, false) end
$$;
create function omem_compat.truth(value_arg numeric) returns boolean
language sql immutable as $$ select value_arg <> 0 $$;
create function omem_compat.truth(value_arg double precision) returns boolean
language sql immutable as $$ select value_arg <> 0 $$;
create function omem_compat.truth(value_arg bigint) returns boolean
language sql immutable as $$ select value_arg <> 0 $$;
create function omem_compat.truth(value_arg integer) returns boolean
language sql immutable as $$ select value_arg <> 0 $$;
create function omem_compat.truth(value_arg boolean) returns boolean
language sql immutable as $$ select value_arg $$;
-- SQLite's numeric value of an aggregate or rounding input: text counts by its leading number, other text is 0.
-- Numbers keep their type, booleans count as 1 / 0 (a comparison inside sum()).
create function omem_compat.num(value_arg text) returns numeric
language sql immutable as $$
  select case when value_arg is null then null
    else coalesce(substring(value_arg from '^[[:space:]]*([+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)')::numeric, 0) end
$$;
create function omem_compat.num(value_arg numeric) returns numeric
language sql immutable as $$ select value_arg $$;
create function omem_compat.num(value_arg double precision) returns double precision
language sql immutable as $$ select value_arg $$;
create function omem_compat.num(value_arg bigint) returns bigint
language sql immutable as $$ select value_arg $$;
create function omem_compat.num(value_arg integer) returns integer
language sql immutable as $$ select value_arg $$;
create function omem_compat.num(value_arg boolean) returns integer
language sql immutable as $$ select value_arg::integer $$;
create function omem_compat.json_patch(target jsonb, patch jsonb) returns jsonb
language plpgsql immutable as $$
declare entry record; result jsonb;
begin
  if jsonb_typeof(patch) <> 'object' then return patch; end if;
  result := case when jsonb_typeof(target)='object' then target else '{}'::jsonb end;
  for entry in select * from jsonb_each(patch) loop
    if entry.value='null'::jsonb then result := result - entry.key;
    else result := jsonb_set(result,array[entry.key],omem_compat.json_patch(result->entry.key,entry.value),true); end if;
  end loop;
  return result;
end $$;
create function omem_compat.json_insert(target jsonb, path text[], value jsonb) returns jsonb
language sql immutable as $$ select case when target #> path is null then jsonb_set(target,path,value,true) else target end $$;
create function omem_compat.json_write(target jsonb, path text[], value jsonb, mode text) returns jsonb
language plpgsql immutable strict as $$
declare key text := path[1]; child jsonb; n integer; size integer; changed jsonb;
begin
  if cardinality(path)=0 then return case when mode='insert' then target when mode='remove' then null else value end; end if;
  if jsonb_typeof(target)='array' then
    size := jsonb_array_length(target);
    if key='#' then n:=size;
    elsif key ~ '^-?[0-9]+$' then n:=key::integer; if n<0 then n:=size+n; end if;
    else return target; end if;
    if n<0 or n>size then return target; end if;
    key:=n::text;
  elsif jsonb_typeof(target)<>'object' then return target;
  end if;
  child := target #> array[key];
  if cardinality(path)=1 then
    if mode='remove' then return target #- array[key]; end if;
    if mode='insert' and child is not null then return target; end if;
    return jsonb_set(target,array[key],value,true);
  end if;
  if child is null then
    if mode='remove' then return target; end if;
    child:=case when path[2] ~ '^(?:[0-9]+|#)$' then '[]'::jsonb else '{}'::jsonb end;
  end if;
  changed:=omem_compat.json_write(child,path[2:],value,mode);
  return jsonb_set(target,array[key],changed,true);
end $$;
create function omem_compat.json_mutate(target jsonb, path text, value jsonb, mode text) returns jsonb
language sql immutable strict as $$ select omem_compat.json_write(target,omem_compat.json_path(path),value,mode) $$;

create function omem_compat.table_info(table_name text)
returns table(name text, type text, notnull integer, pk integer)
language sql stable strict as $$
 select a.attname::text,format_type(a.atttypid,a.atttypmod),a.attnotnull::integer,
   (exists(select 1 from pg_index i where i.indrelid=c.oid and i.indisprimary and a.attnum=any(i.indkey)))::integer
 from pg_class c join pg_namespace n on n.oid=c.relnamespace join pg_attribute a on a.attrelid=c.oid
 where n.nspname=current_schema() and c.relname=table_name and a.attnum>0 and not a.attisdropped order by a.attnum
$$;
create function omem_compat.catalogue()
returns table(type text, name text, tbl_name text, rootpage bigint, sql text)
language sql stable as $$
 select case c.relkind when 'r' then 'table' when 'v' then 'view' when 'i' then 'index' end,
 c.relname::text,c.relname::text,0::bigint,null::text from pg_class c join pg_namespace n on n.oid=c.relnamespace
 where n.nspname=current_schema() and c.relkind in ('r','v','i')
$$;
create function omem_compat.glob(pattern text, value text) returns boolean
language plpgsql immutable strict as $$
declare rx text := '^'; c text; pos integer := 1; stop integer; bracket text;
begin
  while pos <= length(pattern) loop
    c := substr(pattern,pos,1);
    if c='*' then rx := rx || '.*';
    elsif c='?' then rx := rx || '.';
    elsif c='[' then
      stop := strpos(substr(pattern,pos+1),']');
      if stop > 0 then
        bracket := substr(pattern,pos,stop+1); rx := rx || bracket; pos := pos+stop;
      else rx := rx || '\['; end if;
    elsif strpos('.^$+(){}|\',c)>0 then rx := rx || '\' || c;
    else rx := rx || c; end if;
    pos := pos+1;
  end loop;
  return value ~ (rx || '$');
end $$;

-- JSON columns are jsonb: these overloads read the stored value directly, without parsing text. The text
-- versions above stay for JSON held in text (parameters, json_each values, columns that stay text). Results
-- are the same as the text versions; only the object member order is jsonb's. No global implicit cast.
create function omem_compat.json_extract(doc jsonb, path text) returns text
language sql immutable as $$ select omem_compat.json_scalar(doc #> omem_compat.json_path(path)) $$;
-- No FROM and not strict: inlined like json_extract. The path is a constant, so walking it twice costs little.
create function omem_compat.json_numeric(doc jsonb, path text) returns numeric
language sql immutable as $$
  select case jsonb_typeof(doc #> omem_compat.json_path(path)) when 'number' then (doc #> omem_compat.json_path(path))::text::numeric
    when 'boolean' then case when doc #> omem_compat.json_path(path) = 'true'::jsonb then 1 else 0 end else null end
$$;
create function omem_compat.json_value(doc jsonb, path text) returns jsonb
language sql immutable as $$
  select case jsonb_typeof(doc #> omem_compat.json_path(path))
    -- Constants rather than to_jsonb: to_jsonb is only stable, and that would stop the inlining.
    when 'boolean' then case when doc #> omem_compat.json_path(path) = 'true'::jsonb then '1'::jsonb else '0'::jsonb end
    else doc #> omem_compat.json_path(path) end
$$;
create function omem_compat.json_type(doc jsonb, path text default '$') returns text
language sql immutable as $$ select omem_compat.json_kind(doc #> omem_compat.json_path(path)) $$;
create function omem_compat.json_valid(doc jsonb) returns integer
language sql immutable as $$ select case when doc is null then null else 1 end $$;
create function omem_compat.json_array_length(doc jsonb, path text default '$') returns bigint
language sql immutable as $$
  select case when doc #> omem_compat.json_path(path) is null then null
    when jsonb_typeof(doc #> omem_compat.json_path(path)) = 'array' then jsonb_array_length(doc #> omem_compat.json_path(path)) else 0 end
$$;
create function omem_compat.json_each(doc jsonb, path_arg text default '$')
returns table(key text, value text, type text, atom text, id bigint, parent bigint, fullkey text, path text)
language sql immutable as $$
  select e.k, omem_compat.json_scalar(e.v), omem_compat.json_kind(e.v),
    case when jsonb_typeof(e.v) in ('array','object') then null else omem_compat.json_scalar(e.v) end,
    e.n, null::bigint,
    path_arg || case when e.k is null then '' when e.arr then '['||e.k||']' else '.'||e.k end, path_arg
  from (select doc #> omem_compat.json_path(path_arg) d offset 0) s
  cross join lateral (
    select o.key k, o.value v, false arr, o.n from jsonb_each(case when jsonb_typeof(s.d)='object' then s.d else '{}'::jsonb end) with ordinality o(key,value,n)
    union all
    select (a.n-1)::text, a.value, true, a.n from jsonb_array_elements(case when jsonb_typeof(s.d)='array' then s.d else '[]'::jsonb end) with ordinality a(value,n)
    union all
    select null::text, s.d, false, 1::bigint where jsonb_typeof(s.d) not in ('array','object')
  ) e
$$;
-- json_each with each value also as jsonb (jvalue). The translation reads a JSON function's document from it
-- when the document is a json_each value: json_extract(h.value, …) would print the element and parse it again.
create function omem_compat.json_each_j(doc jsonb, path_arg text default '$')
returns table(key text, value text, type text, atom text, id bigint, parent bigint, fullkey text, path text, jvalue jsonb)
language sql immutable as $$
  select e.k, omem_compat.json_scalar(e.v), omem_compat.json_kind(e.v),
    case when jsonb_typeof(e.v) in ('array','object') then null else omem_compat.json_scalar(e.v) end,
    e.n, null::bigint,
    path_arg || case when e.k is null then '' when e.arr then '['||e.k||']' else '.'||e.k end, path_arg, e.v
  from (select doc #> omem_compat.json_path(path_arg) d offset 0) s
  cross join lateral (
    select o.key k, o.value v, false arr, o.n from jsonb_each(case when jsonb_typeof(s.d)='object' then s.d else '{}'::jsonb end) with ordinality o(key,value,n)
    union all
    select (a.n-1)::text, a.value, true, a.n from jsonb_array_elements(case when jsonb_typeof(s.d)='array' then s.d else '[]'::jsonb end) with ordinality a(value,n)
    union all
    select null::text, s.d, false, 1::bigint where jsonb_typeof(s.d) not in ('array','object')
  ) e
$$;
create function omem_compat.json_each_j(doc text, path_arg text default '$')
returns table(key text, value text, type text, atom text, id bigint, parent bigint, fullkey text, path text, jvalue jsonb)
language sql immutable as $$ select * from omem_compat.json_each_j(doc::jsonb, path_arg) $$;
-- An array column needs only the array branch. Inlining lets PostgreSQL skip unused outputs.
create function omem_compat.json_each_array(doc jsonb)
returns table(key text, value text, type text, atom text, id bigint, parent bigint, fullkey text, path text, jvalue jsonb)
language sql immutable as $$
  select (a.n-1)::text, omem_compat.json_scalar(a.v), omem_compat.json_kind(a.v),
    case when jsonb_typeof(a.v) in ('array','object') then null else omem_compat.json_scalar(a.v) end,
    a.n, null::bigint, '$['||(a.n-1)||']', '$'::text, a.v
  from jsonb_array_elements(doc) with ordinality a(v,n)
$$;
-- json(x) of a jsonb column: compact text in jsonb's member order (the text version keeps the written order).
create function omem_compat.json(doc jsonb) returns text
language sql immutable strict as $$ select omem_compat.json_minify(doc) $$;
-- A JSON column passed through a CTE or subquery reaches instr / glob as jsonb when the translation cannot see
-- whose column it is: SQLite searches its JSON text, so search the compact text.
create function omem_compat.instr(haystack jsonb, needle text) returns integer
language sql immutable strict as $$ select strpos(omem_compat.json_minify(haystack), needle) $$;
create function omem_compat.glob(pattern text, value jsonb) returns boolean
language sql immutable strict as $$ select omem_compat.glob(pattern, omem_compat.json_minify(value)) $$;
-- The translation gives a JSON column's compact text through json_minify. Should a column it takes for jsonb
-- hold text after all (a CTE passing a value through), the text keeps its own member order.
create function omem_compat.json_minify(value text) returns text
language sql immutable strict as $$ select omem_compat.json(value) $$;
create function omem_compat.json_text(doc jsonb, path_arg text, entry_key text default null, field_arg text default null) returns text
language sql immutable as $$ select omem_compat.json_text(doc::text, path_arg, entry_key, field_arg) $$;
create function omem_compat.json_compare(doc jsonb, path_arg text, rhs numeric, op text) returns boolean
language sql immutable as $$ select omem_compat.json_compare(doc::text, path_arg, rhs, op) $$;
create function omem_compat.json_compare(doc jsonb, path_arg text, rhs double precision, op text) returns boolean
language sql immutable as $$ select omem_compat.json_compare(doc::text, path_arg, rhs, op) $$;
create function omem_compat.json_compare(doc jsonb, path_arg text, rhs bigint, op text) returns boolean
language sql immutable as $$ select omem_compat.json_compare(doc::text, path_arg, rhs::numeric, op) $$;
create function omem_compat.json_compare(doc jsonb, path_arg text, rhs integer, op text) returns boolean
language sql immutable as $$ select omem_compat.json_compare(doc::text, path_arg, rhs::numeric, op) $$;
create function omem_compat.json_compare(doc jsonb, path_arg text, rhs text, op text) returns boolean
language sql immutable as $$ select omem_compat.json_compare(doc::text, path_arg, rhs, op) $$;

-- SQLite storage type names. JSON text loses its original scalar type at the view boundary.
create function omem_compat.typeof(value anyelement) returns text
language sql immutable as $$ select case
 when value is null then 'null'
 when pg_typeof(value)::text in ('smallint','integer','bigint','boolean') then 'integer'
 when pg_typeof(value)::text in ('real','double precision','numeric') then 'real'
 when pg_typeof(value)::text='bytea' then 'blob' else 'text' end $$;

-- Unicode classes expanded from ECMAScript Script=Han / P / whitespace; no locale classes.
create function omem_compat.miss_knowledge_query(value text) returns integer
language sql immutable strict as $$
 with trimmed as (select btrim(value,E'\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff') collate "C" q)
 select ((length(q)>=4 or q ~* E'^(?=.*[a-z])(?=.*[0-9])[a-z0-9]{3}$')
 and q !~ E'^[0-9\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028-\u2029\u202f\u205f\u3000\ufeff!-#%-*,-/:-;?-@[-\\]_{}¡§«¶-·»¿;·՚-՟։-֊־׀׃׆׳-״؉-؊،-؍؛؝-؟٪-٭۔܀-܍߷-߹࠰-࠾࡞।-॥॰৽੶૰౷಄෴๏๚-๛༄-༒༔༺-༽྅࿐-࿔࿙-࿚၊-၏჻፠-፨᐀᙮᚛-᚜᛫-᛭᜵-᜶។-៖៘-៚᠀-᠊᥄-᥅᨞-᨟᪠-᪦᪨-᪭᭎-᭏᭚-᭠᭽-᭿᯼-᯿᰻-᰿᱾-᱿᳀-᳇᳓‐-‧‰-⁃⁅-⁑⁓-⁞⁽-⁾₍-₎⌈-⌋〈-〉❨-❵⟅-⟆⟦-⟯⦃-⦘⧘-⧛⧼-⧽⳹-⳼⳾-⳿⵰⸀-⸮⸰-⹏⹒-⹝、-〃〈-】〔-〟〰〽゠・꓾-꓿꘍-꘏꙳꙾꛲-꛷꡴-꡷꣎-꣏꣸-꣺꣼꤮-꤯꥟꧁-꧍꧞-꧟꩜-꩟꫞-꫟꫰-꫱꯫﴾-﴿︐-︙︰-﹒﹔-﹡﹣﹨﹪-﹫！-＃％-＊，-／：-；？-＠［-］＿｛｝｟-･𐄀-𐄂𐎟𐏐𐕯𐡗𐤟𐤿𐩐-𐩘𐩿𐫰-𐫶𐬹-𐬿𐮙-𐮜𐵮𐺭𐻐𐽕-𐽙𐾆-𐾉𑁇-𑁍𑂻-𑂼𑂾-𑃁𑅀-𑅃𑅴-𑅵𑇅-𑇈𑇍𑇛𑇝-𑇟𑈸-𑈽𑊩𑏔-𑏕𑏗-𑏘𑑋-𑑏𑑚-𑑛𑑝𑓆𑗁-𑗗𑙁-𑙃𑙠-𑙬𑚹𑜼-𑜾𑠻𑥄-𑥆𑧢𑨿-𑩆𑪚-𑪜𑪞-𑪢𑬀-𑬉𑯡𑱁-𑱅𑱰-𑱱𑻷-𑻸𑽃-𑽏𑿿𒑰-𒑴𒿱-𒿲𖩮-𖩯𖫵𖬷-𖬻𖭄𖵭-𖵯𖺗-𖺚𖿢𛲟𝪇-𝪋𞗿𞥞-𞥟]+$'
 and not (q !~ E'[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028-\u2029\u202f\u205f\u3000\ufeff⺀-⺙⺛-⻳⼀-⿕々〇〡-〩〸-〻㐀-䶿一-鿿豈-舘並-龎𖿢-𖿣𖿰-𖿶𠀀-𪛟𪜀-𫠝𫠠-𬺭𬺰-𮯠𮯰-𮹝丽-𪘀𰀀-𱍊𱍐-𳑹]' and ((length(q)>=7 and q ~* E'^[a-f0-9]+$' and q ~ E'[0-9]') or q ~ E'[0-9]{5,}'))
 and q !~* E'^(?:(?:id|uid|订单号|编号)[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028-\u2029\u202f\u205f\u3000\ufeff]*[:：=]?[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028-\u2029\u202f\u205f\u3000\ufeff]*[a-z0-9_-]*[0-9][a-z0-9_-]*|(?=.*[0-9])[a-z0-9]+(?:[-_][a-z0-9]+)+)$'
 and q !~* E'^(?:src|msg|mem|run):[^\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028-\u2029\u202f\u205f\u3000\ufeff]+$'
 and q !~* E'(?<![A-Za-z0-9_])[0-9a-f]{8}-[0-9a-f-]{27,}(?![A-Za-z0-9_])'
 and q !~* E'(?:找|查|搜|定位).{0,8}(?:那条|这条|某条|原始).{0,8}(?:消息|聊天|文件)|^(?:找|查|搜|定位).{0,4}具体(?:消息|聊天|文件)$|(?:消息|文件)(?:编号|id)[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028-\u2029\u202f\u205f\u3000\ufeff]*[:：=]?[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028-\u2029\u202f\u205f\u3000\ufeff]*[a-z0-9_-]*[0-9][a-z0-9_-]*|(?<![A-Za-z0-9_])(?:message|file)[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028-\u2029\u202f\u205f\u3000\ufeff]+id(?![A-Za-z0-9_])[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028-\u2029\u202f\u205f\u3000\ufeff]*[:：=]?[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028-\u2029\u202f\u205f\u3000\ufeff]*[a-z0-9_-]*[0-9][a-z0-9_-]*|(?<![A-Za-z0-9_])(?:message|file)[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028-\u2029\u202f\u205f\u3000\ufeff]+name(?![A-Za-z0-9_])[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028-\u2029\u202f\u205f\u3000\ufeff]+[^\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028-\u2029\u202f\u205f\u3000\ufeff]+'
 and q !~* E'^(?:(?:找|查找|搜索|搜|打开|定位)[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028-\u2029\u202f\u205f\u3000\ufeff]*)?[/\\\\]?(?:[A-Za-z0-9_一-鿿.:~-]+[/\\\\])*[A-Za-z0-9_一-鿿.-]+\\.(?:md|txt|pdf|docx?|xlsx?|pptx?|json|csv|log|png|jpg|ts|js|vue)$'
 )::integer from trimmed
$$;
