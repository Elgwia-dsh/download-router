/** 代理凭据经子进程环境变量传递（不放 argv）；清空 NO_PROXY 确保显式配置的代理生效。 */
export function proxyEnvironment(proxy) {
    if (!proxy) return undefined;
    const value = String(proxy);
    return { HTTP_PROXY: value, HTTPS_PROXY: value, ALL_PROXY: value, http_proxy: value, https_proxy: value, all_proxy: value, NO_PROXY: '', no_proxy: '' };
}
