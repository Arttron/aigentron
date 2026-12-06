import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { SLUG_RE } from '../../projects/project-core';

export class CreateTaskDto {
  @IsString()
  @MinLength(1)
  @MaxLength(20000)
  prompt!: string;

  /** Slug of the project the task belongs to (default = the default project; a subtask follows its parent). */
  @IsOptional()
  @IsString()
  @Matches(SLUG_RE, { message: 'project must be a project slug' })
  project?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  /** Optional named agent (see ./agent/agents/<name>.md). */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  agentName?: string;

  /** Filenames already uploaded to this task, bound to the first message. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  attachments?: string[];

  /** When false, the task is created but not queued — the client uploads
   *  attachments first, then calls /start. Defaults to true. */
  @IsOptional()
  @IsBoolean()
  autostart?: boolean;

  /** `ask` = a question: answered in a light run (no worktree, verification or status report), on the cheap model chosen in Settings. */
  @IsOptional()
  @IsIn(['task', 'ask'])
  kind?: 'task' | 'ask';

  /** Knowledge bases (names) connected to the task; its subtasks get them too. Absent = the global bases and the project's. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  knowledgeBases?: string[];

  /** Parent task id when creating a subtask (decomposition). */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  parentId?: string;

  /** External origin, e.g. "telegram:<chatId>" (set by channel adapters, not the UI). */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  createdByChannel?: string;

  /** Provider (model endpoint) to run on, overriding the agent/default. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  provider?: string;

  /** Ids of related tasks whose summaries fold into this task's context. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  references?: string[];
}
