import { useMutation, useQuery } from "@tanstack/react-query";
import type { IpadDevice, IpadStatus } from "@vesper/server";
import { useState } from "react";
import { api } from "../api.ts";
import { queryClient } from "../queries.ts";

const queryKey = ["ipad-settings"] as const;
const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
});

export function IpadSection() {
  const query = useQuery({
    queryKey,
    queryFn: () => api<IpadStatus>("/api/ipad"),
    refetchInterval: (q) => (q.state.data?.enabled ? 5000 : false),
    refetchOnWindowFocus: true,
  });
  const data = query.data;
  const action = useMutation({
    mutationFn: (run: () => Promise<unknown>) => run(),
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });
  const error = action.error?.message ?? query.error?.message ?? data?.error;

  return (
    <section className="sec-block" aria-labelledby="ipad-heading">
      <div className="sec-h">
        <h2 id="ipad-heading">iPad 连接</h2>
      </div>
      {query.isPending && <p role="status">正在读取 iPad 连接…</p>}
      {error && (
        <p className="test bad" role="alert">
          {error}
        </p>
      )}
      {query.isError && !data && (
        <button className="btn sec sm" type="button" onClick={() => void query.refetch()}>
          重新读取
        </button>
      )}
      {data && (
        <>
          <label className="ipad-switch">
            <input
              className="chk"
              type="checkbox"
              role="switch"
              aria-checked={data.enabled}
              checked={data.enabled}
              disabled={action.isPending}
              onChange={(e) => {
                const enabled = e.target.checked;
                action.mutate(() => api("/api/ipad", { method: "PUT", body: { enabled } }));
              }}
            />
            允许 iPad 连接
          </label>
          {data.enabled && data.address && (
            <div className="ipad-pairing">
              {data.qrSvg && (
                <img
                  src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(data.qrSvg)}`}
                  width={144}
                  height={144}
                  alt="iPad 配对二维码"
                />
              )}
              <div className="keyform">
                <span className="ipad-address">{data.address}</span>
                {data.pairingCode && (
                  <span className="ipad-pairing-code">
                    配对码 <b className="n">{data.pairingCode}</b>
                  </span>
                )}
                <button
                  className="btn sec sm"
                  type="button"
                  disabled={action.isPending}
                  onClick={() => action.mutate(() => api("/api/ipad/code", { method: "POST" }))}
                >
                  换一个
                </button>
              </div>
            </div>
          )}
          {data.enabled && !data.address && data.error && (
            <button
              className="btn sec sm"
              type="button"
              disabled={action.isPending}
              onClick={() =>
                action.mutate(() => api("/api/ipad", { method: "PUT", body: { enabled: true } }))
              }
            >
              重试连接
            </button>
          )}
          {action.isPending && <p role="status">正在更新…</p>}
          <h3 className="sub-h">已配对设备</h3>
          {data.devices.length ? (
            <ul className="ipad-devices">
              {data.devices.map((device) => (
                <DeviceRow
                  key={device.id}
                  device={device}
                  busy={action.isPending}
                  update={(run) => action.mutateAsync(run)}
                />
              ))}
            </ul>
          ) : (
            <p className="test">还没有配对设备</p>
          )}
        </>
      )}
    </section>
  );
}

function DeviceRow({
  device,
  busy,
  update,
}: {
  device: IpadDevice;
  busy: boolean;
  update: (run: () => Promise<unknown>) => Promise<unknown>;
}) {
  const [editing, setEditing] = useState(false);
  const path = `/api/ipad/devices/${encodeURIComponent(device.id)}`;
  return (
    <li className="ipad-device">
      {editing ? (
        <form
          className="keyform"
          onSubmit={(e) => {
            e.preventDefault();
            const name = new FormData(e.currentTarget).get("name");
            void update(() => api(path, { method: "PATCH", body: { name } })).then(
              () => setEditing(false),
              () => {},
            );
          }}
        >
          <input
            className="input"
            name="name"
            aria-label="设备名"
            defaultValue={device.name}
            maxLength={80}
            required
          />
          <button className="btn sec sm" type="submit" disabled={busy}>
            保存
          </button>
          <button className="btn txt sm" type="button" onClick={() => setEditing(false)}>
            取消
          </button>
        </form>
      ) : (
        <div className="keyform">
          <b>{device.name}</b>
          <button
            className="btn txt sm"
            type="button"
            disabled={busy}
            onClick={() => setEditing(true)}
          >
            改名
          </button>
          <button
            className="btn txt sm"
            type="button"
            disabled={busy}
            onClick={() => void update(() => api(path, { method: "DELETE" })).catch(() => {})}
          >
            作废
          </button>
        </div>
      )}
      <div className="test faint">
        配对 {dateFormat.format(device.pairedAt)} · 最后访问 {dateFormat.format(device.lastSeenAt)}
      </div>
    </li>
  );
}
