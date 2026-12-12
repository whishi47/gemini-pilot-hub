const menuToggle = document.querySelector('.menu-toggle');
const siteNav = document.querySelector('.nav');
const modal = document.querySelector('.connect-modal');
const toast = document.querySelector('.toast');
const languageToggle = document.querySelector('.language-toggle');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
let currentLanguage = localStorage.getItem('gemini-pilot-language') || (navigator.language?.toLowerCase().startsWith('zh') ? 'zh' : 'en');

const copy = {
  zh: {
    title: 'Gemini Pilot Hub — 给 Gemini 一套本地工具链',
    menu: '菜单', navCapabilities: '能力', navToolkit: '工具矩阵', navWorkflow: '工作方式', navClients: '接入端', connect: '连接 Gemini <span>→</span>', connected: '已连接 {client} <span>✓</span>',
    heroTitle: '让 Gemini<br /><em>真正进入</em>你的工程。', heroLede: 'Gemini Pilot Hub 把 Gemini 的网页端、桌面端和手机端，接到你自己的代码、浏览器与本地 Agent 集群。', start: '开始接入 <span>↗</span>', workflow: '查看工作方式 <span>↓</span>', proof: '54 个本地工具 · 0 个管理后台端口',
    ticker: ['READ / WRITE CODE', 'RUN LOCAL CHECKS', 'ORCHESTRATE AGENTS', 'CONTROL BROWSER'],
    capabilitiesTitle: '一套中枢，<span>把手伸进本机。</span>', capabilitiesDesc: '把聊天模型的思考力，接到本地工程的执行力。每个工具都能被审计、限制和组合。', localCodeDesc: '读写代码、检索仓库、运行脚本、执行 Git 操作。保留文件编码、换行和修改前备份。', agentDesc: '并发派发 Codex、Claude、Antigravity、Gemini CLI 等本地 Agent。', browserDesc: '调试 Chrome、操作桌面窗口、离线 OCR 和视觉定位，一条链路完成闭环。', quotaDesc: 'Windows 顶部吸附浮窗展示真实的 5 小时 / 每周额度。多账号在本机原子切换，工作节奏不被打断。',
    toolkitTitle: '把复杂工作，<span>拆成可调用的工具。</span>', toolkitDesc: '从文件读写到视觉定位，每一类能力都有明确边界和标准 MCP 注解。', engineering: '工程与 Git', engineeringDesc: '让 Agent 看懂仓库并安全改动，适合长文件、批量修改和发布前检查。', agents: '任务与多 Agent', agentsDesc: '把大型需求拆给不同编码 Agent，持续读取日志，统一等待和回收任务。', browserDesktop: '浏览器与桌面', browserDesktopDesc: '从 Console 到桌面窗口，从 DevTools 到离线 OCR，打通真实电脑上的反馈。', toolLink: '查看完整工具表 ↗',
    workflowTitle: '从一句话到<br /><span>本地执行。</span>', workflowDesc: '标准 MCP 协议连接上游对话端和下游工具链。权限、路径和负载门阀都在本机完成。', connectStep: 'Gemini Web / Desktop / Mobile 通过 HTTPS 或 stdio 接入。', routeStep: 'Gateway 校验 SecretPath 或 OAuth 2.1，按工具权限路由请求。', executeStep: '本地工具读取代码、控制浏览器，或并发调度其他 Agent。', returnStep: 'Secret Shield 脱敏输出，任务日志按增量安全回传。',
    trustTitle: '能力越强，<span>边界越清楚。</span>', trustDesc: '所有执行都发生在你的本机。安全策略、路径范围和负载控制与工具一起工作。', secretItems: ['自动识别并脱敏 API Key、Bearer Token、密码和私钥', '允许的工作区由 allowedRoots 明确限定', '敏感凭据文件默认被路径策略拦截', '长日志溢出到本地 spill 文件，不撑爆对话上下文'], oauthItems: ['SecretPath 常量时间比对，减少暴力尝试窗口', 'PKCE S256 和一次性 PIN 完成首次连接', '刷新令牌防重放，服务端不开放额外管理后台', '每个工具声明 read-only 或 destructive 行为边界'],
    clientsTitle: '你已经在用的端，<span>都能接上。</span>', visualTitle: '看得见的架构，<span>才好协作。</span>', visualDesc: '用三张图把入口、网关、本地工具和多 Agent 之间的关系讲清楚。', visualLabel: 'AI 生成 / 运行时地图', visualPath: 'Gemini → Gateway → Local Tools → Agents', layersLabel: '架构分层', flowLabel: '多 Agent 流程', visualLayerTitle: '五层链路', visualLayerDesc: '从交互终端到本机执行器，每一层都能独立审计和替换。', visualFlowTitle: '并行协作', visualFlowDesc: '主控 Agent 分派任务、收集日志，再把结果整理回对话。', scenariosTitle: '今天就能开始的<br /><span>三种工作方式。</span>', scenario1: '让 Gemini 直接改项目', scenario1Desc: '你在网页端描述目标，Hub 负责读取仓库、修改文件、跑检查，再把结果带回对话。', scenario2: '让多个 Agent 并行推进', scenario2Desc: 'Codex 写实现、Claude 做审查、Gemini CLI 补文档。主控 Agent 统一收集增量日志。', scenario3: '让真实设备参与调试', scenario3Desc: '操作 Chrome、桌面客户端和窗口控件，把截图、Console、OCR 结果纳入同一个任务。', startConfig: '开始配置 →', viewTools: '查看工具 →', chooseClient: '选择接入端 →',
    startTitle: '把你的下一次<br /><span>对话变成一次提交。</span>', quickStart: '复制命令', startNote: '3 分钟内启动本地 MCP 服务', footerTag: 'Local-first tools for the Gemini era.', modalTitle: '连接你的 Gemini', modalDesc: '选择一个入口，演示会把连接状态保存到当前浏览器。', modalNote: '演示不会读取或上传你的账号信息。', copied: '安装命令已复制到剪贴板', connectedToast: '{client} 连接演示已就绪'
  },
  en: {
    title: 'Gemini Pilot Hub — Give Gemini a local toolchain',
    menu: 'Menu', navCapabilities: 'Capabilities', navToolkit: 'Tool map', navWorkflow: 'How it works', navClients: 'Clients', connect: 'Connect Gemini <span>→</span>', connected: '{client} connected <span>✓</span>',
    heroTitle: 'Put Gemini<br /><em>inside</em> your codebase.', heroLede: 'Gemini Pilot Hub connects Gemini Web, Desktop, and Mobile to your code, browser, and local Agent fleet.', start: 'Get started <span>↗</span>', workflow: 'See how it works <span>↓</span>', proof: '54 local tools · 0 admin ports',
    ticker: ['READ / WRITE CODE', 'RUN LOCAL CHECKS', 'ORCHESTRATE AGENTS', 'CONTROL BROWSER'],
    capabilitiesTitle: 'One hub, <span>hands-on local.</span>', capabilitiesDesc: 'Connect model reasoning to local execution. Every tool can be inspected, scoped, and composed.', localCodeDesc: 'Read and write code, search repositories, run scripts, and use Git while preserving encoding, line endings, and backups.', agentDesc: 'Dispatch Codex, Claude, Antigravity, Gemini CLI, and other local Agents in parallel.', browserDesc: 'Debug Chrome, operate desktop windows, run offline OCR, and close the loop with visual targeting.', quotaDesc: 'A Windows HUD shows real 5-hour and weekly quota. Switch local accounts atomically without breaking flow.',
    toolkitTitle: 'Turn complex work <span>into callable tools.</span>', toolkitDesc: 'From file writes to visual targeting, each capability has a clear boundary and standard MCP annotations.', engineering: 'Engineering + Git', engineeringDesc: 'Let Agents understand repositories and change them safely across large files, batch edits, and pre-release checks.', agents: 'Tasks + Multi-Agent', agentsDesc: 'Split large work across coding Agents, stream logs, and wait or cancel tasks from one place.', browserDesktop: 'Browser + Desktop', browserDesktopDesc: 'Bring Console output, desktop windows, DevTools, and offline OCR into one feedback loop.', toolLink: 'View the full tool list ↗',
    workflowTitle: 'From one sentence to<br /><span>local execution.</span>', workflowDesc: 'Standard MCP connects the conversation layer to local tools. Permissions, paths, and load guards stay on your machine.', connectStep: 'Connect Gemini Web, Desktop, or Mobile over HTTPS or stdio.', routeStep: 'Gateway verifies SecretPath or OAuth 2.1 and routes by tool scope.', executeStep: 'Local tools read code, control browsers, or dispatch other Agents.', returnStep: 'Secret Shield redacts output while task logs stream back incrementally.',
    trustTitle: 'More capability, <span>clearer boundaries.</span>', trustDesc: 'Execution stays on your machine. Security policy, path scope, and load control work alongside every tool.', secretItems: ['Automatically redact API keys, bearer tokens, passwords, and private keys', 'Limit workspaces explicitly through allowedRoots', 'Block sensitive credential paths by default', 'Spill long logs locally instead of flooding the conversation'], oauthItems: ['Constant-time SecretPath comparison narrows brute-force windows', 'PKCE S256 and one-time PIN for first connection', 'Refresh-token replay protection with no extra admin panel', 'Every tool declares read-only or destructive behavior'],
    clientsTitle: 'Your existing clients, <span>all connected.</span>', visualTitle: 'Architecture you can see, <span>collaboration you can trust.</span>', visualDesc: 'Three visuals make the relationship between clients, gateway, local tools, and Agents easy to follow.', visualLabel: 'AI GENERATED / RUNTIME MAP', visualPath: 'Gemini → Gateway → Local Tools → Agents', layersLabel: 'ARCHITECTURE LAYERS', flowLabel: 'MULTI-AGENT FLOW', visualLayerTitle: 'Five-layer path', visualLayerDesc: 'From the interaction surface to local execution, each layer can be audited and replaced independently.', visualFlowTitle: 'Parallel collaboration', visualFlowDesc: 'The controller dispatches tasks, collects logs, and returns a clean result to the conversation.', scenariosTitle: 'Three ways to work<br /><span>starting today.</span>', scenario1: 'Let Gemini change the project', scenario1Desc: 'Describe the goal in Web. Hub reads the repository, edits files, runs checks, and brings the result back.', scenario2: 'Move several Agents in parallel', scenario2Desc: 'Codex implements, Claude reviews, Gemini CLI documents. One controller collects incremental logs.', scenario3: 'Debug with real devices', scenario3Desc: 'Operate Chrome, desktop apps, and window controls while screenshots, Console, and OCR stay in one task.', startConfig: 'Configure now →', viewTools: 'Explore tools →', chooseClient: 'Choose a client →',
    startTitle: 'Turn your next<br /><span>conversation into a commit.</span>', quickStart: 'Copy command', startNote: 'Launch a local MCP service in 3 minutes', footerTag: 'Local-first tools for the Gemini era.', modalTitle: 'Connect your Gemini', modalDesc: 'Choose an entry point. This demo stores the connection state in this browser.', modalNote: 'The demo never reads or uploads your account information.', copied: 'Install command copied', connectedToast: '{client} connection demo is ready'
  }
};

function showToast(message) {
  toast.textContent = message;
  toast.classList.add('show');
  window.setTimeout(() => toast.classList.remove('show'), 2400);
}

function setText(selector, value) {
  const element = document.querySelector(selector);
  if (element) element.innerHTML = value;
}

function setLanguage(language) {
  currentLanguage = language;
  const t = copy[language];
  document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en';
  document.title = t.title;
  languageToggle.textContent = language === 'zh' ? 'EN' : '中';
  languageToggle.setAttribute('aria-label', language === 'zh' ? 'Switch to English' : '切换到中文');
  setText('.menu-toggle', t.menu); setText('.nav a[href="#capabilities"]', t.navCapabilities); setText('.nav a[href="#toolkit"]', t.navToolkit); setText('.nav a[href="#how-it-works"]', t.navWorkflow); setText('.nav a[href="#clients"]', t.navClients); setText('.nav-cta', t.connect);
  setText('.hero h1', t.heroTitle); setText('.hero-lede', t.heroLede); setText('.hero-actions .button-primary', t.start); setText('.hero-actions .button-ghost', t.workflow); setText('.hero-proof span:last-child', t.proof);
  setText('.capabilities h2', t.capabilitiesTitle); setText('.capabilities .section-heading p', t.capabilitiesDesc); setText('.feature-large p', t.localCodeDesc); setText('.feature-card:nth-child(2) p', t.agentDesc); setText('.feature-card:nth-child(3) p', t.browserDesc); setText('.feature-wide p', t.quotaDesc);
  setText('.toolkit h2', t.toolkitTitle); setText('.toolkit .section-heading p', t.toolkitDesc); setText('.toolkit-card:nth-child(1) h3', t.engineering); setText('.toolkit-card:nth-child(1) p', t.engineeringDesc); setText('.toolkit-card:nth-child(2) h3', t.agents); setText('.toolkit-card:nth-child(2) p', t.agentsDesc); setText('.toolkit-card:nth-child(3) h3', t.browserDesktop); setText('.toolkit-card:nth-child(3) p', t.browserDesktopDesc); setText('.toolkit-foot a', t.toolLink);
  setText('.workflow h2', t.workflowTitle); setText('.workflow .section-heading p', t.workflowDesc); setText('.flow-step:nth-of-type(2) p', t.connectStep); setText('.flow-step:nth-of-type(3) p', t.routeStep); setText('.flow-step:nth-of-type(4) p', t.executeStep); setText('.flow-step:nth-of-type(5) p', t.returnStep);
  setText('.trust h2', t.trustTitle); setText('.trust .section-heading p', t.trustDesc); setList('.trust-panel:nth-child(1) li', t.secretItems); setList('.trust-panel:nth-child(2) li', t.oauthItems);
  setText('.clients h2', t.clientsTitle); setText('.visual-explain h2', t.visualTitle); setText('.visual-explain .section-heading p', t.visualDesc); setText('.visual-caption span', t.visualLabel); setText('.visual-caption b', t.visualPath); setText('.visual-card:nth-child(1) span', t.layersLabel); setText('.visual-card:nth-child(1) h3', t.visualLayerTitle); setText('.visual-card:nth-child(1) p', t.visualLayerDesc); setText('.visual-card:nth-child(2) span', t.flowLabel); setText('.visual-card:nth-child(2) h3', t.visualFlowTitle); setText('.visual-card:nth-child(2) p', t.visualFlowDesc); setText('.scenarios h2', t.scenariosTitle); setText('.scenario-grid article:nth-child(1) h3', t.scenario1); setText('.scenario-grid article:nth-child(1) p', t.scenario1Desc); setText('.scenario-grid article:nth-child(1) a', t.startConfig); setText('.scenario-grid article:nth-child(2) h3', t.scenario2); setText('.scenario-grid article:nth-child(2) p', t.scenario2Desc); setText('.scenario-grid article:nth-child(2) a', t.viewTools); setText('.scenario-grid article:nth-child(3) h3', t.scenario3); setText('.scenario-grid article:nth-child(3) p', t.scenario3Desc); setText('.scenario-grid article:nth-child(3) a', t.chooseClient);
  setText('.quick-start h2', t.startTitle); setText('.copy-button', `${t.quickStart} <span>⧉</span>`); setText('.install-note', `<span class="status-dot"></span> ${t.startNote}`); setText('.footer p', t.footerTag); setText('.modal-card h2', t.modalTitle); setText('.modal-card p', t.modalDesc); setText('.modal-note', t.modalNote);
  document.querySelectorAll('.ticker-track > span').forEach((item, index) => { item.textContent = t.ticker[index % t.ticker.length]; });
  document.querySelectorAll('[data-client]').forEach((button) => { button.innerHTML = `<span>${button.dataset.client === 'Gemini Desktop' ? '▣' : button.dataset.client === 'Gemini Mobile' ? '⌁' : 'G'}</span> ${button.dataset.client} <b>→</b>`; });
  localStorage.setItem('gemini-pilot-language', language);
}

function setList(selector, values) { document.querySelectorAll(selector).forEach((item, index) => { item.textContent = values[index] || item.textContent; }); }

setLanguage(currentLanguage);

menuToggle?.addEventListener('click', () => { const isOpen = siteNav.classList.toggle('open'); menuToggle.setAttribute('aria-expanded', String(isOpen)); });
siteNav?.querySelectorAll('a').forEach((link) => { link.addEventListener('click', () => { siteNav.classList.remove('open'); menuToggle?.setAttribute('aria-expanded', 'false'); }); });
languageToggle?.addEventListener('click', () => setLanguage(currentLanguage === 'zh' ? 'en' : 'zh'));

document.querySelectorAll('[data-connect]').forEach((button) => { button.addEventListener('click', () => { modal.classList.add('open'); modal.setAttribute('aria-hidden', 'false'); modal.querySelector('button')?.focus(); }); });
document.querySelectorAll('[data-close-modal]').forEach((element) => { element.addEventListener('click', () => { modal.classList.remove('open'); modal.setAttribute('aria-hidden', 'true'); }); });
document.querySelectorAll('[data-client]').forEach((button) => { button.addEventListener('click', () => { const clientName = button.dataset.client; modal.classList.remove('open'); modal.setAttribute('aria-hidden', 'true'); document.querySelectorAll('[data-connect]').forEach((connectButton) => { connectButton.innerHTML = copy[currentLanguage].connected.replace('{client}', clientName); }); showToast(copy[currentLanguage].connectedToast.replace('{client}', clientName)); }); });
document.querySelector('[data-copy]')?.addEventListener('click', async (event) => { const button = event.currentTarget; const command = button.dataset.copy; try { await navigator.clipboard.writeText(command); button.innerHTML = `${currentLanguage === 'zh' ? '已复制' : 'Copied'} <span>✓</span>`; showToast(copy[currentLanguage].copied); window.setTimeout(() => { button.innerHTML = `${copy[currentLanguage].quickStart} <span>⧉</span>`; }, 1800); } catch { showToast(command); } });
document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && modal.classList.contains('open')) { modal.classList.remove('open'); modal.setAttribute('aria-hidden', 'true'); } });

const revealItems = document.querySelectorAll('.section, .feature-card, .toolkit-card, .trust-panel, .architecture-card, .scenario-grid article, .client-card');
if (reducedMotion) revealItems.forEach((item) => item.classList.add('is-visible')); else { const observer = new IntersectionObserver((entries) => { entries.forEach((entry) => { if (entry.isIntersecting) { entry.target.classList.add('is-visible'); observer.unobserve(entry.target); } }); }, { threshold: 0.12 }); revealItems.forEach((item, index) => { item.style.setProperty('--reveal-delay', `${Math.min(index % 5, 4) * 70}ms`); observer.observe(item); }); }

if (!reducedMotion) document.querySelectorAll('.stats-strip strong').forEach((element) => { const target = Number(element.textContent.trim()); if (!Number.isNaN(target)) { let value = 0; const step = Math.max(1, Math.ceil(target / 28)); const timer = window.setInterval(() => { value = Math.min(target, value + step); element.firstChild.textContent = value; if (value >= target) window.clearInterval(timer); }, 34); } });
