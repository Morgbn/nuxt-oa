import { existsSync, lstatSync, readdirSync, readFileSync, watch } from 'node:fs'
import { useLogger, defineNuxtModule, createResolver, addServerHandler, addImports, addPlugin, addTemplate, addTypeTemplate, updateTemplates } from '@nuxt/kit'
import type { Nuxt } from '@nuxt/schema'
import chalk from 'chalk'
import { defu } from 'defu'
import genTypes, { aliasTypes } from './schema-helpers'
import type { ModuleOptions, Schema, DefsSchema } from './runtime/types'

const logger = useLogger('nuxt-oa')

type Collected = { schemasByName: Record<string, Schema>, defsById: Record<string, DefsSchema> }

/** Read a schemas folder into the collected ones (earlier = higher priority), optionally only some models; returns the model names found */
const readSchemasFolder = (rootFolder: string, { schemasByName, defsById }: Collected, models?: Set<string>) => {
  const found = new Set<string>()
  if (!existsSync(rootFolder) || !lstatSync(rootFolder).isDirectory()) return found
  const stack: [string, string][] = [[rootFolder, '']]
  while (stack.length) {
    const [folder, prefix] = stack.shift()!
    const resolver = createResolver(folder)
    for (const file of readdirSync(folder)) { // Read schemas
      const path = resolver.resolve(file)

      if (lstatSync(path).isDirectory()) {
        const first = file.charAt(0)
        stack.push([path, first === first.toLowerCase() ? prefix : `${prefix}${file}`]) // use folders whose first letter is lowercase as a logical grouping (without naming)
        continue
      }

      const name = `${prefix}${file.split('.').slice(0, -1).join('.')}`
      if (name !== 'defs' && models && !models.has(name)) continue
      const schema = JSON.parse(readFileSync(path, 'utf-8'))
      if (name === 'defs') { // definitions file
        const { $id, definitions } = schema as DefsSchema
        const existing = defsById[$id]
        if (existing) { // extends definitions
          for (const [key, def] of Object.entries(definitions)) {
            existing.definitions[key] ||= def // earlier = higher priority -> don't replace previous def
          }
        } else {
          defsById[$id] = schema
        }
        continue
      }
      found.add(name)
      if (!schemasByName[name]) { // schema file, earlier = higher priority
        schemasByName[name] = schema
      } else if (schemasByName[name].$extends === true) { // merge onto the lower-priority layer's schema
        schemasByName[name] = defu(schemasByName[name], schema)
      }
    }
  }
  return found
}

const getSchemas = (options: ModuleOptions, nuxt: Nuxt, warn = true) => {
  // Get schemas & defs
  const acc: Collected = { schemasByName: {}, defsById: {} }
  const extraFolders: Required<ModuleOptions>['extraSchemas'] = []
  for (const layer of nuxt.options._layers) {
    const oa = layer.config.oa || undefined
    if (oa) {
      if (!options.dbUrl && oa.dbUrl) options.dbUrl = oa.dbUrl // earlier = higher priority
      if (!options.openApiPath && oa.openApiPath) options.openApiPath = oa.openApiPath
      if (!options.scalarPath && oa.scalarPath) options.scalarPath = oa.scalarPath
    }
    const layerResolver = createResolver(layer.cwd)
    for (const extra of oa?.extraSchemas ?? []) extraFolders.push({ ...extra, folder: layerResolver.resolve(extra.folder) })
    readSchemasFolder(layerResolver.resolve(oa?.schemasFolder ?? options.schemasFolder), acc)
  }
  for (const { folder, models } of extraFolders) { // after layers = lower priority
    if (!existsSync(folder)) {
      if (warn) logger.warn(`Extra schemas folder not found: ${folder}`)
      continue
    }
    const found = readSchemasFolder(folder, acc, models && new Set(models))
    const missing = models?.filter(m => !found.has(m))
    if (warn && missing?.length) logger.warn(`Model(s) not found in ${folder}: ${missing.join(', ')}`)
  }
  const { schemasByName, defsById } = acc
  for (const schema of Object.values(schemasByName)) delete schema.$extends // internal directive, fully resolved by now
  const defsSchemas = Object.values(defsById)
  return { schemasByName, defsSchemas, defsById, extraFolders: extraFolders.map(e => e.folder) }
}

export default defineNuxtModule<ModuleOptions>({
  meta: {
    name: 'nuxt-oa',
    configKey: 'oa'
  },
  defaults: {
    dbOptions: {},
    schemasFolder: 'schemas',
    cipherAlgo: 'aes-256-gcm',
    cipherIvSize: 16,
    openApiPath: '/api-doc/openapi.json',
    scalarPath: '/api-doc',
    cipherKey: '',
    dbUrl: '',
    maxBulkSize: 500
  },
  async setup(options, nuxt) {
    const { schemasByName, defsSchemas, defsById, extraFolders } = getSchemas(options, nuxt)

    // Set up runtime configuration
    nuxt.options.oa = { ...options }
    nuxt.options.runtimeConfig.oa = defu(nuxt.options.runtimeConfig.oa, nuxt.options.oa)

    // Transpile runtime
    const { resolve } = createResolver(import.meta.url)
    nuxt.options.build.transpile.push(resolve('runtime'))

    // Auto import server helpers like useOaModel
    nuxt.options.nitro.imports = nuxt.options.nitro.imports || {}
    nuxt.options.nitro.imports.presets = nuxt.options.nitro.imports.presets || []
    nuxt.options.nitro.imports.presets.push({
      from: resolve('runtime/server/helpers/model'),
      imports: ['useOaModel', 'useOaModelAjv']
    })
    nuxt.options.nitro.imports.presets.push({
      from: resolve('runtime/server/helpers/controllers'),
      imports: ['useUserId', 'useGetAll', 'useCreate', 'useBulkCreate', 'useUpdate', 'useBulkUpdate', 'useArchive', 'useBulkArchive', 'useDelete', 'useBulkDelete']
    })
    nuxt.options.nitro.imports.presets.push({
      from: resolve('runtime/server/helpers/router'),
      imports: ['createOaRouter', 'oaHandler', 'oaComponent']
    })
    nuxt.options.nitro.imports.presets.push({
      from: resolve('runtime/server/helpers/db'),
      imports: ['useMongoClient', 'useDb', 'useCol', 'useObjectId']
    })
    // Provide schemas for nitro: one module for auto-imports & `#oa-nitro` (runtime)
    const templateNitro = addTemplate({
      filename: 'oa/nitro.ts',
      write: true,
      getContents: () => [
        `export const oaSchemasByName = ${JSON.stringify(schemasByName)}`,
        `export const oaDefsSchemas = ${JSON.stringify(defsSchemas)}`,
        `export const useOaServerSchema = () => ({ schemasByName: oaSchemasByName, defsSchemas: oaDefsSchemas })`
      ].join('\n')
    })
    nuxt.options.nitro.imports.presets.push({
      from: templateNitro.dst,
      imports: ['oaSchemasByName', 'oaDefsSchemas', 'useOaServerSchema']
    })
    nuxt.options.nitro.virtual = defu(
      {
        '#oa-config': () => `export default ${JSON.stringify(nuxt.options.runtimeConfig.oa)}`,
        '#oa-nitro': () => `export * from '${templateNitro.dst}'`
      },
      nuxt.options.nitro.virtual
    )

    // Add doc routes
    if (options.openApiPath) {
      addServerHandler({
        route: options.openApiPath,
        handler: resolve('runtime/server/openApiPage')
      })
      if (options.scalarPath) {
        addServerHandler({
          route: options.scalarPath,
          handler: resolve('runtime/server/scalarPage')
        })
        const { withTrailingSlash, withoutTrailingSlash } = await import('ufo')
        nuxt.hook('listen', (_, listener) => {
          const viewerUrl = `${withoutTrailingSlash(listener.url)}${options.scalarPath}`
          logger.log(`  ${chalk.yellowBright('➜ Scalar')}:  ${chalk.underline.cyan(withTrailingSlash(viewerUrl))} `
            + `${chalk.gray(`${Object.keys(schemasByName).length} schema(s) found`)}\n`)
        })
      }
    }

    // Client ajv instances (e.g. j2u) don't know the 'objectid' format: use an equivalent pattern
    const objectIdToPattern = (schema: Schema) => {
      const stack = [schema]
      while (stack.length) {
        const el = stack.pop()!
        if (el.format === 'objectid') {
          delete el.format
          el.pattern = '^[\\da-fA-F]{24}$'
        }
        for (const v of Object.values(el)) {
          if (v && typeof v === 'object') stack.push(v as Schema)
        }
      }
      return schema
    }

    // Provide oa[ModelName]Schema for each schema
    const clientSchemaPaths: Record<string, string> = {}
    for (const [modelName, modelSchema] of Object.entries(schemasByName)) {
      const schema = objectIdToPattern(structuredClone(modelSchema))
      schema.type = 'object'
      delete schema.encryptedProperties
      delete schema.trackedProperties
      delete schema.timestamps
      delete schema.userstamps
      delete schema.maxBulkSize
      // remove writeOnly props
      if (!schema.writeOnly) {
        const stack: { parent: Schema, key: string, el: Schema }[] = []
        const addToStack = (parent: Schema) => Object.entries(parent).forEach(([key, el]) =>
          (el && typeof el === 'object') ? stack.push({ key, parent, el }) : 0)
        addToStack(schema)
        while (stack.length) {
          const { parent, key, el } = stack.pop()!
          if (el.writeOnly) {
            // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
            delete parent[key]
          } else {
            addToStack(el)
          }
        }
      }
      const t = addTemplate({
        filename: `oa/schemas/${modelName}.ts`,
        write: true,
        getContents: () => `export default ${JSON.stringify(schema, null, 2)} as const`
      })
      addImports([{ name: 'default', as: `oa${modelName}Schema`, from: t.dst }])
      clientSchemaPaths[modelName] = t.dst.replace(/\.ts$/, '')
    }
    const schemaEntries = Object.entries(clientSchemaPaths)
    // Provide useOaSchema
    const templateSchema = addTemplate({
      filename: 'oa/useOaSchema.ts',
      write: true,
      getContents: () => [
        'import type { OaClientSchemas } from "nuxt-oa"',
        ...schemaEntries.map(([name, path]) => `import ${name} from '${path}'`),
        `export const oaClientSchemas = { ${schemaEntries.map(([name]) => name).join(', ')} }`,
        'export const useOaSchema = <K extends keyof OaClientSchemas>(modelName: K) => oaClientSchemas[modelName] as OaClientSchemas[K]'
      ].join('\n')
    })
    addImports([{ name: 'useOaSchema', as: 'useOaSchema', from: templateSchema.dst }])
    // Single plugin providing $oa[ModelName]Schema (types inferred by nuxt from `provide`)
    addPlugin(addTemplate({
      filename: 'oa/plugins/schemas.ts',
      write: true,
      getContents: () => [
        'import { defineNuxtPlugin } from "#app"',
        `import { oaClientSchemas } from '${templateSchema.dst.replace(/\.ts$/, '')}'`,
        'export default defineNuxtPlugin(() => ({',
        '  provide: {',
        ...schemaEntries.map(([name]) => `    oa${name}Schema: oaClientSchemas.${name},`),
        '  }',
        '}))'
      ].join('\n')
    }).dst)
    // Provide useOaDefsSchema
    const templateDefs = addTemplate({
      filename: 'oa/useOaDefsSchema.ts',
      write: true,
      getContents: () => [
        `const byId = ${JSON.stringify(objectIdToPattern(structuredClone(defsById)))} as const`,
        `export type OaDefSchemaKey = keyof typeof byId`,
        `export const useOaDefsSchema = (id: OaDefSchemaKey) => byId[id]`
      ].join('\n')
    })
    addImports([{ name: 'useOaDefsSchema', as: 'useOaDefsSchema', from: templateDefs.dst }])

    // Add j2u (auto form generator)
    addPlugin(resolve('runtime/plugins/j2u'))

    // Add types: explicit OaJson*/OaDb* everywhere, Oa* aliases resolved per context (app = JSON, server = DB)
    const addOaTypeTemplate = (filename: `${string}.d.ts`, gen: (s: Pick<ReturnType<typeof getSchemas>, 'schemasByName' | 'defsSchemas'>) => string, context: Parameters<typeof addTypeTemplate>[1]) => {
      let firstTime = true
      addTypeTemplate({
        filename,
        getContents: () => {
          const s = firstTime ? { schemasByName, defsSchemas } : getSchemas(options, nuxt, false) // re-read on schema update, already warned at setup
          firstTime = false
          return gen(s)
        }
      }, context)
    }
    addOaTypeTemplate('types/nuxt-oa.d.ts', s => genTypes(s.schemasByName, s.defsSchemas, clientSchemaPaths), { nuxt: true, nitro: true, shared: true })
    addOaTypeTemplate('types/nuxt-oa-json.d.ts', s => aliasTypes(s.schemasByName, s.defsSchemas, 'Json'), { nuxt: true })
    const modelPath = resolve('runtime/server/helpers/model')
    addOaTypeTemplate('types/nuxt-oa-db.d.ts', s => [
      aliasTypes(s.schemasByName, s.defsSchemas, 'Db'),
      `type OaModel<T extends OaModelName> = import('${modelPath}').OaModel<T>`,
      `type OaPartialItem<T extends OaModelName> = import('${modelPath}').OaPartialItem<T>`,
      `type OaModelBase = import('${modelPath}').OaModelBase`,
      `type OaBaseDbItem = import('${modelPath}').OaBaseDbItem`,
      `type OaBaseCollection = import('${modelPath}').OaBaseCollection`,
      `type OaEventLike = import('${modelPath}').OaEventLike`,
      `type OaBulkError = import('${modelPath}').OaBulkError`,
      `type OaBulkResponse<T> = import('${modelPath}').OaBulkResponse<T>`
    ].join('\n'), { nitro: true })
    // Type the virtual modules used internally by the runtime (avoids `@ts-expect-error` on import)
    const typesPath = resolve('runtime/types')
    addTypeTemplate({
      filename: 'types/oa-virtual.d.ts',
      getContents: () => [
        `declare module '#oa-config' {`,
        `  const config: Partial<import('nuxt-oa').ModuleOptions>`,
        `  export default config`,
        `}`,
        `declare module '#oa-nitro' {`,
        `  type OaSchema = import('${typesPath}').OaSchema`,
        `  export const oaSchemasByName: Record<import('nuxt-oa').OaModelName, OaSchema>`,
        `  export const oaDefsSchemas: import('${typesPath}').DefsSchema[]`,
        `  export function useOaServerSchema(): { schemasByName: typeof oaSchemasByName, defsSchemas: typeof oaDefsSchemas }`,
        `}`
      ].join('\n')
    }, { nuxt: true, nitro: true })
    // On update
    const updateTypes = () => updateTemplates({ filter: t => t.filename.startsWith('types/nuxt-oa') })
    nuxt.hook('builder:watch', (event, path) => {
      if (path.includes(`${options.schemasFolder}/`)) updateTypes()
    })
    if (nuxt.options.dev) { // extra folders are outside nuxt's watched dirs
      for (const folder of extraFolders) {
        if (!existsSync(folder)) continue
        const watcher = watch(folder, { recursive: true }, updateTypes)
        nuxt.hook('close', () => watcher.close())
      }
    }
  }
})
