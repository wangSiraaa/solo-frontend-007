/**
 * 入口：仅装载主界面与数据层；剖面模块不在首屏依赖图中。
 */
import { InspectStore } from './store.js';
import { mountApp } from './app.js';

const root = document.getElementById('app');
const store = new InspectStore();
const app = mountApp(root, store);

// 验收与排障用：window.__console 暴露只读运行态，测试可直接读取指标
Object.defineProperty(window, '__console', {
  value: Object.freeze({
    store,
    app,
  }),
});

async function bootstrap() {
  const resp = await fetch('/api/reaches');
  const reaches = await resp.json();
  store.setReaches(reaches);
  app.render();
  store.connectSse();
}

bootstrap().catch((err) => {
  root.innerHTML = `<pre class="boot-error">启动失败：${String(err)}</pre>`;
});
