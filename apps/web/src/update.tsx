import { useQuery } from "@tanstack/react-query";
import type { ReleaseNotice } from "@vesper/server";
import { useEffect, useState } from "react";
import { api } from "./api.ts";
import { toast } from "./motion.tsx";

// 这个窗口打开后第一次取：让服务端不管 24 小时间隔查一次（打开应用就查）；之后的轮询照常
let opened = false;

export const useCurrentVersion = () =>
  useQuery({
    queryKey: ["release-current"],
    queryFn: () => api<{ current: string | null }>("/api/release/current"),
  });

/** 服务端查到的新版本（没有就是 null）；左栏按钮和设置里的「版本」一行共用 */
export const useRelease = () =>
  useQuery({
    queryKey: ["release"],
    queryFn: () => {
      const fresh = !opened;
      opened = true;
      return api<ReleaseNotice | null>(fresh ? "/api/release?fresh=1" : "/api/release");
    },
    refetchInterval: 15 * 60_000,
    retry: false,
  });

/** 设置旁边的「更新」：有新版本才出现，点了在应用里下载安装，装完夕星自己重新打开 */
export function UpdateButton() {
  const { data } = useRelease();
  const [state, setState] = useState<"idle" | "install" | number>("idle");
  const install = window.vesper?.installUpdate;

  useEffect(
    () =>
      window.vesper?.onUpdateProgress?.((p) =>
        setState(p.phase === "install" ? "install" : Math.floor((p.received / p.total) * 100)),
      ),
    [],
  );

  if (!data) return null;
  const label = `更新到 ${data.version}`;
  // 没有对应安装包（老发布）或老版本的桌面壳：打开 Release 页手动下载
  if (!data.asset || !install)
    return (
      <a
        className="btn pri sm nb-update"
        href={data.url}
        target="_blank"
        rel="noreferrer"
        title={label}
      >
        更新
      </a>
    );
  const asset = data.asset;
  const busy = state !== "idle";
  return (
    <button
      type="button"
      className="btn pri sm nb-update"
      title={label}
      aria-label={busy ? undefined : label}
      aria-disabled={busy || undefined}
      onClick={() => {
        if (busy) return;
        setState(0);
        install({ version: data.version, ...asset }).catch((error: Error) => {
          setState("idle");
          toast(error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ""));
        });
      }}
    >
      {state === "idle" ? "更新" : state === "install" ? "安装中…" : `${state}%`}
    </button>
  );
}
