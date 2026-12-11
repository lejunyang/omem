-- 由 node scripts/sql-pg-schema.ts 生成；不要手改。先安装 compat.sql、baseline.sql。
begin;
-- PostgreSQL 手写触发器函数源；由 sql-pg-schema.ts 拼入产物。

-- asks_memories_delete
create function omem_compat.asks_memories_delete() returns trigger language plpgsql as $$
begin
  delete from ask_vectors where target_type='memory' and target_id=old.id;
  return null;
end $$;

-- asks_memories_insert
create function omem_compat.asks_memories_insert() returns trigger language plpgsql as $$
begin
  delete from ask_vectors where target_type='memory' and target_id=new.id and ask not in (select value from omem_compat.json_each(new.asks));
  update ask_vectors set space_id=new.space_id where target_type='memory' and target_id=new.id;
  insert into ask_vectors(target_type,target_id,space_id,ask)
          select 'memory',new.id,new.space_id,value from omem_compat.json_each(new.asks) q
          where not exists (select 1 from ask_vectors v where v.target_type='memory' and v.target_id=new.id and v.ask=q.value);
  return null;
end $$;

-- asks_memories_update
create function omem_compat.asks_memories_update() returns trigger language plpgsql as $$
begin
  delete from ask_vectors where target_type='memory' and target_id=new.id and ask not in (select value from omem_compat.json_each(new.asks));
  update ask_vectors set space_id=new.space_id where target_type='memory' and target_id=new.id;
  insert into ask_vectors(target_type,target_id,space_id,ask)
          select 'memory',new.id,new.space_id,value from omem_compat.json_each(new.asks) q
          where not exists (select 1 from ask_vectors v where v.target_type='memory' and v.target_id=new.id and v.ask=q.value);
  return null;
end $$;

-- asks_pages_delete
create function omem_compat.asks_pages_delete() returns trigger language plpgsql as $$
begin
  delete from ask_vectors where target_type='page' and target_id=old.id;
  return null;
end $$;

-- asks_pages_insert
create function omem_compat.asks_pages_insert() returns trigger language plpgsql as $$
begin
  delete from ask_vectors where target_type='page' and target_id=new.id and ask not in (select value from omem_compat.json_each(new.asks));
  update ask_vectors set space_id=new.space_id where target_type='page' and target_id=new.id;
  insert into ask_vectors(target_type,target_id,space_id,ask)
          select 'page',new.id,new.space_id,value from omem_compat.json_each(new.asks) q
          where not exists (select 1 from ask_vectors v where v.target_type='page' and v.target_id=new.id and v.ask=q.value);
  return null;
end $$;

-- asks_pages_update
create function omem_compat.asks_pages_update() returns trigger language plpgsql as $$
begin
  delete from ask_vectors where target_type='page' and target_id=new.id and ask not in (select value from omem_compat.json_each(new.asks));
  update ask_vectors set space_id=new.space_id where target_type='page' and target_id=new.id;
  insert into ask_vectors(target_type,target_id,space_id,ask)
          select 'page',new.id,new.space_id,value from omem_compat.json_each(new.asks) q
          where not exists (select 1 from ask_vectors v where v.target_type='page' and v.target_id=new.id and v.ask=q.value);
  return null;
end $$;

-- change_memory_insert
create function omem_compat.change_memory_insert() returns trigger language plpgsql as $$
begin
  insert into change_log(entity, entity_id, space_id, op, at) values ('memory', new.id, new.space_id, 'upsert', omem_compat.now_ms());
  return null;
end $$;

-- change_memory_update
create function omem_compat.change_memory_update() returns trigger language plpgsql as $$
begin
  insert into change_log(entity, entity_id, space_id, op, at) values ('memory', new.id, new.space_id, 'upsert', omem_compat.now_ms());
  return null;
end $$;

-- change_page_delete
create function omem_compat.change_page_delete() returns trigger language plpgsql as $$
begin
  insert into change_log(entity, entity_id, space_id, op, at) values ('page', old.id, old.space_id, 'delete', omem_compat.now_ms());
  return null;
end $$;

-- change_page_insert
create function omem_compat.change_page_insert() returns trigger language plpgsql as $$
begin
  insert into change_log(entity, entity_id, space_id, op, at) values ('page', new.id, new.space_id, 'upsert', omem_compat.now_ms());
  return null;
end $$;

-- change_page_update
create function omem_compat.change_page_update() returns trigger language plpgsql as $$
begin
  insert into change_log(entity, entity_id, space_id, op, at) values ('page', new.id, new.space_id, 'upsert', omem_compat.now_ms());
  return null;
end $$;

-- change_source_insert
create function omem_compat.change_source_insert() returns trigger language plpgsql as $$
begin
  insert into change_log(entity, entity_id, space_id, op, at) values ('source', new.id, new.space_id, case when new.deleted_at is null then 'upsert' else 'delete' end, omem_compat.now_ms());
  return null;
end $$;

-- change_source_update
create function omem_compat.change_source_update() returns trigger language plpgsql as $$
begin
  insert into change_log(entity, entity_id, space_id, op, at) values ('source', new.id, new.space_id, case when new.deleted_at is null then 'upsert' else 'delete' end, omem_compat.now_ms());
  insert into change_log(entity, entity_id, space_id, op, at) select 'source', old.id, old.space_id, 'delete', omem_compat.now_ms() where old.space_id != new.space_id;
  return null;
end $$;

-- code_task_reassigned
create function omem_compat.code_task_reassigned() returns trigger language plpgsql as $$
begin
  if old.coder_run is not null and old.coder_run is distinct from new.coder_run then
  insert into code_task_run_history(work_id,seq,run_id) values(old.work_id,old.seq,old.coder_run)
       on conflict(work_id,seq,run_id) do nothing;
  end if;
  return null;
end $$;

-- credential_grant_end
create function omem_compat.credential_grant_end() returns trigger language plpgsql as $$
begin
  if new.status in ('done','failed','cancelled') and exists(select 1 from credential_run_grants) then
  delete from credential_run_grants where root=(select root from credential_task_runs where id=new.id)
         and root not in (select root from credential_task_runs where status in ('queued','running'));
  end if;
  return null;
end $$;

-- file_refs_lark_messages_delete
create function omem_compat.file_refs_lark_messages_delete() returns trigger language plpgsql as $$
begin
  delete from stored_file_refs where origin='lark_messages' and ref=old.message_id;
  return null;
end $$;

-- file_refs_lark_messages_insert
create function omem_compat.file_refs_lark_messages_insert() returns trigger language plpgsql as $$
begin
  delete from stored_file_refs where origin='lark_messages' and ref=new.message_id;
  insert into stored_file_refs(origin,ref,name,target) select distinct 'lark_messages',new.message_id,omem_compat.json_text(new.resources,'$',r.key,'file'),coalesce(omem_compat.json_extract(r.value,'$.sourceId'),new.source_id,'') from omem_compat.json_each(new.resources) r where r.type='object' and omem_compat.json_text(new.resources,'$',r.key,'file') is not null and omem_compat.json_text(new.resources,'$',r.key,'file')!='' on conflict do nothing;
  return null;
end $$;

-- file_refs_lark_messages_update
create function omem_compat.file_refs_lark_messages_update() returns trigger language plpgsql as $$
begin
  delete from stored_file_refs where origin='lark_messages' and ref=old.message_id;
  insert into stored_file_refs(origin,ref,name,target) select distinct 'lark_messages',new.message_id,omem_compat.json_text(new.resources,'$',r.key,'file'),coalesce(omem_compat.json_extract(r.value,'$.sourceId'),new.source_id,'') from omem_compat.json_each(new.resources) r where r.type='object' and omem_compat.json_text(new.resources,'$',r.key,'file') is not null and omem_compat.json_text(new.resources,'$',r.key,'file')!='' on conflict do nothing;
  return null;
end $$;

-- file_refs_messages_delete
create function omem_compat.file_refs_messages_delete() returns trigger language plpgsql as $$
begin
  delete from stored_file_refs where origin='messages' and ref=old.id;
  return null;
end $$;

-- file_refs_messages_insert
create function omem_compat.file_refs_messages_insert() returns trigger language plpgsql as $$
begin
  delete from stored_file_refs where origin='messages' and ref=new.id;
  insert into stored_file_refs(origin,ref,name,target) select distinct 'messages',new.id,omem_compat.json_text(new.meta,'$.attachments',a.key,'name'),new.id from omem_compat.json_each(new.meta,'$.attachments') a where new.role='user' and a.type='object' and omem_compat.json_text(new.meta,'$.attachments',a.key,'name') is not null and omem_compat.json_text(new.meta,'$.attachments',a.key,'name')!='' on conflict do nothing;
  return null;
end $$;

-- file_refs_messages_update
create function omem_compat.file_refs_messages_update() returns trigger language plpgsql as $$
begin
  delete from stored_file_refs where origin='messages' and ref=old.id;
  insert into stored_file_refs(origin,ref,name,target) select distinct 'messages',new.id,omem_compat.json_text(new.meta,'$.attachments',a.key,'name'),new.id from omem_compat.json_each(new.meta,'$.attachments') a where new.role='user' and a.type='object' and omem_compat.json_text(new.meta,'$.attachments',a.key,'name') is not null and omem_compat.json_text(new.meta,'$.attachments',a.key,'name')!='' on conflict do nothing;
  return null;
end $$;

-- file_refs_run_events_delete
create function omem_compat.file_refs_run_events_delete() returns trigger language plpgsql as $$
begin
  delete from stored_file_refs where origin='run_events' and ref=old.run_id || ':' || old.seq;
  return null;
end $$;

-- file_refs_run_events_insert
create function omem_compat.file_refs_run_events_insert() returns trigger language plpgsql as $$
begin
  delete from stored_file_refs where origin='run_events' and ref=new.run_id || ':' || new.seq;
  insert into stored_file_refs(origin,ref,name,target) select 'run_events',new.run_id||':'||new.seq,omem_compat.json_text(new.data,'$.name'),new.run_id where new.type='image' and omem_compat.json_text(new.data,'$.name') is not null and omem_compat.json_text(new.data,'$.name')!='' on conflict do nothing;
  return null;
end $$;

-- file_refs_run_events_update
create function omem_compat.file_refs_run_events_update() returns trigger language plpgsql as $$
begin
  delete from stored_file_refs where origin='run_events' and ref=old.run_id || ':' || old.seq;
  insert into stored_file_refs(origin,ref,name,target) select 'run_events',new.run_id||':'||new.seq,omem_compat.json_text(new.data,'$.name'),new.run_id where new.type='image' and omem_compat.json_text(new.data,'$.name') is not null and omem_compat.json_text(new.data,'$.name')!='' on conflict do nothing;
  return null;
end $$;

-- file_refs_sources_delete
create function omem_compat.file_refs_sources_delete() returns trigger language plpgsql as $$
begin
  delete from stored_file_refs where origin='sources' and ref=old.id;
  return null;
end $$;

-- file_refs_sources_insert
create function omem_compat.file_refs_sources_insert() returns trigger language plpgsql as $$
begin
  delete from stored_file_refs where origin='sources' and ref=new.id;
  insert into stored_file_refs(origin,ref,name,target) select 'sources',new.id,omem_compat.json_text(new.meta,'$.original'),new.id where (omem_compat.json_extract(new.meta,'$.originKey') is null or omem_compat.json_extract(new.meta,'$.capturedBy') is null) and omem_compat.json_text(new.meta,'$.original') is not null and omem_compat.json_text(new.meta,'$.original')!='' union select 'sources',new.id,m.value,new.id from omem_compat.json_each(new.meta,'$.media') m where (omem_compat.json_extract(new.meta,'$.originKey') is null or omem_compat.json_extract(new.meta,'$.capturedBy') is null) and m.type='text' and m.value!='' on conflict do nothing;
  return null;
end $$;

-- file_refs_sources_update
create function omem_compat.file_refs_sources_update() returns trigger language plpgsql as $$
begin
  delete from stored_file_refs where origin='sources' and ref=old.id;
  insert into stored_file_refs(origin,ref,name,target) select 'sources',new.id,omem_compat.json_text(new.meta,'$.original'),new.id where (omem_compat.json_extract(new.meta,'$.originKey') is null or omem_compat.json_extract(new.meta,'$.capturedBy') is null) and omem_compat.json_text(new.meta,'$.original') is not null and omem_compat.json_text(new.meta,'$.original')!='' union select 'sources',new.id,m.value,new.id from omem_compat.json_each(new.meta,'$.media') m where (omem_compat.json_extract(new.meta,'$.originKey') is null or omem_compat.json_extract(new.meta,'$.capturedBy') is null) and m.type='text' and m.value!='' on conflict do nothing;
  return null;
end $$;

-- mock_revisions_trim
create function omem_compat.mock_revisions_trim() returns trigger language plpgsql as $$
begin
  delete from mock_set_revisions where set_id=new.set_id and revision <=
       (select max(revision)-50 from mock_set_revisions where set_id=new.set_id);
  return null;
end $$;

-- mock_sites_insert
create function omem_compat.mock_sites_insert() returns trigger language plpgsql as $$
begin
  if new.status='active' then
  insert into mock_set_sites(set_id,host_pattern,path_prefix) select new.id, omem_compat.json_extract((value)::text,'$.host'), coalesce(omem_compat.json_extract((value)::text,'$.pathPrefix'),'/') from omem_compat.json_each(new.sites);
  end if;
  return null;
end $$;

-- mock_sites_update
create function omem_compat.mock_sites_update() returns trigger language plpgsql as $$
begin
  delete from mock_set_sites where set_id=new.id;
  insert into mock_set_sites(set_id,host_pattern,path_prefix) select new.id, omem_compat.json_extract((value)::text,'$.host'), coalesce(omem_compat.json_extract((value)::text,'$.pathPrefix'),'/') from omem_compat.json_each(new.sites)
       where new.status='active';
  return null;
end $$;

-- pages_created_at
create function omem_compat.pages_created_at() returns trigger language plpgsql as $$
begin
  if new.created_at is null then
  update pages set created_at = new.updated_at where id = new.id;
  end if;
  return null;
end $$;

-- search_log_seen
create function omem_compat.search_log_seen() returns trigger language plpgsql as $$
begin
  insert   into search_seen(ref, space_id, first_at)
       select distinct omem_compat.json_extract(jvalue, '$.ref'), omem_compat.json_extract(jvalue, '$.space'), new.at from omem_compat.json_each_j(new.results)
       where omem_compat.json_extract(jvalue, '$.space') is not null on conflict do nothing;
  return null;
end $$;

-- situation_human_insert
create function omem_compat.situation_human_insert() returns trigger language plpgsql set TimeZone=0 as $$
begin
  if new.sender_kind in ('owner','user') then
  update situation_instances set quiet_until=to_char((to_timestamp((new.create_ms/1000.0)::double precision) + ('+' ||
       (select omem_compat.json_extract(settings,'$.knobs.quietDays') from listen_contexts where id=context_id) || ' days')::interval) at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
       where chat_id=new.chat_id and status='active' and (quiet_until is null or quiet_until < to_char((to_timestamp((new.create_ms/1000.0)::double precision) + ('+' ||
       (select omem_compat.json_extract(settings,'$.knobs.quietDays') from listen_contexts where id=context_id) || ' days')::interval) at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  end if;
  return null;
end $$;

-- situation_item_change
create function omem_compat.situation_item_change() returns trigger language plpgsql as $$
begin
  insert into situation_feedback(instance_id,run_id,actor,text)
      select id,new.run_id,new.origin,new.summary || coalesce('；'||new.detail,'') || coalesce('；'||new.risk,'') || coalesce('；'||new.next,'')
      from situation_instances where item_id=new.item_id and status='active';
  return null;
end $$;

-- situation_item_change_added
create function omem_compat.situation_item_change_added() returns trigger language plpgsql as $$
begin
  if new.added is distinct from old.added then
  insert into situation_feedback(instance_id,run_id,actor,text)
      select id,omem_compat.json_extract(new.added,'$[#-1].runId'),omem_compat.json_extract(new.added,'$[#-1].origin'),new.summary || coalesce('；'||new.detail,'') || coalesce('；'||new.risk,'') || coalesce('；'||new.next,'')
      from situation_instances where item_id=new.item_id and status='active' and omem_compat.json_array_length(new.added)>0;
  end if;
  return null;
end $$;

-- situation_item_event
create function omem_compat.situation_item_event() returns trigger language plpgsql as $$
begin
  insert into situation_feedback(instance_id,run_id,actor,text)
      select id,new.run_id,new.actor,new.text from situation_instances where item_id=new.item_id and status='active' and length(new.text)>0;
  return null;
end $$;

-- sources_attention_timestamp
create function omem_compat.sources_attention_timestamp() returns trigger language plpgsql as $$
begin
  if (old.attention is distinct from new.attention or old.attention_by is distinct from new.attention_by) and old.attention_at is not distinct from new.attention_at then
  update sources set attention_at = (case when array_position(array[omem_compat.now_ms(), to_char((omem_compat.time_input(( coalesce(old.attention_at, '1970-01-01'))::text) + interval '+0.001 seconds') at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')],null) is not null then null else greatest(omem_compat.now_ms(), to_char((omem_compat.time_input(( coalesce(old.attention_at, '1970-01-01'))::text) + interval '+0.001 seconds') at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) end),
       attention_reason = '', attention_run = null where id = new.id;
  end if;
  return null;
end $$;

-- vector_log_delete
create function omem_compat.vector_log_delete() returns trigger language plpgsql as $$
begin
  if old.embedding is not null then
  insert into vector_log(space_id, chunk_id) values (old.space_id, old.id);
  end if;
  return null;
end $$;

-- vector_log_insert
create function omem_compat.vector_log_insert() returns trigger language plpgsql as $$
begin
  if new.embedding is not null then
  insert into vector_log(space_id, chunk_id) values (new.space_id, new.id);
  end if;
  return null;
end $$;

-- vector_log_update
create function omem_compat.vector_log_update() returns trigger language plpgsql as $$
begin
  if (old.embedding is not null or new.embedding is not null)
      and not (old.embedding is not null and new.embedding is not null and old.space_id = new.space_id
               and substr(old.embedding, 1, 4) != decode('4F563801','hex') and substr(new.embedding, 1, 4) = decode('4F563801','hex')) then
  insert into vector_log(space_id, chunk_id) values (old.space_id, old.id);
  insert into vector_log(space_id, chunk_id) select new.space_id, new.id where new.space_id != old.space_id;
  end if;
  return null;
end $$;

create function omem_compat.archive_rules_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update archive_rules set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.archive_rules_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update archive_rules set sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.asks_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update asks set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.asks_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update asks set sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.attention_rules_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update attention_rules set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.attention_rules_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update attention_rules set sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.chat_settings_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update chat_settings set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.chat_settings_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update chat_settings set sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.code_tasks_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.id::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update code_tasks set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where id = new.id;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.code_tasks_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.id::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update code_tasks set sync_updated_at = omem_compat.now_ms() where id = new.id;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.digest_done_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update digest_done set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.digest_done_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update digest_done set sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.item_checks_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update item_checks set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.item_checks_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update item_checks set sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.item_events_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.id::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update item_events set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where id = new.id;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.item_events_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.id::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update item_events set sync_updated_at = omem_compat.now_ms() where id = new.id;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.item_materials_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.id::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update item_materials set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where id = new.id;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.item_materials_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.id::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update item_materials set sync_updated_at = omem_compat.now_ms() where id = new.id;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.item_update_proposals_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update item_update_proposals set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.item_update_proposals_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update item_update_proposals set sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.lark_messages_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update lark_messages set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.lark_messages_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update lark_messages set sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.memory_recalls_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.id::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update memory_recalls set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where id = new.id;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.memory_recalls_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.id::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update memory_recalls set sync_updated_at = omem_compat.now_ms() where id = new.id;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.profile_proposals_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update profile_proposals set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.profile_proposals_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update profile_proposals set sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.review_findings_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.id::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update review_findings set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where id = new.id;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.review_findings_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.id::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update review_findings set sync_updated_at = omem_compat.now_ms() where id = new.id;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.reviews_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update reviews set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.reviews_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update reviews set sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.rule_firings_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.id::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update rule_firings set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where id = new.id;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.rule_firings_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.id::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update rule_firings set sync_updated_at = omem_compat.now_ms() where id = new.id;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.source_locations_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update source_locations set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.source_locations_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update source_locations set sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.source_moves_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.id::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update source_moves set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where id = new.id;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.source_moves_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.id::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update source_moves set sync_updated_at = omem_compat.now_ms() where id = new.id;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.source_notes_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.id::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update source_notes set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where id = new.id;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.source_notes_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.id::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update source_notes set sync_updated_at = omem_compat.now_ms() where id = new.id;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.source_routes_sync_insert() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = '' then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update source_routes set sync_key = omem_compat.sync_key(), sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create function omem_compat.source_routes_sync_update() returns trigger language plpgsql as $$
declare previous text; token text := TG_RELID::text || ':' || TG_NAME || ':' || new.rowid::text;
begin
  if new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at then
    previous := coalesce(nullif(current_setting('omem_compat.trigger_stack',true),''),'[]');
    if previous::jsonb ? token then return null; end if;
    perform set_config('omem_compat.trigger_stack',(previous::jsonb || to_jsonb(token))::text,true);
    update source_routes set sync_updated_at = omem_compat.now_ms() where rowid = new.rowid;
    perform set_config('omem_compat.trigger_stack',previous,true);
  end if;
  return null;
end $$;

create trigger archive_rules_sync_insert after insert on archive_rules for each row execute function omem_compat.archive_rules_sync_insert();

create trigger archive_rules_sync_update after update on archive_rules for each row execute function omem_compat.archive_rules_sync_update();

create trigger asks_memories_delete after delete on memories for each row execute function omem_compat.asks_memories_delete();

create trigger asks_memories_insert after insert on memories for each row execute function omem_compat.asks_memories_insert();

create trigger asks_memories_update after update of asks,space_id on memories for each row execute function omem_compat.asks_memories_update();

create trigger asks_pages_delete after delete on pages for each row execute function omem_compat.asks_pages_delete();

create trigger asks_pages_insert after insert on pages for each row execute function omem_compat.asks_pages_insert();

create trigger asks_pages_update after update of asks,space_id on pages for each row execute function omem_compat.asks_pages_update();

create trigger asks_sync_insert after insert on asks for each row execute function omem_compat.asks_sync_insert();

create trigger asks_sync_update after update on asks for each row execute function omem_compat.asks_sync_update();

create trigger attention_rules_sync_insert after insert on attention_rules for each row execute function omem_compat.attention_rules_sync_insert();

create trigger attention_rules_sync_update after update on attention_rules for each row execute function omem_compat.attention_rules_sync_update();

create trigger change_memory_insert after insert on memories for each row execute function omem_compat.change_memory_insert();

create trigger change_memory_update after update of content, status on memories for each row execute function omem_compat.change_memory_update();

create trigger change_page_delete after delete on pages for each row execute function omem_compat.change_page_delete();

create trigger change_page_insert after insert on pages for each row execute function omem_compat.change_page_insert();

create trigger change_page_update after update of hash, title on pages for each row execute function omem_compat.change_page_update();

create trigger change_source_insert after insert on sources for each row execute function omem_compat.change_source_insert();

create trigger change_source_update after update of hash, title, deleted_at, space_id on sources for each row execute function omem_compat.change_source_update();

create trigger chat_settings_sync_insert after insert on chat_settings for each row execute function omem_compat.chat_settings_sync_insert();

create trigger chat_settings_sync_update after update on chat_settings for each row execute function omem_compat.chat_settings_sync_update();

create trigger code_task_reassigned after update of coder_run on code_tasks for each row execute function omem_compat.code_task_reassigned();

create trigger code_tasks_sync_insert after insert on code_tasks for each row execute function omem_compat.code_tasks_sync_insert();

create trigger code_tasks_sync_update after update on code_tasks for each row execute function omem_compat.code_tasks_sync_update();

create trigger credential_grant_end after update of status on runs for each row execute function omem_compat.credential_grant_end();

create trigger digest_done_sync_insert after insert on digest_done for each row execute function omem_compat.digest_done_sync_insert();

create trigger digest_done_sync_update after update on digest_done for each row execute function omem_compat.digest_done_sync_update();

create trigger file_refs_lark_messages_delete after delete on lark_messages for each row execute function omem_compat.file_refs_lark_messages_delete();

create trigger file_refs_lark_messages_insert after insert on lark_messages for each row execute function omem_compat.file_refs_lark_messages_insert();

create trigger file_refs_lark_messages_update after update of message_id,resources,source_id on lark_messages for each row execute function omem_compat.file_refs_lark_messages_update();

create trigger file_refs_messages_delete after delete on messages for each row execute function omem_compat.file_refs_messages_delete();

create trigger file_refs_messages_insert after insert on messages for each row execute function omem_compat.file_refs_messages_insert();

create trigger file_refs_messages_update after update of id,role,meta on messages for each row execute function omem_compat.file_refs_messages_update();

create trigger file_refs_run_events_delete after delete on run_events for each row execute function omem_compat.file_refs_run_events_delete();

create trigger file_refs_run_events_insert after insert on run_events for each row execute function omem_compat.file_refs_run_events_insert();

create trigger file_refs_run_events_update after update of run_id,seq,type,data on run_events for each row execute function omem_compat.file_refs_run_events_update();

create trigger file_refs_sources_delete after delete on sources for each row execute function omem_compat.file_refs_sources_delete();

create trigger file_refs_sources_insert after insert on sources for each row execute function omem_compat.file_refs_sources_insert();

create trigger file_refs_sources_update after update of id,meta,deleted_at on sources for each row execute function omem_compat.file_refs_sources_update();

create trigger item_checks_sync_insert after insert on item_checks for each row execute function omem_compat.item_checks_sync_insert();

create trigger item_checks_sync_update after update on item_checks for each row execute function omem_compat.item_checks_sync_update();

create trigger item_events_sync_insert after insert on item_events for each row execute function omem_compat.item_events_sync_insert();

create trigger item_events_sync_update after update on item_events for each row execute function omem_compat.item_events_sync_update();

create trigger item_materials_sync_insert after insert on item_materials for each row execute function omem_compat.item_materials_sync_insert();

create trigger item_materials_sync_update after update on item_materials for each row execute function omem_compat.item_materials_sync_update();

create trigger item_update_proposals_sync_insert after insert on item_update_proposals for each row execute function omem_compat.item_update_proposals_sync_insert();

create trigger item_update_proposals_sync_update after update on item_update_proposals for each row execute function omem_compat.item_update_proposals_sync_update();

create trigger lark_messages_sync_insert after insert on lark_messages for each row execute function omem_compat.lark_messages_sync_insert();

create trigger lark_messages_sync_update after update on lark_messages for each row execute function omem_compat.lark_messages_sync_update();

create trigger memory_recalls_sync_insert after insert on memory_recalls for each row execute function omem_compat.memory_recalls_sync_insert();

create trigger memory_recalls_sync_update after update on memory_recalls for each row execute function omem_compat.memory_recalls_sync_update();

create trigger mock_revisions_trim after insert on mock_set_revisions for each row execute function omem_compat.mock_revisions_trim();

create trigger mock_sites_insert after insert on mock_sets for each row execute function omem_compat.mock_sites_insert();

create trigger mock_sites_update after update of sites,status on mock_sets for each row execute function omem_compat.mock_sites_update();

create trigger pages_created_at after insert on pages for each row execute function omem_compat.pages_created_at();

create trigger profile_proposals_sync_insert after insert on profile_proposals for each row execute function omem_compat.profile_proposals_sync_insert();

create trigger profile_proposals_sync_update after update on profile_proposals for each row execute function omem_compat.profile_proposals_sync_update();

create trigger review_findings_sync_insert after insert on review_findings for each row execute function omem_compat.review_findings_sync_insert();

create trigger review_findings_sync_update after update on review_findings for each row execute function omem_compat.review_findings_sync_update();

create trigger reviews_sync_insert after insert on reviews for each row execute function omem_compat.reviews_sync_insert();

create trigger reviews_sync_update after update on reviews for each row execute function omem_compat.reviews_sync_update();

create trigger rule_firings_sync_insert after insert on rule_firings for each row execute function omem_compat.rule_firings_sync_insert();

create trigger rule_firings_sync_update after update on rule_firings for each row execute function omem_compat.rule_firings_sync_update();

create trigger search_log_seen after insert on search_log for each row execute function omem_compat.search_log_seen();

create trigger situation_human_insert after insert on lark_messages for each row execute function omem_compat.situation_human_insert();

create trigger situation_item_change after insert on item_changes for each row execute function omem_compat.situation_item_change();

create trigger situation_item_change_added after update of added on item_changes for each row execute function omem_compat.situation_item_change_added();

create trigger situation_item_event after insert on item_events for each row execute function omem_compat.situation_item_event();

create trigger source_locations_sync_insert after insert on source_locations for each row execute function omem_compat.source_locations_sync_insert();

create trigger source_locations_sync_update after update on source_locations for each row execute function omem_compat.source_locations_sync_update();

create trigger source_moves_sync_insert after insert on source_moves for each row execute function omem_compat.source_moves_sync_insert();

create trigger source_moves_sync_update after update on source_moves for each row execute function omem_compat.source_moves_sync_update();

create trigger source_notes_sync_insert after insert on source_notes for each row execute function omem_compat.source_notes_sync_insert();

create trigger source_notes_sync_update after update on source_notes for each row execute function omem_compat.source_notes_sync_update();

create trigger source_routes_sync_insert after insert on source_routes for each row execute function omem_compat.source_routes_sync_insert();

create trigger source_routes_sync_update after update on source_routes for each row execute function omem_compat.source_routes_sync_update();

create trigger sources_attention_timestamp after update of attention, attention_by on sources for each row execute function omem_compat.sources_attention_timestamp();

create trigger vector_log_delete after delete on chunks for each row execute function omem_compat.vector_log_delete();

create trigger vector_log_insert after insert on chunks for each row execute function omem_compat.vector_log_insert();

create trigger vector_log_update after update of embedding, space_id on chunks for each row execute function omem_compat.vector_log_update();

commit;
