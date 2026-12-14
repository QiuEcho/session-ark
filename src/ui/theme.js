'use strict';
// 页面一打开就用对的配色（深色 / 浅色），在样式表之前运行，免得先闪一下深色。主进程打开页面时带上 ?theme=light。
document.documentElement.classList.toggle('light', new URLSearchParams(location.search).get('theme') === 'light');
