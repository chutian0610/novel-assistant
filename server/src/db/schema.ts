/**
 * 迁移脚本列表：MIGRATIONS[v] 执行后 user_version 升到 v+1。
 * 已发布的脚本不可修改，只允许追加新版本。
 */
export const MIGRATIONS: readonly string[] = [
  // v1：LLM 供应商与任务路由（T1）
  `
  CREATE TABLE llm_providers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    base_url TEXT NOT NULL,
    api_key TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE TABLE llm_task_routes (
    task TEXT PRIMARY KEY CHECK (task IN ('outline', 'draft', 'extract', 'verify')),
    provider_id INTEGER REFERENCES llm_providers(id) ON DELETE SET NULL,
    model TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  INSERT OR IGNORE INTO llm_task_routes (task) VALUES ('outline'), ('draft'), ('extract'), ('verify');
  `,

  // v2：素材库（T2）——四类素材 + 标签 + FTS5 中文全文检索（ADR-0002：FTS5/BM25 起步）
  // search_text 由应用层用 Intl.Segmenter 预分词（空格连接），供 unicode61 分词器的 FTS5 使用
  `
  CREATE TABLE materials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL CHECK (type IN ('setting', 'trope', 'style', 'skeleton')),
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    source_kind TEXT NOT NULL DEFAULT 'manual' CHECK (source_kind IN ('manual', 'reference')),
    source_book TEXT NOT NULL DEFAULT '',
    source_chapter TEXT NOT NULL DEFAULT '',
    search_text TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE INDEX idx_materials_type ON materials(type);
  CREATE INDEX idx_materials_updated_at ON materials(updated_at DESC);

  CREATE TABLE tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE
  );

  CREATE TABLE material_tags (
    material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (material_id, tag_id)
  );

  CREATE VIRTUAL TABLE materials_fts USING fts5(search_text, content='materials', content_rowid='id');

  CREATE TRIGGER materials_fts_ai AFTER INSERT ON materials BEGIN
    INSERT INTO materials_fts(rowid, search_text) VALUES (new.id, new.search_text);
  END;

  CREATE TRIGGER materials_fts_ad AFTER DELETE ON materials BEGIN
    INSERT INTO materials_fts(materials_fts, rowid, search_text) VALUES ('delete', old.id, old.search_text);
  END;

  CREATE TRIGGER materials_fts_au AFTER UPDATE ON materials BEGIN
    INSERT INTO materials_fts(materials_fts, rowid, search_text) VALUES ('delete', old.id, old.search_text);
    INSERT INTO materials_fts(rowid, search_text) VALUES (new.id, new.search_text);
  END;
  `,

  // v3：书架与书内素材引用（T3）。引用 + 覆写语义：book_materials.overrides 补丁遮蔽全局素材
  // 的同名字段，永不回写；书或素材删除时引用行级联清理，全局素材互不受影响
  `
  CREATE TABLE books (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    genre TEXT NOT NULL DEFAULT '',
    tone TEXT NOT NULL DEFAULT '',
    promise TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE INDEX idx_books_updated_at ON books(updated_at DESC);

  CREATE TABLE book_materials (
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
    overrides TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (book_id, material_id)
  );

  CREATE INDEX idx_book_materials_material ON book_materials(material_id);
  `,

  // v4：拆书提取（T4）——参考书 + 章节（分章落盘，抽取按章断点续跑）+ 抽取确认队列。
  // 确认入库才写入 materials（带参考书溯源）；删除参考书级联清理章与队列，已入库素材不受影响
  `
  CREATE TABLE reference_books (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    format TEXT NOT NULL CHECK (format IN ('txt', 'epub')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE TABLE reference_chapters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    reference_id INTEGER NOT NULL REFERENCES reference_books(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    extract_status TEXT NOT NULL DEFAULT 'pending' CHECK (extract_status IN ('pending', 'done')),
    UNIQUE (reference_id, idx)
  );

  CREATE INDEX idx_reference_chapters_ref ON reference_chapters(reference_id);

  CREATE TABLE extraction_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    reference_id INTEGER NOT NULL REFERENCES reference_books(id) ON DELETE CASCADE,
    chapter_id INTEGER NOT NULL REFERENCES reference_chapters(id) ON DELETE CASCADE,
    type TEXT NOT NULL CHECK (type IN ('setting', 'trope', 'style', 'skeleton')),
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
    resolution TEXT CHECK (resolution IN ('new', 'merge', 'skip')),
    material_id INTEGER REFERENCES materials(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE INDEX idx_extraction_items_ref_status ON extraction_items(reference_id, status);
  `,

  // v5：书骨骼提取与仿写（T5）——重建 extraction_items：chapter_id 改可空（全书级骨骼/仿写条目
  // 不挂具体章），新增 source_skeleton_id 记录仿写来源骨骼（仿写素材确认入库后溯源 chapter 指向它）
  `
  CREATE TABLE extraction_items_v5 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    reference_id INTEGER NOT NULL REFERENCES reference_books(id) ON DELETE CASCADE,
    chapter_id INTEGER REFERENCES reference_chapters(id) ON DELETE CASCADE,
    source_skeleton_id INTEGER REFERENCES materials(id) ON DELETE SET NULL,
    type TEXT NOT NULL CHECK (type IN ('setting', 'trope', 'style', 'skeleton')),
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
    resolution TEXT CHECK (resolution IN ('new', 'merge', 'skip')),
    material_id INTEGER REFERENCES materials(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  INSERT INTO extraction_items_v5
    (id, reference_id, chapter_id, source_skeleton_id, type, title, content, payload, status, resolution, material_id, created_at, updated_at)
  SELECT id, reference_id, chapter_id, NULL, type, title, content, payload, status, resolution, material_id, created_at, updated_at
  FROM extraction_items;

  DROP TABLE extraction_items;
  ALTER TABLE extraction_items_v5 RENAME TO extraction_items;

  CREATE INDEX idx_extraction_items_ref_status ON extraction_items(reference_id, status);
  `,

  // v6：两级大纲（T6）——卷纲挂书下、章纲挂卷下；章纲带状态机
  // （draft→approved→locked，locked 仅可显式解锁回 approved）。删除卷级联删章纲，
  // 删除书级联删全部大纲；含锁定章纲的卷由应用层拒绝删除
  `
  CREATE TABLE volumes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE INDEX idx_volumes_book ON volumes(book_id);

  CREATE TABLE chapter_outlines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    volume_id INTEGER NOT NULL REFERENCES volumes(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'locked')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE INDEX idx_chapter_outlines_volume ON chapter_outlines(volume_id);
  `,

  // v7：事实四表（T8，ADR-0002）——角色运行时/人物关系/时间轴/伏笔账本，全部挂书，
  // 每条事实带来源章（chapter）+ 原文证据（evidence）；删除书级联清理。
  // V1 全部手动 CRUD，章节落稿的自动回灌在后续工单接入
  `
  CREATE TABLE character_states (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    chapter INTEGER NOT NULL,
    category TEXT NOT NULL CHECK (category IN ('injury', 'secret', 'possession', 'realm', 'other')),
    content TEXT NOT NULL,
    evidence TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE INDEX idx_character_states_book ON character_states(book_id);

  CREATE TABLE character_relations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    from_name TEXT NOT NULL,
    to_name TEXT NOT NULL,
    relation TEXT NOT NULL,
    chapter INTEGER NOT NULL,
    evidence TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE INDEX idx_character_relations_book ON character_relations(book_id);

  CREATE TABLE timeline_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    chapter INTEGER NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    evidence TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE INDEX idx_timeline_events_book ON timeline_events(book_id);

  CREATE TABLE foreshadows (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'planted' CHECK (status IN ('planted', 'progressing', 'resolved', 'abandoned')),
    planted_chapter INTEGER NOT NULL,
    target_chapter INTEGER NOT NULL,
    evidence TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE INDEX idx_foreshadows_book ON foreshadows(book_id);
  `,

  // v8：检测阈值配置（T7）——键值表存 8 维检测器的阈值（键白名单由应用层 DEFAULT_DETECTOR_CONFIG
  // 的键集把守，故不加 CHECK 以便日后追加键；种子行即 spec 初始值，均可改）
  `
  CREATE TABLE detector_configs (
    key TEXT PRIMARY KEY,
    value REAL NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  INSERT OR IGNORE INTO detector_configs (key, value) VALUES
    ('lexicalDiversityThreshold', 0.55),
    ('sentenceLengthCVThreshold', 0.35),
    ('trigramRepetitionThreshold', 0.02),
    ('templatePhrasePerKiloWordThreshold', 2),
    ('punctuationCVMin', 0.3),
    ('punctuationCVMax', 0.65),
    ('dialogueRatioMin', 0.05),
    ('dialogueRatioMax', 0.65),
    ('emotionDensityMin', 0.001),
    ('emotionDensityMax', 0.06),
    ('semanticSmoothnessCVThreshold', 0.3);
  `,

  // v9：章节管线骨架（T10）——章节实例 + 版本快照 + 管线状态表。
  // chapters 按（书，章号）唯一，章号即大纲树顺序（packing 的章纲映射规则）；
  // outline_id 记录生成时命中的章纲（章纲被删时置空，标题已快照进 chapters.title）。
  // pipeline_runs 按（书，章号）唯一：阶段推进与 prepare/draft 产物落盘，进程中断后从断点续跑、
  // 不重复调用 LLM；commit 阶段在单事务内写 chapters + chapter_snapshots + 本表。
  `
  CREATE TABLE chapters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    title TEXT NOT NULL,
    outline_id INTEGER REFERENCES chapter_outlines(id) ON DELETE SET NULL,
    content TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (book_id, idx)
  );

  CREATE INDEX idx_chapters_book ON chapters(book_id);

  CREATE TABLE chapter_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL CHECK (source IN ('pipeline', 'edit', 'revert')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE INDEX idx_chapter_snapshots_chapter ON chapter_snapshots(chapter_id);

  CREATE TABLE pipeline_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    stage TEXT NOT NULL DEFAULT 'prepare' CHECK (stage IN ('prepare', 'draft', 'commit', 'done')),
    status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    prepared_view TEXT,
    draft_content TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (book_id, idx)
  );
  `,

  // v10：闭环 verify/fix（T11）——重建 pipeline_runs 扩阶段与状态机，新增指标表与挂起队列表。
  // stage 增 verify/fix；status 增 suspended（fix 轮次用尽或语义冲突挂起待人工裁决）；
  // 沿袭 v5 的表重建手法（SQLite 不能改 CHECK），旧行原样搬入。
  // chapter_metrics 按（书，章号）唯一：每次 verify 完成 upsert，人工编辑正文也重算（纯检测）。
  // pipeline_suspensions：挂起项，round 记录创建时的 fix 轮次（闸门只看当前轮）。
  `
  CREATE TABLE pipeline_runs_v10 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    stage TEXT NOT NULL DEFAULT 'prepare' CHECK (stage IN ('prepare', 'draft', 'verify', 'fix', 'commit', 'done')),
    status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed', 'suspended')),
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    prepared_view TEXT,
    draft_content TEXT,
    fix_rounds INTEGER NOT NULL DEFAULT 0,
    detection_report TEXT,
    semantic_report TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (book_id, idx)
  );

  INSERT INTO pipeline_runs_v10
    (id, book_id, idx, stage, status, attempts, error, prepared_view, draft_content, fix_rounds, detection_report, semantic_report, created_at, updated_at)
  SELECT id, book_id, idx, stage, status, attempts, error, prepared_view, draft_content, 0, NULL, NULL, created_at, updated_at
  FROM pipeline_runs;

  DROP TABLE pipeline_runs;
  ALTER TABLE pipeline_runs_v10 RENAME TO pipeline_runs;

  CREATE TABLE chapter_metrics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    ai_score REAL NOT NULL,
    confidence REAL NOT NULL,
    adjusted_score REAL NOT NULL,
    word_count INTEGER NOT NULL,
    metrics TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (book_id, idx)
  );

  CREATE TABLE pipeline_suspensions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('detection', 'semantic')),
    title TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '{}',
    round INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved')),
    resolution TEXT CHECK (resolution IN ('rewrite', 'ignore', 'fact', 'auto')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE INDEX idx_pipeline_suspensions_book ON pipeline_suspensions(book_id, idx, status);
  `,

  // v11：事实自动回灌（T12，ADR-0002）——四事实表加 origin 来源标记（auto=落稿回灌，manual=人工
  // 维护；无 CHECK，取值由应用层把守），同章自动事实在重复 commit 时整章替换实现幂等；
  // pipeline_runs 加 extract_error 记录回灌失败（回灌失败不阻塞章节提交，可手动重灌）。
  `
  ALTER TABLE character_states ADD COLUMN origin TEXT NOT NULL DEFAULT 'manual';
  ALTER TABLE character_relations ADD COLUMN origin TEXT NOT NULL DEFAULT 'manual';
  ALTER TABLE timeline_events ADD COLUMN origin TEXT NOT NULL DEFAULT 'manual';
  ALTER TABLE foreshadows ADD COLUMN origin TEXT NOT NULL DEFAULT 'manual';
  ALTER TABLE pipeline_runs ADD COLUMN extract_error TEXT;
  `,

  // v12：介入点预设（T13，ADR-0001 两预设）——键值表存管线预设：mode（collaborative=协作
  // 逐章审阅 / auto=全自动连跑）与 auto_run_limit（连跑上限，默认 5）；取值白名单与
  // 范围由应用层把守（同 detector_configs 口径），种子行即默认值。
  `
  CREATE TABLE pipeline_configs (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  INSERT OR IGNORE INTO pipeline_configs (key, value) VALUES ('mode', 'collaborative'), ('auto_run_limit', '5');
  `,

  // v13：作者偏好档案（T14，CONTEXT.md「作者偏好档案」全局单例）——主题偏好 + 创作禁区
  // + 文风样本引用（素材 id 数组，JSON 落盘；素材删除后由读取侧过滤失效引用，单例行 id=1）。
  `
  CREATE TABLE author_profile (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    theme_preference TEXT NOT NULL DEFAULT '',
    taboos TEXT NOT NULL DEFAULT '',
    style_sample_ids TEXT NOT NULL DEFAULT '[]'
  );

  INSERT OR IGNORE INTO author_profile (id) VALUES (1);
  `,

  // v14：前文摘要层（T15）——draft prompt 补进近 K 章滚动摘要（V1 缺口：摘要已按章
  // 落库但不进生成上下文，生成「照章纲盲写」）。K 存管线预设键值表，0=关闭，默认 3。
  `
  INSERT OR IGNORE INTO pipeline_configs (key, value) VALUES ('recent_summaries_limit', '3');
  `,

  // v15：混合装填（T16）——① llm_task_routes 任务 CHECK 扩 embed 并补种子行（SQLite 不能
  // 改 CHECK，沿袭 v5/v10 的表重建手法，旧行原样搬入）；② 通用向量表 doc_embeddings
  // （ADR-0002：向量只是排序增强、不是一致性数据源；entity_type 预留 chapter_block 供
  // 正文向量语义呼应的后续增强，schema 零迁移扩展）。向量存归一化 Float32Array BLOB，
  // 余弦应用层算；model 进行——不同嵌入模型的向量永不混比，换模型由应用层触发重索引。
  `
  CREATE TABLE llm_task_routes_v15 (
    task TEXT PRIMARY KEY CHECK (task IN ('outline', 'draft', 'extract', 'verify', 'embed')),
    provider_id INTEGER REFERENCES llm_providers(id) ON DELETE SET NULL,
    model TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  INSERT INTO llm_task_routes_v15 (task, provider_id, model, enabled, updated_at)
  SELECT task, provider_id, model, enabled, updated_at FROM llm_task_routes;

  DROP TABLE llm_task_routes;
  ALTER TABLE llm_task_routes_v15 RENAME TO llm_task_routes;

  INSERT OR IGNORE INTO llm_task_routes (task) VALUES ('embed');

  CREATE TABLE doc_embeddings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    entity_type TEXT NOT NULL CHECK (entity_type IN ('material', 'chapter_block')),
    entity_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL DEFAULT 0,
    vector BLOB NOT NULL,
    model TEXT NOT NULL,
    dim INTEGER NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (entity_type, entity_id, chunk_index)
  );

  CREATE INDEX idx_doc_embeddings_entity ON doc_embeddings(entity_type, entity_id);
  `,

  // v16：爽点雷达（T18）——① llm_task_routes 任务 CHECK 扩 analyze 并补种子行（表重建手法同上）；
  // ② 语义标注表 radar_marks（kind=thrill 爽点标注 / hook 章末钩子评级），quote 须正文原文，
  //    span 由应用层 indexOf 定位（LLM 不负责坐标）；观测与预警维度，不进重写闸门；
  // ③ pipeline_runs 增 radar_error（雷达回灌与事实回灌同为 commit 旁路，错误分开落盘）；
  // ④ 连续压抑预警窗口存管线预设键值表，默认 3 章。
  `
  CREATE TABLE llm_task_routes_v16 (
    task TEXT PRIMARY KEY CHECK (task IN ('outline', 'draft', 'extract', 'verify', 'embed', 'analyze')),
    provider_id INTEGER REFERENCES llm_providers(id) ON DELETE SET NULL,
    model TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  INSERT INTO llm_task_routes_v16 (task, provider_id, model, enabled, updated_at)
  SELECT task, provider_id, model, enabled, updated_at FROM llm_task_routes;

  DROP TABLE llm_task_routes;
  ALTER TABLE llm_task_routes_v16 RENAME TO llm_task_routes;

  INSERT OR IGNORE INTO llm_task_routes (task) VALUES ('analyze');

  ALTER TABLE pipeline_runs ADD COLUMN radar_error TEXT;

  CREATE TABLE radar_marks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('thrill', 'hook')),
    type TEXT NOT NULL,
    quote TEXT NOT NULL DEFAULT '',
    intensity INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL DEFAULT '',
    span_start INTEGER,
    span_end INTEGER,
    origin TEXT NOT NULL DEFAULT 'auto' CHECK (origin IN ('auto', 'manual')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE INDEX idx_radar_marks_chapter ON radar_marks(book_id, idx);

  INSERT OR IGNORE INTO pipeline_configs (key, value) VALUES ('radar_depression_window', '3');
  `,

  // v17：正文向量（T19）——doc_embeddings 重建，去掉 v15 误设的 entity_id → materials 外键：
  // entity_type 预留 chapter_block 时该外键使预留落空（章节行 id 会被 FK 校验拦截）。
  // 级联改为应用层 hook：素材删除 / 删书 / 章节重灌整章替换，各有明确调用点（见 embeddings/store.ts）。
  `
  CREATE TABLE doc_embeddings_v17 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    entity_type TEXT NOT NULL CHECK (entity_type IN ('material', 'chapter_block')),
    entity_id INTEGER NOT NULL,
    chunk_index INTEGER NOT NULL DEFAULT 0,
    vector BLOB NOT NULL,
    model TEXT NOT NULL,
    dim INTEGER NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (entity_type, entity_id, chunk_index)
  );

  INSERT INTO doc_embeddings_v17 (id, entity_type, entity_id, chunk_index, vector, model, dim, updated_at)
  SELECT id, entity_type, entity_id, chunk_index, vector, model, dim, updated_at FROM doc_embeddings;

  DROP TABLE doc_embeddings;
  ALTER TABLE doc_embeddings_v17 RENAME TO doc_embeddings;

  CREATE INDEX idx_doc_embeddings_entity ON doc_embeddings(entity_type, entity_id);
  `,

  // v18：跨章自相似报告配置（T20）——排除相邻章窗口 / 相似度阈值 / top-K，存管线预设键值表。
  `
  INSERT OR IGNORE INTO pipeline_configs (key, value) VALUES
    ('similarity_exclude_window', '5'), ('similarity_threshold', '0.85'), ('similarity_top_k', '20');
  `,

  // v19：任务路由支持思考力度覆写（#65）——effort 可空：NULL=未配置，回退 LLM_STRUCTURED_EFFORT
  // 环境变量默认（结构化任务 low、创意任务网关默认）；页面按任务粒度覆写后运行时即时生效。
  // 只加可空列，无需表重建。
  `
  ALTER TABLE llm_task_routes ADD COLUMN effort TEXT CHECK (effort IN ('low', 'medium', 'high'));
  `,

  // v20：供应商区分模型类型（#76）——chat 大模型与 embedding 模型混在统一列表易误路由
  // （chat 任务指到 bge-m3 运行时才神秘失败）。存量默认 'chat' 兼容；embed 路由当前指向的
  // 供应商自动标 'embedding'（存量组合不丢路由关系）。
  `
  ALTER TABLE llm_providers ADD COLUMN kind TEXT NOT NULL DEFAULT 'chat' CHECK (kind IN ('chat', 'embedding'));

  UPDATE llm_providers SET kind = 'embedding'
  WHERE id IN (SELECT provider_id FROM llm_task_routes WHERE task = 'embed' AND provider_id IS NOT NULL);
  `,

  // v21：异步任务模型（#67 D1）——连跑/单章生成脱离 HTTP 请求，进程内后台执行（202 立即
  // 返回，GET 轮询，POST 停止写 stopping；优雅停=当前章 commit 后停，不产生半成品章）。
  // summary JSON 落汇总（完成章数/字数/挂起数/耗时/停止原因）；current_idx 供进度轮询。
  // 进程重启后 running/stopping 惰性标 interrupted（章节断点在 pipeline_runs，续跑幂等）。
  `
  CREATE TABLE batch_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK (scope IN ('batch', 'single')),
    status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'stopping', 'done', 'interrupted')),
    target_idx INTEGER,
    current_idx INTEGER,
    stop_message TEXT,
    summary TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    finished_at TEXT
  );

  CREATE INDEX idx_batch_runs_book ON batch_runs(book_id, status);
  `,
  // v22：供应商持久化模型列表（#99）——设置页拉取的可用模型随保存落库，
  // 任务路由覆写模型下拉复用；存量供应商默认空列表（覆写模型保持手填）
  `
  ALTER TABLE llm_providers ADD COLUMN models_json TEXT NOT NULL DEFAULT '[]';
  `,

  // v23：拆书任务后台化（#124）——抽取循环脱离 HTTP 请求（照抄 #67 正文跑批模式：202 立即
  // 返回，GET 轮询，POST 停止写 stopping，worker 在批间优雅停）。部分唯一索引硬保证单书单
  // 活跃任务（并发发起第二个 INSERT 直接违反约束 → 409，#121 TOCTOU 教训的库级兜底）。
  // 失败章即收尾（语义同旧前端循环），重发新任务续跑；断点仍在 reference_chapters.extract_status。
  `
  CREATE TABLE reference_extract_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    reference_id INTEGER NOT NULL REFERENCES reference_books(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'stopping', 'done', 'interrupted')),
    stop_message TEXT,
    summary TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    finished_at TEXT
  );

  CREATE INDEX idx_reference_extract_runs_ref ON reference_extract_runs(reference_id, status);
  CREATE UNIQUE INDEX idx_reference_extract_runs_active ON reference_extract_runs(reference_id) WHERE status IN ('running', 'stopping');
  `,
  // v?：书契约扩展——全书卷规划（规划总卷数 + 主线弧文本，#153）；planned_volumes NULL = 未规划
  `
  ALTER TABLE books ADD COLUMN planned_volumes INTEGER;
  ALTER TABLE books ADD COLUMN arc_plan TEXT NOT NULL DEFAULT '';
  `,
  // 语义冲突自动修复轮独立计数（#165）——与检测 fix_rounds 分开，互不挤占
  `
  ALTER TABLE pipeline_runs ADD COLUMN semantic_fix_rounds INTEGER NOT NULL DEFAULT 0;
  `,
  // 章节字数治理（#169）：目标章长（书契约扩展，NULL 回退默认 3000）+ 字数轮独立计数
  `
  ALTER TABLE books ADD COLUMN target_chapter_length INTEGER;
  ALTER TABLE pipeline_runs ADD COLUMN length_fix_rounds INTEGER NOT NULL DEFAULT 0;
  `,
];
