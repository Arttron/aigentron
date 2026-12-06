-- A deleted project's knowledge bases are archived instead of becoming global; a task may name the bases it uses.
ALTER TABLE "KnowledgeBase" ADD COLUMN "archivedAt" TIMESTAMP(3);
ALTER TABLE "KnowledgeBase" ADD COLUMN "archivedFrom" TEXT;
ALTER TABLE "Task" ADD COLUMN "knowledgeBases" TEXT;
