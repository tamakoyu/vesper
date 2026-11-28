/**
 * 预加载脚本：把本次启动的接口令牌、平台名和文件夹选择器交给页面。
 * 令牌由主进程通过命令行参数传进来（additionalArguments）。
 */
import { contextBridge, ipcRenderer } from "electron";

const arg = process.argv.find((a) => a.startsWith("--vesper-token="));
const token = arg ? arg.slice("--vesper-token=".length) : "";

contextBridge.exposeInMainWorld("vesper", {
  token,
  platform: process.platform,
  chooseFolder: (): Promise<string | null> => ipcRenderer.invoke("setup:choose-folder"),
});
