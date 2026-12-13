<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { api, errorMessage } from '../api';
import BookNav from '../components/BookNav.vue';
import type { FactResolutionPreview, FactResolutionPreviewEntry, Suspension, SuspensionListResponse } from '../types';
import { SUSPENSION_RESOLUTION_LABELS, SUSPENSION_SOURCE_LABELS } from '../types';
import ConfirmDialog from '../components/ConfirmDialog.vue';
import { useConfirm } from '../composables/useModal';
import { formatTime } from '../utils/format';

// D8 #74（F19）：单条裁决确认与批量确认模态同体系
const { state: confirmState, confirm: confirmAction, settle: settleConfirm } = useConfirm();

const route = useRoute();
const bookId = computed(() => Number(route.params.id));

const items = ref<Suspension[]>([]);
const loading = ref(true);
const loadError = ref<string | null>(null);
const actionError = ref<string | null>(null);
const actingId = ref<number | null>(null);
/** 最近一次动作的结果提示（如「重写后复检达标，已提交」「批量放行 N 条」） */
const lastAction = ref<string | null>(null);

const pending = computed(() => items.value.filter((item) => item.status === 'pending'));
const resolved = computed(() => items.value.filter((item) => item.status === 'resolved'));

// ---------- 审批收件箱（D4 #70）：按章分组 + 勾选批量 ----------

/** 待裁决按章分组（章号升序）；组默认展开 */
const pendingGroups = computed(() => {
  const map = new Map<number, Suspension[]>();
  for (const item of pending.value) {
    const list = map.get(item.idx) ?? [];
    list.push(item);
    map.set(item.idx, list);
  }
  return [...map.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([idx, groupItems]) => ({ idx, items: groupItems }));
});

/** 已处理按章+日期归并折叠（只折叠不删数据）；组按处理日期倒序 */
const resolvedGroups = computed(() => {
  const map = new Map<string, Suspension[]>();
  for (const item of resolved.value) {
    const key = `${item.idx}@${item.updatedAt.slice(0, 10)}`;
    const list = map.get(key) ?? [];
    list.push(item);
    map.set(key, list);
  }
  return [...map.entries()]
    .map(([key, groupItems]) => {
      const [idx, date] = key.split('@');
      return {
        idx: Number(idx),
        date,
        items: groupItems,
        latest: groupItems.map((item) => item.updatedAt).sort().at(-1) ?? '',
      };
    })
    .sort((a, b) => (a.latest < b.latest ? 1 : -1));
});

const checked = ref<Set<number>>(new Set());
const checkedItems = computed(() => pending.value.filter((item) => checked.value.has(item.id)));
const semanticCheckedCount = computed(() => checkedItems.value.filter((item) => item.source === 'semantic').length);

function toggleChecked(item: Suspension) {
  const next = new Set(checked.value);
  if (next.has(item.id)) next.delete(item.id);
  else next.add(item.id);
  checked.value = next;
}

function toggleGroup(items: Suspension[]) {
  const allOn = items.every((item) => checked.value.has(item.id));
  const next = new Set(checked.value);
  for (const item of items) {
    if (allOn) next.delete(item.id);
    else next.add(item.id);
  }
  checked.value = next;
}

function groupCheckedCount(items: Suspension[]): number {
  return items.filter((item) => checked.value.has(item.id)).length;
}

// ---------- 批量确认模态（站内自定义模态写法；semantic 批量前强制证据摘要 + 确认） ----------

const batchModal = ref<{ resolution: 'ignore' | 'fact' } | null>(null);
const batchActing = ref(false);

function openBatch(resolution: 'ignore' | 'fact') {
  if (checkedItems.value.length === 0 || actingId.value !== null || batchActing.value) return;
  batchModal.value = { resolution };
}

async function confirmBatch() {
  if (!batchModal.value) return;
  batchActing.value = true;
  actionError.value = null;
  lastAction.value = null;
  try {
    const result = await api.post<{ resolved: number; errors: Array<{ idx: number; sid: number; error: string }>; chapters: Array<{ idx: number }> }>(
      `/api/books/${bookId.value}/suspensions/resolve-batch`,
      {
        items: checkedItems.value.map((item) => ({ idx: item.idx, sid: item.id })),
        resolution: batchModal.value.resolution,
      }
    );
    const verb = batchModal.value.resolution === 'ignore' ? '忽略放行' : '修正事实';
    lastAction.value =
      `批量${verb}：${result.resolved} 条已处理` +
      (result.errors.length > 0 ? `，${result.errors.length} 条跳过（已处理或状态变化）` : '') +
      (result.chapters.length > 0 ? `；涉及第 ${result.chapters.map((chapter) => chapter.idx).join('、')} 章` : '');
    batchModal.value = null;
    checked.value = new Set();
    await load();
  } catch (cause) {
    actionError.value = errorMessage(cause);
  } finally {
    batchActing.value = false;
  }
}

// ---------- 单条动作 ----------

function detailSentences(item: Suspension): string[] {
  return item.detail.sentences ?? [];
}

async function act(item: Suspension, action: 'rewrite' | 'ignore' | 'fact') {
  if (actingId.value !== null) return;
  if (action !== 'rewrite' && !(await confirmAction({ title: action === 'ignore' ? '忽略放行' : '修正事实', message: `确认${action === 'ignore' ? '忽略放行' : '按修正事实处理'}「${item.title}」？全部挂起项处理完后该章会自动提交。`, danger: action === 'ignore', confirmText: '确认' }))) return;
  actingId.value = item.id;
  actionError.value = null;
  lastAction.value = null;
  try {
    const url = `/api/books/${bookId.value}/chapters/${item.idx}/suspensions/${item.id}/${action}`;
    const result = await api.post<{ run: { status: string } | null }>(url, action === 'rewrite' ? {} : { resolution: action });
    await load();
    if (result.run?.status === 'done') {
      lastAction.value = `第 ${item.idx} 章已过闸并提交（${SUSPENSION_RESOLUTION_LABELS[action === 'rewrite' ? 'rewrite' : action]}）`;
    } else if (action === 'rewrite') {
      lastAction.value = `第 ${item.idx} 章重写后复检仍未过闸，已生成新的挂起项`;
    }
  } catch (cause) {
    actionError.value = errorMessage(cause);
  } finally {
    actingId.value = null;
  }
}

// ---------- 修事实预览闭环（#165）：先出提案预览，确认才落库 ----------

const FACT_TABLE_LABELS: Record<FactResolutionPreviewEntry['table'], string> = {
  state: '角色状态',
  relation: '人物关系',
  timeline: '时间轴',
  foreshadow: '伏笔',
};

const factModal = ref<{ item: Suspension; preview: FactResolutionPreview | null; loading: boolean; error: string | null } | null>(null);
const factActing = ref(false);

/** 修事实入口：semantic 先取提案预览；预览失败保留「仅标记」回退 */
async function actFact(item: Suspension) {
  if (actingId.value !== null || factActing.value) return;
  if (item.source !== 'semantic') {
    await act(item, 'fact');
    return;
  }
  actingId.value = item.id;
  actionError.value = null;
  factModal.value = { item, preview: null, loading: true, error: null };
  try {
    const result = await api.post<{ preview: FactResolutionPreview }>(
      `/api/books/${bookId.value}/chapters/${item.idx}/suspensions/${item.id}/resolve-fact-preview`,
      {}
    );
    factModal.value = { item, preview: result.preview, loading: false, error: null };
  } catch (cause) {
    factModal.value = { item, preview: null, loading: false, error: errorMessage(cause) };
  } finally {
    actingId.value = null;
  }
}

/** 确认裁决：applyUpdates=true 时先落提案行再续跑；false 仅标记（旧路径语义） */
async function confirmFact(applyUpdates: boolean) {
  const modal = factModal.value;
  if (!modal || factActing.value) return;
  factActing.value = true;
  actionError.value = null;
  try {
    const body =
      applyUpdates && modal.preview
        ? {
            resolution: 'fact',
            factUpdates: modal.preview.entries.map((entry) => ({
              table: entry.table,
              id: entry.id,
              content: entry.after,
              evidence: entry.afterEvidence,
            })),
          }
        : { resolution: 'fact' };
    const result = await api.post<{ run: { status: string } | null }>(
      `/api/books/${bookId.value}/chapters/${modal.item.idx}/suspensions/${modal.item.id}/resolve`,
      body
    );
    factModal.value = null;
    await load();
    const suffix = applyUpdates && modal.preview ? `（事实库已更新 ${modal.preview.entries.length} 行）` : '（仅标记，事实库未改动）';
    lastAction.value =
      result.run?.status === 'done' ? `第 ${modal.item.idx} 章已过闸并提交${suffix}` : `第 ${modal.item.idx} 章复检中${suffix}`;
  } catch (cause) {
    // 关闭模态让错误落在页面级提示上：modal-overlay 全屏遮罩会挡住页面级 actionError；
    // 服务端先落库再续跑——失败时事实行可能已更新，提示作者去事实面板核对
    factModal.value = null;
    actionError.value = `${errorMessage(cause)}（注意：修正提案可能已部分落库，请到事实面板核对后再继续。）`;
  } finally {
    factActing.value = false;
  }
}

async function load() {
  const id = bookId.value;
  if (!Number.isInteger(id) || id <= 0) {
    loadError.value = `非法的书 id：${route.params.id}`;
    loading.value = false;
    return;
  }
  loading.value = true;
  loadError.value = null;
  try {
    items.value = (await api.get<SuspensionListResponse>(`/api/books/${id}/suspensions`)).items;
    // 清掉已不存在的勾选
    const alive = new Set(items.value.map((item) => item.id));
    checked.value = new Set([...checked.value].filter((id) => alive.has(id)));
  } catch (cause) {
    loadError.value = errorMessage(cause);
  } finally {
    loading.value = false;
  }
}

// 同组件路由复用（/books/1/suspensions → /books/2/suspensions）时重载
watch(bookId, load);
onMounted(load);
</script>

<template>
  <div class="page">
    <header class="page-head">
      <RouterLink :to="`/books/${bookId}`" class="muted small">← 返回书详情</RouterLink>
      <h1>挂起队列<template v-if="pending.length">（{{ pending.length }} 项待处理）</template></h1>
      <p class="page-sub">
        挂起是 AI 向作者提交的审批请求，不是错误。按章分组处理：勾选后批量「忽略放行 / 修正事实」，
        或逐条看证据裁决；全部处理完该章自动提交，之后到跑批仪表盘「继续连跑」。
      </p>
    </header>

    <BookNav :book-id="bookId" />

    <div v-if="loading" class="panel muted">加载中……</div>
    <div v-else-if="loadError" class="panel error-text">{{ loadError }}</div>
    <template v-else>
      <p v-if="lastAction" class="panel ok-text">{{ lastAction }}</p>
      <p v-if="actionError" class="panel error-text">{{ actionError }}</p>

      <section class="panel">
        <div class="panel-head">
          <h2>待处理（{{ pending.length }}）</h2>
          <div class="panel-head-actions">
            <span class="muted small">已选 {{ checkedItems.length }} 条<template v-if="semanticCheckedCount">（含事实矛盾 {{ semanticCheckedCount }} 条）</template></span>
            <button class="btn" type="button" :disabled="checkedItems.length === 0 || actingId !== null || batchActing" @click="openBatch('ignore')">批量忽略放行</button>
            <button class="btn" type="button" :disabled="checkedItems.length === 0 || actingId !== null || batchActing" @click="openBatch('fact')">批量修正事实</button>
            <RouterLink :to="`/books/${bookId}/facts`" class="btn btn-ghost small">去事实面板</RouterLink>
            <RouterLink :to="`/books/${bookId}/metrics`" class="btn btn-ghost small">检测报告</RouterLink>
          </div>
        </div>
        <div v-if="pending.length === 0" class="empty muted">收件箱为空：没有等待裁决的章节。</div>
        <div v-else class="suspension-groups">
          <details v-for="group in pendingGroups" :key="group.idx" class="suspension-group" open>
            <summary class="suspension-group-head">
              <label @click.stop>
                <input
                  type="checkbox"
                  :checked="groupCheckedCount(group.items) === group.items.length"
                  :indeterminate="groupCheckedCount(group.items) > 0 && groupCheckedCount(group.items) < group.items.length"
                  @change="toggleGroup(group.items)"
                />
              </label>
              <strong>第{{ group.idx }}章 · {{ group.items.length }} 条待裁决</strong>
              <RouterLink :to="`/books/${bookId}/writing?chapter=${group.idx}`" class="muted small">看本章正文 ↗</RouterLink>
            </summary>
            <div class="suspension-group-body">
              <div v-for="item in group.items" :key="item.id" class="suspension-card" :class="item.source">
                <div class="suspension-head">
                  <label class="suspension-check">
                    <input type="checkbox" :checked="checked.has(item.id)" @change="toggleChecked(item)" />
                  </label>
                  <span class="chip chip-static" :class="item.source === 'semantic' ? 'suspension-chip-warn' : 'suspension-chip-neutral'">
                    {{ SUSPENSION_SOURCE_LABELS[item.source] }}
                  </span>
                  <strong>{{ item.title }}</strong>
                  <span class="muted small">第 {{ item.round }} 轮 · {{ formatTime(item.createdAt) }}</span>
                </div>
                <p class="muted small suspension-reason">{{ item.reason }}</p>
                <template v-if="detailSentences(item).length > 0">
                  <p class="muted small">
                    命中句（<RouterLink :to="`/books/${bookId}/writing?chapter=${item.idx}`" class="muted">第 {{ item.idx }} 章 ↗</RouterLink>）：
                  </p>
                  <ul class="suspension-evidence">
                    <li v-for="(sentence, index) in detailSentences(item)" :key="index">
                      <RouterLink
                        :to="`/books/${bookId}/writing?chapter=${item.idx}&hit=${encodeURIComponent(sentence.slice(0, 60))}`"
                        class="muted"
                        title="到写作台定位该句"
                      >¶{{ index + 1 }}</RouterLink>
                      {{ sentence }}
                    </li>
                  </ul>
                </template>
                <p v-if="item.detail.quote" class="suspension-evidence">
                  「{{ item.detail.quote }}」<span class="muted small">（{{ item.detail.explanation }}）</span>
                </p>
                <p v-if="item.detail.factHint" class="suspension-facthint">
                  相关事实：{{ item.detail.factHint }}
                </p>
                <div class="suspension-actions">
                  <button class="btn btn-primary" type="button" :disabled="actingId !== null" @click="act(item, 'rewrite')">
                    {{ actingId === item.id ? '重写复检中……' : '定向重写' }}
                  </button>
                  <button class="btn" type="button" :disabled="actingId !== null" @click="act(item, 'ignore')">忽略放行</button>
                  <button class="btn" type="button" :disabled="actingId !== null" @click="actFact(item)">修正事实</button>
                </div>
              </div>
            </div>
          </details>
        </div>
      </section>

      <section v-if="resolved.length > 0" class="panel">
        <div class="panel-head">
          <h2>已处理（{{ resolved.length }}）</h2>
        </div>
        <div class="suspension-groups">
          <details v-for="group in resolvedGroups" :key="`${group.idx}@${group.date}`" class="suspension-group">
            <summary class="suspension-group-head muted">
              <strong>第{{ group.idx }}章 · {{ group.items.length }} 条已处理</strong>
              <span class="muted small">{{ group.date }} · 最近 {{ formatTime(group.latest) }}</span>
            </summary>
            <div class="suspension-group-body">
              <div v-for="item in group.items" :key="item.id" class="writing-row writing-row-static">
                <span class="chip chip-static" :class="item.source === 'semantic' ? 'suspension-chip-warn' : 'suspension-chip-neutral'">
                  {{ SUSPENSION_SOURCE_LABELS[item.source] }}
                </span>
                <span>{{ item.title }}</span>
                <span class="muted small">
                  {{ item.resolution ? SUSPENSION_RESOLUTION_LABELS[item.resolution] : '' }} · {{ formatTime(item.updatedAt) }}
                </span>
              </div>
            </div>
          </details>
        </div>
      </section>

      <!-- 批量确认模态：semantic 批量前按章证据摘要 + 明确确认 -->
      <div v-if="batchModal" class="modal-overlay" @click.self="batchModal = null">
        <div class="modal-panel">
          <div class="panel-head">
            <h3>批量{{ batchModal.resolution === 'ignore' ? '忽略放行' : '修正事实' }}</h3>
            <button class="btn btn-ghost" type="button" @click="batchModal = null">关闭</button>
          </div>
          <p>
            将处理 <strong>{{ checkedItems.length }}</strong> 条挂起项，涉及
            第 <strong>{{ [...new Set(checkedItems.map((item) => item.idx))].sort((a, b) => a - b).join('、') }}</strong> 章；
            处理完的章会自动过闸提交。
          </p>
          <p v-if="semanticCheckedCount" class="error-text">
            含 <strong>事实矛盾 {{ semanticCheckedCount }} 条</strong>：批量处理将跳过逐条阅读证据，请确认已了解各章矛盾内容。
          </p>
          <p v-if="batchModal.resolution === 'fact'" class="muted small">
            批量修正事实仅落决议标记，不生成修正提案、不更新事实库；需要一键改库请逐条「修正事实」走预览确认。
          </p>
          <ul class="suspension-evidence">
            <li v-for="item in checkedItems" :key="item.id">
              第{{ item.idx }}章 · {{ item.title }}（{{ SUSPENSION_SOURCE_LABELS[item.source] }}）——{{ item.reason }}
              <span v-if="item.detail.quote" class="muted small">「{{ item.detail.quote }}」</span>
            </li>
          </ul>
          <div class="modal-actions">
            <button class="btn" type="button" :disabled="batchActing" @click="batchModal = null">取消</button>
            <button class="btn btn-primary" type="button" :disabled="batchActing" @click="confirmBatch">
              {{ batchActing ? '处理中……' : `确认批量处理 ${checkedItems.length} 条` }}
            </button>
          </div>
        </div>
      </div>
      <!-- 修事实预览模态（#165）：提案先行、确认才落库；失败回退仅标记 -->
      <div v-if="factModal" class="modal-overlay" @click.self="factModal = null">
        <div class="modal-panel">
          <div class="panel-head">
            <h3>修正事实——预览确认</h3>
            <button class="btn btn-ghost" type="button" @click="factModal = null">关闭</button>
          </div>
          <p v-if="factModal.loading">正在依据矛盾说明、正文与事实库现况生成修正提案……</p>
          <template v-else-if="factModal.error">
            <p class="error-text">提案生成失败：{{ factModal.error }}</p>
            <p class="muted small">可改用「仅标记，不改库」（稍后去事实面板手工修改）。</p>
            <div class="modal-actions">
              <button class="btn" type="button" @click="factModal = null">取消</button>
              <button class="btn" type="button" :disabled="factActing" @click="confirmFact(false)">仅标记，不改库</button>
            </div>
          </template>
          <template v-else-if="factModal.preview">
            <p v-if="factModal.preview.rationale" class="muted">{{ factModal.preview.rationale }}</p>
            <p v-if="factModal.preview.entries.length === 0" class="muted">
              该矛盾无需修正事实行；可「仅标记」放行，或改用忽略放行。
            </p>
            <ul class="suspension-evidence">
              <li v-for="entry in factModal.preview.entries" :key="`${entry.table}#${entry.id}`">
                【{{ FACT_TABLE_LABELS[entry.table] }}】{{ entry.title }} · 第{{ entry.chapter }}章
                <div class="muted small">原：{{ entry.before }}</div>
                <div>新：{{ entry.after }}</div>
                <div v-if="entry.afterEvidence" class="muted small">证据：{{ entry.afterEvidence }}</div>
              </li>
            </ul>
            <div class="modal-actions">
              <button class="btn" type="button" :disabled="factActing" @click="factModal = null">取消</button>
              <button class="btn" type="button" :disabled="factActing" @click="confirmFact(false)">仅标记，不改库</button>
              <button
                class="btn btn-primary"
                type="button"
                :disabled="factActing || factModal.preview.entries.length === 0"
                @click="confirmFact(true)"
              >
                {{ factActing ? '落库中……' : `确认修正 ${factModal.preview.entries.length} 行` }}
              </button>
            </div>
          </template>
        </div>
      </div>
    </template>
  <ConfirmDialog
    :open="confirmState !== null"
    :title="confirmState?.title ?? ''"
    :message="confirmState?.message ?? ''"
    :danger="confirmState?.danger"
    :details="confirmState?.details"
    :confirm-text="confirmState?.confirmText"
    @confirm="settleConfirm(true)"
    @cancel="settleConfirm(false)"
  />
  </div>
</template>
