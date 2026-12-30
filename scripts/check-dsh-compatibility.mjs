import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const arguments_ = process.argv.slice(2)
const contractOnly = arguments_.includes('--contract-only')
const unknownOptions = arguments_.filter(value => value.startsWith('--') && value !== '--contract-only')
if (unknownOptions.length > 0) throw new Error(`unknown option: ${unknownOptions[0]}`)
const sourceArguments = arguments_.filter(value => !value.startsWith('--'))
if (sourceArguments.length > 1) throw new Error('pass exactly one DeepSeek Harness source directory')
const sourceRoot = resolve(sourceArguments[0] ?? process.env.DSH_SOURCE_ROOT ?? '')
if (sourceRoot === resolve('')) throw new Error('pass a DeepSeek Harness source directory')

async function json(path) {
  return JSON.parse(await readFile(resolve(sourceRoot, path), 'utf8'))
}

async function text(path) {
  return readFile(resolve(sourceRoot, path), 'utf8')
}

async function optionalText(path) {
  try {
    return await text(path)
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return undefined
    throw error
  }
}

async function optionalJson(path) {
  const source = await optionalText(path)
  return source === undefined ? undefined : JSON.parse(source)
}

async function sourceFiles(directory) {
  const entries = await readdir(resolve(sourceRoot, directory), { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'tests' || entry.name.startsWith('.')) continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...await sourceFiles(path))
    else if (entry.isFile()) files.push(path)
  }
  return files
}

/**
 * Pin a contract to the source that owns it rather than to one file name, so a
 * file the DSH renderer splits or renames does not read as a dropped contract.
 *
 * Source and test files are both searched on purpose: a name that only the tests
 * of a package still use is exactly the "the renderer stopped emitting it" state
 * this check exists to catch.
 * @param directory - Package directory to search, relative to the source root.
 * @param needle - The contract string that has to survive somewhere in it.
 * @returns The matching files, source files first.
 */
async function searchPackage(directory, needle) {
  const matches = []
  for (const path of await sourceFiles(directory)) {
    if ((await text(path)).includes(needle)) matches.push(path)
  }
  return matches.sort((left, right) => left.includes('/tests/') - right.includes('/tests/'))
}

const plugin = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const supported = plugin.peerDependencies['@deepseek-ai/dsh-host-webserver'].split('||').map(value => value.trim())
const root = await json('package.json')
const declaredSupported = supported.includes(root.version)
if (!declaredSupported && !contractOnly) {
  throw new Error(`DSH ${root.version} is not in the verified set: ${supported.join(', ')}`)
}

const runtimeManifest = await optionalJson('packages/client/runtime/package.json')
const webManifest = await optionalJson('packages/client/web/package.json')
const clientArchitecture = runtimeManifest !== undefined ? 'runtime-v1' : webManifest !== undefined ? 'renderer-v2' : undefined
if (clientArchitecture === undefined) {
  throw new Error('DSH exposes neither the supported runtime-v1 nor renderer-v2 client architecture')
}

const packages = [
  'packages/host/webserver/package.json',
  'packages/client/connection/package.json',
  'packages/client/ui-theme/package.json',
  'packages/client/ui-layout/package.json',
  'packages/client/ui-sidebar/package.json',
  'packages/client/ui-conversation/package.json',
  'packages/client/ui-settings/package.json',
  'packages/client/ui-user-questions/package.json',
  ...(clientArchitecture === 'runtime-v1'
    ? ['packages/client/runtime/package.json']
    : [
        'packages/client/web/package.json',
        'packages/client/locale/package.json',
        'packages/client/ui-renderer/package.json',
        'packages/client/ui-session/package.json',
      ]),
]
for (const path of packages) {
  const manifest = await json(path)
  if (manifest.version !== root.version) throw new Error(`${path} version ${manifest.version} does not match DSH ${root.version}`)
}

const layout = await json('packages/client/ui-layout/package.json')
const layoutInject = layout.dsh?.client?.inject
const layoutProfiles = [
  ['@deepseek-ai/dsh-client-runtime', '@deepseek-ai/dsh-client-ui-theme'],
  [
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-renderer',
    '@deepseek-ai/dsh-client-ui-session',
    '@deepseek-ai/dsh-client-ui-theme',
  ],
]
if (!Array.isArray(layoutInject)
  || !layoutProfiles.some(profile => profile.every(dependency => layoutInject.includes(dependency)))) {
  throw new Error(`DSH layout exposes an unsupported dependency profile: ${JSON.stringify(layoutInject)}`)
}

const layoutSource = await text('packages/client/ui-layout/src/client/index.ts')
// This build runs the *stock* layout and adapts its DOM, so what it needs from
// the layout module is the column structure it probes rather than one specific
// slot set. DSH 0.1.7 reshaped those slots — `conversation` / `details` became a
// keyed `main` plus `rightbar` and `shell.leading` — and `requireLayoutModule`
// detects the generation and keeps the stock layout when it does not recognize
// the dependency profile. Asserting the old names unconditionally is what left
// this gate red on the current harness while the plugin quietly lost its
// dedicated layout, so both generations are accepted and a genuinely unknown one
// still fails.
for (const declaration of ["'sidebar': { kind: 'single', scope: 'root' }", "'shell.overlay':"]) {
  if (!layoutSource.includes(declaration)) throw new Error(`DSH layout contract changed: missing ${declaration}`)
}
const keyedColumns = layoutSource.includes("'main':") && layoutSource.includes("'rightbar':")
const legacyColumns = layoutSource.includes("'conversation':") && layoutSource.includes("'details':")
if (!keyedColumns && !legacyColumns) {
  throw new Error('DSH layout exposes neither the keyed main/rightbar columns nor the legacy conversation/details columns')
}

// The DOM adaptation probes these class tokens and attributes. Whichever layout
// source files exist are concatenated, so a rename is caught without hard-failing
// on a file move.
let layoutDomSource = ''
for (const candidate of [
  'packages/client/ui-layout/src/client/AppFrame.tsx',
  'packages/client/ui-layout/src/client/index.tsx',
  'packages/client/ui-layout/src/client/index.ts',
]) {
  layoutDomSource += (await optionalText(candidate)) ?? ''
}
if (layoutDomSource !== '') {
  for (const marker of ['css.centerCol', 'css.sidebarCol', 'css.frame']) {
    if (!layoutDomSource.includes(marker)) {
      throw new Error(`DSH layout column structure changed: missing ${marker}`)
    }
  }
  if (!layoutDomSource.includes('css.rightbarCol') && !layoutDomSource.includes('css.detailsCol')) {
    throw new Error('DSH layout right column changed: neither css.rightbarCol nor css.detailsCol is present')
  }
  if (!layoutDomSource.includes('data-rightbar-col') && !layoutDomSource.includes('data-details-col')) {
    throw new Error('DSH layout right column is no longer marked for the mobile adaptation')
  }
}

// 0.2.0-rc.2 moved the markup out of the skeleton root into the content body, so
// read the package the way the running renderer does: whichever file still emits
// the attribute is where the mobile scroll rules attach.
const scrollMarkers = await searchPackage('packages/client/ui-conversation/src', 'data-conversation-scroll')
if (scrollMarkers.length === 0) {
  throw new Error('DSH conversation no longer exposes data-conversation-scroll')
}
const scrollOwners = await searchPackage('packages/client/ui-conversation/src', 'data-conversation-scroll=')
if (!scrollOwners.some(path => (path.endsWith('.ts') || path.endsWith('.tsx')) && !path.includes('/tests/'))) {
  throw new Error(
    `DSH conversation stopped emitting data-conversation-scroll from its own surfaces: ${scrollMarkers.join(', ')}`
  )
}

const connectionSource = await text('packages/client/connection/src/client/index.ts')
if (!connectionSource.includes('readonly isLoopback: boolean')) {
  throw new Error('DSH connection trust contract changed: missing readonly isLoopback')
}
const locationTrust = 'pageLocation === undefined || isLoopbackHostname(pageLocation.hostname)'
if (!connectionSource.includes(locationTrust)) {
  throw new Error(`DSH connection trust contract changed: missing ${locationTrust}`)
}
if (clientArchitecture === 'renderer-v2' && !connectionSource.includes('transport?.ownsHost === true')) {
  throw new Error('DSH renderer-v2 connection no longer recognizes a Host-owning transport')
}

const settingsSource = await text('packages/client/ui-settings/src/client/index.ts')
const settingsTrustOwners = await searchPackage('packages/client/ui-settings/src', 'isLoopback')
// Two shapes have shipped for the same question, "may this page persist settings?".
// Up to 0.2.0 the client asked `ctx.connection.isLoopback`, which the mobile
// gateway spoofs for an authenticated device. From 0.2.1 the page persists
// through `remote.settings` and the Host decides, so the hint is no longer read;
// the spoof stays in place for the older hosts we still declare support for.
// Neither shape present means the settings page moved again and this gateway has
// not been taught its new trust path.
// 0.4.0 renamed associated service keys from `.` to `:` (`remote:settings`);
// the old spelling still runs through cordis's compatibility shim, so either
// form proves the page persists settings through the Host.
const settingsPersistsThroughRemote = settingsSource.includes("'remote.settings'")
  || settingsSource.includes("'remote:settings'")
if (settingsTrustOwners.length === 0 && !settingsPersistsThroughRemote) {
  throw new Error(
    `DSH settings trust contract changed: ${root.version} neither asks about isLoopback nor persists through remote.settings / remote:settings (searched packages/client/ui-settings/src)`
  )
}

const sidebarSource = await text('packages/client/ui-sidebar/src/client/SidebarRoot.tsx')
if (!sidebarSource.includes('css.fallbackBrandName')) {
  throw new Error('DSH sidebar fallback brand changed: missing css.fallbackBrandName')
}
// The desktop entry point for the whole plugin is this slot: the sidebar renders
// it and the client module registers the 移动访问 control into it. If the sidebar
// stops rendering it the control silently disappears from the desktop page.
if (!sidebarSource.includes('sidebar.footer.action')) {
  throw new Error('DSH sidebar no longer renders the sidebar.footer.action slot, which hosts the mobile access entry')
}
const localeEnglish = await optionalText('packages/client/locale/src/locales/en.ts')
if (!sidebarSource.includes('DSH Local Build') && !localeEnglish?.includes("'brand.localBuild': 'DSH Local Build'")) {
  throw new Error('DSH sidebar fallback brand changed: missing DSH Local Build')
}
// The drawer state this layer mirrors moved in 0.2.2 from a hashed `_collapsed`
// class on the sidebar root onto the layout frame (`data-sidebar-collapsed`,
// with `data-sidebar-drawer` marking the phone-width drawer mode), where the
// shell also renders its own `[data-sidebar-mask]` and marks the other columns
// inert. This layer reads the frame attribute when it exists and otherwise falls
// back to the class, so one of the two shapes has to survive; if both are gone
// the drawer state is unknowable and the backdrop would stick over the composer.
const layoutFrameSource = await optionalText('packages/client/ui-layout/src/client/AppFrame.tsx')
const shellDrawer = layoutFrameSource !== undefined
  && ['data-sidebar-collapsed', 'data-sidebar-drawer', 'data-sidebar-mask'].every(marker => layoutFrameSource.includes(marker))
if (!shellDrawer && !sidebarSource.includes('css.collapsed')) {
  throw new Error(
    `DSH sidebar drawer state is unreadable: ${root.version} publishes neither the frame's data-sidebar-collapsed/data-sidebar-drawer nor a css.collapsed class on the sidebar root`
  )
}

const questions = await text('packages/client/ui-user-questions/src/client/QuestionComposer.tsx')
const planReview = await text('packages/client/ui-user-questions/src/client/PlanReviewPanel.tsx')
for (const marker of ['data-question-key', 'data-question-scroll']) {
  if (!questions.includes(marker)) throw new Error(`DSH question UI contract changed: missing ${marker}`)
}
// `data-plan-review-key` is the contract this plugin dresses: it is the wrapper the
// mobile stylesheet pins to the bottom and caps. `data-plan-review-scroll` was the
// separate inner scrollport in 0.2.0-rc.2 and earlier and upstream folded it into
// the panel, so it is reported rather than required — the panel still renders, and
// the mobile layout simply loses its own scroll cap on the current renderer.
if (!planReview.includes('data-plan-review-key')) {
  throw new Error('DSH plan-review UI contract changed: missing data-plan-review-key')
}
if (!planReview.includes('data-plan-review-scroll')) {
  process.stderr.write(
    'DSH plan-review UI no longer emits data-plan-review-scroll: the mobile scroll cap for plan review does not apply\n'
  )
}

const hostInjections = await optionalText('packages/host/webserver/src/injections.ts')
const legacyModules = await optionalText('packages/client/modules/src/index.ts')
if (!hostInjections?.includes('globalThis[${name}] = ${value}')
  && !legacyModules?.includes('window.__DSH_BOOT__ = ${json}')) {
  throw new Error('DSH boot manifest uses an unsupported global injection syntax')
}

process.stdout.write(
  declaredSupported
    ? `DSH compatibility ok: ${root.version} (${clientArchitecture})\n`
    : `DSH frontend contract recognized: ${root.version} (${clientArchitecture}; not yet declared supported)\n`,
)
