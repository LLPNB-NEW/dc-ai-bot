// 由 make.sh 用服务器上的 Key 填进来；仓库里这份只有占位符，不含任何凭据。
// 作用：在用户脚本读到 localStorage 之前，把「反代 API Key + 记住 Key」写好，
// 这样页面加载完脚本就会自己连上，不用在图看窗口里手输。
(function () {
  var seed = { apiKey: "__PG_API_KEY__", wsUrl: "__PG_WS_URL__" };
  var K = {
    apiKey: "gogcli_pg_executor_api_key",
    remember: "gogcli_pg_executor_remember_key",
    wsUrl: "gogcli_pg_executor_ws_url",
  };
  try {
    if (!seed.apiKey || seed.apiKey.indexOf("__PG_") === 0) return;
    if (!localStorage.getItem(K.remember)) localStorage.setItem(K.remember, "true");
    if (!localStorage.getItem(K.apiKey)) localStorage.setItem(K.apiKey, seed.apiKey);
    if (seed.wsUrl && seed.wsUrl.indexOf("__PG_") !== 0 && !localStorage.getItem(K.wsUrl)) {
      localStorage.setItem(K.wsUrl, seed.wsUrl);
    }
  } catch (_) {}
})();
