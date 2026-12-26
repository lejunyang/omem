-- SQLite 把附件名里的对象和数组转成紧凑文本。MySQL 解析 JSON 后会重排对象成员。
-- 只在遇到复合值时按成员名或序号回到原文，跳过字符串以外的空白。
delimiter //
create function omem_json_part(doc longtext, member_name text, ordinal_no int)
returns longtext charset utf8mb4 collate utf8mb4_0900_bin deterministic no sql
begin
  declare i, depth_no, element_no int default 0;
  declare quoted_text, was_escaped bool default false;
  declare ch char(1);
  declare part longtext default '';
  declare field_name text default '';
  while i < char_length(doc) do
    set i=i+1, ch=substr(doc,i,1);
    if quoted_text then
      if was_escaped then set was_escaped=false;
      elseif ch=char(92) then set was_escaped=true;
      elseif ch='"' then set quoted_text=false;
      end if;
    elseif ch='"' then set quoted_text=true;
    elseif ascii(ch)<=32 then set ch='';
    elseif ch in ('[','{') then
      set depth_no=depth_no+1;
      if depth_no=1 then set ch=''; end if;
    elseif depth_no=1 and ch=':' then
      set field_name=json_unquote(part), part='', ch='';
    elseif depth_no=1 and ch in (',',']','}') then
      set element_no=element_no+1;
      if (ordinal_no=0 and field_name=member_name) or ordinal_no=element_no then return part; end if;
      set part='',ch='';
    elseif ch in (']','}') then set depth_no=depth_no-1;
    end if;
    set part=concat(part,ch);
  end while;
  return null;
end//

create function omem_file_name(doc longtext, container_name text, ordinal_no int, field_name text)
returns longtext charset utf8mb4 collate utf8mb4_0900_bin deterministic no sql
begin
  declare val json;
  set val=json_extract(doc,concat('$',if(container_name='','',concat('.',container_name)),
    if(ordinal_no=0,'',concat('[',ordinal_no-1,']')),'.',field_name));
  if (json_type(val) collate utf8mb4_0900_bin)='STRING' then return json_unquote(val); end if;
  if (json_type(val) collate utf8mb4_0900_bin) in ('OBJECT','ARRAY') then
    if container_name!='' then set doc=omem_json_part(doc,container_name,0); end if;
    if ordinal_no>0 then set doc=omem_json_part(doc,'',ordinal_no); end if;
    return omem_json_part(doc,field_name,0);
  end if;
  return null;
end//
delimiter ;
