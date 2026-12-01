// 可选部署辅助：宿主机 HTTP 代理只监听 127.0.0.1 时，容器访问不到它。
// 这个进程只做 TCP 转发：监听 Docker 网桥地址，把连接原样转给宿主机上的代理端口。
// 不解析 HTTP、不读取凭据；监听地址与目标都由环境变量提供。
const net = require('node:net');

function required(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`[proxy-bridge] 缺少环境变量 ${name}`);
    process.exit(1);
  }
  return value;
}

function port(name, fallback) {
  const raw = process.env[name] ?? String(fallback);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    console.error(`[proxy-bridge] ${name} 不是合法端口：${raw}`);
    process.exit(1);
  }
  return value;
}

const listenHost = required('PROXY_BRIDGE_BIND');
const listenPort = port('PROXY_BRIDGE_PORT', 7891);
const targetHost = process.env.PROXY_BRIDGE_TARGET_HOST || '127.0.0.1';
const targetPort = port('PROXY_BRIDGE_TARGET_PORT', 7890);

const server = net.createServer((client) => {
  const upstream = net.connect({ host: targetHost, port: targetPort });
  const close = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on('error', close);
  upstream.on('error', close);
  client.pipe(upstream).pipe(client);
});

server.on('error', (error) => {
  console.error(`[proxy-bridge] 监听失败 ${listenHost}:${listenPort}: ${error.message}`);
  process.exit(1);
});

server.listen(listenPort, listenHost, () => {
  console.log(`[proxy-bridge] ${listenHost}:${listenPort} -> ${targetHost}:${targetPort}`);
});
