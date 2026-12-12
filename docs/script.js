// SPDX-License-Identifier: AGPL-3.0-only
/** 沿用原站语言偏好，其他值一律回退到浏览器语言。 */
const LANGUAGE_KEY = 'gemini-pilot-language';
/** 与 package.json 的默认工具数保持一致，可选聚合器单独说明。 */
const PAGE_COPY = {
    zh: {
        title: document.title,
        description: 'Gemini Pilot Hub 是开源 MCP 服务，提供 54 个本地工具。在 Gemini 对话中读写代码、运行测试、调试浏览器和调度多个 Agent。',
        language: 'Switch to English',
        tools: '工具分组',
        platform: '操作系统',
        copied: '安装命令已复制',
        manual: '已选中命令，请手动复制'
    },
    en: {
        title: 'Gemini Pilot Hub — Connect Gemini to local tools',
        description: 'Use 54 local tools through an open-source MCP server. Edit code, run tests, debug your browser and coordinate local agents from Gemini.',
        language: '切换到中文',
        tools: 'Tool groups',
        platform: 'Operating system',
        copied: 'Install commands copied',
        manual: 'Commands selected. Copy the selection manually.'
    }
};

/** 只替换叶节点的纯文本，保留图标、事件和已选中的内容。 */
const translations = Array.from(document.querySelectorAll('[data-en]'), element => ({
    element, zh: element.textContent, en: element.dataset.en
}));
const languageToggle = document.querySelector('.language-toggle');
const nav = document.querySelector('.nav');
const menuToggle = document.querySelector('.menu-toggle');
const topbar = document.querySelector('.topbar');
const toast = document.querySelector('.toast');
let toastTimer;
let currentLanguage;

/** 返回上次手动选择的语言，存储被禁用时仍可在本页切换。 */
function preferredLanguage() {
    try {
        const saved = localStorage.getItem(LANGUAGE_KEY);
        // 只接受本站支持的两个语言代码。
        if (saved === 'zh' || saved === 'en') {
            return saved;
        }
    } catch {
        // 部分浏览器禁止本地文件使用持久存储，沿用浏览器偏好。
        return browserLanguage();
    }
    return browserLanguage();
}

/** 简繁中文浏览器均默认提供中文内容，其余提供英文。 */
function browserLanguage() {
    return navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

/** 同步指定语言的正文、辅助说明、文档锚点和技术图，不重置当前选择。 */
function setLanguage(language) {
    currentLanguage = language;
    const chinese = language === 'zh';
    const copy = PAGE_COPY[language];
    document.documentElement.lang = chinese ? 'zh-CN' : 'en';
    document.title = copy.title;
    document.querySelector('meta[name="description"]').content = copy.description;
    languageToggle.setAttribute('aria-label', copy.language);
    document.querySelector('.group-picker').setAttribute('aria-label', copy.tools);
    document.querySelector('.platform-picker').setAttribute('aria-label', copy.platform);
    translations.forEach(item => {
        item.element.textContent = item[language];
    });
    document.querySelectorAll('[data-doc]').forEach(link => {
        const url = new URL(link.href);
        url.pathname = url.pathname.replace(/README(_EN)?\.md$/, chinese ? 'README.md' : 'README_EN.md');
        url.hash = (chinese ? link.dataset.anchor : link.dataset.anchorEn) || '';
        link.href = url.href;
    });
    document.querySelectorAll('[data-diagram]').forEach(link => {
        link.href = './media/' + link.dataset.diagram + (chinese ? '' : '-en') + '.svg';
    });
}

setLanguage(preferredLanguage());
languageToggle.addEventListener('click', () => {
    setLanguage(currentLanguage === 'zh' ? 'en' : 'zh');
    try {
        localStorage.setItem(LANGUAGE_KEY, currentLanguage);
    } catch {
        // 本页切换已生效，明确告知用户偏好无法跨页面保存。
        showToast(currentLanguage === 'zh' ? '本次语言选择仅在当前页面生效' : 'Language changed for this page only');
    }
});

/** 移动端展开或收起导航时同步屏幕阅读器状态。 */
function setMenu(open) {
    nav.classList.toggle('open', open);
    menuToggle.setAttribute('aria-expanded', String(open));
}

menuToggle.addEventListener('click', () => setMenu(!nav.classList.contains('open')));
document.addEventListener('click', event => {
    // 导航跳转及点击菜单外部均应收起菜单，避免挡住目标内容。
    if (!menuToggle.contains(event.target)) {
        setMenu(false);
    }
});
document.addEventListener('keydown', event => {
    // 键盘关闭菜单后将焦点还给触发按钮。
    if (event.key === 'Escape' && nav.classList.contains('open')) {
        setMenu(false);
        menuToggle.focus();
    }
});
topbar.addEventListener('focusout', event => {
    // 键盘焦点离开整个导航区域后收起浮层。
    if (!topbar.contains(event.relatedTarget)) {
        setMenu(false);
    }
});

/** 当前章节以固定导航栏下方可见的内容为准，滚动到底时标出最后一节。 */
const sections = Array.from(nav.querySelectorAll('a'), link => ({
    link, section: document.querySelector(link.hash)
}));

/** 滚动时切换导航底色和当前章节标记。 */
function updateNavigation() {
    topbar.classList.toggle('scrolled', window.scrollY > 0);
    const bottom = Math.ceil(window.scrollY + window.innerHeight) >= document.documentElement.scrollHeight;
    const offset = topbar.offsetHeight + 24;
    const active = bottom ? sections.at(-1) : sections.findLast(item => item.section.getBoundingClientRect().top <= offset);
    sections.forEach(item => {
        // 仅当前链接向辅助技术声明当前位置，首屏无选中项。
        if (item === active) {
            item.link.setAttribute('aria-current', 'location');
        } else {
            item.link.removeAttribute('aria-current');
        }
    });
}

window.addEventListener('scroll', updateNavigation, { passive: true });
window.addEventListener('resize', updateNavigation);
updateNavigation();

/** 工具组和安装平台共用互斥选择逻辑，同时更新平台对应的安装提示。 */
function selectOption(button) {
    const id = button.getAttribute('aria-controls');
    button.parentElement.querySelectorAll('button').forEach(option => {
        const selected = option === button;
        option.setAttribute('aria-pressed', String(selected));
        document.getElementById(option.getAttribute('aria-controls')).hidden = !selected;
    });
    // 安装路径和终端说明必须与选中的脚本一致。
    if (button.closest('.platform-picker')) {
        document.querySelectorAll('[data-for]').forEach(note => {
            note.hidden = note.dataset.for !== id;
        });
    }
}

document.querySelectorAll('[role="group"] button').forEach(button => {
    button.addEventListener('click', () => selectOption(button));
});
document.querySelectorAll('[data-group]').forEach(link => {
    link.addEventListener('click', () => {
        selectOption(document.querySelector('[aria-controls="tools-' + link.dataset.group + '"]'));
    });
});

/** 短时间连续操作时只展示最后一条反馈。 */
function showToast(message) {
    window.clearTimeout(toastTimer);
    toast.textContent = message;
    toast.classList.add('show');
    toastTimer = window.setTimeout(() => toast.classList.remove('show'), 2600);
}

document.querySelector('[data-copy]').addEventListener('click', async event => {
    const button = event.currentTarget;
    const commands = document.querySelector('pre code');
    button.disabled = true;
    try {
        // innerText 仅包含当前可见平台的命令，避免粘贴两套安装脚本。
        await navigator.clipboard.writeText(commands.innerText);
        showToast(PAGE_COPY[currentLanguage].copied);
    } catch {
        // 非安全上下文或用户拒绝剪贴板权限时，选中可见命令供手动复制。
        const selection = window.getSelection();
        selection.selectAllChildren(commands);
        showToast(PAGE_COPY[currentLanguage].manual);
    } finally {
        button.disabled = false;
    }
});

const diagram = document.querySelector('dialog');
const viewport = diagram.querySelector('.diagram-viewport');
const zoom = diagram.querySelector('.zoom');

/** 图纸初始完整展示，切换原始尺寸后可在视口内滚动查看细节。 */
function setZoom(originalSize) {
    zoom.setAttribute('aria-pressed', String(originalSize));
    viewport.classList.toggle('original', originalSize);
    viewport.scrollTo(0, 0);
}

document.querySelectorAll('[data-diagram]').forEach(link => {
    link.addEventListener('click', event => {
        // 保留浏览器新标签页操作，旧浏览器直接使用原始 SVG 链接。
        const openTab = event.metaKey || event.ctrlKey;
        const nativeLink = event.shiftKey || !diagram.showModal;
        if (openTab || nativeLink) {
            return;
        }
        event.preventDefault();
        const title = link.textContent.trim();
        diagram.querySelector('h3').textContent = title;
        const image = viewport.querySelector('img');
        image.alt = title;
        image.src = link.href;
        diagram.showModal();
        setZoom(false);
    });
});

zoom.addEventListener('click', () => setZoom(!viewport.classList.contains('original')));
diagram.querySelector('.close').addEventListener('click', () => diagram.close());
diagram.addEventListener('click', event => {
    // 只有点击遮罩才退出，图内拖动与缩放不会误关。
    if (event.target === diagram) {
        diagram.close();
    }
});
