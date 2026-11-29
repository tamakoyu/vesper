export interface WhatsNewRelease {
  version: string;
  date: string;
  items: { title: string; detail?: string }[];
}

/** 版本按从新到旧排列，应用内更新介绍和 GitHub 发布说明共用。 */
export const whatsNew: readonly WhatsNewRelease[] = [
  {
    version: "0.1.6",
    date: "2026-11-29",
    items: [
      {
        title: "画图讲解",
        detail:
          "讲函数性态、积分区域、几何意义，或者 408 的树和图时，夕星会画图讲；「看懂了吗」旁边和判完分的题下面多了「画图讲一下」，点了就对着图再讲一遍。",
      },
      {
        title: "选择题草稿",
        detail:
          "选择题下面能在白板上打草稿、写思路，iPad 上默认打开；草稿和答案一起交给夕星，讲评时它会看你是怎么想的。",
      },
      {
        title: "更新介绍",
        detail: "以后每次更新完，第一次打开会告诉你这次改了什么；设置里「版本」旁边也能随时再看。",
      },
    ],
  },
];
