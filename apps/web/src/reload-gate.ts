/** 局域网页面检测到新版本后，等所有未提交的数据清空再刷新。 */
export function createReloadGate(reload: (entry: string) => void) {
  const blockers = new Set<() => boolean>();
  let pending: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flush() {
    if (!pending || [...blockers].some((blocked) => blocked())) return;
    const entry = pending;
    pending = undefined;
    reload(entry);
  }

  function changed() {
    if (!pending || timer !== undefined) return;
    // 等这一轮的状态都提交完。例如 Pencil 刚抬起，笔迹会从画布移交给会话纸面。
    timer = setTimeout(() => {
      timer = undefined;
      flush();
    }, 0);
  }

  return {
    request(entry: string | undefined) {
      pending = entry;
      flush();
    },
    blockWhile(blocked: () => boolean) {
      blockers.add(blocked);
      return () => {
        blockers.delete(blocked);
        changed();
      };
    },
    changed,
  };
}
