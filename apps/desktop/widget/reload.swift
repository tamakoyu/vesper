// 计划变了以后由主进程调用：让系统马上重画小组件。
import WidgetKit

WidgetCenter.shared.reloadAllTimelines()
// 请求是异步发出去的，等一下再退
Thread.sleep(forTimeInterval: 0.3)
