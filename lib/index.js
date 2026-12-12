/**
 * 库入口：`import { download, probeUrl } from 'download-router'`
 *
 * CLI（bin/dl.js）和 DSH 适配层都走这里；要单独用传输栈或路径表，
 * 直接 import './transport.js' / './routes.js'。
 */
export * from './router.js';
export { resolveConfig, defaultConfig } from './config.js';
export { detectAll } from './detect.js';
export { ROUTES, SPECIAL_ROUTES, planRoutes, classify, mirrorCandidates } from './routes.js';
export {
    MODES,
    MODE_LABEL,
    isMode,
    normalizePermission,
    fromEnv as permissionFromEnv,
    resolvePermission,
    writeRoots,
    writability,
    clampTransportMode,
    describePermission,
    blockedPermission,
} from './permission.js';
export { validateTarget, validateDest, checkDownload, defaultRoots } from './guard.js';