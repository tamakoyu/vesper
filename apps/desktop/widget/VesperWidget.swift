// 夕星的系统小组件：显示今天的计划，可以直接勾选。
// 和应用之间只靠一个文件夹：~/Library/Application Support/Vesper/widget/
//   today.json         应用写：接下来几天的任务
//   actions/<id>.json  小组件写：刚勾选了什么，应用处理完就删掉
// 应用没开时勾选先留在 actions/ 里，这里叠加显示，下次打开应用再写进计划。
import AppIntents
import SwiftUI
import WidgetKit

// MARK: - 数据

struct PlanTask: Codable, Identifiable {
  let id: String
  let subject: String
  let text: String
  var done: Bool
  /// 背单词那条带上墨墨今天的进度
  var note: String? = nil

  /// 「线性表：顺序表课后题」→ 标题和补充分两级
  var parts: (title: String, detail: String?) {
    guard let i = text.firstIndex(where: { $0 == "：" || $0 == ":" }) else { return (text, nil) }
    let head = text[..<i].trimmingCharacters(in: .whitespaces)
    let tail = text[text.index(after: i)...].trimmingCharacters(in: .whitespaces)
    return head.isEmpty || tail.isEmpty ? (text, nil) : (head, tail)
  }
}

struct PlanDay: Codable {
  let date: String
  var tasks: [PlanTask]
}

struct DayCount: Codable {
  let date: String
  var done: Int
  let total: Int
}

struct TimeItem: Codable, Identifiable {
  let name: String
  let minutes: Int
  /// 今天已经算进去的秒数
  var seconds: Int
  var id: String { name }
}

struct Running: Codable {
  let name: String
  /// 毫秒
  let startedAt: Double
  /// 开始这次计时之前，这一项今天已有的秒数
  let seconds: Int
  /// 走表从哪一刻算起，显示的是这一项今天的总时间
  var origin: Date { Date(timeIntervalSince1970: startedAt / 1000 - Double(seconds)) }
}

struct TimeData: Codable {
  let date: String
  var items: [TimeItem]
  var running: Running?
}

struct Snapshot: Codable {
  let version: Int
  let theme: String?
  /// 初试日期
  let exam: String?
  var days: [PlanDay]
  /// 这周和下周每天完成几项
  var week: [DayCount]
  var time: TimeData?
}

struct Action: Codable {
  /// 勾任务没有 kind；计时是 "timer"
  var kind: String? = nil
  var op: String? = nil
  var name: String? = nil
  var id: String? = nil
  var date: String? = nil
  var done: Bool? = nil
  let at: Double
}

enum Store {
  /// 沙箱里 NSHomeDirectory() 是容器目录，真正的家目录从系统用户表里取
  static let dir: URL = {
    let home = getpwuid(getuid()).flatMap { String(cString: $0.pointee.pw_dir) } ?? NSHomeDirectory()
    return URL(fileURLWithPath: home)
      .appendingPathComponent("Library/Application Support/Vesper/widget", isDirectory: true)
  }()
  static let actions = dir.appendingPathComponent("actions", isDirectory: true)

  static func pending() -> [Action] {
    let files = (try? FileManager.default.contentsOfDirectory(at: actions, includingPropertiesForKeys: nil)) ?? []
    return files.filter { $0.pathExtension == "json" }
      .compactMap { try? JSONDecoder().decode(Action.self, from: Data(contentsOf: $0)) }
      .sorted { $0.at < $1.at }
  }

  static func load() -> Snapshot? {
    guard let data = try? Data(contentsOf: dir.appendingPathComponent("today.json")),
      var s = try? JSONDecoder().decode(Snapshot.self, from: data), s.version == 2
    else { return nil }
    let queue = pending()
    for a in queue where a.kind == "timer" {
      // 应用没开时先照小组件的操作显示，应用打开后会按同样的规则补上
      guard var t = s.time, let name = a.name, t.items.contains(where: { $0.name == name }) else { continue }
      if let r = t.running, a.op == "start" || r.name == name,
        let i = t.items.firstIndex(where: { $0.name == r.name })
      {
        t.items[i].seconds = r.seconds + max(0, Int((a.at - r.startedAt) / 1000))
        t.running = nil
      }
      if a.op == "start", let i = t.items.firstIndex(where: { $0.name == name }) {
        t.running = Running(name: name, startedAt: a.at, seconds: t.items[i].seconds)
      }
      s.time = t
    }
    for a in queue where a.kind == nil {
      guard let id = a.id, let date = a.date, let done = a.done,
        let d = s.days.firstIndex(where: { $0.date == date }),
        let t = s.days[d].tasks.firstIndex(where: { $0.id == id }),
        s.days[d].tasks[t].done != done
      else { continue }
      s.days[d].tasks[t].done = done
      if let w = s.week.firstIndex(where: { $0.date == date }) { s.week[w].done += done ? 1 : -1 }
    }
    return s
  }

  static func toggle(id: String, date: String, done: Bool) throws {
    try write(Action(id: id, date: date, done: done, at: Date().timeIntervalSince1970 * 1000))
  }

  static func timer(_ op: String, name: String) throws {
    try write(Action(kind: "timer", op: op, name: name, at: Date().timeIntervalSince1970 * 1000))
  }

  private static func write(_ a: Action) throws {
    try FileManager.default.createDirectory(at: actions, withIntermediateDirectories: true)
    let file = actions.appendingPathComponent("\(UUID().uuidString).json")
    try JSONEncoder().encode(a).write(to: file, options: .atomic)
  }
}

func dayKey(_ d: Date) -> String {
  let c = Calendar.current.dateComponents([.year, .month, .day], from: d)
  return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
}

// MARK: - 勾选

struct ToggleTaskIntent: AppIntent {
  static let title: LocalizedStringResource = "勾选任务"
  static let isDiscoverable = false

  @Parameter(title: "任务") var id: String
  @Parameter(title: "日期") var date: String
  @Parameter(title: "完成") var done: Bool

  init() {}
  init(id: String, date: String, done: Bool) {
    self.id = id
    self.date = date
    self.done = done
  }

  func perform() async throws -> some IntentResult {
    try Store.toggle(id: id, date: date, done: done)
    return .result()
  }
}

struct TimerIntent: AppIntent {
  static let title: LocalizedStringResource = "开始或停止计时"
  static let isDiscoverable = false

  @Parameter(title: "项目") var name: String
  @Parameter(title: "开始") var start: Bool

  init() {}
  init(name: String, start: Bool) {
    self.name = name
    self.start = start
  }

  func perform() async throws -> some IntentResult {
    try Store.timer(start ? "start" : "stop", name: name)
    return .result()
  }
}

// MARK: - 时间线

struct Entry: TimelineEntry {
  let date: Date
  let tasks: [PlanTask]
  /// 明天第一件事，今天都做完时显示
  var next: PlanTask? = nil
  var week: [DayCount] = []
  var daysLeft: Int? = nil
  var theme = "yuzutsu"
  /// 一次数据都没拿到过（应用没开过新版本）
  var empty = false

  var key: String { dayKey(date) }
  var done: Int { tasks.filter(\.done).count }
}

private let zh: Calendar = {
  var c = Calendar(identifier: .gregorian)
  c.firstWeekday = 2
  return c
}()

struct Provider: TimelineProvider {
  func entry(_ at: Date, _ s: Snapshot?) -> Entry {
    guard let s else { return Entry(date: at, tasks: [], empty: true) }
    let key = dayKey(at)
    let tomorrow = dayKey(zh.date(byAdding: .day, value: 1, to: at) ?? at)
    // 取今天所在的那一周
    let monday = zh.dateInterval(of: .weekOfYear, for: at).map { dayKey($0.start) } ?? key
    let first = s.week.firstIndex { $0.date == monday }
    var left: Int?
    if let exam = s.exam {
      let f = DateFormatter()
      f.calendar = zh
      f.dateFormat = "yyyy-MM-dd"
      left = f.date(from: exam).flatMap {
        zh.dateComponents([.day], from: zh.startOfDay(for: at), to: $0).day
      }
    }
    return Entry(
      date: at, tasks: s.days.first { $0.date == key }?.tasks ?? [],
      next: s.days.first { $0.date == tomorrow }?.tasks.first,
      week: first.map { Array(s.week[$0..<min($0 + 7, s.week.count)]) } ?? [],
      daysLeft: left.flatMap { $0 > 0 ? $0 : nil }, theme: s.theme ?? "yuzutsu")
  }

  func placeholder(in context: Context) -> Entry {
    let t = [("数学", "行列式的性质"), ("408", "线性表：单链表的建立"), ("英语", "限时做阅读 1 篇"), ("英语", "150 词")]
    let now = Date()
    let start = zh.dateInterval(of: .weekOfYear, for: now)?.start ?? now
    return Entry(
      date: now,
      tasks: t.enumerated().map {
        PlanTask(id: "\($0)", subject: $1.0, text: $1.1, done: $0 == 0, note: $0 == 3 ? "40/150" : nil)
      },
      week: (0..<7).map {
        DayCount(date: dayKey(zh.date(byAdding: .day, value: $0, to: start) ?? now), done: $0 == 0 ? 1 : 0, total: 4)
      }, daysLeft: 369)
  }

  func getSnapshot(in context: Context, completion: @escaping (Entry) -> Void) {
    let s = Store.load()
    completion(context.isPreview && s == nil ? placeholder(in: context) : entry(Date(), s))
  }

  func getTimeline(in context: Context, completion: @escaping (Timeline<Entry>) -> Void) {
    let now = Date()
    let s = Store.load()
    let midnight = Calendar.current.startOfDay(for: now.addingTimeInterval(86_400))
    // 零点自动换到新一天；应用有改动时会主动让系统刷新，这里 15 分钟兜底一次
    completion(
      Timeline(
        entries: [entry(now, s), entry(midnight, s)],
        policy: .after(now.addingTimeInterval(15 * 60))))
  }
}

// MARK: - 配色

/// 取值和 packages/ui/src/tokens.css 一致：浅色是主题本身，深色用主题的拾星夜色。
/// 只有一个强调色，只用来表示「做完了」和「今天」。
struct Palette {
  /// accent 只做填充（勾、进度）；accentText 当字用，对比度够
  let bg: Color, ink: Color, ink2: Color, ink3: Color, rule: Color, accent: Color, accentText: Color

  private init(
    _ bg: UInt32, _ ink: UInt32, _ ink2: UInt32, _ ink3: UInt32, _ accent: UInt32, _ text: UInt32? = nil
  ) {
    func hex(_ v: UInt32) -> Color {
      Color(
        red: Double((v >> 16) & 255) / 255, green: Double((v >> 8) & 255) / 255,
        blue: Double(v & 255) / 255)
    }
    self.bg = hex(bg)
    self.ink = hex(ink)
    self.ink2 = hex(ink2)
    self.ink3 = hex(ink3)
    self.rule = hex(ink).opacity(0.14)
    self.accent = hex(accent)
    self.accentText = hex(text ?? accent)
  }

  /// 桌面小组件不在焦点时，系统会去掉颜色、按亮度重新上色。
  /// 这时只能用系统的前景层次，写死的深色字会糊成一片。
  private init() {
    bg = .clear
    ink = .primary
    ink2 = .primary.opacity(0.8)
    ink3 = .primary.opacity(0.6)
    rule = .primary.opacity(0.22)
    accent = .primary
    accentText = .primary
  }

  static func of(_ theme: String, dark: Bool, mono: Bool) -> Palette {
    if mono { return Palette() }
    switch (theme, dark) {
    case ("yumebanchi", false): return Palette(0xFAFAF8, 0x1C1D22, 0x4B4D55, 0x676971, 0x5654A2)
    case ("yumebanchi", true): return Palette(0x121113, 0xEEEEF0, 0xB5B2BC, 0x93909B, 0xBAA7FF)
    case ("sparkle", false): return Palette(0xF9F9FB, 0x1C2024, 0x3E4248, 0x60646C, 0x4D699B)
    case ("sparkle", true): return Palette(0x11131F, 0xEDEEF0, 0xB0B4BA, 0x8E929A, 0x9EB1FF)
    case (_, true): return Palette(0x181715, 0xFAF9F5, 0xA09D96, 0x8C8983, 0xE08A6A)
    default: return Palette(0xFAF9F5, 0x141413, 0x3D3D3A, 0x6C6A64, 0xD97757, 0xA9583E)
    }
  }
}

// MARK: - 零件

/// 一件事一段弧，做完的那段变实
struct SegmentRing: View {
  let done: Int
  let total: Int
  let p: Palette
  var width: CGFloat = 4

  var body: some View {
    ZStack {
      ForEach(0..<max(total, 1), id: \.self) { i in
        let gap = total > 1 ? 0.035 : 0
        let step = 1 / Double(max(total, 1))
        Circle()
          .trim(from: Double(i) * step + gap, to: Double(i + 1) * step - gap)
          .stroke(i < done ? p.accent : p.rule, style: StrokeStyle(lineWidth: width, lineCap: .round))
          .rotationEffect(.degrees(-90))
      }
    }
    .padding(width / 2)
    .accessibilityElement()
    .accessibilityLabel("完成 \(done) 项，共 \(total) 项")
  }
}

struct SegmentBar: View {
  let done: Int
  let total: Int
  let p: Palette

  var body: some View {
    HStack(spacing: 3) {
      ForEach(0..<max(total, 1), id: \.self) { i in
        Capsule().fill(i < done ? p.accent : p.rule)
      }
    }
    .frame(height: 4)
    .accessibilityHidden(true)
  }
}

struct Tick: View {
  let task: PlanTask
  let p: Palette
  var size: CGFloat = 19

  var body: some View {
    Image(systemName: task.done ? "checkmark.circle.fill" : "circle")
      .font(.system(size: size, weight: task.done ? .regular : .light))
      .foregroundStyle(task.done ? p.accent : p.ink3)
      .contentTransition(.symbolEffect(.replace))
  }
}

struct TaskToggle<Label: View>: View {
  let task: PlanTask
  let date: String
  @ViewBuilder let label: Label

  var body: some View {
    Button(intent: ToggleTaskIntent(id: task.id, date: date, done: !task.done)) {
      label.contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("\(task.subject) \(task.text)")
    .accessibilityValue(task.done ? "已完成" : "未完成")
  }
}

/// 日期大字：只有「今天」这一处用大号细体
struct DayNumber: View {
  let entry: Entry
  let p: Palette
  let size: CGFloat

  var body: some View {
    Text("\(Calendar.current.component(.day, from: entry.date))")
      .font(.system(size: size, weight: .light, design: entry.theme == "yuzutsu" ? .serif : .default))
      .monospacedDigit()
      .tracking(-1)
      .foregroundStyle(p.ink)
      .contentTransition(.numericText())
      .fixedSize()
      // 大字号数字自带左侧留白，往左收一点和上下文字对齐
      .padding(.leading, -size * 0.06)
  }
}

private let weekNames = ["一", "二", "三", "四", "五", "六", "日"]
private func weekday(_ d: Date) -> Int { (Calendar.current.component(.weekday, from: d) + 5) % 7 }

// MARK: - 小：接下来这一件

struct SmallView: View {
  let entry: Entry
  let p: Palette

  var body: some View {
    let next = entry.tasks.first { !$0.done }
    VStack(alignment: .leading, spacing: 0) {
      HStack(alignment: .top) {
        if entry.tasks.isEmpty {
          VStack(alignment: .leading, spacing: 0) {
            Text("周\(weekNames[weekday(entry.date)])").font(.system(size: 12, weight: .semibold)).foregroundStyle(p.accentText)
            DayNumber(entry: entry, p: p, size: 30)
          }
        } else {
        ZStack {
          SegmentRing(done: entry.done, total: entry.tasks.count, p: p)
          if next == nil, !entry.tasks.isEmpty {
            Image(systemName: "checkmark").font(.system(size: 14, weight: .semibold)).foregroundStyle(p.accent)
          } else {
            Text("\(entry.tasks.count - entry.done)")
              .font(.system(size: 15, weight: .medium, design: .rounded).monospacedDigit())
              .foregroundStyle(p.ink)
              .contentTransition(.numericText(countsDown: true))
          }
        }
        .frame(width: 38, height: 38)
        }
        Spacer()
        if let next {
          TaskToggle(task: next, date: entry.key) { Tick(task: next, p: p, size: 27) }
        }
      }
      Spacer(minLength: 6)
      Group {
        if let next {
          let t = next.parts
          Text(next.note.map { "\(next.subject)  \($0)" } ?? next.subject)
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(p.ink3)
          Text(t.title)
            .font(.system(size: 18, weight: .semibold))
            .foregroundStyle(p.ink)
            .lineLimit(t.detail == nil ? 3 : 2)
            .minimumScaleFactor(0.85)
            .padding(.top, 2)
          if let d = t.detail {
            Text(d).font(.system(size: 12)).foregroundStyle(p.ink2).lineLimit(2).padding(.top, 3)
          }
        } else {
          Headline(entry: entry, p: p, size: 18)
        }
      }
      .id(next?.id)
      .transition(.push(from: .bottom))
    }
  }
}

/// 没有待办时的那句话
struct Headline: View {
  let entry: Entry
  let p: Palette
  let size: CGFloat

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(entry.empty ? "打开夕星" : entry.tasks.isEmpty ? "今天没有安排" : "今天做完了")
        .font(.system(size: size, weight: .semibold))
        .foregroundStyle(p.ink)
      if let n = entry.next {
        Text("明天：\(n.parts.title)").font(.system(size: 12)).foregroundStyle(p.ink3).lineLimit(2)
      } else if entry.empty {
        Text("同步今天的计划").font(.system(size: 12)).foregroundStyle(p.ink3)
      }
    }
  }
}

// MARK: - 中：左边今天，右边任务

struct MediumView: View {
  let entry: Entry
  let p: Palette

  var body: some View {
    HStack(alignment: .top, spacing: 18) {
      VStack(alignment: .leading, spacing: 0) {
        Text("周\(weekNames[weekday(entry.date)])")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(p.accentText)
        DayNumber(entry: entry, p: p, size: 50).padding(.top, -4)
        Spacer(minLength: 0)
        if !entry.tasks.isEmpty { SegmentBar(done: entry.done, total: entry.tasks.count, p: p) }
        if entry.tasks.count > 4, entry.done < entry.tasks.count {
          Text("共 \(entry.tasks.count) 项，还剩 \(entry.tasks.count - entry.done)")
            .font(.system(size: 11).monospacedDigit())
            .foregroundStyle(p.ink3)
            .fixedSize()
            .padding(.top, 8)
        } else if let n = entry.daysLeft {
          Text("距初试 \(n) 天")
            .font(.system(size: 11).monospacedDigit())
            .foregroundStyle(p.ink3)
            .fixedSize()
            .padding(.top, 8)
        }
      }
      .frame(width: 78, alignment: .leading)
      if entry.tasks.isEmpty || entry.done == entry.tasks.count {
        VStack { Headline(entry: entry, p: p, size: 17) }
          .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
      } else {
        let shown = fit(entry.tasks, 4)
        VStack(alignment: .leading, spacing: 0) {
          ForEach(Array(shown.enumerated()), id: \.element.id) { i, t in
            if i > 0 { Spacer(minLength: 0) }
            TaskToggle(task: t, date: entry.key) {
              HStack(spacing: 9) {
                Tick(task: t, p: p)
                let parts = t.parts
                (Text(parts.title)
                  .font(.system(size: 14, weight: t.done ? .regular : .medium))
                  .foregroundColor(t.done ? p.ink3 : p.ink)
                  + Text(parts.detail.map { "  \($0)" } ?? "")
                  .font(.system(size: 12))
                  .foregroundColor(p.ink3))
                  .lineLimit(1)
                Spacer(minLength: 4)
                Text(t.note ?? t.subject)
                  .font(.system(size: 11).monospacedDigit())
                  .foregroundStyle(p.ink3)
                  .fixedSize()
              }
              .frame(height: 24)
            }
          }
          if shown.count < 4 { Spacer(minLength: 0) }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
      }
    }
  }
}

/// 放不下时没做完的先留下；放得下就按计划里的顺序，勾完不跳位置
func fit(_ tasks: [PlanTask], _ n: Int) -> [PlanTask] {
  guard tasks.count > n else { return tasks }
  let keep = Set((tasks.filter { !$0.done } + tasks.filter(\.done)).prefix(n).map(\.id))
  return tasks.filter { keep.contains($0.id) }
}

// MARK: - 大：今天、这一周、任务详情

struct LargeView: View {
  let entry: Entry
  let p: Palette

  var body: some View {
    let shown = fit(entry.tasks, entry.tasks.count > 5 ? 4 : 5)
    VStack(alignment: .leading, spacing: 0) {
      HStack(alignment: .center, spacing: 10) {
        DayNumber(entry: entry, p: p, size: 50)
        VStack(alignment: .leading, spacing: 2) {
          Text("周\(weekNames[weekday(entry.date)])").font(.system(size: 14, weight: .semibold)).foregroundStyle(p.accentText)
          Text("\(Calendar.current.component(.month, from: entry.date)) 月").font(.system(size: 12)).foregroundStyle(p.ink3)
        }
        Spacer()
        if let n = entry.daysLeft {
          VStack(alignment: .trailing, spacing: 2) {
            Text("\(n)").font(.system(size: 17, weight: .regular).monospacedDigit()).foregroundStyle(p.ink)
            Text("天后初试").font(.system(size: 11)).foregroundStyle(p.ink3)
          }
        }
      }
      .frame(height: 48)
      if entry.week.count == 7 {
        WeekStrip(entry: entry, p: p).padding(.top, 12)
      }
      Rectangle().fill(p.rule).frame(height: 1).padding(.top, 13)
      if shown.isEmpty || entry.done == entry.tasks.count {
        Headline(entry: entry, p: p, size: 20)
          .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
      } else {
        VStack(alignment: .leading, spacing: 0) {
          ForEach(shown) { t in
            let parts = t.parts
            TaskToggle(task: t, date: entry.key) {
              HStack(alignment: .center, spacing: 11) {
                Tick(task: t, p: p, size: 21)
                VStack(alignment: .leading, spacing: 1) {
                  Text(parts.title)
                    .font(.system(size: 14, weight: t.done ? .regular : .medium))
                    .foregroundStyle(t.done ? p.ink3 : p.ink)
                    .lineLimit(1)
                  Text([t.subject, t.note ?? parts.detail].compactMap { $0 }.joined(separator: "  "))
                    .font(.system(size: 11.5).monospacedDigit())
                    .foregroundStyle(p.ink3)
                    .lineLimit(1)
                }
                Spacer(minLength: 0)
              }
              .frame(height: 44)
            }
          }
          if entry.tasks.count > shown.count {
            Text("还有 \(entry.tasks.count - shown.count) 项")
              .font(.system(size: 11.5))
              .foregroundStyle(p.ink3)
              .padding(.leading, 32)
              .frame(height: 30, alignment: .center)
          }
          Spacer(minLength: 0)
        }
        .padding(.top, 6)
      }
    }
  }
}

/// 一周七天各一圈：做了多少一眼看出来，没做的就空着
struct WeekStrip: View {
  let entry: Entry
  let p: Palette

  var body: some View {
    HStack(spacing: 0) {
      ForEach(Array(entry.week.enumerated()), id: \.offset) { i, d in
        let today = d.date == entry.key
        let part = d.total > 0 ? Double(d.done) / Double(d.total) : 0
        VStack(spacing: 6) {
          Text(weekNames[i])
            .font(.system(size: 11, weight: today ? .semibold : .regular))
            .foregroundStyle(today ? p.accentText : p.ink3)
          ZStack {
            if part >= 1 {
              Image(systemName: "checkmark.circle.fill").resizable().foregroundStyle(p.accent)
            } else {
              Circle().stroke(p.rule, lineWidth: 2.5).padding(1.25)
              if part > 0 {
                Circle().trim(from: 0, to: part)
                  .stroke(p.accent, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                  .rotationEffect(.degrees(-90)).padding(1.25)
              }
            }
          }
          .frame(width: 20, height: 20)
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement()
        .accessibilityLabel("周\(weekNames[i]) 完成 \(d.done) 项，共 \(d.total) 项")
      }
    }
  }
}

// MARK: - 组件

struct PlanBody: View {
  let entry: Entry
  let family: WidgetFamily
  let p: Palette

  var body: some View {
    Group {
      switch family {
      case .systemSmall: SmallView(entry: entry, p: p)
      case .systemLarge: LargeView(entry: entry, p: p)
      default: MediumView(entry: entry, p: p)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
  }
}

struct PlanView: View {
  @Environment(\.widgetFamily) private var family
  @Environment(\.widgetRenderingMode) private var mode
  @Environment(\.colorScheme) private var scheme
  let entry: Entry

  var body: some View {
    let p = Palette.of(entry.theme, dark: scheme == .dark, mono: mode != .fullColor)
    PlanBody(entry: entry, family: family, p: p).containerBackground(for: .widget) { p.bg }
  }
}

struct PlanWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "plan", provider: Provider()) { PlanView(entry: $0) }
      .configurationDisplayName("今日任务")
      .description("今天还剩什么，做完就勾掉")
      .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
  }
}

// MARK: - 今日时间

struct TimeEntry: TimelineEntry {
  let date: Date
  var time: TimeData?
  var theme = "yuzutsu"
  var empty = false

  var items: [TimeItem] { time?.items ?? [] }
  var running: Running? { time?.running }
  /// 今天总共学了多少分钟（正在计时的那项算到这一刻）
  var minutes: Int {
    items.reduce(0) { sum, i in
      if let r = running, r.name == i.name {
        return sum + (r.seconds + max(0, Int(date.timeIntervalSince1970 - r.startedAt / 1000))) / 60
      }
      return sum + i.seconds / 60
    }
  }
  var target: Int { items.reduce(0) { $0 + $1.minutes } }
}

struct TimeProvider: TimelineProvider {
  func entry(_ at: Date, _ s: Snapshot?) -> TimeEntry {
    guard let s else { return TimeEntry(date: at, empty: true) }
    // 过了零点，昨天的数字不再算
    let t = s.time.flatMap { $0.date == dayKey(at) ? $0 : nil }
      ?? s.time.map { TimeData(date: dayKey(at), items: $0.items.map { TimeItem(name: $0.name, minutes: $0.minutes, seconds: 0) }) }
    return TimeEntry(date: at, time: t, theme: s.theme ?? "yuzutsu")
  }

  func placeholder(in context: Context) -> TimeEntry {
    TimeEntry(
      date: Date(),
      time: TimeData(
        date: dayKey(Date()),
        items: [
          TimeItem(name: "数学", minutes: 90, seconds: 2100),
          TimeItem(name: "408", minutes: 60, seconds: 0),
          TimeItem(name: "英语", minutes: 30, seconds: 1500),
        ]))
  }

  func getSnapshot(in context: Context, completion: @escaping (TimeEntry) -> Void) {
    let s = Store.load()
    completion(context.isPreview && s?.time == nil ? placeholder(in: context) : entry(Date(), s))
  }

  func getTimeline(in context: Context, completion: @escaping (Timeline<TimeEntry>) -> Void) {
    let now = Date()
    let s = Store.load()
    // 正在计时时每分钟换一次进度条和合计；走表本身由系统每秒刷新
    let step: TimeInterval = s?.time?.running == nil ? 15 * 60 : 60
    let midnight = Calendar.current.startOfDay(for: now.addingTimeInterval(86_400))
    let entries = stride(from: 0, to: s?.time?.running == nil ? 1 : 30, by: 1).map {
      entry(now.addingTimeInterval(Double($0) * step), s)
    } + [entry(midnight, s)]
    completion(Timeline(entries: entries, policy: .after(now.addingTimeInterval(step * 30))))
  }
}

/// 开始 / 停止：一个圆，开始是空心带三角，正在计时是实心带方块
struct TimerButton: View {
  let name: String
  let running: Bool
  let p: Palette
  var size: CGFloat = 26

  var body: some View {
    Button(intent: TimerIntent(name: name, start: !running)) {
      ZStack {
        if running {
          Circle().fill(p.accent)
          RoundedRectangle(cornerRadius: 2).fill(p.bg == .clear ? Color.black : p.bg)
            .frame(width: size * 0.3, height: size * 0.3)
        } else {
          Circle().stroke(p.ink3.opacity(0.55), lineWidth: 1.2)
          Image(systemName: "play.fill").font(.system(size: size * 0.34)).foregroundStyle(p.ink2)
            .offset(x: size * 0.03)
        }
      }
      .frame(width: size, height: size)
      .contentShape(Circle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(running ? "结束专注：\(name)" : "开始专注：\(name)")
  }
}

func clock(_ seconds: Int) -> String {
  let m = seconds / 60
  return m >= 60 ? "\(m / 60):\(String(format: "%02d", m % 60))" : "\(m)"
}

/// 正在计时那项的走表：显示这一项今天的总时间，系统每秒刷新
struct LiveClock: View {
  let running: Running
  let size: CGFloat
  let p: Palette

  var body: some View {
    Text(timerInterval: running.origin...Date.distantFuture, countsDown: false)
      .font(.system(size: size, weight: .light).monospacedDigit())
      .foregroundStyle(p.ink)
      .lineLimit(1)
      .minimumScaleFactor(0.6)
  }
}

struct ItemBar: View {
  let item: TimeItem
  let entry: TimeEntry
  let p: Palette

  var body: some View {
    let seconds =
      entry.running?.name == item.name
      ? (entry.running.map { $0.seconds + max(0, Int(entry.date.timeIntervalSince1970 - $0.startedAt / 1000)) } ?? 0)
      : item.seconds
    let part = item.minutes > 0 ? min(1, Double(seconds) / Double(item.minutes * 60)) : 0
    GeometryReader { g in
      ZStack(alignment: .leading) {
        Capsule().fill(p.rule)
        Capsule().fill(p.accent).frame(width: max(part > 0 ? 3 : 0, g.size.width * part))
      }
    }
    .frame(height: 3)
    .accessibilityHidden(true)
  }
}

struct TimeSmall: View {
  let entry: TimeEntry
  let p: Palette

  var body: some View {
    if let r = entry.running, let item = entry.items.first(where: { $0.name == r.name }) {
      VStack(alignment: .leading, spacing: 0) {
        HStack {
          Text(r.name).font(.system(size: 13, weight: .semibold)).foregroundStyle(p.accentText)
          Spacer()
          TimerButton(name: r.name, running: true, p: p, size: 28)
        }
        Spacer(minLength: 0)
        LiveClock(running: r, size: 34, p: p)
        Text("目标 \(item.minutes) 分钟").font(.system(size: 11)).foregroundStyle(p.ink3).padding(.top, 2)
        ItemBar(item: item, entry: entry, p: p).padding(.top, 10)
      }
    } else if entry.items.isEmpty {
      Text(entry.empty ? "打开夕星" : "还没有专注项目").font(.system(size: 15, weight: .semibold)).foregroundStyle(p.ink)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)
    } else {
      VStack(alignment: .leading, spacing: 0) {
        ForEach(Array(entry.items.prefix(3).enumerated()), id: \.element.id) { i, item in
          if i > 0 { Spacer(minLength: 4) }
          HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 4) {
              HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(item.name).font(.system(size: 13, weight: .medium)).foregroundStyle(p.ink).lineLimit(1)
                Spacer(minLength: 2)
                Text("\(clock(item.seconds))/\(item.minutes)")
                  .font(.system(size: 11).monospacedDigit()).foregroundStyle(p.ink3).fixedSize()
              }
              ItemBar(item: item, entry: entry, p: p)
            }
            TimerButton(name: item.name, running: false, p: p, size: 24)
          }
        }
        if entry.items.count < 3 { Spacer(minLength: 0) }
      }
    }
  }
}

struct TimeMedium: View {
  let entry: TimeEntry
  let p: Palette

  var body: some View {
    HStack(alignment: .top, spacing: 18) {
      VStack(alignment: .leading, spacing: 0) {
        Text("今天").font(.system(size: 13, weight: .semibold)).foregroundStyle(p.accentText)
        if let r = entry.running {
          Text(r.name).font(.system(size: 12)).foregroundStyle(p.ink3).padding(.top, 6)
          LiveClock(running: r, size: 30, p: p)
        } else {
          HStack(alignment: .firstTextBaseline, spacing: 3) {
            Text("\(entry.minutes)")
              .font(.system(size: 40, weight: .light, design: entry.theme == "yuzutsu" ? .serif : .default).monospacedDigit())
              .foregroundStyle(p.ink)
            Text("分钟").font(.system(size: 11)).foregroundStyle(p.ink3)
          }
          .padding(.top, -2)
        }
        Spacer(minLength: 0)
        if entry.target > 0 {
          Text("目标 \(entry.target) 分钟").font(.system(size: 11).monospacedDigit()).foregroundStyle(p.ink3).fixedSize()
        }
      }
      .frame(width: 92, alignment: .leading)
      if entry.items.isEmpty {
        Text(entry.empty ? "打开夕星同步专注项目" : "在夕星里添加专注项目")
          .font(.system(size: 13)).foregroundStyle(p.ink3)
          .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
      } else {
        let shown = Array(entry.items.prefix(4))
        VStack(alignment: .leading, spacing: 0) {
          ForEach(Array(shown.enumerated()), id: \.element.id) { i, item in
            if i > 0 { Spacer(minLength: 0) }
            let on = entry.running?.name == item.name
            HStack(spacing: 10) {
              VStack(alignment: .leading, spacing: 5) {
                HStack(alignment: .firstTextBaseline) {
                  Text(item.name)
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(on ? p.accentText : p.ink)
                    .lineLimit(1)
                  Spacer(minLength: 4)
                  Group {
                    if on, let r = entry.running {
                      Text(timerInterval: r.origin...Date.distantFuture, countsDown: false)
                    } else {
                      Text(clock(item.seconds))
                    }
                  }
                  .font(.system(size: 11.5).monospacedDigit())
                  .foregroundStyle(on ? p.ink : p.ink3)
                  .frame(maxWidth: 52, alignment: .trailing)
                  Text("/ \(item.minutes)").font(.system(size: 11.5).monospacedDigit()).foregroundStyle(p.ink3).fixedSize()
                }
                ItemBar(item: item, entry: entry, p: p)
              }
              TimerButton(name: item.name, running: on, p: p, size: 24)
            }
          }
          if shown.count < 4 { Spacer(minLength: 0) }
        }
      }
    }
  }
}

struct TimeView: View {
  @Environment(\.widgetFamily) private var family
  @Environment(\.widgetRenderingMode) private var mode
  @Environment(\.colorScheme) private var scheme
  let entry: TimeEntry

  var body: some View {
    let p = Palette.of(entry.theme, dark: scheme == .dark, mono: mode != .fullColor)
    TimeBody(entry: entry, family: family, p: p).containerBackground(for: .widget) { p.bg }
  }
}

struct TimeBody: View {
  let entry: TimeEntry
  let family: WidgetFamily
  let p: Palette

  var body: some View {
    Group {
      if family == .systemSmall { TimeSmall(entry: entry, p: p) } else { TimeMedium(entry: entry, p: p) }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
  }
}

struct TimeWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "time", provider: TimeProvider()) { TimeView(entry: $0) }
      .configurationDisplayName("今日专注")
      .description("今天每项专注了多久，随时开始、结束")
      .supportedFamilies([.systemSmall, .systemMedium])
  }
}

#if !PREVIEW
@main
struct VesperWidgets: WidgetBundle {
  var body: some Widget {
    PlanWidget()
    TimeWidget()
  }
}
#endif
