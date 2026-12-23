<script setup lang="ts">
import { computed } from "vue";
import RichText from "../../../../ui/RichText.vue";
import { rewrites } from "../../lib/answers";

/** 正文里的“改前 / 改后”并排摆出来，跟着正文变：不用读完规则，看例子就知道这一份会把话写成什么样。 */
const props = defineProps<{ body: string }>();
const pairs = computed(() => rewrites(props.body));
</script>

<template>
  <div v-if="pairs.length" class="pairs">
    <div v-for="(p, i) in pairs" :key="i" class="pair">
      <RichText v-if="p.ask" class="ask" :text="p.ask" breaks />
      <div class="side before"><span class="tag">改前</span><RichText class="said" :text="p.before" breaks /></div>
      <div class="side after"><span class="tag">改后</span><RichText class="said" :text="p.after" breaks /></div>
    </div>
  </div>
  <p v-else class="muted small none">正文里还没有例子。写一行“改前：……”，下一行“改后：……”，就会并排显示在这里；助手也是照着例子学的。</p>
</template>

<style scoped>
.pairs {
  display: grid;
  gap: 1px;
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--line);
  overflow: hidden;
}
.pair {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  background: var(--panel);
}
.ask {
  grid-column: 1 / -1;
  padding: 10px 14px 0;
  font-weight: 600;
}
.side {
  display: grid;
  align-content: start;
  gap: 3px;
  padding: 10px 14px 12px;
  min-width: 0;
}
.tag {
  font-size: 12px;
  color: var(--muted);
}
.before .said {
  color: var(--ink-2);
}
.after {
  border-left: 1px solid var(--line);
}
.after .tag {
  color: var(--ok);
}
.none {
  margin: 0;
}
@media (max-width: 620px) {
  .pair {
    grid-template-columns: minmax(0, 1fr);
  }
  .side {
    padding-block: 8px;
  }
  .after {
    border-left: 0;
    padding-top: 0;
  }
}
</style>
