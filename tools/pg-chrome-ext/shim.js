// 用户脚本原本跑在 Tampermonkey 里，这里补齐它用到的那几个 API。
// GM_cookie 只有 Tampermonkey Beta 才有（读 HttpOnly Cookie 用），内置扩展里直接不支持：
// 面板的「上传账号」会报错，改用「粘贴 Cookie」即可，出号本身不受影响。
(function () {
  var g = globalThis;
  if (typeof g.GM_info === "undefined") {
    g.GM_info = {
      script: { name: "Playground Executor (built-in)", version: "0.2.8" },
      scriptHandler: "chrome-extension",
      version: "0.2.8",
    };
  }
  if (typeof g.GM_registerMenuCommand === "undefined") {
    g.GM_registerMenuCommand = function () {};
  }
  if (typeof g.GM_cookie === "undefined") {
    g.GM_cookie = {
      list: function () {
        return Promise.reject(new Error("内置扩展读不到 HttpOnly Cookie，请用「粘贴 Cookie」"));
      },
    };
  }
})();
