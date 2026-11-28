import { Link } from "@tanstack/react-router";
import { openSettings } from "../settings-dialog.tsx";

const PAGES: Record<string, { title: string; when: string; what: string }> = {
  today: { title: "今日", when: "M4", what: "倒计时、今日任务、到期错题和考点、拾星分数。" },
  bank: {
    title: "题库",
    when: "M4",
    what: "完成情况格子图、按科目 / 年份 / 考点浏览、题库包导入导出。",
  },
  practice: { title: "练习", when: "M4", what: "快练和模考。" },
  mistakes: { title: "错题本", when: "M4", what: "FSRS 复习、今日重做、拍照录入。" },
  special: { title: "专项", when: "M4 / M5", what: "数学、408、英语专项，按你选的科目切换。" },
  sky: { title: "拾星", when: "M4", what: "3D 星系和每个考点的掌握情况。" },
  notes: { title: "笔记", when: "M5", what: "内置笔记库或指向 Obsidian 仓库，全文搜索。" },
};

export function Placeholder({ page }: { page: keyof typeof PAGES }) {
  const p = PAGES[page];
  if (!p) return null;
  return (
    <div className="stub">
      <h2>{p.title}</h2>
      <p>{p.what}</p>
      <p className="faint">
        这一页排在 {p.when}。现在可以先去{" "}
        <Link to="/session/{-$id}" params={{}} className="link">
          学习会话
        </Link>{" "}
        试试模型，或者在{" "}
        <button type="button" className="link" onClick={() => openSettings("appearance")}>
          设置
        </button>{" "}
        里换配色。
      </p>
    </div>
  );
}
