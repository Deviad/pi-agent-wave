// Plain ESM twin source for vm-tools.mjs, which runs under plain node and cannot strip .ts under node_modules.
export const SPEC_RECIPE_LIMITS = Object.freeze({ version: 1, stringBytes: 1024, recipeBytes: 8192, listItems: 32 });

export const RECIPE_LIMIT_DESCRIPTION =
	`Per-recipe limits: strings at most ${SPEC_RECIPE_LIMITS.stringBytes} UTF-8 bytes (multibyte and escapes count their UTF-8 bytes), ` +
	`whole recipe at most ${SPEC_RECIPE_LIMITS.recipeBytes} canonical UTF-8 bytes, and at most ${SPEC_RECIPE_LIMITS.listItems} entries per bounded ` +
	`recipe list (obligations, artifacts, collaborators, decisions, steps, cases, exclusions, proofRefs). Stricter field bounds still apply ` +
	`(id pattern ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$, step target 0..31, minItems 1 on non-optional lists, single-line no code fences or control chars). ` +
	`These recipe limits apply to each recipe separately, never to the whole plan envelope (outer slice/unit/step caps apply separately).`;
