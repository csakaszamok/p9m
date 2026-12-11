/** Without DEFAULT_TEMPLATE (or empty): no starter stack, so a new sandbox need not wait for its inner Docker. */
export const BUILTIN_DEFAULT_TEMPLATE = 'empty'

/** The template a create without one gets. */
export const defaultTemplateName = (env: NodeJS.ProcessEnv = process.env): string => env.DEFAULT_TEMPLATE || BUILTIN_DEFAULT_TEMPLATE
