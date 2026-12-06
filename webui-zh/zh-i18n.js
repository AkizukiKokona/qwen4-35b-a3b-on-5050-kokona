(() => {
  const MAP = new Map([
    ["New chat", "新建对话"],
    ["New Chat", "新建对话"],
    ["Search conversations", "搜索对话"],
    ["Search conversations...", "搜索对话..."],
    ["Conversations", "对话列表"],
    ["Today", "今天"],
    ["Yesterday", "昨天"],
    ["Previous 7 days", "最近 7 天"],
    ["Previous 30 days", "最近 30 天"],
    ["Older", "更早"],
    ["No conversations yet", "暂无对话"],
    ["Settings", "设置"],
    ["General", "常规"],
    ["Sampling", "采样参数"],
    ["Reasoning", "推理 / 思考"],
    ["Thinking", "思考过程"],
    ["Thought process", "思考过程"],
    ["Show thinking", "显示思考过程"],
    ["Enable thinking", "启用思考模式"],
    ["Disable thinking", "关闭思考模式"],
    ["Models", "模型 / 上下文档位"],
    ["Model", "模型"],
    ["Select model", "选择模型 / 档位"],
    ["Select a model", "选择模型 / 档位"],
    ["Load", "加载"],
    ["Unload", "卸载"],
    ["Loaded", "已加载"],
    ["Unloaded", "未加载"],
    ["Loading", "加载中"],
    ["Loading...", "加载中..."],
    ["System prompt", "系统提示词"],
    ["System Prompt", "系统提示词"],
    ["Temperature", "温度 (Temperature)"],
    ["Top-K", "Top-K"],
    ["Top-P", "Top-P"],
    ["Min-P", "Min-P"],
    ["Repeat penalty", "重复惩罚"],
    ["Max tokens", "最大输出长度"],
    ["Context", "上下文"],
    ["Context size", "上下文大小"],
    ["Send", "发送"],
    ["Stop", "停止"],
    ["Regenerate", "重新生成"],
    ["Copy", "复制"],
    ["Copied", "已复制"],
    ["Edit", "编辑"],
    ["Delete", "删除"],
    ["Cancel", "取消"],
    ["Save", "保存"],
    ["Close", "关闭"],
    ["Reset", "重置"],
    ["Reset to defaults", "恢复默认"],
    ["Export", "导出"],
    ["Import", "导入"],
    ["Download", "下载"],
    ["Clear", "清空"],
    ["Clear all", "清空全部"],
    ["Theme", "主题"],
    ["Dark", "深色"],
    ["Light", "浅色"],
    ["System", "跟随系统"],
    ["Tools", "工具"],
    ["MCP", "MCP 工具"],
    ["MCP Servers", "MCP 服务"],
    ["Attach file", "添加附件"],
    ["Attach", "附件"],
    ["Ask anything...", "输入消息..."],
    ["Type a message...", "输入消息..."],
    ["Ask a question...", "输入问题..."],
    ["API Key", "API 密钥"],
    ["API key", "API 密钥"],
    ["Enter API key", "输入 API 密钥"],
    ["Show tokens/sec", "显示生成速度"],
    ["Auto-scroll", "自动滚动"],
    ["Paste long text as file", "长文本自动转为文件"],
    ["Developer", "开发者"],
    ["Advanced", "高级设置"],
    ["Appearance", "外观"],
    ["Chat", "对话"],
    ["Branch", "分支"],
    ["Continue", "继续生成"],
    ["Retry", "重试"],
    ["Confirm", "确认"],
    ["Rename", "重命名"]
  ]);

  const SKIP_SELECTOR = "pre, code, .markdown, [data-message-content], article, script, style, svg";

  function shouldSkip(el) {
    if (!el) return true;
    if (el.nodeType === Node.TEXT_NODE) el = el.parentElement;
    if (!el || !el.closest) return true;
    if (el.closest(SKIP_SELECTOR)) return true;
    if (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && el.type !== "button" && el.type !== "submit")) {
      return false;
    }
    return false;
  }

  function translateTextNode(node) {
    const parent = node.parentElement;
    if (!parent || parent.closest(SKIP_SELECTOR)) return;
    if (parent.tagName === "TEXTAREA") return;
    const raw = node.nodeValue;
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const zh = MAP.get(trimmed);
    if (zh && trimmed !== zh) {
      node.nodeValue = raw.replace(trimmed, zh);
    }
  }

  function translateAttrs(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return;
    if (el.closest(SKIP_SELECTOR)) return;
    for (const attr of ["placeholder", "title", "aria-label"]) {
      const val = el.getAttribute(attr);
      if (val) {
        const zh = MAP.get(val.trim());
        if (zh) el.setAttribute(attr, zh);
      }
    }
  }

  function walk(root) {
    if (!root) return;
    if (root.nodeType === Node.TEXT_NODE) {
      translateTextNode(root);
      return;
    }
    if (root.nodeType !== Node.ELEMENT_NODE) return;
    if (root.closest && root.closest(SKIP_SELECTOR)) return;
    translateAttrs(root);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let cur;
    while ((cur = walker.nextNode())) {
      if (cur.nodeType === Node.TEXT_NODE) translateTextNode(cur);
      else translateAttrs(cur);
    }
  }

  const obs = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === "characterData") {
        translateTextNode(m.target);
      } else if (m.type === "attributes") {
        translateAttrs(m.target);
      } else if (m.type === "childList") {
        for (const n of m.addedNodes) walk(n);
      }
    }
  });

  function start() {
    walk(document.body);
    obs.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["placeholder", "title", "aria-label"]
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
