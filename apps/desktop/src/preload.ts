/**
 * 预加载脚本：只把本次启动的接口令牌和平台名交给页面，别的什么都不暴露。
 * 令牌由主进程通过命令行参数传进来（additionalArguments）。
 */
import { contextBridge } from "electron";

const arg = process.argv.find((a) => a.startsWith("--vesper-token="));
const token = arg ? arg.slice("--vesper-token=".length) : "";

contextBridge.exposeInMainWorld("vesper", { token, platform: process.platform });
