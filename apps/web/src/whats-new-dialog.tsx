import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { createPortal } from "react-dom";
import { api } from "./api.ts";
import { Dialog } from "./dialog.tsx";
import { toast } from "./motion.tsx";
import { queryClient } from "./queries.ts";
import { useCurrentVersion } from "./update.tsx";
import { type WhatsNewRelease, whatsNew } from "./whats-new.ts";
import { unseenReleases } from "./whats-new-selection.ts";
import "./whats-new.css";

export function WhatsNewDialog({
  version,
  releases,
  onClose,
}: {
  version: string;
  releases: readonly WhatsNewRelease[];
  onClose: () => void;
}) {
  return createPortal(
    <Dialog
      className="lightbox whats-new-dialog"
      title={`夕星 ${version} 更新了什么`}
      onClose={onClose}
    >
      {(close) => (
        <>
          {/* biome-ignore lint/a11y/noNoninteractiveTabindex: 让键盘用户能滚动较长的更新历史。 */}
          <section className="whats-new-releases" aria-label="更新条目" tabIndex={0}>
            {releases.map((release) => (
              <section key={release.version}>
                {releases.length > 1 && <h3>{release.version}</h3>}
                <ul>
                  {release.items.map(({ title, detail }) => (
                    <li key={title}>
                      <strong>{title}</strong>
                      {detail && <p>{detail}</p>}
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </section>
          <div className="dlg-acts">
            <button className="btn pri" type="button" onClick={close}>
              知道了
            </button>
          </div>
        </>
      )}
    </Dialog>,
    document.body,
  );
}

interface SeenRelease {
  seenVersion: string | null;
}

const seenReleaseKey = ["release-seen"];

/** 首次启动向导结束、桌面外壳挂载之后，才检查更新介绍。 */
export function StartupWhatsNew({ settingsOpen }: { settingsOpen: boolean }) {
  const { data: current } = useCurrentVersion();
  const { data: seen } = useQuery({
    queryKey: seenReleaseKey,
    queryFn: () => api<SeenRelease>("/api/release/seen"),
  });
  const [dismissed, setDismissed] = useState<string>();
  const markSeen = useMutation({
    mutationFn: (version: string) =>
      api<SeenRelease>("/api/release/seen", { method: "PUT", body: { version } }),
    onSuccess: (result) => queryClient.setQueryData(seenReleaseKey, result),
    onError: () => toast("更新介绍的已读记录未保存"),
  });
  const version = current?.current;
  if (!version || !seen || version === dismissed || settingsOpen) return null;
  const releases = unseenReleases(whatsNew, version, seen.seenVersion);
  if (!releases.length) return null;

  return (
    <WhatsNewDialog
      version={version}
      releases={releases}
      onClose={() => {
        setDismissed(version);
        markSeen.mutate(version);
      }}
    />
  );
}
