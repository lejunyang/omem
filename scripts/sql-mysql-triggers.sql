-- pages_created_at
set new.created_at=new.updated_at;

-- sources_attention_timestamp
set new.attention_at=greatest(
  concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z'),
  concat(left(date_format(timestampadd(microsecond,1000,cast(replace(coalesce(old.attention_at,'1970-01-01'),'Z','') as datetime(3))),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z')
), new.attention_reason='', new.attention_run=null;

-- code_task_reassigned
insert into code_task_run_history(work_id,seq,run_id) values(old.work_id,old.seq,old.coder_run)
on duplicate key update run_id=old.coder_run;

-- mock_revisions_trim
delete from omem_mock_revision_keys where set_id=new.set_id and revision <= (
  select cutoff from (select max(revision)-50 cutoff from mock_set_revisions where set_id=new.set_id) limits
);

-- mock_sites_insert
insert into mock_set_sites(set_id,host_pattern,path_prefix)
select new.id,s.host,coalesce(s.prefix,'/') from json_table(new.sites,'$[*]'
  columns(host longtext path '$.host',prefix longtext path '$.pathPrefix')) s where new.status='active';

-- search_log_seen
insert into search_seen(ref,space_id,first_at)
select distinct case json_type(r.ref) collate utf8mb4_0900_bin when 'BOOLEAN' then if(r.ref=true,'1','0')
  when 'NULL' then null else json_unquote(r.ref) collate utf8mb4_0900_bin end, r.space_id, new.at
from json_table(new.results,'$[*]' columns(ref json path '$.ref',space_id longtext path '$.space')) r
where r.space_id is not null
on duplicate key update first_at=search_seen.first_at;

-- situation_human_insert
update situation_instances i join listen_contexts c on c.id=i.context_id
set i.quiet_until=concat(left(date_format(timestampadd(day,json_value(c.settings,'$.knobs.quietDays'),
  from_unixtime(new.create_ms/1000.0)),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z')
where i.chat_id=new.chat_id and i.status='active' and
  (i.quiet_until is null or i.quiet_until < concat(left(date_format(timestampadd(day,json_value(c.settings,'$.knobs.quietDays'),
  from_unixtime(new.create_ms/1000.0)),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z'));
