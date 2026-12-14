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
}

struct PlanDay: Codable {
  let date: String
  var tasks: [PlanTask]
}

struct Momo: Codable {
  let date: String
  let finished: Int
  let total: Int
}

struct Snapshot: Codable {
  let version: Int
  let theme: String?
  var days: [PlanDay]
  let momo: Momo?
}

struct Action: Codable {
  let id: String
  let date: String
  let done: Bool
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
      var s = try? JSONDecoder().decode(Snapshot.self, from: data), s.version == 1
    else { return nil }
    for a in pending() {
      guard let d = s.days.firstIndex(where: { $0.date == a.date }),
        let t = s.days[d].tasks.firstIndex(where: { $0.id == a.id })
      else { continue }
      s.days[d].tasks[t].done = a.done
    }
    return s
  }

  static func toggle(id: String, date: String, done: Bool) throws {
    try FileManager.default.createDirectory(at: actions, withIntermediateDirectories: true)
    let a = Action(id: id, date: date, done: done, at: Date().timeIntervalSince1970 * 1000)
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

// MARK: - 时间线

struct Entry: TimelineEntry {
  let date: Date
  let day: PlanDay?
  let momo: Momo?
  let theme: String
  /// 一次数据都没拿到过（应用没开过新版本）
  let empty: Bool
}

struct Provider: TimelineProvider {
  func entry(_ at: Date, _ s: Snapshot?) -> Entry {
    let key = dayKey(at)
    return Entry(
      date: at, day: s?.days.first { $0.date == key }, momo: s?.momo.flatMap { $0.date == key ? $0 : nil },
      theme: s?.theme ?? "yuzutsu", empty: s == nil)
  }

  func placeholder(in context: Context) -> Entry {
    let t = [("数学", "行列式的性质"), ("408", "线性表"), ("英语", "每日 150 词")]
    return Entry(
      date: Date(),
      day: PlanDay(
        date: dayKey(Date()),
        tasks: t.enumerated().map { PlanTask(id: "\($0)", subject: $1.0, text: $1.1, done: $0 == 0) }),
      momo: nil, theme: "yuzutsu", empty: false)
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

// MARK: - 界面

/// 三套主题的底色和字色，取值和 packages/ui/src/tokens.css 一致
struct Palette {
  let bg: Color, ink: Color, ink2: Color, ink3: Color, rule: Color

  static func of(_ theme: String) -> Palette { all[theme] ?? all["yuzutsu"]! }
  static func hex(_ v: UInt32) -> Color {
    Color(
      red: Double((v >> 16) & 255) / 255, green: Double((v >> 8) & 255) / 255,
      blue: Double(v & 255) / 255)
  }
  static let all: [String: Palette] = [
    "yuzutsu": Palette(
      bg: hex(0xFAF9F5), ink: hex(0x141413), ink2: hex(0x3D3D3A), ink3: hex(0x6C6A64), rule: hex(0xE0DFDB)),
    "yumebanchi": Palette(
      bg: hex(0xFAFAF8), ink: hex(0x1C1D22), ink2: hex(0x4B4D55), ink3: hex(0x676971), rule: hex(0xE2E2E1)),
    "sparkle": Palette(
      bg: hex(0xF9F9FB), ink: hex(0x1C2024), ink2: hex(0x3E4248), ink3: hex(0x60646C), rule: hex(0xE1E1E4)),
  ]
}

struct TaskRow: View {
  let task: PlanTask
  let date: String
  let p: Palette
  let showSubject: Bool
  let lines: Int

  var body: some View {
    Button(intent: ToggleTaskIntent(id: task.id, date: date, done: !task.done)) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Image(systemName: task.done ? "checkmark.square.fill" : "square")
          .font(.system(size: 14, weight: .light))
          .foregroundStyle(task.done ? p.ink3 : p.ink2)
        if showSubject {
          Text(task.subject)
            .font(.system(size: 12))
            .foregroundStyle(p.ink3)
            .frame(width: 28, alignment: .leading)
        }
        Text(task.text)
          .font(.system(size: 13))
          .foregroundStyle(task.done ? p.ink3 : p.ink)
          .strikethrough(task.done, color: p.ink3)
          .lineLimit(lines)
          .multilineTextAlignment(.leading)
        Spacer(minLength: 0)
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("\(task.subject) \(task.text)")
    .accessibilityValue(task.done ? "已完成" : "未完成")
  }
}

struct PlanView: View {
  @Environment(\.widgetFamily) var family
  let entry: Entry

  var body: some View {
    PlanBody(entry: entry, family: family)
      .containerBackground(for: .widget) { Palette.of(entry.theme).bg }
  }
}

struct PlanBody: View {
  let entry: Entry
  let family: WidgetFamily

  var body: some View {
    let p = Palette.of(entry.theme)
    let tasks = entry.day?.tasks ?? []
    let done = tasks.filter(\.done).count
    let small = family == .systemSmall
    let large = family == .systemLarge || family == .systemExtraLarge
    let room = small ? (tasks.count == 4 ? 4 : 3) : large ? 9 : 4
    // 放不下时没做完的排前面；放得下就按计划里的顺序，勾完不跳位置
    let list = tasks.count > room ? tasks.filter { !$0.done } + tasks.filter(\.done) : tasks
    VStack(alignment: .leading, spacing: large ? 11 : small ? 7 : 8) {
      HStack(alignment: .firstTextBaseline) {
        Text(entry.date, format: .dateTime.month().day())
          .font(.system(size: 13, weight: .medium))
          .foregroundStyle(p.ink)
        if !small {
          Text(entry.date, format: .dateTime.weekday())
            .font(.system(size: 12))
            .foregroundStyle(p.ink3)
        }
        Spacer()
        if !tasks.isEmpty {
          Text("\(done)/\(tasks.count)")
            .font(.system(size: 13, weight: .light).monospacedDigit())
            .foregroundStyle(p.ink2)
        }
      }
      .environment(\.locale, Locale(identifier: "zh_CN"))
      if large { Rectangle().fill(p.rule).frame(height: 1) }
      if entry.empty {
        Text("打开夕星同步计划").font(.system(size: 13)).foregroundStyle(p.ink2)
      } else if tasks.isEmpty {
        Text("今天没有安排").font(.system(size: 13)).foregroundStyle(p.ink2)
      } else {
        ForEach(list.prefix(room)) {
          TaskRow(
            task: $0, date: entry.day?.date ?? "", p: p, showSubject: !small,
            lines: large && tasks.count <= 6 ? 2 : 1)
        }
        if list.count > room {
          Text("还有 \(list.count - room) 项").font(.system(size: 12)).foregroundStyle(p.ink3)
        }
      }
      Spacer(minLength: 0)
      if large, let m = entry.momo, m.total > 0 {
        Text("墨墨 \(m.finished) / \(m.total)")
          .font(.system(size: 12).monospacedDigit())
          .foregroundStyle(p.ink3)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
  }
}

struct PlanWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "plan", provider: Provider()) { PlanView(entry: $0) }
      .configurationDisplayName("今日计划")
      .description("看今天的任务，直接勾选")
      .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
  }
}

#if !PREVIEW
@main
struct VesperWidgets: WidgetBundle {
  var body: some Widget { PlanWidget() }
}
#endif
