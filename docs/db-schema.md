# 数据库结构快照

> 由 `npx tsx server/src/db/schema-snapshot.ts` 从迁移定义自动生成——**不要手改**，schema 变更后重新生成。
> 写 SQL（测试夹具/查询/迁移）前先查本文件核对列名、NOT NULL 与 CHECK 枚举值。

## author_profile

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| theme_preference | TEXT | ✓ | '' |  |
| taboos | TEXT | ✓ | '' |  |
| style_sample_ids | TEXT | ✓ | '[]' |  |

## batch_runs

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| book_id | INTEGER | ✓ |  |  |
| scope | TEXT | ✓ |  |  |
| status | TEXT | ✓ | 'running' |  |
| target_idx | INTEGER |  |  |  |
| current_idx | INTEGER |  |  |  |
| stop_message | TEXT |  |  |  |
| summary | TEXT |  |  |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| finished_at | TEXT |  |  |  |

**CHECK 枚举**：`scope IN ('batch', 'single')`；`status IN ('running', 'stopping', 'done', 'interrupted')`

## book_materials

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| book_id | INTEGER | ✓ |  | ✓ |
| material_id | INTEGER | ✓ |  | ✓ |
| overrides | TEXT | ✓ | '{}' |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |

## books

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| title | TEXT | ✓ |  |  |
| genre | TEXT | ✓ | '' |  |
| tone | TEXT | ✓ | '' |  |
| promise | TEXT | ✓ | '' |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| planned_volumes | INTEGER |  |  |  |
| arc_plan | TEXT | ✓ | '' |  |
| target_chapter_length | INTEGER |  |  |  |

## chapter_metrics

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| book_id | INTEGER | ✓ |  |  |
| idx | INTEGER | ✓ |  |  |
| ai_score | REAL | ✓ |  |  |
| confidence | REAL | ✓ |  |  |
| adjusted_score | REAL | ✓ |  |  |
| word_count | INTEGER | ✓ |  |  |
| metrics | TEXT | ✓ |  |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |

## chapter_outlines

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| volume_id | INTEGER | ✓ |  |  |
| title | TEXT | ✓ |  |  |
| summary | TEXT | ✓ | '' |  |
| status | TEXT | ✓ | 'draft' |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |

**CHECK 枚举**：`status IN ('draft', 'approved', 'locked')`

## chapter_snapshots

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| chapter_id | INTEGER | ✓ |  |  |
| content | TEXT | ✓ |  |  |
| summary | TEXT | ✓ | '' |  |
| source | TEXT | ✓ |  |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |

**CHECK 枚举**：`source IN ('pipeline', 'edit', 'revert')`

## chapters

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| book_id | INTEGER | ✓ |  |  |
| idx | INTEGER | ✓ |  |  |
| title | TEXT | ✓ |  |  |
| outline_id | INTEGER |  |  |  |
| content | TEXT | ✓ |  |  |
| summary | TEXT | ✓ | '' |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |

## character_relations

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| book_id | INTEGER | ✓ |  |  |
| from_name | TEXT | ✓ |  |  |
| to_name | TEXT | ✓ |  |  |
| relation | TEXT | ✓ |  |  |
| chapter | INTEGER | ✓ |  |  |
| evidence | TEXT | ✓ |  |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| origin | TEXT | ✓ | 'manual' |  |

## character_states

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| book_id | INTEGER | ✓ |  |  |
| name | TEXT | ✓ |  |  |
| chapter | INTEGER | ✓ |  |  |
| category | TEXT | ✓ |  |  |
| content | TEXT | ✓ |  |  |
| evidence | TEXT | ✓ |  |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| origin | TEXT | ✓ | 'manual' |  |

**CHECK 枚举**：`category IN ('injury', 'secret', 'possession', 'realm', 'other')`

## detector_configs

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| key | TEXT |  |  | ✓ |
| value | REAL | ✓ |  |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |

## doc_embeddings

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| entity_type | TEXT | ✓ |  |  |
| entity_id | INTEGER | ✓ |  |  |
| chunk_index | INTEGER | ✓ | 0 |  |
| vector | BLOB | ✓ |  |  |
| model | TEXT | ✓ |  |  |
| dim | INTEGER | ✓ |  |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |

**CHECK 枚举**：`entity_type IN ('material', 'chapter_block')`

## extraction_items

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| reference_id | INTEGER | ✓ |  |  |
| chapter_id | INTEGER |  |  |  |
| source_skeleton_id | INTEGER |  |  |  |
| type | TEXT | ✓ |  |  |
| title | TEXT | ✓ |  |  |
| content | TEXT | ✓ |  |  |
| payload | TEXT | ✓ | '{}' |  |
| status | TEXT | ✓ | 'pending' |  |
| resolution | TEXT |  |  |  |
| material_id | INTEGER |  |  |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |

**CHECK 枚举**：`type IN ('setting', 'trope', 'style', 'skeleton')`；`status IN ('pending', 'accepted', 'rejected')`；`resolution IN ('new', 'merge', 'skip')`

## foreshadows

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| book_id | INTEGER | ✓ |  |  |
| title | TEXT | ✓ |  |  |
| content | TEXT | ✓ | '' |  |
| status | TEXT | ✓ | 'planted' |  |
| planted_chapter | INTEGER | ✓ |  |  |
| target_chapter | INTEGER | ✓ |  |  |
| evidence | TEXT | ✓ |  |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| origin | TEXT | ✓ | 'manual' |  |

**CHECK 枚举**：`status IN ('planted', 'progressing', 'resolved', 'abandoned')`

## llm_providers

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| name | TEXT | ✓ |  |  |
| base_url | TEXT | ✓ |  |  |
| api_key | TEXT | ✓ | '' |  |
| model | TEXT | ✓ |  |  |
| enabled | INTEGER | ✓ | 1 |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| kind | TEXT | ✓ | 'chat' |  |
| models_json | TEXT | ✓ | '[]' |  |

**CHECK 枚举**：`enabled IN (0, 1)`；`kind IN ('chat', 'embedding')`

## llm_task_routes

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| task | TEXT |  |  | ✓ |
| provider_id | INTEGER |  |  |  |
| model | TEXT | ✓ | '' |  |
| enabled | INTEGER | ✓ | 1 |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| effort | TEXT |  |  |  |

**CHECK 枚举**：`task IN ('outline', 'draft', 'extract', 'verify', 'embed', 'analyze')`；`enabled IN (0, 1)`；`effort IN ('low', 'medium', 'high')`

## material_tags

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| material_id | INTEGER | ✓ |  | ✓ |
| tag_id | INTEGER | ✓ |  | ✓ |

## materials

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| type | TEXT | ✓ |  |  |
| title | TEXT | ✓ |  |  |
| content | TEXT | ✓ |  |  |
| payload | TEXT | ✓ | '{}' |  |
| source_kind | TEXT | ✓ | 'manual' |  |
| source_book | TEXT | ✓ | '' |  |
| source_chapter | TEXT | ✓ | '' |  |
| search_text | TEXT | ✓ | '' |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |

**CHECK 枚举**：`type IN ('setting', 'trope', 'style', 'skeleton')`；`source_kind IN ('manual', 'reference')`

## materials_fts

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| search_text |  |  |  |  |

## materials_fts_config

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| k |  | ✓ |  | ✓ |
| v |  |  |  |  |

## materials_fts_data

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| block | BLOB |  |  |  |

## materials_fts_docsize

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| sz | BLOB |  |  |  |

## materials_fts_idx

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| segid |  | ✓ |  | ✓ |
| term |  | ✓ |  | ✓ |
| pgno |  |  |  |  |

## pipeline_configs

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| key | TEXT |  |  | ✓ |
| value | TEXT | ✓ |  |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |

## pipeline_runs

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| book_id | INTEGER | ✓ |  |  |
| idx | INTEGER | ✓ |  |  |
| stage | TEXT | ✓ | 'prepare' |  |
| status | TEXT | ✓ | 'running' |  |
| attempts | INTEGER | ✓ | 0 |  |
| error | TEXT |  |  |  |
| prepared_view | TEXT |  |  |  |
| draft_content | TEXT |  |  |  |
| fix_rounds | INTEGER | ✓ | 0 |  |
| detection_report | TEXT |  |  |  |
| semantic_report | TEXT |  |  |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| extract_error | TEXT |  |  |  |
| radar_error | TEXT |  |  |  |
| semantic_fix_rounds | INTEGER | ✓ | 0 |  |
| length_fix_rounds | INTEGER | ✓ | 0 |  |

**CHECK 枚举**：`stage IN ('prepare', 'draft', 'verify', 'fix', 'commit', 'done')`；`status IN ('running', 'done', 'failed', 'suspended')`

## pipeline_suspensions

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| book_id | INTEGER | ✓ |  |  |
| idx | INTEGER | ✓ |  |  |
| source | TEXT | ✓ |  |  |
| title | TEXT | ✓ |  |  |
| reason | TEXT | ✓ | '' |  |
| detail | TEXT | ✓ | '{}' |  |
| round | INTEGER | ✓ | 0 |  |
| status | TEXT | ✓ | 'pending' |  |
| resolution | TEXT |  |  |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |

**CHECK 枚举**：`source IN ('detection', 'semantic')`；`status IN ('pending', 'resolved')`；`resolution IN ('rewrite', 'ignore', 'fact', 'auto')`

## radar_marks

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| book_id | INTEGER | ✓ |  |  |
| idx | INTEGER | ✓ |  |  |
| kind | TEXT | ✓ |  |  |
| type | TEXT | ✓ |  |  |
| quote | TEXT | ✓ | '' |  |
| intensity | INTEGER | ✓ | 0 |  |
| reason | TEXT | ✓ | '' |  |
| span_start | INTEGER |  |  |  |
| span_end | INTEGER |  |  |  |
| origin | TEXT | ✓ | 'auto' |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |

**CHECK 枚举**：`kind IN ('thrill', 'hook')`；`origin IN ('auto', 'manual')`

## reference_books

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| title | TEXT | ✓ |  |  |
| format | TEXT | ✓ |  |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |

**CHECK 枚举**：`format IN ('txt', 'epub')`

## reference_chapters

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| reference_id | INTEGER | ✓ |  |  |
| idx | INTEGER | ✓ |  |  |
| title | TEXT | ✓ |  |  |
| content | TEXT | ✓ |  |  |
| extract_status | TEXT | ✓ | 'pending' |  |

**CHECK 枚举**：`extract_status IN ('pending', 'done')`

## reference_extract_runs

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| reference_id | INTEGER | ✓ |  |  |
| status | TEXT | ✓ | 'running' |  |
| stop_message | TEXT |  |  |  |
| summary | TEXT |  |  |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| finished_at | TEXT |  |  |  |

**CHECK 枚举**：`status IN ('running', 'stopping', 'done', 'interrupted')`

## tags

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| name | TEXT | ✓ |  |  |

## timeline_events

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| book_id | INTEGER | ✓ |  |  |
| chapter | INTEGER | ✓ |  |  |
| title | TEXT | ✓ |  |  |
| content | TEXT | ✓ | '' |  |
| evidence | TEXT | ✓ |  |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| origin | TEXT | ✓ | 'manual' |  |

## volumes

| 列 | 类型 | NOT NULL | 默认值 | PK |
|---|---|---|---|---|
| id | INTEGER |  |  | ✓ |
| book_id | INTEGER | ✓ |  |  |
| title | TEXT | ✓ |  |  |
| summary | TEXT | ✓ | '' |  |
| created_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |
| updated_at | TEXT | ✓ | strftime('%Y-%m-%dT%H:%M:%fZ', 'now') |  |

## 索引

- `CREATE INDEX idx_batch_runs_book ON batch_runs(book_id, status)`
- `CREATE INDEX idx_book_materials_material ON book_materials(material_id)`
- `CREATE INDEX idx_books_updated_at ON books(updated_at DESC)`
- `CREATE INDEX idx_chapter_outlines_volume ON chapter_outlines(volume_id)`
- `CREATE INDEX idx_chapter_snapshots_chapter ON chapter_snapshots(chapter_id)`
- `CREATE INDEX idx_chapters_book ON chapters(book_id)`
- `CREATE INDEX idx_character_relations_book ON character_relations(book_id)`
- `CREATE INDEX idx_character_states_book ON character_states(book_id)`
- `CREATE INDEX idx_doc_embeddings_entity ON doc_embeddings(entity_type, entity_id)`
- `CREATE INDEX idx_extraction_items_ref_status ON extraction_items(reference_id, status)`
- `CREATE INDEX idx_foreshadows_book ON foreshadows(book_id)`
- `CREATE INDEX idx_materials_type ON materials(type)`
- `CREATE INDEX idx_materials_updated_at ON materials(updated_at DESC)`
- `CREATE INDEX idx_pipeline_suspensions_book ON pipeline_suspensions(book_id, idx, status)`
- `CREATE INDEX idx_radar_marks_chapter ON radar_marks(book_id, idx)`
- `CREATE INDEX idx_reference_chapters_ref ON reference_chapters(reference_id)`
- `CREATE UNIQUE INDEX idx_reference_extract_runs_active ON reference_extract_runs(reference_id) WHERE status IN ('running', 'stopping')`
- `CREATE INDEX idx_reference_extract_runs_ref ON reference_extract_runs(reference_id, status)`
- `CREATE INDEX idx_timeline_events_book ON timeline_events(book_id)`
- `CREATE INDEX idx_volumes_book ON volumes(book_id)`
