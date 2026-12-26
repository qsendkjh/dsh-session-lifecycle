/**
 * Minimal, dependency-free `defineTool`.
 *
 * A profile plugin lives outside the DSH application's module graph, so it
 * cannot import `@deepseek-ai/dsh-tools` by bare specifier (the app's core
 * packages live inside app.asar and are not installed in the profile).
 * This helper produces the exact registry-ready shape that
 * `ctx.tools.register()` expects: a model-facing JSON Schema, an output
 * contract, and an `execute` that runs after argument validation.
 */

/**
 * @param {{
 *   name: string,
 *   description: string,
 *   parameters?: Record<string, { type?: string, description?: string, required?: boolean, enum?: unknown[], default?: unknown, items?: any, properties?: any }>,
 *   output: { schema: Record<string, unknown>, render: (args: any, value: any) => any[] },
 *   timeoutMs?: number,
 *   execute: (args: any, exec: any) => Promise<any>,
 * }} options
 */
export function defineTool(options) {
  const properties = {}
  const required = []
  for (const [key, spec] of Object.entries(options.parameters ?? {})) {
    const schema = { ...spec }
    delete schema.required
    properties[key] = schema
    if (spec.required === true) required.push(key)
  }
  const parameters = {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
  }

  return {
    name: options.name,
    description: options.description,
    parameters,
    output: {
      schema: options.output.schema,
      render(args, value) {
        return options.output.render(args, value)
      },
    },
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    async execute(args, exec) {
      const violations = []
      const input = args !== null && typeof args === 'object' ? args : {}
      for (const key of required) {
        if (input[key] === undefined || input[key] === null) violations.push(`${key}: required`)
      }
      for (const [key, spec] of Object.entries(options.parameters ?? {})) {
        const value = input[key]
        if (value === undefined) continue
        if (spec.type === 'string' && typeof value !== 'string') violations.push(`${key}: expected string`)
        if (spec.type === 'number' && typeof value !== 'number') violations.push(`${key}: expected number`)
        if (spec.type === 'boolean' && typeof value !== 'boolean') violations.push(`${key}: expected boolean`)
        if (Array.isArray(spec.enum) && !spec.enum.includes(value)) violations.push(`${key}: expected one of ${spec.enum.join(', ')}`)
      }
      if (violations.length > 0) throw new Error(`invalid arguments: ${violations.join('; ')}`)
      return options.execute(input, exec)
    },
  }
}
