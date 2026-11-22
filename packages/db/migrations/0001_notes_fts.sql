-- 笔记全文检索。Drizzle 不支持虚拟表，这里手写。
-- trigram 分词器能直接搜中文子串（不需要分词），代价是索引大一些、查询至少 3 个字符。
CREATE VIRTUAL TABLE `notes_fts` USING fts5(
  `path` UNINDEXED,
  `title`,
  `body`,
  tokenize = 'trigram'
);
