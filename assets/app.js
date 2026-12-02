(function () {
  "use strict";
  var REPO = "Horikita-9-Suzune-Max-Ultrafast/antigravity-hub";
  var FALLBACK_ASSET = "context-cache-v1.6.1-plugin.zip";

  /* header shadow on scroll */
  var header = document.getElementById("siteHeader");
  function onScroll() { header.classList.toggle("is-scrolled", window.scrollY > 8); }
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();

  document.getElementById("year").textContent = String(new Date().getFullYear());

  /* module tabs */
  var tabs = document.querySelectorAll(".tab");
  tabs.forEach(function (tab) {
    tab.addEventListener("click", function () {
      tabs.forEach(function (t) { t.classList.remove("is-active"); t.setAttribute("aria-selected", "false"); });
      tab.classList.add("is-active");
      tab.setAttribute("aria-selected", "true");
      document.querySelectorAll(".panel").forEach(function (p) {
        var on = p.id === tab.getAttribute("data-tab");
        p.classList.toggle("is-active", on);
        p.hidden = !on;
      });
    });
  });

  /* OS toggle */
  var osBtns = document.querySelectorAll(".os-btn");
  osBtns.forEach(function (btn) {
    btn.addEventListener("click", function () {
      osBtns.forEach(function (b) { b.classList.remove("is-active"); b.setAttribute("aria-selected", "false"); });
      btn.classList.add("is-active");
      btn.setAttribute("aria-selected", "true");
      document.querySelectorAll("[data-os-panel]").forEach(function (p) {
        p.hidden = p.getAttribute("data-os-panel") !== btn.getAttribute("data-os");
      });
    });
  });

  /* dashboard mock switch */
  var MOCK = {
    monitor: {
      title: "上下文监控与记忆库",
      desc: "六维构成透视 · 跨会话累计用量 · 异常预警一键跳转",
      live: "实时",
      legend: [["sw-a", "对话消息 38%"], ["sw-b", "系统基线 14%"], ["sw-c", "MCP 工具 21%"], ["sw-d", "技能 12%"], ["sw-e", "记忆与规则 9%"], ["sw-f", "子代理 6%"]],
      stats: [["纯解码速度", "86 tok/s"], ["首字延迟 TTFT", "1.24 s"], ["KV 缓存保鲜", "12:41"], ["缓存命中率", "93.6%"]],
      note: "点击左侧图标切换模块示意。监控与面板交互 0 模型 Token 消耗。"
    },
    review: {
      title: "本地代码审查",
      desc: "Git Diff 解析 · L1 静态预检 · L2 隔离深度审查",
      live: "本地运行",
      legend: [["sw-a", "新增行扫描"], ["sw-c", "安全规则 8 条"], ["sw-d", "工程门禁"], ["sw-e", "历史报告 20 份"]],
      stats: [["预检耗时", "毫秒级"], ["命中规则", "8 条 L1"], ["门禁", "lint / test"], ["上下文污染", "0"]],
      note: "只扫新增行，杜绝历史旧代码误报；审查全程不进入主对话上下文。"
    },
    gov: {
      title: "生态治理与场景预设",
      desc: "生效栈全景 · 4 支柱健康评分 · 场景一键切换",
      live: "离线体检",
      legend: [["sw-a", "上下文支柱"], ["sw-c", "安全支柱"], ["sw-e", "卫生支柱"], ["sw-f", "完整性支柱"]],
      stats: [["健康评分", "4 支柱"], ["场景预设", "可勾选切换"], ["核心保护", "常驻锁定"], ["回滚", "快照一键"]],
      note: "切换前弹出可勾选 Diff 预览并实时重算 Token 变化，改错可回滚。"
    },
    wall: {
      title: "本地壁纸引擎",
      desc: "本地图库 · 轮播淡入淡出 · 滑块实时调参",
      live: "默认关闭",
      legend: [["sw-a", "不透明度"], ["sw-b", "模糊"], ["sw-d", "饱和度"], ["sw-e", "毛玻璃"]],
      stats: [["侵入点", "零新增"], ["图库上限", "15 MiB 熔断"], ["文件夹", "只读扫描"], ["急救关闭", "CLI 一键"]],
      note: "与汉化共用注入运行时，默认关闭；开启前需确认风险提示。"
    },
    i18n: {
      title: "零依赖界面汉化",
      desc: "739+ 精校词条 · 三层词典热加载 · 防误翻免疫区",
      live: "默认关闭",
      legend: [["sw-a", "原生菜单 127"], ["sw-c", "动态界面 612"], ["sw-d", "正则模板 34"], ["sw-e", "免疫区保护"]],
      stats: [["内置词条", "739+"], ["完整性校验", "SHA-256"], ["改词条", "无需重打"], ["还原", "一键无损"]],
      note: "控制台自身已原生支持简体中文；界面汉化默认关闭，开启前需确认风险提示。"
    }
  };
  var mockTitle = document.getElementById("mockTitle");
  var mockDesc = document.getElementById("mockDesc");
  var mockLive = document.getElementById("mockLive");
  var mockLegend = document.getElementById("mockLegend");
  var mockNote = document.getElementById("mockNote");
  var currentMock = "monitor";
  var kvSeconds = 12 * 60 + 41;

  function renderMock(key) {
    var d = MOCK[key];
    if (!d) return;
    currentMock = key;
    mockTitle.textContent = d.title;
    mockDesc.textContent = d.desc;
    mockLive.textContent = d.live;
    mockNote.textContent = d.note;
    mockLegend.innerHTML = d.legend.map(function (item) {
      return '<span><i class="sw ' + item[0] + '"></i>' + item[1] + "</span>";
    }).join("");
    d.stats.forEach(function (s, i) {
      document.getElementById("statLabel" + (i + 1)).textContent = s[0];
      document.getElementById("statValue" + (i + 1)).textContent = s[1];
    });
    if (key === "monitor") kvSeconds = 12 * 60 + 41;
  }
  document.querySelectorAll(".rail-btn").forEach(function (btn) {
    btn.addEventListener("click", function () {
      document.querySelectorAll(".rail-btn").forEach(function (b) { b.classList.remove("is-active"); b.setAttribute("aria-selected", "false"); });
      btn.classList.add("is-active");
      btn.setAttribute("aria-selected", "true");
      renderMock(btn.getAttribute("data-mock"));
    });
  });
  setInterval(function () {
    if (currentMock !== "monitor" || document.hidden) return;
    kvSeconds = kvSeconds > 0 ? kvSeconds - 1 : 15 * 60;
    var m = String(Math.floor(kvSeconds / 60)).padStart(2, "0");
    var s = String(kvSeconds % 60).padStart(2, "0");
    document.getElementById("statValue3").textContent = m + ":" + s;
  }, 1000);

  /* copy buttons */
  function copyText(text, btn) {
    function done() {
      var old = btn.textContent;
      btn.textContent = "已复制";
      setTimeout(function () { btn.textContent = old; }, 1500);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(function () { fallback(); });
    } else { fallback(); }
    function fallback() {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); } catch (e) { /* ignore */ }
      document.body.removeChild(ta);
      done();
    }
  }
  document.querySelectorAll("[data-copy-target]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var el = document.querySelector(btn.getAttribute("data-copy-target"));
      if (el) copyText(el.textContent.trim(), btn);
    });
  });
  document.querySelectorAll("[data-copy-code]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var code = btn.parentElement.querySelector("code");
      if (code) copyText(code.textContent.trim(), btn);
    });
  });

  /* keep download info in sync with the latest GitHub release */
  function setAll(selector, value) {
    document.querySelectorAll(selector).forEach(function (el) { el.textContent = value; });
  }
  function formatSize(bytes) {
    if (!bytes) return "";
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KiB";
    return (bytes / 1024 / 1024).toFixed(1) + " MiB";
  }
  function formatDate(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return d.getFullYear() + " 年 " + (d.getMonth() + 1) + " 月 " + d.getDate() + " 日";
  }
  fetch("https://api.github.com/repos/" + REPO + "/releases/latest", { headers: { "Accept": "application/vnd.github+json" } })
    .then(function (r) { if (!r.ok) throw new Error("bad status"); return r.json(); })
    .then(function (rel) {
      var assets = rel.assets || [];
      var zip = assets.filter(function (a) { return /\.zip$/.test(a.name); })[0];
      var shaFile = assets.filter(function (a) { return /\.sha256$/.test(a.name); })[0];
      if (!zip) return;
      document.querySelectorAll("[data-download]").forEach(function (a) { a.href = zip.browser_download_url; });
      if (shaFile) document.querySelectorAll("[data-sha-file]").forEach(function (a) { a.href = shaFile.browser_download_url; });
      if (rel.tag_name) setAll("[data-version]", rel.tag_name);
      var size = formatSize(zip.size);
      if (size) setAll("[data-size]", size);
      var date = formatDate(rel.published_at);
      if (date) setAll("[data-date]", date);
      setAll("[data-asset-name]", zip.name);
      if (zip.digest && zip.digest.indexOf("sha256:") === 0) setAll("[data-sha]", zip.digest.slice(7));
      if (zip.name !== FALLBACK_ASSET) {
        document.querySelectorAll(".code-block code").forEach(function (c) {
          c.textContent = c.textContent.split(FALLBACK_ASSET).join(zip.name);
        });
      }
      var note = document.getElementById("releaseFreshness");
      if (note) note.textContent = "已与 GitHub 最新发布同步：" + (rel.tag_name || "") + "，下载次数 " + (zip.download_count != null ? zip.download_count : "—") + "。";
    })
    .catch(function () { /* keep the baked-in fallback values */ });
})();
