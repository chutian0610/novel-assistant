<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { RouterLink, RouterView, useRouter, useRoute } from 'vue-router';
import { api } from './api';
import type { Book, SuspensionListResponse } from './types';

// 书内上下文（D5 #71）：侧栏显示当前书 + 挂起徽标 + 近 5 本快切（F8/F29）
const route = useRoute();
const router = useRouter();
const bookId = computed(() => {
  const raw = route.params.id;
  const id = raw !== undefined ? Number(raw) : NaN;
  return Number.isInteger(id) && id > 0 ? id : null;
});

const currentBook = ref<Book | null>(null);
const pendingCount = ref(0);
const recentBooks = ref<Book[]>([]);

async function loadBookContext() {
  if (bookId.value === null) {
    currentBook.value = null;
    pendingCount.value = 0;
    return;
  }
  try {
    currentBook.value = await api.get<Book>(`/api/books/${bookId.value}`);
    const suspensions = await api.get<SuspensionListResponse>(`/api/books/${bookId.value}/suspensions?status=pending`);
    pendingCount.value = suspensions.total;
  } catch {
    // 书不存在/网络失败：侧栏不展示书内上下文，不阻塞导航
    currentBook.value = null;
    pendingCount.value = 0;
  }
}

async function loadRecentBooks() {
  try {
    recentBooks.value = (await api.get<{ items: Book[] }>('/api/books')).items.slice(0, 5);
  } catch {
    recentBooks.value = [];
  }
}

watch(() => route.fullPath, loadBookContext);
onMounted(() => {
  loadBookContext();
  loadRecentBooks();
});

function switchBook(event: Event) {
  const id = Number((event.target as HTMLSelectElement).value);
  if (id && id !== bookId.value) router.push(`/books/${id}/writing`);
}
</script>

<template>
  <div class="shell">
    <aside class="sidebar">
      <div class="brand">
        <span class="brand-mark">笔</span>
        <span class="brand-name">小说工作台</span>
      </div>

      <!-- 书内上下文：当前书 + 挂起徽标 + 近 5 本快切 -->
      <div v-if="currentBook" class="sidebar-book">
        <RouterLink :to="`/books/${currentBook.id}`" class="sidebar-book-title">{{ currentBook.title }}</RouterLink>
        <RouterLink
          :to="`/books/${currentBook.id}/suspensions`"
          class="nav-badge"
          :class="{ 'nav-badge-alert': pendingCount > 0 }"
        >
          挂起 {{ pendingCount }}
        </RouterLink>
        <select v-if="recentBooks.length > 1" class="input select-input sidebar-book-switch" :value="currentBook.id" @change="switchBook">
          <option v-for="book in recentBooks" :key="book.id" :value="book.id">{{ book.title }}</option>
        </select>
      </div>

      <nav class="nav">
        <RouterLink to="/books" class="nav-item" active-class="active">书架</RouterLink>
        <RouterLink to="/references" class="nav-item" active-class="active">拆书</RouterLink>
        <RouterLink to="/materials" class="nav-item" active-class="active">素材库</RouterLink>
        <RouterLink to="/detectors" class="nav-item" active-class="active">检测维度配置</RouterLink>
        <RouterLink to="/settings" class="nav-item" active-class="active">设置</RouterLink>
      </nav>
    </aside>
    <main class="content">
      <RouterView />
    </main>
  </div>
</template>
