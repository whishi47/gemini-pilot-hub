const menuToggle = document.querySelector('.menu-toggle');
const siteNav = document.querySelector('.nav');
const modal = document.querySelector('.connect-modal');
const toast = document.querySelector('.toast');

function showToast(message) {
  toast.textContent = message;
  toast.classList.add('show');
  window.setTimeout(() => toast.classList.remove('show'), 2400);
}

menuToggle?.addEventListener('click', () => {
  const isOpen = siteNav.classList.toggle('open');
  menuToggle.setAttribute('aria-expanded', String(isOpen));
});

siteNav?.querySelectorAll('a').forEach((link) => {
  link.addEventListener('click', () => {
    siteNav.classList.remove('open');
    menuToggle?.setAttribute('aria-expanded', 'false');
  });
});

document.querySelectorAll('[data-connect]').forEach((button) => {
  button.addEventListener('click', () => {
    modal.classList.add('open');
    modal.setAttribute('aria-hidden', 'false');
    modal.querySelector('button')?.focus();
  });
});

document.querySelectorAll('[data-close-modal]').forEach((element) => {
  element.addEventListener('click', () => {
    modal.classList.remove('open');
    modal.setAttribute('aria-hidden', 'true');
  });
});

document.querySelectorAll('[data-client]').forEach((button) => {
  button.addEventListener('click', () => {
    const clientName = button.dataset.client;
    modal.classList.remove('open');
    modal.setAttribute('aria-hidden', 'true');
    document.querySelectorAll('[data-connect]').forEach((connectButton) => {
      connectButton.innerHTML = `已连接 ${clientName} <span>✓</span>`;
    });
    showToast(`${clientName} 连接演示已就绪`);
  });
});

document.querySelector('[data-copy]')?.addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const command = button.dataset.copy;
  try {
    await navigator.clipboard.writeText(command);
    button.innerHTML = '已复制 <span>✓</span>';
    showToast('安装命令已复制到剪贴板');
    window.setTimeout(() => { button.innerHTML = '复制命令 <span>⧉</span>'; }, 1800);
  } catch {
    showToast(command);
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && modal.classList.contains('open')) {
    modal.classList.remove('open');
    modal.setAttribute('aria-hidden', 'true');
  }
});
