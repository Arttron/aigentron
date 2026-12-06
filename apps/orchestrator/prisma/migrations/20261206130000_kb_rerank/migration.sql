-- A knowledge base may name a reranker: a provider of type "rerank" and its model.
ALTER TABLE "KnowledgeBase" ADD COLUMN "rerankProvider" TEXT;
ALTER TABLE "KnowledgeBase" ADD COLUMN "rerankModel" TEXT;
