import { load } from 'js-yaml';
import { z } from 'zod';

export const TEMPLATE_SOURCES = ['builtin', 'user', 'workspace', 'custom'] as const;
export type TemplateSource = (typeof TEMPLATE_SOURCES)[number];

export const ROLE_ACCESS_MODES = ['read_only', 'write_scoped'] as const;
export type RoleAccessMode = (typeof ROLE_ACCESS_MODES)[number];

export const RECORD_UPDATE_KINDS = [
  'intent',
  'progress',
  'assumption',
  'decision',
  'question',
  'answer',
  'blocker',
  'finding',
] as const;
export type RecordUpdateKind = (typeof RECORD_UPDATE_KINDS)[number];

const templateIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/u, {
    error: 'Template id must be lowercase alphanumeric with hyphens or underscores.',
  });

const nonEmptyLineSchema = z.string().trim().min(1);

export const roleFrontmatterSchema = z.object({
  id: templateIdSchema,
  name: nonEmptyLineSchema.optional(),
  default_alias: z.string().trim().min(1).max(64),
  access_mode: z.enum(ROLE_ACCESS_MODES).default('read_only'),
  summary: nonEmptyLineSchema.optional(),
  capabilities: z.array(nonEmptyLineSchema).default([]),
  output_contract: z
    .object({
      must_record: z.array(z.enum(RECORD_UPDATE_KINDS)).default([]),
      deliverable_hint: nonEmptyLineSchema.optional(),
    })
    .optional(),
});

export type RoleFrontmatter = z.infer<typeof roleFrontmatterSchema>;

export interface RoleTemplate {
  readonly id: string;
  readonly name: string;
  readonly defaultAlias: string;
  readonly accessMode: RoleAccessMode;
  readonly summary?: string | undefined;
  readonly capabilities: readonly string[];
  readonly mustRecord: readonly RecordUpdateKind[];
  readonly deliverableHint?: string | undefined;
  readonly body: string;
  readonly source: TemplateSource;
  readonly filePath: string;
}

export const formationSlotSchema = z.object({
  default_role: templateIdSchema,
  alias: z.string().trim().min(1).max(64),
  description: nonEmptyLineSchema.optional(),
  is_coordinator: z.boolean().default(false),
  optional: z.boolean().default(false),
});

export type FormationSlotSpec = z.infer<typeof formationSlotSchema>;

export const dynamicSlotTemplateSchema = z.object({
  prefix: z
    .string()
    .trim()
    .min(2)
    .max(32)
    .regex(/^[a-z][a-z0-9_]*_$/u, {
      error: 'dynamic_slots.prefix must start with a lowercase letter and end with "_".',
    }),
  default_role: templateIdSchema,
  alias_prefix: z.string().trim().min(1).max(48),
  description: nonEmptyLineSchema.optional(),
});

export type DynamicSlotTemplateSpec = z.infer<typeof dynamicSlotTemplateSchema>;

export const formationPhaseSchema = z.object({
  step: z.number().int().positive(),
  actor: z.string().trim().min(1),
  targets: z.array(z.string().trim().min(1)).default([]),
  action: nonEmptyLineSchema,
  expects_reply: z.boolean().optional(),
});

export type FormationPhaseSpec = z.infer<typeof formationPhaseSchema>;

export const formationSchema = z.object({
  id: templateIdSchema,
  name: nonEmptyLineSchema,
  summary: nonEmptyLineSchema,
  reference: nonEmptyLineSchema.optional(),
  max_rounds: z.number().int().min(1).max(20).default(2),
  finish_outcome: z.enum(['review_ready', 'complete']).default('complete'),
  slots: z.record(z.string().trim().min(1), formationSlotSchema),
  dynamic_slots: dynamicSlotTemplateSchema.optional(),
  protocol: z.object({
    convergence_rule: nonEmptyLineSchema,
    phases: z.array(formationPhaseSchema).min(1),
  }),
});

export type FormationSpec = z.infer<typeof formationSchema>;

export interface FormationTemplate {
  readonly spec: FormationSpec;
  readonly source: TemplateSource;
  readonly filePath: string;
}

export const topicSlotScopeSchema = z.object({
  expected_files: z.array(nonEmptyLineSchema).default([]),
  modules: z.array(nonEmptyLineSchema).default([]),
  notes: nonEmptyLineSchema.optional(),
});

export const topicSchema = z.object({
  id: templateIdSchema,
  task_prefix: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/u, {
      error: 'task_prefix must contain only ASCII letters, digits, hyphens, or underscores.',
    }),
  title: nonEmptyLineSchema,
  goal: nonEmptyLineSchema,
  background: nonEmptyLineSchema.optional(),
  context_refs: z.array(nonEmptyLineSchema).default([]),
  frozen_paths: z.array(nonEmptyLineSchema).default([]),
  deliverable: nonEmptyLineSchema.optional(),
  modules: z.array(nonEmptyLineSchema).default([]),
  risk_tags: z.array(nonEmptyLineSchema).default([]),
  slot_scopes: z.record(z.string().trim().min(1), topicSlotScopeSchema).default({}),
});

export type TopicSpec = z.infer<typeof topicSchema>;

export interface TopicTemplate {
  readonly spec: TopicSpec;
  readonly source: TemplateSource;
  readonly filePath: string;
}

export const JOIN_MODES = ['wake_opt_in', 'native_hook', 'manual_or_cli'] as const;
export type JoinMode = (typeof JOIN_MODES)[number];

export const acpRuntimeSpecSchema = z.object({
  id: templateIdSchema,
  name: nonEmptyLineSchema,
  concord_kind: nonEmptyLineSchema,
  join_mode: z.enum(JOIN_MODES).default('wake_opt_in'),
  pass_kind_in_start_work: z.boolean().default(false),
  requires_explicit_agent_id: z.boolean().default(false),
  launch_hint: nonEmptyLineSchema.optional(),
  notes: nonEmptyLineSchema.optional(),
});

export type AcpRuntimeSpec = z.infer<typeof acpRuntimeSpecSchema>;

export const acpRuntimeCatalogFileSchema = z.object({
  runtimes: z.array(acpRuntimeSpecSchema).min(1),
});

export interface AcpRuntimeEntry {
  readonly spec: AcpRuntimeSpec;
  readonly source: TemplateSource;
  readonly filePath: string;
}

export const recipeSlotBindingSchema = z.object({
  role: templateIdSchema.optional(),
  alias: z.string().trim().min(1).max(64).optional(),
  acp: templateIdSchema.optional(),
  task_id: nonEmptyLineSchema.optional(),
  expected_files: z.array(nonEmptyLineSchema).optional(),
  modules: z.array(nonEmptyLineSchema).optional(),
  worktree: nonEmptyLineSchema.optional(),
  branch: nonEmptyLineSchema.optional(),
  notes: nonEmptyLineSchema.optional(),
});

export type RecipeSlotBinding = z.infer<typeof recipeSlotBindingSchema>;

export const inlineTopicSchema = topicSchema.partial({ id: true }).extend({
  id: templateIdSchema.default('inline-topic'),
});

export const recipeSchema = z
  .object({
    id: templateIdSchema,
    name: nonEmptyLineSchema.optional(),
    formation: templateIdSchema,
    max_rounds: z.number().int().min(1).max(20).optional(),
    include_optional_slots: z.boolean().default(false),
    topic_id: templateIdSchema.optional(),
    topic: inlineTopicSchema.optional(),
    bindings: z.record(z.string().trim().min(1), recipeSlotBindingSchema).default({}),
  })
  .refine((val) => val.topic_id !== undefined || val.topic !== undefined, {
    error: 'Recipe must specify either topic_id or an inline topic block.',
  });

export type RecipeSpec = z.infer<typeof recipeSchema>;

export interface RecipeTemplate {
  readonly spec: RecipeSpec;
  readonly source: TemplateSource;
  readonly filePath: string;
}

/** Check whether `slotName` is valid as a dynamic worker slot under `formation`. */
export function matchesDynamicSlot(slotName: string, formation: FormationSpec): boolean {
  const dyn = formation.dynamic_slots;
  if (dyn === undefined || !slotName.startsWith(dyn.prefix)) {
    return false;
  }
  const suffix = slotName.slice(dyn.prefix.length);
  return /^[a-z0-9][a-z0-9_-]*$/u.test(suffix);
}

/** Return the wildcard token (e.g. `worker_*`) for a formation's dynamic slots, if configured. */
export function dynamicSlotWildcard(formation: FormationSpec): string | undefined {
  return formation.dynamic_slots === undefined ? undefined : `${formation.dynamic_slots.prefix}*`;
}

/** Parse YAML text and validate it against a Zod schema with no type assertions. */
export function parseYamlWithSchema<T>(
  rawYaml: string,
  schema: z.ZodType<T>,
  sourceLabel: string,
): T {
  let parsedYaml: unknown;
  try {
    parsedYaml = load(rawYaml);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse YAML in ${sourceLabel}: ${detail}`, { cause: error });
  }
  const result = schema.safeParse(parsedYaml);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid schema in ${sourceLabel}: ${issues}`);
  }
  return result.data;
}

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/u;

/** Parse a Role Markdown file with YAML frontmatter and prompt body. */
export function parseRoleMarkdown(
  rawMarkdown: string,
  source: TemplateSource,
  filePath: string,
): RoleTemplate {
  const match = FRONTMATTER_PATTERN.exec(rawMarkdown.trimStart());
  if (match === null) {
    throw new Error(
      `Role template ${filePath} must begin with YAML frontmatter delimited by --- lines.`,
    );
  }
  const yamlBlock = match[1] ?? '';
  const body = (match[2] ?? '').trim();
  if (body === '') {
    throw new Error(`Role template ${filePath} must contain a non-empty Markdown prompt body.`);
  }
  const frontmatter = parseYamlWithSchema(yamlBlock, roleFrontmatterSchema, filePath);
  return {
    id: frontmatter.id,
    name: frontmatter.name ?? frontmatter.default_alias,
    defaultAlias: frontmatter.default_alias,
    accessMode: frontmatter.access_mode,
    ...(frontmatter.summary === undefined ? {} : { summary: frontmatter.summary }),
    capabilities: frontmatter.capabilities,
    mustRecord: frontmatter.output_contract?.must_record ?? [],
    ...(frontmatter.output_contract?.deliverable_hint === undefined
      ? {}
      : { deliverableHint: frontmatter.output_contract.deliverable_hint }),
    body,
    source,
    filePath,
  };
}

/**
 * Concrete ACP / CLI identifiers that must never be hardcoded inside reusable
 * role prompts (`roles/*.md`), keeping role definitions decoupled from ACP harnesses.
 */
const COUPLED_ACP_TOKENS: readonly RegExp[] = [
  /\bclaude-code\b/iu,
  /\bqodercli\b/iu,
  /\bcodebuddy\b/iu,
  /\bdsh-assign\b/iu,
  /--dangerously-skip-permissions\b/iu,
  /--dangerously-bypass-approvals-and-sandbox\b/iu,
  /\b(?:codex|claude|qoder|codebuddy|deepseek|antigravity):[a-f0-9]{6,}\b/iu,
];

/** Return decoupling violations if a role prompt hardcodes concrete ACP harnesses or session ids. */
export function checkRoleDecoupling(role: RoleTemplate): string[] {
  const violations: string[] = [];
  for (const pattern of COUPLED_ACP_TOKENS) {
    const match = pattern.exec(role.body);
    if (match !== null) {
      violations.push(
        `Role "${role.id}" (${role.filePath}) hardcodes ACP-specific token "${match[0]}" in prompt body.`,
      );
    }
  }
  return violations;
}
