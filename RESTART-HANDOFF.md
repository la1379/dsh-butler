# 重启前把手（2026-10-29）
探索进行中，被打断要接上：

## 多工作区调研（c26）
- 决定性未知：DSH 插件是 per-workspace 挂载，还是全 DSH 共享一个实例。
  决定落地档：彻底版(host按根切板) vs 轻量版(每ws装一份)。
- 子代理 e4aa3f6b 在查（课件重解 app.asar 插件加载模块），
  重启若断，重新派：查 plugin loader/manifest/bundle.patch，回答 apply 是每 ws 调一次还是全局一次 + rawConfig 有没有工作区字段。
- 已确认：client ctx.get('workspaces').list.items[].path 能拿工作区根（上一轮实证）。
- 待办文档：多工作区设计.md 没写出来就被打断。

## 收尾顺手做的
- README 修了 c23 旧口径(建议交接不标红)、handoff --as、管家身份须显式传 --as。
