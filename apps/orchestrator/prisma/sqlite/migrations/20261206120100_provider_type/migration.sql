-- A provider has a type: "chat" (agents, chat) or "embeddings" (knowledge-base vectors).
ALTER TABLE "Provider" ADD COLUMN "type" TEXT NOT NULL DEFAULT 'chat';
