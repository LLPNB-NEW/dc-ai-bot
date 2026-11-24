/// <reference types="node" />
/**
 * @discordjs/voice 用 ws 连语音网关，而 ws 不读 HTTP(S)_PROXY。
 * 生产容器的出站只有代理可达，所以在加载 voice 之前把 ws 的构造函数换成带 CONNECT 代理的版本。
 *
 * 必须在 import '@discordjs/voice' 之前执行；service.ts 把它放在第一行。
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const proxyUrl =
  process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy;

if (proxyUrl !== undefined && proxyUrl.trim() !== '') {
  const entry = require.resolve('ws');
  type WebSocketConstructor = new (
    address: string | URL,
    protocols?: string | string[],
    options?: Record<string, unknown>,
  ) => object;
  const Original = require('ws') as WebSocketConstructor & { __dcProxyPatched?: boolean };
  if (Original.__dcProxyPatched !== true) {
    const { HttpsProxyAgent } = require('https-proxy-agent') as typeof import('https-proxy-agent');
    const agent = new HttpsProxyAgent(proxyUrl);
    class ProxiedWebSocket extends Original {
      static __dcProxyPatched = true;
      constructor(
        address: string | URL,
        protocols?: string | string[] | Record<string, unknown>,
        options?: Record<string, unknown>,
      ) {
        let nextProtocols: string | string[] | undefined;
        let nextOptions = options;
        if (protocols !== undefined && typeof protocols === 'object' && !Array.isArray(protocols)) {
          nextOptions = protocols;
        } else {
          nextProtocols = protocols;
        }
        super(address, nextProtocols, { ...(nextOptions ?? {}), agent });
      }
    }
    const cached = require.cache[entry];
    if (cached !== undefined) cached.exports = ProxiedWebSocket;
  }
}

export {};
