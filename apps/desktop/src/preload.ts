/**
 * 预加载脚本：把本次启动的接口令牌、平台名、文件夹选择器和应用内更新交给页面。
 * 令牌由主进程通过命令行参数传进来（additionalArguments）。
 */
import { contextBridge, ipcRenderer } from "electron";

const arg = process.argv.find((a) => a.startsWith("--vesper-token="));
const token = arg ? arg.slice("--vesper-token=".length) : "";

contextBridge.exposeInMainWorld("vesper", {
  token,
  platform: process.platform,
  chooseFolder: (): Promise<string | null> => ipcRenderer.invoke("setup:choose-folder"),
  // 应用内更新：installUpdate 成功后夕星会退出并重新打开新版本；onUpdateProgress 返回取消订阅的函数
  installUpdate: (req: unknown): Promise<void> => ipcRenderer.invoke("update:install", req),
  onUpdateProgress: (cb: (p: unknown) => void) => {
    const listener = (_e: unknown, p: unknown) => cb(p);
    ipcRenderer.on("update:progress", listener);
    return () => {
      ipcRenderer.removeListener("update:progress", listener);
    };
  },
});
