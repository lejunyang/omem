-- 搬完还没记下来就断了，接着升级时这两条会再执行一遍，不能搬成两份。
insert into "search_rows" ("kind","item","part","space_id","at","version","title","text","embedding")
select 'findings',"f"."id",'note',"s"."space_id","f"."created_at",'',coalesce("f"."topic",''),"f"."summary","f"."embedding"
from "source_findings" "f" join "sources" "s" on "s"."id"="f"."source_id"
where "f"."embedding" is not null and "f"."superseded_at" is null and "f"."retracted"=0 and "s"."deleted_at" is null
  and not exists (select 1 from "search_rows" where "kind"='findings') order by "f"."created_at","f"."id";

insert into "search_rows" ("kind","item","part","space_id","at","version","text","embedding")
select 'uses',"run_id",'used','',"at",'',"text","embedding"
from "search_uses" where "embedding" is not null and not exists (select 1 from "search_rows" where "kind"='uses') order by "at","id";

alter table "search_rows" drop index "search_rows_embedded",add index "search_rows_embedded" ((embedding is not null),"kind","space_id");

alter table "source_findings" drop index "source_findings_embedded",drop index "source_findings_unembedded",drop column "embedding";

alter table "search_uses" drop index "search_uses_embedded",drop index "search_uses_pending",drop column "embedding";
