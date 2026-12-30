# qx-rules

Quantumult X 自用分流规则与脚本。按策略分文件夹，一个文件对应一个策略（QX 的 force-policy 按整个文件生效）。

## 规则一览

| 文件 | 策略 (force-policy) | 放在哪条上游规则之前 | 用途 |
|---|---|---|---|
| reject/bilibili.list | reject | BiliBili | 拦截 PCDN，让 B 站走自家 CDN 播放更快；顺带拦截统计回传 |
| reject/macos-update-block.list | reject | Apple（配置里只对 Mac 生效） | 拦截 macOS 系统更新与热更新 |
| proxy/claude.list | 自选策略 | Anthropic | Claude 与 Anthropic 全套分流规则（核心域名、CLI 遥测、第三方风控依赖及官方 ASN/IP 段），MagicRule 的 Anthropic 列表保留作兜底 |
| proxy/apple-intelligence.list | 美国节点 | Apple | Apple Intelligence 与 Siri AI 走美国出口 |
| direct/cn-fix.list | direct | Advertising | 纠正上游分错或误拦的国内域名 |
| proxy/apple-location.list | 自选策略 | Alibaba | 网络定位相关请求单独选出口（每行多一段 via-interface，见文件注释） |
| proxy/nsfw.list | 自选策略 | TikTok | 成人站点及其 CDN 统一走一个出口 |
| fallback/fallback.list | 不设（每行自带：direct） | 放在 filter_remote 最后一条 | 尾部兜底：.cn 直连，其余未命中的域名和纯 IP 按归属地判断，国内直连，其他交给 final |

## 约定

- 每行必须写成 `类型,值,策略` 三段（QX 远程规则缺少策略字段会报 Invalid Line）。文件里的策略只是占位（`proxy/` 下统一用 `proxy` 占位以与本地策略组解耦），实际去向由配置里的 force-policy 决定；fallback.list 不设 force-policy，按每行自己的策略走。例外：proxy/apple-location.list 多带第四段 via-interface。
- 每个文件开头注释写明：用途、策略、位置、原因。新增条目时在上方注释原因和日期。
- QX 会先匹配全部域名规则，未命中时才查 DNS 再比对 IP 规则；单文件含 IP/ASN 兜底（如 `proxy/claude.list`）时，IP 段统一写在域名规则之后。
- QX 匹配顺序：本地规则 > 远程规则 > final。远程规则之间按配置里的先后顺序匹配（「分流匹配优化」已关闭；开启后会改为按类型优先，HOST > HOST-SUFFIX > KEYWORD）。
- 不用 inserted-resource。每个文件只要排在它要压过的那条上游规则前面即可，位置见下表和各文件开头的注释。
- 零散的个别规则留在本地 filter_local，成段的才放进仓库。

## 引用方式

按上表放到对应上游规则的前面。设备限制（require-devices）和具体节点名只写在本地配置里，不进仓库。

```
https://raw.githubusercontent.com/nuchthemeron/qx-rules/main/proxy/claude.list, tag=Claude, force-policy=<自选策略>, update-interval=604800, opt-parser=false, enabled=true
https://raw.githubusercontent.com/nuchthemeron/qx-rules/main/reject/bilibili.list, tag=B站PCDN拦截, force-policy=reject, update-interval=604800, enabled=true
https://raw.githubusercontent.com/nuchthemeron/qx-rules/main/reject/macos-update-block.list, tag=macos-update-block, force-policy=reject, update-interval=604800, enabled=true
https://raw.githubusercontent.com/nuchthemeron/qx-rules/main/direct/cn-fix.list, tag=cn-fix, force-policy=direct, update-interval=604800, enabled=true
https://raw.githubusercontent.com/nuchthemeron/qx-rules/main/proxy/apple-location.list, tag=Apple Location, force-policy=<自选策略>, update-interval=604800, enabled=true
https://raw.githubusercontent.com/nuchthemeron/qx-rules/main/proxy/apple-intelligence.list, tag=Apple Intelligence, force-policy=<美国节点策略>, update-interval=604800, enabled=true
https://raw.githubusercontent.com/nuchthemeron/qx-rules/main/proxy/nsfw.list, tag=Nsfw, force-policy=<自选策略>, update-interval=604800, enabled=true
https://raw.githubusercontent.com/nuchthemeron/qx-rules/main/fallback/fallback.list, tag=尾部兜底分流, update-interval=604800, enabled=true
```

## 重写

| 文件 | 用途 |
|---|---|
| rewrite/wloc.conf | 改写 Apple 网络定位返回的坐标（需开启 MitM）。来自 Yu9191/wloc，原仓库已删除，不再更新，所以关掉自动更新 |

```
https://raw.githubusercontent.com/nuchthemeron/qx-rules/main/rewrite/wloc.conf, tag=wloc, update-interval=-1, opt-parser=false, enabled=true
```

## 脚本

| 文件 | 用途 |
|---|---|
| scripts/ip_check.js | 节点 IP 信息展示：国旗、城市、运营商、ASN |
| scripts/node-speed.js | 节点测速（长按节点/策略组触发）：单线程，看一条连接能跑多快 |
| scripts/node-speed-multi.js | 节点测速：4 线程跑满瓶颈；内容与 node-speed.js 同源，仅把 MULTI 改为 true |
| scripts/wloc/ | 定位改写脚本 wloc.js、wloc-settings.js，由 rewrite/wloc.conf 引用；第三方脚本，原样存放，许可证见目录内 LICENSE（AGPL-3.0） |

`ip_check.js` 在 [general] 中引用：

```
geo_location_checker = http://ipwho.is, https://raw.githubusercontent.com/nuchthemeron/qx-rules/main/scripts/ip_check.js?v=3
```

两个测速脚本是 event-interaction 脚本，长按节点或策略组触发，请求指定走该节点、不受分流规则影响。参数写在脚本地址 `#` 后、`&` 连接：`color=0..3`（默认 0，只标异常）、`up=0`（不测上传）、`th=4`（线程数 2–8）。约定走 speed.cloudflare.com，耗时约 16–17s（QX 交互脚本超时约 18–22s）。

```
https://raw.githubusercontent.com/nuchthemeron/qx-rules/main/scripts/node-speed.js
https://raw.githubusercontent.com/nuchthemeron/qx-rules/main/scripts/node-speed-multi.js
```
