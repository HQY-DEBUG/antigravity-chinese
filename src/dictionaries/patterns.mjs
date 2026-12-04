/**
 * 动态参数化界面词条正则匹配规则
 *
 * 所有规则必须使用 ^ 开头与 $ 结尾进行全串锚定，
 * 仅对完整匹配单一动态 UI 文案的文本执行安全参数化替换，
 * 严禁使用无锚点子串替换，避免误伤文档或代码正文。
 */

export const MODULE_ID = "patterns";
export const MODULE_NAME = "动态参数化词条";
export const MODULE_DESCRIPTION = "覆盖包含数字计数、版本号、主机名或相对时间的动态 UI 文本模板（严格全串锚定匹配）。";

export const PATTERN_RULES = [
  // ---- 运行态代理与后台任务计数 ---- //
  {
    id: "running-agents-count",
    category: "electron",
    regexSource: "^(\\d+) agents? running$",
    flags: "i",
    replacement: "$1 个代理运行中",
  },
  {
    id: "running-background-tasks-count",
    category: "electron",
    regexSource: "^(\\d+) background tasks? running$",
    flags: "i",
    replacement: "$1 个后台任务运行中",
  },
  {
    id: "active-subagents-count",
    category: "electron",
    regexSource: "^(\\d+) subagents? active$",
    flags: "i",
    replacement: "$1 个子代理活跃中",
  },
  {
    id: "agents-active-count",
    category: "electron",
    regexSource: "^(\\d+) agents? active$",
    flags: "i",
    replacement: "$1 个代理活跃中",
  },

  // ---- 文件、步骤与状态栏计数 ---- //
  {
    id: "files-changed-count",
    category: "git",
    regexSource: "^(\\d+) files? changed$",
    flags: "i",
    replacement: "$1 个文件已变更",
  },
  {
    id: "files-selected-count",
    category: "editor",
    regexSource: "^(\\d+) files? selected$",
    flags: "i",
    replacement: "已选择 $1 个文件",
  },
  {
    id: "items-selected-count",
    category: "editor",
    regexSource: "^(\\d+) items? selected$",
    flags: "i",
    replacement: "已选择 $1 项",
  },
  {
    id: "lines-selected-count",
    category: "editor",
    regexSource: "^(\\d+) lines? selected$",
    flags: "i",
    replacement: "已选择 $1 行",
  },
  {
    id: "steps-completed-ratio",
    category: "agent",
    regexSource: "^(\\d+) of (\\d+) steps? completed$",
    flags: "i",
    replacement: "已完成 $1 / $2 步",
  },
  {
    id: "step-progress-of",
    category: "agent",
    regexSource: "^Step (\\d+) of (\\d+)$",
    flags: "i",
    replacement: "第 $1 / $2 步",
  },
  {
    id: "errors-count",
    category: "editor",
    regexSource: "^(\\d+) errors?$",
    flags: "i",
    replacement: "$1 个错误",
  },
  {
    id: "warnings-count",
    category: "editor",
    regexSource: "^(\\d+) warnings?$",
    flags: "i",
    replacement: "$1 个警告",
  },
  {
    id: "problems-count",
    category: "editor",
    regexSource: "^(\\d+) problems?$",
    flags: "i",
    replacement: "$1 个问题",
  },
  {
    id: "results-found-count",
    category: "editor",
    regexSource: "^(\\d+) results? found$",
    flags: "i",
    replacement: "找到 $1 个结果",
  },
  {
    id: "tokens-count",
    category: "agent",
    regexSource: "^(\\d[\\d,]*) tokens?$",
    flags: "i",
    replacement: "$1 个 Token",
  },
  {
    id: "line-column-indicator",
    category: "editor",
    regexSource: "^Ln (\\d+), Col (\\d+)$",
    flags: "",
    replacement: "第 $1 行，第 $2 列",
  },
  {
    id: "line-column-selection",
    category: "editor",
    regexSource: "^Ln (\\d+), Col (\\d+) \\((\\d+) selected\\)$",
    flags: "",
    replacement: "第 $1 行，第 $2 列（已选择 $3 个字符）",
  },

  // ---- 相对时间表达 ---- //
  {
    id: "just-now",
    category: "time",
    regexSource: "^Just now$",
    flags: "i",
    replacement: "刚刚",
  },
  {
    id: "seconds-ago-full",
    category: "time",
    regexSource: "^(\\d+) seconds? ago$",
    flags: "i",
    replacement: "$1 秒前",
  },
  {
    id: "minutes-ago-full",
    category: "time",
    regexSource: "^(\\d+) minutes? ago$",
    flags: "i",
    replacement: "$1 分钟前",
  },
  {
    id: "hours-ago-full",
    category: "time",
    regexSource: "^(\\d+) hours? ago$",
    flags: "i",
    replacement: "$1 小时前",
  },
  {
    id: "days-ago-full",
    category: "time",
    regexSource: "^(\\d+) days? ago$",
    flags: "i",
    replacement: "$1 天前",
  },
  {
    id: "updated-minutes-ago",
    category: "time",
    regexSource: "^Updated (\\d+) minutes? ago$",
    flags: "i",
    replacement: "$1 分钟前更新",
  },
  {
    id: "updated-hours-ago",
    category: "time",
    regexSource: "^Updated (\\d+) hours? ago$",
    flags: "i",
    replacement: "$1 小时前更新",
  },
  {
    id: "short-seconds-ago",
    category: "time",
    regexSource: "^(\\d+)s ago$",
    flags: "",
    replacement: "$1 秒前",
  },
  {
    id: "short-minutes-ago",
    category: "time",
    regexSource: "^(\\d+)m ago$",
    flags: "",
    replacement: "$1 分钟前",
  },
  {
    id: "short-hours-ago",
    category: "time",
    regexSource: "^(\\d+)h ago$",
    flags: "",
    replacement: "$1 小时前",
  },
  {
    id: "short-days-ago",
    category: "time",
    regexSource: "^(\\d+)d ago$",
    flags: "",
    replacement: "$1 天前",
  },

  // ---- 版本号与自动更新 ---- //
  {
    id: "version-number",
    category: "updater",
    regexSource: "^Version ([0-9A-Za-z._-]+)$",
    flags: "i",
    replacement: "版本 $1",
  },
  {
    id: "update-version-available",
    category: "updater",
    regexSource: "^Update ([0-9A-Za-z._-]+) is available$",
    flags: "i",
    replacement: "发现可用更新 $1",
  },
  {
    id: "downloading-update-percent",
    category: "updater",
    regexSource: "^Downloading update(?:\\.\\.\\.|…) (\\d+)%$",
    flags: "i",
    replacement: "正在下载更新... $1%",
  },

  // ---- WSL 与 Remote SSH 主机连接状态 ---- //
  {
    id: "connect-to-wsl-distro",
    category: "remote",
    regexSource: "^Connect to WSL: (.+)$",
    flags: "",
    replacement: "连接到 WSL：$1",
  },
  {
    id: "wsl-distro-badge",
    category: "remote",
    regexSource: "^WSL: (.+)$",
    flags: "",
    replacement: "WSL：$1",
  },
  {
    id: "ssh-host-badge",
    category: "remote",
    regexSource: "^SSH: (.+)$",
    flags: "",
    replacement: "SSH：$1",
  },
  {
    id: "connecting-to-host",
    category: "remote",
    regexSource: "^Connecting to (.+?)(?:\\.\\.\\.|…)$",
    flags: "",
    replacement: "正在连接到 $1...",
  },
  {
    id: "connected-to-host",
    category: "remote",
    regexSource: "^Connected to (.+)$",
    flags: "",
    replacement: "已连接到 $1",
  },
  {
    id: "reconnecting-to-host",
    category: "remote",
    regexSource: "^Reconnecting to (.+?)(?:\\.\\.\\.|…)$",
    flags: "",
    replacement: "正在重新连接到 $1...",
  },
  {
    id: "disconnected-from-host",
    category: "remote",
    regexSource: "^Disconnected from (.+)$",
    flags: "",
    replacement: "已从 $1 断开连接",
  },
  {
    id: "open-in-target",
    category: "electron",
    regexSource: "^Open in (.+)$",
    flags: "",
    replacement: "在 $1 中打开",
  },
  {
    id: "reopen-in-target",
    category: "remote",
    regexSource: "^Reopen in (.+)$",
    flags: "",
    replacement: "在 $1 中重新打开",
  },
];
