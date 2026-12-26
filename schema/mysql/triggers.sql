-- 由 node scripts/sql-mysql-schema.ts 生成，请先安装 compat.sql 和 baseline.sql。
delimiter //

create trigger mock_revision_key before insert on mock_set_revisions for each row
begin
  insert into omem_mock_revision_keys(set_id,revision) values(new.set_id,new.revision) on duplicate key update revision=new.revision;
end//

create trigger asks_memories_update after update on memories for each row
begin
  if (not (old.asks <=> new.asks) or not (old.space_id <=> new.space_id)) then
    delete from ask_vectors where target_type='memory' and target_id=new.id and ask not in (select value from json_table(new.asks,'$[*]' columns(value longtext path '$')) j); update ask_vectors set space_id=new.space_id where target_type='memory' and target_id=new.id; insert into ask_vectors(target_type,target_id,space_id,ask) select 'memory',new.id,new.space_id,value from json_table(new.asks,'$[*]' columns(value longtext path '$')) q where not exists (select 1 from ask_vectors v where v.target_type='memory' and v.target_id=new.id and v.ask=q.value);
  end if;
end//

create trigger asks_memories_insert after insert on memories for each row
begin
  delete from ask_vectors where target_type='memory' and target_id=new.id and ask not in (select value from json_table(new.asks,'$[*]' columns(value longtext path '$')) j); update ask_vectors set space_id=new.space_id where target_type='memory' and target_id=new.id; insert into ask_vectors(target_type,target_id,space_id,ask) select 'memory',new.id,new.space_id,value from json_table(new.asks,'$[*]' columns(value longtext path '$')) q where not exists (select 1 from ask_vectors v where v.target_type='memory' and v.target_id=new.id and v.ask=q.value);
end//

create trigger asks_pages_update after update on pages for each row
begin
  if (not (old.asks <=> new.asks) or not (old.space_id <=> new.space_id)) then
    delete from ask_vectors where target_type='page' and target_id=new.id and ask not in (select value from json_table(new.asks,'$[*]' columns(value longtext path '$')) j); update ask_vectors set space_id=new.space_id where target_type='page' and target_id=new.id; insert into ask_vectors(target_type,target_id,space_id,ask) select 'page',new.id,new.space_id,value from json_table(new.asks,'$[*]' columns(value longtext path '$')) q where not exists (select 1 from ask_vectors v where v.target_type='page' and v.target_id=new.id and v.ask=q.value);
  end if;
end//

create trigger asks_pages_insert after insert on pages for each row
begin
  delete from ask_vectors where target_type='page' and target_id=new.id and ask not in (select value from json_table(new.asks,'$[*]' columns(value longtext path '$')) j); update ask_vectors set space_id=new.space_id where target_type='page' and target_id=new.id; insert into ask_vectors(target_type,target_id,space_id,ask) select 'page',new.id,new.space_id,value from json_table(new.asks,'$[*]' columns(value longtext path '$')) q where not exists (select 1 from ask_vectors v where v.target_type='page' and v.target_id=new.id and v.ask=q.value);
end//

create trigger asks_memories_delete after delete on memories for each row
begin
  delete from ask_vectors where target_type='memory' and target_id=old.id;
end//

create trigger asks_pages_delete after delete on pages for each row
begin
  delete from ask_vectors where target_type='page' and target_id=old.id;
end//

create trigger pages_created_at before insert on pages for each row
begin
  if (new.created_at is null) then
    set new.created_at=new.updated_at;
  end if;
end//

create trigger search_log_seen after insert on search_log for each row
begin
  insert into search_seen(ref,space_id,first_at)
  select distinct case json_type(r.ref) collate utf8mb4_0900_bin when 'BOOLEAN' then if(r.ref=true,'1','0')
    when 'NULL' then null else json_unquote(r.ref) collate utf8mb4_0900_bin end, r.space_id, new.at
  from json_table(new.results,'$[*]' columns(ref json path '$.ref',space_id longtext path '$.space')) r
  where r.space_id is not null
  on duplicate key update first_at=search_seen.first_at;
end//

create trigger situation_human_insert after insert on lark_messages for each row
begin
  if (new.sender_kind in ('owner','user')) then
    update situation_instances i join listen_contexts c on c.id=i.context_id
    set i.quiet_until=concat(left(date_format(timestampadd(day,json_value(c.settings,'$.knobs.quietDays'),
      from_unixtime(new.create_ms/1000.0)),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z')
    where i.chat_id=new.chat_id and i.status='active' and
      (i.quiet_until is null or i.quiet_until < concat(left(date_format(timestampadd(day,json_value(c.settings,'$.knobs.quietDays'),
      from_unixtime(new.create_ms/1000.0)),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z'));
  end if;
end//

create trigger mock_revisions_trim after insert on mock_set_revisions for each row
begin
  delete from omem_mock_revision_keys where set_id=new.set_id and revision <= (
    select cutoff from (select max(revision)-50 cutoff from mock_set_revisions where set_id=new.set_id) limits
  );
end//

create trigger mock_sites_update after update on mock_sets for each row
begin
  if (not (old.sites <=> new.sites) or not (old.status <=> new.status)) then
    delete from mock_set_sites where set_id=new.id;
    insert into mock_set_sites(set_id,host_pattern,path_prefix)
    select new.id,s.host,coalesce(s.prefix,'/') from json_table(new.sites,'$[*]'
      columns(host longtext path '$.host',prefix longtext path '$.pathPrefix')) s where new.status='active';
  end if;
end//

create trigger mock_sites_insert after insert on mock_sets for each row
begin
  if (new.status='active') then
    insert into mock_set_sites(set_id,host_pattern,path_prefix)
    select new.id,s.host,coalesce(s.prefix,'/') from json_table(new.sites,'$[*]'
      columns(host longtext path '$.host',prefix longtext path '$.pathPrefix')) s where new.status='active';
  end if;
end//

create trigger situation_item_change_added after update on item_changes for each row
begin
  if (not (old.added <=> new.added)) and (not (new.added <=> old.added)) then
    insert into situation_feedback(instance_id,run_id,actor,text) select id,json_value(new.added,'$[last].runId'),json_value(new.added,'$[last].origin'),new.summary || coalesce('；'||new.detail,'') || coalesce('；'||new.risk,'') || coalesce('；'||new."next",'') from situation_instances where item_id=new.item_id and status='active' and json_length(new.added)>0;
  end if;
end//

create trigger situation_item_change after insert on item_changes for each row
begin
  insert into situation_feedback(instance_id,run_id,actor,text) select id,new.run_id,new.origin,new.summary || coalesce('；'||new.detail,'') || coalesce('；'||new.risk,'') || coalesce('；'||new."next",'') from situation_instances where item_id=new.item_id and status='active';
end//

create trigger situation_item_event after insert on item_events for each row
begin
  insert into situation_feedback(instance_id,run_id,actor,text) select id,new.run_id,new.actor,new.text from situation_instances where item_id=new.item_id and status='active' and length(new.text)>0;
end//

create trigger credential_grant_end after update on runs for each row
begin
  if (not (old.status <=> new.status) or find_in_set('credential_grant_end',@omem_update_of)) and (new.status in ('done','failed','cancelled') and exists(select 1 from credential_run_grants)) then
    delete from credential_run_grants where root=(select root from credential_task_runs where id=new.id) and root not in (select root from credential_task_runs where status in ('queued','running'));
  end if;
end//

create trigger code_task_reassigned after update on code_tasks for each row
begin
  if (not (old.coder_run <=> new.coder_run)) and (old.coder_run is not null and not (old.coder_run <=> new.coder_run)) then
    insert into code_task_run_history(work_id,seq,run_id) values(old.work_id,old.seq,old.coder_run)
    on duplicate key update run_id=old.coder_run;
  end if;
end//

create trigger file_refs_run_events_delete after delete on run_events for each row
begin
  delete from stored_file_refs where origin='run_events' and ref=old.run_id || ':' || old.seq;
end//

create trigger file_refs_run_events_update after update on run_events for each row
begin
  if (not (old.run_id <=> new.run_id) or not (old.seq <=> new.seq) or not (old.type <=> new.type) or not (old.data <=> new.data)) then
    delete from stored_file_refs where origin='run_events' and ref=old.run_id || ':' || old.seq;
    insert into stored_file_refs(origin,ref,name,target)
    select distinct 'run_events',ref,name,target from file_refs_run_events
    where pos=new.rowid and name!='' and target is not null
    on duplicate key update origin='run_events';
  end if;
end//

create trigger file_refs_run_events_insert after insert on run_events for each row
begin
  delete from stored_file_refs where origin='run_events' and ref=new.run_id || ':' || new.seq;
  insert into stored_file_refs(origin,ref,name,target)
  select distinct 'run_events',ref,name,target from file_refs_run_events
  where pos=new.rowid and name!='' and target is not null
  on duplicate key update origin='run_events';
end//

create trigger file_refs_lark_messages_delete after delete on lark_messages for each row
begin
  delete from stored_file_refs where origin='lark_messages' and ref=old.message_id;
end//

create trigger file_refs_lark_messages_update after update on lark_messages for each row
begin
  if (not (old.message_id <=> new.message_id) or not (old.resources <=> new.resources) or not (old.source_id <=> new.source_id)) then
    delete from stored_file_refs where origin='lark_messages' and ref=old.message_id;
    if json_length(new.resources)>0 then
      insert into stored_file_refs(origin,ref,name,target)
      select distinct 'lark_messages',ref,name,target from file_refs_lark_messages
      where pos=new.rowid and name!='' and target is not null
      on duplicate key update origin='lark_messages';
    end if;
  end if;
end//

create trigger file_refs_lark_messages_insert after insert on lark_messages for each row follows situation_human_insert
begin
  delete from stored_file_refs where origin='lark_messages' and ref=new.message_id;
  if json_length(new.resources)>0 then
    insert into stored_file_refs(origin,ref,name,target)
    select distinct 'lark_messages',ref,name,target from file_refs_lark_messages
    where pos=new.rowid and name!='' and target is not null
    on duplicate key update origin='lark_messages';
  end if;
end//

create trigger file_refs_messages_delete after delete on messages for each row
begin
  delete from stored_file_refs where origin='messages' and ref=old.id;
end//

create trigger file_refs_messages_update after update on messages for each row
begin
  if (not (old.id <=> new.id) or not (old.role <=> new.role) or not (old.meta <=> new.meta)) then
    delete from stored_file_refs where origin='messages' and ref=old.id;
    insert into stored_file_refs(origin,ref,name,target)
    select distinct 'messages',ref,name,target from file_refs_messages
    where pos=new.rowid and name!='' and target is not null
    on duplicate key update origin='messages';
  end if;
end//

create trigger file_refs_messages_insert after insert on messages for each row
begin
  delete from stored_file_refs where origin='messages' and ref=new.id;
  insert into stored_file_refs(origin,ref,name,target)
  select distinct 'messages',ref,name,target from file_refs_messages
  where pos=new.rowid and name!='' and target is not null
  on duplicate key update origin='messages';
end//

create trigger file_refs_sources_delete after delete on sources for each row
begin
  delete from stored_file_refs where origin='sources' and ref=old.id;
end//

create trigger file_refs_sources_update after update on sources for each row
begin
  if (not (old.id <=> new.id) or not (old.meta <=> new.meta) or not (old.deleted_at <=> new.deleted_at)) then
    delete from stored_file_refs where origin='sources' and ref=old.id;
    if json_contains_path(new.meta,'one','$.original','$.media') then
      insert into stored_file_refs(origin,ref,name,target)
      select distinct 'sources',ref,name,target from (select s.rowid pos,s.id ref,omem_file_name(s.meta,'',0,'original') name,s.id target
              from (select new.rowid, new.id, new.meta) s where (json_value(s.meta,'$.originKey') is null or json_value(s.meta,'$.capturedBy') is null)
              union all select s.rowid,s.id,json_unquote(m.obj) collate utf8mb4_0900_bin,s.id from (select new.rowid, new.id, new.meta) s,
              json_table(if(json_type(json_extract(s.meta,'$.media'))=_utf8mb4'OBJECT' collate utf8mb4_bin,json_extract(json_extract(s.meta,'$.media'),'$.*'),cast(json_extract(s.meta,'$.media') as json)),'$[*]' columns(obj json path '$')) m
              where (json_value(s.meta,'$.originKey') is null or json_value(s.meta,'$.capturedBy') is null) and json_type(m.obj)=_utf8mb4'STRING' collate utf8mb4_bin) files
      where pos=new.rowid and name!='' and target is not null
      on duplicate key update origin='sources';
    end if;
  end if;
end//

create trigger file_refs_sources_insert after insert on sources for each row
begin
  delete from stored_file_refs where origin='sources' and ref=new.id;
  if json_contains_path(new.meta,'one','$.original','$.media') then
    insert into stored_file_refs(origin,ref,name,target)
    select distinct 'sources',ref,name,target from (select s.rowid pos,s.id ref,omem_file_name(s.meta,'',0,'original') name,s.id target
            from (select new.rowid, new.id, new.meta) s where (json_value(s.meta,'$.originKey') is null or json_value(s.meta,'$.capturedBy') is null)
            union all select s.rowid,s.id,json_unquote(m.obj) collate utf8mb4_0900_bin,s.id from (select new.rowid, new.id, new.meta) s,
            json_table(if(json_type(json_extract(s.meta,'$.media'))=_utf8mb4'OBJECT' collate utf8mb4_bin,json_extract(json_extract(s.meta,'$.media'),'$.*'),cast(json_extract(s.meta,'$.media') as json)),'$[*]' columns(obj json path '$')) m
            where (json_value(s.meta,'$.originKey') is null or json_value(s.meta,'$.capturedBy') is null) and json_type(m.obj)=_utf8mb4'STRING' collate utf8mb4_bin) files
    where pos=new.rowid and name!='' and target is not null
    on duplicate key update origin='sources';
  end if;
end//

create trigger sources_attention_timestamp before update on sources for each row
begin
  if (not (old.attention <=> new.attention) or not (old.attention_by <=> new.attention_by)) and ((not (old.attention <=> new.attention) or not (old.attention_by <=> new.attention_by)) and (old.attention_at <=> new.attention_at)) then
    set new.attention_at=greatest(
      concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z'),
      concat(left(date_format(timestampadd(microsecond,1000,cast(replace(coalesce(old.attention_at,'1970-01-01'),'Z','') as datetime(3))),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z')
    ), new.attention_reason='', new.attention_run=null;
  end if;
end//

create trigger vector_log_update after update on chunks for each row
begin
  if (not (old.embedding <=> new.embedding) or not (old.space_id <=> new.space_id) or find_in_set('vector_log_update',@omem_update_of)) and ((old.embedding is not null or new.embedding is not null) and not (old.embedding is not null and new.embedding is not null and old.space_id = new.space_id and substr(old.embedding, 1, 4) != x'4F563801' and substr(new.embedding, 1, 4) = x'4F563801')) then
    insert into vector_log(space_id, chunk_id) values (old.space_id, old.id); insert into vector_log(space_id, chunk_id) select new.space_id, new.id where new.space_id != old.space_id;
  end if;
end//

create trigger vector_log_delete after delete on chunks for each row
begin
  if (old.embedding is not null) then
    insert into vector_log(space_id, chunk_id) values (old.space_id, old.id);
  end if;
end//

create trigger vector_log_insert after insert on chunks for each row
begin
  if (new.embedding is not null) then
    insert into vector_log(space_id, chunk_id) values (new.space_id, new.id);
  end if;
end//

create trigger change_memory_update after update on memories for each row follows asks_memories_update
begin
  if (not (old.content <=> new.content) or not (old.status <=> new.status) or find_in_set('change_memory_update',@omem_update_of)) then
    insert into change_log(entity, entity_id, space_id, op, at) values ('memory', new.id, new.space_id, 'upsert', concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z'));
  end if;
end//

create trigger change_memory_insert after insert on memories for each row follows asks_memories_insert
begin
  insert into change_log(entity, entity_id, space_id, op, at) values ('memory', new.id, new.space_id, 'upsert', concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z'));
end//

create trigger change_page_delete after delete on pages for each row follows asks_pages_delete
begin
  insert into change_log(entity, entity_id, space_id, op, at) values ('page', old.id, old.space_id, 'delete', concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z'));
end//

create trigger change_page_update after update on pages for each row follows asks_pages_update
begin
  if (not (old.hash <=> new.hash) or not (old.title <=> new.title) or find_in_set('change_page_update',@omem_update_of)) then
    insert into change_log(entity, entity_id, space_id, op, at) values ('page', new.id, new.space_id, 'upsert', concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z'));
  end if;
end//

create trigger change_page_insert after insert on pages for each row follows asks_pages_insert
begin
  insert into change_log(entity, entity_id, space_id, op, at) values ('page', new.id, new.space_id, 'upsert', concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z'));
end//

create trigger change_source_update after update on sources for each row follows file_refs_sources_update
begin
  if (not (old.hash <=> new.hash) or not (old.title <=> new.title) or not (old.deleted_at <=> new.deleted_at) or not (old.space_id <=> new.space_id) or find_in_set('change_source_update',@omem_update_of)) then
    insert into change_log(entity, entity_id, space_id, op, at) values ('source', new.id, new.space_id, case when new.deleted_at is null then 'upsert' else 'delete' end, concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z')); insert into change_log(entity, entity_id, space_id, op, at) select 'source', old.id, old.space_id, 'delete', concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z') where old.space_id != new.space_id;
  end if;
end//

create trigger change_source_insert after insert on sources for each row follows file_refs_sources_insert
begin
  insert into change_log(entity, entity_id, space_id, op, at) values ('source', new.id, new.space_id, case when new.deleted_at is null then 'upsert' else 'delete' end, concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z'));
end//

create trigger code_tasks_sync_update before update on code_tasks for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger code_tasks_sync_insert before insert on code_tasks for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger digest_done_sync_update before update on digest_done for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger digest_done_sync_insert before insert on digest_done for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger chat_settings_sync_update before update on chat_settings for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger chat_settings_sync_insert before insert on chat_settings for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger item_checks_sync_update before update on item_checks for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger item_checks_sync_insert before insert on item_checks for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger source_locations_sync_update before update on source_locations for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger source_locations_sync_insert before insert on source_locations for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger source_routes_sync_update before update on source_routes for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger source_routes_sync_insert before insert on source_routes for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger profile_proposals_sync_update before update on profile_proposals for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger profile_proposals_sync_insert before insert on profile_proposals for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger item_update_proposals_sync_update before update on item_update_proposals for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger item_update_proposals_sync_insert before insert on item_update_proposals for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger lark_messages_sync_update before update on lark_messages for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger lark_messages_sync_insert before insert on lark_messages for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger asks_sync_update before update on asks for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger asks_sync_insert before insert on asks for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger reviews_sync_update before update on reviews for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger reviews_sync_insert before insert on reviews for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger attention_rules_sync_update before update on attention_rules for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger attention_rules_sync_insert before insert on attention_rules for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger archive_rules_sync_update before update on archive_rules for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger archive_rules_sync_insert before insert on archive_rules for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger item_materials_sync_update before update on item_materials for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger item_materials_sync_insert before insert on item_materials for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger source_notes_sync_update before update on source_notes for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger source_notes_sync_insert before insert on source_notes for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger review_findings_sync_update before update on review_findings for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger review_findings_sync_insert before insert on review_findings for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger source_moves_sync_update before update on source_moves for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger source_moves_sync_insert before insert on source_moves for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger rule_firings_sync_update before update on rule_firings for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger rule_firings_sync_insert before insert on rule_firings for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger memory_recalls_sync_update before update on memory_recalls for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger memory_recalls_sync_insert before insert on memory_recalls for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger item_events_sync_update before update on item_events for each row
begin
  if (new.sync_key = old.sync_key and new.sync_updated_at = old.sync_updated_at) then
    set new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger item_events_sync_insert before insert on item_events for each row
begin
  if (new.sync_key = '') then
    set new.sync_key=lower(hex(random_bytes(16))), new.sync_updated_at=concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z');
  end if;
end//

create trigger cascade_sources before delete on sources for each row
begin
  delete from chunks where source_id=old.id;
end//

create trigger cascade_conversations before delete on conversations for each row
begin
  delete from messages where conversation_id=old.id;
end//

create trigger cascade_runs before delete on runs for each row
begin
  delete from run_events where run_id=old.id;
end//

delimiter ;
