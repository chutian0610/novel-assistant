<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { BOOK_NAV_LABELS, bookNavPath, type BookNavKey } from '../nav';

const props = defineProps<{ bookId: number }>();

const route = useRoute();
/** 当前激活的书内页（路径第二段即 nav key；/books/:id 本身无 tab） */
const activeKey = computed<BookNavKey | null>(() => {
  const segment = route.path.split('/')[3];
  return segment && segment in BOOK_NAV_LABELS ? (segment as BookNavKey) : null;
});

const entries = Object.entries(BOOK_NAV_LABELS) as Array<[BookNavKey, string]>;
</script>

<template>
  <nav class="book-nav">
    <RouterLink
      v-for="[key, label] in entries"
      :key="key"
      :to="bookNavPath(key, props.bookId)"
      class="book-nav-item"
      :class="{ active: activeKey === key }"
    >
      {{ label }}
    </RouterLink>
  </nav>
</template>
