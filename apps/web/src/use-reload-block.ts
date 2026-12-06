import { useLayoutEffect } from "react";
import { isLanClient, lanReload } from "./api.ts";

export function useReloadBlock(blocked: boolean) {
  useLayoutEffect(() => {
    if (isLanClient && blocked) return lanReload.blockWhile(() => true);
  }, [blocked]);
}
