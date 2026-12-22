# 安装与运行

## Release 附件

每个版本的 [LexHalo Releases](https://github.com/leroy20317/LexHalo/releases) 页面按平台提供以下文件。

| 用途                           | Release 附件                     |
| ------------------------------ | -------------------------------- |
| macOS 13 及以上、Apple silicon | `LexHalo_<版本>_macOS-arm64.dmg` |
| Windows x64                    | `LexHalo_<版本>_x64-setup.exe`   |
| Chrome 与 Edge 浏览器插件      | `LexHalo_<版本>_browser.zip`     |

每个附件右侧的 `sha256:…` 为该文件的 SHA-256 校验值，可通过复制按钮获取完整值。

## macOS

macOS 安装包适用于 macOS 13 及以上的 Apple silicon 设备。

1. 从 [LexHalo Releases](https://github.com/leroy20317/LexHalo/releases) 下载对应版本的 `LexHalo_<版本>_macOS-arm64.dmg`。
2. 双击打开下载的 `.dmg` 镜像，将 `LexHalo.app` 拖入“应用程序”文件夹。
3. 打开 LexHalo。当前安装包为自签名且未经过 Apple 公证，系统首次阻止打开时，前往“系统设置 → 隐私与安全性”，选择“仍要打开”，然后再次打开应用。
4. 首次使用截图翻译时，在“系统设置 → 隐私与安全性 → 屏幕录制”中允许 LexHalo。
5. 首次使用划词翻译时，在“系统设置 → 隐私与安全性 → 辅助功能”中允许 LexHalo。
6. 权限变更后完全退出 LexHalo，包括退出菜单栏或托盘中的应用，再重新打开应用。
7. 返回 LexHalo，在设置的系统权限页面重新检测权限。

### macOS 覆盖升级

1. 先完全退出正在运行的 LexHalo，包括菜单栏或托盘中的应用。
2. 双击打开新版本的 `LexHalo_<版本>_macOS-arm64.dmg`。
3. 将新的 `LexHalo.app` 拖入“应用程序”文件夹替换原版本。
4. 重新打开 LexHalo，并按系统权限页面的状态重新检测。

权限授权由 macOS 按设备和应用状态管理。每台新设备首次使用截图或划词功能时需完成相应授权。覆盖升级后可在“系统权限”页面查看授权状态，系统提示重新授权时按页面指引处理。

## Windows

从 [LexHalo Releases](https://github.com/leroy20317/LexHalo/releases) 获取对应版本的 `LexHalo_<版本>_x64-setup.exe`，运行后按向导完成安装。安装程序使用当前用户范围。

升级时先退出正在运行的 LexHalo，再运行新版本安装程序，并选择原来的安装位置完成覆盖升级。

## 浏览器插件

浏览器插件的完整安装、更新、客户端连接和功能说明见[浏览器插件详细说明](browser-extension.md)。
