/**
 * 调度插件数据源加载。
 *
 * 合并后本文件与 dispatch 主模块同包，依赖一律用包内相对路径加载：不走裸包名，
 * 避免同一模块被两种 specifier 加载成两个 ESM 实例（profile 链接与仓库路径在
 * 不同解析器下 URL 形态不一定一致）。任何一路失败都只降级为错误信息，由能力
 * 清单如实写明，不炸工具。
 */

async function importLocal(relative) {
  return import(new URL(relative, import.meta.url).href)
}

export async function loadDispatchDeps() {
  const warnings = []
  let main = null
  let store = null
  let throttle = null
  let routeOwner = null

  try {
    main = await importLocal('../../index.js')
  } catch (error) {
    warnings.push(`调度插件主模块不可用：${error.message}`)
  }
  try {
    store = await importLocal('../../store.js')
  } catch (error) {
    warnings.push(`调度插件号池数据模块不可用：${error.message}`)
  }
  try {
    // throttle.js 与 route-owner.js 不在 dsh-dispatch 的 exports 里，只能按包内相对路径加载。
    throttle = await importLocal('../../lib/throttle.js')
  } catch (error) {
    warnings.push(`调度插件限流模块不可用：${error.message}`)
  }
  try {
    routeOwner = await importLocal('../../lib/route-owner.js')
  } catch (error) {
    warnings.push(`调度插件路由归属模块不可用：${error.message}`)
  }

  return {
    resolveDispatchTools: main?.resolveDispatchTools,
    configurableRoutes: main?.configurableRoutes,
    routeOwnerOf: main?.routeOwnerOf,
    readStore: store?.readStore,
    storePath: store?.storePath,
    THROTTLE_DEFAULTS: throttle?.THROTTLE_DEFAULTS,
    ROUTE_OWNER_PLUGIN: routeOwner?.ROUTE_OWNER_PLUGIN,
    error: main && store ? null : warnings.join('；') || '调度插件数据不可用',
    warnings,
  }
}
