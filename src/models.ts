/** Model catalogue advertised to clients and the default Bedrock model. */

/** Bedrock model used when a request names none. Override with BEDROCK_DEFAULT_MODEL. */
export const STATIC_MODEL_ID = process.env.BEDROCK_DEFAULT_MODEL ?? 'zai.glm-5';

/** OpenAI-style `created` timestamp (Unix seconds) for catalogue entries. */
const CATALOGUE_CREATED = 1747958400;

const entries: Array<[id: string, ownedBy: string]> = [
  [STATIC_MODEL_ID, 'aws-bedrock'],
  ['deepseek/deepseek-v4-flash-0731', 'deepseek'],
  ['deepseek-v4-flash', 'deepseek'],
  ['deepseek-v4', 'deepseek'],
  ['anthropic/claude-fable-5', 'anthropic'],
  ['fable-5', 'anthropic'],
  ['claude-fable-5', 'anthropic'],
  ['qwen/qwen3.8-max', 'qwen'],
  ['qwen-3.8-max', 'qwen'],
];

/** Response body for GET /v1/models (Claude Code reads this on startup). */
export const AVAILABLE_MODELS = entries.map(([id, ownedBy]) => ({
  id,
  object: 'model',
  created: CATALOGUE_CREATED,
  owned_by: ownedBy,
}));
