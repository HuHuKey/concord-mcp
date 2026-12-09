import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { concordDir, userHome } from '../config/paths.js';
import {
  acpRuntimeCatalogFileSchema,
  checkRoleDecoupling,
  dynamicSlotWildcard,
  formationSchema,
  matchesDynamicSlot,
  parseRoleMarkdown,
  parseYamlWithSchema,
  recipeSchema,
  topicSchema,
  type AcpRuntimeEntry,
  type FormationTemplate,
  type RecipeTemplate,
  type RoleTemplate,
  type TemplateSource,
  type TopicTemplate,
} from './schemas.js';

export interface TemplateCatalog {
  readonly roles: ReadonlyMap<string, RoleTemplate>;
  readonly formations: ReadonlyMap<string, FormationTemplate>;
  readonly topics: ReadonlyMap<string, TopicTemplate>;
  readonly runtimes: ReadonlyMap<string, AcpRuntimeEntry>;
  readonly recipes: ReadonlyMap<string, RecipeTemplate>;
  readonly searchedRoots: readonly { source: TemplateSource; dir: string }[];
}

export interface LoadCatalogOptions {
  readonly repoRoot?: string | undefined;
  readonly customDir?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly builtinDir?: string | undefined;
}

/** Locate the packaged `templates/` directory by walking up from this module. */
export function findBuiltinTemplatesDir(moduleUrl: string = import.meta.url): string {
  let directory = dirname(fileURLToPath(moduleUrl));
  for (let depth = 0; depth < 7; depth += 1) {
    const candidate = join(directory, 'templates');
    if (existsSync(join(candidate, 'runtimes', 'acp.yaml'))) {
      return candidate;
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw new Error('Could not locate built-in Concord templates directory.');
}

function listFilesWithExtensions(dir: string, extensions: readonly string[]): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    return [];
  }
  return readdirSync(dir)
    .filter((entry) => extensions.includes(extname(entry).toLowerCase()))
    .sort((left, right) => left.localeCompare(right))
    .map((entry) => join(dir, entry));
}

function loadLayerIntoMaps(
  rootDir: string,
  source: TemplateSource,
  roles: Map<string, RoleTemplate>,
  formations: Map<string, FormationTemplate>,
  topics: Map<string, TopicTemplate>,
  runtimes: Map<string, AcpRuntimeEntry>,
  recipes: Map<string, RecipeTemplate>,
): void {
  for (const filePath of listFilesWithExtensions(join(rootDir, 'roles'), ['.md'])) {
    const role = parseRoleMarkdown(readFileSync(filePath, 'utf8'), source, filePath);
    roles.set(role.id, role);
  }

  for (const filePath of listFilesWithExtensions(join(rootDir, 'formations'), ['.yaml', '.yml'])) {
    const spec = parseYamlWithSchema(readFileSync(filePath, 'utf8'), formationSchema, filePath);
    formations.set(spec.id, { spec, source, filePath });
  }

  for (const filePath of listFilesWithExtensions(join(rootDir, 'topics'), ['.yaml', '.yml'])) {
    const spec = parseYamlWithSchema(readFileSync(filePath, 'utf8'), topicSchema, filePath);
    topics.set(spec.id, { spec, source, filePath });
  }

  for (const filePath of listFilesWithExtensions(join(rootDir, 'runtimes'), ['.yaml', '.yml'])) {
    const parsed = parseYamlWithSchema(
      readFileSync(filePath, 'utf8'),
      acpRuntimeCatalogFileSchema,
      filePath,
    );
    for (const runtime of parsed.runtimes) {
      runtimes.set(runtime.id, { spec: runtime, source, filePath });
    }
  }

  for (const filePath of listFilesWithExtensions(join(rootDir, 'recipes'), ['.yaml', '.yml'])) {
    const spec = parseYamlWithSchema(readFileSync(filePath, 'utf8'), recipeSchema, filePath);
    recipes.set(spec.id, { spec, source, filePath });
  }
}

/**
 * Load templates across cascading roots in ascending precedence:
 * `builtin` < `user` (`~/.concord/templates`) < `workspace` (`<repo>/.concord/templates`) < `custom`.
 */
export function loadTemplateCatalog(options: LoadCatalogOptions = {}): TemplateCatalog {
  const env = options.env ?? process.env;
  const builtinRoot = options.builtinDir ?? findBuiltinTemplatesDir();
  const candidates: { source: TemplateSource; dir: string }[] = [
    { source: 'builtin', dir: resolve(builtinRoot) },
    { source: 'user', dir: resolve(join(userHome(env), '.concord', 'templates')) },
  ];

  if (options.repoRoot !== undefined && options.repoRoot.trim() !== '') {
    candidates.push({
      source: 'workspace',
      dir: resolve(join(concordDir(options.repoRoot), 'templates')),
    });
  }

  if (options.customDir !== undefined && options.customDir.trim() !== '') {
    const customPath = resolve(options.customDir);
    if (!existsSync(customPath) || !statSync(customPath).isDirectory()) {
      throw new Error(`Custom templates directory does not exist: ${customPath}`);
    }
    candidates.push({ source: 'custom', dir: customPath });
  }

  const roles = new Map<string, RoleTemplate>();
  const formations = new Map<string, FormationTemplate>();
  const topics = new Map<string, TopicTemplate>();
  const runtimes = new Map<string, AcpRuntimeEntry>();
  const recipes = new Map<string, RecipeTemplate>();
  const searchedRoots: { source: TemplateSource; dir: string }[] = [];

  for (const candidate of candidates) {
    if (!existsSync(candidate.dir) || !statSync(candidate.dir).isDirectory()) {
      continue;
    }
    searchedRoots.push(candidate);
    loadLayerIntoMaps(
      candidate.dir,
      candidate.source,
      roles,
      formations,
      topics,
      runtimes,
      recipes,
    );
  }

  return { roles, formations, topics, runtimes, recipes, searchedRoots };
}

/** Load a recipe by catalog id or by an explicit `.yaml`/`.yml` file path. */
export function resolveRecipe(catalog: TemplateCatalog, idOrPath: string): RecipeTemplate {
  const byId = catalog.recipes.get(idOrPath);
  if (byId !== undefined) {
    return byId;
  }
  const resolved = resolve(idOrPath);
  if (existsSync(resolved) && statSync(resolved).isFile()) {
    const spec = parseYamlWithSchema(readFileSync(resolved, 'utf8'), recipeSchema, resolved);
    return { spec, source: 'custom', filePath: resolved };
  }
  const known = [...catalog.recipes.keys()].join(', ') || 'none';
  throw new Error(`Unknown recipe "${idOrPath}". Available recipes: ${known}`);
}

/** Load a topic by catalog id or by an explicit `.yaml`/`.yml` file path. */
export function resolveTopic(catalog: TemplateCatalog, idOrPath: string): TopicTemplate {
  const byId = catalog.topics.get(idOrPath);
  if (byId !== undefined) {
    return byId;
  }
  const resolved = resolve(idOrPath);
  if (existsSync(resolved) && statSync(resolved).isFile()) {
    const spec = parseYamlWithSchema(readFileSync(resolved, 'utf8'), topicSchema, resolved);
    return { spec, source: 'custom', filePath: resolved };
  }
  const known = [...catalog.topics.keys()].join(', ') || 'none';
  throw new Error(`Unknown topic "${idOrPath}". Available topics: ${known}`);
}

export interface CatalogValidationReport {
  readonly ok: boolean;
  readonly counts: {
    readonly roles: number;
    readonly formations: number;
    readonly topics: number;
    readonly runtimes: number;
    readonly recipes: number;
  };
  readonly issues: readonly string[];
}

/** Validate cross-references and strict Role-vs-ACP decoupling across a loaded catalog. */
export function validateTemplateCatalog(catalog: TemplateCatalog): CatalogValidationReport {
  const issues: string[] = [];

  for (const role of catalog.roles.values()) {
    issues.push(...checkRoleDecoupling(role));
  }

  for (const formation of catalog.formations.values()) {
    const slotNames = new Set(Object.keys(formation.spec.slots));
    const wildcard = dynamicSlotWildcard(formation.spec);

    if (
      formation.spec.dynamic_slots !== undefined &&
      !catalog.roles.has(formation.spec.dynamic_slots.default_role)
    ) {
      issues.push(
        `Formation "${formation.spec.id}" dynamic_slots references missing default_role "${formation.spec.dynamic_slots.default_role}".`,
      );
    }

    for (const [slotName, slot] of Object.entries(formation.spec.slots)) {
      if (!catalog.roles.has(slot.default_role)) {
        issues.push(
          `Formation "${formation.spec.id}" slot "${slotName}" references missing default_role "${slot.default_role}".`,
        );
      }
    }
    for (const phase of formation.spec.protocol.phases) {
      const validActor =
        slotNames.has(phase.actor) || (wildcard !== undefined && phase.actor === wildcard);
      if (!validActor) {
        issues.push(
          `Formation "${formation.spec.id}" phase ${String(phase.step)} references unknown actor slot "${phase.actor}".`,
        );
      }
      for (const target of phase.targets) {
        const validTarget =
          target === 'all' ||
          slotNames.has(target) ||
          (wildcard !== undefined && target === wildcard);
        if (!validTarget) {
          issues.push(
            `Formation "${formation.spec.id}" phase ${String(phase.step)} references unknown target slot "${target}".`,
          );
        }
      }
    }
  }

  for (const recipe of catalog.recipes.values()) {
    const formation = catalog.formations.get(recipe.spec.formation);
    if (formation === undefined) {
      issues.push(
        `Recipe "${recipe.spec.id}" references unknown formation "${recipe.spec.formation}".`,
      );
      continue;
    }
    if (recipe.spec.topic_id !== undefined && !catalog.topics.has(recipe.spec.topic_id)) {
      issues.push(
        `Recipe "${recipe.spec.id}" references unknown topic_id "${recipe.spec.topic_id}".`,
      );
    }
    for (const [slotName, binding] of Object.entries(recipe.spec.bindings)) {
      const isKnownSlot =
        formation.spec.slots[slotName] !== undefined ||
        matchesDynamicSlot(slotName, formation.spec);
      if (!isKnownSlot) {
        issues.push(
          `Recipe "${recipe.spec.id}" binds unknown slot "${slotName}" for formation "${formation.spec.id}".`,
        );
      }
      if (binding.role !== undefined && !catalog.roles.has(binding.role)) {
        issues.push(
          `Recipe "${recipe.spec.id}" slot "${slotName}" references unknown role "${binding.role}".`,
        );
      }
      if (binding.acp !== undefined && !catalog.runtimes.has(binding.acp)) {
        issues.push(
          `Recipe "${recipe.spec.id}" slot "${slotName}" references unknown ACP runtime "${binding.acp}".`,
        );
      }
    }
  }

  return {
    ok: issues.length === 0,
    counts: {
      roles: catalog.roles.size,
      formations: catalog.formations.size,
      topics: catalog.topics.size,
      runtimes: catalog.runtimes.size,
      recipes: catalog.recipes.size,
    },
    issues,
  };
}
