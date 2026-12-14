// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

(() => {
    if (!document.querySelector('.mermaid')) return;

    // 跟随 mdBook 实际应用的主题，兼容自动配色和手动选择。
    const root = document.documentElement;
    const isDark = () => ['ayu', 'navy', 'coal'].some(name => root.classList.contains(name));
    const dark = isDark();
    mermaid.initialize({ startOnLoad: true, theme: dark ? 'dark' : 'default' });

    // Mermaid 在首次渲染时固定配色，仅在明暗模式改变时重新加载。
    new MutationObserver(() => {
        if (isDark() !== dark) window.location.reload();
    }).observe(root, { attributes: true, attributeFilter: ['class'] });
})();
